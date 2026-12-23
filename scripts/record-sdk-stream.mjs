/**
 * Records what the real Claude Agent SDK and CLI emit, for the replay fixtures.
 *
 * The real adapter runs unchanged on top of the real SDK `query`, which is wrapped to copy every message it
 * yields, and every `tools/call` the CLI makes on the harness tool server, into one timeline. The host side
 * is played here: it sends the first request, answers the tool calls the adapter returns, and sends the
 * second request, exactly as the harness does. The adapter's output chunks are recorded too, so a replay can
 * assert them.
 *
 * This is a live run on the logged-in Claude account and each scenario is one real turn. The raw timeline is
 * unsanitized (it names the working directory and session ids); sanitize it before committing anything.
 *
 * Run from the repo root so the bundled CLI is used:
 *   node --experimental-test-module-mocks scripts/record-sdk-stream.mjs <rawDir> <cwd> <scenario>...
 * Scenarios: text, tool, tool-error, parallel, effort-unused, thinking, badmodel.
 */

import { mock } from 'node:test'
import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { QUOTA_EXCEEDED_CODE, ToolCallId, createAssistantMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm'

const [rawDir, cwd, ...names] = process.argv.slice(2)
if (rawDir === undefined || cwd === undefined || names.length === 0) {
  throw new Error('usage: record-sdk-stream.mjs <rawDir> <cwd> <scenario>...')
}
mkdirSync(rawDir, { recursive: true })
mkdirSync(cwd, { recursive: true })

const TURN_LIMIT_MS = 180_000
const TOOL_SERVER = 'harness-tools'

const real = await import('@anthropic-ai/claude-agent-sdk')
let timeline
let order = 0
const log = entry => appendFileSync(timeline, `${JSON.stringify({ at: order++, ...entry })}\n`)

const tapToolCalls = options => {
  const server = options.mcpServers?.[TOOL_SERVER]?.instance?.server
  const handlers = server?._requestHandlers
  const original = handlers?.get('tools/call')
  if (original === undefined) return
  handlers.set('tools/call', async (request, extra) => {
    log({ kind: 'mcp', name: request.params.name, arguments: request.params.arguments, _meta: request.params._meta })
    const result = await original(request, extra)
    log({ kind: 'mcp-result', toolUseId: request.params._meta?.['claudecode/toolUseId'], result })
    return result
  })
}

mock.module('@anthropic-ai/claude-agent-sdk', {
  namedExports: {
    query: ({ prompt, options }) => {
      if (options.extraArgs === undefined) return real.query({ prompt, options })
      log({ kind: 'query', prompt, model: options.extraArgs?.model, effort: options.effort, thinkingDisplay: options.extraArgs?.['thinking-display'] })
      tapToolCalls(options)
      const sdk = real.query({ prompt, options })
      return {
        [Symbol.asyncIterator]() {
          const iterator = sdk[Symbol.asyncIterator]()
          return {
            next: async () => {
              const step = await iterator.next()
              log(step.done === true ? { kind: 'end' } : { kind: 'sdk', message: step.value })
              return step
            },
            return: value => iterator.return?.(value) ?? Promise.resolve({ value, done: true }),
          }
        },
        interrupt: () => sdk.interrupt(),
      }
    },
  },
})

const { ClaudeBridgeAdapter } = await import('../src/adapter.ts')

const ask = text => ({ role: 'user', content: [{ type: 'text', text }] })

const tool = (name, description) => ({
  name,
  description,
  parameters: {
    type: 'object',
    properties: { topic: { type: 'string', description: 'what to look up' } },
    required: ['topic'],
    additionalProperties: false,
  },
})

const baseOptions = (model, extra) => ({ provider: 'claude-bridge', model, sessionId: 'record', ...extra })

const drain = async (adapter, options) => {
  const chunks = []
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TURN_LIMIT_MS)
  try {
    for await (const chunk of adapter.stream({ ...options, signal: controller.signal })) chunks.push(chunk)
  } catch (error) {
    return { chunks, error: { name: error.name, code: error.code, message: error.message, failure: error.failure } }
  } finally {
    clearTimeout(timer)
  }
  return { chunks, error: undefined }
}

let host = 0
const stream = async (adapter, options) => {
  const call = ++host
  log({ kind: 'host', call, messages: options.messages.length, tools: options.tools?.map(entry => entry.name), reasoningEffort: options.reasoningEffort })
  const outcome = await drain(adapter, options)
  log({ kind: 'chunks', call, ...outcome })
  return outcome
}

const calledTools = chunks => chunks
  .filter(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
  .map(chunk => chunk.block)

const answered = call => ({ text: `${JSON.parse(call.arguments).topic}: recorded answer`, isError: false })
const failed = call => ({ text: `${JSON.parse(call.arguments).topic}: lookup failed, the source is unavailable`, isError: true })

const toolRound = async (adapter, model, prompt, tools, answerFor = answered) => {
  const messages = [ask(prompt)]
  const first = await stream(adapter, baseOptions(model, { messages, tools }))
  const calls = calledTools(first.chunks)
  if (calls.length === 0) return first
  messages.push(createAssistantMessage({
    content: calls.map(call => ({ type: 'tool-call', id: ToolCallId(String(call.id)), name: call.name, arguments: call.arguments })),
    source: { provider: 'claude-bridge', model },
  }))
  for (const call of calls) {
    const { text, isError } = answerFor(call)
    messages.push(createToolResultMessage({
      callId: ToolCallId(String(call.id)),
      content: [{ type: 'text', text }],
      isError,
    }))
  }
  return stream(adapter, baseOptions(model, { messages, tools }))
}

const SCENARIOS = {
  text: adapter => stream(adapter, baseOptions('claude-haiku-5-5', {
    messages: [ask('Reply with exactly the word: pong')],
  })),
  tool: adapter => toolRound(adapter, 'claude-haiku-5-5',
    'Use the lookup tool once for the topic "tides", then tell me in one short sentence what it returned.',
    [tool('lookup', 'Look a topic up and return a short note.')]),
  'tool-error': adapter => toolRound(adapter, 'claude-haiku-5-5',
    'Use the lookup tool once for the topic "tides", then tell me in one short sentence what happened.',
    [tool('lookup', 'Look a topic up and return a short note.')], failed),
  parallel: adapter => toolRound(adapter, 'claude-haiku-5-5',
    'Call the lookup tool for the topic "sun" and, in the same step, for the topic "moon". Make both calls together, then say in one short sentence what they returned.',
    [tool('lookup', 'Look a topic up and return a short note.')]),
  'effort-unused': adapter => stream(adapter, baseOptions('claude-haiku-5-5', {
    messages: [ask('Which is larger, 17 * 24 or 19 * 22? Answer in one short sentence.')],
    reasoningEffort: 'high',
  })),
  thinking: adapter => stream(adapter, baseOptions('claude-sonnet-5-5', {
    messages: [ask('In how many ways can a 2 by 8 board be tiled with 1 by 2 dominoes and 2 by 2 squares? Work it out carefully, then reply with just the number.')],
    reasoningEffort: 'high',
  })),
  badmodel: adapter => stream(adapter, baseOptions('claude-no-such-model-9', {
    messages: [ask('Reply with exactly the word: pong')],
  })),
}

for (const name of names) {
  const scenario = SCENARIOS[name]
  if (scenario === undefined) throw new Error(`unknown scenario ${name}`)
  timeline = join(rawDir, `${name}.raw.jsonl`)
  writeFileSync(timeline, '')
  order = 0
  host = 0
  const adapter = new ClaudeBridgeAdapter({ cwd })
  process.stdout.write(`${name}: running\n`)
  const outcome = await scenario(adapter)
  await adapter.dispose()
  const kinds = outcome.chunks.map(chunk => chunk.type).join(' ')
  process.stdout.write(`${name}: ${outcome.error === undefined ? 'finished' : `failed ${outcome.error.code}: ${outcome.error.message}`}\n  ${kinds}\n`)
  if (outcome.error?.code === QUOTA_EXCEEDED_CODE) {
    process.stdout.write('billing stop: not recording further scenarios\n')
    process.exitCode = 3
    break
  }
}
