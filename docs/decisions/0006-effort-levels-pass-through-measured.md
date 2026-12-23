# 6. Pass effort levels through, measured not copied

## Context

The harness checks a requested reasoning effort against the levels a model advertises. An early version of the bridge advertised six levels on every model and mapped two of them: `minimal` reached the CLI as `low`, and `xhigh` as `max`. A level arrived as a different word than the one chosen. Models with no level to choose, or without `xhigh`, were offered levels the CLI drops or lowers.

Anthropic's documentation and the CLI's behaviour disagree on defaults.

## Decision

Each model advertises exactly the levels the CLI sends under the names the user chose, measured on the wire of the pinned CLI (2.1.336). Every model was asked for each of the five levels, and the effort in the request that reached the API was read back. The default effort is the level the CLI uses when none is named.

The bridge renames and maps nothing. A level reaches the CLI as the word chosen. A level the model does not offer, and any level on a model the bridge does not list, is refused with `UNSUPPORTED_REASONING_EFFORT` before the CLI starts, rather than being sent as another level or dropped.

Haiku 4.5 advertises none. Opus 4.6 and Sonnet 4.6 advertise no `xhigh`. There is no `minimal`.

Every query asks the CLI for summarized thinking, whether or not it names a level, so reasoning streams without depending on an effort being sent.

## Consequences

- The CLI's model list supplies the effort levels. The defaults and legacy capability exceptions in `src/models.ts` are measurements; a newer CLI that changes defaults needs them measured again. `tests/models.test.mjs` pins the mapping, and the [configuration](../configuration.md#models) page is checked against the recorded model list.
- The harness fills the model's default into a call that names no level, so the bridge sends it explicitly. The CLI's own default is never the one on the wire for a listed model.
- A caller asking for a level that is not offered gets an error, not a quiet substitute.
