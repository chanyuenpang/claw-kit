# DSH adapter-owned delegation

This describes the current source implementation, not proof that a running DSH profile has loaded it. Use matching CLI/Core and DSH artifact builds; no host restart or platform installation is implied by a passing source test.

## Caller contract

All operations use the native claw_run tool through the current SDK carrier. The model does not supply a session, workspace, backend, member or provider.

| Operation | Semantic arguments | Result |
|---|---|---|
| delegate.start | role: researcher or feature-architect; brief; optional output: auto/reply/report | assignment_id and state |
| delegate.result | assignment_id; optional bounded wait_ms | pending/running/unknown/completed/failed, result and report registration evidence |
| delegate.complete | assigned worker's assignment_id; status completed/failed; result/error; document_path only when granted | immutable result acknowledgement |

Researcher is reply-only and has a read-only role contract. Architecture auto mode produces exactly one granted Markdown report only when activeWorkflow exists; otherwise it returns an inline design. Role instructions are not a new filesystem sandbox. The adapter validates completion identity and report realpath boundaries and rejects caller-supplied execution identity.

The adapter derives report paths, selects the subagents carrier, locates the correct role, waits and recovers receipts. A new host invocation is a new assignment, not permission to reuse an earlier answer. Registered reports use an internal expectedPlanPath precondition; parent focus changes defer registration rather than modifying another plan or switching focus.

## Runtime ownership

- DSH owns members, continuations, mailbox acceptance and live actor identity.
- The adapter owns role dispatch, FIFO admission, delivery/recovery and report registration.
- Core owns canonical plans and ordinary plan results; legacy job APIs are isolated compatibility paths.
- Shared role skills own the semantic work and permitted output, not backend choreography.

DSH 0.2.2-rc.2 removed teammate creation, messaging and the member roster from `agentTeams`; that service now owns shared task boards only (`isEnabled`, `setEnabled`, `createTask`, `getTask`, `listTasks`, `updateTask`). Every role therefore runs on the `subagents` family: `startActivation` admits a child, `sendMessage(sender, targetId, content, { signal })` delivers follow-up work, and `listDescendants(rootId)` supplies the durable catalog. The adapter keeps the rows whose direct `parentId` is the role's parent; rc.1's `listChildren` remains only a compatibility branch. Exact Lead/child identity and scoped Host rejection remain authoritative. Activation carries a flat request with an explicit `delivery`; the adapter uses `caller` so results stay adapter-owned instead of notifying the parent model.

Execution carrier and model preference are separate. Researcher inherits the caller; foreground architecture uses the `subagents` family and may reuse a continuable role when the provider supports it. Automatic finalizer behavior is defined only by its [current Truth owner](<../.claw/truth/features/dsh-knowledge-dispatch-and-finalization.md>), not by the foreground role protocol below. Architect high-capability/high and finalizer low-cost model/effort values are best-effort preferences. Missing or malformed advisory metadata selects a callable default carrier and records unknown rather than blocking. The adapter does not read private Team task boards, infer capability or price from a model name, or weaken Host permissions. Service handles are replaceable views; current methods are acquired immediately before the durable attempted marker. After attempted, the adapter performs exactly one real send with no intervening capability/catalog/model preflight. A missing acknowledgement remains outcome-unknown and cannot trigger a different model, backend or resend.

## Foreground receipts

Operational invocation receipts live under the host user's .claw/runtime/adapters/dsh/delegation directory, partitioned by the real workspace and opaque parent session. They are not a role roster, a second claw plan, or knowledge jobs. They survive package replacement without adding unsupported events to the DSH session log. The current host rejects unregistered required Session events, so no custom chat event is written.

Receipts use immutable owner envelopes, private atomic replacement and a bounded cross-process lock. The adapter does not steal a live lock by age. SDK calls and report registration happen outside the receipt transaction. Unknown delivery remains pinned and is never automatically resubmitted or moved to another backend. Normal completion advances the next queued assignment for that role; inactive is not a completion receipt.

Compatibility deliberately excludes soft observations. Long-lived foreground role identity uses parent/workspace/role/carrier, not model preference or display labels. A unique continuable child with the expected catalog id, label and `mode: "continuable"` remains reusable when provider display fields, diagnostics or caller model change; the receipt records `reuse-existing/unknown` instead of claiming new options were applied. Native catalogs ignore unrelated diagnostic rows and tolerate one read failure; target-id corruption, duplicate targets and exact identity failures remain hard errors. Receipts admitted on the removed Team carrier are not resumed through a rewritten identity.

## Automatic finalizer

See the **sole current behavior contract**, [DSH knowledge dispatch and finalization](<../.claw/truth/features/dsh-knowledge-dispatch-and-finalization.md>), for worker reuse, FIFO scheduling, ordinary-root completion, recovery, errors and Host notification limits. The foreground delegate.start/result/complete API is not the finalizer completion API. [Source-plan finalization](<finalizer-execution.md>) describes only the shared material/workflow protocol.

## Verification and limits

Foreground delegation retains its role/reuse, report-focus and receipt coverage. Finalizer verification and its limits are maintained with the [current finalizer contract](<../.claw/truth/features/dsh-knowledge-dispatch-and-finalization.md#implementation-and-verification>); foreground reuse tests are not a substitute for finalizer entry tests.

These tests use controlled Host services and temporary projects. They do not prove current-profile activation, every provider, destructive toggle/HMR behavior, or every operating system. No live profile toggle or runtime file surgery is a substitute for those checks. A real rc.2 session later admitted role work (`running`, second `reuse-existing`) and launched a live knowledge writer; those observations are bound to that session and do not generalize to other providers.
