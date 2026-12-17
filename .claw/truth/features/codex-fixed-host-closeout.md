# Codex fixed-host workflow and closeout

<!-- state: current -->
## Current behavior

Codex submits structured argv once through the fixed code-mode driver. The CLI/Core result is canonical. Never replay a committed mutation.

The driver source comes from the trusted CLI and may be cached. Driver/cache/plugin versions are advisory compatibility metadata, not proof that a natural command can run. The bridge and driver do not install a global CLI or recursively repeat a mutation after a version/protocol error. The real CLI owner returns a visible known rejection or an outcome-unknown result.

The loaded plugin root is supplied by the fixed bridge. `codex invoke` retains structured argv, fixed-host, absolute trusted-root, and path-containment boundaries. Report collector registration is a fail-open postcondition: a missing or malformed collector cannot block or hide a successful context/plan mutation. Registration only accepts the real collector file contained by the loaded plugin root; manifest name/version are advisory.

The Codex plugin registers only `SessionStart`. After compaction (`source=compact`), it restores the bound plan and `workflowGuidance` without requesting `plan sync`. Once completion releases the binding, startup can return the default prompt even if the agent has not acted on `knowledgeDispatch`. The hook does not reissue that handoff.

Codex tracks tasks in Claw without synchronizing a native Todo list. Its profile sets `consumesPlanProgress: false`. Neither task changes nor terminal cleanup require `update_plan`. The shared action builder still supports other hosts, including DSH.

A terminal Codex mutation may return the new schema-v2 source-plan `knowledgeDispatch`. The main Agent hands off the source session key and complete plan path to one isolated worker and yields. The worker calls the materials route to obtain the source plan and available ordinary transcript, then uses an ordinary non-capturing plan/subplan; this route has no claim job, token, receipt, or separate `knowledge done`. The former claim-based flow remains compatibility behavior for explicit old jobs, not the new dispatch. See [source-plan handoff ADR](../adr/source-plan-knowledge-handoff.md).

The Codex transcript collector remains the host-owned reader for source-plan material retrieval. Conversation availability is distinct from completeness: operational read failure is reported as unavailable, not converted into a fabricated empty transcript. Exact window and structural filtering are owned by the collector; the source-plan route does not create a claim job.

`packages/cli/src/knowledge-materials.ts` publishes the transcript by renaming its staging file. Success consumes that path. Only failure attempts `unlinkSync`, preserving the collector diagnostic. On Windows with Node 24.12, `rmSync` on a missing Unicode temporary path after successful rename reproduced a process abort (`0xC0000409`) before JSON output. Empty stdout therefore does not establish an empty conversation.

Artifact assembly and release tooling own complete skill/manifest/hook payloads, symlink containment, hashes, marketplace layout, and frozen publication bytes. Those build/release checks are not repeated as daily driver admission gates.

## Owners and evidence

- Fixed driver and adapter profile: `packages/cli/src/codex-driver.ts`, `packages/core/src/integration-contract.ts`.
- Fixed-host invocation and fail-open collector registration: `packages/cli/src/cli.ts` (`runCodex`).
- SessionStart-only adapter surface: `packages/codex-adapter/hooks/hooks.json`, `scripts/session-start.mjs`.
- Transcript evidence conversion: `packages/codex-adapter/scripts/report-collector.mjs`.
- Canonical capture, claim, token and result: `packages/core/src/knowledge-sidecar.ts`, `packages/cli/src/knowledge-command.ts`.
- Bridge contract: `.agents/skills/using-claw-kit/references/hosts/codex.md`.
- Cross-host validation policy: [execute-first validation ADR](<../adr/execute-first-validation-ownership.md>) and [`docs/validation-engineering.md`](<../../../docs/validation-engineering.md>).
- Build/release owner: `scripts/codex-plugin-bundle.mjs`, `scripts/release-candidate.mjs`, `docs/beta-release.md`.

<!-- state: history -->
## Evolution history

<!-- dated: 2026-12-17 -->
### Compaction between root completion and knowledge worker launch

Two of 138 distinct handoffs reviewed in Keyboard Hero showed this sequence. The terminal result contained `knowledgeDispatch`, then Codex recorded `compacted` before the lead launched a worker. Both sessions received the default `[claw host]` prompt after compaction. No matching worker was found. The owner chose to document these occasional misses and defer automatic recovery.

For a recurrence, compare the terminal result, compaction event and next startup prompt in the parent transcript. Match the dispatch ID and source plan against `spawn_agent` and child session records. A worker that started and failed during `knowledge materials` is a separate failure. Do not replay `plan done`.

| Terminal result (Asia/Shanghai) | Dispatch ID prefix | Source task |
| --- | --- | --- |
| 2026-12-13 20:06:13 | `80bb08e19bee` | 榆树洞来信复用普通战利品掉落与落点 |
| 2026-12-15 17:58:15 | `9ff565f9be66` | 剧情奖励的满包替换、跳过与藏品入库 |

<!-- dated: 2026-10-10 -->
### Windows Codex local candidate smoke evidence

The local CLI 0.2.49 / loaded Codex plugin 0.2.49.1 smoke exercised the fixed code-mode driver in a real Windows Codex session. Observed successful foreground behavior covered Chinese and space-containing values, plan field and collection edits, stable task IDs and removal, wait/discussion recovery, context and explicit recovery sync, one-level subplan completion returning to the active parent and completing its owning task, and cancellation releasing the session binding. The core parent plan reached `end.completed` with its retrospective preserved.

This is scoped local-candidate evidence. The foreground report left post-turn knowledge finalization and final binding-release observation pending; it does not establish a complete background-closeout pass, other-host compatibility, public release, or the required seven-day trial. Explicit sync was one tested recovery operation, not a new prerequisite for ordinary recovery. No new architecture decision follows from this smoke run.

<!-- dated: 2026-10-03 -->
### Removed runtime rituals

Earlier routes coupled normal plan work to exact plugin/CLI versions, automatic global CLI repair, pre/post collector probes, strict Goal action schema, and Stop/SDK writer descriptions. These checks either duplicated a real owner or could hide a committed mutation. They are retained only as incident history in the historical Codex capture/SDK documents, not as current runtime requirements.
