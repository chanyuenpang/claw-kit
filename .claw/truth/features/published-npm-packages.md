# Published npm Packages

<!-- state: current -->
## 当前行为

- `claw-kit` 发布两个 npm 包：`@veewo/claw-core` 提供核心 `.claw` harness 语义，`@veewo/claw` 提供 CLI 并精确依赖同版本的 Core。原 `@veewo/claw-client` 已随本地 session daemon 删除。
- 截至 2026-12-29，当前 CLI/Core 发布版本为 `@veewo/claw-core@0.2.82` 与 `@veewo/claw@0.2.82`，CLI 精确依赖同版 Core。该次 release 的具体冻结来源、授权豁免、npm accepted 回执、GitHub tag/release 和安装核验保留在本节演进记录；一般发布与独立 update 的完成边界仍由本节当前规则及 release protocol ADR 拥有。
- CLI release version bump 覆盖 root、lockfile、Core、CLI、各 adapter baseline、内部 `@veewo/claw-core` 依赖和 Codex plugin manifest。`TEMPLATE_DRIVER_VERSION` 是全部内置 `TEMPLATE.json` 与 built-in default template 的版本权威；Codex knowledge-capture runtime 的 CLI 版本跟随 root package。
- 模板版本维护顺序固定为 `npm run sync:template-versions`、`npm run sync:shared-skills`、`npm run check:template-versions`。`npm run check:template-versions` 是所有内置模板的独立只读发布门禁；`verify:batch-release` 才额外检查模板与平台产物，CLI-only 的 `verify:release` / `publish:release` 不替代此门禁，也不隐式修复模板。
- owner 直接从 `main` 交付。发布前提交有价值内容，要求干净本地 `main` 位于冻结候选源提交且无远端分歧；上传成功后完成源码推送，最终 `main == origin/main` 且 `git status --porcelain` 为空；不得用 stash、临时分支或 PR 绕过门禁。
- 正式发布只消费已准备、测试并冻结的原件：上传前检查版本/pin、本地 inventory/hash、精确 sourceRevision、试用或明确豁免、干净 main 和无远端分歧；不在 promotion 重建、同步或修复候选。准备期检查按实际风险比例化选择。
- npm 发布顺序固定为 `@veewo/claw-core`、`@veewo/claw`。npm 发布以 owner 上传成功回执为完成条件，不再下载核验、轮询可见性或检查 `dist-tags.latest` 作为门禁。正常 GitHub source/tag/Release 交付和 clean worktree 仍单独完成；冻结原件保持上传前本地完整性检查。
- release 与用户端 `update` 是两个有序完成边界。release 不要求刷新本机全局 CLI 或 installed Codex plugin；发布后由独立 `claw-kit:update` 从已发布 npm 与 official GitHub marketplace 刷新，并只允许 `claw-kit@claw-kit` identity。
- `release-claw-kit` 是仓库本地的 artifact-family router，不随 Codex plugin 发布。CLI/npm 发布由 `release-claw-cli` 执行；Codex、Cindy、OpenClaw 与 OpenCode 各由独立 platform release skill 执行。artifact-specific ownership 和 Cindy installer/update 合同由 `.claw/truth/features/artifact-specific-plugin-release-and-cindy-update.md` 及其 ADR 拥有。
- 新模板协议可能让旧的正式 CLI 无法加载待发布模板。release 开发阶段可以临时把全局 `claw` link 到已构建的 workspace CLI/core 以解除自举阻塞，但这不是发布或 update 完成证据；registry 可见后必须恢复正式 npm 安装，Codex plugin 仍不得从未发布 workspace payload 刷新。
- npm registry 传播可能短暂滞后，但不改变已成功上传的发布完成状态，也不授权重发。若 metadata 尚未看到新版本，应等待可见后再进入独立 update；若 metadata 已可见但 tarball retrieval 报 `ETARGET`，先清理本地 npm cache 再重试，不能把本地 cache stale 误判为 publish 回滚。

## 实现锚点

- `package.json`
- `packages/core/package.json`
- `packages/cli/package.json`
- `packages/codex-adapter/.codex-plugin/plugin.json`
- `.agents/skills/release-claw-kit/SKILL.md`
- `.agents/skills/release-claw-cli/SKILL.md`
- `.agents/skills/release-claw-cli/TEMPLATE.json`
- `packages/codex-adapter/skills/update/SKILL.md`
- `scripts/publish-release.mjs`
- `scripts/update-template-versions.mjs`
- `scripts/install-cli.ps1`
- `packages/core/src/templates/plans/default.ts`

## 验证规则

- `npm run verify:release`
- `npm run publish:release`
- `verify:release` / `publish:release` now gate only Core and CLI. Coordinated marketplace, adapter-version, shared-skill, plugin-bundle, and cross-artifact template checks run only through explicit `verify:batch-release` / `publish:batch-release`.
- `npm run check:template-versions`
- `npm view @veewo/claw-core version dist-tags.latest --json`
- `npm view @veewo/claw version dist-tags.latest bin dependencies --json`
- `git rev-list --left-right --count main...origin/main`
- `git status --porcelain`

<!-- state: history -->
## 演进记录

<!-- dated: 2026-12-29 -->
### CLI/Core 0.2.82 release completed from the frozen candidate

- 只选 CLI artifact family；冻结候选 `2026-12-29T06-06-45-613Z-afef9511` 的版本为 `0.2.82`，source revision 为 `a78a6a64d5f76ebc45c98e5859c71a7c6a2c6373`，候选哈希为 `670aed06c5ca76e599b0d889bd684c2783884e47ea25698a81bf9cd4fe717d63`。Core 与 CLI tarball 的本地清单哈希分别为 `e0da81d582246470e6091779dd9480649c7cdf2914d33ec7dbb87d583accd7f7` 与 `6dfb9dd15ce2a450791420a16a928f6f379690e5fd393fac646a9d8e253272b5`。
- Owner 明确为该候选和两个 npm 坐标授权试用豁免；这不是七日 trial 完成记录。`@veewo/claw-core@0.2.82` 与 `@veewo/claw@0.2.82` 的候选 promotion receipt 均为 `accepted`，之后才推送源码并创建 GitHub Release `v0.2.82`。完成记录核验标签、release、本地与远端 `main` 指向上述 source revision，工作区干净。
- 该 closeout 还单独安装并确认全局 CLI 与其实际加载的 Core 都为 `0.2.82`；这是本次用户要求下的安装结果，不改变 release 不普遍要求本机 refresh 的协议边界。此次 CLI/Core 测试记录为 Core 331 项通过，CLI 313 项通过、12 项跳过；没有发布任何平台插件或重启宿主。

<!-- dated: 2026-11-03 -->
### Client package removed; publish surface returns to Core and CLI

`@veewo/claw-client` 已随本地 session daemon 删除。`claw session open` 改为进程内 direct 执行后，仓库内不再有该 Node 传输 API 的消费者；保留同名包仍会制造第二个 API 表面。当前发布顺序为 `@veewo/claw-core` → `@veewo/claw`，CLI 只精确依赖 Core。以下更早的三包发布记录仍是该时间点的历史证据，不描述当前发布面。

<!-- dated: 2026-10-23 -->
### 0.2.65 CLI/Core/Client release stopped after partial npm delivery

The authorized release work closed at the user's request after the Core `0.2.65` tarball had been retrieved and verified and npm had accepted Client `0.2.65`; Client tarball retrieval was still unverified at that stopping point. The CLI `0.2.65` was not published, and the associated shared-skill `0.2.61` and Cindy `0.2.65.0` artifacts were not published/promoted; source had not been pushed. This records the bounded outcome at closeout, not present-day registry state, full release completion, or permission to replay an accepted upload. Release artifacts retain separate immutable delivery evidence and family ownership.

<!-- dated: 2026-09-29 -->
### 0.2.40 GitHub source-first checkpoint

- `v0.2.40` 与 GitHub Release 指向主仓提交 `3058fd1`；当时本地 `main` 与 `origin/main` 相同且工作区为空。owner 明确选择只发布 GitHub source，暂缓 npm 发布和本机安装；当时 registry 中 Core、Client、CLI 及本机 CLI 仍为 `0.2.39`。后续 npm 发布可复用已准备好的 source baseline，但不能把这次 source checkpoint 当作 npm 发布成功。

<!-- dated: 2026-08-31 -->
### 0.2.34 CLI/Core/Client 与 Codex 发布完成态

- `@veewo/claw-core`、`@veewo/claw-client` 与 `@veewo/claw` `0.2.34` 已从主仓 `5f8a599` 发布；三个 npm 包均完成 metadata 与真实 retrieval 验证，`v0.2.34` GitHub Release 已核验。
- Codex `0.2.34.0` 已作为独立官方 marketplace artifact 发布，`vcodex-0.2.34.0` GitHub Release 已核验；本机 CLI 已更新到 `0.2.34`，官方 `claw-kit@claw-kit` Codex plugin 也完成更新。

<!-- dated: 2026-08-28 -->
### 0.2.32 CLI/Core/Client、Codex 与 DSH 发布完成态

- `@veewo/claw-core`、`@veewo/claw-client` 与 `@veewo/claw` `0.2.32` 已从主仓提交 `ca5ceaa` 发布；公开 npm 安装、CLI 执行、`v0.2.32` 与 GitHub Release 均已核验。
- Codex `0.2.32.0` 已以无 ZIP 附件的 `vcodex-0.2.32.0` GitHub Release 发布。DSH `0.2.32.0` 已以 immutable `vdsh-0.2.32.0` source tag 和 npm `@veewo/dsh-claw-kit@0.2.32-rc.0` 发布；本轮没有刷新本机全局 CLI、Codex installation 或 DSH profile。
