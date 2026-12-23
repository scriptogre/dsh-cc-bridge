# Configuration

The bridge reads four options. Everything else it decides for itself, and those decisions are listed below so you know what the child process runs with.

## Options

| Option | Type | Default | Effect |
|---|---|---|---|
| `longContext` | boolean | `false` | Also ask for the one-million-token window on the models where it is plan gated or paid by usage credits (formerly Extra Usage). |
| `pathToClaudeCodeExecutable` | string | unset: the CLI bundled with the Agent SDK | Run a different `claude` binary. `PATH` is never consulted. |
| `cwd` | string | the dsh process's working directory | Working directory of the CLI child. It is part of the session fingerprint, so changing it starts a fresh session. |
| `allowExtraUsage` | boolean | `false` | Let usage credits pay for requests. See [Usage credits](#usage-credits). |

An example with every option:

```yaml
- id: claude-bridge
  name: 'dsh-cc-bridge'
  config:
    # Also ask for the 1M window on Opus 4.6, where it is plan gated or paid by
    # usage credits. Opus 4.6 is free on Max but not on Pro.
    # Opus 5.6, Opus 5.5, Sonnet 5.6, Sonnet 5.5, Haiku 5.5, Fable 5.2,
    # Fable 5.1, Fable 5, Opus 5, Opus 4.8, Opus 4.7 and Sonnet 5 get 1M
    # without this. Haiku 4.5 stays at 200K.
    longContext: false
    # Run a different claude binary. PATH is not consulted; left unset, the SDK
    # runs the one bundled in its own dependency.
    pathToClaudeCodeExecutable: /home/you/.local/bin/claude
    # Working directory for the CLI child. Defaults to the harness process's.
    cwd: /home/you/project
    # Let usage credits pay for requests. Off by default.
    allowExtraUsage: false
```

Leave out an option to take its default. The bridge reads no other option.

### The CLI binary

The bundled CLI is Claude Code 2.1.357, from Agent SDK 0.3.357. The recorded test fixtures show it serving the 5.5 models. You only need `pathToClaudeCodeExecutable` to run a different build. A different build must understand the flags and settings the bridge passes: `--thinking-display`, `--replay-user-messages`, `--strict-mcp-config`, and the `claudeMdExcludes` setting. The tested floor is 2.1.336.

## Models

The bridge asks the CLI for its model list each time it loads. A newer CLI adds its models without a bridge release. The table below is what the bundled CLI reports. It resolves family aliases to concrete wire ids and leaves out the CLI's `default` row.

A model id the bridge does not list is still passed to the CLI as written. An id outside the Claude model families gets a 200K window, the 1568 px image edge, and no declared image input. A wrong id comes back as a [404 from the CLI](troubleshooting.md#model-not-available).

| Model | Id | Effort levels | Default effort | 1M window | Image long edge |
|---|---|---|---|---|---|
| Opus 5.6 | `claude-opus-5-6` | low, medium, high, xhigh, max | medium | by default | 2000 px |
| Opus 5.5 | `claude-opus-5-5` | low, medium, high, xhigh, max | medium | by default | 2000 px |
| Sonnet 5.6 | `claude-sonnet-5-6` | low, medium, high, xhigh, max | medium | by default | 2000 px |
| Sonnet 5.5 | `claude-sonnet-5-5` | low, medium, high, xhigh, max | medium | by default | 2000 px |
| Fable 5.2 | `claude-fable-5-2` | low, medium, high, xhigh, max | medium | by default | 2000 px |
| Haiku 5.5 | `claude-haiku-5-5` | low, medium, high, xhigh, max | medium | by default | 2000 px |
| Fable 5.1 | `claude-fable-5-1` | low, medium, high, xhigh, max | high | by default | 2000 px |
| Haiku 4.5 | `claude-haiku-4-5-20251001` | none | none | never | 1568 px |
| Sonnet 5 | `claude-sonnet-5` | low, medium, high, xhigh, max | high | by default | 2000 px |
| Opus 5 | `claude-opus-5` | low, medium, high, xhigh, max | high | by default | 2000 px |
| Fable 5 | `claude-fable-5` | low, medium, high, xhigh, max | high | by default | 2000 px |
| Opus 4.8 | `claude-opus-4-8` | low, medium, high, xhigh, max | high | by default | 2000 px |
| Opus 4.7 | `claude-opus-4-7` | low, medium, high, xhigh, max | xhigh | by default | 2000 px |
| Opus 4.6 | `claude-opus-4-6` | low, medium, high, max | high | with `longContext` | 1568 px |

The catalogue carries no per-model cost. Usage is billed to the plan, so a dollar figure would be invented.

A test compares this table with the model list fixture the bundled CLI was recorded with, so the document stays tied to that CLI.

### Reasoning effort

The CLI reports which effort levels each model offers. The bridge passes those levels through under the names Anthropic uses, and it maps no level to another: a level reaches Claude as the word you chose. There is no `minimal`.

- A model with levels offers the ones in its row. The bundled CLI gives Opus 4.6 no `xhigh`: the CLI sends `high` for it, so the bridge does not offer it.
- Haiku 4.5 has no levels. The bridge sends no effort to it.
- When a call names no level, the harness fills in the model's default from the table, and the bridge sends it.
- A level a model does not offer is refused with `UNSUPPORTED_REASONING_EFFORT` before the CLI starts. The same applies to any level on a model the bridge does not list. Nothing is sent as a different level, or silently dropped. See [troubleshooting](troubleshooting.md#unsupported_reasoning_effort).
- Every query asks the CLI for summarized thinking, whether or not it names a level. Reasoning streams when the model produces it; the recorded fixtures show it for Sonnet 5.5.

The levels come from the CLI. Default efforts and the capability settings below were measured on Claude Code CLI 2.1.336; a newly listed model uses the bridge's default effort for its family until it is measured.

### Long context

**Long context.** Where the one-million-token window costs nothing extra it is on by default; where it is plan gated or paid by usage credits it is opt-in through `longContext`; and it is never for Haiku 4.5.

The by-default rows were measured with usage credits off on the plans tested, except Fable 5, whose 1M window rests on one request on a Max-tier-or-higher plan with credits not in use. The Haiku 5.5 row rests on the CLI's own model catalogue and a probe that sent no prompt over 200K, so it is the least tested. A one-million-token request that usage credits would pay for is still stopped by the guard below unless `allowExtraUsage` is set.

## Usage credits

Usage credits (formerly Extra Usage) are Anthropic's prepaid, pay-per-token overflow for plan limits. You buy a balance in Settings > Usage on claude.ai, or with `/usage-credits` in Claude Code, and it is billed at standard API rates, up to a monthly spend limit if you set one. The bridge exists to keep usage on the plan, so by default it refuses to let usage credits pay.

Unless you set `allowExtraUsage: true`, a request that usage credits are paying for, or would pay for because the plan limit is reached, is stopped with a non-retryable `QUOTA` error. The message names the plan's reset time when the CLI reports one. When the reset time is known and still in the future, new requests are refused until then. A weekly limit that belongs to one model family (Opus, Sonnet or Fable) refuses only that family.

The refusal rests on the last state the bridge saw. A reset earlier than reported, or usage credits changed by hand, is not noticed until the reported reset passes or the plugin reloads. The refusal is held in memory per plugin instance.

`allowExtraUsage: true` lets usage credits pay. It does not remove the stop when the plan limit is reached and usage credits are off or empty: there is nothing to pay with, so the request is stopped and nothing is billed.

Anthropic's own "You're out of extra usage" refusal (HTTP 400, its server text still uses the old name) also ends the turn with a `QUOTA` error. It carries no reset time, so the bridge records no hold: the next request is tried again. See [troubleshooting](troubleshooting.md#quota).

## What the child runs with

Each query starts the Claude Code CLI as a child process through the Agent SDK. The bridge fixes how that child is configured, as described below.

### Environment

The child inherits dsh's whole environment: `PATH`, `CLAUDE_CONFIG_DIR`, proxies and anything else set when dsh started. The bridge sets three variables on top and removes five.

Some decisions are taken for you and are not options. The CLI child runs with `ENABLE_CLAUDEAI_MCP_SERVERS=0` and `DISABLE_AUTO_COMPACT=1`, its preset is told to exclude `CLAUDE.md` and `.claude/rules`, and it loads no settings files at all. Each hands a decision back to the harness that the CLI would otherwise make for itself: the harness owns tool discovery, compaction, and context files. The child also runs with `CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1`, which keeps it from sending a second request per query, on the turn's own model, only to title its session. When the flag was added, a single-turn query sent two requests before it and one after.

The variables that would move the child onto a different account, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_BEDROCK` and `CLAUDE_CODE_USE_VERTEX`, are removed from its environment rather than forwarded. The harness materializes `<cwd>/.env` and `$DSH_HOME/.env` into its own environment before any plugin loads, so one of these left in a `.env` for another tool would otherwise reach the child and bill per token.

That list is the five the bridge knows about. It is not a guarantee. The bundled CLI may read other provider or credential variables, and any of those set in dsh's environment reach the child. If you need the child pinned to your plan login, keep other provider variables out of the environment dsh runs in.

### Tools, permissions and settings

- The CLI's own tools are off. The only tools the model can call are the ones dsh offers over MCP.
- The child runs in the `bypassPermissions` mode, so the CLI never stops to ask. Its built-in tools are off, and dsh decides whether its own tools run.
- No settings files are read (`settingSources` is empty), so your user, project and local `settings.json`, including hooks and an `env` block, stay out. The CLI's own built-in plugins and skills still load. The bridge has not been checked against settings your organization manages for Claude Code.
- The preset is told to exclude `CLAUDE.md` and `.claude/rules`, and to leave out git instructions.
- Only the MCP server the bridge passes is used (`--strict-mcp-config`).
- The system prompt is the `claude_code` preset. The harness's `system` option, if a call sets it, is appended. dsh's own instructions are not part of the system prompt; see [how it works](how-it-works.md#where-dshs-instructions-go).
- Partial messages are on, so text and reasoning stream as they are produced.
