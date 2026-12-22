import {
  test,
  after,
  assert,
  fs,
  os,
  path,
  spawn,
  spawnSync,
  fileURLToPath,
  shouldRunKnowledgeHook,
  opencodeKnowledgeFinalizerEnvironment,
  parseOpencodeRunOutput,
  resolveInvocationHost,
  withoutInvocationHost,
  CODEX_SDK_VERSION,
  resolveSessionWorkflowContext,
  tryEndKnowledgePlan,
  type JsonRecord,
  thisDir,
  cliPackageVersion,
  temporaryDirectories,
  createTemporaryDirectory,
  createFixture,
  localDateDirectory,
  taskDirectory,
  taskFile,
  taskFinalizerJobsDirectory,
  createPlanLikeTemplate,
  ISOLATED_ENV_KEYS,
  buildSpawnEnv,
  runClaw,
  runClawExpectFailure,
  runClawRaw,
  runGit,
  runClawHook,
  waitForCompletionRefreshStatus,
  waitForCondition,
  getLatestCompletionRefreshStatusFile,
  getCompletionRefreshStatusFiles,
  waitForLatestCompletionRefreshStatus,
  createGitnexusShim,
  createNpmShim,
  createClawUpdateNpmShim,
} from "./cli-test-support.js";


test("cli search accepts a positional query for project recall", () => {
  const root = createFixture("search-positional-query");
  const env = {
    CLAW_EMBEDDING_MOCK: "1",
  };

  runClaw(
    [
      "init",
      "--name",
      "Search Positional Query",
      "--ext-path",
      "docs/",
    ],
    root,
    env,
  );
  fs.mkdirSync(path.join(root, "docs"), { recursive: true });
  fs.writeFileSync(path.join(root, "docs", "guide.md"), "external alpha doc\n", "utf-8");
  fs.writeFileSync(
    path.join(root, ".claw", "project.json"),
    JSON.stringify(
      {
        version: cliPackageVersion,
        id: "search-positional-query",
        name: "Search Positional Query",
        maxTasksToKeep: 99,
        goalMode: true,
        truthDispatch: "per_task",
        contextPaths: [],
        memory: {
          enabled: true,
          externalDocPaths: ["docs/"],
          embedding: {
            enabled: true,
            provider: "local",
            model: "Snowflake/snowflake-arctic-embed-xs",
            local: {
              modelCacheDir: path.join(root, ".model-cache"),
            },
          },
        },
        gitnexus: false,
      },
      null,
      2,
    ),
    "utf-8",
  );
  runClaw(["search", "index", "--refresh"], root, env);

  const searchResult = runClaw(["search", "alpha"], root, env);
  assert.equal(searchResult.command, "search");
  assert.equal(searchResult.scope, "project");
  assert.ok(Array.isArray(searchResult.results));
});

test("cli search accepts --json as a compatibility no-op", () => {
  const root = createFixture("search-json-compatibility");
  const env = {
    CLAW_EMBEDDING_MOCK: "1",
  };

  runClaw(["init", "--name", "Search JSON Compatibility"], root, env);
  fs.writeFileSync(path.join(root, ".claw", "truth", "project.md"), "alpha project notes\n", "utf-8");
  runClaw(["search", "index", "--refresh", "--json"], root, env);

  const searchResult = runClaw(["search", "alpha", "--json"], root, env);
  assert.equal(searchResult.command, "search");
  assert.equal(searchResult.scope, "project");
  assert.ok(Array.isArray(searchResult.results));
});

test("cli search unknown arguments include self-repair guidance", () => {
  const root = createFixture("search-unknown-argument-guidance");
  const result = runClawExpectFailure(["search", "--query", "alpha", "--bogus"], root);
  const payload = result.error as JsonRecord;
  const details = payload.details as JsonRecord;

  assert.equal(payload.code, "PROJECT_CONFIG_INVALID");
  assert.equal(details.command, "search");
  assert.match(String(details.usage), /--query <text>/);
  assert.deepEqual(details.supportedOptions, ["--query <text>", "--dir <dir>", "--limit <n>", "--json"]);
  assert.equal(details.recommendedCommand, 'claw search --query "<topic>" --limit 10');
  assert.equal(details.helpCommand, "claw search --help");
  assert.deepEqual(details.unknownOptions, ["--bogus"]);
});

test("cli search --dir temporarily searches another project without changing cwd", () => {
  const sourceRoot = createFixture("search-dir-source");
  const targetRoot = createFixture("search-dir-target");
  const env = {
    CLAW_EMBEDDING_MOCK: "1",
  };

  runClaw(["init", "--name", "Search Dir Source", "--planning", "false"], sourceRoot, env);
  runClaw(["init", "--name", "Search Dir Target", "--ext-path", "docs/"], targetRoot, env);
  fs.mkdirSync(path.join(targetRoot, "docs"), { recursive: true });
  fs.writeFileSync(path.join(targetRoot, "docs", "guide.md"), "cross-domain recall marker\n", "utf-8");
  const targetConfigPath = path.join(targetRoot, ".claw", "project.json");
  const targetConfig = JSON.parse(fs.readFileSync(targetConfigPath, "utf8"));
  targetConfig.memory.embedding.enabled = true;
  fs.writeFileSync(targetConfigPath, JSON.stringify(targetConfig));
  runClaw(["search", "index", "--refresh"], targetRoot, env);

  const searchResult = runClaw(
    ["search", "cross-domain", "--dir", targetRoot],
    sourceRoot,
    env,
  );

  assert.equal(searchResult.command, "search");
  assert.equal(searchResult.scope, "project");
  assert.equal(
    path.resolve(String(searchResult.storePath)),
    path.resolve(targetRoot, ".claw", "memory.sqlite"),
  );
  assert.ok((searchResult.results as JsonRecord[]).some(
    (entry) => String(entry.sourcePath).endsWith(path.join("docs", "guide.md")),
  ));
});

test("cli search without a query returns a directly executable command hint", () => {
  const root = createFixture("search-missing-query-guidance");
  const result = runClawExpectFailure(["search"], root);
  const payload = result.error as JsonRecord;
  const details = payload.details as JsonRecord;

  assert.equal(payload.code, "PROJECT_CONFIG_INVALID");
  assert.match(String(payload.message), /claw search --query "<topic>"/);
  assert.equal(details.recommendedCommand, 'claw search --query "<topic>"');
});

test("cli search reuses one persistent embedding session across commands", { concurrency: false }, async () => {
  const root = createFixture("search-persistent-worker");
  const runtimeDir = path.join(root, "daemon-runtime");
  const eventLog = path.join(runtimeDir, "events.jsonl");
  const env = {
    CLAW_EMBEDDING_DAEMON_RUNTIME_DIR: runtimeDir,
    CLAW_EMBEDDING_DAEMON_TEST_MOCK: "1",
    CLAW_EMBEDDING_DAEMON_IDLE_TTL_MS: "5000",
    CLAW_EMBEDDING_DAEMON_EVENT_LOG: eventLog,
  };
  runClaw(["init", "--name", "Search Persistent Worker", "--ext-path", "docs/"], root, env);
  fs.mkdirSync(path.join(root, "docs"), { recursive: true });
  fs.writeFileSync(path.join(root, "docs", "guide.md"), "persistent worker reference document\n", "utf-8");
  fs.writeFileSync(
    path.join(root, ".claw", "project.json"),
    JSON.stringify({
      version: cliPackageVersion,
      id: "search-persistent-worker",
      name: "Search Persistent Worker",
      maxTasksToKeep: 99,
      goalMode: true,
      truthDispatch: "per_task",
      contextPaths: [],
      memory: {
        enabled: true,
        externalDocPaths: ["docs/"],
        embedding: {
          enabled: true,
          provider: "local",
          model: "Snowflake/snowflake-arctic-embed-xs",
          local: { modelCacheDir: path.join(root, ".model-cache"), device: "cpu" },
        },
      },
      gitnexus: false,
    }, null, 2),
    "utf-8",
  );

  runClaw(["search", "index", "--refresh"], root, env);
  const first = runClaw(["search", "--query", "first unrelated semantic lookup"], root, env);
  const second = runClaw(["search", "--query", "second distinct semantic lookup"], root, env);
  assert.ok(Array.isArray(first.results));
  assert.ok(Array.isArray(second.results));
  assert.equal((first.telemetry as JsonRecord).embeddingRuntime, "persistent_daemon");
  assert.equal((second.telemetry as JsonRecord).embeddingRuntime, "persistent_daemon");
  assert.equal((first.telemetry as JsonRecord).queryEmbedding, "generated");
  fs.writeFileSync(path.join(root, ".claw", "project-override.json"), JSON.stringify({ memory: { embedding: { enabled: false } } }));
  const disabled = runClaw(["search", "--query", "third semantic lookup after disabling"], root, env);
  assert.equal(disabled.mode, "discovery");
  assert.equal(disabled.unavailable, undefined);
  assert.equal((disabled.telemetry as JsonRecord).queryEmbedding, "skipped");
  assert.ok(((disabled.discovery as JsonRecord).locations as JsonRecord[]).some((entry) => entry.path === path.join(root, "docs")));

  const statePath = path.join(runtimeDir, "state.json");
  await waitForCondition(() => !fs.existsSync(statePath), 8000);
  const events = fs.readFileSync(eventLog, "utf-8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { event: string; pid: number });
  assert.equal(events.filter((event) => event.event === "daemon.started").length, 1);
  assert.equal(events.filter((event) => event.event === "session.created").length, 1);
  assert.equal(events.filter((event) => event.event === "request.completed").length, 3);
  assert.equal(new Set(events.map((event) => event.pid)).size, 1);
});

test("cli search reuses the reader but refreshes Bekko documents and honors each query's device", () => {
  const root = createFixture("search-bekko-refresh");
  const runtimeDir = path.join(root, "daemon-runtime");
  const eventLog = path.join(runtimeDir, "events.jsonl");
  const env = {
    CLAW_EMBEDDING_DAEMON_RUNTIME_DIR: runtimeDir,
    CLAW_EMBEDDING_DAEMON_TEST_MOCK: "1",
    CLAW_EMBEDDING_DAEMON_EVENT_LOG: eventLog,
    CLAW_EMBEDDING_DAEMON_IDLE_TTL_MS: "5000",
    CLAW_SEARCH_DAEMON_IDLE_TTL_MS: "5000",
    CLAW_SEARCH_PERSISTENT_READER: "1",
    CLAW_EMBEDDING_PERSISTENT_WORKER: "1",
    CLAW_EMBEDDING_DEVICE: "",
    CLAW_EMBEDDING_LOCAL_DEVICE: "",
    CLAW_EMBEDDING_MOCK: "0",
  };
  runClaw(["init", "--name", "Search Bekko Refresh"], root, env);
  const override = path.join(root, ".claw", "project-override.json");
  const truth = path.join(root, ".claw", "truth");
  const oldDoc = path.join(truth, "old.md");
  fs.writeFileSync(oldDoc, "旧港渡口只在白天通航");
  // Keep index generation out of the query daemon's device log.
  const refresh = () => runClaw(["search", "index", "--refresh"], root, { ...env, CLAW_EMBEDDING_MOCK: "1" });
  fs.writeFileSync(override, JSON.stringify({ memory: { embedding: { enabled: true, model: "jinaai/jina-embeddings-v2-base-zh" } } }));
  assert.equal((refresh().vectorIndex as JsonRecord).dimensions, 768);
  fs.writeFileSync(override, JSON.stringify({ memory: { embedding: { enabled: true } } }));
  const index = refresh().vectorIndex as JsonRecord;
  assert.equal(index.model, "hotchpotch/bekko-embedding-v1-a8m");
  assert.equal(index.dimensions, 384);

  const first = runClaw(["search", "--query", "夜间怎么乘船过河"], root, { ...env, CLAW_EMBEDDING_LOCAL_DEVICE: "dml" });
  assert.match(String((first.results as JsonRecord[])[0].snippet), /旧港渡口/);
  const readerId = () => JSON.parse(fs.readFileSync(path.join(runtimeDir, "search-reader", "state.json"), "utf8")).instanceId;
  const initialReader = readerId();
  fs.unlinkSync(oldDoc);
  fs.writeFileSync(path.join(truth, "new.md"), "西岸码头全天开放");
  // The document transaction commits before the embedding worker runs.
  runClawExpectFailure(["search", "index", "--refresh"], root, {
    ...env, CLAW_EMBEDDING_MOCK: "1", CLAW_EMBEDDING_WORKER_TIMEOUT_MS: "1",
  });
  const interrupted = runClaw(["search", "--query", "夜间怎么乘船过河"], root, env);
  assert.deepEqual(interrupted.results, []);
  refresh();
  const second = runClaw(["search", "--query", "旧港渡口停航后去哪里乘船"], root, env);
  assert.equal(readerId(), initialReader);
  const results = second.results as JsonRecord[];
  assert.equal(results.length, 1);
  assert.match(String(results[0].snippet), /西岸码头/);
  const events = fs.readFileSync(eventLog, "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.deepEqual(events.filter(e => e.event === "session.created").map(e => e.requestedDevice), ["dml", "cpu"]);
});

test("cli search rejects task-local scope flags", () => {
  const root = createFixture("search-project-only");
  runClaw(["init", "--name", "Search Project Only"], root);

  const error = runClawExpectFailure(["search", "--query", "alpha", "--task", "demo-task"], root);
  const payload = error.error as JsonRecord;
  assert.equal(payload.code, "PROJECT_CONFIG_INVALID");
  assert.match(String(payload.message), /project-scoped only/i);
});

test("cli search defaults to successful document discovery without a vector index", () => {
  const root = createFixture("search-requires-vectors");
  runClaw(["init", "--name", "Search Requires Vectors"], root);

  const result = runClaw(["search", "--query", "alpha"], root);
  assert.deepEqual(result.results, []);
  assert.equal(result.ok, true);
  assert.equal(result.mode, "discovery");
  assert.equal(result.unavailable, undefined);
  const discovery = result.discovery as JsonRecord;
  assert.ok((discovery.locations as JsonRecord[]).some((entry) => entry.path === path.join(root, ".claw", "truth")));
  assert.match(String(discovery.nextStep), /native file\/text search/i);
  assert.equal(fs.existsSync(path.join(root, ".claw", "memory.sqlite")), false);
});

test("cli search index refresh returns project index metadata and embedding config", () => {
  const root = createFixture("search-index-refresh");
  fs.mkdirSync(path.join(root, ".claw", "truth"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".claw", "project.json"),
    JSON.stringify(
      {
        version: cliPackageVersion,
        id: "search-index-refresh",
        name: "Search Index Refresh",
        maxTasksToKeep: 99,
        goalMode: true,
        truthDispatch: "per_task",
        externalTruthSkill: null,
        externalAdrSkill: null,
        contextPaths: [],
        memory: {
          enabled: true,
          externalDocPaths: [],
          embedding: {
            enabled: true,
            provider: "openai",
            model: "text-embedding-3-small",
            remote: {
              apiKeyEnvVar: "OPENAI_API_KEY",
            },
          },
        },
        gitnexus: false,
      },
      null,
      2,
    ),
    "utf-8",
  );
  fs.writeFileSync(path.join(root, ".claw", "truth", "project.md"), "project alpha memory\n", "utf-8");
  fs.writeFileSync(path.join(root, ".claw", "truth", "shared.md"), "shared beta truth\n", "utf-8");

  const result = runClaw(["search", "index", "--refresh"], root);

  assert.equal(result.command, "search.index.refresh");
  assert.equal(result.scope, "project");
  assert.ok(Number(result.indexedCount) >= 2);
  assert.deepEqual(result.embedding, {
    provider: "openai",
    model: "text-embedding-3-small",
    remote: {
      apiKeyEnvVar: "OPENAI_API_KEY",
    },
    outputDimensionality: 768,
  });
});

test("cli search index refresh returns local vector index metadata and only indexes markdown memory paths", () => {
  const root = createFixture("search-index-refresh-local");
  fs.mkdirSync(path.join(root, ".claw", "truth"), { recursive: true });
  fs.mkdirSync(path.join(root, "docs"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".claw", "project.json"),
    JSON.stringify(
      {
        version: cliPackageVersion,
        id: "search-index-refresh-local",
        name: "Search Index Refresh Local",
        maxTasksToKeep: 99,
        goalMode: true,
        truthDispatch: "per_task",
        externalTruthSkill: null,
        externalAdrSkill: null,
        contextPaths: [],
        memory: {
          enabled: true,
          externalDocPaths: ["docs/"],
          embedding: {
            enabled: true,
            provider: "local",
            model: "Snowflake/snowflake-arctic-embed-xs",
            local: {
              modelCacheDir: path.join(root, ".model-cache"),
            },
          },
        },
        gitnexus: false,
      },
      null,
      2,
    ),
    "utf-8",
  );
  fs.writeFileSync(path.join(root, ".claw", "truth", "project.md"), "project alpha memory\n", "utf-8");
  fs.writeFileSync(path.join(root, ".claw", "truth", "shared.md"), "shared beta truth\n", "utf-8");
  fs.writeFileSync(path.join(root, "docs", "guide.md"), "gamma markdown doc\n", "utf-8");
  fs.writeFileSync(path.join(root, "docs", "notes.txt"), "should stay unindexed\n", "utf-8");

  const result = runClaw(["search", "index", "--refresh"], root, {
    CLAW_EMBEDDING_MOCK: "1",
  });

  assert.equal(result.command, "search.index.refresh");
  assert.equal(result.scope, "project");
  assert.deepEqual(result.embedding, {
    provider: "local",
    model: "Snowflake/snowflake-arctic-embed-xs",
    local: {
      modelCacheDir: path.join(root, ".model-cache"),
    },
    outputDimensionality: 384,
  });
  assert.deepEqual(result.vectorIndex, {
    enabled: true,
    provider: "local",
    model: "Snowflake/snowflake-arctic-embed-xs",
    dimensions: 384,
    chunkCount: 3,
  });
  assert.equal((result.sources as string[]).some((item) => item.endsWith(path.join("docs", "notes.txt"))), false);
});
