# Antigravity execution route

## Recovery and entry

Use the Antigravity adapter only in an actual Antigravity session where the `claw-kit` plugin is active (identified by the `[claw host]` startup block declaring `platform: antigravity`). Consume `SessionStart` recovery before creating any plan.
When a session-bound plan is recovered, first record any explicit user goal change, replacement, or cancellation, then follow its current `workflowGuidance`.
If the startup snapshot is unavailable, run `node "<pluginRoot>/scripts/claw-invoke.mjs" context` via `run_command` and consume its recovery result before continuing. Never create a second root plan to probe for existing work.

For a genuinely new generic plan, run `node "<pluginRoot>/scripts/claw-invoke.mjs" plan create "<title>"`; a template-owning skill supplies its template instead.

## Adapter CLI bridge (`run_command`)

Run every claw workflow and knowledge operation through `run_command` using the adapter-owned bridge script declared in `[claw host]` (`bridge: node "<pluginRoot>/scripts/claw-invoke.mjs"`):

- Pass the claw subcommand and arguments without `claw` or `--host` (for example: `node "<pluginRoot>/scripts/claw-invoke.mjs" plan create "Add feature"`, `node "<pluginRoot>/scripts/claw-invoke.mjs" task done --id 1`, `node "<pluginRoot>/scripts/claw-invoke.mjs" plan done --retrospective "..."`).
- The bridge injects `--host antigravity`, forwards the host-owned `ANTIGRAVITY_CONVERSATION_ID`, removes foreign host session variables, and registers the Antigravity report collector from the loaded plugin root.
- Read-only `claw search --query "<topic>"` may use either the bridge or bare `claw search` via `run_command`. Do not run plan/task/subplan/knowledge mutations with a manually forged `--host`.

## Native UI projections

- **Checklist (`update_steps`)**: Mirror the active plan's ordered tasks into Antigravity's native `update_steps` tool as a one-way projection after plan start and task transitions. Never treat UI checklist state as canonical.
- **Structured choices (`ask_question`)**: When `workflowGuidance.askUser` supplies options, present them via Antigravity's `ask_question` tool and wait for the user's answer.

## Knowledge subagent dispatch (`send_message` / `invoke_subagent`)

Because `.claw` plans in a session are exclusive and sequential, prefer reusing the current session's existing `claw-knowledge-writer` subagent across completed plans.

When a terminal plan returns `knowledgeDispatch`:

1. **Reuse when one already exists**: If this session already launched a `claw-knowledge-writer` subagent (using its remembered `conversationId`, or locating an active direct `claw-knowledge-writer` via `manage_subagents` with `Action: "list"` after compaction), send the unchanged `knowledgeDispatch.prompt` directly with `send_message` (`Recipient`: that `conversationId`, `Message`: the unchanged prompt, including the `bridge` command path from `[claw host]` if needed). **Do not check whether the writer is busy** before sending.
2. **Launch when none exists (or reuse fails)**: If no `claw-knowledge-writer` subagent exists in this session yet—or `send_message` fails because the previous subagent is no longer available—launch one isolated native subagent via `invoke_subagent` with:
   - `TypeName`: `"claw-knowledge-writer"` (or `"self"` if `"claw-knowledge-writer"` is not listed in the session's available subagents)
   - `Role`: `"Knowledge Finalizer"`
   - `Prompt`: the unchanged `knowledgeDispatch.prompt` (include the `bridge` command path from `[claw host]` if needed so the worker can locate `claw-invoke.mjs` without guessing cache paths)
   - `Model`: pass `knowledgeDispatch.model` (resolved from `knowledgeWriterByHost.antigravity.model` / `knowledgeWriter.model`, defaulting to `"Gemini Helium (High)"`) when set and listed in `invoke_subagent`'s `Model` choices; otherwise fall back to `"Gemini Helium (High)"` when listed, or `"flash_lite"` (when `knowledgeWriterByHost.antigravity.model` is explicitly `null`, omit `Model` so `claw-knowledge-writer`'s `flash_lite` default applies)

After `send_message` or `invoke_subagent` confirms handoff, finish the lead response without waiting or polling.

The worker runs in its own isolated Antigravity conversation (`ANTIGRAVITY_CONVERSATION_ID`). Each handoff message it receives is an independent source-plan assignment: it calls `knowledge materials` through `claw-invoke.mjs` using the newly supplied `--source-session-key` and `--source-plan`, reads the complete source plan and collected conversation, creates a fresh auxiliary plan with `--no-knowledge-capture`, completes its governance subplan and ordinary parent plan, and reports the actual outcome without reusing an earlier assignment's materials, template, plan, or result. There is no claim/token/receipt or separate `knowledge done` registration.

## Hard boundaries

- Never edit `.claw` plan or job files directly, forge `--host`, or replay an outcome-unknown mutation; recover with `context` first.
- Keep `update_steps` strictly one-way; `.claw` remains the sole canonical state.
- Do not describe asynchronous knowledge deposition as completed merely because the foreground plan closed or `invoke_subagent` launched.
- Keep claw harness mechanics out of normal replies unless needed to explain a blocker or result. Keep claw-generated metadata in English while preserving user-supplied content in its original language.
