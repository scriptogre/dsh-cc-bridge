/**
 * The live compatibility test, tested offline: the rule it holds the bridge to, the invariants (each shown able to fail on a
 * mutant trace), the parsers at its boundaries, the driver against a fake dsh, the record and the guard on what the README
 * may claim, and the opt-in guard that keeps it out of npm test and CI. Nothing here reaches the account or installs dsh.
 *
 * Run with: node --experimental-test-module-mocks --test tests/live-compat.test.mjs
 */

import { test as nodeTest } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { Duplex } from 'node:stream'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describePlan, fingerprintOf, planFor, seenOf } from '../src/continuity.ts'
import { catalogueFromModels } from '../src/models.ts'
import { MODEL_INFOS } from './support/model-infos.mjs'
import { startDsh } from '../scripts/live-compat/acp.ts'
import { claimsProblems } from '../scripts/live-compat/claims.ts'
import { leadGroup, runningId } from '../scripts/live-compat/group.ts'
import {
  parseAcpLine, parseDecisionLine, parseModelOptions, parseObserverLine, parseTranscript,
} from '../scripts/live-compat/events.ts'
import { evaluate, expectedPerStep, verdictsOf } from '../scripts/live-compat/invariants.ts'
import { DEFAULT_VERSIONS, exitCodeOf, parseArgs } from '../scripts/live-compat/main.ts'
import {
  formatRecord, mergeResult, parseRecord, renderMarkdown, renderSummary, statusOf, toRecordResult, updateRecordFile,
} from '../scripts/live-compat/record.ts'
import { expectedAfter, expectedDecisions } from '../scripts/live-compat/rule.ts'
import { play, sliceOf } from '../scripts/live-compat/run.ts'
import {
  CHECK_IDS, MODEL, MODEL_NAME, PROVIDER, REQUEST_CAP, buildScenario, plannedRequests, requestsOf,
} from '../scripts/live-compat/scenario.ts'
import {
  RUN_PREFIX, acquireLock, assertIsolated, createRunDir, createTeardown, cwdOf, descendantsOf, encodeCwd, factsOf, killGroup,
  liveProcesses, ownTranscriptDir, ownershipOf, parseMembers, parsePs, processTable, removeOwnTranscripts, signalGroup, sweepStale, tempBase,
} from '../scripts/live-compat/sandbox.ts'
import { dynamicImportsOf, staticImportsOf } from './support/import-scan.mjs'
import { runMain, withTemp } from './support/run-harness.mjs'

const TEST_TIMEOUT_MS = 20_000
const test = (name, body) => nodeTest(name, { timeout: TEST_TIMEOUT_MS }, body)

const MODELS = catalogueFromModels(MODEL_INFOS)

const ROOT = resolve(import.meta.dirname, '..')
const SCRIPT = join(ROOT, 'scripts', 'live-compat.mjs')
const FAKE_DSH = join(import.meta.dirname, 'support', 'fake-dsh.mjs')
const QUINT = readFileSync(join(ROOT, 'specs', 'session-continuity', 'session.qnt'), 'utf8')

const SEED = 'a1b2c3'
const SCENARIO = buildScenario(SEED, '/work')
const WORD = `PLUM-${SEED}`
const TOKEN_A = `TOKEN-A-${SEED}`
const TOKEN_B = `TOKEN-B-${SEED}`

const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

/** Polls `test` until it holds or the deadline passes, and says what it was waiting for. */
const until = async (test, what, limitMs = 10_000) => {
  const deadline = Date.now() + limitMs
  while (!test()) {
    assert.ok(Date.now() < deadline, `deadline passed waiting for ${what}`)
    await pause(20)
  }
}

test('the scenario is data: seven steps, nine requests, under the cap, on a 5.5 model that MODELS names', () => {
  assert.equal(SCENARIO.steps.length, 7)
  assert.equal(plannedRequests(SCENARIO), 9)
  assert.ok(plannedRequests(SCENARIO) <= REQUEST_CAP)
  assert.match(MODEL, /^claude-[a-z]+-5-5$/)
  assert.equal(MODELS.find(entry => entry.id === MODEL)?.name, MODEL_NAME)
  assert.deepEqual(SCENARIO.steps.map(step => requestsOf(step)), [1, 1, 1, 2, 2, 1, 1])
  assert.deepEqual([...new Set(SCENARIO.steps.map(step => step.check))].toSorted(), CHECK_IDS.filter(id => id !== 'load' && id !== 'ambient').toSorted())
})

test('every nonce is unique, none is inside another, and each appears once in its own prompt', () => {
  const nonces = SCENARIO.steps.map(step => step.nonce)
  assert.equal(new Set(nonces).size, nonces.length)
  for (const nonce of nonces) assert.equal(nonces.filter(other => other.includes(nonce)).length, 1)
  for (const step of SCENARIO.steps) assert.equal(step.prompt.split(step.nonce).length - 1, 1)
})

test('the witnesses and invariants the scenario and the checks name exist in session.qnt', () => {
  const witnesses = new Set(SCENARIO.steps.flatMap(step => step.witnesses))
  assert.deepEqual([...witnesses].toSorted(), ['wAbortFlight', 'wDeliver', 'wResumeAcrossTurns'])
  for (const name of [...witnesses, 'SEEN_MATCHES', 'NO_LOST_RESULT', 'NO_SEND_AFTER_OUTPUT_ON_FALLBACK', 'ONE_HOLDER', 'NO_STRAY_TURN']) {
    assert.match(QUINT, new RegExp(`^ {2}val ${name}\\b`, 'm'), name)
  }
})

/** Every abstract situation the oracle covers, built the way continuity.test.mjs builds them, and what planFor says. */
test('the oracle equals planFor on every abstract situation', () => {
  const user = text => ({ role: 'user', parts: [`<user>\n${text}\n</user>`] })
  const assistant = text => ({ role: 'assistant', parts: [`<assistant>\n${text}\n</assistant>`] })
  const tool = id => ({ role: 'tool', id, parts: [`<tool_result id="${id}"></tool_result>`], result: { content: [] } })
  const input = { model: MODEL, effort: undefined, cwd: '/work', instructions: [], system: undefined, tools: [] }
  const fingerprint = fingerprintOf(input)
  const seen = [user('one'), assistant('two')]
  const record = state => ({ fingerprint, query: { alive: true, answered: new Set() }, cliSession: 'cli-1', seen: seenOf(seen), state, sentCalls: [], awaitAck: new Map() })
  const planned = (previous, history) => {
    const plan = planFor(previous === 'none' || previous === 'aborted' ? undefined : record(previous === 'tool-calls' ? { kind: 'parked', calls: ['c1'] } : { kind: 'idle' }), fingerprint, history)
    return `${plan.mode}/${plan.reason}`
  }
  const describe = expected => `${expected.mode}/${expected.reason}`
  assert.equal(planned('none', [...seen, user('three')]), describe(expectedAfter('none')))
  assert.equal(planned('aborted', [...seen, user('three')]), describe(expectedAfter('aborted')))
  assert.equal(planned('clean-end', [...seen, user('three')]), describe(expectedAfter('clean-end')))
  assert.equal(planned('tool-calls', [...seen, tool('c1')]), describe(expectedAfter('tool-calls')))
  assert.deepEqual(expectedDecisions('none', ['clean-end', 'tool-calls', 'tool-calls', 'clean-end']).map(describe),
    ['fresh/no-record', 'resume/prefix', 'deliver/prefix', 'deliver/prefix'])
  assert.deepEqual(expectedDecisions('aborted', ['clean-end']).map(describe), ['fresh/no-record'])
})

/** What describePlan prints for each shape of plan parses back to the same decision: a log-format change fails here, offline. */
test('every plan describePlan prints parses into the decision it describes', () => {
  const fresh = reason => ({ mode: 'fresh', reason })
  const continued = (mode, from) => ({ mode, reason: 'prefix', record: { seen: { length: from } } })
  const plans = [
    fresh('no-record'), fresh('running'), fresh('query-gone'), fresh('answered-by-cli'), fresh('results-mismatch'), fresh('tail-empty'),
    fresh('tail-not-user'), fresh('no-session'), fresh('miss-fallback'), fresh('fingerprint:model,tools'), fresh('chain-mismatch:3'),
    continued('resume', 14), continued('deliver', 0),
  ]
  for (const plan of plans) {
    const parsed = parseDecisionLine(describePlan(plan, 'xxxxa1b2c3d4'))
    assert.ok(parsed.ok, JSON.stringify(plan))
    assert.deepEqual([parsed.value.mode, parsed.value.reason, parsed.value.from, parsed.value.session], [plan.mode, plan.reason, plan.mode === 'fresh' ? undefined : plan.record.seen.length, 'a1b2c3d4'])
  }
})

test('a line that is not a decision is a parse error, never a skip', () => {
  for (const line of [
    'claude-bridge session: mode=fresh reason=no-record from=3 session=a1b2c3d4',
    'claude-bridge session: mode=resume reason=prefix session=a1b2c3d4',
    'claude-bridge session: mode=sideways reason=prefix from=1 session=a1b2c3d4',
    'claude-bridge session: mode=fresh reason=no-record session=short',
    'claude-bridge cli: id=a1b2c3d4',
  ]) {
    const parsed = parseDecisionLine(line)
    assert.equal(parsed.ok, false, line)
    assert.equal(parsed.error.source, 'bridge-log')
  }
})

test('observer events parse, and anything else is a parse error', () => {
  assert.deepEqual(parseObserverLine('{"t":"observer-up"}').value, { t: 'observer-up' })
  assert.deepEqual(parseObserverLine('{"t":"log","level":"info","logger":"claude-bridge","text":"x"}').value, { t: 'log', level: 'info', logger: 'claude-bridge', text: 'x' })
  assert.deepEqual(parseObserverLine('{"t":"chunk","attempt":"a","kind":"text-delta"}').value, { t: 'chunk', attempt: 'a', kind: 'text-delta' })
  assert.deepEqual(parseObserverLine('{"t":"frame","frame":"end","attempt":"a","outcome":"committed"}').value, { t: 'frame', frame: 'end', attempt: 'a', outcome: 'committed' })
  assert.deepEqual(parseObserverLine('{"t":"frame","frame":"start","attempt":"a"}').value.outcome, undefined)
  for (const line of ['not json', '[]', '{}', '{"t":"mystery"}', '{"t":"log","level":"info"}', '{"t":"chunk","attempt":"a"}', '{"t":"frame","frame":"end"}']) {
    const parsed = parseObserverLine(line)
    assert.equal(parsed.ok, false, line)
    assert.equal(parsed.error.source, 'observer')
  }
})

test('ACP messages parse into responses, failures, updates and requests, and anything else is a parse error', () => {
  const parse = value => parseAcpLine(JSON.stringify(value))
  assert.deepEqual(parse({ jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } }).value, { kind: 'response', id: 3, result: { stopReason: 'end_turn' } })
  assert.deepEqual(parse({ jsonrpc: '2.0', id: 3, error: { code: -1, message: 'no' } }).value, { kind: 'failure', id: 3, message: 'no' })
  const update = body => parse({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: body } }).value.update
  assert.deepEqual(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } }), { kind: 'message', text: 'hi' })
  assert.deepEqual(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'image' } }), { kind: 'other', name: 'agent_message_chunk' })
  assert.deepEqual(update({ sessionUpdate: 'tool_call', toolCallId: 'c', title: 'read' }), { kind: 'tool-call', id: 'c', title: 'read' })
  assert.deepEqual(update({ sessionUpdate: 'tool_call_update', toolCallId: 'c', status: 'completed' }), { kind: 'tool-update', id: 'c', status: 'completed' })
  assert.deepEqual(update({ sessionUpdate: 'usage_update' }), { kind: 'other', name: 'usage_update' })
  assert.deepEqual(parse({ jsonrpc: '2.0', method: 'other/note' }).value, { kind: 'update', update: { kind: 'other', name: 'other/note' } })
  assert.deepEqual(parse({ jsonrpc: '2.0', id: 'p1', method: 'session/request_permission', params: { toolCall: { toolCallId: 'c' } } }).value, { kind: 'request', id: 'p1', method: 'session/request_permission', toolCallId: 'c' })
  for (const line of ['not json', '{"id":1}', '{"jsonrpc":"2.0","result":1}', '{"jsonrpc":"2.0","method":"session/update","params":{}}',
    '{"jsonrpc":"2.0","method":"session/update","params":{"update":{}}}', '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"tool_call"}}}',
    '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"tool_call_update","toolCallId":"c"}}}', '{"jsonrpc":"2.0","id":true,"method":"x"}']) {
    const parsed = parseAcpLine(line)
    assert.equal(parsed.ok, false, line)
    assert.equal(parsed.error.source, 'acp')
  }
})

const MODEL_RESULT = {
  sessionId: 'abc',
  configOptions: [{
    id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: '["claude-bridge","claude-haiku-5-5"]',
    options: [{ group: 'claude-bridge', name: 'Claude', options: [{ value: '["claude-bridge","claude-fable-5-2"]', name: 'a' }, { value: '["claude-bridge","claude-haiku-5-5"]', name: 'b' }, { value: 'broken', name: 'c' }] }],
  }],
}

test('the model option of session/new gives the current model and what is offered', () => {
  assert.deepEqual(parseModelOptions(MODEL_RESULT).value, { provider: 'claude-bridge', model: 'claude-haiku-5-5', offered: ['claude-bridge/claude-fable-5-2', 'claude-bridge/claude-haiku-5-5'] })
  for (const result of [undefined, {}, { configOptions: [] }, { configOptions: [{ id: 'model', currentValue: 'x' }] }, { configOptions: [{ id: 'model', currentValue: '["one"]' }] }]) {
    const parsed = parseModelOptions(result)
    assert.equal(parsed.ok, false)
    assert.equal(parsed.error.source, 'acp')
  }
  assert.deepEqual(parseModelOptions({ configOptions: [{ id: 'model', currentValue: '["p","m"]', options: 'none' }] }).value.offered, [])
})

const entry = body => JSON.stringify({ sessionId: 's', accountUuid: 'ACCOUNT-SECRET', organizationUuid: 'ORG-SECRET', ...body })
const textEntry = (type, text, extra = {}) => entry({ type, message: { role: type, content: text, model: type === 'assistant' ? MODEL : undefined }, ...extra })

test('a transcript keeps prompts, requests, models and tool ids, and nothing that names the account', () => {
  const lines = [
    entry({ type: 'summary', summary: 'ignored' }),
    textEntry('user', 'first prompt'),
    entry({ type: 'assistant', requestId: 'req_1', message: { role: 'assistant', model: MODEL, content: [{ type: 'text', text: 'hi' }, { type: 'tool_use', id: 'toolu_1', name: 'mcp__x__read', input: {} }] } }),
    entry({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }, { type: 'text', text: 'second prompt' }] } }),
    entry({ type: 'assistant', requestId: 'req_2', message: { role: 'assistant', model: '<synthetic>', content: 'done' } }),
    '{"type":"user","message":{"content":"cut o',
  ]
  const parsed = parseTranscript('sess-1', lines.join('\n'))
  assert.ok(parsed.ok)
  const session = parsed.value
  assert.deepEqual([session.id, session.prompts, session.toolUses, session.toolResults, session.startsWithUser, session.truncatedTail],
    ['sess-1', ['first prompt', 'second prompt'], ['toolu_1'], ['toolu_1'], true, true])
  assert.deepEqual([...session.requests], [['req_1', MODEL], ['req_2', '<synthetic>']])
  assert.deepEqual([...session.models].toSorted(), ['<synthetic>', MODEL])
  assert.doesNotMatch(JSON.stringify([session, [...session.requests], [...session.models]]), /SECRET/)
})

test('a transcript that starts with an assistant entry says so, and a malformed entry is a parse error', () => {
  assert.equal(parseTranscript('s', [textEntry('assistant', 'x', { requestId: 'r' }), textEntry('user', 'y')].join('\n')).value.startsWithUser, false)
  for (const lines of [
    ['not json', textEntry('user', 'y')],
    [entry({ type: 'user' })],
    [entry({ type: 'assistant', message: { content: 'x' } })],
    [entry({ type: 'user', message: { content: [{ type: 'tool_result' }] } })],
    [entry({ type: 'assistant', requestId: 'r', message: { model: MODEL, content: [{ type: 'tool_use' }] } })],
  ]) {
    const parsed = parseTranscript('s', lines.join('\n'))
    assert.equal(parsed.ok, false, lines.join('|'))
    assert.equal(parsed.error.source, 'transcript')
  }
  assert.doesNotMatch(parseTranscript('s', ['not json', textEntry('user', 'y')].join('\n')).error.why, /SECRET/)
})

const decision = (mode, reason, from) => ({ mode, reason, from, session: 'deadbeef' })
const FRESH = decision('fresh', 'no-record', undefined)
const RESUME = decision('resume', 'prefix', 5)
const DELIVER = decision('deliver', 'prefix', 7)

const stepTrace = (index, patch) => ({
  index, stopReason: 'end_turn', reply: '', decisions: [], attempts: 1, textDeltas: 0, toolCalls: [], toolDone: [], toolOrder: [],
  deltasAtCancel: undefined, holdersAtCancel: undefined, holdersAfter: 0, ...patch,
})

const reading = (...ids) => ({ toolCalls: ids.map(id => ({ id, title: 'read' })), toolDone: ids.map(id => ({ id, status: 'completed' })) })

const userBlock = nonce => `<user>\n[ref ${nonce}] a prompt\n</user>`
const nonceOf = index => SCENARIO.steps[index - 1].nonce

const cliSession = (id, { nonces, replay = false, requests, toolUses = [], toolResults = toolUses, models = [MODEL], startsWithUser = true }) => ({
  id,
  prompts: replay
    ? [`<dsh_instructions>x</dsh_instructions>\n<conversation>\n${nonces.map(index => `${userBlock(nonceOf(index))}\n<assistant>\nI saw [ref ${nonceOf(index)}]\n</assistant>`).join('\n')}\n</conversation>`]
    : nonces.map(index => userBlock(nonceOf(index))),
  requests: new Map(requests.map(request => [request, MODEL])),
  models: new Set(models),
  toolUses,
  toolResults,
  startsWithUser,
  truncatedTail: false,
})

const goldenSteps = () => [
  stepTrace(1, { decisions: [FRESH] }),
  stepTrace(2, { decisions: [RESUME] }),
  stepTrace(3, { decisions: [RESUME], reply: `WORD ${WORD}` }),
  stepTrace(4, { attempts: 2, decisions: [RESUME, DELIVER], ...reading('t1'), toolOrder: ['call', 'done'], reply: `SEEN ${TOKEN_A}` }),
  stepTrace(5, { attempts: 2, decisions: [RESUME, DELIVER], ...reading('t2', 't3'), toolOrder: ['call', 'call', 'done', 'done'], reply: `BOTH ${TOKEN_A} ${TOKEN_B}` }),
  stepTrace(6, { stopReason: 'cancelled', decisions: [RESUME], textDeltas: 5, deltasAtCancel: 3, holdersAtCancel: 1 }),
  stepTrace(7, { decisions: [FRESH], reply: `WORD ${WORD}` }),
]

const golden = () => ({
  live: true,
  loaded: { provider: PROVIDER, model: MODEL, offered: [`${PROVIDER}/${MODEL}`] },
  steps: goldenSteps(),
  stoppedBecause: undefined,
  budgetExceeded: undefined,
  parseErrors: [],
  bridgeLogs: [],
  sessions: [
    cliSession('11111111-aaaa', { nonces: [1, 2, 3, 4, 5, 6], requests: ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8'], toolUses: ['u1', 'u2', 'u3'] }),
    cliSession('22222222-bbbb', { nonces: [1, 2, 3, 4, 5, 6, 7], replay: true, requests: ['r9'] }),
  ],
})

const mutant = edit => {
  const trace = structuredClone(golden())
  edit(trace)
  return trace
}

const invariantsOf = trace => [...new Set(evaluate(SCENARIO, trace).map(item => item.invariant))].toSorted()

test('the golden trace has no finding and every check passes', () => {
  assert.deepEqual(evaluate(SCENARIO, golden()), [])
  assert.deepEqual(verdictsOf(SCENARIO, golden(), []).map(result => [result.id, result.verdict]), CHECK_IDS.map(id => [id, 'pass']))
  assert.deepEqual(expectedPerStep(golden().steps), [['fresh/no-record'], ['resume/prefix'], ['resume/prefix'], ['resume/prefix', 'deliver/prefix'], ['resume/prefix', 'deliver/prefix'], ['resume/prefix'], ['fresh/no-record']])
})

/** One mutant per invariant: each breaks the golden trace one way, and the invariant of that name, and no other, reports it. */
const MUTANTS = [
  ['the CLI forked on resume (SEEN of step 2 onward in a second session)', 'ONE_SESSION (live)', trace => {
    trace.sessions[0] = cliSession('11111111-aaaa', { nonces: [1], requests: ['r1'] })
    trace.sessions.splice(1, 0, cliSession('33333333-cccc', { nonces: [1, 2, 3, 4, 5, 6], requests: ['r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8'], toolUses: ['u1', 'u2', 'u3'] }))
  }],
  ['a deliver became a resume', 'SEEN_MATCHES', trace => { trace.steps[3].decisions = [RESUME, RESUME] }],
  ['the call after the cancel resumed', 'SEEN_MATCHES', trace => { trace.steps[6].decisions = [RESUME] }],
  ['a prompt reached the CLI session twice', 'SEEN_MATCHES', trace => { trace.sessions[0].prompts.push(userBlock(nonceOf(3))) }],
  ['the history after the cancel lacks the interrupted prompt', 'SEEN_MATCHES', trace => {
    trace.sessions[1] = cliSession('22222222-bbbb', { nonces: [1, 2, 3, 4, 5, 7], replay: true, requests: ['r9'] })
  }],
  ['the CLI answered with no dsh attempt behind it', 'NO_STRAY_TURN', trace => { trace.sessions[0].requests.set('r99', MODEL) }],
  ['an assistant entry came first in a session', 'NO_STRAY_TURN', trace => { trace.sessions[0].startsWithUser = false }],
  ['a call fell back to a fresh query after output', 'NO_SEND_AFTER_OUTPUT_ON_FALLBACK', trace => { trace.steps[2].decisions = [decision('fresh', 'miss-fallback', undefined)] }],
  ['a CLI process was left running after a turn', 'ONE_HOLDER', trace => { trace.steps[2].holdersAfter = 1 }],
  ['two CLI processes held the session at the cancel', 'ONE_HOLDER', trace => { trace.steps[5].holdersAtCancel = 2 }],
  ['a tool result never reached dsh', 'NO_LOST_RESULT', trace => { trace.steps[3].toolDone = [] }],
  ['the CLI session has a tool_use without a tool_result', 'NO_LOST_RESULT', trace => { trace.sessions[0].toolResults = ['u1', 'u2'] }],
  ['the session after the cancel is the cancelled one', 'ABORT_STARTS_FRESH (live)', trace => {
    trace.sessions = [cliSession('11111111-aaaa', { nonces: [1, 2, 3, 4, 5, 6, 7], requests: ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9'], toolUses: ['u1', 'u2', 'u3'] })]
  }],
  ['a request ran on another model', 'MODEL_IS_HAIKU (live)', trace => { trace.sessions[0].models.add('claude-sonnet-4-6') }],
  ['the current model is on another provider', 'LOADED (live)', trace => { trace.loaded = { provider: 'deepseek-official', model: MODEL, offered: [`${PROVIDER}/${MODEL}`] } }],
  ['the current model is another one of the bridge', 'LOADED (live)', trace => { trace.loaded = { provider: PROVIDER, model: 'claude-sonnet-5-5', offered: [`${PROVIDER}/${MODEL}`] } }],
  ['the bridge model is current but not offered', 'LOADED (live)', trace => { trace.loaded = { provider: PROVIDER, model: MODEL, offered: [] } }],
  ['a prompt reached the CLI twice inside one user block', 'SEEN_MATCHES', trace => {
    trace.sessions[0].prompts[2] = `<user>\n[ref ${nonceOf(3)}] a prompt [ref ${nonceOf(3)}]\n</user>`
  }],
  ['the CLI made a tool call that dsh never saw', 'NO_LOST_RESULT', trace => { trace.sessions[0].toolUses.push('u4'); trace.sessions[0].toolResults.push('u4') }],
  ['a step was cut off at the request cap', 'WITHIN_BUDGET (live)', trace => { trace.budgetExceeded = 'budget exceeded: step 4 went past the cap of 10 requests' }],
  ['a turn ended in max_tokens', 'STEP_ENDS (live)', trace => { trace.steps[1].stopReason = 'max_tokens' }],
  ['a reply lost what the tool returned', 'REPLY_CARRIES_DATA (live)', trace => { trace.steps[3].reply = 'I could not read it' }],
  ['the cancel was answered with another stop reason', 'ABORT_REACHES_CLI (live)', trace => { trace.steps[5].stopReason = 'refusal' }],
  ['dsh sent a line the parsers do not know', 'BOUNDARY (live)', trace => { trace.parseErrors = [{ source: 'observer', why: 'not an observer event' }] }],
  ['the bridge logged a warning', 'BRIDGE_LOG (live)', trace => { trace.bridgeLogs = ['claude-bridge: a warning'] }],
  ['more requests than the cap', 'WITHIN_BUDGET (live)', trace => { trace.steps[0].attempts = REQUEST_CAP + 1 }],
]

for (const [what, invariant, edit] of MUTANTS) {
  test(`the invariants have teeth: ${what} is reported as ${invariant}`, () => {
    const trace = mutant(edit)
    const names = invariantsOf(trace)
    assert.ok(names.includes(invariant), `${invariant} not in ${names.join(', ')}`)
    assert.equal(verdictsOf(SCENARIO, trace, evaluate(SCENARIO, trace)).some(result => result.verdict === 'fail' || result.verdict === 'inconclusive'), true)
  })
}

test('each fail mutant that breaks one rule is reported by that invariant alone', () => {
  const alone = ['a deliver became a resume', 'the call after the cancel resumed', 'a prompt reached the CLI session twice', 'a CLI process was left running after a turn',
    'a tool result never reached dsh', 'the CLI session has a tool_use without a tool_result', 'a request ran on another model', 'a turn ended in max_tokens',
    'a prompt reached the CLI twice inside one user block', 'the CLI made a tool call that dsh never saw', 'the current model is on another provider',
    'the current model is another one of the bridge', 'the bridge model is current but not offered', 'a step was cut off at the request cap']
  for (const [what, invariant, edit] of MUTANTS.filter(([what]) => alone.includes(what))) {
    assert.deepEqual(invariantsOf(mutant(edit)), [invariant], what)
  }
})

test('an invariant without "(live)" in its name is one of session.qnt', () => {
  const names = new Set(MUTANTS.flatMap(([, , edit]) => evaluate(SCENARIO, mutant(edit)).map(item => item.invariant)))
  for (const name of [...names].filter(candidate => !candidate.endsWith('(live)'))) assert.match(QUINT, new RegExp(`^ {2}val ${name}\\b`, 'm'), name)
})

test('a model that did not do what a step needs leaves the check inconclusive, never passed or failed', () => {
  const sequential = mutant(trace => {
    trace.steps[4] = stepTrace(5, { attempts: 3, decisions: [RESUME, DELIVER, DELIVER], ...reading('t2', 't3'), toolOrder: ['call', 'done', 'call', 'done'], reply: `BOTH ${TOKEN_A} ${TOKEN_B}` })
    trace.sessions[0].requests.set('r10', MODEL)
  })
  const found = evaluate(SCENARIO, sequential)
  assert.deepEqual(found.map(item => [item.invariant, item.verdict]), [['PARALLEL_ROUND (live)', 'inconclusive']])
  assert.deepEqual(verdictsOf(SCENARIO, sequential, found).map(result => [result.id, result.verdict]),
    [['load', 'pass'], ['continuity', 'pass'], ['tool-round', 'pass'], ['parallel-tools', 'inconclusive'], ['cancel', 'pass'], ['ambient', 'pass']])
  const finished = mutant(trace => { trace.steps[5].stopReason = 'end_turn'; trace.steps[5].deltasAtCancel = undefined })
  assert.ok(evaluate(SCENARIO, finished).some(item => item.invariant === 'ABORT_REACHES_CLI (live)' && item.verdict === 'inconclusive'))
  const noTool = mutant(trace => { trace.steps[3] = stepTrace(4, { decisions: [RESUME], reply: `SEEN ${TOKEN_A}` }) })
  assert.ok(evaluate(SCENARIO, noTool).some(item => item.invariant === 'TOOLS_CALLED (live)' && item.verdict === 'inconclusive'))
  const other = mutant(trace => { trace.steps[3].toolCalls = [{ id: 't1', title: 'bash' }] })
  assert.ok(evaluate(SCENARIO, other).some(item => item.invariant === 'TOOLS_CALLED (live)'))
  const noChild = mutant(trace => { trace.steps[5].holdersAtCancel = 0 })
  assert.ok(evaluate(SCENARIO, noChild).some(item => item.invariant === 'ONE_HOLDER' && item.verdict === 'inconclusive'))
})

test('a check that did not get to run is inconclusive and says why; a failure outranks it', () => {
  const stopped = mutant(trace => { trace.steps = trace.steps.slice(0, 3); trace.stoppedBecause = 'step 4: boom'; trace.sessions = [cliSession('11111111-aaaa', { nonces: [1, 2, 3], requests: ['r1', 'r2', 'r3'] })] })
  const results = verdictsOf(SCENARIO, stopped, evaluate(SCENARIO, stopped))
  assert.deepEqual(results.map(result => [result.id, result.verdict]),
    [['load', 'pass'], ['continuity', 'pass'], ['tool-round', 'inconclusive'], ['parallel-tools', 'inconclusive'], ['cancel', 'inconclusive'], ['ambient', 'pass']])
  assert.deepEqual(results.find(result => result.id === 'cancel').reasons, ['not reached: step 4: boom'])
  const unloaded = mutant(trace => { trace.loaded = undefined; trace.steps = []; trace.sessions = [] })
  assert.equal(verdictsOf(SCENARIO, unloaded, evaluate(SCENARIO, unloaded)).find(result => result.id === 'load').verdict, 'fail')
  const wrong = mutant(trace => { trace.steps[1].decisions = [FRESH]; trace.steps[5].stopReason = 'end_turn' })
  assert.equal(verdictsOf(SCENARIO, wrong, evaluate(SCENARIO, wrong)).find(result => result.id === 'continuity').verdict, 'fail')
})

test('without CLI evidence (the driver check) the session invariants say nothing and the bridge is not required to be loaded', () => {
  const driver = mutant(trace => { trace.live = false; trace.sessions = undefined; trace.loaded = { provider: 'livecompat-stub', model: 'stub-1', offered: [] }; trace.steps[3].reply = '' })
  assert.deepEqual(evaluate(SCENARIO, driver), [])
})

const OBS = event => ({ src: 'obs', event })
const ACP = message => ({ src: 'acp', message })
const LOG = (text, level = 'info', logger = 'claude-bridge') => OBS({ t: 'log', level, logger, text })
const UPDATE = update => ACP({ kind: 'update', update })

test('a stretch of the event log becomes a slice: decisions, attempts, deltas, tool lifecycle, reply and every kind of problem', () => {
  const slice = sliceOf([
    LOG('claude-bridge session: mode=resume reason=prefix from=5 session=deadbeef'),
    OBS({ t: 'frame', frame: 'start', attempt: 'a1', outcome: undefined }),
    OBS({ t: 'chunk', attempt: 'a1', kind: 'reasoning-delta' }),
    OBS({ t: 'chunk', attempt: 'a1', kind: 'text-delta' }),
    UPDATE({ kind: 'tool-call', id: 'c1', title: 'read' }),
    UPDATE({ kind: 'tool-update', id: 'c1', status: 'in_progress' }),
    UPDATE({ kind: 'tool-update', id: 'c1', status: 'completed' }),
    UPDATE({ kind: 'message', text: 'ab' }),
    UPDATE({ kind: 'message', text: 'cd' }),
    ACP({ kind: 'response', id: 1, result: {} }),
    LOG('claude-bridge: surprising'),
    LOG('claude-bridge failed', 'error'),
    LOG('a dsh warning', 'warn', 'acp'),
    LOG('a dsh note', 'info', 'acp'),
    { src: 'error', error: { source: 'observer', why: 'junk' } },
    OBS({ t: 'observer-up' }),
  ])
  assert.deepEqual(slice.decisions.map(item => [item.mode, item.from]), [['resume', 5]])
  assert.deepEqual([slice.attempts, slice.textDeltas, slice.reply], [1, 1, 'abcd'])
  assert.deepEqual(slice.toolCalls, [{ id: 'c1', title: 'read' }])
  assert.deepEqual(slice.toolDone, [{ id: 'c1', status: 'completed' }])
  assert.deepEqual(slice.toolOrder, ['call', 'done'])
  assert.deepEqual(slice.bridgeLogs, ['claude-bridge failed'])
  assert.deepEqual(slice.otherLogs, ['acp: a dsh warning'])
  assert.deepEqual(slice.parseErrors.map(error => error.source), ['bridge-log', 'observer'])
})

const noReport = message => assert.fail(`teardown reported: ${message}`)

const fakeSandbox = (dir, flaw) => {
  const work = join(dir, 'work')
  mkdirSync(work)
  const dshBin = join(dir, 'dsh')
  writeFileSync(dshBin, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_DSH}" "$@"\n`)
  chmodSync(dshBin, 0o755)
  const env = { ...process.env }
  if (flaw === undefined) delete env.FAKE_DSH_FLAW
  else env.FAKE_DSH_FLAW = flaw
  return { root: dir, work, dshRoot: join(dir, 'dsh-root'), dshBin, env, patch: join(dir, 'patch.yml') }
}

/** The driver and the player, against a fake dsh that makes the rule's decisions: the whole path but the real dsh and the real CLI. */
const playFake = async (flaw, cap = REQUEST_CAP) => {
  const dir = mkdtempSync(join(tmpdir(), 'live-compat-test-'))
  const dsh = startDsh(fakeSandbox(dir, flaw), createTeardown(noReport), () => {}, false)
  try {
    await dsh.start()
    const model = await dsh.newSession(dir)
    const played = await play(dsh, SCENARIO, cap)
    const all = sliceOf(dsh.seen)
    const trace = { live: false, loaded: model, steps: played.steps, stoppedBecause: played.stoppedBecause, budgetExceeded: played.budgetExceeded, parseErrors: all.parseErrors, bridgeLogs: all.bridgeLogs, sessions: undefined }
    return { trace, findings: evaluate(SCENARIO, trace), stopped: await dsh.stop(), seen: dsh.seen }
  } finally {
    await dsh.stop()
    rmSync(dir, { recursive: true, force: true })
  }
}

test('the driver plays the scenario through a fake dsh and the invariants find nothing', async () => {
  const { trace, findings, stopped, seen } = await playFake(undefined)
  assert.deepEqual(findings, [])
  assert.equal(trace.stoppedBecause, undefined)
  assert.deepEqual(trace.steps.map(step => step.stopReason), ['end_turn', 'end_turn', 'end_turn', 'end_turn', 'end_turn', 'cancelled', 'end_turn'])
  assert.deepEqual(trace.steps.map(step => step.attempts), [1, 1, 1, 2, 2, 1, 1])
  assert.deepEqual(trace.steps[4].toolOrder, ['call', 'call', 'done', 'done'])
  assert.ok(trace.steps[5].deltasAtCancel >= 3)
  assert.equal(trace.steps[5].holdersAtCancel, undefined)
  assert.deepEqual(verdictsOf(SCENARIO, trace, findings).map(result => result.verdict), CHECK_IDS.map(() => 'pass'))
  assert.equal(stopped.exitCode, 0)
  assert.ok(seen.some(item => item.src === 'acp' && item.message.kind === 'request'))
})

test('the driver sees a fake dsh that resumes after a cancel, and the invariants say so', async () => {
  const { findings } = await playFake('resume-after-cancel')
  assert.deepEqual(findings.map(item => [item.invariant, item.step, item.expected, item.observed]), [['SEEN_MATCHES', 7, 'fresh/no-record', 'resume/prefix']])
})

test('the driver leaves a cancel that never took effect inconclusive', async () => {
  const { findings } = await playFake('no-cancel')
  assert.ok(findings.some(item => item.invariant === 'ABORT_REACHES_CLI (live)' && item.verdict === 'inconclusive'))
  assert.equal(findings.some(item => item.verdict === 'fail'), false)
})

test('a line from fd 3 that is no event is a parse error, never skipped', async () => {
  const { findings } = await playFake('garbage')
  assert.ok(findings.some(item => item.invariant === 'BOUNDARY (live)'))
})

test('the player stops before a step that would take the run past the cap', async () => {
  const { trace } = await playFake(undefined, 5)
  assert.equal(trace.steps.length, 4)
  assert.match(trace.stoppedBecause, /^budget: step 5 needs 2 more requests and 5 of 5 are used$/)
})

test('a tool step that keeps making tool rounds is cancelled at the request that would pass the cap, and the run fails', async () => {
  const { trace, findings, stopped } = await playFake('loop-tools')
  const made = trace.steps.reduce((sum, step) => sum + step.attempts, 0)
  assert.equal(trace.steps.length, 4)
  assert.equal(made, REQUEST_CAP)
  assert.equal(trace.steps[3].stopReason, 'cancelled')
  assert.equal(trace.budgetExceeded, `budget exceeded: step 4 went past the cap of ${REQUEST_CAP} requests (${made} made, the prompt was cancelled)`)
  assert.ok(findings.some(item => item.invariant === 'WITHIN_BUDGET (live)' && item.verdict === 'fail'))
  assert.equal(verdictsOf(SCENARIO, trace, findings).find(result => result.id === 'ambient').verdict, 'fail')
  assert.equal(stopped.exitCode, 0)
})

/** A driver that sees every attempt of a step only after its answer, and so never cancels it. */
const lateDsh = attempts => {
  const seen = []
  const event = body => seen.push({ src: 'obs', event: body })
  return {
    pid: 0,
    seen,
    async prompt() {
      for (let attempt = 1; attempt <= attempts; attempt++) {
        event({ t: 'log', level: 'info', logger: 'claude-bridge', text: 'claude-bridge session: mode=fresh reason=no-record session=deadbeef' })
        event({ t: 'frame', frame: 'start', attempt: `a${attempt}`, outcome: undefined })
        event({ t: 'frame', frame: 'end', attempt: `a${attempt}`, outcome: 'committed' })
      }
      return 'end_turn'
    },
    cancel() {},
    async untilSeen(test, _limit, what, from = 0) {
      const found = seen.slice(from).find(test)
      if (found === undefined) throw new Error(`not seen: ${what}`)
      return found
    },
    cliProcesses: () => undefined,
    processNames: () => [],
    async stop() { return { exitCode: 0, stderr: '' } },
  }
}

test('a step that ends over the cap ends the run over the cap, whether or not the driver cut it off', async () => {
  const played = await play(lateDsh(2), { files: {}, steps: [SCENARIO.steps[0]] }, 1)
  assert.equal(played.steps.length, 1)
  assert.equal(played.budgetExceeded, 'budget exceeded: step 1 went past the cap of 1 requests (2 made)')
  assert.equal(played.stoppedBecause, played.budgetExceeded)
  assert.equal((await play(lateDsh(1), { files: {}, steps: [SCENARIO.steps[0]] }, 1)).budgetExceeded, undefined)
})

test('the driver allows the read tool and refuses a call to any other tool', async () => {
  const { trace } = await playFake('bash-tool')
  assert.deepEqual(trace.steps[3].toolCalls.map(call => call.title), ['bash'])
  assert.deepEqual(trace.steps[3].toolDone.map(done => done.status), ['failed'])
  const { trace: honest } = await playFake(undefined)
  assert.deepEqual(honest.steps[3].toolDone.map(done => done.status), ['completed'])
})

test('a dsh that dies mid-run ends the run with the reason, not a hang', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'live-compat-test-'))
  const sandbox = fakeSandbox(dir)
  writeFileSync(sandbox.dshBin, '#!/bin/sh\nexit 3\n')
  const dsh = startDsh(sandbox, createTeardown(noReport), () => {}, false)
  try {
    await assert.rejects(dsh.start(), /deadline|exited/)
    assert.deepEqual(await dsh.stop(), { exitCode: 3, stderr: '', left: 0 })
    await assert.rejects(dsh.untilSeen(() => false, 5_000, 'anything'), /dsh has exited \(code 3\), so anything will not come/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const RESULT = {
  dsh: '0.2.2-rc.5', dshLlm: '0.2.2-rc.5', cordis: '4.1.0', bridgeVersion: '0.2.0', bridgeCommit: 'a'.repeat(40), sdk: '0.3.336', cli: '2.1.0',
  node: '25.5.0', model: MODEL, date: '2026-12-10', requests: 9, status: 'pass', checks: Object.fromEntries(CHECK_IDS.map(id => [id, 'pass'])),
}
const RECORD = { schema: 1, results: [RESULT] }

test('a record parses, is written back the same, and every malformed field is named', () => {
  assert.deepEqual(parseRecord(formatRecord(RECORD)), { record: RECORD, problems: [] })
  assert.deepEqual(parseRecord('{"schema":1,"results":[]}').problems, [])
  const problems = text => parseRecord(JSON.stringify(text)).problems
  assert.deepEqual(problems({ schema: 2, results: [] }), ['the record is not {"schema": 1, "results": [...]}'])
  assert.deepEqual(problems({ schema: 1, results: [], extra: 1 }), ['the record is not {"schema": 1, "results": [...]}'])
  assert.deepEqual(parseRecord('nope').problems, ['the record is not JSON'])
  assert.deepEqual(problems({ schema: 1, results: [{ ...RESULT, dsh: '', bridgeCommit: 'abc', date: 'today', requests: -1, status: 'ok' }] }),
    ['results[0].dsh is not a non-empty string', 'results[0].bridgeCommit is not a 40-character commit', 'results[0].date is not a YYYY-MM-DD date', 'results[0].requests is not a count', 'results[0].status is not pass, fail or inconclusive'])
  assert.deepEqual(problems({ schema: 1, results: [{ ...RESULT, checks: { load: 'pass' } }] }), ['results[0].checks does not hold exactly load, continuity, tool-round, parallel-tools, cancel, ambient'])
  assert.deepEqual(problems({ schema: 1, results: [{ ...RESULT, checks: { ...RESULT.checks, cancel: 'maybe' } }] }), ['results[0].checks.cancel is not pass, fail or inconclusive'])
  assert.deepEqual(problems({ schema: 1, results: [{ ...RESULT, checks: { ...RESULT.checks, cancel: 'inconclusive' } }] }), ['results[0] has status pass with a check that did not pass'])
  assert.deepEqual(problems({ schema: 1, results: [RESULT, RESULT] }), ['dsh 0.2.2-rc.5 has more than one result'])
  assert.deepEqual(problems({ schema: 1, results: [7] }), ['results[0] is not an object'])
})

test('a dsh-llm or cordis that is not one exact version is refused, with the field and the value named', () => {
  const parsed = result => parseRecord(JSON.stringify({ schema: 1, results: [result] }))
  const refused = [
    ['cordis', '4.2.0-alpha.3\n    continue-on-error: true'],
    ['dshLlm', 'latest'],
    ['dshLlm', '^0.2.2'],
    ['cordis', '~4.1.0'],
    ['dshLlm', '>=0.2.2-rc.5'],
    ['cordis', '4.1.0 || 4.2.0'],
    ['cordis', '*'],
    ['dshLlm', '0.2'],
    ['dshLlm', 'v0.2.2-rc.5'],
    ['cordis', '4.1.0 '],
    ['dshLlm', ' 0.2.2-rc.5'],
    ['cordis', '4.1.0\n'],
    ['cordis', '4.1.0+build.5'],
  ]
  for (const [field, value] of refused) {
    const { record, problems } = parsed({ ...RESULT, [field]: value })
    assert.deepEqual(problems, [`results[0].${field} is not an exact version: ${JSON.stringify(value)}`])
    assert.equal(record, undefined)
  }
  assert.deepEqual(parsed({ ...RESULT, dshLlm: 'latest', cordis: '^4' }).problems, ['results[0].dshLlm is not an exact version: "latest"', 'results[0].cordis is not an exact version: "^4"'])
  assert.deepEqual(parsed({ ...RESULT, dshLlm: '' }).problems, ['results[0].dshLlm is not a non-empty string'])
  for (const [dshLlm, cordis] of [['0.2.2-rc.5', '4.1.0'], ['0.2.3-alpha.4', '4.2.0-alpha.3'], ['1.0.0', '10.20.30']]) assert.deepEqual(parsed({ ...RESULT, dshLlm, cordis }).problems, [])
})

const RUN = {
  mode: 'live', model: MODEL, date: '2026-12-10', planned: 9, attempts: 9, transcriptRequests: 9, findings: [], decisionLines: ['claude-bridge session: mode=fresh reason=no-record session=deadbeef'], notes: ['a note | with a pipe'],
  facts: { dsh: '0.2.2-rc.5', dshLlm: '0.2.2-rc.5', cordis: '4.1.0', bridgeVersion: '0.2.0', bridgeCommit: 'a'.repeat(40), bridgeDirty: false, sdk: '0.3.336', cli: '2.1.0', node: '25.5.0' },
  checks: CHECK_IDS.map(id => ({ id, verdict: 'pass', reasons: [] })),
  steps: [{ index: 1, kind: 'send', check: 'continuity', expected: ['fresh/no-record'], observed: ['fresh/no-record'], stopReason: 'end_turn', attempts: 1, cliSession: '11111111' }],
}

test('only an all-pass live run on a clean tree becomes a record entry, merged by dsh version in version order', () => {
  assert.deepEqual(toRecordResult(RUN), { ...RESULT, cli: '2.1.0' })
  assert.throws(() => toRecordResult({ ...RUN, mode: 'driver-check' }), /only a live run can be recorded/)
  assert.throws(() => toRecordResult({ ...RUN, facts: { ...RUN.facts, bridgeDirty: true } }), /tracked files differ/)
  const earlier = { ...RESULT, dsh: '0.2.1-rc.2' }
  const later = { ...RESULT, dsh: '0.2.10' }
  const merged = mergeResult(mergeResult(mergeResult(RECORD, later), earlier), { ...RESULT, requests: 8 })
  assert.deepEqual(merged.results.map(result => [result.dsh, result.requests]), [['0.2.1-rc.2', 9], ['0.2.2-rc.5', 8], ['0.2.10', 9]])
})

test('the record file is replaced atomically and only when both the file and the entry are valid', () => withTemp(dir => {
  const path = join(dir, 'live-compat.json')
  writeFileSync(path, formatRecord({ schema: 1, results: [] }))
  updateRecordFile(path, RESULT)
  assert.deepEqual(parseRecord(readFileSync(path, 'utf8')).record, RECORD)
  assert.deepEqual(readdirSync(dir), ['live-compat.json'])
  writeFileSync(path, 'broken')
  assert.throws(() => updateRecordFile(path, RESULT), /is not a valid record/)
  assert.equal(readFileSync(path, 'utf8'), 'broken')
}))

test('the statuses, the report and the summary say what ran', () => {
  const verdict = (...verdicts) => verdicts.map((value, index) => ({ id: CHECK_IDS[index], verdict: value, reasons: [] }))
  assert.equal(statusOf(verdict('pass', 'pass')), 'pass')
  assert.equal(statusOf(verdict('pass', 'inconclusive')), 'inconclusive')
  assert.equal(statusOf(verdict('inconclusive', 'fail')), 'fail')
  const markdown = renderMarkdown(RUN)
  assert.match(markdown, /# live-compat: dsh 0\.2\.2-rc\.5 \(live\)/)
  assert.match(markdown, /requests: planned 9, dsh attempts 9, CLI transcript 9/)
  assert.match(markdown, /\| 1 \| send \| continuity \| fresh\/no-record \| fresh\/no-record \| end_turn \| 1 \| 11111111 \|/)
  assert.match(markdown, /a note \| with a pipe/)
  assert.match(renderMarkdown({ ...RUN, facts: { ...RUN.facts, bridgeDirty: true }, decisionLines: [], notes: [], transcriptRequests: undefined }), /tracked files modified[\s\S]*CLI transcript not read[\s\S]*\nnone\n/)
  assert.match(renderSummary([RUN, { ...RUN, checks: verdict('fail') }]), /\| 0\.2\.2-rc\.5 \| live \| PASS \| 9 \|[\s\S]*\| FAIL \| 9 \| FAIL \| NONE \|/)
})

const CLAIM_MODELS = { [MODEL]: MODEL_NAME }
const CLAIMS = {
  record: RECORD, readme: '# Title\n\nNothing about tests.\n', peers: { '@deepseek-ai/cordis': '*', '@deepseek-ai/dsh-llm': '*' }, modelNames: CLAIM_MODELS,
}

const claims = (change = {}) => claimsProblems({ ...CLAIMS, ...change })
const readmeWith = line => `# Title\n\n${line}\n`

test('the claims guard accepts a README that claims nothing, wildcard peers, and a line the record backs', () => {
  assert.deepEqual(claims(), [])
  assert.deepEqual(claims({ record: { schema: 1, results: [] } }), [])
  assert.deepEqual(claims({ readme: readmeWith(`Tested with dsh 0.2.2-rc.5 on ${MODEL_NAME} (commit ${'a'.repeat(7)}).`) }), [])
  assert.deepEqual(claims({ readme: readmeWith(`Tested with dsh 0.2.1-rc.2, 0.2.2-rc.5 and 0.2.3-alpha.4 on ${MODEL_NAME} (commit ${'a'.repeat(40)}).`), record: { schema: 1, results: ['0.2.1-rc.2', '0.2.2-rc.5', '0.2.3-alpha.4'].map(dsh => ({ ...RESULT, dsh })) } }), [])
})

test('the claims guard reports a README that claims more than the record shows', () => {
  const line = (versions, model = MODEL_NAME, commit = 'a'.repeat(7)) => readmeWith(`Tested with dsh ${versions} on ${model} (commit ${commit}).`)
  assert.deepEqual(claims({ readme: line('0.2.3-alpha.4') }), ['README says dsh 0.2.3-alpha.4 was tested; the record has no result for it'])
  assert.deepEqual(claims({ readme: line('0.2.2-rc.5 and 0.2.1-rc.2') }), ['README says dsh 0.2.1-rc.2 was tested; the record has no result for it'])
  assert.deepEqual(claims({ readme: line('0.2.2-rc.5'), record: { schema: 1, results: [{ ...RESULT, status: 'inconclusive', checks: { ...RESULT.checks, cancel: 'inconclusive' } }] } }), ['README says dsh 0.2.2-rc.5 was tested; the record has a inconclusive result for it'])
  assert.deepEqual(claims({ readme: line('0.2.2-rc.5', 'Claude Opus 5.5') }), [`README says dsh 0.2.2-rc.5 was tested on Claude Opus 5.5; the record says ${MODEL_NAME}`])
  assert.deepEqual(claims({ readme: line('0.2.2-rc.5', MODEL_NAME, 'b'.repeat(7)) }), ['README names commit bbbbbbb for dsh 0.2.2-rc.5; the record says aaaaaaa'])
  assert.deepEqual(claims({ readme: `${line('0.2.2-rc.5')}\n${line('0.2.2-rc.5')}` }), ['README has more than one "Tested with" line'])
  assert.equal(claims({ readme: readmeWith('Tested against every dsh since 0.1.') }).length, 1)
  assert.match(claims({ readme: readmeWith('We tested on a few versions of dsh.') })[0], /in a form this guard cannot check/)
})

test('the claims guard reports peer ranges the record does not back', () => {
  const peers = range => ({ '@deepseek-ai/cordis': '*', '@deepseek-ai/dsh-llm': range })
  assert.deepEqual(claims({ peers: peers('>=0.2.2-rc.5') }), [])
  assert.deepEqual(claims({ peers: peers('0.2.2-rc.5 || ^0.3.0') }), ['the @deepseek-ai/dsh-llm range "0.2.2-rc.5 || ^0.3.0" has the alternative ">=0.3.0 <0.4.0-0", which no passing result in the record satisfies'])
  const failing = { schema: 1, results: [RESULT, { ...RESULT, dsh: '0.2.3-alpha.4', dshLlm: '0.2.3-alpha.4', status: 'fail', checks: { ...RESULT.checks, cancel: 'fail' } }] }
  assert.deepEqual(claims({ record: failing, peers: peers('>=0.2.2-rc.5') }), ['the @deepseek-ai/dsh-llm range ">=0.2.2-rc.5" admits 0.2.3-alpha.4, which failed in the record (dsh 0.2.3-alpha.4)'])
  assert.deepEqual(claims({ peers: { '@deepseek-ai/cordis': '*' } }), ['package.json has no peer dependency on @deepseek-ai/dsh-llm'])
})

/** The units markdown renders as one: the wrapped lines of a paragraph or list item join. A blank line, heading, table row or fence line ends the unit, and lines inside a fence stay one per block. */
const markdownBlocks = text => {
  const blocks = []
  let open = []
  let fenced = false
  const close = () => {
    if (open.length > 0) blocks.push(open.join(' '))
    open = []
  }
  for (const line of text.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) {
      close()
      fenced = !fenced
    } else if (fenced || /^\s*(#{1,6}\s|\|)/.test(line)) {
      close()
      blocks.push(line.trim())
    } else if (line.trim() === '') {
      close()
    } else {
      if (/^\s*([-*+]|\d+[.)])\s/.test(line)) close()
      open.push(line.trim())
    }
  }
  close()
  return blocks
}

/** `dsh 1`, `dsh-llm` next or `dsh-llm@latest`: a bare major or a dist-tag right after the package names a version without an N.N. */
const NAMED_AFTER_DSH = /\bdsh(?:-llm)?(?:@|`?\s+)(?:v?\d+\b|(?:latest|next|beta|alpha|rc|canary|nightly)\b)/i

/** A docs page may not say which dsh versions the bridge was tested with: the README line is the one place the record backs, and a list kept in prose falls behind it. Any N.N counts as a version, so `dsh 0.3` is caught and so is a CLI or model number in the same sentence; a bare major or a dist-tag right after dsh or dsh-llm counts too. */
const docsTestedVersionProblems = (name, text) => markdownBlocks(text).flatMap(block => block.split(/(?<=\.)\s+/))
  .filter(sentence => /\btested\b/i.test(sentence) && /\bdsh\b/i.test(sentence) && (/\d+\.\d+/.test(sentence) || NAMED_AFTER_DSH.test(sentence)))
  .map(sentence => `${name} says "${sentence.slice(0, 70)}"; only the README line, which the record backs, names the dsh versions the bridge was tested with`)

test('the docs guard reports a sentence that names a tested dsh version', () => {
  const page = text => docsTestedVersionProblems('docs/page.md', text)
  assert.deepEqual(page('The bridge is built and typechecked against `@deepseek-ai/dsh-llm` 0.2.1-rc.2. The tested floor is 2.1.336. A model was tested on dsh.'), [])
  assert.deepEqual(page('The README line reads `Tested with dsh <versions> on <model> (commit <sha>).` and nothing else.'), [])
  assert.deepEqual(page('The bridge was tested against `@deepseek-ai/dsh-llm` 0.2.1-rc.2. The peer range has no minimum.'), [
    'docs/page.md says "The bridge was tested against `@deepseek-ai/dsh-llm` 0.2.1-rc.2."; only the README line, which the record backs, names the dsh versions the bridge was tested with',
  ])
  assert.equal(page('Tested with dsh 0.2.2-rc.5 and 0.2.3-alpha.4 on Claude Haiku 5.5.').length, 1)
  assert.equal(page('First line.\nIt was tested on dsh 0.2.1-rc.2 and 0.2.2-rc.5\nand more.').length, 1)
  assert.equal(page('The bridge was\ntested against dsh\n0.2.1-rc.2 last week.').length, 1)
  assert.equal(page('- The bridge was tested\n  against dsh 0.2.1-rc.2.\n- Done.').length, 1)
  assert.equal(page('The bridge was tested against dsh 0.3. Later.').length, 1)
  assert.equal(page('It was tested against `@deepseek-ai/dsh-llm` latest.').length, 1)
  assert.equal(page('It was tested against `@deepseek-ai/dsh-llm` next, see below.').length, 1)
  assert.equal(page('It was tested against `@deepseek-ai/dsh-llm` 1.').length, 1)
  assert.equal(page('It was tested against dsh v1 and more.').length, 1)
  assert.equal(page('It was tested against `@deepseek-ai/dsh-llm@next` today.').length, 1)
  assert.deepEqual(page('It was tested on dsh and then on the next release of the CLI.'), [])
  assert.deepEqual(page('The tested floor is 2.1.\nThe dsh harness loads it.'), [])
  assert.deepEqual(page('Tested\n\ndsh 0.2.1-rc.2'), [])
  assert.deepEqual(page('## Tested\ndsh 0.2.1-rc.2 loads it.'), [])
  assert.deepEqual(page('- tested\n- dsh 0.2.1-rc.2'), [])
  assert.deepEqual(page('| tested |\n| dsh 0.2.1-rc.2 |'), [])
  assert.deepEqual(page('```\ntested\ndsh 0.2.1-rc.2\n```'), [])
  assert.deepEqual(page('The bridge was tested\n```\n```\nagainst dsh 0.2.1-rc.2.'), [])
})

test('the committed README, docs, peers and record agree', () => {
  const record = parseRecord(readFileSync(join(ROOT, 'docs', 'live-compat.json'), 'utf8'))
  assert.deepEqual(record.problems, [])
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const docs = Object.fromEntries(readdirSync(join(ROOT, 'docs'), { recursive: true }).filter(file => file.endsWith('.md'))
    .map(file => [`docs/${file}`, readFileSync(join(ROOT, 'docs', file), 'utf8')]))
  assert.ok(Object.keys(docs).includes('docs/how-it-works.md'), 'the docs scan found no pages, so the guard holds nothing')
  assert.deepEqual(claims({ record: record.record, readme: readFileSync(join(ROOT, 'README.md'), 'utf8'), peers: pkg.peerDependencies }), [])
  assert.deepEqual(Object.entries(docs).flatMap(([name, text]) => docsTestedVersionProblems(name, text)), [])
})

/**
 * The workflow with the body of its `verify` job cut out: the lines after `  verify:` that are indented under it, blank or comments.
 * The key stays, so the jobs keep their order. A workflow with no `  verify:` line has no cut and is refused.
 */
const withoutVerifyBody = workflow => {
  const lines = workflow.split('\n')
  const at = lines.indexOf('  verify:')
  if (at < 0) return undefined
  const end = lines.findIndex((line, index) => index > at && !/^(?: {3}.*|\s*(?:#.*)?)$/.test(line))
  lines.splice(at + 1, (end < 0 ? lines.length : end) - at - 1)
  return lines.join('\n')
}

/** The text the workflow must be apart from its `verify` job: one matrix row for each passing result the pinned dsh-llm does not cover, with the cordis it was recorded with. */
const ciTemplate = (record, pinnedDshLlm) => {
  const rows = record.results
    .filter(result => result.status === 'pass' && result.dshLlm !== pinnedDshLlm)
    .map(result => `          - dsh-llm: ${result.dshLlm}\n            cordis: ${result.cordis}\n`)
    .join('')
  return `name: ci

on:
  push:
  pull_request:

permissions:
  contents: read

concurrency:
  group: ci-\${{ github.ref }}
  cancel-in-progress: true

jobs:
  verify:
  dsh-llm:
    name: dsh-llm \${{ matrix.dsh-llm }}
    runs-on: ubuntu-latest
    timeout-minutes: 15
    strategy:
      fail-fast: false
      matrix:
        # The newer dsh-llm versions the bridge was recorded against, each with the cordis it was recorded with (dsh-llm's own peer range names it).
        # A test holds these rows to the committed record of runs (docs/), so a row cannot drift from what was recorded.
        include:
${rows}    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
          fetch-depth: 0
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: 24.x
          cache: npm
      - run: npm ci
      # dsh-llm's peer dsh-error installs with it; --no-save leaves package.json and the lockfile as committed.
      - run: npm install --no-save @deepseek-ai/dsh-llm@\${{ matrix.dsh-llm }} @deepseek-ai/cordis@\${{ matrix.cordis }}
      - run: npm run lint
      - run: npm run check
      - run: npm run build
      - name: lib/ does not depend on the dsh-llm it was built against
        run: git diff --exit-code -- lib
      - run: npm test
`
}

const readCi = () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const { record, problems } = parseRecord(readFileSync(join(ROOT, 'docs', 'live-compat.json'), 'utf8'))
  assert.deepEqual(problems, [])
  return { workflow: readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8'), record, pinned: pkg.devDependencies['@deepseek-ai/dsh-llm'] }
}

test('the CI workflow, apart from its verify job, is the template rendered from the record of runs', () => {
  const { workflow, record, pinned } = readCi()
  assert.equal(withoutVerifyBody(workflow), ciTemplate(record, pinned))
  assert.ok(record.results.some(result => result.status === 'pass' && result.dshLlm !== pinned), 'no passing result is left for the job to hold')
})

test('the template pastes a record value as it is, so the record is what refuses one that would reshape the workflow', () => {
  const { record, pinned } = readCi()
  const injected = '4.2.0-alpha.3\n    continue-on-error: true'
  for (const [field, value] of [['cordis', injected], ['dshLlm', 'latest']]) {
    const hostile = { ...record, results: record.results.map(result => result.dshLlm === '0.2.3-alpha.4' ? { ...result, [field]: value } : result) }
    assert.ok(ciTemplate(hostile, pinned).includes(`${field === 'cordis' ? 'cordis' : 'dsh-llm'}: ${value}`), 'the template renders a record value as it is')
    assert.deepEqual(parseRecord(JSON.stringify(hostile)).problems, [`results[${record.results.findIndex(result => result.dshLlm === '0.2.3-alpha.4')}].${field} is not an exact version: ${JSON.stringify(value)}`])
  }
})

test('any change outside the verify job, or to the record the template is rendered from, makes the workflow differ from it', () => {
  const { workflow, record, pinned } = readCi()
  const expected = ciTemplate(record, pinned)
  const differs = (name, mutant) => assert.notEqual(withoutVerifyBody(mutant), expected, name)
  const jobAt = workflow.indexOf('\n  dsh-llm:\n')
  const edit = (text, from, to) => {
    assert.ok(text.includes(from), `the workflow no longer has ${from}`)
    return text.replace(from, () => to)
  }

  const T = '      - run: npm test'
  const C = '      - run: npm ci\n'
  const I = '      - run: npm install --no-save @deepseek-ai/dsh-llm@${{ matrix.dsh-llm }} @deepseek-ai/cordis@${{ matrix.cordis }}\n'
  const L = '      - run: npm run lint\n'
  const CHECK = '      - run: npm run check\n'
  const BUILD = '      - run: npm run build\n'
  const LIB = '        run: git diff --exit-code -- lib\n'
  const R = '    runs-on: ubuntu-latest\n'
  const ROW = '          - dsh-llm: 0.2.3-alpha.4\n            cordis: 4.2.0-alpha.3\n'
  const FLOOR = '@deepseek-ai/dsh-llm@0.2.1-rc.2'
  // Each row is one edit inside the dsh-llm job.
  const MUTATIONS = [
    ['a row for a version the record lacks', ROW, `${ROW}          - dsh-llm: 0.2.2-rc.1\n            cordis: 4.0.5\n`],
    ['a row version changed', '- dsh-llm: 0.2.2-rc.5', '- dsh-llm: 0.2.2-rc.4'],
    ['a row cordis changed', 'cordis: 4.1.0', 'cordis: 4.0.5'],
    ['a recorded row dropped', ROW, ''],
    ['a row with its keys swapped', '- dsh-llm: 0.2.2-rc.5\n            cordis: 4.1.0', '- cordis: 4.1.0\n            dsh-llm: 0.2.2-rc.5'],
    ['a row as a one-line map', '          - dsh-llm: 0.2.2-rc.5\n            cordis: 4.1.0\n', '          - { dsh-llm: 0.2.2-rc.5, cordis: 4.1.0 }\n'],
    ['an anchor on a row value', '- dsh-llm: 0.2.2-rc.5', '- dsh-llm: &pinned 0.2.2-rc.5'],
    ['a quoted row value and a comment', 'cordis: 4.1.0', "cordis: '4.1.0' # recorded"],
    ['an extra row key', ROW, `${ROW}            os: macos-latest\n`],
    ['an exclude list', ROW, `${ROW}        exclude:\n          - dsh-llm: 0.2.3-alpha.4\n`],
    ['a version list beside include', '        include:\n', '        dsh-llm: [0.2.2-rc.1]\n        include:\n'],
    ['a matrix from an expression', '      matrix:\n', '      matrix: ${{ fromJSON(vars.ROWS) }}\n'],
    ['a strategy as a one-line map', '    strategy:\n', '    strategy: { fail-fast: false }\n'],
    ['lint dropped', L, ''],
    ['check dropped', CHECK, ''],
    ['check and build swapped', `${CHECK}${BUILD}`, `${BUILD}${CHECK}`],
    ['lint after check', `${L}${CHECK}`, `${CHECK}${L}`],
    ['npm test replaced by echo', T, '      - run: echo test'],
    ['an extra run line', T, `${T}\n      - run: echo hi`],
    ['the install in place of npm ci', C, I],
    ['an install before npm ci', C, `${I}${C}`],
    ['npm i after the install', I, `${I}      - run: npm i --no-save ${FLOOR}\n`],
    ['npm --no-save install', I, `${I}      - run: npm --no-save install ${FLOOR}\n`],
    ['npm add', I, `${I}      - run: npm add --no-save ${FLOOR}\n`],
    ['npm ci after the install', I, `${I}${C}`],
    ['a chained npm ci', I, `${I}      - run: echo reset && npm ci\n`],
    ['npm ci in a script block', I, `${I}      - run: |\n          npm ci\n`],
    ['the command on the next line', I, `${I}      - run:\n          npm ci\n`],
    ['a quoted run key', I, `${I}      - "run": npm ci\n`],
    ['a run key in a one-line map', I, `${I}      - { run: npm ci }\n`],
    ['an anchor on the run key', I, `${I}      - &k run: npm ci\n`],
    ['a quoted " #" before the run key', I, `${I}      - { name: "lint #2", run: npm ci }\n`],
    ['a tag on the run key', I, `${I}      - !!str run: npm ci\n`],
    ['an explicit ? run key', I, `${I}      - ? run\n        : npm ci\n`],
    ['an escaped run key', I, `${I}      - "r\\x75n": npm ci\n`],
    ['a run on the second line of a flow map', I, `${I}      - { name: x,\n          run: npm ci }\n`],
    ['an anchor on a run value', L, '      - run: &x npm run lint\n'],
    ['a quoted run value holding " #"', I, `${I}      - run: "npm ci #"\n`],
    ['a hash with no space before it', T, '      - run: npm test#; npm ci'],
    ['a trailing comment', T, `${T} # && npm ci`],
    ['lint with || true', L, '      - run: npm run lint || true\n'],
    ['a command continued on the next line', L, `${L}          && npm install --no-save ${FLOOR}\n`],
    ['a docker uses step after the install', I, `${I}      - uses: docker://node:24\n        with:\n          entrypoint: npm\n          args: ci\n`],
    ['an alias step after the install', I, `${I}      - &again\n        run: npm ci\n      - *again\n`],
    ['an if on a step', T, `${T}\n        if: false`],
    ['a quoted if', T, `${T}\n        "if": false`],
    ['a space before the colon of if', T, `${T}\n        if : false`],
    ['spaces after the dash before if', T, '      -   if: false\n        run: npm test'],
    ['a step name holding if:', T, "      - name: 'skip if: never'\n        run: npm test"],
    ["a quoted 'continue-on-error' on the job", R, `${R}    'continue-on-error': true\n`],
    ['continue-on-error on a step', CHECK, `${CHECK}        continue-on-error: true\n`],
    ['an if on the job', R, `${R}    if: false\n`],
    ['an if after a quoted " #" in a one-line map', T, '      - { name: "test #1", if: false, run: npm test }'],
    ['an anchor on an if key', T, `${T}\n        &c if: false`],
    ['a tag on continue-on-error', T, `${T}\n        !!str continue-on-error: true`],
    ['a job default shell', R, `${R}    defaults:\n      run:\n        shell: true {0}\n`],
    ['an anchor on the shell key', R, `${R}    defaults:\n      run:\n        &s shell: true {0}\n`],
    ['an escaped shell key', T, `${T}\n        "sh\\x65ll": true {0}`],
    ['an env on the install step', I, `${I}        env:\n          npm_config_dry_run: "true"\n`],
    ['an env on the job', R, `${R}    env:\n      npm_config_script_shell: "true"\n`],
    ['a working-directory on the lib/ check', LIB, `${LIB}        working-directory: docs\n`],
    ['the whole history not fetched', '          fetch-depth: 0\n', ''],
    ['an anchor line', '    timeout-minutes: 15\n', '    timeout-minutes: &t 15\n'],
    ['a comment', R, `${R}    # a comment\n`],
    ['a trailing space', R, '    runs-on: ubuntu-latest \n'],
  ]
  for (const [name, from, to] of MUTATIONS) differs(name, `${workflow.slice(0, jobAt)}${edit(workflow.slice(jobAt), from, to)}`)

  differs('a workflow default shell', edit(workflow, 'permissions:\n', 'defaults:\n  run:\n    shell: true {0}\n\npermissions:\n'))
  differs('a workflow env', edit(workflow, 'permissions:\n', 'env:\n  npm_config_ignore_scripts: "true"\n\npermissions:\n'))
  differs('a changed trigger', edit(workflow, '  pull_request:\n', '  pull_request:\n  schedule:\n    - cron: "0 0 * * *"\n'))
  differs('no dsh-llm job', edit(workflow, '\n  dsh-llm:\n', '\n  other:\n'))
  differs('a second dsh-llm job', `${workflow}${workflow.slice(jobAt)}`)
  differs('the job indented one space too far', edit(workflow, '\n  dsh-llm:\n', '\n   dsh-llm:\n'))
  differs('the job under a four-space key', edit(workflow, '\n  dsh-llm:\n', '\n    dsh-llm:\n'))
  differs('a job after it', `${workflow}\n  later:\n    runs-on: ubuntu-latest\n`)
  differs('a top-level key after it', `${workflow}defaults:\n  run:\n    shell: true {0}\n`)
  differs('a second verify job', edit(workflow, '\n  dsh-llm:\n', '\n  verify:\n    runs-on: ubuntu-latest\n  dsh-llm:\n'))
  assert.equal(withoutVerifyBody(edit(workflow, '  verify:\n', '  other:\n')), undefined, 'a workflow with no verify key is refused')
  assert.equal(withoutVerifyBody(edit(workflow, '  verify:\n', '  verify: # the checks\n')), undefined, 'a verify key spelled any other way is refused')

  const free = edit(edit(workflow, '"24.x", "25.x"', '"24.x"'), '      - run: npm test\n', '      - run: npm test\n      - run: echo only verify\n')
  assert.notEqual(free, workflow)
  assert.equal(withoutVerifyBody(free), expected, 'the verify job is not held to the template')

  const results = changed => ({ ...record, results: record.results.map(result => result.dshLlm === '0.2.3-alpha.4' ? { ...result, ...changed } : result) })
  const committed = withoutVerifyBody(workflow)
  assert.notEqual(committed, ciTemplate(results({ status: 'fail', checks: { ...record.results[0].checks, cancel: 'fail' } }), pinned), 'a recorded failure with its row still in CI')
  assert.notEqual(committed, ciTemplate(results({ cordis: '4.2.0-alpha.4' }), pinned), 'a recorded cordis changed')
  assert.notEqual(committed, ciTemplate({ ...record, results: [...record.results, { ...record.results.at(-1), dsh: '0.2.4', dshLlm: '0.2.4' }] }, pinned), 'a recorded pass with no row')
  assert.notEqual(committed, ciTemplate(record, '0.2.2-rc.5'), 'a pinned version that covers a row')
})

test('options parse, defaults hold, and anything unknown or contradictory is refused with the usage', () => {
  const now = new Date('2026-12-10T12:34:56Z')
  const parsed = parseArgs([], {}, now)
  assert.deepEqual(parsed.versions, DEFAULT_VERSIONS)
  assert.match(parsed.resultsDir, /dsh-bridge-live-compat-results-20261210T123456$/)
  assert.deepEqual([parsed.driverCheck, parsed.writeRecord, parsed.keepTranscripts], [false, false, false])
  assert.deepEqual(parseArgs([], { BRIDGE_LIVE_COMPAT_VERSIONS: '0.2.2-rc.5, 0.2.3' }, now).versions, ['0.2.2-rc.5', '0.2.3'])
  assert.deepEqual(parseArgs(['--versions', '0.3.0', '--results-dir', '/x', '--driver-check', '--keep-transcripts'], { BRIDGE_LIVE_COMPAT_VERSIONS: '9.9.9' }, now),
    { versions: ['0.3.0'], resultsDir: '/x', driverCheck: true, writeRecord: false, keepTranscripts: true })
  for (const args of [['--versions'], ['--results-dir', '--driver-check'], ['--nope'], ['--driver-check', '--write-record'], ['--versions', 'latest']]) {
    assert.match(parseArgs(args, {}, now), /usage: BRIDGE_LIVE_COMPAT=1 npm run test:live-compat/, args.join(' '))
  }
})

test('the exit code is 0 for all pass, 3 for inconclusive, 1 for a failure or a broken run', () => {
  const run = verdict => ({ ...RUN, checks: CHECK_IDS.map(id => ({ id, verdict: id === 'cancel' ? verdict : 'pass', reasons: [] })) })
  assert.equal(exitCodeOf([run('pass')], false), 0)
  assert.equal(exitCodeOf([run('pass'), run('inconclusive')], false), 3)
  assert.equal(exitCodeOf([run('inconclusive'), run('fail')], false), 1)
  assert.equal(exitCodeOf([run('pass')], true), 1)
})

test('encoding a working directory, finding its transcripts and removing only those', () => withTemp(dir => {
  assert.equal(encodeCwd('/private/tmp/x_y.z/work'), '-private-tmp-x-y-z-work')
  const projects = join(dir, 'projects')
  const work = join(dir, `${RUN_PREFIX}AbC123`, 'v1', 'work')
  const own = join(projects, encodeCwd(work))
  const other = join(projects, '-Users-someone-project')
  for (const path of [own, other]) mkdirSync(path, { recursive: true })
  assert.equal(ownTranscriptDir(projects, work, dir), own)
  assert.equal(ownTranscriptDir(join(dir, 'missing'), work, dir), undefined)
  const tail = encodeCwd(work.split('/').slice(-3).join('/'))
  const renamed = join(projects, `-other-spelling-${tail}`)
  rmSync(own, { recursive: true })
  mkdirSync(renamed)
  assert.equal(ownTranscriptDir(projects, work, dir), renamed)
  mkdirSync(join(projects, `-yet-another-${tail}`))
  assert.equal(ownTranscriptDir(projects, work, dir), undefined)
  rmSync(join(projects, `-yet-another-${tail}`), { recursive: true })
  assert.equal(removeOwnTranscripts(projects, work, dir), true)
  assert.equal(existsSync(renamed), false)
  assert.equal(existsSync(other), true)
  assert.equal(removeOwnTranscripts(projects, work, dir), false)
}))

test('a working directory that is not exactly a sandbox\'s own names no transcript directory, whatever the projects directory holds', () => withTemp(dir => {
  const projects = join(dir, 'projects')
  const run = join(dir, `${RUN_PREFIX}AbC123`)
  const refused = [
    `${run}/b/c/`, `${run}/v1/work/`, `${run}/v1/work/..`, `${run}/v1/../v1/work`, `${run}/./v1/work`,
    join(run, 'v1'), join(run, 'v1', 'work', 'sub'), join(run, 'x1', 'work'), join(run, 'v1', 'workx'), join(run, 'vx', 'work'),
    join(dir, 'not-a-run', 'v1', 'work'), join(dir, RUN_PREFIX, 'v1', 'work'), join(dir, `${RUN_PREFIX}a-b`, 'v1', 'work'),
    `${RUN_PREFIX}AbC123/v1/work`, '/Users/someone/Projects/dsh-claude-bridge', '', `${dir}//${RUN_PREFIX}AbC123/v1/work`,
    join(dir, 'elsewhere', `${RUN_PREFIX}AbC123`, 'v1', 'work'), `/Users/someone/Projects/${RUN_PREFIX}AbC123/v1/work`,
  ]
  const victims = new Set(['-Users-someone-Projects-b-c-', '-Users-someone-Projects-dsh-claude-bridge', '-Users-someone', encodeCwd(join(run, 'v1', 'work')), ...refused.map(work => encodeCwd(work)).filter(name => name !== '')])
  for (const victim of victims) mkdirSync(join(projects, victim), { recursive: true })
  for (const work of refused) {
    assert.equal(ownTranscriptDir(projects, work, dir), undefined, JSON.stringify(work))
    assert.equal(removeOwnTranscripts(projects, work, dir), false, JSON.stringify(work))
  }
  assert.deepEqual(readdirSync(projects).toSorted(), [...victims].toSorted())
  assert.equal(ownTranscriptDir(projects, join(dir, `${RUN_PREFIX}AbC123`, 'v1', 'work'), join(dir, 'elsewhere')), undefined, 'the base is the directory the run directory sits in')
}))

test('a transcript entry that is a link is never followed or removed, and a working directory reached through a link names nothing', () => withTemp(dir => {
  const projects = join(dir, 'projects')
  const victim = join(dir, 'victim')
  mkdirSync(projects)
  mkdirSync(victim)
  writeFileSync(join(victim, 'precious'), 'x')
  const work = join(dir, `${RUN_PREFIX}AbC123`, 'v1', 'work')
  const tail = encodeCwd(`${RUN_PREFIX}AbC123/v1/work`)
  symlinkSync(victim, join(projects, encodeCwd(work)))
  assert.equal(ownTranscriptDir(projects, work, dir), undefined)
  assert.equal(removeOwnTranscripts(projects, work, dir), false)
  rmSync(join(projects, encodeCwd(work)))
  symlinkSync(victim, join(projects, `-elsewhere-${tail}`))
  assert.equal(ownTranscriptDir(projects, work, dir), undefined)
  assert.equal(removeOwnTranscripts(projects, work, dir), false)
  assert.equal(existsSync(join(victim, 'precious')), true)
  rmSync(join(projects, `-elsewhere-${tail}`))
  mkdirSync(join(projects, `-x${tail}`))
  assert.equal(ownTranscriptDir(projects, work, dir), undefined, 'an entry that only ends with the same letters is not this run\'s')
  const real = join(projects, `-private-${tail}`)
  mkdirSync(real)
  const link = join(dir, 'link')
  symlinkSync(dir, link)
  assert.equal(ownTranscriptDir(projects, work, dir), real)
  assert.equal(ownTranscriptDir(projects, join(link, `${RUN_PREFIX}AbC123`, 'v1', 'work'), dir), undefined, 'a working directory reached through a link is not the run\'s own path')
}))

test('the temp directory a run directory is made in, as the file system names it, is the base a run\'s own transcripts are looked for under, in a run and in a sweep', () => withTemp(async dir => {
  const real = join(dir, 'real')
  const link = join(dir, 'link')
  mkdirSync(real)
  symlinkSync(real, link)
  const previous = { temp: process.env.TMPDIR, config: process.env.CLAUDE_CONFIG_DIR }
  process.env.TMPDIR = link
  process.env.CLAUDE_CONFIG_DIR = join(dir, 'claude')
  try {
    const projects = join(dir, 'claude', 'projects')
    const runDir = createRunDir()
    const work = join(runDir.path, 'v1', 'work')
    mkdirSync(join(projects, encodeCwd(work)), { recursive: true })
    assert.equal(runDir.path.startsWith(`${real}/`), true)
    assert.equal(tempBase(), real)
    assert.equal(removeOwnTranscripts(projects, work), true)
    mkdirSync(join(projects, encodeCwd(work)))
    runDir.addWork(work)
    const dead = spawnSync(process.execPath, ['-e', ''])
    writeFileSync(join(runDir.path, 'owner.json'), JSON.stringify({ pid: dead.pid, groups: [], works: [work] }))
    assert.deepEqual(await sweepStale(), { removed: [runDir.path], refused: [] })
    assert.deepEqual(readdirSync(projects), [])
  } finally {
    for (const [variable, value] of [['TMPDIR', previous.temp], ['CLAUDE_CONFIG_DIR', previous.config]]) {
      if (value === undefined) delete process.env[variable]
      else process.env[variable] = value
    }
  }
}))

test('the sandbox refuses an environment that would reach outside it or leave the login', () => {
  const root = '/tmp/sb'
  const env = { HOME: process.env.HOME, DSH_HOME: `${root}/home`, DSH_AGENTS_HOME: `${root}/agents`, XDG_CONFIG_HOME: `${root}/xdg` }
  const sandbox = { root, work: `${root}/work`, dshRoot: `${root}/dsh`, dshBin: `${root}/dsh/bin`, patch: `${root}/p.yml`, env }
  assertIsolated(sandbox)
  assert.throws(() => assertIsolated({ ...sandbox, env: { ...env, DSH_HOME: '/Users/someone/.dsh' } }), /DSH_HOME is not inside the sandbox/)
  assert.throws(() => assertIsolated({ ...sandbox, env: { ...env, XDG_CONFIG_HOME: `${root}-evil/xdg` } }), /XDG_CONFIG_HOME is not inside/)
  assert.throws(() => assertIsolated({ ...sandbox, env: { ...env, DSH_AGENTS_HOME: undefined } }), /DSH_AGENTS_HOME is not inside the sandbox: unset/)
  assert.throws(() => assertIsolated({ ...sandbox, env: { ...env, HOME: '/elsewhere' } }), /HOME differs/)
})

test('the facts name the dsh, dsh-llm, cordis, SDK and CLI versions the sandbox holds, and the bridge commit', () => withTemp(dir => {
  const write = (path, fields) => {
    mkdirSync(join(dir, ...path.slice(0, -1)), { recursive: true })
    writeFileSync(join(dir, ...path), JSON.stringify(fields))
  }
  write(['dsh', 'node_modules', '@deepseek-ai', 'dsh-llm', 'package.json'], { version: '1.2.3-rc.4' })
  write(['dsh', 'node_modules', '@deepseek-ai', 'cordis', 'package.json'], { version: '4.5.6' })
  const sandbox = { root: dir, work: join(dir, 'work'), dshRoot: join(dir, 'dsh'), dshBin: 'dsh', patch: 'p.yml', env: { DSH_HOME: join(dir, 'home') } }
  const facts = factsOf(ROOT, sandbox, '1.2.3-rc.4', false)
  assert.deepEqual([facts.dsh, facts.dshLlm, facts.cordis, facts.sdk, facts.cli, facts.node], ['1.2.3-rc.4', '1.2.3-rc.4', '4.5.6', 'n/a', 'n/a', process.versions.node])
  assert.match(facts.bridgeCommit, /^[0-9a-f]{40}$/)
  assert.equal(facts.bridgeVersion, JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version)
  assert.equal(typeof facts.bridgeDirty, 'boolean')
  assert.throws(() => factsOf(ROOT, sandbox, '1.2.3-rc.4', true), /its Agent SDK was not found beside it/)
  write(['home', 'profiles', 'acp', 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'package.json'], { version: '0.3.336', claudeCodeVersion: '2.1.336' })
  assert.deepEqual([factsOf(ROOT, sandbox, '1.2.3-rc.4', true).sdk, factsOf(ROOT, sandbox, '1.2.3-rc.4', true).cli], ['0.3.336', '2.1.336'])
}))

test('ps output becomes a process table, and descendants are found through any depth', () => {
  const rows = parsePs('  1     0 /sbin/launchd\n 10     1 /usr/bin/node\n 11    10 /x/claude\n 12    11 /bin/sh\n 20     1 /x/claude\nnot a row\n')
  assert.deepEqual(rows.map(row => [row.pid, row.ppid, row.comm]), [[1, 0, 'launchd'], [10, 1, 'node'], [11, 10, 'claude'], [12, 11, 'sh'], [20, 1, 'claude']])
  assert.deepEqual(descendantsOf(rows, 10).map(row => row.pid), [11, 12])
  assert.deepEqual(descendantsOf(rows, 99), [])
})

test('a run directory whose owner is dead is swept with its transcripts; a live one is left alone', async () => withTemp(async dir => {
  const dead = spawnSync(process.execPath, ['-e', ''])
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = join(dir, 'claude')
  try {
    const projects = join(dir, 'claude', 'projects')
    const stale = join(dir, `${RUN_PREFIX}dead01`)
    const live = join(dir, `${RUN_PREFIX}live01`)
    const results = join(dir, 'dsh-bridge-live-compat-results-1')
    for (const path of [stale, live, results]) mkdirSync(join(path, 'v1', 'work'), { recursive: true })
    writeFileSync(join(stale, 'owner.json'), JSON.stringify({ pid: dead.pid, groups: [], works: [join(stale, 'v1', 'work')] }))
    writeFileSync(join(live, 'owner.json'), JSON.stringify({ pid: process.pid, groups: [], works: [] }))
    mkdirSync(join(projects, encodeCwd(join(stale, 'v1', 'work'))), { recursive: true })
    assert.deepEqual(await sweepStale(dir), { removed: [stale], refused: [] })
    assert.deepEqual([existsSync(stale), existsSync(live), existsSync(results)], [false, true, true])
    assert.deepEqual(readdirSync(projects), [])
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  }
}))

test('a sweep removes the transcripts of the working directories inside the run directory it is sweeping, and no others', async () => withTemp(async dir => {
  const dead = spawnSync(process.execPath, ['-e', ''])
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = join(dir, 'claude')
  try {
    const projects = join(dir, 'claude', 'projects')
    const stale = join(dir, `${RUN_PREFIX}dead01`)
    const live = join(dir, `${RUN_PREFIX}live01`)
    const own = join(stale, 'v1', 'work')
    const others = [join(live, 'v1', 'work'), join(dir, 'elsewhere', `${RUN_PREFIX}dead01`, 'v1', 'work'), join(stale, 'v2', 'work', 'deeper')]
    mkdirSync(stale)
    writeFileSync(join(stale, 'owner.json'), JSON.stringify({ pid: dead.pid, groups: [], works: [own, ...others] }))
    for (const work of [own, ...others]) mkdirSync(join(projects, encodeCwd(work)), { recursive: true })
    const swept = await sweepStale(dir)
    assert.deepEqual(swept.removed, [stale])
    assert.deepEqual(readdirSync(projects).toSorted(), others.map(work => encodeCwd(work)).toSorted())
    assert.equal(swept.refused.length, others.length)
    for (const work of others) assert.ok(swept.refused.some(line => line.includes(`not inside this run directory, its transcripts left alone: ${work}`)), work)
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  }
}))

test('an owner file that is not the shape of one names nothing to signal or remove, and does not stop the sweep', async () => withTemp(async dir => {
  const dead = spawnSync(process.execPath, ['-e', ''])
  const bystander = spawn('/bin/sleep', ['60'], { detached: true, stdio: 'ignore' })
  try {
    for (const owner of ['not json', '[]', { pid: dead.pid }, { pid: dead.pid, groups: 'x', works: [] }, { pid: dead.pid, groups: [], works: 'x' }, { pid: 'x', groups: [bystander.pid], works: [] }, { pid: dead.pid, groups: [], works: [7, null, '/etc'] }]) {
      const stale = join(dir, `${RUN_PREFIX}dead01`)
      mkdirSync(stale)
      writeFileSync(join(stale, 'owner.json'), typeof owner === 'string' ? owner : JSON.stringify(owner))
      assert.deepEqual((await sweepStale(dir)).removed, [stale], JSON.stringify(owner))
      assert.equal(groupAlive(bystander.pid), true, JSON.stringify(owner))
    }
  } finally {
    reap(bystander.pid)
  }
}))

test('ps output becomes members with their group, start and whole command line', () => {
  const members = parseMembers('    1     1 Thu Dec  3 03:29:43 2026     /sbin/launchd\n  560   500 Fri Dec 11 00:15:40 2026     node /x/dsh --profile acp --patch /tmp/a b/p.yml\nnot a row\n')
  assert.deepEqual(members, [
    { pid: 1, pgid: 1, start: 'Thu Dec 3 03:29:43 2026', command: '/sbin/launchd' },
    { pid: 560, pgid: 500, start: 'Fri Dec 11 00:15:40 2026', command: 'node /x/dsh --profile acp --patch /tmp/a b/p.yml' },
  ])
  assert.ok(liveProcesses().some(member => member.pid === process.pid && member.command.includes('--test')))
})

const START = 'Fri Dec 11 00:15:40 2026'
const member = (pid, pgid, start, command) => ({ pid, pgid, start, command })

test('a process group is the claim\'s only if its leader started when the claim says and names the sandbox, or, with no leader, every member runs from or works in it', () => {
  const claim = { pgid: 500, start: START, root: '/tmp/run-x/v1' }
  const works = new Map([[502, '/tmp/run-x/v1/work/sub'], [503, '/Users/someone/project'], [504, '/tmp/run-x/v10/work'], [507, '/tmp/run-x/v1']])
  const owned = (...members) => ownershipOf(claim, members, pid => works.get(pid))
  const leader = command => member(500, 500, START, command)
  const dsh = 'node /x/dsh --profile acp --patch /tmp/run-x/v1/live-compat.patch.yml'
  assert.deepEqual(owned(member(9, 9, START, 'unrelated')), { proven: true, alive: false })
  assert.deepEqual(owned(leader(dsh), member(501, 500, START, 'claude')), { proven: true, alive: true })
  assert.match(owned(member(500, 500, 'Sun Jan 4 00:00:00 2026', dsh)).why, /started Sun Jan 4 00:00:00 2026, not Fri Dec 11 00:15:40 2026: the group id was reused/)
  assert.match(owned(leader('/bin/sleep 60')).why, /does not name \/tmp\/run-x\/v1/)
  assert.match(owned(leader('node /x/dsh --patch /tmp/run-x/v10/p.yml')).why, /does not name/)
  assert.deepEqual(owned(member(502, 500, START, 'claude --print')), { proven: true, alive: true })
  assert.deepEqual(owned(member(507, 500, START, 'sleep 30')), { proven: true, alive: true })
  assert.deepEqual(owned(member(502, 500, START, 'claude'), member(505, 500, START, 'node /tmp/run-x/v1/helper.js')), { proven: true, alive: true })
  assert.match(owned(member(502, 500, START, 'claude'), member(503, 500, START, 'sleep 30')).why, /pid 503 \(sleep 30\) neither runs from nor works in \/tmp\/run-x\/v1/)
  assert.match(owned(member(504, 500, START, 'sleep 30')).why, /pid 504/)
  assert.match(owned(member(506, 500, START, 'sleep 30')).why, /pid 506/)
})

/** Starts `script` as the leader of its own process group, with `root/leader` in its command line so the group can be told from others. */
const startGroup = (script, root, options = {}) => spawn('/bin/sh', ['-c', script, join(root, 'leader')], { detached: true, stdio: ['pipe', 'ignore', 'ignore'], ...options })

const claimOf = (child, root) => ({ pgid: child.pid, start: liveProcesses().find(candidate => candidate.pid === child.pid).start, root })

const groupAlive = pgid => {
  try {
    process.kill(-pgid, 0)
    return true
  } catch {
    return false
  }
}

const reap = pgid => {
  try {
    process.kill(-pgid, 'SIGKILL')
  } catch {
    // already gone
  }
}

test('a sweep never signals a process group it cannot prove is the dead run\'s, however the owner file lists it', async () => withTemp(async dir => {
  const dead = spawnSync(process.execPath, ['-e', ''])
  const bystander = spawn('/bin/sleep', ['60'], { detached: true, stdio: 'ignore' })
  try {
    const stale = join(dir, `${RUN_PREFIX}dead01`)
    const truth = liveProcesses().find(candidate => candidate.pid === bystander.pid).start
    const listings = [
      bystander.pid,
      { pgid: bystander.pid, start: truth, root: join(stale, 'v1') },
      { pgid: bystander.pid, start: 'Thu Jan 1 00:00:00 1970', root: join(stale, 'v1') },
      { pgid: bystander.pid, start: truth, root: join(dir, 'elsewhere', 'v1') },
      { pgid: 1, start: truth, root: join(stale, 'v1') },
      { pgid: 0, start: truth, root: join(stale, 'v1') },
    ]
    for (const entry of listings) {
      mkdirSync(stale)
      writeFileSync(join(stale, 'owner.json'), JSON.stringify({ pid: dead.pid, groups: [entry], works: [] }))
      const swept = await sweepStale(dir)
      assert.deepEqual(swept.removed, [stale], JSON.stringify(entry))
      assert.equal(swept.refused.length, 1, JSON.stringify(entry))
      assert.equal(groupAlive(bystander.pid), true, `${JSON.stringify(entry)} got the bystander killed`)
    }
  } finally {
    reap(bystander.pid)
  }
}))

test('a claim whose root is outside the dead run\'s own directory is not honoured, even when the process bears it out', async () => withTemp(async dir => {
  const dead = spawnSync(process.execPath, ['-e', ''])
  const stale = join(dir, `${RUN_PREFIX}dead01`)
  const elsewhere = join(dir, 'elsewhere', 'v1')
  mkdirSync(stale)
  mkdirSync(elsewhere, { recursive: true })
  const child = startGroup('sleep 30 & sleep 30', elsewhere)
  try {
    writeFileSync(join(stale, 'owner.json'), JSON.stringify({ pid: dead.pid, groups: [claimOf(child, elsewhere)], works: [] }))
    const swept = await sweepStale(dir)
    assert.deepEqual(swept.removed, [stale])
    assert.equal(swept.refused.length, 1)
    assert.match(swept.refused[0], /not a claim of this run/)
    assert.equal(groupAlive(child.pid), true)
  } finally {
    reap(child.pid)
  }
}))

test('a group that is proven the dead run\'s is ended by the sweep, with its leader or without it', async () => withTemp(async dir => {
  const dead = spawnSync(process.execPath, ['-e', ''])
  const stale = join(dir, `${RUN_PREFIX}dead01`)
  const root = join(stale, 'v1')
  mkdirSync(join(root, 'work'), { recursive: true })
  const led = startGroup('sleep 30 & sleep 30', root, { cwd: root })
  const orphaned = startGroup('sleep 30 & read line', root, { cwd: join(root, 'work') })
  const foreign = startGroup('sleep 30 & read line', root, { cwd: dir })
  try {
    const claims = [led, orphaned, foreign].map(child => claimOf(child, root))
    for (const child of [orphaned, foreign]) {
      const gone = new Promise(resolve => child.once('exit', resolve))
      child.stdin.end()
      await gone
    }
    await until(() => groupAlive(orphaned.pid) && groupAlive(foreign.pid), 'the orphans to outlive their leaders')
    writeFileSync(join(stale, 'owner.json'), JSON.stringify({ pid: dead.pid, groups: claims, works: [] }))
    const swept = await sweepStale(dir)
    assert.deepEqual(swept.removed, [stale])
    assert.deepEqual([groupAlive(led.pid), groupAlive(orphaned.pid), groupAlive(foreign.pid)], [false, false, true])
    assert.equal(swept.refused.length, 1)
    assert.match(swept.refused[0], new RegExp(`group ${foreign.pid} left alone: pid \\d+ \\(sleep 30\\) neither runs from nor works in`))
  } finally {
    for (const child of [led, orphaned, foreign]) reap(child.pid)
  }
}))

test('a process group is ended, and ending one that is gone is not an error', async () => withTemp(async dir => {
  const child = startGroup('sleep 30 & sleep 30', dir)
  const claim = claimOf(child, dir)
  const gone = new Promise(resolve => child.once('exit', resolve))
  assert.equal(await killGroup(claim), undefined)
  await gone
  assert.equal(groupAlive(claim.pgid), false)
  assert.equal(await killGroup(claim), undefined)
}))

test('a process group that is not the claim\'s is refused with the reason, and left running', async () => withTemp(async dir => {
  const child = startGroup('sleep 30 & sleep 30', dir)
  try {
    const claim = claimOf(child, dir)
    assert.match(await killGroup({ ...claim, root: join(dir, 'other') }), /does not name/)
    assert.match(await killGroup({ ...claim, start: 'Thu Jan 1 00:00:00 1970' }), /the group id was reused/)
    assert.equal(groupAlive(child.pid), true)
  } finally {
    reap(child.pid)
  }
}))

test('nothing is signalled when the process table cannot be read, and the second signal waits on a second proof', async () => withTemp(async dir => {
  const child = startGroup('trap "" TERM; sleep 30 & while :; do sleep 1; done', dir)
  try {
    const claim = claimOf(child, dir)
    assert.deepEqual(signalGroup(claim, 'SIGTERM', () => undefined), { refused: 'the process table could not be read' })
    assert.equal(await killGroup(claim, () => undefined), 'the process table could not be read')
    assert.equal(groupAlive(child.pid), true)
    let reads = 0
    const replaced = () => {
      reads += 1
      const table = liveProcesses()
      return reads === 1 ? table : table.map(candidate => (candidate.pid === child.pid ? { ...candidate, start: 'Thu Jan 1 00:00:00 1970' } : candidate))
    }
    assert.match(await killGroup(claim, replaced, 100), /the group id was reused/)
    assert.equal(reads, 2)
    assert.equal(groupAlive(child.pid), true, 'the SIGKILL went out without a second proof')
  } finally {
    reap(child.pid)
  }
}))

test('a claim with no start time proves nothing while its leader is alive, and still proves a group whose leader is gone', () => {
  const claim = { pgid: 500, root: '/tmp/run-x/v1' }
  const dsh = 'node /x/dsh --profile acp --patch /tmp/run-x/v1/live-compat.patch.yml'
  assert.match(ownershipOf(claim, [member(500, 500, START, dsh)], () => undefined).why, /no start time was recorded for pid 500, so a reused group id cannot be ruled out/)
  assert.deepEqual(ownershipOf(claim, [member(502, 500, START, 'node /tmp/run-x/v1/helper.js')], () => undefined), { proven: true, alive: true })
  assert.deepEqual(ownershipOf(claim, [member(9, 9, START, 'unrelated')], () => undefined), { proven: true, alive: false })
})

test('a sweep ends a group written down without a start time only once its leader is gone and what is left is the sandbox\'s', async () => withTemp(async dir => {
  const dead = spawnSync(process.execPath, ['-e', ''])
  const stale = join(dir, `${RUN_PREFIX}dead01`)
  const root = join(stale, 'v1')
  mkdirSync(join(root, 'work'), { recursive: true })
  const led = startGroup('sleep 30 & sleep 30', root, { cwd: root })
  const orphaned = startGroup('sleep 30 & read line', root, { cwd: join(root, 'work') })
  try {
    const bare = child => ({ pgid: child.pid, root })
    const gone = new Promise(resolve => orphaned.once('exit', resolve))
    orphaned.stdin.end()
    await gone
    await until(() => groupAlive(orphaned.pid), 'the orphan to outlive its leader')
    writeFileSync(join(stale, 'owner.json'), JSON.stringify({ pid: dead.pid, groups: [bare(led), bare(orphaned)], works: [] }))
    const swept = await sweepStale(dir)
    assert.deepEqual(swept.removed, [stale])
    assert.deepEqual([groupAlive(led.pid), groupAlive(orphaned.pid)], [true, false])
    assert.equal(swept.refused.length, 1)
    assert.match(swept.refused[0], new RegExp(`group ${led.pid} left alone: no start time was recorded for pid ${led.pid}`))
  } finally {
    for (const child of [led, orphaned]) reap(child.pid)
  }
}))

test('a group written down with a start time that is not text names nothing to signal', async () => withTemp(async dir => {
  const dead = spawnSync(process.execPath, ['-e', ''])
  const stale = join(dir, `${RUN_PREFIX}dead01`)
  const root = join(stale, 'v1')
  mkdirSync(root, { recursive: true })
  const child = startGroup('sleep 30 & sleep 30', root, { cwd: root })
  try {
    writeFileSync(join(stale, 'owner.json'), JSON.stringify({ pid: dead.pid, groups: [{ ...claimOf(child, root), start: 7 }], works: [] }))
    const swept = await sweepStale(dir)
    assert.match(swept.refused[0], /not a claim of this run/)
    assert.equal(groupAlive(child.pid), true)
  } finally {
    reap(child.pid)
  }
}))

/** Records every signal sent to a process group, as `[group, signal]`, while `body` runs. */
const watchingGroupSignals = async body => {
  const sent = []
  const real = process.kill
  process.kill = (pid, signal) => {
    if (pid < 0) sent.push([-pid, signal])
    return real(pid, signal)
  }
  try {
    return await body(sent)
  } finally {
    process.kill = real
  }
}

test('a group is ended whole through its handle while the leader is not reaped, and is not signalled once it is', () => watchingGroupSignals(async sent => {
  const hooks = process.listenerCount('exit')
  const group = leadGroup('/bin/sh', ['-c', 'sleep 30 & sleep 30'], { stdio: 'ignore' }, () => {})
  try {
    assert.deepEqual(group.life(), { state: 'running', pgid: group.child.pid })
    assert.equal(runningId(group), group.child.pid)
    assert.equal(process.listenerCount('exit'), hooks + 1)
    await until(() => liveProcesses().filter(candidate => candidate.pgid === group.child.pid).length > 1, 'the leader and its children to be up')
    group.end()
    assert.deepEqual(sent, [[group.child.pid, 'SIGKILL']])
    assert.equal(await group.reaped, null)
    assert.deepEqual(group.life(), { state: 'reaped', code: null })
    await until(() => !groupAlive(group.child.pid), 'the whole group to be gone')
    sent.length = 0
    group.end()
    group.end()
    assert.deepEqual(sent, [], 'a group whose leader is reaped was signalled')
    assert.equal(process.listenerCount('exit'), hooks, 'the exit hook outlived the leader')
  } finally {
    reap(group.child.pid)
  }
}))

test('ending a group with nothing left to signal is no error, whether the system says no such process or, as macOS does for zombies, not permitted', async () => {
  const real = process.kill
  try {
    for (const code of ['ESRCH', 'EPERM', 'EINVAL']) {
      const group = leadGroup('/bin/sh', ['-c', 'sleep 30 & sleep 30'], { stdio: 'ignore' }, () => {})
      process.kill = (pid, signal) => {
        if (pid < 0) throw Object.assign(new Error(`kill ${code}`), { code })
        return real(pid, signal)
      }
      if (code === 'EINVAL') assert.throws(() => group.end(), /kill EINVAL/, 'any other failure is not swallowed')
      else group.end()
      process.kill = real
      assert.equal(group.life().state, 'running')
      reap(group.child.pid)
      await group.reaped
    }
  } finally {
    process.kill = real
  }
})

test('what a leader that exits on its own leaves in its group is ended in the tick it is reaped', async () => {
  const group = leadGroup('/bin/sh', ['-c', 'sleep 30 & exit 0'], { stdio: 'ignore' }, () => {})
  try {
    assert.equal(await group.reaped, 0)
    assert.deepEqual(group.life(), { state: 'reaped', code: 0 })
    await until(() => !groupAlive(group.child.pid), 'what the leader left behind to be gone')
  } finally {
    reap(group.child.pid)
  }
})

test('the hook that ends a group when the harness exits is installed with it and ends it', async () => {
  const before = process.listeners('exit')
  const group = leadGroup('/bin/sh', ['-c', 'sleep 30 & sleep 30'], { stdio: 'ignore' }, () => {})
  try {
    const [hook] = process.listeners('exit').filter(listener => !before.includes(listener))
    assert.equal(typeof hook, 'function')
    hook()
    assert.equal(await group.reaped, null)
    await until(() => !groupAlive(group.child.pid), 'the whole group to be gone')
    assert.deepEqual(process.listeners('exit'), before)
  } finally {
    reap(group.child.pid)
  }
})

test('a group that nothing takes is ended and the error goes on, and a command that does not start is no group', async () => {
  let held
  assert.throws(() => leadGroup('/bin/sh', ['-c', 'sleep 30 & sleep 30'], { stdio: 'ignore' }, group => { held = group; throw new Error('nothing takes it') }), /nothing takes it/)
  try {
    assert.equal(await held.reaped, null)
    await until(() => !groupAlive(held.child.pid), 'the whole group to be gone')
  } finally {
    reap(held.child.pid)
  }
  assert.throws(() => leadGroup('/nonexistent/dsh', [], {}, () => assert.fail('registered')), /did not start/)
  await pause(100)
})

test('dsh is started owned: its group is written down at once and again with its start time, and held by the teardown', () => withTemp(async dir => {
  const recorded = []
  const writtenBeforeEachRead = []
  const teardown = createTeardown(noReport)
  const hooks = process.listenerCount('exit')
  const processes = () => {
    writtenBeforeEachRead.push(recorded.length)
    return liveProcesses()
  }
  const dsh = startDsh(fakeSandbox(dir), teardown, claim => { recorded.push(claim) }, false, { processes })
  try {
    const { start } = liveProcesses().find(candidate => candidate.pid === dsh.pid)
    assert.deepEqual(recorded, [{ pgid: dsh.pid, root: dir }, { pgid: dsh.pid, root: dir, start }])
    assert.deepEqual(writtenBeforeEachRead, [1], 'the group was not in the owner file before the process table was first read')
    assert.deepEqual(ownershipOf(recorded[1], liveProcesses(), cwdOf), { proven: true, alive: true })
    assert.equal(process.listenerCount('exit'), hooks + 1)
    await teardown.run()
    await until(() => !groupAlive(dsh.pid), 'dsh to be ended by the teardown that held it from the start')
    assert.equal(process.listenerCount('exit'), hooks)
  } finally {
    reap(dsh.pid)
  }
}))

test('a process table that cannot be read leaves dsh owned all the same: its group is written down without a start time and ended by the teardown', () => withTemp(async dir => {
  const recorded = []
  const teardown = createTeardown(noReport)
  const dsh = startDsh(fakeSandbox(dir, 'ignore-eof'), teardown, claim => { recorded.push(claim) }, false, { processes: () => undefined })
  try {
    assert.deepEqual(recorded, [{ pgid: dsh.pid, root: dir }])
    await teardown.run()
    await until(() => liveProcesses().every(candidate => candidate.pgid !== dsh.pid), 'dsh and what it started to be gone')
  } finally {
    reap(dsh.pid)
  }
}))

test('dsh whose group cannot be written down is ended at once, with everything in its group, and the start fails', () => withTemp(async dir => {
  let led
  const record = claim => {
    led = claim.pgid
    throw new Error('the owner file is full')
  }
  assert.throws(() => startDsh(fakeSandbox(dir, 'ignore-eof'), createTeardown(noReport), record, false), /dsh was ended because its process group could not be recorded: the owner file is full/)
  try {
    assert.ok(led !== undefined)
    await until(() => liveProcesses().every(candidate => candidate.pgid !== led), 'dsh and what it started to be gone')
  } finally {
    reap(led)
  }
}))

test('dsh whose start time cannot be written down is ended at once as well, and the start fails', () => withTemp(async dir => {
  let led
  const record = claim => {
    led = claim.pgid
    if (claim.start !== undefined) throw new Error('the owner file is full')
  }
  assert.throws(() => startDsh(fakeSandbox(dir, 'ignore-eof'), createTeardown(noReport), record, false), /dsh was ended because its process group could not be recorded: the owner file is full/)
  try {
    await until(() => liveProcesses().every(candidate => candidate.pgid !== led), 'dsh and what it started to be gone')
  } finally {
    reap(led)
  }
}))

test('a start that arrives after teardown has begun ends the dsh it spawned at once and records nothing', () => withTemp(dir => watchingGroupSignals(async sent => {
  const teardown = createTeardown(noReport)
  await teardown.run()
  assert.throws(() => startDsh(fakeSandbox(dir, 'ignore-eof'), teardown, () => assert.fail('recorded'), false), /the run is being torn down/)
  try {
    assert.equal(sent.length, 1)
    assert.equal(sent[0][1], 'SIGKILL')
    await until(() => liveProcesses().every(candidate => candidate.pgid !== sent[0][0]), 'dsh and what it started to be gone')
  } finally {
    reap(sent[0][0])
  }
})))

test('a request in flight when dsh dies fails at once with that, and does not wait out its deadline', () => withTemp(async dir => {
  const teardown = createTeardown(noReport)
  const dsh = startDsh(fakeSandbox(dir, 'stall-initialize'), teardown, () => {}, false)
  try {
    const began = Date.now()
    const starting = dsh.start()
    await until(() => existsSync(join(dir, 'work', 'stalled')), 'dsh to stall on initialize')
    await teardown.run()
    await assert.rejects(starting, /dsh exited \(code none\) with requests unanswered/)
    assert.ok(Date.now() - began < 5_000, 'the request waited for its deadline')
  } finally {
    await teardown.run()
  }
}))

test('a write to a dsh that has closed its input is not fatal to the harness', () => withTemp(async dir => {
  const sandbox = fakeSandbox(dir)
  writeFileSync(sandbox.dshBin, '#!/bin/sh\nexec 0<&-\n: > closed\nexec sleep 30\n')
  const teardown = createTeardown(noReport)
  const dsh = startDsh(sandbox, teardown, () => {}, false)
  try {
    await until(() => existsSync(join(sandbox.work, 'closed')), 'dsh to close its input')
    dsh.cancel()
    dsh.cancel()
    await pause(200)
    assert.deepEqual(dsh.seen.filter(item => item.src === 'error'), [], 'a write to a dsh that is gone is no boundary error')
  } finally {
    await teardown.run()
  }
}))

test('stop ends a dsh that ignores the end of its input, and what is left in its group', () => withTemp(async dir => {
  const dsh = startDsh(fakeSandbox(dir, 'ignore-eof'), createTeardown(noReport), () => {}, false, { exitLimitMs: 300 })
  try {
    await dsh.start()
    assert.equal(liveProcesses().filter(candidate => candidate.pgid === dsh.pid).length, 2, 'dsh and the sleep it started share the group')
    const began = Date.now()
    assert.equal((await dsh.stop()).left, undefined, 'a dsh the harness ended did not leave anything')
    assert.ok(Date.now() - began < 5_000, 'stop waited no longer than the limit it was given')
    assert.equal(groupAlive(dsh.pid), false)
    await until(() => liveProcesses().every(candidate => candidate.pgid !== dsh.pid), 'everything in dsh\'s group to be gone')
  } finally {
    reap(dsh.pid)
  }
}))

test('stop ends what a dsh that left on its own left behind, and says how it left', () => withTemp(async dir => {
  const dsh = startDsh(fakeSandbox(dir, 'leaves-child'), createTeardown(noReport), () => {}, false)
  try {
    await dsh.start()
    assert.deepEqual(await dsh.stop(), { exitCode: 0, stderr: '', left: 1 })
    await until(() => liveProcesses().every(candidate => candidate.pgid !== dsh.pid), 'what dsh left in its group to be gone')
    assert.deepEqual(await dsh.stop(), { exitCode: 0, stderr: '', left: 1 })
  } finally {
    reap(dsh.pid)
  }
}))

test('stop says how many processes were in dsh\'s group when it left on its own, and reads the process table only when there were some', () => withTemp(async dir => {
  const reads = []
  const processes = () => {
    reads.push('read')
    return liveProcesses()
  }
  const room = name => {
    mkdirSync(join(dir, name))
    return join(dir, name)
  }
  const clean = startDsh(fakeSandbox(room('clean')), createTeardown(noReport), () => {}, false, { processes })
  try {
    await clean.start()
    reads.length = 0
    assert.deepEqual(await clean.stop(), { exitCode: 0, stderr: '', left: 0 })
    assert.deepEqual(reads, [], 'the process table was read for a group that was empty')
  } finally {
    reap(clean.pid)
  }
  const leaving = startDsh(fakeSandbox(room('leaving'), 'leaves-child'), createTeardown(noReport), () => {}, false, { processes: () => undefined })
  try {
    await leaving.start()
    assert.deepEqual(await leaving.stop(), { exitCode: 0, stderr: '', left: undefined }, 'a table that cannot say leaves the count unknown, not zero')
  } finally {
    reap(leaving.pid)
  }
}))

test('a group id is read from the group only while its leader runs', async () => {
  const group = leadGroup('/bin/sh', ['-c', 'exit 0'], { stdio: 'ignore' }, () => {})
  assert.equal(runningId(group), group.child.pid)
  await group.reaped
  assert.throws(() => runningId(group), /the group is reaped, so it has no id/)
  assert.deepEqual(Object.keys(group).toSorted(), ['child', 'end', 'life', 'reaped'], 'the group carries no id of its own')
})

/** Runs `body` with a `ps` that answers nothing, ever, first on PATH. */
const withHungPs = async (dir, body) => {
  const bin = join(dir, 'ps-bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'ps'), '#!/bin/sh\nexec sleep 600\n')
  chmodSync(join(bin, 'ps'), 0o755)
  const previous = process.env.PATH
  process.env.PATH = `${bin}:${previous}`
  try {
    return await body()
  } finally {
    process.env.PATH = previous
  }
}

test('a process table read that gets no answer is cut off at the limit it is given, and says so', () => withTemp(dir => withHungPs(dir, () => {
  const took = read => {
    const began = Date.now()
    read()
    return Date.now() - began
  }
  assert.ok(took(() => assert.equal(liveProcesses(200), undefined)) < 2_000, 'a hung ps held the harness past its limit')
  assert.ok(took(() => assert.throws(() => processTable(200), /ps failed: no answer within 200 ms/)) < 2_000, 'a hung ps held the harness past its limit')
})))

test('a failed write to dsh\'s input is a boundary error, except EPIPE, which is dsh already gone', () => withTemp(async dir => {
  const real = Duplex.prototype.write
  const failWith = code => {
    Duplex.prototype.write = function failing() {
      this.emit('error', Object.assign(new Error(`write ${code}`), { code }))
      return false
    }
  }
  const dsh = startDsh(fakeSandbox(dir), createTeardown(noReport), () => {}, false)
  try {
    await dsh.start()
    failWith('EPIPE')
    dsh.cancel()
    assert.deepEqual(dsh.seen.filter(item => item.src === 'error'), [])
    failWith('EBADF')
    dsh.cancel()
    assert.deepEqual(dsh.seen.filter(item => item.src === 'error'), [{ src: 'error', error: { source: 'acp', why: 'writing to dsh failed: write EBADF' } }])
  } finally {
    Duplex.prototype.write = real
    await dsh.stop()
    reap(dsh.pid)
  }
}))

test('stop withdraws the teardown step that held dsh once dsh is gone, and not before', () => withTemp(async dir => {
  const added = []
  const withdrawn = []
  const teardown = { add: step => { added.push(step); return () => { withdrawn.push(step) } } }
  const dsh = startDsh(fakeSandbox(dir), teardown, () => {}, false)
  try {
    assert.equal(added.length, 1)
    await dsh.start()
    assert.deepEqual(withdrawn, [])
    await dsh.stop()
    assert.deepEqual(withdrawn, added)
  } finally {
    reap(dsh.pid)
  }
}))

test('a group written to the owner file again replaces what was written for it, so the start time comes after the group', () => withTemp(dir => {
  const previous = process.env.TMPDIR
  process.env.TMPDIR = dir
  try {
    const runDir = createRunDir()
    const written = () => JSON.parse(readFileSync(join(runDir.path, 'owner.json'), 'utf8')).groups
    runDir.addGroup({ pgid: 4242, root: join(runDir.path, 'v1') })
    runDir.addGroup({ pgid: 4343, root: join(runDir.path, 'v2') })
    assert.deepEqual(written(), [{ pgid: 4242, root: join(runDir.path, 'v1') }, { pgid: 4343, root: join(runDir.path, 'v2') }])
    runDir.addGroup({ pgid: 4242, root: join(runDir.path, 'v1'), start: 'Fri Dec 11 00:15:40 2026' })
    assert.deepEqual(written(), [{ pgid: 4242, root: join(runDir.path, 'v1'), start: 'Fri Dec 11 00:15:40 2026' }, { pgid: 4343, root: join(runDir.path, 'v2') }])
    runDir.remove()
  } finally {
    if (previous === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previous
  }
}))

test('teardown undoes the last thing set up first, once, whatever fails, and takes no new work once it has begun', async () => {
  const order = []
  const reported = []
  const teardown = createTeardown(message => { reported.push(message) })
  teardown.add(() => { order.push('lock') })
  teardown.add(() => { order.push('run directory') })
  const withdrawn = teardown.add(() => { order.push('withdrawn') })
  teardown.add(async () => {
    await pause(5)
    order.push('sandbox')
  })
  teardown.add(() => { throw new Error('dsh would not stop') })
  withdrawn()
  const first = teardown.run()
  assert.throws(() => teardown.add(() => {}), /being torn down/)
  await Promise.all([first, teardown.run()])
  await teardown.run()
  assert.deepEqual(order, ['sandbox', 'run directory', 'lock'])
  assert.deepEqual(reported, ['dsh would not stop'])
})

test('a run directory is removed with its owner file last, so a removal that stops part way still leaves what a sweep needs', () => withTemp(dir => {
  const previous = process.env.TMPDIR
  process.env.TMPDIR = dir
  try {
    const runDir = createRunDir()
    const locked = join(runDir.path, 'v1', 'locked')
    mkdirSync(locked, { recursive: true })
    writeFileSync(join(locked, 'file'), 'x')
    writeFileSync(join(runDir.path, 'a-file'), 'x')
    if (process.getuid?.() !== 0) {
      chmodSync(locked, 0o500)
      try {
        assert.throws(() => runDir.remove())
        assert.equal(existsSync(join(runDir.path, 'owner.json')), true)
      } finally {
        chmodSync(locked, 0o700)
      }
    }
    runDir.remove()
    assert.equal(existsSync(runDir.path), false)
  } finally {
    if (previous === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previous
  }
}))

const stalledFile = run => {
  const [name] = readdirSync(run.temp).filter(entry => entry.startsWith(RUN_PREFIX))
  return name === undefined ? undefined : join(run.temp, name, 'v1', 'work', 'stalled')
}

const ownerGroups = run => {
  const [name] = readdirSync(run.temp).filter(entry => entry.startsWith(RUN_PREFIX))
  return JSON.parse(readFileSync(join(run.temp, name, 'owner.json'), 'utf8')).groups
}

test('a run that completes leaves no run directory, no lock and no process, and has written its report', () => withTemp(async dir => {
  const run = runMain(dir)
  const { code } = await run.closed
  assert.equal(code, 0, run.output.err)
  assert.deepEqual(run.leftovers(), { entries: [], processes: [] })
  const report = JSON.parse(readFileSync(join(dir, 'results', '0.2.2-rc.5.json'), 'utf8'))
  assert.deepEqual(report.notes.filter(note => /^dsh exited|owner file has no start time/.test(note)), [], 'dsh was ended by the teardown, not stopped when its version was done, or its start time was not written')
  assert.deepEqual(report.notes.filter(note => /^dsh left/.test(note)), ['dsh left 0 processes in its group when it exited'])
}))

test('a run says how many processes dsh left in its group when it left on its own, and that it ended them', () => withTemp(async dir => {
  const run = runMain(dir, { FAKE_DSH_FLAW: 'leaves-child' })
  const { code } = await run.closed
  assert.equal(code, 0, run.output.err)
  const report = JSON.parse(readFileSync(join(dir, 'results', '0.2.2-rc.5.json'), 'utf8'))
  assert.deepEqual(report.notes.filter(note => /^dsh left/.test(note)), ['dsh left 1 process in its group when it exited (the harness ended them)'])
  assert.deepEqual(run.leftovers(), { entries: [], processes: [] })
}))

test('a run that breaks leaves no run directory, no lock and no process, and exits 1 with the reason', () => withTemp(async dir => {
  const run = runMain(dir, { HARNESS_INSTALL_FAILS: '1' })
  const { code } = await run.closed
  assert.equal(code, 1)
  assert.match(run.output.err, /the run broke: npm install of @deepseek-ai\/dsh failed: the registry is down/)
  assert.deepEqual(run.leftovers(), { entries: [], processes: [] })
}))

test('an interrupt while dsh is running stops dsh first, then removes the run directory, and leaves no lock and no report', () => withTemp(async dir => {
  const run = runMain(dir, { FAKE_DSH_WRITES_INTO_HOME: '1' })
  const written = () => {
    const [runDir] = readdirSync(run.temp).filter(name => name.startsWith(RUN_PREFIX))
    return runDir !== undefined && existsSync(join(run.temp, runDir, 'v1', 'home')) && readdirSync(join(run.temp, runDir, 'v1', 'home')).length > 0
  }
  await until(() => /running 9 planned requests/.test(run.output.out) && written(), 'dsh to be running and writing')
  run.child.kill('SIGINT')
  const { code } = await run.closed
  assert.equal(code, 130, run.output.err)
  assert.doesNotMatch(run.output.err, /cleanup failed/)
  assert.deepEqual(run.leftovers(), { entries: [], processes: [] })
  assert.equal(existsSync(join(dir, 'results')), false)
}))

test('while a run is in flight its owner file names the process group dsh leads, with the sandbox as its root', () => withTemp(async dir => {
  const run = runMain(dir, { FAKE_DSH_FLAW: 'stall-session-new' })
  await until(() => existsSync(stalledFile(run) ?? ''), 'dsh to stall with the run in flight')
  const [name] = readdirSync(run.temp).filter(entry => entry.startsWith(RUN_PREFIX))
  const [group] = ownerGroups(run)
  assert.equal(group.root, join(realpathSync(run.temp), name, 'v1'))
  assert.match(group.start, /^\w{3} \w{3} \d{1,2} \d\d:\d\d:\d\d \d{4}$/)
  assert.deepEqual(ownershipOf(group, liveProcesses(), cwdOf), { proven: true, alive: true })
  assert.equal(liveProcesses().find(candidate => candidate.pid === group.pgid).pgid, group.pgid)
  run.child.kill('SIGINT')
  assert.equal((await run.closed).code, 130, run.output.err)
  assert.deepEqual(run.leftovers(), { entries: [], processes: [] })
}))

const SIGNALS = [['SIGINT', 130], ['SIGTERM', 143]]

for (const [stall, waiting] of [['boot', 'the observer plugin to load'], ['initialize', 'the answer to initialize'], ['session-new', 'the answer to session/new']]) {
  test(`a signal while the harness waits for ${waiting} ends the run clean: no group, no run directory, no lock, the signal's exit code`, async () => {
    for (const [signal, expected] of SIGNALS) {
      await withTemp(async dir => {
        const run = runMain(dir, { FAKE_DSH_FLAW: `stall-${stall}` })
        await until(() => existsSync(stalledFile(run) ?? ''), `dsh to stall at ${stall}`)
        const [group] = ownerGroups(run)
        assert.equal(typeof group.pgid, 'number', `${signal}: dsh's group was not yet written down`)
        run.child.kill(signal)
        const { code } = await run.closed
        assert.equal(code, expected, `${signal}: ${run.output.err}`)
        assert.doesNotMatch(run.output.err, /cleanup failed/, signal)
        assert.deepEqual(run.leftovers(), { entries: [], processes: [] }, signal)
        assert.equal(liveProcesses().some(candidate => candidate.pgid === group.pgid), false, `${signal}: dsh's group is still there`)
        assert.equal(existsSync(join(dir, 'results')), false, signal)
      })
    }
  })
}

test('a signal while dsh is being installed ends the install and leaves nothing: no process, no run directory, no lock', async () => {
  for (const [signal, expected] of SIGNALS) {
    await withTemp(async dir => {
      const run = runMain(dir, { HARNESS_INSTALL_STALLS: '1' })
      await until(() => {
        const [name] = readdirSync(run.temp).filter(entry => entry.startsWith(RUN_PREFIX))
        return name !== undefined && existsSync(join(run.temp, name, 'v1', 'installing'))
      }, 'the install to be running')
      await until(() => run.leftovers().processes.length > 0, 'the install child to be up')
      run.child.kill(signal)
      const { code } = await run.closed
      assert.equal(code, expected, `${signal}: ${run.output.err}`)
      assert.doesNotMatch(run.output.err, /cleanup failed/, signal)
      await until(() => run.leftovers().processes.length === 0, `${signal}: the install child to be gone`, 3_000)
      assert.deepEqual(run.leftovers(), { entries: [], processes: [] }, signal)
    })
  }
})

/** A `ps` that fails every time, or only the first time, and otherwise is the real one, put first on the harness's PATH. */
const failingPs = (dir, mode) => {
  const bin = join(dir, 'ps-bin')
  mkdirSync(bin)
  const real = spawnSync('/bin/sh', ['-c', 'command -v ps'], { encoding: 'utf8' }).stdout.trim()
  const failed = join(dir, 'ps-failed')
  const once = `if [ ! -e "${failed}" ]; then : > "${failed}"; echo "ps: injected failure" >&2; exit 1; fi\n`
  writeFileSync(join(bin, 'ps'), `#!/bin/sh\n${mode === 'always' ? 'echo "ps: injected failure" >&2\nexit 1\n' : once}exec "${real}" "$@"\n`)
  chmodSync(join(bin, 'ps'), 0o755)
  return `${bin}:${process.env.PATH}`
}

test('a process table that cannot be read, always or once, changes nothing about how a signalled run ends: dsh is still ended by its handle', async () => {
  for (const mode of ['always', 'once']) {
    for (const [signal, expected] of SIGNALS) {
      await withTemp(async dir => {
        const run = runMain(dir, { FAKE_DSH_FLAW: 'stall-session-new', PATH: failingPs(dir, mode) })
        await until(() => existsSync(stalledFile(run) ?? ''), 'dsh to stall')
        const [group] = ownerGroups(run)
        assert.deepEqual(Object.keys(group).toSorted(), ['pgid', 'root'], `ps fails ${mode}: the start time was written without a ps that could say it`)
        run.child.kill(signal)
        const { code } = await run.closed
        assert.equal(code, expected, `ps fails ${mode}, ${signal}: ${run.output.err}`)
        assert.doesNotMatch(run.output.err, /cleanup failed/, `ps fails ${mode}, ${signal}`)
        assert.deepEqual(run.leftovers(), { entries: [], processes: [] }, `ps fails ${mode}, ${signal}`)
        assert.equal(liveProcesses().some(candidate => candidate.pgid === group.pgid), false, `ps fails ${mode}, ${signal}: dsh's group is still there`)
      })
    }
  }
})

test('a run whose dsh start time could not be read still passes, and its report says its group was written without one', () => withTemp(async dir => {
  const run = runMain(dir, { PATH: failingPs(dir, 'once') })
  const { code } = await run.closed
  assert.equal(code, 0, run.output.err)
  const report = JSON.parse(readFileSync(join(dir, 'results', '0.2.2-rc.5.json'), 'utf8'))
  assert.equal(report.notes.filter(note => /owner file has no start time for dsh's group/.test(note)).length, 1)
  assert.deepEqual(run.leftovers(), { entries: [], processes: [] })
}))

test('a run whose process table cannot be read at all is inconclusive with the reason and leaves nothing behind', () => withTemp(async dir => {
  const run = runMain(dir, { PATH: failingPs(dir, 'always') })
  const { code } = await run.closed
  assert.equal(code, 3, run.output.err)
  assert.match(readFileSync(join(dir, 'results', '0.2.2-rc.5.md'), 'utf8'), /not reached: ps failed: ps: injected failure/)
  assert.deepEqual(run.leftovers(), { entries: [], processes: [] })
}))

test('the lock is taken once, refused while its holder lives, and taken over from a dead one', () => withTemp(dir => {
  const release = acquireLock(dir)
  assert.throws(() => acquireLock(dir), /another live-compat run is in progress \(pid \d+\)/)
  release()
  assert.equal(existsSync(join(dir, 'dsh-bridge-live-compat.lock')), false)
  const dead = spawnSync(process.execPath, ['-e', ''])
  writeFileSync(join(dir, 'dsh-bridge-live-compat.lock'), String(dead.pid))
  acquireLock(dir)()
}))

const runEntry = (value, ...args) => {
  const env = { PATH: process.env.PATH }
  if (value !== undefined) env.BRIDGE_LIVE_COMPAT = value
  return spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, env, encoding: 'utf8', timeout: 5_000 })
}

test('the entry script refuses with exit 2 and says how to opt in unless BRIDGE_LIVE_COMPAT is exactly 1', () => {
  for (const value of [undefined, '', '0', 'true', 'yes', '11', ' 1']) {
    const run = runEntry(value, '--driver-check')
    assert.equal(run.status, 2, JSON.stringify(value))
    assert.equal(run.stdout, '', JSON.stringify(value))
    assert.match(run.stderr, /live-compat refused/)
    assert.match(run.stderr, /BRIDGE_LIVE_COMPAT=1 npm run test:live-compat/)
  }
})

test('the entry script imports nothing before its guard has run, and then only the main module', () => {
  const source = readFileSync(SCRIPT, 'utf8')
  assert.deepEqual(staticImportsOf(source), [])
  const guard = source.indexOf('const refusal = refusalReason()')
  assert.ok(guard > 0)
  const dynamicImports = dynamicImportsOf(source)
  assert.deepEqual(dynamicImports.map(item => item.specifier), ['./live-compat/main.ts'])
  for (const { start, inRun } of dynamicImports) assert.ok(inRun && start < guard)
})

test('no other npm script and no CI step runs the live compatibility test, and nothing in npm test imports the account-reaching modules', () => {
  const { scripts } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(scripts['test:live-compat'], 'node scripts/live-compat.mjs')
  for (const [name, command] of Object.entries(scripts)) {
    if (name !== 'test:live-compat' && name !== 'check') assert.doesNotMatch(command, /live-compat/, name)
  }
  assert.match(scripts.check, /^tsc -p tsconfig\.json --noEmit && tsc -p scripts\/live-compat\/tsconfig\.json$/)
  const workflows = join(ROOT, '.github', 'workflows')
  for (const file of readdirSync(workflows)) assert.doesNotMatch(readFileSync(join(workflows, file), 'utf8'), /live-compat|BRIDGE_LIVE_COMPAT/i, file)
})
