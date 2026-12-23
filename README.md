# pi-jev-router

[简体中文](README_zh.md)

[![npm version](https://img.shields.io/npm/v/@caph42/pi-jev-router)](https://www.npmjs.com/package/@caph42/pi-jev-router)
[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE)

`pi-jev-router` is a [pi](https://pi.dev) extension that registers one virtual model (`jev/auto`) and routes each request to a configured physical model based on prompt complexity and execution phase.

It supports **cross-provider model slots**, **per-slot thinking levels**, and **sticky execution** so routine follow-ups stay cached on the implementation model while demanding prompts upgrade to the complex model.

```mermaid
stateDiagram-v2
  [*] --> complex: p >= threshold
  [*] --> standard: p < threshold or classifier unavailable
  standard --> implementation: qualifying write (guarded / first-write)
  standard --> complex: new user or compaction p >= threshold
  implementation --> implementation: simple follow-up or compaction (sticky)
  implementation --> complex: new user or compaction p >= threshold
  complex --> standard: p <= downgradeThreshold after minDwellTurns
```

## Installation

```sh
pi install npm:@caph42/pi-jev-router
```

Select **Auto (Jev)** in `/model`, or launch pi with `pi --model jev/auto`.

- **Requirements**: pi 1.6+ (virtual models, persistent branch IDs, `buildSessionProjection()`), Node.js `>= 22.19.0`.
- **Zero-config defaults**: `openai-codex` models (`gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6-luna`) with `typesafe/jev-latest` classifier. Without classifier credentials, routing falls back safely to `models.standard`.
- Installing or updating this package **never modifies** your `jev-router.json`.

## Strategies

| Strategy | Behavior |
| --- | --- |
| `adaptive` (default) | Classifies on every new user message and compaction boundary. Hands off `standard → implementation` after a qualifying write, stays **sticky** on `implementation` across simple follow-ups to preserve prompt cache, upgrades to `complex` when `p >= threshold`, and downgrades `complex → standard` after `minDwellTurns` simple turns. |
| `fixed` | Classifies once on the first user message, hands off to `implementation` after the first successful `edit` or `write` (including nested tool calls), and stays there for the rest of the branch. |

## Configuration

Config files are loaded at pi startup (restart pi after edits):

1. `$JEV_ROUTER_CONFIG` — if set, only this file is read.
2. `~/.pi/agent/jev-router.json` (or `$PI_CODING_AGENT_DIR/jev-router.json`) — personal config.
3. `<project>/.pi/jev-router.json` — project config merged over personal config.

### Cross-provider and per-slot thinking example

Each slot in `models` accepts either a model ID string (inheriting top-level `provider` — slashes inside IDs like `anthropic/claude-sonnet-4` on `openrouter` are preserved untouched) or an explicit object `{ id, provider?, thinking? }`:

```json
{
  "strategy": "adaptive",
  "provider": "openai-codex",
  "models": {
    "complex": { "provider": "anthropic", "id": "claude-opus-4-6", "thinking": "high" },
    "standard": { "id": "gpt-6.1-terra", "thinking": "medium" },
    "implementation": { "id": "gpt-6-luna", "thinking": "max" },
    "direct": null
  },
  "classifier": {
    "provider": "typesafe",
    "id": "jev-latest",
    "timeoutMs": 3000
  }
}
```

See [`jev-router.example.json`](jev-router.example.json) for every built-in default.

### Configuration reference

| Field | Default | Meaning |
| --- | --- | --- |
| `strategy` | `"adaptive"` | `"adaptive"` or `"fixed"`. |
| `provider` | `"openai-codex"` | Default provider for slots that omit `provider`. |
| `models.complex` | `"gpt-6.1-sol"` | Model (or `{ id, provider?, thinking? }`) for complex prompts (`p >= threshold`). |
| `models.standard` | `"gpt-6.1-terra"` | Model for standard prompts and fallback when classification is unavailable. |
| `models.implementation` | `"gpt-6-luna"` | Model handed off to after a qualifying write. `null` disables handoff. |
| `models.direct` | `null` | Model for direct requests (compaction, title). `null` follows `implementation → standard`. |
| `classifier` | `{ provider: "typesafe", id: "jev-latest", timeoutMs: 3000 }` | Classifier catalog entry (`provider`, `id`, `timeoutMs` 1–60000, optional `temperature` >0–100). `null` disables classification. |
| `threshold` | `0.5` | Complex probability `>= threshold` selects `models.complex` (0–1). |
| `promptLimit` | `16000` | Max UTF-16 characters of current user text sent to the classifier (1–1000000). |
| `adaptive.handoffPolicy` | `"guarded"` | `"guarded"` (requires valid `p <= handoffThreshold` and complete text) or `"first-write"`. |
| `adaptive.handoffThreshold` | `0.2` | Max complex probability that allows guarded handoff (0–1). |
| `adaptive.handoffTools` | `["edit", "write"]` | Tool names whose successful execution triggers handoff (`bash` and `codemode` are rejected; `[]` disables handoff). |
| `adaptive.downgradeThreshold` | `0.15` | Max probability to downgrade `complex → standard` (must be `< threshold` under `adaptive`). |
| `adaptive.minDwellTurns` | `2` | Evaluated user turns required in `complex` before downgrading (1–20). |
| `adaptive.resetOnCompaction` | `false` | When `true`, compaction returns `implementation` to `standard` instead of staying sticky. |
| `adaptive.historyMaxTurns` | `4` | Max prior turns included in `state.recentTurns` (1–8). |
| `adaptive.historyCharLimit` | `8000` | Max UTF-16 chars for `state.recentTurns` (1–32000). Oversized newest turn is trimmed instead of wiped. |
| `virtual.*` | `jev/auto` | Virtual model display metadata (`provider`, `id`, `name`, `thinkingLevels`, `contextWindow`, `maxTokens`). |
| `diagnostics.record` | `false` | Persist sanitized `pi-jev-router.decision` and `pi-jev-router.outcome` session entries. |
| `debug` | `false` | Log sanitized routing metadata to stderr (`JEV_ROUTER_DEBUG=1` enables; `0`/`false` disables). |

Only nullable fields (`models.implementation`, `models.direct`, `classifier`, and slot overlay clears) accept `null`; all other fields reject `null` and invalid types at startup. Unknown keys print a warning and are ignored.

### Classifier endpoints

The router looks up `classifier.provider` + `classifier.id` as a `classifier` model in pi's catalog:

| Adapter API | Example | Credentials |
| --- | --- | --- |
| `typesafe-system-one` | `typesafe/jev-latest` | `TYPESAFE_API_KEY` |
| `cloudflare-workers-ai-system-one` | `cloudflare-workers-ai/@cf/cloudflare/clef` | `CLOUDFLARE_API_KEY` + `CLOUDFLARE_ACCOUNT_ID` |
| `llama-cpp-classify` | Local `llama.cpp` chat model | `/login llama.cpp` (increase `classifier.timeoutMs`; tune `classifier.temperature`) |
| `openai-decisions` | `openai/gpt-6-luna` | `OPENAI_API_KEY` |

## Thinking levels

- **Direct requests** (compaction, title): use `models.direct.thinking` if explicitly set, otherwise pass through pi's `request.thinkingLevel` (typically `"off"`). Setting `thinking: "max"` on `implementation` never leaks into direct calls.
- **Agent-loop requests**: start in automatic `slot` mode (`slot.thinking ?? settings.modelThinkingLevels["provider/id"] ?? request.thinkingLevel`).
- **Interactive overrides**: cycling thinking level in pi (e.g. Shift+Tab) switches the branch to `manual` mode and honors your chosen level. Use `/jev-router thinking auto` to hand control back to slot defaults, or `/jev-router thinking <level>` to pin a level explicitly.
- **Retries**: keep the failed request's model and `failed.thinkingLevel` when still eligible; same-model retries preserve armed handoff state.

## The `/jev-router` command

| Command | Action |
| --- | --- |
| `/jev-router status` | Configured strategy, models with live catalog `[ok]`/`[missing]` status, classifier, adaptive tuning, and current branch routing state |
| `/jev-router usage [--session] [--json]` | Classifier calls, tokens, known cost, and adapter APIs for the current branch or whole session |
| `/jev-router reset` | Reset the current branch's routing state so the next user message classifies fresh |
| `/jev-router thinking [auto\|<level>]` | Show, pin, or reset the thinking mode on the current branch |
| `/jev-router help` | Show command usage |

## Privacy & diagnostics

- Classification reads only projected visible text from native `user` entries (merging consecutive unanswered steering/follow-up messages) and successful assistant text in `recentTurns`. Images, thinking blocks, tool arguments/results, custom messages, summaries, and failed/aborted responses are excluded.
- Context edits and compactions are respected via `buildSessionProjection()`.
- Classifier usage (`pi-jev-router.classifier-usage`), decision/outcome diagnostics (`diagnostics.record: true`), and debug logs never store prompts, code, tool arguments, or raw provider error messages.
- Set `"classifier": null` to stop all classifier requests.

## Migrating from v3 to v4

- **`adaptive` is now sticky in `implementation`**: simple follow-up messages stay on `implementation` instead of bouncing back to `standard` every turn; use `/jev-router reset` if you want to return to planning manually.
- **Removed `strategy: "record"` and `"shadow"`**: only `"adaptive"` and `"fixed"` remain.
- **Removed `adaptive.decisionTimeoutMs` and `adaptive.maxHandoffContextTokens`**: move timeout configuration to `classifier.timeoutMs` (removed keys warn and are ignored).
- **Removed automatic config rewriting**: `jev-router-state.json` is no longer used and `jev-router.json` is never modified on startup.
- **Strict `null` handling**: use `null` (not `false`) to disable `models.implementation`, `models.direct`, or `classifier`; non-nullable fields reject `null`.
- **Session state**: opening a branch saved by v1–v3 resets cleanly (`state-reset`) on the next request instead of failing with an invalid-state error.

## Development

```sh
npm test
npm run typecheck
```

Run with real `SessionManager` integration tests against a local pi installation:

```sh
PI_ROUTER_HOST_MODULE=/absolute/path/to/@earendil-works/pi-coding-agent/dist/index.js npm test
```

Opt-in billable live smoke tests are in [`scripts/live-agent-smoke.ts`](scripts/live-agent-smoke.ts) (`JEV_ROUTER_LIVE=1`). Release checklist is in [`RELEASING.md`](RELEASING.md).

## License

MITNC-1.0 — see [`LICENSE`](LICENSE).
