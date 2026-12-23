# How it works

This page explains the design: why the bridge keeps a Claude Code process alive between two calls, how a dsh conversation maps to a Claude Code session, and what the child process is and is not allowed to do. It describes the code at the revision this file ships with. The decisions behind it are in [decisions/](decisions/); the formal model of the session rules is in [specs/session-continuity](../specs/session-continuity/README.md).

## Two calls or one

The harness and the Claude Code CLI disagree about who blocks during a tool round.

The harness treats a tool round as two calls. `stream()` ends with a `tool-calls` finish, the harness runs the tools, and it calls `stream()` again with the results appended.

The CLI treats the same round as one call that never ended. It invokes a tool, and its query sits blocked inside that tool handler until the result comes back.

The bridge sits between them. That seam is where this project's defects have clustered, which is why the test suite includes property tests over event orderings.

## Parking the query

The query is not closed when the first `stream()` returns. It is parked: the child process stays alive with its tool handler still waiting. When the second `stream()` arrives with the results, the bridge hands them to the waiting handler and reads on from the same query.

The harness's tools reach the CLI over an in-process MCP server. Each tool's JSON Schema is served as given, not rebuilt through Zod, which loses everything below the top level. A tool whose parameter schema is not an object is refused with `INVALID_REQUEST`, because MCP requires an object. The server name is `harness-tools`; the bridge strips the `mcp__harness-tools__` prefix from tool names before the harness sees them.

## Pairing results with calls

Results are paired to calls by the tool-use id the CLI puts on each request (`_meta["claudecode/toolUseId"]`), not by order. The order of calls is not promised to match the order the blocks were streamed. A `tools/call` that arrives without the id fails loudly instead of guessing.

## Delivery and waiting are decoupled

A result can reach the bridge before the CLI has asked for it. So the bridge keeps two maps, results that have arrived and handlers that are waiting, and whichever side comes second finds the other. Assuming an order here deadlocks the pair.

## What a parked round waits for

A parked round waits for the calls the bridge announced to the harness, not for the calls the child has dispatched. These differ on every parallel round: the child dispatches its calls one at a time, while the harness answers all of them in one message. Waiting on the dispatched set would drop the answers to the rest, and nothing would carry them again.

## Session continuity

One dsh session maps to one Claude Code session for as long as that stays true. For each dsh session id the bridge keeps a record, in memory, of what its Claude Code session has seen. The next call that offers tools extends that session if the history dsh sends is the record plus entries the session can still take. Only the new entries are sent.

### The record

A record holds:

- a fingerprint of the things that make a session different: the model id sent to the CLI (with `[1m]` where asked for), the effort, the working directory, dsh's instructions, the `system` option, and the tool list;
- the entries the session has seen, in the CLI's order, each as a role and a digest of its content (images count by the digest of the bytes sent);
- what the query is doing: running, idle after a finished turn, or parked on a set of announced calls.

### Three outcomes

Each call that offers tools ends in one of three modes. The bridge logs the choice and the reason.

- **deliver.** The query is parked, and the new entries are exactly the results for the announced calls (in any order), followed only by user entries. The results go to the waiting handlers. User entries are written to the query's input as one message.
- **resume.** The last turn finished cleanly, the new entries are all user entries, and the CLI's session id is known. The bridge starts a new query that resumes the CLI session and sends the new entries as one message. The CLI's prefix cache then sees the same conversation again.
- **fresh.** Anything else. The bridge starts a new query with the whole conversation stated in the prompt. The turn after that continues from it.

### Why a call goes fresh

The reason in the log names the first check that failed.

| Reason | Meaning |
|---|---|
| `no-record` | Nothing is remembered for this session: the first call, a restart, or a record that was dropped. |
| `running` | An earlier call's query for this session is still running. The new call starts a query of its own. |
| `query-gone` | The parked child has ended or was killed. |
| `answered-by-cli` | The CLI answered one of the parked calls itself, so the result dsh ran was never used. |
| `results-mismatch` | After a parked round, the new entries are not exactly the round's results followed by user entries. |
| `tail-empty` | The history has nothing new since the last turn. |
| `tail-not-user` | After a finished turn, the new entries include something other than user entries. |
| `no-session` | The CLI never reported a session id, so there is nothing to resume. |
| `miss-fallback` | The CLI had no session to resume. The bridge retried fresh, before any output reached the caller. |
| `fingerprint:<fields>` | One of the fingerprint fields changed. The reason names which: `model`, `effort`, `cwd`, `instructions`, `system` or `tools`. |
| `chain-mismatch:<n>` | The history differs from the record at entry `n`: an edit, a compaction, or a branch. |

### Counting what was seen

An entry counts as seen only when the bridge knows the CLI took it.

- A tool result counts when the CLI asks for it. If the CLI answered the call itself, the record is dropped.
- A user entry written into a running query counts when the CLI echoes it back (`replay-user-messages`). If the echo has not arrived by the CLI's next request or its result, the record is dropped.

When a record is dropped, the reply already streaming still reaches the caller, because it is what the CLI produced. The next call starts fresh.

### Closing the query

A clean result (`success`, no error, completed) closes the query, so nothing idles between turns. The record stays, marked idle, and the next user message resumes the CLI session. A turn that ends any other way, short of parking on a tool round (an abort, an error, a dead child), drops the record.

The records live in memory. Reloading the plugin or restarting dsh clears them, and the next call is fresh.

### Reading the log

Each call that offers tools logs one line at info level:

```
claude-bridge session: mode=resume reason=prefix from=14 session=a1b2c3d4
```

`mode` is `fresh`, `deliver` or `resume`. `reason` is `prefix` for the two continuing modes and one of the reasons above for `fresh`. `from` appears only on `deliver` and `resume` and is the number of entries the session had already seen. `session` is the last eight characters of the dsh session id. The line carries no message text and no Claude Code session id. Calls that offer no tools, and calls that name a purpose, do not log.

## What the model sees

The bridge builds the prompt as tagged text. For a fresh query it looks like this:

```
<dsh_instructions> ... </dsh_instructions>

<conversation>
<user> ... </user>
<assistant>
<tool_call id="..." name="..."> ... </tool_call>
</assistant>
<tool_result id="..." status="ok"> ... </tool_result>
</conversation>

<dsh_note> ... </dsh_note>
```

Text in a message that would read as one of these tags has its opening `<` escaped. Dsh's `developer` messages are dropped. A content block the bridge cannot carry (for example an image in an assistant message) becomes `<omitted type="..."/>`. Reasoning blocks from earlier turns are not sent back.

A continuing query gets only the new entries, written the same way.

## Where dsh's instructions go

The harness's system messages are not given to Claude as its system prompt. They are wrapped in `<dsh_instructions>` at the head of the prompt, which reaches the CLI as the first user turn, ahead of the conversation.

The reason is billing. The notes of the Pi bridge this project follows report that the same harness text failed when sent as system prompt text and went through when moved into a user message, on a plan login. The failure was a refusal or a charge to usage credits (formerly Extra Usage). No test in this repository reproduces that, so treat it as a reported behaviour that could change with the CLI. See [decision 0003](decisions/0003-instructions-travel-in-the-user-turn.md).

A call that sets the harness's separate `system` option has that text appended to the `claude_code` preset's system prompt. That puts it in the system prompt, with the risk above. The option is part of the fingerprint.

## What the child can do

The child is the bundled Claude Code CLI, run through the Agent SDK. The bridge starts it with:

- its built-in tools switched off, so the only tools the model can call are the ones dsh offers over MCP, and dsh decides whether to run them;
- the `bypassPermissions` mode, so the CLI never stops to ask; its built-in tools are off, and dsh decides whether its own tools run;
- no settings files loaded, `CLAUDE.md` and `.claude/rules` excluded, and no git instructions in its preset;
- strict MCP configuration, so it uses only the server the bridge passes.

The full list, with the environment variables, is in [configuration](configuration.md#what-the-child-runs-with).

## Images

An image the user attaches, or a tool returns, reaches Claude as an image, not as an `<omitted type="image"/>` marker. Every model the bridge lists is declared to take text and images, so the harness lets them through.

The bridge asks dsh's attachment service for a version of each image that fits a size, and sends that. dsh's own text naming the image goes beside it. A tool's image comes back to a parked round as an MCP image after its text.

**Image limits.** Each image is asked of dsh's attachment service as a version fitted to a long edge of 2000 px, or 1568 px on Opus 4.6 and Haiku 4.5, and to 3.75 MiB. A request carries at most 100 images and 20 MiB of base64; past that the call fails with `IMAGE_OFFLOAD_REQUIRED`, which asks dsh to offload the oldest images and try again. An image dsh has offloaded is described in words.

Only images in user messages and tool results are sent. An image in an assistant message is still named by its marker.

A session that continues sends an image once: it writes only the new entries, so the CLI's own history, which its prompt cache serves, carries the earlier images. A fresh query sends every image still in the history again. Because the record compares images by the digest of the bytes sent, the bridge reads each image from dsh's attachment service on every call, even when it will not send it.

The bridge is built and typechecked against `@deepseek-ai/dsh-llm` 0.2.1-rc.2, the version its development dependency pins. The package's peer dependency names the dsh versions it accepts, and dsh does not load it on one outside them. A harness with no attachment service refuses a call that carries an image with `UNSUPPORTED_CONTENT`.

## Cancelling

The harness cancels by abandoning the stream, so that is where the child is ended. The abort reaches the child directly instead of only through a request it would have to be healthy enough to answer. A parked round whose call is cancelled is reaped.

When the bridge closes a query for its own reasons (a newer call, the plugin unloading), it first sends an interrupt that also cancels queued input, waits up to five seconds for the child to acknowledge it, and then aborts. Cancelling a turn in dsh does not leave the child running on your plan.

## Concurrency

Sessions are held per dsh session id. The newest call for an id wins.

- A call that offers no tools, or that names a purpose, never takes a session or touches the record. It has no MCP server, so it cannot park, and it runs in its own detached query. It cannot evict a round parked under the same id. A session-title request is one of these calls.
- A call that finds its id's query still running starts a query of its own and closes the first. The earlier call ends with `STREAM_CLOSED`.
- Unloading the plugin closes every session.

## Where to read more

- The three modes and the take checks are in `src/continuity.ts` and `src/adapter.ts`; `tests/continuity.test.mjs` pins the decision rule.
- The ordering races are exercised by `tests/interleavings.test.mjs`. See [development](development.md).
- The rule the continuity record follows is modelled in [specs/session-continuity](../specs/session-continuity/README.md).
