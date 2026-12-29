# ADR: Protect workflow state with atomic mirrored JSON

## Status

Accepted

## Context

Plans, focus ownership, journals, session bindings, and persisted workflow sessions are mutable local state needed to resume work. A torn primary JSON file or a single conflicting journal must not make unrelated sessions or tasks unrecoverable. Recovery must not guess ownership from task names/status, overwrite plan content without a valid source, or replay a terminal business operation merely to repair its projections. The older direct-write choice reduced rename-specific failure points but left truncated workflow JSON without a general safe recovery path.

## Decision

- Persist mutable workflow JSON through the Core `writeWorkflowJson` owner. Serialize before mutation; stage a `.bak.pending` mirror, atomically publish the primary, then rename the committed mirror into `.bak`. A pending mirror is treated as an interrupted publication and is not eligible for restore.
- On syntax damage, restore only from a structurally recognized valid `.bak`, under the repair lock, preserving the corrupt primary first. Do not broaden this mechanism to knowledge claim/delivery receipts.
- Recover focus journals only against their recorded before/after hashes and state. Quarantine syntax-damaged or conflicting journals so one journal cannot remain in the active queue indefinitely; preserve it for inspection. Reconstruct a damaged owner index only from retained records with matching project/scope identity. If that authoritative evidence is unavailable or conflicting, preserve the original and report failure rather than infer ownership.
- Keep `claw doctor` read-only by default. Require explicit `--repair` to restore mirrored JSON, reconcile pending focus transitions, or reconstruct ownership. Do not overwrite an unrecoverable plan.
- When a root `end.completed` plan is already committed but focus release failed, recovery may release the focus and return the supported Host Goal-completion action. It must not replay plan completion, knowledge dispatch, or other terminal side effects.

## Alternatives

- Keep direct writes and require manual recovery of torn JSON: rejected because actual zeroed/truncated workflow files can strand unrelated project work despite the retained-session and journal evidence already available.
- Guess ownership from task names, plan status, or directory scans: rejected because those values do not establish which session owns the plan.
- Automatically replace any damaged plan or replay `plan.done`: rejected because neither has an authoritative safe source and replay can duplicate terminal effects.
- Apply repair automatically during read-only diagnosis: rejected because diagnosis must not mutate user data without explicit opt-in.

## Consequences

- Normal mutable workflow writes gain a committed mirror and atomic primary replacement; a crash during mirror publication is detected rather than silently treating an uncertain mirror as current.
- Recovery is narrow and evidence-based. A plan with no usable mirror can remain damaged and require a manually reviewed recovery; the system does not promise reconstruction of arbitrary plan contents.
- Quarantining a conflicting journal isolates that transition while retaining evidence. Rebuilding the owner index is possible only where retained sessions supply authoritative identity and plan references.
- Atomic rename/write failures remain visible and are not hidden by retries. Receipt persistence and broader JSON APIs remain separate contracts.
- The focused regression coverage includes torn primary restoration and idempotent doctor repair, zeroed owner index plus malformed journal and unrelated damaged plan, root Goal compensation without completion/knowledge replay, and propagated write denial (`packages/cli/test/focus-direct-write.test.ts`).

## Implementation anchors

- `packages/core/src/io.ts`
- `packages/core/src/focus-transitions.ts`
- `packages/core/src/session-bindings.ts`
- `packages/cli/src/storage-doctor.ts`
- `packages/cli/src/command-service.ts`
- `packages/cli/src/session-registry-v2.ts`
- [Task layout and session bindings](../features/task-layout-and-session-bindings.md#workflow-json-integrity-and-recovery)

<!-- state: history -->
## Decision evolution

<!-- dated: 2026-12-29 -->
### Direct-write focus state replaced by evidence-based atomic recovery

The prior decision used direct writes for focus state to avoid rename-specific interruption points and accepted manual recovery for partial JSON. Actual storage failures and later implementation evidence established a stronger requirement: preserve committed JSON in a validated mirror and recover only from authoritative state, while keeping recovery opt-in at the diagnostic command and never replaying terminal business work. The prior tradeoff is retained here as context, not current behavior.
