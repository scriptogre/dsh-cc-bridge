/**
 * Property tests over interleavings of the three event sources behind every
 * ordering race this bridge has had: the CLI child's stream, the harness's
 * calls and aborts, and teardown.
 *
 * Each run draws a list of steps, applies them to the real adapter and session
 * store with the SDK's query() replaced by a scripted child, and then checks
 * invariants that must hold however the steps interleave. A step names a kind
 * of move from a fixed weighted list. A kind with nothing to act on at that
 * moment (a tool result needs a round to answer, a dispatch needs an announced
 * call) is skipped, which keeps a shrunk list meaningful: dropping a step never
 * leaves a later one invalid. A step is followed by a pause of 0 to 4
 * microtask turns or a full settle, so adjacent steps land inside each other's
 * awaits as well as between them. No timer is involved: the child says only
 * what a step makes it say, and a pause counts turns, so a seed replays exactly.
 * A child can also hold its interrupt open until a later step releases it, which
 * keeps a close in flight while the other sources go on. It says a tool round
 * piece by piece (message_start with the round's usage, each tool block whole,
 * message_stop) or all at once, so a call can arrive while an earlier one has
 * read only part of a round. A round has two or three calls: the partial move
 * answers one and leaves the rest open, so rounds of one call are left to the
 * example tests of adapter.test.mjs. The child says only what the builders of tests/support/fake-query.mjs make or the recordings
 * hold, and the last test here holds every message it says to the recorded wire.
 *
 * Calls on one key may overlap: the newest wins. A call a newer one superseded
 * while it waited starts no query and ends STREAM_CLOSED. A call that finds
 * another still reading the key's query (the record says running) takes no
 * child over: it starts a query of its own, which closes the first, and the
 * earlier call's signal never ends the newer query. A tool round whose last
 * message the child has handed over reaches the host through exactly one call,
 * the one that read the query when the round arrived (see checkNoRoundLost),
 * with the usage the child gave for it. A call still reading a stored query
 * when it is interrupted before its child ended (a newer call, a dispose) is
 * cut off: it never finishes with a stop, which would read as a finished turn.
 * So is a call whose signal aborts while it waits on its child: it ends with
 * the signal's reason (or STREAM_CLOSED when a newer call or a dispose took it
 * first), never a stop.
 *
 *   npm test                                       FC_RUNS_DEFAULT runs on FC_SEED_DEFAULT
 *   FC_RUNS=60000 node --experimental-test-module-mocks --test tests/interleavings.test.mjs
 *   FC_SEED=<seed from the report> FC_RUNS=<tests run> node ...   replays a failure
 *
 * A failure is reported shrunk, with the moves its steps resolved to (a skipped
 * step leaves no line). The test also fails when the generator stops reaching
 * the flows the invariants guard: a property that never meets a parked round or
 * a held close proves nothing. The takeover move lands a call on a key whose
 * query an earlier call still reads, at a place in the child's round that the
 * step names (see TAKEOVER_PLACES), and the guard counts the runs that reached
 * each place. One place is the instant the child crashes: the newer call finds
 * the record running and starts a query of its own. The retake move
 * resumes in the tick after the signal of the call reading a parked child fired:
 * the abort has killed the child, the call has not yet dropped it, and the resume
 * starts a fresh query instead of ending a stop with no query started.
 *
 * A parked child can also end with nothing reading it: it exits, or crashes, and the SDK holds that end until the
 * next read. When the child has handed over nothing since its round's last message but messages the reader skips (the
 * CLI sends a tool_progress heartbeat every 30 s while a tool runs, and its rate-limit reports, status and echoes of
 * the conversation arrive on their own schedule), the adapter finds the end at once, so the host's next request
 * starts a query of its own instead of ending a stop (or the crash) on a dead child. The lapse move ends a parked child
 * that way and resumes some turns later, and the murmur move gives the child one of those messages first: it settles
 * the world, as the CLI's messages and its end are never in one microtask burst. The guard counts the resumes that
 * started a query after each kind of end, with and without heartbeats and with and without other skipped messages. A
 * child that spoke anything else after its round ended (content, a stop, a failed result) is the reader's to report,
 * as before. The linger move is the same silence with the child left alive: the host's request then resumes it, and the
 * guard counts the resumes that came after heartbeats.
 * The adapter watches from the moment it accepts the round's last message, not from when the call that read that
 * message has reported the round to the host (a round is watched from the moment its last message is accepted, in
 * adapter.test.mjs). A request that lands after the watch took the child's end therefore starts a query even while that
 * call has not finished its turn, and the call still reports the round. The world sees the adapter accept the round
 * by its next read of the child, and the watch take an end by a microtask queued behind the watch's own reaction to it
 * (see noteEndRead); a request that lands before that resumes the child, as it did before the end. The outrun move
 * lands there: the child ends in the same tick as it says its round's last message, and the host's request follows
 * after the turns the watch needs to take the end, while the call that read the round is still reporting it.
 * Nothing in the world waits on a timer, so a timer or a setImmediate other than settle's that fires during a run fails
 * it: settle's single turn drains the world only while none does. Each is tagged with the run that created it, and the
 * run that created it is the one blamed: a run fails, with its own trace, when one of its timers fires in a later run
 * or is still pending when the run ends, however long the timer is.
 * A scenario's `abortEnds` is how an aborted child shows it: its read ends done, or rejects with the SDK's AbortError
 * as sdk.mjs does. A call whose signal fired ends with the signal's reason either way.
 */

import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { getEventListeners } from 'node:events'
import { AsyncLocalStorage, createHook, executionAsyncResource } from 'node:async_hooks'
import { clearImmediate } from 'node:timers'
import fc from 'fast-check'
import { FakeQuery, HEARTBEAT, failedResult, messageStart, rateLimit, toolBlock } from './support/fake-query.mjs'
import { TOOL_USE_ID_META, classOf, load, problemsWith } from './support/wire-contract.mjs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import {
  BlockAssembler, LlmError, QUOTA_EXCEEDED_CODE, ToolCallId, createAssistantMessage, createToolResultMessage,
} from '@deepseek-ai/dsh-llm'

const FC_SEED_DEFAULT = 20261204
const FC_RUNS_DEFAULT = 5000
const SEED = Number(process.env['FC_SEED'] ?? FC_SEED_DEFAULT)
const RUNS = Number(process.env['FC_RUNS'] ?? FC_RUNS_DEFAULT)
const COVERAGE_MIN_FRACTION = 0.01
const COVERAGE_MIN_RUNS = 2000

const KEYS = ['S', 'T']
const SIGNAL_COUNT = 3
const MODELS = { haiku: 'claude-haiku-4-5', opus: 'claude-opus-4-8', sonnet: 'claude-sonnet-4-6' }
const MODEL_NAMES = Object.keys(MODELS)
const HOLD_WINDOWS = { opus: 'seven_day_opus', sonnet: 'seven_day_sonnet', all: 'five_hour' }
const HOLD_FAMILIES = { opus: 'opus', sonnet: 'sonnet', all: undefined }
const ENDED = 'the harness ended this call'
const STREAM_CLOSED = 'STREAM_CLOSED'
const HOUR_MS = 3_600_000
const RELEASE_ROUNDS = 8
const CRASH = new Error('the child crashed')

const recorded = (type, subtype) => load('tool').find(line => line.kind === 'sdk' && line.message.type === type && line.message.subtype === subtype).message

/**
 * What a parked child can say that the reader skips, as the CLI recorded it; the oracle takes these, and only these,
 * as not breaking its silence. Every other entry is a heartbeat, the one the CLI is sure to send.
 */
const MURMURS = [
  HEARTBEAT,
  recorded('rate_limit_event'),
  HEARTBEAT,
  recorded('system', 'status'),
  HEARTBEAT,
  recorded('assistant'),
  HEARTBEAT,
  recorded('user'),
  HEARTBEAT,
  recorded('result', 'success'),
]

/** What the SDK's iterator rejects with once its abort controller fires; the SDK's own class is hidden by the module mock. */
class SdkAbortError extends Error {}

const ABORTED = new SdkAbortError('Claude Code process aborted by user')

/**
 * The child a run speaks for: a fake CLI query the steps push into, with the hooks and counts the invariants read.
 * Its queue, its stream events' envelope and its end are the fake's own; the hooks tell the world when the adapter
 * reads, takes a message, or sees the stream end. `sent` keeps every message the steps made it say.
 */
class ScriptedChild extends FakeQuery {
  constructor() {
    super()
    this.sent = []
    this.interrupts = 0
    this.hangs = false
    this.held = []
    this.onInterrupt = () => {}
    this.onHandOut = () => {}
    this.onRead = () => {}
    this.onEndRead = () => {}
  }

  pushMessage(message) {
    this.sent.push(message)
    if (this.pending.length > 0) this.onHandOut(message)
    super.pushMessage(message)
  }

  end() {
    const reading = this.pending.length
    super.end()
    if (reading > 0) this.onEndRead()
  }

  crash(error) {
    const reading = this.pending.length
    super.crash(error)
    if (reading > 0) this.onEndRead()
  }

  interrupt() {
    this.interrupts += 1
    this.onInterrupt()
    if (!this.hangs) return Promise.resolve()
    return new Promise(resolve => { this.held.push(resolve) })
  }

  release() {
    for (const resolve of this.held.splice(0)) resolve()
  }

  [Symbol.asyncIterator]() {
    const reader = super[Symbol.asyncIterator]()
    return {
      ...reader,
      next: () => {
        this.onRead()
        const [message] = this.queue
        const ends = message === undefined && (this.failure !== undefined || this.done)
        const read = reader.next()
        if (message !== undefined) this.onHandOut(message)
        else if (ends) this.onEndRead()
        return read
      },
    }
  }
}

let world

/** Which call a query belongs to: the one whose stream() was running when the adapter started it. */
const owners = new AsyncLocalStorage()

/** The run being played, or the guard's own test; what a timer or an Immediate is tagged with when it is created. */
let running
/** A timer or an Immediate that fired while its creator's run was no longer the one being played. */
const strays = []
/** The Immediates that may fire in a run: settle's. */
const allowed = new WeakSet()
const creators = new WeakMap()
/** Every tagged Timeout and Immediate Node has not yet destroyed, by async id: what a run left pending when it ended. */
const pending = new Map()
createHook({
  init(id, kind, _trigger, resource) {
    if (kind !== 'Timeout' && kind !== 'Immediate') return
    creators.set(resource, running)
    if (running !== undefined) pending.set(id, { id, owner: running, kind, resource })
  },
  destroy(id) { pending.delete(id) },
  before() {
    const resource = executionAsyncResource()
    const kind = resource.constructor?.name
    const owner = creators.get(resource)
    if (owner === undefined || allowed.has(resource) || (kind !== 'Timeout' && kind !== 'Immediate')) return
    const message = `${kind} fired in the world, which settle's one turn assumes holds no timer and no other setImmediate`
    if (owner === running) owner.flag(message)
    else strays.push({ owner, message: `${owner.label} left a ${kind} that fired after it ended, in ${running?.label ?? 'no run'}: ${message}` })
  },
}).enable()

/** Node reports a Timeout or an Immediate destroyed within two Immediate turns of its clear or its firing. */
const DESTROY_TURNS = 2

/**
 * End a run: let what it left behind fire or be destroyed, then clear what is still pending so it reaches no later run.
 * A run that passed fails, naming itself, for a timer that fired after it or one that is still pending; a failed run only drops them.
 */
const retire = async (owner, passed) => {
  running = undefined
  for (let turn = 0; turn < DESTROY_TURNS; turn += 1) await new Promise(resolve => setImmediate(resolve))
  const left = [...pending.values()].filter(timer => timer.owner === owner)
  for (const { id, kind, resource } of left) {
    if (kind === 'Timeout') clearTimeout(resource)
    else clearImmediate(resource)
    pending.delete(id)
  }
  const fired = strays.filter(stray => stray.owner === owner)
  for (const stray of fired) strays.splice(strays.indexOf(stray), 1)
  if (!passed) return
  if (fired.length > 0) throw owner.violation(fired[0].message)
  if (left.length > 0) throw owner.violation(`${owner.label} left a ${left[0].kind} still pending when it ended`)
}

mock.module('@anthropic-ai/claude-agent-sdk', {
  namedExports: {
    query: ({ prompt, options }) => (options.extraArgs === undefined ? new FakeQuery() : world.spawn(prompt, options)),
  },
})

const { ClaudeBridgeAdapter } = await import('../src/adapter.ts')

const TOOL = name => ({
  name,
  description: `the ${name} tool`,
  parameters: { type: 'object', properties: {}, additionalProperties: false },
})

const assistantDescriptor = ids => `a:${[...ids].sort().join(',')}`

/**
 * What the oracle keeps of a message, to tell what a CLI session has seen from what the host holds: a developer
 * message is not an entry, and a round's calls are told apart by their ids alone.
 */
const descriptorOf = message => {
  if (message.role === 'user') return `u:${message.content[0].text}`
  if (message.role === 'assistant') return assistantDescriptor(message.content.filter(block => block.type === 'tool-call').map(block => String(block.id)))
  if (message.role === 'tool') return `t:${String(message.toolCallId)}`
  return undefined
}

const descriptorsOf = messages => messages.map(descriptorOf).filter(descriptor => descriptor !== undefined)

/**
 * What the host holds beyond what a CLI session has seen, or undefined when the host's history does not start with
 * it. A round's results are one run of the session's record and are compared as a set, the order the host appended
 * them in being its own.
 */
const pastSeen = (seen, held) => {
  for (let at = 0; at < seen.length;) {
    let end = at + 1
    if (seen[at].startsWith('t:')) while (end < seen.length && seen[end].startsWith('t:')) end += 1
    if (end > held.length || !isDeepStrictEqual(seen.slice(at, end).sort(), held.slice(at, end).sort())) return undefined
    at = end
  }
  return held.slice(seen.length)
}

/** One macrotask turn drains every microtask chain; no timer runs in the world (the hook above fails the run that made one), so a second turn finds nothing left to do. */
const settle = () => new Promise(resolve => { allowed.add(setImmediate(resolve)) })
const turns = async count => { for (let turn = 0; turn < count; turn += 1) await Promise.resolve() }

/** A step's `stop` of 9 or more makes the host stop reading after 1 or 2 chunks, or once it has read a round's usage chunk. */
const stopAfterOf = step => (step.stop > 8 ? [1, 2, 'usage'][step.stop - 9] : undefined)
const stops = ({ spec: { stopAfter }, chunks }) => (stopAfter === 'usage' ? chunks.at(-1)?.type === 'usage' : chunks.length >= (stopAfter ?? Infinity))
const finishedWith = (call, kind) => call.chunks.some(chunk => chunk.type === 'finish' && chunk.reason.kind === kind)

let runs = 0

class World {
  constructor(hold, abortEnds) {
    this.adapter = new ClaudeBridgeAdapter({}, line => this.log(line))
    this.hold = hold
    this.abortEnds = abortEnds
    this.queries = []
    this.calls = []
    this.handlers = []
    this.clients = []
    this.trace = []
    this.histories = new Map()
    this.answers = new Map()
    this.signals = Array.from({ length: SIGNAL_COUNT }, () => new AbortController())
    this.reaping = []
    this.newest = new Map()
    this.disposals = []
    this.abortedParked = false
    this.resumedAfterAbort = false
    this.found = undefined
    this.serial = 0
    runs += 1
    this.label = `run ${runs}`
  }

  log(line) { this.trace.push(line) }

  violation(message) {
    return new Error(`${message}\n\ntrace:\n${this.trace.map(line => `  ${line}`).join('\n')}`)
  }

  /** Remember the first violation seen where throwing would reach the adapter, not the test; check() raises it. */
  flag(message) { this.found ??= this.violation(message) }

  check() { if (this.found !== undefined) throw this.found }

  next() { this.serial += 1; return this.serial }

  historyOf(key) {
    if (!this.histories.has(key)) this.histories.set(key, [this.userMessage(key)])
    return this.histories.get(key)
  }

  userMessage(key) {
    return { role: 'user', content: [{ type: 'text', text: `u${this.next()} key=${key}` }] }
  }

  spawn(prompt, options) {
    const child = new ScriptedChild()
    const owner = owners.getStore()
    const query = {
      number: this.queries.length + 1, prompt, options, child, tag: owner.tag, aborted: false,
      stored: options.mcpServers !== undefined, announced: [], rounds: [], dispatched: new Set(), expected: new Set(), cutOff: undefined,
      script: undefined, handed: { start: false, block: false }, quiet: false, murmured: new Set(),
      roundUnaccepted: false, watching: false, endTaken: false,
      model: owner.spec.model, seen: descriptorsOf(owner.messages), parkedCalls: undefined, sent: new Set(),
    }
    child.onInterrupt = () => this.noteInterrupt(query)
    child.onHandOut = message => this.noteHandOut(query, message)
    child.onRead = () => this.noteRead(query)
    child.onEndRead = () => this.noteEndRead(query)
    options.abortController.signal.addEventListener('abort', () => {
      query.aborted = true
      if (this.abortEnds === 'reject') child.crash(ABORTED)
      else child.end()
    })
    this.queries.push(query)
    query.spawnedAborted = this.signals[owner.spec.signal].signal.aborted
    query.holder = owner
    this.log(`query#${query.number} started by ${query.tag}${query.stored ? ' (stored)' : ''}`)
    if (query.stored) this.checkStart(query, owner)
    return child
  }

  /**
   * The child has handed the adapter a message: how far into its round the adapter holds, whichever call goes on to
   * read it. A round's last message makes the round handed out.
   */
  noteHandOut(query, message) {
    const type = message.event?.type
    if (type === 'message_start') query.handed.start = true
    else if (type === 'content_block_start' && message.event.content_block.type === 'tool_use') query.handed.block = true
    else if (type === 'message_stop') query.handed = { start: false, block: false }
    const round = query.rounds.find(entry => entry.end === message.event)
    if (round !== undefined) round.handedOut = true
    if (round !== undefined) query.murmured.clear()
    if (round !== undefined) Object.assign(query, { roundUnaccepted: true, watching: false })
    query.quiet = round !== undefined || (query.quiet && MURMURS.includes(message))
    if (query.quiet && round === undefined) query.murmured.add(message.type)
  }

  /**
   * The adapter asks the child for a message. The first ask after the child handed over a round's last message is
   * the adapter's watch: it has accepted that message and reads on for what the child does next. A resume that takes
   * the child reads its pending ask in the watch's place (see predictResume).
   */
  noteRead(query) {
    if (!query.roundUnaccepted) return
    Object.assign(query, { roundUnaccepted: false, watching: true })
    const ids = query.rounds.findLast(round => round.handedOut).ids
    query.seen.push(assistantDescriptor(ids))
    query.parkedCalls = new Set(ids)
  }

  /**
   * The child's end reaches an ask. When it is the watch's, the adapter's reaction to it is already queued, and
   * this microtask is queued right behind it: once it runs the adapter holds the session gone, and a request that
   * lands later finds the child ended. A request that lands before it resumes the child, which the call then reads
   * to its end.
   */
  noteEndRead(query) {
    if (query.watching && query.quiet) queueMicrotask(() => { query.endTaken = true })
  }

  /**
   * A parked child that ended while nothing read it, having handed over nothing since its round's last message but
   * murmurs: the adapter's reads of that silence came back done or rejected, so the session is not resumable. Nothing
   * reads it once the call that read the round has reported it, or earlier once the watch has taken the end: that
   * call may not have reported the round yet, though the adapter has accepted it.
   */
  endedWhileParked(query) {
    const { child } = query
    return query.quiet && (query.endTaken || !this.reads(query.holder)) && child.queue.length === 0 && (child.done || child.failure !== undefined)
  }

  /** The first interrupt of a stored query whose child has not ended cuts off the call still reading it. */
  noteInterrupt(query) {
    const reader = query.holder
    if (query.stored && query.child.interrupts === 1 && !query.child.done && this.reads(reader)) query.cutOff = reader
  }

  /** A stored query starts only for a call offered the tool server, the newest on its key, and once the key's old child is gone. */
  checkStart(query, owner) {
    const key = owner.spec.key
    const number = `query#${query.number}`
    if (query.spawnedAborted) this.flag(`${owner.tag} started ${number} after its signal was aborted`)
    else if (owner.spec.mode !== 'tools') this.flag(`${owner.tag} (${owner.spec.mode}) was offered the tool server in ${number}`)
    else if (owner.expectResume) this.flag(`${owner.tag} had results for the parked round and started ${number} instead of resuming it`)
    else if (this.newest.get(key) !== owner) this.flag(`${owner.tag} started ${number} on ${key} after a newer call or a dispose took the key`)
    const running = this.queries.filter(other => other !== query && other.stored && this.keyOf(other) === key && this.alive(other))
    if (running.length > 0) {
      this.flag(`${owner.tag} started ${number} on ${key} while ${running.map(other => `query#${other.number}`).join(', ')} was still running`)
    }
  }

  clientFor(query) {
    query.client ??= (async () => {
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
      await query.options.mcpServers['harness-tools'].instance.server.connect(serverSide)
      const client = new Client({ name: 'test', version: '1.0.0' }, { capabilities: {} })
      await client.connect(clientSide)
      this.clients.push(client)
      return client
    })()
    return query.client
  }

  unanswered(key) {
    const history = this.historyOf(key)
    const answered = new Set(history.filter(message => message.role === 'tool').map(message => String(message.toolCallId)))
    return history.filter(message => message.role === 'assistant')
      .flatMap(message => message.content.filter(block => block.type === 'tool-call').map(block => String(block.id)))
      .filter(id => !answered.has(id))
  }

  /**
   * The keys a takeover can act on: a live stored query that a call reads, or one parked on a round the host can
   * answer in full, with a child that has nothing queued. A call that arrives while another reads supersedes it.
   */
  takeable() {
    return KEYS.flatMap(key => {
      const query = this.queries.find(entry => entry.stored && this.keyOf(entry) === key && this.isLive(entry))
      if (query === undefined || query.child.done || query.child.queue.length > 0 || this.endedWhileParked(query)) return []
      const history = this.historyOf(key)
      const tail = history.slice(history.findLastIndex(message => message.role === 'assistant') + 1)
      const ids = this.unanswered(key).filter(id => query.expected.has(id))
      const answerable = query.parkedCalls !== undefined && tail.every(message => message.role === 'tool' || message.role === 'developer')
        && ids.length > 0 && ids.length + tail.filter(message => message.role === 'tool').length === query.parkedCalls.size
      return this.reads(query.holder) || answerable ? [{ key, query, ids }] : []
    })
  }

  /** The keys whose parked round has a result the host holds back and whose child is silent and alive. */
  lapsable() {
    return KEYS.flatMap(key => {
      const query = this.queries.find(entry => entry.stored && this.keyOf(entry) === key && this.isLive(entry))
      if (query === undefined || !query.quiet || this.reads(query.holder) || query.child.done || query.child.failure !== undefined || query.child.queue.length > 0) return []
      const history = this.historyOf(key)
      const tail = history.slice(history.findLastIndex(message => message.role === 'assistant') + 1)
      if (tail.some(message => message.role !== 'tool' && message.role !== 'developer')) return []
      const ids = this.unanswered(key).filter(id => query.expected.has(id))
      return ids.length > 0 ? [{ key, query, ids }] : []
    })
  }

  /** The model of the call a step makes on `key`: the one the key's live query runs, three steps in four, so that a resume is the usual case and a model change the rare one. */
  modelFor(key, step) {
    const query = this.queries.find(entry => entry.stored && this.keyOf(entry) === key && this.isLive(entry))
    return query !== undefined && step.same ? query.model : MODEL_NAMES[step.model]
  }

  /** True once the host holds a result for a call the last round announced and has said nothing since. */
  resumable(key) {
    const history = this.historyOf(key)
    const tail = history.slice(history.findLastIndex(message => message.role === 'assistant') + 1)
    return tail.length > 0 && tail.every(message => message.role === 'tool')
  }

  /** What a step's kind does right now, as [text, run]; a kind with nothing to act on is absent. */
  moves(step) {
    const key = KEYS[step.key]
    const model = MODEL_NAMES[step.model]
    const { signal } = step
    const stopAfter = stopAfterOf(step)
    const back = (list, which) => list[list.length - 1 - (which % list.length)]
    const call = (mode, on = key) => [
      `call ${on} ${mode} ${model} sig${signal}${stopAfter === undefined ? '' : ` stopAfter ${stopAfter}`}`,
      () => this.call({ key: on, mode, model, signal, stopAfter }),
    ]
    const sayable = !this.historyOf(key).slice(this.historyOf(key).findLastIndex(message => message.role === 'assistant') + 1).some(message => message.role === 'tool')
    const open = KEYS.filter(candidate => this.unanswered(candidate).length > 0)
    const partialKeys = KEYS.filter(candidate => this.unanswered(candidate).length > 1)
    const resuming = KEYS.filter(candidate => this.resumable(candidate) || this.unanswered(candidate).length > 0)
    const listening = this.queries.filter(query => !query.child.done && query.child.failure === undefined)
    const asking = this.queries.filter(query => query.stored && query.announced.some(id => !query.dispatched.has(id)))
    const hangable = this.queries.filter(query => !query.child.hangs && this.isLive(query))
    const releasable = this.queries.filter(query => query.child.held.length > 0)
    const takeable = this.takeable()
    const lapsable = this.lapsable()
    const speaking = listening.filter(query => query.script !== undefined)
    const silent = listening.filter(query => query.script === undefined)
    const heard = listening.length === 0 ? undefined : back(listening, step.which)
    const speaker = speaking.length > 0 ? back(speaking, step.which) : heard
    const quiet = silent.length === 0 ? undefined : back(silent, step.which)
    const asked = asking.length === 0 ? undefined : back(asking, step.which)
    const hanging = hangable.length === 0 ? undefined : back(hangable, step.which)
    const releasing = releasable.length === 0 ? undefined : back(releasable, step.which)
    const count = 2 + (step.which % 2)
    return {
      call: call('tools'),
      toolless: call('toolless'),
      detached: call('detached'),
      say: sayable ? [`say ${key}`, () => this.historyOf(key).push(this.userMessage(key))] : undefined,
      develop: [`develop ${key}`, () => this.historyOf(key).push({ role: 'developer', content: [{ type: 'text', text: 'tool added' }] })],
      abort: [`abort sig${signal}`, () => this.abort(signal)],
      dispose: ['dispose', () => this.dispose()],
      answer: open.length === 0 ? undefined : (() => {
        const answering = open[step.which % open.length]
        return [`answer ${answering}${step.failed ? ' failed' : ''}`, () => this.answer(answering, step.failed)]
      })(),
      answers: open.length === 0 ? undefined : (() => {
        const answering = open[step.which % open.length]
        return [`answer every call of ${answering}${step.failed ? ' failed' : ''}`, () => { for (const id of this.unanswered(answering)) this.answer(answering, step.failed, id) }]
      })(),
      partial: partialKeys.length === 0 ? undefined : (() => {
        const answering = partialKeys[step.which % partialKeys.length]
        return [`answer one call of ${answering} and call`, () => {
          this.answer(answering, step.failed)
          this.call({ key: answering, mode: 'tools', model: this.modelFor(answering, step), signal, stopAfter })
        }]
      })(),
      resume: resuming.length === 0 ? undefined : (() => {
        const on = resuming[step.which % resuming.length]
        const resumeModel = this.modelFor(on, step)
        return [`answer every call of ${on}${step.failed ? ' failed' : ''} and call ${resumeModel} sig${signal}`, () => {
          for (const id of this.unanswered(on)) this.answer(on, step.failed, id)
          this.call({ key: on, mode: 'tools', model: resumeModel, signal, stopAfter })
        }]
      })(),
      toolUse: speaker === undefined ? undefined : [`child toolUse x${count} -> query#${speaker.number}`, () => this.toolUse(speaker, count)],
      advance: speaker === undefined ? undefined : [`child says the next part of a round x${count} -> query#${speaker.number}`, () => this.advance(speaker, count)],
      takeover: takeable.length === 0 ? undefined : (() => {
        const taking = takeable[step.which % takeable.length]
        return [`takeover on ${taking.key}, ${TAKEOVER_PLACES[step.stop % TAKEOVER_PLACES.length]}`, () => this.takeOver(taking, step, count)]
      })(),
      outrun: takeable.length === 0 ? undefined : (() => {
        const taking = takeable[step.which % takeable.length]
        return [`outrun on ${taking.key}: the child says message_stop and ${step.stop % 2 === 0 ? 'exits' : 'crashes'}`, () => this.takeOver(taking, step, count, END_PLACE)]
      })(),
      retake: takeable.length === 0 ? undefined : (() => {
        const retaking = takeable[step.which % takeable.length]
        return [`retake on ${retaking.key}`, () => this.retake(retaking, step)]
      })(),
      lapse: lapsable.length === 0 ? undefined : (() => {
        const lapsing = lapsable[step.which % lapsable.length]
        return [`lapse on ${lapsing.key}: the child ${step.which % 2 === 0 ? 'exits' : 'crashes'}, the host resumes`, () => this.lapse(lapsing, step)]
      })(),
      linger: lapsable.length === 0 ? undefined : (() => {
        const lingering = lapsable[step.which % lapsable.length]
        return [`linger on ${lingering.key}: the child stays alive, the host resumes`, () => this.lapse(lingering, step, 'stays')]
      })(),
      murmur: lapsable.length === 0 ? undefined : (() => {
        const murmuring = lapsable[step.which % lapsable.length]
        return [`child murmurs a ${MURMURS[step.stop % MURMURS.length].type} message -> query#${murmuring.query.number}`, () => this.murmur(murmuring.query, step.stop)]
      })(),
      text: quiet === undefined ? undefined : [`child text -> query#${quiet.number}`, () => this.text(quiet)],
      exit: heard === undefined ? undefined : [`child exits -> query#${heard.number}`, () => heard.child.end()],
      crash: heard === undefined ? undefined : [`child crashes -> query#${heard.number}`, () => heard.child.crash(CRASH)],
      failure: heard === undefined ? undefined : [`child API failure -> query#${heard.number}`, () => this.failure(heard)],
      limit: heard === undefined ? undefined : [`child rate-limit stop -> query#${heard.number}`, () => this.limit(heard)],
      dispatch: asked === undefined ? undefined : [`child dispatches a call -> query#${asked.number}`, () => this.dispatch(asked, step.which)],
      hang: hanging === undefined ? undefined : [`child will hold its interrupt -> query#${hanging.number}`, () => { hanging.child.hangs = true }],
      release: releasing === undefined ? undefined : [`child answers its held interrupt -> query#${releasing.number}`, () => releasing.child.release()],
    }
  }

  apply(step) {
    const move = this.moves(step)[step.kind]
    if (move === undefined) return
    const [text, run] = move
    this.log(`step ${text}`)
    const running = run()
    return running instanceof Promise ? running.then(() => this.afterMove()) : this.afterMove()
  }

  afterMove() {
    this.checkAlive()
    this.checkHold()
    this.check()
  }

  /**
   * A signal ends the children whose latest call it belongs to, and no other. Those it should end are checked
   * once the world settles; one ended that it should not is checked at once, since the abort's effects are
   * synchronous.
   */
  abort(index) {
    const before = this.queries.filter(query => this.isLive(query))
    this.noteAbort(index)
    this.signals[index].abort()
    const taken = before.find(query => !this.isLive(query) && query.holder.spec.signal !== index)
    if (taken !== undefined) {
      throw this.violation(`aborting sig${index} ended query#${taken.number}, which ${taken.holder.tag} on sig${taken.holder.spec.signal} holds`)
    }
    const ended = before.filter(query => query.holder.spec.signal === index)
    if (ended.some(query => query.expected.size > 0)) this.abortedParked = true
    this.reaping.push(...ended)
  }

  /**
   * Remember the calls this abort catches while they wait on their child: the call holds its query, has nothing
   * queued to read, and the adapter's read is pending. Aborting ends that child, so the read comes back done and
   * the call must not turn that into a finished turn. A call whose child already ended or said its last message
   * may have read it before the abort landed, so those are left out.
   */
  noteAbort(index) {
    if (this.signals[index].signal.aborted) return
    for (const query of this.queries) {
      const call = query.holder
      const { child } = query
      if (call.spec.signal === index && this.reads(call) && this.isLive(query) && child.queue.length === 0 && child.pending.length > 0
        && !this.holdsUnreportedRound(query)) {
        call.abortedWhileWaiting = true
      }
    }
  }

  /** The child's last round has been handed over, and no call has told the host: the pending read after it is the adapter's watch, not a call waiting. */
  holdsUnreportedRound(query) {
    return query.rounds.some(round => round.handedOut
      && !this.calls.some(call => finishedWith(call, 'tool-calls') && round.ids.every(id => call.toolCalls.includes(id))))
  }

  abortAll() {
    this.signals.forEach((_, index) => this.noteAbort(index))
    this.signals.forEach(controller => controller.abort())
  }

  dispose() {
    this.disposals.push(this.next())
    this.newest.clear()
    this.adapter.dispose().catch(error => this.flag(`dispose rejected: ${error.message}`))
  }

  answer(key, failed, id = this.unanswered(key)[0]) {
    this.historyOf(key).push(createToolResultMessage({
      callId: ToolCallId(id), content: [{ type: 'text', text: `answer-${id}` }], isError: failed,
    }))
    this.answers.set(id, failed)
  }

  /** The host answers every call of the round `query` holds that it has not answered yet. */
  answerRound(key, failed, query) {
    for (const id of this.unanswered(key).filter(open => query.expected.has(open))) this.answer(key, failed, id)
  }

  call(spec) {
    const serial = this.next()
    const tag = `call#${serial}`
    const history = this.historyOf(spec.key)
    const held = this.adapter.hold !== undefined
    const call = {
      tag, serial, spec, chunks: [], error: undefined, settled: false, abandoned: false, toolCalls: [], expectResume: false,
      resumed: undefined, messages: [...history], foundReader: false, partial: false,
      refusable: held && this.covers(spec.model),
      uncovered: held && !this.covers(spec.model),
      waitingAtEnding: false,
      parkedBefore: this.queries.some(query => query.stored && this.keyOf(query) === spec.key && this.isLive(query) && query.expected.size > 0),
      closingBefore: this.queries.some(query => query.stored && this.keyOf(query) === spec.key && !this.isLive(query) && this.alive(query)),
    }
    this.predictResume(call, history)
    call.claimed = spec.mode === 'tools' && !call.expectResume && !this.signals[spec.signal].signal.aborted
    if (call.claimed) this.newest.set(spec.key, call)
    const options = {
      provider: 'claude-bridge', model: MODELS[spec.model], sessionId: spec.key, system: `system of ${spec.key}`,
      messages: [...history], signal: this.signals[spec.signal].signal,
      ...(spec.mode === 'toolless' ? {} : { tools: [TOOL('alpha')] }),
      ...(spec.mode === 'detached' ? { purpose: 'compaction' } : {}),
    }
    this.calls.push(call)
    void owners.run(call, () => this.consume(call, options, history))
  }

  /**
   * The adapter decides at the moment of the call, with no await before it, whether the call delivers the host's
   * results to the parked query or starts one. It delivers when the call is offered the tool server, its signal is
   * live, the query was started for the same model, the adapter has accepted the round's last message, and what the
   * host holds past what the query has seen is the results of exactly that round's calls, each once, in any order.
   * Anything else, a partial answer included, starts a query, and so does a call that finds one still being read.
   */
  predictResume(call, history) {
    const { spec } = call
    const tail = history.slice(history.findLastIndex(message => message.role === 'assistant') + 1)
    const fresh = tail.some(message => message.role !== 'tool' && message.role !== 'developer')
    call.fresh = fresh
    if (spec.mode !== 'tools' || this.signals[spec.signal].signal.aborted) return
    const [query] = this.queries.filter(entry => entry.stored && this.keyOf(entry) === spec.key && this.isLive(entry))
    if (query === undefined) return
    call.foundReader = this.reads(query.holder) && query.parkedCalls === undefined
    const past = query.parkedCalls === undefined || query.model !== spec.model ? undefined : pastSeen(query.seen, descriptorsOf(history))
    if (past === undefined) return
    const answered = past.filter(descriptor => descriptor.startsWith('t:')).map(descriptor => descriptor.slice(2))
    call.partial = past.length === answered.length && answered.length > 0 && answered.length < query.parkedCalls.size && answered.every(id => query.parkedCalls.has(id))
    const exact = past.length === answered.length && answered.length === query.parkedCalls.size && answered.every(id => query.parkedCalls.has(id))
    if (!exact) return
    if (this.endedWhileParked(query)) {
      call.afterEnd = query.child.failure === undefined ? 'exit' : 'crash'
      call.afterMurmurs = new Set(query.murmured)
      this.log(`${call.tag} finds query#${query.number} ended while parked`)
      return
    }
    call.resumedAfterBeats = query.quiet && query.murmured.has(HEARTBEAT.type)
    query.seen.push(...past)
    query.sent = new Set(answered)
    query.parkedCalls = undefined
    query.watching = false
    this.log(`${call.tag} resumes query#${query.number}`)
    query.holder = call
    call.expectResume = true
    call.resumed = query
  }

  /** A call reads its child until it has finished its turn, ended, or been abandoned by the host. */
  reads(call) {
    return !call.settled && !call.abandoned && !call.chunks.some(chunk => chunk.type === 'finish')
  }

  async consume(call, options, history) {
    const iterator = this.adapter.stream(options)[Symbol.asyncIterator]()
    try {
      while (true) {
        if (stops(call)) {
          call.abandoned = true
          await iterator.return()
          break
        }
        const step = await iterator.next()
        if (step.done === true) break
        const chunk = step.value
        call.chunks.push(chunk)
        if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') call.toolCalls.push(String(chunk.block.id))
        if (chunk.type === 'finish' && chunk.reason.kind === 'tool-calls') {
          const owner = this.queries.find(query => query.announced.includes(call.toolCalls[0]))
          for (const id of call.toolCalls) owner.expected.add(id)
          const assembler = new BlockAssembler()
          for (const chunk of call.chunks) assembler.push(chunk)
          history.push(createAssistantMessage({
            content: assembler.blocks(),
            source: { provider: 'claude-bridge', model: options.model },
          }))
        }
      }
    } catch (error) {
      call.error = error
    }
    call.settled = true
    this.log(`${call.tag} ${this.outcomeOf(call)}`)
  }

  outcomeOf(call) {
    if (call.error !== undefined) return `threw ${typeof call.error.code === 'string' ? call.error.code : call.error.name}`
    return call.abandoned ? 'abandoned' : `finished ${call.chunks.at(-1)?.reason?.kind}`
  }

  text(query) {
    query.child.pushText('said')
  }

  /**
   * The next piece of the child's round: message_start with a usage of its own, then each tool block whole (a child
   * that ends inside a block leaves the call a block it cannot close), then message_stop.
   */
  async advance(query, count) {
    query.script ??= {
      pieces: ['start', ...Array(count).fill('block'), 'stop'], next: 0, blocks: 0,
      ids: Array.from({ length: count }, () => `tu${this.next()}`), usage: undefined,
    }
    const { script } = query
    const piece = script.pieces[script.next]
    script.next += 1
    if (piece === 'start') {
      await this.honorDeliveries(query)
      const serial = this.next()
      script.usage = { inputTokens: 1000 + serial, outputTokens: serial, cacheReadTokens: 2000 + serial, cacheWriteTokens: 3000 + serial }
      query.child.push(messageStart({
        input_tokens: script.usage.inputTokens, output_tokens: script.usage.outputTokens,
        cache_read_input_tokens: script.usage.cacheReadTokens, cache_creation_input_tokens: script.usage.cacheWriteTokens,
      }))
    } else if (piece === 'block') {
      const index = script.blocks
      script.blocks += 1
      for (const event of toolBlock(script.ids[index], index + 1)) query.child.push(event)
    } else {
      const end = { type: 'message_stop' }
      query.rounds.push({ ids: script.ids, end, handedOut: false, usage: script.usage })
      query.child.push(end)
      query.announced.push(...script.ids)
      query.script = undefined
    }
  }

  /** Up to `parts` more pieces of the child's round, stopping short of its message_stop. */
  async speak(query, count, parts) {
    for (let said = 0; said < parts && query.script?.pieces[query.script.next] !== 'stop'; said += 1) await this.advance(query, count)
  }

  /** The rest of the child's round at once, from wherever it has got to. */
  async toolUse(query, count) {
    do await this.advance(query, count)
    while (query.script !== undefined)
  }

  /**
   * The CLI asks for every result it holds before it makes its next request: each delivered call whose handler has not
   * run is asked for now, and the child waits until every handler it holds a result for has been answered.
   */
  async honorDeliveries(query) {
    const delivered = [...query.sent]
    query.sent = new Set()
    await Promise.all(delivered.map(id => (this.handlers.find(handler => handler.query === query && handler.id === id) ?? this.ask(query, id)).done))
  }

  /**
   * A call lands on a child. A parked round first gets its call: the host answers the round in full and calls, so a
   * call reads the child. The child then says as much of its next round as the place names and the world settles, so
   * the call has read all of it. Last the host calls again, while that call still reads or has just reported the
   * round: the newest call takes the key, and the earlier one ends STREAM_CLOSED or reports what it had accepted. The
   * world settles again so a call that reported a round has done so by the time the next step runs. The place is the
   * step's `stop` unless the caller names one; END_PLACE has the child end right after message_stop, and the request
   * follows once the watch has had the turns it needs to take that end.
   */
  async takeOver({ key, query }, step, count, place = step.stop % TAKEOVER_PLACES.length) {
    const unaborted = offset => this.signals.map((_, index) => (step.signal + offset + index) % SIGNAL_COUNT)
      .find(index => !this.signals[index].signal.aborted) ?? step.signal
    const spec = (signal, stopAfter) => ({ key, mode: 'tools', model: this.modelFor(key, step), signal, stopAfter })
    if (!this.reads(query.holder)) {
      this.answerRound(key, step.failed, query)
      this.call(spec(unaborted(0)))
    }
    if (place === CRASH_PLACE) {
      query.child.crash(CRASH)
      await turns(step.which % 2)
    } else {
      if (query.child.failure === undefined) await this.speak(query, count, place < STOP_PLACE ? place : Infinity)
      await settle()
      if ((place === STOP_PLACE || place === END_PLACE) && query.child.failure === undefined) await this.advance(query, count)
      if (place === END_PLACE) {
        if (step.stop % 2 === 0) query.child.end()
        else query.child.crash(CRASH)
        await turns(WATCH_TURNS + (step.which >> 1))
      }
    }
    this.call(spec(unaborted(1), stopAfterOf(step)))
    await settle()
  }

  /**
   * The host's Stop reaches the call reading a parked child, and its next request follows in the same tick. The abort
   * has killed the child; the call that read it has not yet learned so and still holds the session, which the adapter
   * finds running and so starts a query of its own. A parked round with no call reading it first gets one: the host
   * answers the round in full and calls.
   */
  retake({ key, query }, step) {
    const unaborted = offset => this.signals.map((_, index) => (step.signal + offset + index) % SIGNAL_COUNT)
      .find(index => !this.signals[index].signal.aborted) ?? step.signal
    const spec = signal => ({ key, mode: 'tools', model: this.modelFor(key, step), signal, stopAfter: stopAfterOf(step) })
    if (!this.reads(query.holder)) {
      this.answerRound(key, step.failed, query)
      this.call(spec(unaborted(0)))
    }
    this.abort(query.holder.spec.signal)
    const signal = unaborted(1)
    this.resumedAfterAbort ||= !this.signals[signal].signal.aborted
    this.call(spec(signal))
  }

  /**
   * The child of a parked round ends on its own, crashes, or stays alive while nothing reads it; the host's next
   * request answers the whole round some turns later. When the child ended, the adapter's read of the silent child has come
   * back done or rejected, so the request starts a query instead of resuming the dead one. When it stayed, the request
   * resumes it, whatever heartbeats and other murmurs it sent first.
   */
  async lapse({ key, query }, step, ending = step.which % 2 === 0 ? 'exits' : 'crashes') {
    for (let murmurs = 0; murmurs < LAPSE_MURMURS[step.stop % LAPSE_MURMURS.length]; murmurs += 1) await this.murmur(query, step.stop + murmurs)
    if (ending === 'exits') query.child.end()
    else if (ending === 'crashes') query.child.crash(CRASH)
    await turns(step.which >> 1)
    this.answerRound(key, step.failed, query)
    const signal = this.signals.map((_, index) => (step.signal + index) % SIGNAL_COUNT).find(index => !this.signals[index].signal.aborted) ?? step.signal
    this.call({ key, mode: 'tools', model: this.modelFor(key, step), signal, stopAfter: stopAfterOf(step) })
  }

  /** A message the reader skips; the adapter's watch looks past it and the world settles before the next step. */
  async murmur(query, which) {
    query.child.pushMessage(MURMURS[which % MURMURS.length])
    await settle()
  }

  limit(query) {
    query.child.pushMessage(rateLimit({
      status: 'rejected', rateLimitType: HOLD_WINDOWS[this.hold], overageStatus: 'rejected',
      resetsAt: Math.floor((Date.now() + HOUR_MS) / 1000), isUsingOverage: false,
    }))
  }

  failure(query) {
    query.child.pushMessage(failedResult('the API failed', 500))
  }

  dispatch(query, which) {
    const open = query.announced.filter(id => !query.dispatched.has(id))
    this.ask(query, open[which % open.length])
  }

  /** The child calls the tool of announced call `id`; the handler is parked until the host's result reaches it or the session ends. */
  ask(query, id) {
    query.dispatched.add(id)
    const handler = { query, id, state: 'parked', text: undefined, done: undefined }
    handler.done = (async () => {
      try {
        const client = await this.clientFor(query)
        const result = await client.callTool({ name: 'alpha', arguments: {}, _meta: { [TOOL_USE_ID_META]: id } })
        handler.state = 'answered'
        handler.text = result.content[0].text
      } catch (error) {
        handler.state = 'rejected'
        handler.error = error
      }
      this.log(`handler ${handler.id} ${handler.state}: ${handler.text ?? handler.error?.message}`)
    })()
    this.handlers.push(handler)
    return handler
  }

  keyOf(query) { return this.calls.find(call => call.tag === query.tag).spec.key }

  /** Not yet told to end: the session is still held, or the child's stream is still being read. */
  isLive(query) { return query.child.interrupts === 0 && !query.aborted }

  /** The child process still runs, even when it has been told to stop and its interrupt has not come back. */
  alive(query) { return !query.aborted }

  checkAlive() {
    for (const key of KEYS) {
      const running = this.queries.filter(query => query.stored && this.keyOf(query) === key && this.alive(query))
      if (running.length > 1) {
        this.flag(`session ${key} has ${running.length} live queries: ${running.map(query => `query#${query.number}`).join(', ')}`)
      }
    }
  }

  /** Whether the hold the scenario's limit event sets covers a call on this model; the family comes from the scenario, never from the adapter. */
  covers(model) {
    const family = HOLD_FAMILIES[this.hold]
    return family === undefined || MODELS[model].includes(family)
  }

  /** Once the adapter has recorded a hold, it is the family the scenario's limit event names. */
  checkHold() {
    const { hold } = this.adapter
    if (hold !== undefined && hold.family !== HOLD_FAMILIES[this.hold]) {
      this.flag(`the adapter holds ${hold.family ?? 'every family'} after a limit event for ${HOLD_FAMILIES[this.hold] ?? 'every family'}`)
    }
  }

  /**
   * A round end the child handed the adapter reaches the host through exactly one call: the one that read the query
   * when the round arrived. Rounds on a query that has since been told to end are left out, and so are those on a
   * query a call read that the host walked away from: the host cannot be told what it stopped listening to. A round
   * no call reports leaves the CLI waiting on a tool result for good; one two calls report reaches the host twice.
   */
  checkNoRoundLost() {
    for (const query of this.queries) {
      if (!query.stored || !this.isLive(query)) continue
      const readers = this.calls.filter(call => call.tag === query.tag || call.resumed === query)
      if (readers.some(call => call.abandoned)) continue
      for (const round of query.rounds) {
        if (!round.handedOut) continue
        const reporting = readers.filter(call => finishedWith(call, 'tool-calls') && round.ids.every(id => call.toolCalls.includes(id)))
        if (reporting.length === 1) {
          this.checkRoundUsage(query, round, reporting[0])
          continue
        }
        const through = reporting.length === 0 ? 'no call' : reporting.map(call => call.tag).join(' and ')
        throw this.violation(`round ${round.ids.join(', ')} of query#${query.number} was handed to the adapter and reached the host through ${through}`)
      }
    }
  }

  /** The usage the host gets with a round is the one the child gave at that round's message_start. */
  checkRoundUsage(query, round, call) {
    const reported = call.chunks.at(-2)
    if (reported?.type !== 'usage' || !isDeepStrictEqual(reported.usage, round.usage)) {
      throw this.violation(`${call.tag} reported ${JSON.stringify(reported?.usage)} with round ${round.ids.join(', ')} of query#${query.number}, which the child began with ${JSON.stringify(round.usage)}`)
    }
  }

  /**
   * What a call reports is a sequence of whole blocks: the host assembles a tool call from the start, the argument
   * deltas and the end of one block, so a call that sends a delta outside a block, or its usage or finish inside
   * one, leaves the host a block it cannot assemble.
   */
  checkBlocksFormed() {
    for (const call of this.calls) {
      let open
      for (const chunk of call.chunks) {
        const bad = what => this.violation(`${call.tag} reported ${chunk.type} for block ${chunk.index} ${what}`)
        if (chunk.type === 'block-start') {
          if (open !== undefined) throw bad(`while block ${open} was still open`)
          open = chunk.index
        } else if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call-delta' || chunk.type === 'block-end') {
          if (open !== chunk.index) throw bad(open === undefined ? 'with no block open' : `while block ${open} was open`)
          if (chunk.type === 'block-end') open = undefined
        } else if (open !== undefined && (chunk.type === 'usage' || chunk.type === 'finish')) {
          throw bad(`while block ${open} was still open`)
        }
      }
    }
  }

  /** A call cut off while it read its child never reports that child's answer as complete, whatever else ends it. */
  checkCutOff() {
    for (const query of this.queries) {
      const call = query.cutOff
      if (call !== undefined && finishedWith(call, 'stop')) {
        throw this.violation(`${call.tag} finished stop after query#${query.number} was interrupted under it before its child ended`)
      }
    }
  }

  /** A call that found its parked child ended starts a query of its own or fails; it never finishes a turn the child did not speak. */
  checkNoStopOnEndedChild() {
    for (const call of this.calls) {
      if (call.afterEnd === undefined || call.abandoned || !call.settled) continue
      if (finishedWith(call, 'stop') && !this.queries.some(query => query.tag === call.tag)) {
        throw this.violation(`${call.tag} finished stop after finding its parked child ${call.afterEnd === 'exit' ? 'exited' : 'crashed'}, with no query started`)
      }
    }
  }

  /** A call its signal aborted while it waited on its child ends with that signal's reason, or STREAM_CLOSED if it was cut off first. */
  checkAbortedWhileWaiting() {
    for (const call of this.calls) {
      if (!call.abortedWhileWaiting || call.abandoned || !call.settled) continue
      const { signal } = this.signals[call.spec.signal]
      if (call.error !== signal.reason && call.error?.code !== STREAM_CLOSED) {
        throw this.violation(`${call.tag} ${this.outcomeOf(call)} after sig${call.spec.signal} aborted it while it waited on its child, not the signal's reason`)
      }
    }
  }

  checkQuiescent() {
    this.checkAlive()
    this.checkHold()
    this.check()
    this.checkNoRoundLost()
    this.checkBlocksFormed()
    this.checkCutOff()
    for (const query of this.reaping.splice(0)) {
      if (this.isLive(query)) throw this.violation(`query#${query.number} is still running after the signal of ${query.holder.tag} was aborted`)
    }
    for (const handler of this.handlers) {
      if (handler.state === 'parked' && !this.isLive(handler.query)) {
        throw this.violation(`handler ${handler.id} is still parked on ended query#${handler.query.number}`)
      }
    }
  }

  checkEnded(when) {
    for (const query of this.queries) {
      if (query.child.interrupts !== 1 || !query.aborted) {
        throw this.violation(`${when}: query#${query.number} (${query.tag}) was interrupted ${query.child.interrupts} times and ${query.aborted ? 'aborted' : 'not aborted'}`)
      }
    }
  }

  /** A claim is superseded when a newer call claimed the same key, or a dispose voided every claim, after it was made. */
  superseded(call) {
    return call.claimed && (
      this.calls.some(other => other.claimed && other.spec.key === call.spec.key && other.serial > call.serial)
      || this.disposals.some(serial => serial > call.serial)
    )
  }

  checkCalls() {
    this.checkCutOff()
    this.checkNoStopOnEndedChild()
    this.checkAbortedWhileWaiting()
    for (const call of this.calls) {
      const started = this.queries.filter(query => query.tag === call.tag)
      const closed = call.error?.code === STREAM_CLOSED
      if (started.length > 1) throw this.violation(`${call.tag} started ${started.length} queries`)
      if (call.refusable && started.length > 0) throw this.violation(`${call.tag} started a query while ${this.hold} was held`)
      if (started.some(query => query.spawnedAborted)) throw this.violation(`${call.tag} started a query after its signal was aborted`)
      if (started.length === 0 && !call.expectResume && call.error?.code === QUOTA_EXCEEDED_CODE && !this.covers(call.spec.model)) {
        throw this.violation(`${call.tag} on ${call.spec.model} was refused as over quota, but the hold covers ${HOLD_FAMILIES[this.hold]} only`)
      }
      if (call.expectResume && started.length > 0) throw this.violation(`${call.tag} had results for the parked round and started a new query instead of resuming it`)
      if (closed && started.length === 0 && !call.expectResume && !this.superseded(call)) {
        throw this.violation(`${call.tag} ended ${STREAM_CLOSED} with no query, but no newer call or dispose took its key`)
      }
      const supersededAway = started.length === 0 && closed && this.superseded(call)
      if (!call.expectResume && !call.refusable && !this.disturbed(call) && started.length !== 1 && !supersededAway) {
        throw this.violation(`${call.tag} (${call.fresh ? 'a new prompt' : call.spec.mode}) started ${started.length} queries, not 1`)
      }
      if (call.spec.mode !== 'tools') {
        if (started.some(query => query.stored)) throw this.violation(`${call.tag} (${call.spec.mode}) was offered the tool server`)
        if (call.chunks.some(chunk => chunk.type === 'tool-call-delta' || (chunk.type === 'finish' && chunk.reason.kind === 'tool-calls'))) {
          throw this.violation(`${call.tag} (${call.spec.mode}) announced a tool call`)
        }
      }
      if (!call.settled) throw this.violation(`${call.tag} never ended`)
      const finishes = call.chunks.filter(chunk => chunk.type === 'finish').length
      if (call.error !== undefined) {
        const typed = call.error instanceof LlmError || call.error === CRASH || call.error === this.signals[call.spec.signal].signal.reason
        if (!typed) throw this.violation(`${call.tag} threw an untyped ${call.error.name}: ${call.error.message}`)
        if (finishes !== 0) throw this.violation(`${call.tag} threw after finishing`)
      } else if (!call.abandoned && !(finishes === 1 && call.chunks.at(-1).type === 'finish')) {
        throw this.violation(`${call.tag} ended with ${finishes} finish chunks, the last chunk ${call.chunks.at(-1)?.type}`)
      }
    }
  }

  checkHandlers() {
    for (const handler of this.handlers) {
      if (handler.state === 'parked') throw this.violation(`handler ${handler.id} on query#${handler.query.number} was never answered`)
      if (handler.state === 'rejected') throw this.violation(`handler ${handler.id} rejected: ${handler.error.message}`)
      const allowed = this.answers.has(handler.id) ? [`answer-${handler.id}`, ENDED] : [ENDED]
      if (!allowed.includes(handler.text)) {
        throw this.violation(`handler ${handler.id} got ${JSON.stringify(handler.text)}, expected one of ${JSON.stringify(allowed)}`)
      }
    }
  }

  /**
   * A call may legitimately start no query when its signal fired or a hold was recorded at some point in the run,
   * or when the abort ending fired its signal while it was still waiting for the old child.
   */
  disturbed(call) {
    return this.signalsFired[call.spec.signal] || this.holdRecorded || call.waitingAtEnding
  }

  checkListeners() {
    this.signals.forEach((controller, index) => {
      const count = getEventListeners(controller.signal, 'abort').length
      if (count !== 0) throw this.violation(`signal ${index} still has ${count} abort listeners`)
    })
  }

  /** Let every child that holds its interrupt answer, until none is left; false if a close is still held after that. */
  async answerHeldInterrupts() {
    await settle()
    for (let round = 0; round < RELEASE_ROUNDS; round += 1) {
      const holding = this.queries.filter(query => query.child.held.length > 0)
      if (holding.length === 0) return true
      for (const query of holding) query.child.release()
      await settle()
    }
    return false
  }

  async teardown(ending) {
    await settle()
    this.checkQuiescent()
    this.signalsFired = this.signals.map(controller => controller.signal.aborted)
    this.holdRecorded = this.adapter.hold !== undefined
    if (ending === 'dispose') {
      this.dispose()
      await settle()
      this.check()
      for (const query of this.queries.filter(entry => entry.stored && this.isLive(entry))) {
        throw this.violation(`query#${query.number} (${query.tag}) outlived dispose`)
      }
      await this.closesEnded()
      for (const query of this.queries) query.child.end()
      await this.closesEnded()
      this.checkListeners()
      this.signals.forEach(controller => controller.abort())
    } else {
      for (const call of this.calls) call.waitingAtEnding = !call.settled && !this.queries.some(query => query.tag === call.tag)
      this.abortAll()
      await settle()
      this.checkQuiescent()
      await this.closesEnded()
      this.checkEnded('after every signal fired')
      for (const query of this.queries) query.child.end()
      await this.closesEnded()
      this.dispose()
    }
    await this.closesEnded()
    this.check()
    this.checkCalls()
    this.checkHandlers()
    this.checkEnded('at the end')
  }

  async closesEnded() {
    if (!await this.answerHeldInterrupts()) throw this.violation('a close never ended after its child answered the interrupt')
  }

  /** The flows this run reached, for the guard that fails the test when the generator stops reaching one. */
  reached() {
    const started = call => this.queries.some(query => query.tag === call.tag)
    const hearsOther = call => [...call.afterMurmurs].some(type => type !== HEARTBEAT.type)
    return {
      'a parked round': this.calls.some(call => finishedWith(call, 'tool-calls')),
      'a resume of a parked round': this.calls.some(call => call.expectResume),
      'a handler answered with its result': this.handlers.some(handler => handler.text?.startsWith('answer-')),
      'a call refused during a hold': this.calls.some(call => call.refusable),
      'a call a hold did not cover, started during it': this.calls.some(call => call.uncovered && started(call)),
      'a new prompt after a parked round': this.calls.some(call => call.parkedBefore && call.fresh && call.spec.mode === 'tools'),
      'an abort that ended a parked child': this.abortedParked,
      'a call that arrived while the old child was closing': this.calls.some(call => call.claimed && call.closingBefore),
      'a call that waited for the old child and then started': this.calls.some(call => call.claimed && call.closingBefore && started(call)),
      'a call superseded while it waited': this.calls.some(call => call.claimed && !started(call) && call.error?.code === STREAM_CLOSED),
      'a call cut off while it read its child': this.queries.some(query => query.cutOff !== undefined),
      'a call aborted while it waited on its child': this.calls.some(call => call.abortedWhileWaiting === true),
      'a call the host stopped reading right after the usage chunk of a tool round': this.calls.some(call => (
        call.abandoned && call.chunks.at(-1)?.type === 'usage'
        && call.chunks.some(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call'))),
      'a call that found another still reading the query of its key, and started one of its own': this.calls.some(call => call.foundReader && started(call)),
      'a call whose results answered only part of the parked round, and started a query': this.calls.some(call => call.partial && started(call)),
      'a call in the tick after the signal of the call reading the query fired, that started a query': this.resumedAfterAbort,
      'a resume of a parked round whose child had exited, that started a query': this.calls.some(call => call.afterEnd === 'exit' && started(call)),
      'a resume of a parked round whose child had crashed, that started a query': this.calls.some(call => call.afterEnd === 'crash' && started(call)),
      'a resume of a parked round whose child sent heartbeats and exited, that started a query': this.calls.some(call => call.afterEnd === 'exit' && call.afterMurmurs.has(HEARTBEAT.type) && started(call)),
      'a resume of a parked round whose child sent heartbeats and crashed, that started a query': this.calls.some(call => call.afterEnd === 'crash' && call.afterMurmurs.has(HEARTBEAT.type) && started(call)),
      'a resume of a parked round whose child sent a message other than a heartbeat and exited, that started a query': this.calls.some(call => call.afterEnd === 'exit' && hearsOther(call) && started(call)),
      'a resume of a parked round whose child sent a message other than a heartbeat and crashed, that started a query': this.calls.some(call => call.afterEnd === 'crash' && hearsOther(call) && started(call)),
      'a resume of a parked round whose child, still alive, had sent heartbeats': this.calls.some(call => call.resumedAfterBeats === true),
    }
  }

  async cleanup() {
    this.signals.forEach(controller => controller.abort())
    for (const query of this.queries) query.child.end()
    await this.answerHeldInterrupts()
    for (const query of this.queries) query.child.end()
    await this.answerHeldInterrupts()
    await Promise.allSettled(this.clients.map(client => client.close()))
  }
}

const PAUSES = fc.constantFrom('settle', 0, 1, 2, 4)

const MOVE_WEIGHTS = {
  call: 55, resume: 24, toolUse: 30, advance: 5, takeover: 20, retake: 10, lapse: 90, linger: 38, outrun: 6, murmur: 15, dispatch: 14, answer: 8, answers: 8, partial: 50, text: 4, say: 45,
  toolless: 3, detached: 3, exit: 3, hang: 4, release: 5, abort: 18, limit: 4, develop: 1, dispose: 1, crash: 1, failure: 1,
}

const STEP = fc.record({
  kind: fc.constantFrom(...Object.entries(MOVE_WEIGHTS).flatMap(([kind, weight]) => Array(weight).fill(kind))),
  key: fc.nat(KEYS.length - 1),
  signal: fc.nat(SIGNAL_COUNT - 1),
  model: fc.nat(MODEL_NAMES.length - 1),
  same: fc.constantFrom(true, true, true, false),
  which: fc.nat(3),
  stop: fc.nat(11),
  failed: fc.boolean(),
  pause: PAUSES,
})

const SCENARIO = fc.record({
  hold: fc.constantFrom('opus', 'sonnet', 'all'),
  ending: fc.constantFrom('abort', 'dispose'),
  abortEnds: fc.constantFrom('end', 'reject'),
  steps: fc.array(STEP, { minLength: 1, maxLength: 44, size: 'max' }),
})

/** How many murmurs a lapse's child sends before it ends; the step's `stop` picks one. */
const LAPSE_MURMURS = [0, 2, 2, 3]

/** Where in the child's round a takeover lands the newest resume; the step's `stop` picks one. */
const TAKEOVER_PLACES = ['before the child said anything', 'after message_start', 'between tool blocks', 'as the child says message_stop', 'as the child crashes']
const STOP_PLACE = 3
const CRASH_PLACE = 4
const END_PLACE = 5

/** The turns after a child's end before the watch has taken it (see noteEndRead); a request that lands sooner resumes the child. */
const WATCH_TURNS = 3

/** Play one scenario against a fresh world and check every invariant; hands back the world and the flows it reached. */
const play = async scenario => {
  world = new World(scenario.hold, scenario.abortEnds)
  running = world
  let passed = false
  try {
    for (const step of scenario.steps) {
      const moving = world.apply(step)
      if (moving instanceof Promise) await moving
      if (step.pause === 'settle') {
        await settle()
        world.checkQuiescent()
      } else {
        await turns(step.pause)
        world.check()
      }
    }
    await world.teardown(scenario.ending)
    passed = true
    return { world, reached: world.reached() }
  } finally {
    await world.cleanup()
    await retire(world, passed)
  }
}

test('no interleaving of child events, harness calls and teardown breaks the bridge', { timeout: Math.max(120_000, RUNS * 10) }, async () => {
  const reachedRuns = {}
  await fc.assert(fc.asyncProperty(SCENARIO, async scenario => {
    const { reached } = await play(scenario)
    for (const [flow, hit] of Object.entries(reached)) reachedRuns[flow] = (reachedRuns[flow] ?? 0) + (hit ? 1 : 0)
  }), { seed: SEED, numRuns: RUNS })

  if (RUNS < COVERAGE_MIN_RUNS) return
  const missed = Object.entries(reachedRuns).filter(([, count]) => count < RUNS * COVERAGE_MIN_FRACTION)
    .map(([flow, count]) => `"${flow}" in ${count} of ${RUNS} runs`)
  assert.deepEqual(missed, [], `the generator reached these flows in under ${COVERAGE_MIN_FRACTION * 100}% of the runs`)
})

test('the macrotask guard flags a timer and an Immediate that is not settle\'s, and lets settle pass', async () => {
  const flags = []
  running = { label: 'the guard test', flag: message => flags.push(message) }
  try {
    await settle()
    assert.deepEqual(flags, [])
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(flags.map(flag => /^(\w+) fired/.exec(flag)?.[1]), ['Timeout', 'Immediate'])
    assert.deepEqual(strays, [])
  } finally {
    running = undefined
  }
})

/** A stand-in for a run that makes timers under its own label. */
const fakeRun = (label, flag = () => {}) => ({ label, flag, violation: message => new Error(message) })

test('the macrotask guard blames the run that made a timer, not the run it fires in', async () => {
  const flags = []
  const earlier = fakeRun('run 0', message => flags.push(message))
  const later = fakeRun('run 1', message => flags.push(message))
  running = earlier
  const fired = new Promise(resolve => setTimeout(resolve, 0))
  running = later
  try {
    await fired
    assert.deepEqual(flags, [])
    await assert.rejects(retire(earlier, true), /^Error: run 0 left a Timeout that fired after it ended, in run 1: Timeout fired/)
  } finally {
    running = undefined
  }
})

test('a run that leaves a timer pending fails, naming itself, however long the timer is, and the next run is clean', async () => {
  const leaker = fakeRun('run 0')
  running = leaker
  setTimeout(() => {}, 60_000)
  await assert.rejects(retire(leaker, true), /^Error: run 0 left a Timeout still pending when it ended$/)
  assert.deepEqual([...pending.values()].map(timer => timer.owner.label), [])

  const next = fakeRun('run 1')
  running = next
  await retire(next, true)
  assert.deepEqual(strays, [])
})

test('a run that leaves an Immediate fails, naming itself', async () => {
  const leaker = fakeRun('run 0')
  running = leaker
  setImmediate(() => {})
  await assert.rejects(retire(leaker, true), /^Error: run 0 left a Immediate that fired after it ended, in no run: Immediate fired/)
})

test('a run that already failed drops what it left pending and fails no one else', async () => {
  const failed = fakeRun('run 0')
  running = failed
  setTimeout(() => {}, 20)
  await retire(failed, false)
  assert.deepEqual([...pending.values()].map(timer => timer.owner.label), [])
  await new Promise(resolve => setTimeout(resolve, 40))
  await retire(fakeRun('run 1'), true)
  assert.deepEqual(strays, [])
})

test('play ends its run through retire, so the run that leaves a timer is the one that fails', async () => {
  const { cleanup } = World.prototype
  World.prototype.cleanup = function leakingCleanup() {
    setTimeout(() => {}, 60_000)
    return cleanup.call(this)
  }
  try {
    await assert.rejects(play({ hold: 'opus', ending: 'abort', abortEnds: 'end', steps: [step('call')] }), /^Error: run \d+ left a Timeout still pending when it ended\n\ntrace:/)
  } finally {
    World.prototype.cleanup = cleanup
  }
})

const step = (kind, extra = {}) => ({ kind, key: 0, signal: 0, model: 0, which: 0, stop: 0, failed: false, pause: 'settle', ...extra })

/** A call lands as the child crashes, while the call that read the child has not reported its round: the record is still running, so the call starts a query of its own. */
const CALL_AS_THE_CHILD_CRASHES = [
  step('call'),
  step('advance', { which: 1 }),
  step('takeover', { stop: 4 }),
]

/** A call lands in the middle of the child's round, with the call that reads it still waiting for the rest. */
const CALL_IN_THE_MIDDLE_OF_A_ROUND = [
  step('call'),
  step('advance', { which: 1 }),
  step('advance', { which: 1 }),
  step('takeover', { stop: 2 }),
]

/** A resume takes the parked child, which says a round whole and then ends; the host then answers the round in full and calls, after its own pause. */
const endAfterRound = (kind, pause) => [
  step('call'),
  step('toolUse'),
  step('answer'),
  step('resume'),
  step('advance'),
  step('advance'),
  step('advance'),
  step('toolUse'),
  step(kind, { pause: 0 }),
  step('answers', { pause }),
  step('resume'),
]

const REGRESSIONS = [
  ['a call as the child crashes, while the call that read it has not reported its round, starts a query', CALL_AS_THE_CHILD_CRASHES, { found: 1, queries: 2, resumes: 0 }],
  ['a call in the middle of the child\'s round, while the call that read it waits for the rest, starts a query', CALL_IN_THE_MIDDLE_OF_A_ROUND, { found: 1, queries: 2, resumes: 0 }],
  ['a resume after the child crashed, once the watch took the crash, starts a query', endAfterRound('crash', 4), { afterEnd: 'crash', queries: 2, resumes: 1 }],
  ['a resume after the child exited, once the watch took the exit, starts a query', endAfterRound('exit', 4), { afterEnd: 'exit', queries: 2, resumes: 1 }],
]

for (const [name, steps, expected] of REGRESSIONS) {
  test(`regression: ${name}`, async () => {
    const { world: played } = await play({ hold: 'opus', ending: 'abort', abortEnds: 'end', steps })
    assert.deepEqual({
      found: played.calls.filter(call => call.foundReader).length,
      afterEnd: played.calls.filter(call => call.afterEnd !== undefined).map(call => call.afterEnd)[0],
      queries: played.queries.length,
      resumes: played.calls.filter(call => call.expectResume).length,
    }, { found: 0, afterEnd: undefined, ...expected })
  })
}

/** Every kind of thing a child says, once: a round of tool calls, each murmur, a text turn, a rate-limit stop and a failed result. */
const CHILD_SAYS_EVERYTHING = [
  step('call'),
  step('toolUse'),
  step('answer'),
  ...MURMURS.map((_, stop) => step('murmur', { stop })),
  step('text'),
  step('limit'),
  step('failure'),
]

/**
 * The classes of message the scenario above makes the child say; a new class, or one that goes missing, fails the test.
 * The murmurs also say a rate-limit report and a success result, so the class set alone cannot tell whether limit() or failure() spoke.
 */
const CLASSES_THE_CHILD_SAYS = [
  'assistant', 'rate_limit_event', 'result/success', 'stream_event/content_block_delta/input_json_delta',
  'stream_event/content_block_delta/text_delta', 'stream_event/content_block_start/text', 'stream_event/content_block_start/tool_use',
  'stream_event/content_block_stop', 'stream_event/message_start', 'stream_event/message_stop', 'system/status', 'tool_progress', 'user',
]

test('every message the child says is of a shape the recorded wire shows', async () => {
  const { world: played } = await play({ hold: 'opus', ending: 'abort', abortEnds: 'end', steps: CHILD_SAYS_EVERYTHING })
  const said = played.queries.flatMap(query => query.child.sent)
  assert.deepEqual([...new Set(said.flatMap(problemsWith))], [])
  assert.deepEqual([...new Set(said.map(classOf))].sort(), CLASSES_THE_CHILD_SAYS, 'the child said something other than CLASSES_THE_CHILD_SAYS: a class that goes missing, or a new one, is not held to the wire')
  assert.ok(said.some(message => message.type === 'rate_limit_event' && message.rate_limit_info.status === 'rejected'), 'limit() said no rejected rate-limit report: its message is not held to the wire')
  assert.ok(said.some(message => message.type === 'result' && message.is_error === true && message.result === 'the API failed'), 'failure() said no failed result: its message is not held to the wire')
})
