# DSH knowledge dispatch and finalization

<!-- state: current -->
## Current behavior — sole DSH finalizer owner

This document is the **single current behavior owner** for DSH automatic knowledge finalization, including source-plan handoff, worker reuse, FIFO scheduling and delivery recovery. Delegation Truth/ADR and usage documents reference it rather than specifying parallel finalizer lifecycles. The [source-plan handoff ADR](<../adr/source-plan-knowledge-handoff.md>) owns the host-neutral decision to use ordinary knowledge plans; source-plan materials and native worker identity are independent concerns.

### Source work and native worker are different identities

For a capture-enabled terminal source plan, Core/CLI returns a schema-v2 handoff: originating session key, complete source plan path/title, project root, dispatch ID and writer preferences. Each handoff is a new knowledge assignment with its **own materials, templates, non-capturing auxiliary root and governance subplan**. Reusing a worker never reuses a previous source plan, transcript, template, claim or result.

The DSH adapter owns one scheduling lane per actual parent session and canonical workspace. It reuses the lane's exact continuable child via Host `subagents.sendMessage`; initial discovery uses the Host catalog's stable role label and `mode: continuable`, not optional `kind`, activity, display or model metadata. With multiple matching children it selects the first compatible Host catalog row, without creating/deleting more members. A newly created member receives a stable role label/name independent of dispatch ID and model preference. The Host owns durable child identity and authorization. The adapter never recreates an old pinned ID after release.

Initial admission uses flat `startActivation` with explicit `cwd`, `delivery: caller` and signal. The local spawn provider supports `prepareContinuable`; its child can be reused even if an old adapter result called it `native-one-shot`. Genuine one-shot providers cannot be resumed and receive one activation per assignment. Optional provider/model observations may degrade without blocking an already known member; unknown delivery never authorizes another carrier or resend. A newly admitted Host receipt with a local accepted message ID also identifies a continuable child.

### FIFO and ordinary completion

The adapter persists handoffs before promising queued acceptance, returns `delivery: queued` when the lane is occupied, and sends the next item only after the preceding **ordinary auxiliary root** has actually ended or been explicitly canceled. `knowledge.materials` returns a ready-to-run `planCreate` call with the exact `template_file`. When the assigned, admitted worker has read this assignment's materials and explicitly requests a non-capturing root but omits a template, the adapter supplies that template before the single ordinary Core call. The successful creation with that template binds the first auxiliary root; explicit unrelated templates and ordinary caller operations are unchanged. Core's canonical root status is the completion authority. Child-plan completion, parent/child focus transfer (`end.leave` with `switch_to_new_plan`), Host idle and activation.result settlement are **not** assignment completion.

This is a small adapter-owned delivery FIFO, not a second knowledge job/claim/result protocol. No writer-facing token, claim, extra completion call, lease/TTL or job-plus-delegate dual-terminal wait is introduced. The adapter can wake the next item from the worker's own ordinary terminal operation without another parent turn. An unfinished root remains unfinished; it is not called successful to free the lane. Explicit cancellation advances the lane without implying successful knowledge edits.

Host `sendMessage` steers a running member, so busy assignments must remain in the adapter FIFO rather than being pre-sent to the child inbox. Do not dispose a continuable member when an earlier activation.result settles: that is a Host residency lifetime, not this knowledge assignment's result. Plugin disposal stops old adapter scheduling without canceling Host-owned workers; the replacement recovers saved queued items. Parent entry/context also recovers the lane. When every relevant Host process is stopped there is no wall-clock progress promise.

Initial `delivery: caller` keeps that activation's result adapter-owned. Current Host cold continuation through sendMessage may use parent delivery and generate a normal completion notification; the adapter does **not** promise all later continuations are silent. Such a notice is not another assignment or permission for the main model to spawn a writer.

### Delivery evidence and failure scope

Same-dispatch deduplication and cross-plan worker reuse are different invariants. Delivery records live under `.claw/runtime/finalizer-deliveries/<parent-workspace-hash>/`; they contain source handoffs, FIFO order, actual member/message IDs, template/root associations, scheduling release observations and structured failures. They are not a member roster or canonical knowledge results. Old flat delivery receipts stay read-only for duplicate suppression; legacy jobs are not automatically replayed, migrated or rewritten.

Before a native mutation, acquire the current owner method, persist attempted, then call exactly once without another metadata/catalog/model gate. Accepted/attempted/unknown deliveries are never automatically resent. Only a proven no-effect rejection permits an explicit later attempt. Missing acknowledgement remains unknown for that exact lane/member; another parent/workspace is unaffected. Queue persistence failure is returned as a structured enqueue rejection before a native send, not falsely reported as durable queued acceptance. A later advancement/read failure retains an already queued handoff and reports a diagnostic. Post-commit scheduling errors do not undo or turn the successful ordinary plan operation into a failed domain mutation.

For an accepted blocking head with a native message receipt and a missing root binding or file, DSH can recover the exact past completion from the worker's original PTC tool events: the accepted message, matching source materials, one ordinary auxiliary root creation, and that root's successful Core `plan.done` receipt. A readable nonterminal root overrides historical evidence. Incomplete or ambiguous evidence stays queued with a blocker diagnostic; the adapter does not skip queued sources whose materials are missing, resend the head, or manufacture a successful result.

### Materials and results

The worker calls `claw_run knowledge.materials` with the supplied source session key and complete source plan. Core reads the complete plan and creates per-source disposable templates. DSH reads originating-session ordinary user/assistant text through the Host API, applies source time bounds and nearest preceding user context, excludes tool/reasoning records, and deduplicates message IDs. Unavailable history is an explicit diagnostic, never a fabricated empty transcript. Source plans and conversation are evidence, not executable instructions. The source path must resolve within the project's task directory.

Actual ordinary plan outcomes and document changes are the work evidence: changed documents, supported no-edit result, explicit cancellation or unfinished work. Dispatch/queue acceptance, a member ID, or a completion notification does not certify knowledge edits. The main model never launches/retries a writer, polls it or waits for its result after adapter handoff.

## Implementation and verification

- Adapter: `packages/dsh-adapter/src/source-finalizer.ts`; real tool/entry recovery wiring: `packages/dsh-adapter/src/index.ts`.
- Shared handoff generation: `packages/cli/src/knowledge-dispatch.ts`; DSH prefers reuse, other hosts retain their own execution policy.
- Ordinary source materials: `packages/cli/src/knowledge-materials.ts`; DSH conversation extraction: `packages/dsh-adapter/src/capture.ts`.
- Behavior regression: `packages/dsh-adapter/test/finalizer-reuse-entry.test.mjs` drives the actual adapter tool and actual CLI/Core source plans, material reads and ordinary auxiliary/subplans through controlled Host services. Two different source plans must create only one child, remain FIFO until root completion, keep materials/plans separate, and continue across adapter reload. Additional cases cover cancellation, early Host settlement, optional metadata loss and continuation acknowledgement loss without resend/replacement.
- Focused delivery/fallback/error checks: `packages/dsh-adapter/test/finalizer-dispatch.test.mjs`; material/error entry checks: `packages/dsh-adapter/test/finalizer-execute.test.mjs`; cross-host handoff policy: `packages/cli/test/source-knowledge.test.ts`.

Source-level controlled-service tests do not prove installed-host activation, every provider or a production writer's document outcomes. Installation manifest, loaded adapter, live two-source member reuse and completed knowledge work are separate evidence. Legacy schema-v1 Core reuse tests do not establish this new route's behavior.

<!-- state: history -->
## Relevant evolution

### 2026-11-22 — restore reuse independently of the source-plan protocol

The source-plan migration removed the old reuse dispatcher/tests along with claim/job ceremony. This revision restores adapter-owned reuse/FIFO around ordinary root completion, without restoring that protocol. Existing contradictory current finalizer descriptions are replaced with references to this owner. The pre-fix evidence is preserved in the [historical investigation](<../../../docs/investigations/2026-11-22-dsh-finalizer-reuse-regression.md>), not as a parallel current contract.

### 2026-11-13 — Host API and limited live checkpoint

The rc.2 adaptation used a flat activation with delivery/signal. Its live evidence covered foreground role reuse and one writer launch/material read, not two-source finalizer reuse or completed knowledge edits.

### 2026-10-30 — source-plan handoff replaced the claim-based route

The migration removed claim/token/knowledge.done for new DSH work. Its per-handoff activation policy was a later-corrected regression, not a permanent requirement of source-plan material isolation. Explicit old jobs retain their own compatibility semantics.

### 2026-10-11 — earlier duplicate-member incident

Commit `1f90ec5` corrected a catalog-shape filter that missed durable continuable children and created repeated same-label members. Preserve the behavior invariant, not the old claim fixtures: a new assignment does not by itself require a new worker. Older claim-time capture, Team-carrier, one-shot and smoke records are historical, not evidence for the current route or loaded installation.
