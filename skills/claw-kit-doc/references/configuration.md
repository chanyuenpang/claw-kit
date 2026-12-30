# claw-kit project configuration

## Configuration ownership

- Team configuration lives in `.claw/project.json`. Commit it when the project
  should share the behavior.
- Personal configuration lives in `.claw/project-override.json`. It is a local,
  gitignored overlay and must not be treated as a second canonical file.

Ask which scope the user wants before editing when the consequence matters.
The personal file deep-merges over the team file: nested objects merge, arrays
replace inherited arrays, and explicit `null` is a real override value.

## Canonical fields

Simple project toggles use flat fields:

```json
{
  "planning": true,
  "autoUpdate": true,
  "externalPlanningSkill": null,
  "goalMode": true,
  "gitnexus": false
}
```

Structured settings remain nested:

```json
{
  "knowledgeWriter": {
    "externalSkills": [],
    "model": null,
    "reasoningEffort": "medium",
    "datedSectionsToKeep": 6
  },
  "knowledgeWriterByHost": {
    "codex": { "model": "gpt-6.1-terra", "reasoningEffort": "high" },
    "antigravity": { "model": "Gemini Helium (High)" }
  },
  "memory": {
    "autoUpdate": true,
    "externalDocPaths": ["docs/"],
    "embedding": {
      "enabled": false,
      "provider": "local",
      "model": "hotchpotch/bekko-embedding-v1-a8m",
      "outputDimensionality": 384
    }
  }
}
```

Supported project surfaces include:

- `version`, `id`, `name`, and `maxTasksToKeep`;
- `planning`, `externalPlanningSkill`, `goalMode`, and `autoUpdate`;
- `defaultPlanTemplate` and project template variables under `var`;
- `contextPaths` and `gitnexus`;
- `memory.enabled`, `memory.autoUpdate`, `memory.externalDocPaths`, and
  `memory.embedding` (including `memory.embedding.enabled`);
- `knowledgeWriter.externalSkills`, `model`,
  `reasoningEffort`, and `datedSectionsToKeep`;
- `knowledgeWriterByHost` per-host field overrides (see below).

`memory.autoUpdate` defaults to `true` and applies only when
`memory.externalDocPaths` is non-empty. It governs existing external documents
after the selected Truth/ADR writer assignments; it is distinct from the
top-level `autoUpdate` version-guidance toggle.

`knowledgeWriter.externalSkills` replaces the built-in writer assignment when
non-empty. Each host owns one fixed execution flow: Codex/Cindy/DSH native finalizer, OpenCode idle capture and adapter writer, standard direct agent-memory prepare/complete.

`knowledgeWriterByHost` overrides the base `knowledgeWriter` per integration
host (`codex`, `opencode`, `cindy`, `dsh`, `antigravity`, `standard`) with field-level
merging. The Codex finalizer defaults to `gpt-6.1-terra` with `high` effort,
and the Antigravity finalizer defaults to `Gemini Helium (High)` (falling back
to `flash_lite` when unavailable). For existing projects Codex treats the shared
`null` model and `medium` effort as defaults, independently, and Antigravity
treats a shared `null` model as its default. Set `knowledgeWriterByHost.codex.model`
or `knowledgeWriterByHost.antigravity.model` to override the finalizer model (or
to `null` to omit the override and let the host/agent default apply), or set
`knowledgeWriterByHost.codex.reasoningEffort` to `medium` to request that effort
explicitly. Other hosts keep their shared settings.

`version` is the project's expected claw protocol version. `claw context`
aligns an older project version upward and reports when the installed CLI lags
a newer project. `maxTasksToKeep` defaults to 9 archived tasks.

`planning` defaults to `true`. `defaultPlanTemplate` selects a project-owned
template only when the command does not provide an explicit template.
Project-defined template values belong under `var`; do not add unknown
top-level fields.

`memory.embedding.enabled` defaults to `false`; only explicit `true` enables
embedding. This also applies to existing provider/model configurations after
upgrade: opt in explicitly to retain semantic search. Disabling embedding keeps
finalization, Truth/ADR writing, and external document updates enabled under their
existing controls. It skips model warmup, vector generation and index refresh;
existing vector databases and model caches are left untouched.

With embedding disabled, `claw search` succeeds in `discovery` mode and returns
absolute Truth (including ADR) and configured external document locations for
native file/text search, including existence and file/directory information.
It does not report unavailable or require an index refresh. `memory.enabled` is
still a separate overall memory control; do not disable it just to avoid embedding.

The default local embedding model is
`hotchpotch/bekko-embedding-v1-a8m` with 384 output dimensions. Projects that
explicitly select `jinaai/jina-embeddings-v2-base-zh` retain 768 dimensions by
default. To migrate, change the model and any explicit output dimensionality
together, then run `claw search index --refresh` until `pendingFileCount` is zero.
Automatic local queries use CPU. On Windows, indexing tries DirectML first
and falls back to CPU. An explicit `memory.embedding.local.device` applies to both.

## Safe editing flow

1. Decide team versus personal scope.
2. Read the current target file and preserve unrelated fields.
3. Apply only the requested change using valid two-space JSON.
4. Run `claw check` after changing `.claw/project.json`.
5. Never commit `.claw/project-override.json` or invent a new field when a
   canonical field already covers the behavior.
