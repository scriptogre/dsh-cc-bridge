/**
 * The fake of the SDK `query`, and the builders of the messages the tests hand it.
 *
 * Everything this module produces is held to the recorded wire by tests/fakequery.test.mjs: a message
 * shape the CLI never sent cannot come out of here. A test that pushes a raw message through `push` or
 * `pushMessage` leaves that guard on purpose, because the malformed and unrecorded input those tests
 * need is exactly what the CLI does not send.
 */

import { MODEL_INFOS } from './model-infos.mjs'

const SESSION_ID = '00000000-0000-4000-8000-000000000000'
const MESSAGE_ID = 'msg_fake_1'
const TOOL_PREFIX = 'mcp__harness-tools__'

const uuidOf = serial => `00000000-0000-4000-8000-${String(serial).padStart(12, '0')}`

/** The events of one text block, as the CLI streams them. */
export const textBlock = (text, index = 0) => [
  { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index, delta: { type: 'text_delta', text } },
  { type: 'content_block_stop', index },
]

/** The events of one tool_use block with no arguments: the CLI opens the argument stream with an empty fragment. */
export const toolBlock = (id, index = 0, name = 'alpha') => [
  { type: 'content_block_start', index,
    content_block: { type: 'tool_use', id, name: `${TOOL_PREFIX}${name}`, input: {}, caller: { type: 'direct' } } },
  { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: '' } },
  { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: '{}' } },
  { type: 'content_block_stop', index },
]

/** The message_start event of an assistant message that has used `usage` so far. */
export const messageStart = usage => ({
  type: 'message_start',
  message: {
    model: 'claude-fake-1', id: MESSAGE_ID, type: 'message', role: 'assistant', content: [],
    container: null, stop_reason: null, stop_sequence: null, stop_details: null,
    usage: {
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
      service_tier: 'standard', inference_geo: 'global', speed: 'standard', ...usage,
    },
    input_transformations: [], diagnostics: null, context_management: null,
  },
})

/** The message_delta event that ends an assistant message: `usage` is the counts the test states, nothing added. */
export const messageDelta = (usage, stopReason = 'end_turn') => ({
  type: 'message_delta',
  delta: { stop_reason: stopReason, stop_sequence: null, stop_details: null, container: null },
  usage: { ...usage, output_tokens_details: { thinking_tokens: 0 }, iterations: [] },
  context_management: { applied_edits: [] },
})

/** A rate-limit report as the CLI streams it. */
export const rateLimit = info => ({ type: 'rate_limit_event', rate_limit_info: info, uuid: 'u', session_id: 's' })

/** How the CLI ends a call whose API request failed: a success-shaped result with `is_error` set. */
export const failedResult = (text, status = 400) => ({
  type: 'result', subtype: 'success', is_error: true, api_error_status: status, result: text, terminal_reason: 'api_error',
})

/** How the CLI ends a query that stopped for its own reasons: an error subtype carrying `errors`. */
export const stoppedResult = (subtype, errors = []) => ({ type: 'result', subtype, is_error: true, errors })

/** What the CLI sends every 30 s while a tool call runs, which is the whole time a round is parked. */
export const HEARTBEAT = {
  type: 'tool_progress', tool_use_id: 'toolu_A', tool_name: 'mcp__harness-tools__alpha', parent_tool_use_id: null,
  elapsed_time_seconds: 30, heartbeat: true, uuid: 'beat', session_id: 'session',
}

/** How the CLI ends a turn that finished: a success result that is not an error and completed. */
export const cleanResult = (text = '') => ({
  type: 'result', subtype: 'success', is_error: false, result: text, terminal_reason: 'completed',
})

/** One fake CLI query: a stream the test pushes events into, plus its teardown. */
export class FakeQuery {
  constructor(modelInfos = MODEL_INFOS, modelFailure = undefined) {
    this.queue = []
    this.pending = []
    this.done = false
    this.failure = undefined
    this.interrupted = false
    this.interruptOptions = []
    this.serial = 0
    this.modelInfos = modelInfos
    this.modelFailure = modelFailure
  }

  /** One SDK message of any type, as the CLI streams it. */
  pushMessage(message) {
    const waiter = this.pending.shift()
    if (waiter) waiter.resolve({ value: message, done: false })
    else this.queue.push(message)
  }

  /** One stream event, in the envelope the CLI wraps every one in. Stream events must be typed as such or the adapter skips them. */
  push(event) {
    this.serial += 1
    this.pushMessage({
      type: 'stream_event', event,
      session_id: SESSION_ID, parent_tool_use_id: null, uuid: uuidOf(this.serial), api_message_id: MESSAGE_ID,
      ...(event.type === 'message_start' ? { ttft_ms: 0, thinking_display: 'updates' } : {}),
    })
  }

  /** The blocks of one assistant message that calls `names`, up to but not including its message_stop. */
  pushToolBlocks(names) {
    names.forEach(({ id, name }, position) => {
      for (const event of toolBlock(id, position, name)) this.push(event)
    })
  }

  /** Events for one assistant message that ends by calling `names`. */
  pushToolCalls(names) {
    this.pushToolBlocks(names)
    this.push({ type: 'message_stop' })
  }

  pushText(text) {
    for (const event of textBlock(text)) this.push(event)
    this.push({ type: 'message_stop' })
  }

  /** One assistant message that says `text`, then calls a tool anyway, as a model can whatever it was offered. */
  pushTextThenToolCall(text, { id, name }) {
    for (const event of [...textBlock(text, 0), ...toolBlock(id, 1, name)]) this.push(event)
    this.push({ type: 'message_stop' })
  }

  /** The init message every query of the CLI starts with: the session id the CLI gives it. */
  pushInit(sessionId = SESSION_ID) {
    this.serial += 1
    this.pushMessage({ type: 'system', subtype: 'init', session_id: sessionId, uuid: uuidOf(this.serial) })
  }

  /** The echo of a user message the host wrote to the CLI's input, sent when the CLI takes it into a request (`replay-user-messages`). */
  pushReplay(uuid, text) {
    this.pushMessage({
      type: 'user', message: { role: 'user', content: [{ type: 'text', text }] },
      parent_tool_use_id: null, session_id: SESSION_ID, uuid, isReplay: true,
    })
  }

  /** The CLI answering a tool call itself: the user message it sends when the call needs no result from the host. */
  pushOwnToolResult(id, text) {
    this.serial += 1
    this.pushMessage({
      type: 'user', message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content: [{ type: 'text', text }] }] },
      parent_tool_use_id: null, session_id: SESSION_ID, uuid: uuidOf(this.serial), timestamp: '2000-01-01T00:00:00.000Z',
      tool_use_result: [{ type: 'text', text }],
      tool_result_meta: [{ id, permission_decision: { decision: 'accept', source: 'config', reason_type: 'mode' } }],
    })
  }

  /** A turn that finished: the result that tells the adapter its query has nothing more to say. */
  pushClean(text = '') {
    this.pushMessage(cleanResult(text))
  }

  end() {
    this.done = true
    for (const waiter of this.pending.splice(0)) waiter.resolve({ value: undefined, done: true })
  }

  /** The child dies: the read in flight and every read after it rejects with `error`. */
  crash(error) {
    this.failure = error
    for (const waiter of this.pending.splice(0)) waiter.reject(error)
  }

  /** Records the options of every interrupt: the real CLI keeps entries queued behind a plain one and runs them as a turn. */
  async interrupt(options) {
    this.interrupted = true
    this.interruptOptions.push(options)
  }

  async supportedModels() {
    if (this.modelFailure !== undefined) throw this.modelFailure
    return this.modelInfos
  }

  [Symbol.asyncIterator]() {
    return {
      next: () => {
        if (this.queue.length > 0) return Promise.resolve({ value: this.queue.shift(), done: false })
        if (this.failure !== undefined) return Promise.reject(this.failure)
        if (this.done) return Promise.resolve({ value: undefined, done: true })
        return new Promise((resolve, reject) => { this.pending.push({ resolve, reject }) })
      },
      return: () => Promise.resolve({ value: undefined, done: true }),
    }
  }
}
