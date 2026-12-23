# pi-jev-router

[English](README.md)

[![npm version](https://img.shields.io/npm/v/@caph42/pi-jev-router)](https://www.npmjs.com/package/@caph42/pi-jev-router)
[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE)

`pi-jev-router` 是 [pi](https://pi.dev) 扩展，注册虚拟模型 `jev/auto`，根据任务复杂度与执行阶段自动将请求路由到对应的物理模型。

支持**跨 provider 槽位**、**按槽位配置思考强度**以及**粘滞执行**：常规追问留在实现模型以保留 prompt cache，复杂任务自动升级到强模型。

```mermaid
stateDiagram-v2
  [*] --> complex: p >= threshold
  [*] --> standard: p < threshold 或分类不可用
  standard --> implementation: 符合条件的成功写入 (guarded / first-write)
  standard --> complex: 新用户消息或压缩 p >= threshold
  implementation --> implementation: 简单追问或自动压缩（粘滞保缓存）
  implementation --> complex: 新用户消息或压缩 p >= threshold
  complex --> standard: 驻留满 minDwellTurns 且 p <= downgradeThreshold
```

## 安装

```sh
pi install npm:@caph42/pi-jev-router
```

在 `/model` 中选择 **Auto (Jev)**，或直接用 `pi --model jev/auto` 启动。

- **环境要求**：pi 1.6+（虚拟模型、持久分支 ID、`buildSessionProjection()`），Node.js `>= 22.19.0`。
- **零配置默认值**：默认使用 `openai-codex` 的 `gpt-6.1-sol`、`gpt-6.1-terra`、`gpt-6-luna` 与 `typesafe/jev-latest` 分类器；未配置分类器凭据时安全兜底到 `models.standard`。
- 安装或升级扩展**绝不会修改**你的 `jev-router.json`。

## 策略

| 策略 | 行为 |
| --- | --- |
| `adaptive`（默认） | 在每条新用户消息和压缩边界重新判定。`standard` 成功写入后交接到 `implementation`，后续简单追问**粘滞留在 `implementation`** 避免每轮乒乓切换导致缓存失效；新任务达到 `p >= threshold` 时升级到 `complex`；`complex` 驻留满 `minDwellTurns` 轮且持续简单时降级回 `standard`。 |
| `fixed` | 仅在首条用户消息分类一次；首次成功 `edit` / `write`（含嵌套工具调用）后交接到 `implementation` 并用到分支结束。 |

## 配置

pi 启动时读取配置（改完重启生效）：

1. `$JEV_ROUTER_CONFIG`：设置后仅读取该文件。
2. `~/.pi/agent/jev-router.json`（或 `$PI_CODING_AGENT_DIR/jev-router.json`）：个人配置。
3. `<项目>/.pi/jev-router.json`：项目配置，合并覆盖个人配置。

### 跨 Provider 与按槽位思考强度示例

`models` 下每个槽位既可以写模型 ID 字符串（沿用顶层 `provider`，模型 ID 中的 `/` 如 OpenRouter 的 `anthropic/claude-sonnet-4` 会完整保留），也可以写显式对象 `{ id, provider?, thinking? }`：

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

完整默认值见 [`jev-router.example.json`](jev-router.example.json)。

### 配置字段说明

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `strategy` | `"adaptive"` | `"adaptive"` 或 `"fixed"`。 |
| `provider` | `"openai-codex"` | 未单独指定 `provider` 的槽位沿用的默认 provider。 |
| `models.complex` | `"gpt-6.1-sol"` | 复杂任务模型（字符串或 `{ id, provider?, thinking? }`），`p >= threshold` 时选中。 |
| `models.standard` | `"gpt-6.1-terra"` | 普通任务模型，也是分类不可用时的兜底模型。 |
| `models.implementation` | `"gpt-6-luna"` | 成功写入后交接的执行模型；设为 `null` 关闭交接。 |
| `models.direct` | `null` | 直接请求（压缩摘要、标题等）模型；`null` 时依次跟随 `implementation → standard`。 |
| `classifier` | `{ provider: "typesafe", id: "jev-latest", timeoutMs: 3000 }` | 分类器目录条目（`provider`、`id`、`timeoutMs` 1–60000、可选 `temperature` >0–100）；`null` 关闭分类。 |
| `threshold` | `0.5` | 复杂概率 `>= threshold` 时选 `models.complex`（0–1）。 |
| `promptLimit` | `16000` | 发给分类器的当前用户文本上限，单位 UTF-16 code unit（1–1000000）。 |
| `adaptive.handoffPolicy` | `"guarded"` | `"guarded"`（需有效概率 `<= handoffThreshold` 且输入完整）或 `"first-write"`。 |
| `adaptive.handoffThreshold` | `0.2` | 允许守卫式交接的最高复杂概率（0–1）。 |
| `adaptive.handoffTools` | `["edit", "write"]` | 成功后可触发交接的工具名（拒绝 `bash` 和 `codemode`；`[]` 关闭交接）。 |
| `adaptive.downgradeThreshold` | `0.15` | `complex` 降级到 `standard` 的最高概率（`adaptive` 下必须 `< threshold`）。 |
| `adaptive.minDwellTurns` | `2` | `complex` 降级前至少服务的已评估用户轮数（1–20）。 |
| `adaptive.resetOnCompaction` | `false` | 设为 `true` 时，自动压缩会将 `implementation` 切回 `standard`；默认保持粘滞。 |
| `adaptive.historyMaxTurns` | `4` | 附带到 `state.recentTurns` 的最多历史轮数（1–8）。 |
| `adaptive.historyCharLimit` | `8000` | `state.recentTurns` 的 UTF-16 字符上限（1–32000）；单轮超长时截断保留而非清空。 |
| `virtual.*` | `jev/auto` | 虚拟模型展示信息（`provider`、`id`、`name`、`thinkingLevels`、`contextWindow`、`maxTokens`）。 |
| `diagnostics.record` | `false` | 记录脱敏的 `pi-jev-router.decision` 与 `pi-jev-router.outcome` 会话条目。 |
| `debug` | `false` | 将脱敏路由元数据输出到 stderr（`JEV_ROUTER_DEBUG=1` 开启，`0`/`false` 关闭）。 |

仅可空字段（`models.implementation`、`models.direct`、`classifier` 及槽位覆盖清空）接受 `null`，其余字段严格校验并在启动时报错；未知键打印警告并忽略。

### 分类器端点

路由器按 `classifier.provider` + `classifier.id` 在 pi 模型目录中查找 `classifier` 类型模型：

| 适配器 API | 示例模型 | 凭据 |
| --- | --- | --- |
| `typesafe-system-one` | `typesafe/jev-latest` | `TYPESAFE_API_KEY` |
| `cloudflare-workers-ai-system-one` | `cloudflare-workers-ai/@cf/cloudflare/clef` | `CLOUDFLARE_API_KEY` + `CLOUDFLARE_ACCOUNT_ID` |
| `llama-cpp-classify` | 本地 `llama.cpp` 模型 | `/login llama.cpp`（建议调大 `classifier.timeoutMs` 并按需调 `classifier.temperature`） |
| `openai-decisions` | `openai/gpt-6-luna` | `OPENAI_API_KEY` |

## 思考强度规则

- **直接请求（压缩、标题等）**：仅在显式配置了 `models.direct.thinking` 时覆盖，否则透传宿主 `request.thinkingLevel`（通常为 `"off"`）。给 `implementation` 配 `"max"` 绝不会串到压缩或标题请求上。
- **Agent 主循环请求**：默认处于自动 `slot` 模式，优先级为 `slot.thinking ?? settings.modelThinkingLevels["provider/id"] ?? request.thinkingLevel`。
- **交互式覆盖**：在 pi 中按快捷键（如 Shift+Tab）切换思考强度时，当前分支自动切到 `manual` 模式并尊重你的选择；运行 `/jev-router thinking auto` 可恢复按槽位自动控制，或运行 `/jev-router thinking <level>` 显式固定强度。
- **重试**：失败模型仍可用时保留原模型与 `failed.thinkingLevel`；同模型重试保留已武装的交接状态。

## `/jev-router` 命令

| 命令 | 说明 |
| --- | --- |
| `/jev-router status` | 查看当前配置、各槽位与分类器的实时目录可用性（`[ok]`/`[missing]`）以及当前分支实时路由状态 |
| `/jev-router usage [--session] [--json]` | 查看当前分支或全会话的分类器调用次数、token、已知费用与适配器 API |
| `/jev-router reset` | 重置当前分支路由状态，下一条用户消息重新分类起步 |
| `/jev-router thinking [auto\|<level>]` | 查看、固定或重置当前分支的思考强度模式 |
| `/jev-router help` | 查看帮助 |

## 隐私与诊断

- 分类输入仅读取 `buildSessionProjection()` 投影后的原生 `user` 可见文本（连续未回复的 steering/follow-up 用户消息会自动合并）以及成功助手的文本回复；图片、思考块、工具参数/结果、自定义消息、压缩摘要及失败/中止响应均不发送。
- 分类账本（`pi-jev-router.classifier-usage`）、诊断记录（`diagnostics.record: true`）和 debug 日志均不包含提示词、代码、工具参数或原始服务错误。
- 将 `"classifier": null` 即可彻底关闭所有分类请求。

## 从 v3 迁移到 v4

- **`adaptive` 改为 `implementation` 粘滞执行**：进入实现阶段后，简单追问留在 `implementation` 不再每轮切回 `standard`；如需手动回到规划阶段请用 `/jev-router reset`。
- **移除 `strategy: "record"` 与 `"shadow"`**：仅保留 `"adaptive"` 和 `"fixed"`。
- **移除 `adaptive.decisionTimeoutMs` 与 `adaptive.maxHandoffContextTokens`**：超时统一配在 `classifier.timeoutMs`（旧键会打印警告并忽略）。
- **移除启动自动改配置**：删除 `jev-router-state.json`，永不自动修改 `jev-router.json`。
- **严格 `null` 校验**：关闭 `models.implementation`、`models.direct`、`classifier` 统一使用 `null`（不再接受 `false`）；非可空字段拒绝 `null`。
- **旧会话状态**：打开 v1–v3 保存的旧分支时会自动平滑重置（`state-reset`），不再报错阻断。

## 开发与验证

```sh
npm test
npm run typecheck
```

带上本机真实 `SessionManager` 集成测试：

```sh
PI_ROUTER_HOST_MODULE=/absolute/path/to/@earendil-works/pi-coding-agent/dist/index.js npm test
```

在线真实调用冒烟脚本见 [`scripts/live-agent-smoke.ts`](scripts/live-agent-smoke.ts)（需显式 `JEV_ROUTER_LIVE=1`）。发布清单见 [`RELEASING.md`](RELEASING.md)。

## 许可证

MITNC-1.0，条款见 [`LICENSE`](LICENSE)。
