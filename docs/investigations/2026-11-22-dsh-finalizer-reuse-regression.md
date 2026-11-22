# DSH finalizer 复用回退调查（修复前历史证据）

> 本文保留 2026-11-22 修复前的事故取证，不是当前行为合同。后续已按用户授权恢复 adapter-owned worker 复用与 FIFO；唯一当前描述见 [DSH finalization Truth](<../../.claw/truth/features/dsh-knowledge-dispatch-and-finalization.md>)。调查时旧 adapter 返回的 `native-one-shot` 是其执行标签，不证明 Host child 实际不可续用；实际本地 spawn provider 创建 continuable child。

## 结论与范围

2026-11-22，只调查，不修改产品代码、配置或安装包，不发布，不重放目标会话的任何派发。当前 profile 安装的 adapter 清单为 `@veewo/dsh-claw-kit@0.2.76-rc.0`；其已读取的 source-finalizer 产物与仓库的新路径一致。目标会话为“塞尔达建模”。

这不是“没有记忆、没有测试”的事故。复用要求已有 Truth/ADR 和专门的历史回归测试；一次协议简化把 worker 复用与旧 job/claim/lease 机制一起移除了，新测试随后明确接受每份计划创建新 worker，而旧委派文档仍声明 finalizer 会复用。产品行为回退、测试目标改变与文档冲突共同造成复发。

本轮先前“迁移遗漏了复用”的说法不够精确：代码、文档和测试都明确实现了新建路线，不能描述成单纯漏调用一个函数；未建立的是取消复用的独立决策依据及与既有约束的一致性。

## 1. 直接证据与时间线

### 2026-10-11：同样症状曾被修复

提交 `1f90ec5e372c250840114eecfb14b00d05e01db2`（`fix(dsh): reuse finalizers from durable child catalogs`）记录：

- Host 的 durable catalog 返回无 `kind/activity` 的 `{id, createdAt, mode, label}`，旧过滤器要求 `kind === "child"`，静默漏掉已有角色。
- 当时 fishing-design 会话出现四个不同 continuable ID、相同 role label。
- 修复接受真实目录形状、复用首个兼容角色，已有精确 reservation 保持原 child ID。
- 新增“已有重复角色不再新建”“精确被保留成员不被替换”的测试，保留“两份独立任务共用一个 executor”的断言。

此提交中的历史 Truth 通过 `git show 1f90ec5 -- .claw/truth/features/dsh-knowledge-dispatch-and-finalization.md` 可核查；该段已不在当前 finalization Truth 中。紧随的 `0dd59e6` 准备了 finalizer reuse 版本，但版本准备本身不证明真实 Host 已验收。

### 2026-10-30：协议迁移同时取消了 worker 复用

提交 `f7967a4eba162234e05b15d43832e12e99485986`（`refactor: replace native finalizer jobs with source plan handoffs`）同时：

1. 新增 schema-v2 source-plan handoff，使用普通 non-capturing plan/subplan，删除新路线的 claim/token/独立 done。
2. 删除整个旧 finalizer role dispatcher（历史源码 325 行）及整份 role 测试（523 行）。
3. 新派发合同设置 `preferReuse: false`，见[派发生成器](<../../packages/cli/src/knowledge-dispatch.ts#L8-L30>)。
4. 新 DSH dispatcher 按 dispatchId 生成 label，直接 activation，无稳定 child 身份查找、成员续发或跨 handoff 队列，见[新 dispatcher](<../../packages/dsh-adapter/src/source-finalizer.ts#L14-L71>)。
5. 新测试要求第二个 dispatch 再次 activation，见[派发测试](<../../packages/dsh-adapter/test/finalizer-dispatch.test.mjs#L12-L22>)。
6. [使用文档](<../dsh-delegation.md#L38-L44>)同步明确只保留 delivery dedup，不保留 reusable writer lease 或 dual-terminal queue。

因此，取消复用并非由后来的 DSH rc.2 API 变化逼出来；10 月迁移时已发生。去掉 claim/lease 与不再复用 worker 是两个不同的设计轴，前者并不逻辑必然要求后者。

### 2026-11-13：API 适配与局部 live 验证没有覆盖此回退

`ede8fb0` 更新 flattened activation 与 `delivery: caller`，`a2fe469` 修复前台 role 的 `listDescendants` 目录读取。当前文档记录的 live 证据是：前台 researcher 第二次 `reuse-existing`，以及一个 writer launch/material read。这没有证明两个不同 source-plan handoff 会复用同一 finalizer。

更重要的是，该次更新仍编辑了旧 finalizer 复用文段，却没有将其标为 legacy-only，继续制造 current 合同冲突。

### 2026-11-22：目标会话记录与安装产物吻合

按 dispatcher 使用的 `sha256(parentId + NUL + dispatchId)` 身份公式，只读核对 Daily 项目的 delivery 记录，目标 parent 对应五条 accepted、五个不同 runId。记录证明已接受派发，不证明 writer 完成或文档更新。

该观察与新路线逐 handoff activation 一致，不能据此声称同一 dispatch 被无限重试或 worker 递归派生。

## 2. Truth/ADR 不是没有，而是存在互相矛盾的 current 合同

| 文档 | 当前表述 | 问题 |
|---|---|---|
| [委派 ADR](<../../.claw/truth/adr/dsh-delegation-contract-ownership.md#L5-L13>) | role creation/reuse、稳定角色身份、Host child 身份、队列推进由 adapter 拥有 | finalizer 条款仍包含旧 job/claim/joint-terminal 规则，未明确限于 legacy 路线 |
| [委派 Truth](<../../.claw/truth/features/dsh-subagent-delegation-contract.md#L24-L26>) | 新 finalizer 在支持时复用角色，每 job 独立 delegate/claim | 与新 source-plan 实现及无 claim 的新事实不相容 |
| [DSH 实现说明](<../dsh-delegation.md#L26-L40>) | 前文称新 finalizer 在 provider 支持时 continuable；后文称每 source handoff 一个 worker | 同一文档内部也有不一致 |
| [新 source-plan ADR](<../../.claw/truth/adr/source-plan-knowledge-handoff.md#L16-L35>) | 移除 claim/token/独立 completion，保留普通 plan/subplan | 没有讨论取消跨计划复用的理由、成本或替代方案 |
| [新 finalization Truth](<../../.claw/truth/features/dsh-knowledge-dispatch-and-finalization.md#L4-L19>) | 新 source handoff，无 claim，新 worker 路由 | 没有解决另一个 current owner 对复用的承诺 |

旧的 native-route ADR 与 hook-owned ADR 被整体标为 superseded，但委派 ADR/Truth 没有同步收敛。不能将“旧 claim 协议废止”直接等价成“角色复用要求也已获得充分理由而废止”。也不能只读委派 ADR 就声称当前代码仍复用。

## 3. 为什么测试没有阻止

### 不是只漏了一个用例，而是替换了正确性标准

旧 role 测试中的行为包括：

- 两份独立 full-ID 任务共用一个 executor；
- 存在重复 label 时不继续创建；
- 精确保留的 child 身份不被另建替代；
- 完成后推进下一任务；旧结果不污染新任务。

这些测试随旧实现一起删除，没有按新 source-plan 材料和普通计划完成边界重新表达。

新[测试第 20–21 行](<../../packages/dsh-adapter/test/finalizer-dispatch.test.mjs#L20-L21>)反而明确断言第二份计划使 `starts === 2`。因此测试全绿也可以是在保护当前回退。

### “同派发去重”被误当成“跨计划复用”

- delivery dedup：相同 dispatchId 不再次发送。
- worker reuse：不同 source plan/dispatchId 继续由同一合适 worker 执行。

新测试覆盖前者、明确接受后者不存在。二者都可能出现“只启动一次”“reused”字样，但不是同一个合同。

当前 dispatcher 的 `reused: true` 出现在读取已有 delivery 记录时，不表示为新 source plan 续用了旧 worker。

### 旧测试名仍在，实际只保护 legacy

[Core 的 dsh-executor-reuse 测试](<../../packages/core/test/dsh-executor-reuse.test.ts#L24-L41>)仍构造 schema-v1 queued jobs、reserve、claim 等旧入口。其末尾[新 source-end 用例](<../../packages/core/test/dsh-executor-reuse.test.ts#L148-L161>)还专门确认新路线不创建 legacy execution 记录。旧 helper 测试即使通过，也不保护 schema-v2 adapter dispatch。

### 单次 live smoke 无法检出跨次行为

[当前 finalization Truth 的验证声明](<../../.claw/truth/features/dsh-knowledge-dispatch-and-finalization.md#L30-L38>)谨慎区分了 launch/material 与文档完成，这一点是正确的；但没有“两份不同来源计划、同一 worker”的 live 证据，因而不能为复用背书。

本轮仅运行了现有定向 dispatcher 测试：5/5 通过（约 174ms）。没有启动生产 finalizer E2E。结果证明当前实现满足当前测试，不能证明符合原来的复用目标。

## 4. 根因链：证据与推断分开

已证实的链：

`旧复用缺陷及修复` → `协议迁移删除旧 dispatcher/复用测试` → `新合同关闭复用` → `测试接受每计划新建` → `current 文档未统一` → `后续 API 修复/live 单次冒烟没有覆盖跨计划复用` → `目标会话继续逐次新建`。

由代码和文档差异支持的工程判断：

1. **关注点耦合**：把旧 claim/job/lease 的移除与 worker 身份复用一起视作旧架构清理，没有保住独立的用户可观察行为。
2. **验收随实现改写**：测试更贴近重写后的内部路线，而没有保留“两份工作一个适配 worker、材料隔离”的外部不变量。
3. **知识 owner 漂移**：多个 current 文件对相同 finalizer 生命周期各持一部分合同，更新只命中其中一组，甚至后来又强化旧说法。
4. **证据范围偏窄**：前台角色复用、单次后台 launch、材料读取成功分别是真的，但它们合起来也不是后台跨计划复用验收。

不可证明的部分：未在当前保留的 task/archive 记录中找到迁移源任务的完整原始用户对话；不能断言当时作者完全没读 ADR、用户明确批准过取消复用，或某位作者的心理动机。Git author 字段也不证明是哪一个 agent 作出决定。

本轮代码图查询不可用：本地 `.gitnexus/run.cjs` 缺失，配置指定的 npx runner 解析失败（缓存目标缺 package manifest）。未重建索引；以上结论来自精确源码、Git diff、当前测试与已读取安装产物，不宣称完整图调用分析。

## 5. 防复发建议（尚未实施）

1. 将两个轴明确拆开：**材料/知识完成协议**使用新 source-plan 路线；**worker 复用与投递编排**仍由 DSH adapter 拥有。不要为了复用恢复旧 claim/token/双终态协议，也不要让主 agent 手动管理 worker。
2. 合并为一个明确的 DSH finalizer 行为 owner；其他文档引用它。旧 job/claim 相关细节显式归入 legacy，不让它们与应保留的 reuse 原则一起整段模糊废止。
3. 后续迁移先列出少量行为对照：保留、改变、废止及依据。尤其遇到已修复过的事故测试，不因文件名或旧 fixture 过时就删除其保护的行为。
4. 保留一个通过真实 adapter entry 的稳定行为测试：同一父会话/工作区两个不同 source plans，支持 continuable 的 Host 只创建一个 child；两个材料目标独立，第二份不覆盖第一份工作。用 ordinary plan 的真实完成边界安排顺序，不用旧 claim 代替。另保留相同 dispatch 的 no-resend 测试；这是另一种不变量。
5. Live smoke 只需针对本次风险增加第二份来源计划，记录实际 child ID、第二次材料来源及结果。不扩大成每 provider/每平台全量矩阵。
6. 单改 `preferReuse: true` 无效：当前 DSH `SourceDispatch`/dispatcher 没有消费此字段的复用分支。修复应落在 adapter 的成员查找、续发及必要顺序控制，不能只改文案或 flag。

这些是调查建议，不是已完成修复，也不构成安装、发布或试用启动授权。
