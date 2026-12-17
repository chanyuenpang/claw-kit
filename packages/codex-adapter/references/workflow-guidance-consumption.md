# Codex workflowGuidance consumption

Use this note when Codex drives `claw` commands that return `workflowGuidance`.

## Core rule

Treat returned `workflowGuidance` as the only next-step contract. Run Codex plan mutations through the fixed code-mode driver in `skills/using-claw-kit/references/hosts/codex.md`.

## Fields to honor

### `askUser`

Use the supplied choices and ordering when the workflow needs a route decision.

### `commandHints`

Use these commands only as syntax and lookup aids for possible future mutations. They do not define the current next step or require immediate execution. Keep any command execution inside the fixed code-mode driver.

### Plan state and knowledge handoff

The CLI returns the current stage, next task, guidance and closeout state. Codex uses Claw plans without native Goal or progress tools. This holds even if the shared project enables Goal mode for another host.

After SessionStart or compaction, follow the recovered active plan without a ceremonial `plan sync`. Root completion unbinds the active plan. When the driver returns `knowledgeDispatch`, start the isolated knowledge worker immediately using the supplied prompt. SessionStart recovery of an active plan does not replay completed dispatches.

## Lifecycle interpretation

- `process.discussing`: analyze the request through the seeded planning task and configured planning skill; do not implement yet. A recommended `claw search` command is optional recall, not a required next step.
- `process.active`: execute one task at a time and keep plan status current.
- `process.wait`: stop execution until the user or dependency resumes it.
- task completion with an open plan: continue with the returned next task.
- all tasks done: write retrospective and key decisions, then run `claw plan done`.
- subplan done: canonical completion immediately restores the parent binding.
- root plan done: canonical completion immediately unbinds the session.

## Anti-patterns

- Do not run a plan mutation outside the fixed code-mode driver.
- Do not repeat a committed transition or replay a mutation with an unknown outcome.
- Do not continue executing after `process.wait` or `process.discussing` until the workflow resumes.
