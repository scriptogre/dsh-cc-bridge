# Development

You need Node 22.19 or later in the 22 line, or Node 24 and up (`engines` in `package.json`). Install dependencies with `npm ci`.

## Scripts

These are the scripts in `package.json`.

| Script | What it does |
|---|---|
| `npm run check` | Typechecks `src/` with `tsc --noEmit`, then the live compatibility test's typed core in `scripts/live-compat/`. Fails on any error. |
| `npm run lint` | Runs ESLint with type-aware rules over `src/`, and lint rules over tests, scripts and the lint rules themselves. Fails on any warning. |
| `npm test` | Runs every `tests/*.test.mjs` with Node's built-in test runner. It is offline: no network, no Claude login. |
| `npm run build` | Emits `lib/` from `src/` with `tsc`. |
| `npm run prepack` | Runs lint, check, test and build, in that order. It runs before a pack or publish. |
| `npm run coverage` | Runs the suite under coverage. Fails if more of `src/` is uncovered than `coverage-floor.json` allows. |
| `npm run coverage:raise` | Lowers the uncovered counts in `coverage-floor.json` to what the suite just measured. |
| `npm run coverage:ratchet -- <rev>` | Fails if `coverage-floor.json` allows more uncovered code than it did at `<rev>`. |
| `npm run smoke:live` | The opt-in live check of one tool round. See [the live smoke](#the-live-smoke). |
| `npm run test:live-compat` | The opt-in live check, per dsh version, that one dsh conversation stays on one Claude Code session. See [the live compatibility test](#the-live-compatibility-test). |

`lib/` is committed because dsh loads the compiled plugin from it. CI runs `npm run build` and fails if that changes any tracked file, so after a change to `src/` run the build and commit `lib/` with it.

## What the gates check

- **Types.** `check` covers `src/` and `scripts/live-compat/`. Tests import `src/*.ts` directly, using Node's built-in type stripping, so tests do not need a build.
- **Lint.** `src/` has no comments beyond the exported config docs listed in `lint/comment-allowlist.json`. What a comment would say is pinned in a test whose name states it, and `lint` fails any comment not on the list. Timers and deferrals (`setTimeout`, `setImmediate`, `queueMicrotask` and the like) are banned in `src/`, except the bounded wait in `withTimeout` in `src/session.ts`. An ordering race is fixed by fixing the order, not by waiting.
- **Coverage.** The floor holds how many lines, branches and functions no test reaches, overall and per file. Totals are not held, so deleting covered code is not a drop. The counts only fall: `coverage:raise` lowers them to what was measured, and `coverage:ratchet` rejects a commit whose floor allows more uncovered code than the revision it is held against. `src/config.ts` is type-only and listed as unmeasured; the ratchet refuses a new unmeasured file.
- **Docs.** `tests/readme.test.mjs` holds facts the docs state to the code: the long-context tiers and the model table against the CLI model-list fixture and `src/models.ts`, the child environment variables against `src/adapter.ts`, the image limits against `src/images.ts`, the options against `src/config.ts`, the error codes and the reasons a call goes fresh against `src/`, the npm scripts against `package.json`, every session log line against `describePlan`, and every relative link and heading anchor.

CI (`.github/workflows/ci.yml`) runs lint, check, build, the `lib/` check and the tests on Node 22.19, 24 and 25 on Linux and on Node 25 on macOS. Coverage runs on Linux with Node 24. A separate job runs lint, check, build, the `lib/` check and the tests against the newer dsh-llm versions the bridge was recorded with, 0.2.2-rc.5 and 0.2.3-alpha.4, each with the cordis it was recorded with. `tests/live-compat.test.mjs` holds the workflow, apart from the body of the `verify` job, to a template: the text spelled out in the test, with the matrix rows rendered from `docs/live-compat.json`, one for each passing result the pinned dsh-llm does not cover, with the cordis it recorded. Any other difference fails with a diff, so changing that job, or the workflow around it, means changing the template in the same commit. The comparison is of text, not YAML: a `verify` job whose lines change how YAML reads what follows it is not told apart.

`devDependencies` stay on the oldest dsh-llm the bridge claims, so `check` there also refuses an API newer than that. The newer versions type `GenerateOptions.purpose` as the names other packages declare, which is none here, so `src/adapter.ts` takes `OptionsWithAnyPurpose`, the same options with any string as the purpose; the lint step on those versions is what holds it.

## Test layout

All tests are in `tests/`, grouped by what they pin:

| Files | What they cover |
|---|---|
| `adapter.test.mjs` | The adapter end to end, with the CLI replaced by a fake. A real MCP client drives the tool server the adapter builds, through the same handler and tool-use id pairing the CLI uses. |
| `session.test.mjs`, `tools.test.mjs` | Parking, delivery and waiting, close order; the MCP tool server. |
| `continuity.test.mjs` | The session record: fingerprint, history comparison, plan and reason, how CLI messages are read. |
| `billing.test.mjs`, `failure.test.mjs` | The guard for usage credits (formerly Extra Usage), and how CLI error results become dsh error codes. |
| `models.test.mjs`, `images.test.mjs` | The model catalogue, windows and effort levels; image sizing, limits and rendering. |
| `interleavings.test.mjs` | Property tests over event orderings (see below). |
| `replay.test.mjs`, `sdk-wire.test.mjs`, `fakequery.test.mjs` | Recorded SDK streams replayed through the adapter, the SDK's wire fields held against the installed SDK, and the fake CLI held to the recorded wire. |
| `live-compat.test.mjs` | The live compatibility test, offline: its rule held to `src/continuity.ts`, every invariant shown failing on a mutant trace, its parsers, its driver against a fake dsh, the record, and the guard on what the README may claim. |
| `live-compat-lifecycle.test.mjs` | The lifecycle fault matrix of the live compatibility test: the whole harness over a fake dsh, interrupted or faulted at one chosen point per row, every row held to the same post-conditions. See [the live compatibility test](#the-live-compatibility-test). |
| `readme.test.mjs`, `lint.test.mjs`, `coverage-floor.test.mjs`, `live-smoke.test.mjs`, `index.test.mjs` | Docs against code, the lint rules, the coverage floor, the guard that keeps the live smoke opt-in, and the plugin entry point. |

`tests/support/` holds the fake CLI, a fake attachment service, the wire-contract helpers, and for the live compatibility test the fake dsh and the runner that starts the harness against it in its own process. `tests/fixtures/sdk-stream/` holds the recorded streams.

### Interleavings

The interleavings test draws a list of steps from a weighted set (the CLI's stream, the harness's calls and aborts, teardown), applies them to the real adapter with a scripted child, and checks invariants that must hold however the steps interleave. It runs 5000 runs on a fixed seed by default. A failure prints the shrunk step list.

```sh
# the property alone
node --experimental-test-module-mocks --test tests/interleavings.test.mjs

# a longer local run; FC_SEED picks another seed
FC_RUNS=60000 node --experimental-test-module-mocks --test tests/interleavings.test.mjs

# replay the seed and run count a failure printed
FC_SEED=<seed> FC_RUNS=<runs> node --experimental-test-module-mocks --test tests/interleavings.test.mjs
```

### Recorded fixtures

The fixtures in `tests/fixtures/sdk-stream/` are real SDK and CLI output, sanitized. `scripts/record-sdk-stream.mjs` records them in a live run on your Claude login, and `scripts/sanitize-sdk-stream.mjs` removes anything that names the account or the machine, and refuses to write if it finds a leak. `replay.test.mjs` scans the committed fixtures with the same patterns. Recording costs real requests on your plan; do it only to refresh fixtures after an SDK upgrade.

## The live smoke

`npm run smoke:live` is the one check that runs the real adapter against the bundled CLI and your own Claude login. It is outside `npm test` and CI, and refuses to run unless `BRIDGE_LIVE_SMOKE=1` is set:

```sh
BRIDGE_LIVE_SMOKE=1 npm run smoke:live
```

What it costs: at most three `claude-haiku-5-5` requests on your plan, in a temporary working directory. It needs a working Claude Code login. A toolless turn comes first. Then a turn is offered an `echo` tool, calls it, is handed a random token back through the parked round, and must answer with that token.

It prints a PASS or FAIL table and exits 0 when every check passes, 1 on a failure, a billing stop or an error, and 2 when it refuses to run. The checks are: the installed SDK matches the pin, the toolless turn answers and ends with `stop`, no CLI child is left after it, the tool turn calls `echo` once, a child is alive while the round is parked, the answer carries the token, one query served the round, no child is left after `dispose()`, the CLI is the version the SDK bundles, every query ran on the plan login, and there was no billing stop.

The CLI keeps a session transcript for that temporary directory under your Claude config directory. The script prints the path and leaves the file.

## The live compatibility test

`npm run test:live-compat` answers one question for each dsh version: does the bridge keep one dsh conversation on one Claude Code session? For each version it installs dsh in a temporary sandbox, adds the bridge from `npm pack` of this tree, and drives one long-running `dsh --profile acp` (the Agent Client Protocol over stdio, with a real cancel) through a fixed scenario on `claude-haiku-5-5`. It is outside `npm test` and CI, and refuses to run unless `BRIDGE_LIVE_COMPAT=1` is set:

```sh
BRIDGE_LIVE_COMPAT=1 npm run test:live-compat -- --results-dir <dir>
BRIDGE_LIVE_COMPAT=1 npm run test:live-compat -- --driver-check --versions 0.2.2-rc.5
```

| Option | What it does |
|---|---|
| `--versions a,b` | The dsh versions, one at a time. Default `0.2.1-rc.2,0.2.2-rc.5,0.2.3-alpha.4`; `BRIDGE_LIVE_COMPAT_VERSIONS` sets the same list. |
| `--results-dir DIR` | Where `<version>.json`, `<version>.md`, `<version>.trace.json` and `summary.md` go. Default a new directory under the temp directory. |
| `--driver-check` | Runs the same scenario against a stub provider that makes the rule's decisions. It makes no Claude request and installs no bridge. It shows whether the driver still works on a new dsh version. |
| `--write-record` | Writes the run into `docs/live-compat.json`, only when every version passed and the tracked tree is clean. |
| `--keep-transcripts` | Keeps the CLI's transcript directory of the run, which is otherwise removed. |

What it costs: nine requests per version, at most ten, printed before anything runs and counted three ways (the harness's own count of dsh's attempts, a check before each step and as each request is seen, and the distinct request ids in the CLI's transcript). A step that goes on making requests is cancelled at the request that would pass the cap, and the run fails. A version takes a minute or two, about half of it the dsh install.

The scenario is data in `scripts/live-compat/scenario.ts`: three plain turns, a tool round on a seeded file, a round of two parallel reads, a long reply cancelled after three text deltas, and one more turn. The rule is `scripts/live-compat/rule.ts`: the first call and the call after a cancel start fresh, a call after a clean end resumes, a call after a tool round delivers. The same rule is `planFor` in `src/continuity.ts` and the model in `specs/session-continuity`, and a test holds the first equal to the second. The checks are in `scripts/live-compat/invariants.ts`, named after the model's invariants where one exists: the decisions the bridge logs equal the rule's, the prompts sit in one CLI session per stretch of conversation, a new one after the cancel, each exactly once, no tool result is lost, no CLI process is left after a turn, and every request is one dsh asked for, on Haiku 5.5.

What the harness reads, it reads once, at a boundary. The bridge's decision line, dsh's stream frames and the ACP messages come through a small observer plugin and the stdio pipe. The CLI session id is not in the bridge's log, so the harness reads the CLI's own transcript of its sandbox after dsh has exited, keeps only entry types, request ids, models, prompt text and tool ids, and removes the directory.

Each check ends PASS, FAIL or INCONCLUSIVE. INCONCLUSIVE means the model did not do what the step needs (no parallel calls, a reply that ended before the cancel), so the rule was not exercised; it is never recorded as a pass and a run is never retried on its own. The exit code is 0 when every check passed, 1 on a failure or a broken run, 3 when nothing failed but a check was inconclusive, and 2 when the run refuses to start.

The sandbox holds its own dsh install and `DSH_HOME`, `DSH_AGENTS_HOME` and `XDG_CONFIG_HOME`, and leaves `HOME` alone so the Claude login is the one in use. It never touches `~/.dsh`, `~/.dsh-local` or a running dsh server. The invariant of the whole harness is that it only signals or deletes what it created and proved. Teardown is one path for a normal end, a failure and an interrupt (SIGINT, SIGTERM and SIGHUP, exit 130, 143 and 129): dsh's process group is ended first, then the sandbox, the run directory (its owner file last) and the lock go. The run owns dsh from the moment it starts it. dsh is the leader of its own process group, nothing is awaited between the spawn and the teardown taking hold of it, and the group is ended through the process handle the run keeps, never through the process table, so a `ps` that fails cannot leave a group behind. The group's id and root are written to the owner file for a later run in that same tick, and the leader's start time is added once `ps` has said it, which it must within three seconds (the report notes when it could not); if the file cannot be written dsh is ended and that version fails as broken, never as a pass. When dsh leaves on its own, the report says how many processes it left in its group, which the run then ended. Only `group.ts` and the sweep's proof in `sandbox.ts` may call `process.kill` to signal anything; lint rejects it anywhere else in `scripts/live-compat/`, and allows the signal-0 probe. A run that died leaves a directory whose owner is gone, and the next run removes it with its transcripts and its process groups. It signals a group only when the process table, read just before the signal, proves the group is the dead run's: its leader started when the owner file says and its command line names the sandbox, or, with the leader gone, every process left runs from or works in the sandbox. Any other group, and a group with a live leader and no recorded start time, is left alone and printed. A transcript directory is removed only if the run's working directory is exactly `<temp>/<run directory>/v<n>/work` (`<temp>` as the file system names it; a sweep also requires the run directory to be the one it is sweeping) and the directory is a direct child of the projects directory, not a link, named by that path.

`live-compat-lifecycle.test.mjs` holds all of this to one matrix. A row starts the harness over a fake dsh and changes one thing from its baseline: the signal (SIGINT, SIGTERM, SIGHUP, two in a row, or SIGKILL, which only the next run answers), where it lands (a number of milliseconds after dsh is ready, when dsh sees its input close, or when the process table is first read), what dsh does wrong (it ignores the end of its input, leaves a child, asks for tool rounds without end), what `ps` does (fails once or always, is slow, never answers), or what a dead run left behind (groups the harness cannot prove its own, working directories it must not honour). Every row is held to the same post-conditions: the exit code, no run directory, lock or process left, no report from a signalled run, nothing reported as failed, the request cap held, what was not proven left alone, and no dependence on `ps` for teardown. The file counts its rows, so a row that is filtered out or skipped without a reason fails it. A fault found in review becomes a row, not a one-off probe.

`docs/live-compat.json` is the one record of what passed: dsh version, the dsh-llm and cordis it ran with, bridge commit, model, date and the result of each check. A dsh-llm or cordis must be one exact version; a range, a tag such as `latest` or any other text makes the record unreadable, because the CI template is rendered from them. Only `--write-record` writes it. A test fails when the README says the bridge was tested with more than the record shows, or when a docs page names a dsh version beside the word tested: the README line is the one place a tested version is stated. That line has one form, `Tested with dsh <versions> on <model> (commit <sha>).`, and each peer range of `package.json` must hold a passing version in every alternative and none that failed.

## The session model

The session rules are model-checked with Quint. To run the model, see [specs/session-continuity](../specs/session-continuity/README.md). The model checks the design of the rules; the tests above check the code.

## Design records

Why the bridge is built the way it is: [decisions/](decisions/).
