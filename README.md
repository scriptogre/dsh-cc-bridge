<h1 align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/LocalhostRonin/dsh-cc-bridge/main/assets/banner-dark.svg"><img src="https://raw.githubusercontent.com/LocalhostRonin/dsh-cc-bridge/main/assets/banner-light.svg" alt="dsh-cc-bridge" width="760"></picture></h1>

<p align="center"><strong>Use Claude models in DeepSeek Harness with your Claude Pro, Max or Ultra subscription, through Claude Code.</strong></p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="docs/is-this-allowed.md">Is this allowed?</a> ·
  <a href="docs/how-it-works.md">How it works</a> ·
  <a href="docs/configuration.md">Configuration</a> ·
  <a href="docs/troubleshooting.md">Troubleshooting</a> ·
  <a href="docs/development.md">Development</a> ·
  <a href="docs/decisions/">Decisions</a> ·
  <a href="specs/">Specs</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

dsh-cc-bridge is a [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (dsh) plugin that introduces one model provider, `claude-bridge`. Serving this provider requires the plugin to operate the Claude Code CLI via Anthropic's Agent SDK, so the work gets billed against your plan's quota.

## Is this allowed?

Yes, it does work today. The bridge executes Claude Code via Anthropic's Agent SDK using your own Claude login, and it never handles credentials or makes any API calls itself. Anthropic states that Agent SDK usage, when signed in under your plan, counts against your subscription limits. A previously announced change has been paused and could be revisited, so check [its page](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) for the latest. This project is neither affiliated with nor endorsed by Anthropic or DeepSeek. More: [docs/is-this-allowed.md](docs/is-this-allowed.md).

## Install

Node 22.19 or later in the 22 line, or else Node 24 and up, is required; plus dsh, and a Claude subscription.

1. **[Sign in to Claude Code with your subscription](https://code.claude.com/docs/en/quickstart).**
2. **Add the plugin.**
   ```sh
   dsh plugin --profile web add dsh-cc-bridge
   ```
3. **Restart dsh.** A plugin adds one route, `claude-bridge`, while disabling nothing: it resides alongside anything else that handles models.
4. **Pick a model.** In dsh's model picker, choose one from the *Claude (subscription, via Claude Code)* group. In agent settings, the same model is written as `claude-bridge/claude-opus-5-6`; the [model list](docs/configuration.md#models) describes every id.

The CLI that the bridge runs is the one bundled with the Agent SDK (Claude Code 2.1.357), rather than the `claude` installed on your `PATH`. The bridge asks that CLI for the model list at load time, so a newer CLI adds new models without a bridge release. Set `pathToClaudeCodeExecutable` only when you want an alternative binary.

Tested with dsh 0.2.1-rc.2, 0.2.2-rc.5 and 0.2.3-alpha.4 on Claude Haiku 5.5 (commit 126ffb0).

## What works

- Streaming text and reasoning.
- Tool calls, including multiple calls within one round, as well as multiple rounds within a single turn.
- Images within your messages, and also within tool results.
- For models that support effort levels, reasoning effort ranges between `low` and `max`.
- The 1M-token window is on by default where it costs nothing extra; `longContext` also turns it on for Opus 4.6 and Sonnet 4.6, where [your plan may charge extra](https://support.claude.com/en/articles/8606394-how-large-is-the-context-window-on-paid-claude-plans).
- Token usage stats, including cache reads and writes.
- Cancelling: stopping a turn in dsh ends the Claude Code process.
- One dsh conversation maps to one Claude Code session, see below.

Claude Code's own tools are turned off. The only tools available for the model to call are those dsh provides, with dsh determining whether they run. Neither your own Claude Code settings, hooks, nor `CLAUDE.md` files get loaded.

## Session continuity

Because a dsh conversation extends the same Claude Code session, each call transmits only what is new: your new messages, plus messages dsh contributes to the conversation itself, including those from other agents. By design, a fresh session is triggered whenever the history would differ from what Claude Code has seen—whether through a change to instructions, model, effort or tools, an edit, a compaction, or an abort.

Every decision is a single log line:

```
claude-bridge session: mode=resume reason=prefix from=14 session=a1b2c3d4
```

- `mode` is `fresh`, `deliver` (tool results go to a waiting query) or `resume` (a finished session continues).
- `reason` says why. For `fresh` it names the check that failed; the list is in [how it works](docs/how-it-works.md#why-a-call-goes-fresh).
- `from` appears on `deliver` and `resume`: how many entries the session had already seen.
- `session` is the last eight characters of the dsh session id. The line carries no message text.

As an anecdote from one setup: over four and a half days of normal use on the author's machine, the share of Claude's input served from cache went from about 88% before this change to about 96% after it. Your numbers depend on how you work.

## Configuration

Options go in the plugin's `config:` block. There are four; all are optional.

```yaml
- id: claude-bridge
  name: 'dsh-cc-bridge'
  config:
    longContext: false
    allowExtraUsage: false
```

Refer to [docs/configuration.md](docs/configuration.md) to see all options, the current model list, effort tiers, plus whatever the child process runs with.

## Credits

- Started from Shane Conner's [dsh-claude-bridge](https://github.com/shaneconner/dsh-claude-bridge/tree/c9fa57c8eff5cbca03a890b050c8056da5d7a291) (MIT).
- Architecture reference: [pi-claude-bridge](https://github.com/elidickinson/pi-claude-bridge) by Eli Dickinson.
- Applies engineering principles from Lauren Tan's [pstack](https://github.com/cursor/plugins/tree/main/pstack): deterministic checks over written rules, a formal model before session code.

## License

MIT. See [LICENSE](LICENSE).
