# claw-kit Antigravity Adapter

Thin native plugin adapter for running `claw-kit` inside Google Antigravity (App, CLI, and IDE).

## Architecture

- **Session entry (`hooks.json` -> `scripts/session-start.mjs`)**: Runs on `SessionStart`, recovers any session-bound `.claw` workflow using the host-supplied `conversationId`, registers the Antigravity transcript report collector, and injects `[claw host]\nplatform: antigravity` plus the active workflow snapshot or project guidance via `injectSteps`.
- **CLI bridge (`scripts/claw-invoke.mjs`)**: Executed via Antigravity's native `run_command`. Owns `--host antigravity`, forwards the host-injected `ANTIGRAVITY_CONVERSATION_ID`, cleans foreign host session variables, and ensures the report collector is registered after project initialization.
- **Report collection (`scripts/report-collector.mjs` + `scripts/transcript-capture.mjs`)**: When a parent session's `plan done` emits an Antigravity `knowledgeDispatch`, `claw-invoke.mjs` best-effort stages the parent's filtered ordinary conversation snapshot into `.claw/runtime/antigravity-source-reports/` (readable inside the shared workspace by sandboxed subagents). `report-collector.mjs` reads `transcript_full.jsonl` (or `transcript.jsonl`) from `ANTIGRAVITY_APP_DATA_DIR` / `~/.gemini/{antigravity,antigravity-cli,antigravity-ide}` when directly readable, and falls back to the staged snapshot when cross-session sandbox boundaries block direct `brain/<parentId>` access.
- **Knowledge closeout (`agents/claw-knowledge-writer.md` + `send_message` / `invoke_subagent`)**: When a capturing root plan completes and returns v2 `knowledgeDispatch`, the lead agent reuses the session's existing `claw-knowledge-writer` subagent via `send_message` without checking whether it is busy (or launches one via `invoke_subagent` passing `Model` from `knowledgeDispatch.model`—configurable via `knowledgeWriter.model` / `knowledgeWriterByHost.antigravity.model`, defaulting to `"Gemini Helium (High)"` and falling back to `"flash_lite"`—if none exists yet) with the unchanged prompt.
- **Native UI projections**: Maps active plan tasks to Antigravity's `update_steps` checklist and `workflowGuidance.askUser` to `ask_question` as one-way projections while `.claw` remains canonical.

## Local Export and Install

```bash
npm run export:antigravity-plugin
npm run install:antigravity-plugin
```

The installer deploys a self-contained plugin bundle to `~/.gemini/config/plugins/claw-kit` (hot-discovered by Antigravity without restarting).
