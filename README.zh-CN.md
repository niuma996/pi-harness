# @taco-ai/pi-harness

[English](./README.md) | 简体中文

从 [`@earendil-works/pi-agent-core@0.99.2`](https://github.com/earendil-works/pi)（MIT，© Mario
Zechner，见 `LICENSE.upstream`）抽取并独立维护的 **AgentHarness** 与 JSONL 会话运行时底座，
运行在当前 pi 基础包（`pi-ai`、`chord`、`pi-telemetry`）之上。

> **本包不是 Earendil Works 官方包。**

Pi 1.0 从 `pi-agent-core` 移除了 `AgentHarness` 与 `./harness/*`，上游现另提供存储模型与定位
不同的 `@earendil-works/pi-durable`。本包保留原有的 harness/session 内核与 JSONL v4 格式，
并持续适配最新基础包。

## 快速开始

需要 Node.js **22.19+**（仅 ESM）。pi 基础包为 peer 依赖，需由应用侧提供。

```bash
pnpm add @taco-ai/pi-harness
```

本地检出构建：

```bash
pnpm install
pnpm build
```

```ts
import { createModels } from "@earendil-works/pi-ai"; // 在此注册你的 provider
import { AgentHarness, BACKGROUND_CONTEXT } from "@taco-ai/pi-harness";
import { NodeExecutionEnv } from "@taco-ai/pi-harness/harness/env/nodejs";
import { JsonlSessionRepo } from "@taco-ai/pi-harness/harness/session";

const models = createModels();
const model = models.getModel("anthropic", "claude-opus-4-7");
if (!model) throw new Error("请先配置 provider 与模型");

const fileSystem = new NodeExecutionEnv({ cwd: process.cwd() });
const repo = new JsonlSessionRepo({ fileSystem, sessionsRoot: ".sessions" });
const session = await repo.create({ cwd: process.cwd() }, BACKGROUND_CONTEXT);

const { harness } = await AgentHarness.create({ session, models, model }, BACKGROUND_CONTEXT);
const lane = await harness.lane("main", BACKGROUND_CONTEXT);
await lane.prompt("Hello", undefined, BACKGROUND_CONTEXT);
```

## 收录范围

| 内容 | 是否在本包中 |
|---|---|
| `AgentHarness`、lanes、持久化操作、hooks、配对生命周期事件 | 是 |
| `JsonlSessionRepo`、`MemorySessionRepo`、上下文/回复工具、只读检查 | 是 |
| Compaction、branch summarization、`toolResultCap` | 是 |
| Skills、prompt templates、工具（`read` / `write` / `edit`）、执行环境 | 是 |
| Telemetry span 与 schema —— 见 [`docs/telemetry-schema.md`](./docs/telemetry-schema.md) | 是 |
| 实验性 `pico3` harness | 是 |
| 提示词工程、权限审批、多引擎子代理编排、MCP 策略 | 否（留在应用侧） |

子路径导出与 `pi-agent-core@0.99.2` 一一对应（`.`、`./node`、`./harness/context`、
`./harness/session`、`./harness/env/nodejs`、`./harness/runtime/reducer`、
`./harness/session/testing`、`./experimental/pico3`）。

## 依赖

peer 依赖精确固定为经验证的版本组合：

```jsonc
"peerDependencies": {
  "@earendil-works/pi-ai": "1.12.0",
  "@earendil-works/chord": "1.12.0",
  "@earendil-works/pi-telemetry": "1.12.0"
}
```

- 刻意不依赖 `@earendil-works/pi-agent-core` 或 `@earendil-works/pi-durable`。
- 精确锁定用于阻挡未经验证的上游变更（例如 `1.12.1` 等补丁会以 `ERESOLVE` 拒绝安装）。
  请同步升级 `@taco-ai/pi-harness` 及其 peer 集合。
- 0.5.0 改动详情见 [`docs/releases/0.5.0.md`](./docs/releases/0.5.0.md)。
- **实验性 `pico3`：** `attachChordView()` 使用同步 `ConversationViewPublisher` 契约
  （可用内置 `createConversationViewPublisher()` 或宿主自实现），不再暴露 Chord v1
  `ReplicatedState`。详见 [`docs/releases/0.2.0.md`](./docs/releases/0.2.0.md)。

## 内置 shim

两个已从上游移除的 API 冻结保存在 `src/shims/` 中（除 import 外保持原样）：

| Shim | 移除自 | 原因 |
|---|---|---|
| `assistant-message-frame.ts` | `pi-ai@1.3.0` | 属于磁盘会话格式的一部分，重写会破坏兼容性。 |
| `define-service.ts` | `chord@1.x` | 冻结的身份描述符（`{ id, local }`），与 chord 内核无耦合。 |

## 会话兼容性

JSONL v4 会话格式与 0.99.2 **逐字节兼容**，既有会话文件无需迁移即可打开。校验命令：

```bash
pnpm run test:session:conformance
```

## 维护规则

- **聚焦内核原语，不混入应用策略** —— 提示词、权限、工具发现与产品流程留在消费端应用。
- **成组升级基础包** —— `pi-ai`、`chord`、`pi-telemetry` 随经验证发版同步升级。
- **保护 JSONL v4 与 `src/shims/`** —— 不破坏磁盘兼容性，不解冻 shim。

## 开发

```bash
pnpm install
pnpm build                        # tsc -p tsconfig.build.json
pnpm typecheck                    # tsc --noEmit
pnpm test                         # 全量测试
pnpm test:harness                 # harness 测试
pnpm run test:session:conformance # JSONL 一致性校验
pnpm docs:telemetry               # 重新生成 docs/telemetry-schema.md
pnpm docs:telemetry:check         # 检查生成文档是否过期
pnpm check:package                # 打包并消费所有公开入口
```

测试直接从 `node_modules` 解析已发布的 `pi-ai`、`chord`、`pi-telemetry` 1.x 构建。
`pnpm check:package` 会先重建 `dist/`，再在隔离消费者中安装 tarball，以 `skipLibCheck: false`
校验全部公开入口并跑一次 faux 模型冒烟。该严格环境额外安装 `@modelcontextprotocol/sdk@1.30.0`
并启用 `DOM` lib，仅用于满足 `pi-ai` 上游 `@google/genai` 声明（非运行时依赖）。

`docs/telemetry-schema.md` 为自动生成文件，请用 `pnpm docs:telemetry` 更新而非手工编辑；
`docs/` 会随 npm 包一起分发。

## 许可证与参与贡献

MIT。见 `LICENSE` 与 `LICENSE.upstream`。

安全问题请私下联系 `niuma1024@outlook.com`；bug 与建议欢迎提交 GitHub issue。
