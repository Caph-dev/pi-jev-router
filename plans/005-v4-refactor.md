# 005：v4.0.0 精简架构与路由模型重构

状态：已完成离线与真实宿主 `SessionManager` 验收（分支 `refactor/v4`，待用户审阅合并及按需发布 v4.0.0）。

## 核心决策

1. **粘滞执行 + 按需重判**：`adaptive` 策略下写后交接到 `implementation`，后续简单追问留在 `implementation` 避免每轮乒乓 cache miss；仅在新需求升级为 `complex`（`p >= threshold`）或用户显式 `/jev-router reset` 时切回规划态；自动压缩默认不打断 `implementation`（可选 `adaptive.resetOnCompaction`）。
2. **跨 Provider + 按槽位思考强度**：槽位支持字符串简写 `"model-id"`（继承顶层 `provider`）或显式对象 `{ id, provider?, thinking? }`，避免与含 `/` 的模型 ID（如 OpenRouter / Workers AI）冲突；`direct` 默认尊重宿主 `request.thinkingLevel`；交互式切换思考强度自动优先生效，可通过 `/jev-router thinking [auto|<level>]` 切换。
3. **彻底轻装**：移除 `runSetupNotice` / `jev-router-state.json`（永不静默修改用户配置）、`shadow` 别名、`record` 策略、`adaptive.maxHandoffContextTokens`、`adaptive.decisionTimeoutMs` 以及 v1–v3 迁移逻辑；遇旧版或无法识别的会话状态优雅重置（`state-reset`）而不报错阻断。
4. **策略精简与工程重构**：统一引擎仅暴露 `adaptive`（默认）与 `fixed`；拆分 839 行入口为职责清晰的单向依赖模块；修复超时竞态、`syncLimits`、`JEV_ROUTER_DEBUG=0`、连续原生 user 丢失、历史整轮坍缩等缺陷；补齐 `tsconfig.json`、`npm run typecheck`、GitHub Actions CI 与模块化测试。

## 阶段清单

- [x] Phase 0：建 `refactor/v4` 分支、补 `tsconfig.json` / `typecheck` / CI、清理 `plans/` 缓存与本机路径
- [x] Phase 1：`lib/types.ts` + `lib/config.ts`（跨 provider 槽位、按槽位 thinking、严格校验、移除静默改配置）
- [x] Phase 2：`lib/session-input.ts` + `lib/classifier.ts` + `lib/usage.ts` + `lib/diagnostics.ts`
- [x] Phase 3：`lib/engine.ts`（v4 统一状态机 + 拆分为模块化路由测试）
- [x] Phase 4：薄入口 `extensions/jev-router.ts` + `lib/commands.ts`（增强 `status`/`usage`，新增 `reset`/`thinking`）+ 真实宿主测试
- [x] Phase 5：重写中英 README、修复 `scripts/live-agent-smoke.ts`、全量验收
