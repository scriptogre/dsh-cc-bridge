/**
 * Opt-in live smoke: one real tool round through the real adapter, the bundled CLI and your own Claude login.
 *
 *   BRIDGE_LIVE_SMOKE=1 npm run smoke:live
 *
 * It is not part of `npm test` or CI and refuses to run without BRIDGE_LIVE_SMOKE=1. A run makes at most three
 * `claude-haiku-5-5` requests on the logged-in account: a toolless turn, then a tool turn that is two `stream()`
 * calls (the model calls `echo`; the host answers with a random token; the model answers using it). It prints a
 * PASS/FAIL table and exits 0 (all pass), 1 (a failure, a billing stop or an error) or 2 (refused, nothing run).
 *
 * The CLI works in a temporary directory this script creates and removes. The CLI also keeps a session transcript
 * for that directory under your Claude config dir; the script prints where and leaves it alone. The credential
 * file is never read, and printed text, an uncaught error's stack included, has the home and temporary paths
 * replaced.
 */

import { mock } from 'node:test'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspect } from 'node:util'

const FLAG = 'BRIDGE_LIVE_SMOKE'
const REFUSED = 2
const MODEL = 'claude-haiku-5-5'
const TURN_LIMIT_MS = 120_000
const CHILD_POLL_LIMIT_MS = 5_000
const CHILD_POLL_STEP_MS = 100
const WORKDIR_PREFIX = 'dsh-bridge-smoke-'

const CHECKS = {
  pin: 'installed SDK is the version package.json pins',
  toolless: 'toolless turn answers "pong" and finishes with stop',
  goneAfterToolless: 'no CLI child after the toolless turn',
  call: 'tool turn calls echo once and finishes with tool-calls',
  parked: 'a CLI child is alive while the round is parked',
  delivered: 'the answer carries the token the host returned',
  oneQuery: 'one query serves the whole tool round',
  goneAfterDispose: 'no CLI child after dispose()',
  version: 'the CLI is the version the SDK bundles',
  plan: `every query ran ${MODEL} on the plan login (apiKeySource none)`,
  billing: 'no billing stop (QUOTA_EXCEEDED)',
}

const home = homedir()
// What clean() replaces, in order. run() puts the work directory ahead of the home once it exists, the real path first:
// on macOS /private/var/... contains /var/....
const hidden = [[home, '~']]
const clean = text => hidden.reduce((out, [path, shown]) => out.replaceAll(path, shown), text)

const descendants = () => {
  const listing = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,comm='], { encoding: 'utf8' })
  if (listing.error !== undefined || listing.status !== 0) {
    throw new Error(`ps failed: ${listing.error?.message ?? listing.stderr.trim()}`)
  }
  const byParent = new Map()
  for (const line of listing.stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line)
    if (match === null || Number(match[1]) === listing.pid) continue
    const entry = { pid: Number(match[1]), name: basename(match[3].trim()) }
    const siblings = byParent.get(Number(match[2])) ?? []
    siblings.push(entry)
    byParent.set(Number(match[2]), siblings)
  }
  const found = []
  const queue = [process.pid]
  while (queue.length > 0) {
    for (const child of byParent.get(queue.shift()) ?? []) {
      found.push(child)
      queue.push(child.pid)
    }
  }
  return found
}

const refusalReason = () => {
  if (process.env[FLAG] !== '1') {
    return `this makes up to three real ${MODEL} requests on your Claude login. Set ${FLAG}=1 to run it: ${FLAG}=1 npm run smoke:live`
  }
  if (typeof mock.module !== 'function') {
    return 'run it through npm run smoke:live: it needs node --experimental-test-module-mocks'
  }
  try {
    descendants()
  } catch (error) {
    return `it needs a POSIX ps to see the CLI child: ${error.message}`
  }
  return undefined
}

const run = async () => {
  const { LlmError, QUOTA_EXCEEDED_CODE, ToolCallId, createAssistantMessage, createToolResultMessage } = await import('@deepseek-ai/dsh-llm')

  const print = text => process.stdout.write(`${clean(text)}\n`)

  const results = new Map()
  const record = (name, pass, detail) => results.set(name, { pass, detail })
  const clip = text => JSON.stringify(text.length > 60 ? `${text.slice(0, 60)}...` : text)
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  const describe = found => (found.length === 0 ? 'none' : found.map(child => `${child.name}(${child.pid})`).join(', '))

  const settle = async done => {
    const deadline = Date.now() + CHILD_POLL_LIMIT_MS
    let found = descendants()
    while (!done(found) && Date.now() < deadline) {
      await sleep(CHILD_POLL_STEP_MS)
      found = descendants()
    }
    return found
  }

  const sdkDirectory = dirname(fileURLToPath(import.meta.resolve('@anthropic-ai/claude-agent-sdk')))
  const sdkPackage = JSON.parse(readFileSync(join(sdkDirectory, 'package.json'), 'utf8'))
  const ownPackage = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'))
  const pinned = ownPackage.dependencies['@anthropic-ai/claude-agent-sdk']
  record('pin', sdkPackage.version === pinned, `installed ${sdkPackage.version}, pinned ${pinned}`)

  // Created only after everything that can fail before the try below, so no early error leaves it behind.
  const workdir = mkdtempSync(join(tmpdir(), WORKDIR_PREFIX))
  const realWorkdir = realpathSync(workdir)
  hidden.unshift([realWorkdir, '<tmp>'], [workdir, '<tmp>'])

  const inits = []
  let queries = 0
  let streams = 0
  let stopped
  let billing

  try {
    if (results.get('pin').pass) {
      const real = await import('@anthropic-ai/claude-agent-sdk')
      mock.module('@anthropic-ai/claude-agent-sdk', {
        namedExports: {
          query: ({ prompt, options }) => {
            if (options.extraArgs === undefined) return real.query({ prompt, options })
            queries += 1
            const sdk = real.query({ prompt, options })
            return {
              [Symbol.asyncIterator]() {
                const iterator = sdk[Symbol.asyncIterator]()
                return {
                  next: async () => {
                    const step = await iterator.next()
                    const message = step.value
                    if (step.done !== true && message?.type === 'system' && message.subtype === 'init') {
                      inits.push({ version: message.claude_code_version, model: message.model, apiKeySource: message.apiKeySource })
                    }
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
      const adapter = new ClaudeBridgeAdapter({ cwd: workdir })

      const ask = text => ({ role: 'user', content: [{ type: 'text', text }] })
      const finishOf = chunks => chunks.findLast(chunk => chunk.type === 'finish')?.reason.kind
      const textOf = chunks => chunks
        .filter(chunk => chunk.type === 'block-end' && chunk.block.type === 'text')
        .map(chunk => chunk.block.text)
        .join('')
      const callsOf = chunks => chunks
        .filter(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
        .map(chunk => chunk.block)

      const turn = async (label, options) => {
        streams += 1
        const chunks = []
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), TURN_LIMIT_MS)
        try {
          for await (const chunk of adapter.stream({
            provider: 'claude-bridge', model: MODEL, sessionId: 'live-smoke', ...options, signal: controller.signal,
          })) chunks.push(chunk)
        } catch (error) {
          const code = error instanceof LlmError ? error.code : error.name
          if (code === QUOTA_EXCEEDED_CODE) billing = error.message
          throw new Error(`${label} stopped with ${code}: ${error.message}`, { cause: error })
        } finally {
          clearTimeout(timer)
        }
        return chunks
      }

      try {
        const toolless = await turn('the toolless turn', { messages: [ask('Reply with exactly the word: pong')] })
        const pong = textOf(toolless)
        record('toolless', /pong/i.test(pong) && finishOf(toolless) === 'stop' && callsOf(toolless).length === 0,
          `finish ${finishOf(toolless)}, text ${clip(pong)}`)
        const afterToolless = await settle(found => found.length === 0)
        record('goneAfterToolless', afterToolless.length === 0, `children: ${describe(afterToolless)}`)
        const queriesToolless = queries

        const echo = {
          name: 'echo',
          description: 'Return the given text.',
          parameters: {
            type: 'object',
            properties: { text: { type: 'string', description: 'the text to return' } },
            required: ['text'],
            additionalProperties: false,
          },
        }
        const prompt = ask('Call the echo tool once with the text "ping". Then reply with exactly the text the tool returned, and nothing else.')
        const asked = await turn('the tool turn, first call', { messages: [prompt], tools: [echo] })
        const calls = callsOf(asked)
        let text
        try { text = JSON.parse(calls[0]?.arguments ?? '').text } catch { text = undefined }
        record('call', finishOf(asked) === 'tool-calls' && calls.length === 1 && calls[0].name === 'echo' && typeof text === 'string',
          `finish ${finishOf(asked)}, calls ${calls.map(call => `${call.name}(${call.arguments})`).join(', ') || 'none'}`)
        const parked = await settle(found => found.length > 0)
        record('parked', parked.length > 0, `children: ${describe(parked)}`)
        const queriesAtCall = queries

        if (calls.length === 1) {
          const token = `smoke-${randomBytes(4).toString('hex')}`
          const id = ToolCallId(String(calls[0].id))
          const answered = await turn('the tool turn, second call', {
            tools: [echo],
            messages: [
              prompt,
              createAssistantMessage({
                content: [{ type: 'tool-call', id, name: calls[0].name, arguments: calls[0].arguments }],
                source: { provider: 'claude-bridge', model: MODEL },
              }),
              createToolResultMessage({ callId: id, content: [{ type: 'text', text: token }], isError: false }),
            ],
          })
          const reply = textOf(answered)
          record('delivered', finishOf(answered) === 'stop' && callsOf(answered).length === 0 && reply.includes(token),
            `finish ${finishOf(answered)}, wanted ${token}, text ${clip(reply)}`)
          record('oneQuery', queriesToolless === 1 && queriesAtCall - queriesToolless === 1 && queries === queriesAtCall,
            `queries: toolless ${queriesToolless}, tool round ${queriesAtCall - queriesToolless} then ${queries - queriesAtCall} more`)
        }
      } catch (error) {
        stopped = error.message
      }

      await adapter.dispose()
      const afterDispose = await settle(found => found.length === 0)
      record('goneAfterDispose', afterDispose.length === 0, `children: ${describe(afterDispose)}`)
    } else {
      stopped = 'the installed SDK is not the pinned one, so no live call was made'
    }
  } finally {
    rmSync(workdir, { recursive: true, force: true })
  }

  if (inits.length > 0) {
    const versions = [...new Set(inits.map(init => init.version))]
    record('version', versions.length === 1 && versions[0] === sdkPackage.claudeCodeVersion,
      `CLI ${versions.join(', ')}, SDK bundles ${sdkPackage.claudeCodeVersion}`)
    record('plan', inits.every(init => init.model === MODEL && init.apiKeySource === 'none'),
      inits.map(init => `${init.model}/${init.apiKeySource}`).join(', '))
  }
  record('billing', streams > 0 && billing === undefined, billing ?? (streams > 0 ? 'none' : 'no live call was made'))

  let failed = 0
  print(`live smoke: ${MODEL} through the bundled CLI`)
  for (const [name, title] of Object.entries(CHECKS)) {
    const { pass, detail } = results.get(name) ?? { pass: false, detail: 'not reached' }
    if (!pass) failed += 1
    print(`  ${pass ? 'PASS' : 'FAIL'}  ${title}  [${detail}]`)
  }
  if (stopped !== undefined) print(`stopped: ${stopped}`)
  print(`${failed === 0 ? 'PASS' : 'FAIL'}: ${Object.keys(CHECKS).length - failed}/${Object.keys(CHECKS).length} checks; ${queries} queries, ${streams} stream() calls`)

  const projects = join(process.env.CLAUDE_CONFIG_DIR ?? join(home, '.claude'), 'projects')
  const transcripts = []
  try {
    transcripts.push(...readdirSync(projects).filter(name => name.endsWith(basename(workdir))))
  } catch {
    print(`session transcript: ${projects} could not be listed`)
  }
  if (transcripts.length > 0) {
    print(`session transcript left by the CLI (not removed): ${transcripts.map(name => join(projects, name)).join(', ')}`)
  }

  return failed === 0 ? 0 : 1
}

const refusal = refusalReason()
if (refusal === undefined) {
  try {
    process.exitCode = await run()
  } catch (error) {
    process.stderr.write(`live smoke stopped on an error: ${clean(inspect(error))}\n`)
    process.exitCode = 1
  }
} else {
  process.stderr.write(`live smoke refused: ${refusal}\n`)
  process.exitCode = REFUSED
}
