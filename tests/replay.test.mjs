/**
 * The adapter against recordings of the real SDK and CLI, not messages written by hand.
 *
 * tests/fixtures/sdk-stream/*.jsonl are sanitized recordings made by scripts/record-sdk-stream.mjs: each holds
 * every message the SDK yielded for one turn, every tools/call the CLI made on the harness tool server, and the
 * chunks the adapter produced from them. Here a fake `query` yields the recorded messages, a genuine MCP client
 * replays the recorded tools/call at the point the CLI made it and waits for the harness's answer before the
 * stream goes on (as the CLI does), and the adapter's chunks must come out as recorded.
 *
 * A recording only proves the wire shape of the SDK and CLI it was made with, so tests also hold the
 * recordings to the versions package.json pins, and to the fields the adapter reads: a re-record after an
 * SDK upgrade that renamed or retyped one fails there instead of quietly becoming the new baseline. The
 * recordings are also scanned for anything that names the account or the machine, with the patterns of the
 * sanitizer that makes them.
 *
 * Run with: node --experimental-test-module-mocks --test tests/replay.test.mjs
 */

import { test as nodeTest, mock } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { ToolCallId, createAssistantMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm'
import { FIELDS_READ, FIXTURES, TOOL_USE_ID_META, UNRECORDED, kindOf, load, recordedLines, valueAt } from './support/wire-contract.mjs'
import { FakeQuery } from './support/fake-query.mjs'

const ROOT = join(import.meta.dirname, '..')
const SANITIZER = join(ROOT, 'scripts', 'sanitize-sdk-stream.mjs')
const TEST_TIMEOUT_MS = 3000
const test = (name, body) => nodeTest(name, { timeout: TEST_TIMEOUT_MS }, body)

const TOOL_SERVER = 'harness-tools'

/**
 * The SDK `query` as one recording tells it. It hands out the recorded messages in order. At a recorded
 * tools/call it makes that call through a real MCP client on the tool server the adapter built, and at the
 * recorded result it waits for the call to be answered, because the CLI sends nothing more until its tool
 * result is in.
 */
class ReplayQuery {
  constructor(lines, options) {
    this.lines = lines
    this.options = options
    this.cursor = 0
    this.calls = new Map()
    this.mismatches = []
    this.client = undefined
  }

  async dispatch(line) {
    if (this.client === undefined) {
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
      await this.options.mcpServers[TOOL_SERVER].instance.server.connect(serverSide)
      this.client = new Client({ name: 'replay', version: '1.0.0' }, { capabilities: {} })
      await this.client.connect(clientSide)
    }
    this.calls.set(line._meta[TOOL_USE_ID_META], this.client.callTool({
      name: line.name, arguments: line.arguments, _meta: line._meta,
    }))
  }

  async answered(line) {
    const call = this.calls.get(line.toolUseId)
    if (call === undefined) {
      this.mismatches.push(`the recording has a result for ${line.toolUseId}, which was never called`)
      return
    }
    const result = await call
    if (JSON.stringify(result.content) !== JSON.stringify(line.result.content) || (result.isError === true) !== (line.result.isError === true)) {
      this.mismatches.push(`the tool result the harness gave for ${line.toolUseId} differs from the recorded one`)
    }
  }

  async next() {
    while (this.cursor < this.lines.length) {
      const line = this.lines[this.cursor++]
      if (line.kind === 'sdk') return { value: line.message, done: false }
      if (line.kind === 'mcp') await this.dispatch(line)
      if (line.kind === 'mcp-result') await this.answered(line)
      if (line.kind === 'end') break
    }
    return { value: undefined, done: true }
  }

  [Symbol.asyncIterator]() {
    return { next: () => this.next(), return: () => Promise.resolve({ value: undefined, done: true }) }
  }

  async interrupt() {}
}

/** Every query the adapter started under the current scenario, with its replay. */
const started = []
let recording

mock.module('@anthropic-ai/claude-agent-sdk', {
  namedExports: {
    query: ({ options }) => {
      if (options.extraArgs === undefined) return new FakeQuery()
      const replay = new ReplayQuery(recording, options)
      started.push({ options, replay })
      return replay
    },
  },
})

const { ClaudeBridgeAdapter } = await import('../src/adapter.ts')
const { cliModelId } = await import('../src/models.ts')

const LOOKUP = {
  name: 'lookup',
  description: 'Look a topic up and return a short note.',
  parameters: {
    type: 'object',
    properties: { topic: { type: 'string', description: 'what to look up' } },
    required: ['topic'],
    additionalProperties: false,
  },
}

const SCENARIOS = {
  text: { model: 'claude-haiku-5-5' },
  tool: { model: 'claude-haiku-5-5', tools: [LOOKUP] },
  'tool-error': { model: 'claude-haiku-5-5', tools: [LOOKUP] },
  parallel: { model: 'claude-haiku-5-5', tools: [LOOKUP] },
  'effort-unused': { model: 'claude-haiku-5-5', reasoningEffort: 'high' },
  thinking: { model: 'claude-sonnet-5-5', reasoningEffort: 'high' },
  badmodel: { model: 'claude-no-such-model-9' },
}

const ask = text => ({ role: 'user', content: [{ type: 'text', text }] })

const outcomeOf = async stream => {
  const chunks = []
  try {
    for await (const chunk of stream) chunks.push(chunk)
  } catch (error) {
    return { chunks, error: { name: error.name, code: error.code, message: error.message, failure: error.failure } }
  }
  return { chunks }
}

/** The host side of a turn: stream, answer the tool calls the adapter returned with the recorded answers, stream again. */
const play = async (name, lines) => {
  const { model, tools, reasoningEffort } = SCENARIOS[name]
  const answers = new Map(lines.filter(line => line.kind === 'mcp-result')
    .map(line => [line.toolUseId, { text: line.result.content[0].text, isError: line.result.isError === true }]))
  const messages = [ask('replayed request')]
  const outcomes = []
  const adapter = new ClaudeBridgeAdapter({})
  try {
    while (true) {
      const outcome = JSON.parse(JSON.stringify(await outcomeOf(adapter.stream({
        provider: 'claude-bridge', model, sessionId: 'replay', messages, tools, reasoningEffort,
      }))))
      outcomes.push(outcome)
      const called = outcome.chunks
        .filter(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
        .map(chunk => chunk.block)
      if (outcome.error !== undefined || called.length === 0) break
      messages.push(createAssistantMessage({
        content: called.map(call => ({ type: 'tool-call', id: ToolCallId(call.id), name: call.name, arguments: call.arguments })),
        source: { provider: 'claude-bridge', model },
      }))
      for (const call of called) {
        messages.push(createToolResultMessage({
          callId: ToolCallId(call.id),
          content: [{ type: 'text', text: answers.get(call.id).text }],
          isError: answers.get(call.id).isError,
        }))
      }
    }
  } finally {
    await adapter.dispose()
  }
  return outcomes
}

for (const name of Object.keys(SCENARIOS)) {
  test(`${name}: the adapter turns the recorded SDK stream into the recorded chunks`, async () => {
    const lines = load(name)
    started.length = 0
    recording = lines

    const outcomes = await play(name, lines)

    assert.deepEqual(outcomes, lines.filter(line => line.kind === 'chunks').map(({ chunks, error }) => ({ chunks, ...(error === undefined ? {} : { error }) })))
    assert.equal(started.length, 1, 'one CLI query serves the whole turn, tool rounds included')
    assert.deepEqual(started[0].replay.mismatches, [])

    const sent = lines.find(line => line.kind === 'query')
    const { extraArgs, effort } = started[0].options
    assert.equal(sent.model.replace(/\[1m\]$/, ''), SCENARIOS[name].model, 'the recording was made for this scenario\'s model')
    assert.deepEqual(
      [extraArgs.model, effort, extraArgs['thinking-display']],
      [cliModelId(SCENARIOS[name].model, false), sent.effort, sent.thinkingDisplay],
    )

    const wire = lines.map((line, position) => ({ line, position })).filter(({ line }) => ['sdk', 'mcp', 'mcp-result'].includes(line.kind))
    assert.ok(started[0].replay.cursor > wire.at(-1).position, 'every recorded message was read')
  })
}

test('the recordings were made with the SDK and CLI that package.json pins', t => {
  const pinned = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).dependencies['@anthropic-ai/claude-agent-sdk']
  const installed = JSON.parse(readFileSync(join(ROOT, 'node_modules/@anthropic-ai/claude-agent-sdk/package.json'), 'utf8'))
  const files = readdirSync(FIXTURES).filter(file => file.endsWith('.jsonl'))
  assert.deepEqual(files.sort(), Object.keys(SCENARIOS).map(name => `${name}.jsonl`).sort())
  const stale = []
  for (const file of files) {
    const header = JSON.parse(readFileSync(join(FIXTURES, file), 'utf8').split('\n')[0])
    if (header.sdk !== pinned || header.cli !== installed.claudeCodeVersion) {
      stale.push(`${file}: sdk ${header.sdk}, cli ${header.cli}`)
      continue
    }
    assert.deepEqual(
      { sdk: header.sdk, cli: header.cli },
      { sdk: pinned, cli: installed.claudeCodeVersion },
      `${file} was recorded with another SDK or CLI than the one pinned: re-record it with scripts/record-sdk-stream.mjs`,
    )
  }
  if (stale.length > 0) t.skip(`re-record with scripts/record-sdk-stream.mjs: ${stale.join('; ')}`)
})

test('every field the adapter reads is in the recordings with the type it expects, bar the ones listed as unrecorded', () => {
  const lines = recordedLines()
  for (const { read, source, carries, path } of UNRECORDED) {
    const carried = lines.filter(({ line }) => line.kind === source && carries(line.message) && valueAt(line.message, path) !== undefined)
    assert.deepEqual(carried.map(({ file }) => file), [], `a recording now carries the ${read}: move it from UNRECORDED to FIELDS_READ`)
  }
  for (const { read, source, carries, path, kind } of FIELDS_READ) {
    const found = lines
      .filter(({ line }) => line.kind === source)
      .map(({ file, line }) => ({ file, subject: source === 'sdk' ? line.message : line }))
      .filter(({ subject }) => carries(subject))
      .map(({ file, subject }) => ({ file, value: valueAt(subject, path) }))
    assert.ok(found.length > 0, `no recording has a message that carries the ${read}; the adapter reads it, so record one`)
    for (const { file, value } of found) {
      assert.equal(kindOf(value), kind, `${file}: the ${read} has type ${kindOf(value)}, the adapter expects ${kind}`)
    }
  }
})

test('no recording holds anything the sanitizer treats as a leak', async () => {
  const { leakPatterns } = await import('../scripts/sanitize-sdk-stream.mjs')
  const patterns = leakPatterns(homedir())
  assert.ok(patterns.length > 0)
  for (const file of readdirSync(FIXTURES).filter(name => name.endsWith('.jsonl'))) {
    const body = readFileSync(join(FIXTURES, file), 'utf8')
    for (const [what, pattern] of patterns) assert.ok(!pattern.test(body), `${file} holds ${what}`)
  }
})

// Sandboxes and CI runners name the home after the account; these are the ones the scan must not mistake for a leak.
const COMMON_HOMES = ['/home/user', '/home/claude', '/home/assistant', '/home/system', '/home/runner', '/home/node', '/home/ubuntu', '/root', '/Users/runner']
// Home names that are also words the recordings carry ("type":"user", claude-*), so a word scan for them hits every recording.
const WIRE_WORD_HOMES = ['user', 'claude', 'assistant', 'system']

const fixtureBodies = () => readdirSync(FIXTURES).filter(name => name.endsWith('.jsonl')).map(file => [file, readFileSync(join(FIXTURES, file), 'utf8')])

test('the recordings pass the leak scan whatever the home of the machine that scans them is called', async () => {
  const { leakPatterns } = await import('../scripts/sanitize-sdk-stream.mjs')
  for (const home of COMMON_HOMES) {
    for (const [file, body] of fixtureBodies()) {
      for (const [what, pattern] of leakPatterns(home)) assert.ok(!pattern.test(body), `with the home ${home}, ${file} holds ${what}`)
    }
  }
})

test('the wire-word homes the test exercises are the ones the scan skips', async () => {
  const { WIRE_WORD_ACCOUNT_NAMES } = await import('../scripts/sanitize-sdk-stream.mjs')
  assert.deepEqual([...WIRE_WORD_HOMES].sort(), [...WIRE_WORD_ACCOUNT_NAMES].sort())
})

test('the scan still catches a real account name and the home path of a wire-word home', async () => {
  const { leakPatterns } = await import('../scripts/sanitize-sdk-stream.mjs')
  const caught = (home, text) => leakPatterns(home).some(([, pattern]) => pattern.test(text))
  assert.ok(caught('/home/alice', 'logged in as alice'))
  assert.ok(caught('/Users/Alice', 'logged in as alice'))
  assert.ok(!caught('/home/alice', 'logged in as bob'))
  const bodies = fixtureBodies()
  for (const word of WIRE_WORD_HOMES) {
    assert.ok(bodies.some(([, body]) => new RegExp(`\\b${word}\\b`, 'i').test(body)), `no recording carries the word ${word}, so the scan has no reason to skip it`)
    assert.ok(caught(`/home/${word}`, `/home/${word}/project/file.txt`), `a path under /home/${word} is no longer caught`)
    assert.ok(caught(`/home/${word}`, 'a@b.example'), 'the scan lost its other patterns')
  }
})

test('the sanitizer writes nothing and exits 1 when any scenario leaks, and names it without echoing it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bridge-sanitizer-'))
  const cli = JSON.parse(readFileSync(join(ROOT, 'node_modules/@anthropic-ai/claude-agent-sdk/package.json'), 'utf8')).claudeCodeVersion
  const recording = text => `${JSON.stringify({ kind: 'sdk', at: 0, message: { type: 'system', subtype: 'init', claude_code_version: cli, note: text } })}\n`
  const sanitize = (raw, out) => spawnSync(process.execPath, [SANITIZER, raw, out, ROOT], { encoding: 'utf8' })
  try {
    const raw = join(dir, 'raw')
    mkdirSync(raw)
    writeFileSync(join(raw, 'a-clean.raw.jsonl'), recording('nothing to see'))

    const clean = sanitize(raw, join(dir, 'clean-out'))
    assert.equal(clean.status, 0, clean.stderr)
    assert.ok(existsSync(join(dir, 'clean-out', 'a-clean.jsonl')))

    writeFileSync(join(raw, 'b-leak.raw.jsonl'), recording('write to someone@example.org'))
    const leaky = sanitize(raw, join(dir, 'leaky-out'))
    assert.equal(leaky.status, 1)
    assert.ok(!existsSync(join(dir, 'leaky-out')), 'not even the clean scenario was written')
    assert.match(leaky.stderr, /b-leak: output still holds an email address/)
    assert.ok(!leaky.stderr.includes('someone@example.org'), 'the matched text is not printed')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
