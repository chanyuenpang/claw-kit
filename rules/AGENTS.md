# claw-kit Antigravity Route

When the `claw-kit` Antigravity plugin is enabled in a `.claw` project (or when a `[claw host]` startup block declares `platform: antigravity`), load `using-claw-kit` and follow its Antigravity host reference (`references/hosts/antigravity.md`):

- Run workflow and knowledge commands through `run_command` via the adapter bridge (`node "<pluginRoot>/scripts/claw-invoke.mjs" <args...>`) shown in the `[claw host]` startup block. Do not pass `--host` manually or invent session IDs; the bridge forwards `ANTIGRAVITY_CONVERSATION_ID`.
- Keep `update_steps` aligned as a one-way progress projection of the active `.claw` plan, and map structured `askUser` choices to `ask_question`. Never treat UI state as canonical.
- When a terminal plan returns `knowledgeDispatch`, reuse the session's existing `claw-knowledge-writer` subagent via `send_message` with the unchanged prompt (without checking whether it is busy), or launch one via `invoke_subagent` (passing `Model: knowledgeDispatch.model` when set and listed in `invoke_subagent`'s `Model` choices; otherwise defaulting to `"Gemini Helium (High)"`, falling back to `"flash_lite"`) if none exists yet, then end the lead response without waiting for the writer.
