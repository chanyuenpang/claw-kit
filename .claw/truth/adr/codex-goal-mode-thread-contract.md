# ADR: Codex 工作流独立于原生 Goal

## Context

Codex 适配器需要在原生 Goal 工具不可用时保留计划执行、压缩恢复与知识交接。计划中的 `goal.text` 仍描述任务目标。

## Decision

在 `packages/core/src/integration-contract.ts` 的 Codex profile 关闭原生 Goal 和进度投影，抑制 Goal 指引与模板启动提示。固定驱动按 `workflowGuidance` 推进，知识交接仍由终态结果触发。其他宿主保留各自的能力设置。

## Alternatives

全局关闭会改变 DSH 行为。仅关闭工具调用仍会让任务说明或恢复提示要求执行不可用的操作。

## Consequences

项目配置 `goalMode` 不能在 Codex 上启用原生工具。验证应覆盖创建、暂停、恢复和结项时的阶段与任务指引，以及适用时的 `knowledgeDispatch`。见 `packages/cli/test/cli-host-actions.test.ts` 和 [Codex 恢复与交接边界](../features/codex-fixed-host-closeout.md)。

<!-- state: history -->
## Decision evolution

<!-- dated: 2026-08-26 -->
### Separate Progress from paused Goal Mode

Codex now preserves Progress in `process.wait` and `process.discussing`, blocks Goal Mode in those states, and clears Progress plus completes Goal for every `end.*` state. This replaces the former complete-on-pause routing.

<!-- dated: 2026-07-17 -->
### 实测补充

`0.1.75` 指定完成 plan 的真实验收记录确认：`plan.wait` 返回 `update_goal(status="complete")`，后续 `plan.resume` 返回 `create_goal`；两步分属不同 mutation call，未要求 Agent 读取 Goal 状态或解释 `goalTool`。该段是版本化成功证据；后续偏差与当前 worktree 修复见 `../features/codex-goal-mode-integration.md`。
