# @taco-ai/pi-harness

English | [简体中文](./README.zh-CN.md)

Standalone **AgentHarness** and JSONL session runtime extracted from
[`@earendil-works/pi-agent-core@0.99.2`](https://github.com/earendil-works/pi) (MIT, © Mario
Zechner — see `LICENSE.upstream`), maintained independently on top of the current pi base
packages (`pi-ai`, `chord`, `pi-telemetry`).

> **This is not an official Earendil Works package.**

Pi 1.0 removed `AgentHarness` and `./harness/*` from `pi-agent-core` and introduced
`@earendil-works/pi-durable` with a different storage model and scope. This package keeps the
original harness/session kernel and JSONL v4 format while tracking upstream base packages.

## Quick start

Requires Node.js **22.19+** (ESM-only). The pi base packages are peer dependencies provided by
your application.

```bash
pnpm add @taco-ai/pi-harness
```

From a local checkout:

```bash
pnpm install
pnpm build
```

```ts
import { createModels } from "@earendil-works/pi-ai"; // register your provider(s) here
import { AgentHarness, BACKGROUND_CONTEXT } from "@taco-ai/pi-harness";
import { NodeExecutionEnv } from "@taco-ai/pi-harness/harness/env/nodejs";
import { JsonlSessionRepo } from "@taco-ai/pi-harness/harness/session";

const models = createModels();
const model = models.getModel("anthropic", "claude-opus-4-7");
if (!model) throw new Error("configure a provider and model first");

const fileSystem = new NodeExecutionEnv({ cwd: process.cwd() });
const repo = new JsonlSessionRepo({ fileSystem, sessionsRoot: ".sessions" });
const session = await repo.create({ cwd: process.cwd() }, BACKGROUND_CONTEXT);

const { harness } = await AgentHarness.create({ session, models, model }, BACKGROUND_CONTEXT);
const lane = await harness.lane("main", BACKGROUND_CONTEXT);
await lane.prompt("Hello", undefined, BACKGROUND_CONTEXT);
```

## Scope

| Content | In scope |
|---|---|
| `AgentHarness`, lanes, durable operations, hooks, paired lifecycle events | yes |
| `JsonlSessionRepo`, `MemorySessionRepo`, context/reply helpers, read-only inspection | yes |
| Compaction, branch summarization, `toolResultCap` | yes |
| Skills, prompt templates, tools (`read` / `write` / `edit`), execution envs | yes |
| Telemetry spans & schemas — see [`docs/telemetry-schema.md`](./docs/telemetry-schema.md) | yes |
| Experimental `pico3` harness | yes |
| Prompt engineering, permissions, approvals, subagent orchestration, MCP policy | no (keep in app) |

Subpath exports mirror `pi-agent-core@0.99.2` one-for-one (`.`, `./node`, `./harness/context`,
`./harness/session`, `./harness/env/nodejs`, `./harness/runtime/reducer`,
`./harness/session/testing`, `./experimental/pico3`).

## Dependencies

Peer dependencies are pinned to the exact tested set:

```jsonc
"peerDependencies": {
  "@earendil-works/pi-ai": "1.12.0",
  "@earendil-works/chord": "1.12.0",
  "@earendil-works/pi-telemetry": "1.12.0"
}
```

- There is deliberately no dependency on `@earendil-works/pi-agent-core` or
  `@earendil-works/pi-durable`.
- Exact pins block unverified upstream changes (newer patches such as `1.12.1` fail strict peer
  resolution with `ERESOLVE`). Upgrade `@taco-ai/pi-harness` and its peer set together.
- See [`docs/releases/0.5.0.md`](./docs/releases/0.5.0.md) for current release details.
- **Experimental `pico3`:** `attachChordView()` uses the synchronous `ConversationViewPublisher`
  contract (via `createConversationViewPublisher()` or a host-owned equivalent) rather than
  Chord v1 `ReplicatedState`. See [`docs/releases/0.2.0.md`](./docs/releases/0.2.0.md).

## Vendored shims

Two removed upstream APIs are kept frozen under `src/shims/` (verbatim except imports):

| Shim | Removed from | Reason |
|---|---|---|
| `assistant-message-frame.ts` | `pi-ai@1.3.0` | Part of the on-disk session format; reimplementing risks breaking compatibility. |
| `define-service.ts` | `chord@1.x` | Frozen identity descriptor (`{ id, local }`) with no coupling to the chord kernel. |

## Session compatibility

The JSONL v4 format is **byte-compatible with 0.99.2**; existing session files open without
migration. Verify with:

```bash
pnpm run test:session:conformance
```

## Maintenance rules

- **Kernel primitives, not application policy** — keep prompts, permissions, discovery, and
  product workflows in the consuming app.
- **Track pi peers together** — upgrade `pi-ai`, `chord`, and `pi-telemetry` as a verified set.
- **Preserve JSONL v4 and `src/shims/`** — do not break on-disk compatibility or unfreeze shims.

## Development

```bash
pnpm install
pnpm build                        # tsc -p tsconfig.build.json
pnpm typecheck                    # tsc --noEmit
pnpm test                         # full test suite
pnpm test:harness                 # harness test suite
pnpm run test:session:conformance # JSONL conformance gate
pnpm docs:telemetry               # regenerate docs/telemetry-schema.md
pnpm docs:telemetry:check         # fail if generated doc is stale
pnpm check:package                # pack and verify every public export
```

Tests resolve `pi-ai`, `chord`, and `pi-telemetry` from `node_modules` (published 1.x builds).
`pnpm check:package` rebuilds `dist/`, packs a tarball into an isolated consumer, checks every
public export with `skipLibCheck: false`, and runs a faux-model smoke test. That strict fixture
adds `@modelcontextprotocol/sdk@1.30.0` and TypeScript's `DOM` lib solely to satisfy `pi-ai`'s
upstream `@google/genai` declarations (not a runtime requirement).

`docs/telemetry-schema.md` is generated — run `pnpm docs:telemetry` instead of editing it by
hand. `docs/` ships in the published tarball.

## License & Contributing

MIT. See `LICENSE` and `LICENSE.upstream`.

Report security issues privately to `niuma1024@outlook.com`; bugs and questions are welcome as
GitHub issues.
