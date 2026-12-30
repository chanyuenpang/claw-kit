import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const adapterRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(adapterRoot, "..", "..");
const cliBin = path.join(repoRoot, "packages", "cli", "dist", "bin.js");
const sessionStartScript = path.join(adapterRoot, "scripts", "session-start.mjs");
const bridgeScript = path.join(adapterRoot, "scripts", "claw-invoke.mjs");

function runHook(payload, env) {
  const result = spawnSync(process.execPath, [sessionStartScript], {
    cwd: adapterRoot,
    env,
    encoding: "utf8",
    input: JSON.stringify(payload),
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function runBridge(args, { cwd, env }) {
  return spawnSync(process.execPath, [bridgeScript, ...args], {
    cwd,
    env,
    encoding: "utf8",
  });
}

test("SessionStart, claw-invoke bridge, active recovery, and source knowledge materials work end-to-end", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claw-ag-e2e-"));
  const projectDir = path.join(tempRoot, "project");
  const appDataDir = path.join(tempRoot, "app-data");
  const sessionRuntimeDir = path.join(tempRoot, "sessions");
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(appDataDir, { recursive: true });

  const parentSession = "ag-parent-1111";
  const freshSession = "ag-fresh-2222";
  const writerSession = "ag-writer-3333";

  const baseEnv = {
    ...process.env,
    CLAW_BIN: cliBin,
    CLAW_SESSION_RUNTIME_DIR: sessionRuntimeDir,
    ANTIGRAVITY_APP_DATA_DIR: appDataDir,
    CODEX_THREAD_ID: "foreign-codex-thread-must-be-ignored",
  };

  try {
    // Initialize project first.
    const initRes = spawnSync(process.execPath, [cliBin, "init"], {
      cwd: projectDir,
      env: baseEnv,
      encoding: "utf8",
    });
    assert.equal(initRes.status, 0, initRes.stderr);

    // 1. Fresh SessionStart inside .claw project: emits host identity, bridge path, registers collector.
    const startOutput = runHook({ conversationId: parentSession, cwd: projectDir, workspacePaths: [projectDir] }, baseEnv);
    const startText = startOutput.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    assert.match(startText, /\[claw host\]\nplatform: antigravity/);
    assert.match(startText, /claw-invoke\.mjs/);
    assert.match(startText, /using-claw-kit/);
    assert.match(startText, /knowledgeDispatch\.model/);
    assert.match(startText, /Gemini Helium \(High\)/);
    assert.match(startText, /flash_lite/);
    assert.doesNotMatch(startText, /Claw workflow snapshot is recovered/);

    const collectorFile = path.join(projectDir, ".claw", "runtime", "report-collectors", "antigravity.json");
    assert.ok(fs.existsSync(collectorFile), "SessionStart should register antigravity report collector");

    // 2. Reject manual --host override on bridge.
    const denied = runBridge(["context", "--host", "codex"], {
      cwd: projectDir,
      env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: parentSession },
    });
    assert.equal(denied.status, 2);
    assert.equal(JSON.parse(denied.stderr).error.code, "ANTIGRAVITY_HOST_OVERRIDE_DENIED");

    // 3. Create plan and start it through bridge using ANTIGRAVITY_CONVERSATION_ID.
    const createRes = runBridge(["plan", "create", "Antigravity vertical slice"], {
      cwd: projectDir,
      env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: parentSession },
    });
    assert.equal(createRes.status, 0, createRes.stderr);
    const created = JSON.parse(createRes.stdout);
    assert.equal(created.ok, true);
    assert.equal(created.planStatus, "process.discussing");

    const startPlanRes = runBridge([
      "plan", "start",
      "--requirements", "Verify Antigravity vertical slice",
      "--add-task", "Implement adapter",
    ], {
      cwd: projectDir,
      env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: parentSession },
    });
    assert.equal(startPlanRes.status, 0, startPlanRes.stderr);
    const startedPlan = JSON.parse(startPlanRes.stdout);
    assert.equal(startedPlan.planStatus, "process.active");

    // 4. SessionStart recovers bound workflow for parentSession, NOT for a fresh session.
    const recoveredOutput = runHook({ conversationId: parentSession, cwd: projectDir }, baseEnv);
    const recoveredText = recoveredOutput.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    assert.match(recoveredText, /Claw workflow snapshot is recovered/);
    assert.match(recoveredText, /Antigravity vertical slice/);

    const freshOutput = runHook({ conversationId: freshSession, cwd: projectDir }, baseEnv);
    const freshText = freshOutput.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    assert.doesNotMatch(freshText, /Claw workflow snapshot is recovered/);

    // 5. Complete task and plan -> emits v2 knowledgeDispatch for antigravity.
    const taskDoneRes = runBridge(["task", "done", "--id", "2"], {
      cwd: projectDir,
      env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: parentSession },
    });
    assert.equal(taskDoneRes.status, 0, taskDoneRes.stderr);

    const planDoneRes = runBridge(["plan", "done", "--retrospective", "Completed vertical slice."], {
      cwd: projectDir,
      env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: parentSession },
    });
    assert.equal(planDoneRes.status, 0, planDoneRes.stderr);
    const closed = JSON.parse(planDoneRes.stdout);
    assert.equal(closed.knowledgeDispatch?.schemaVersion, 2);
    assert.equal(closed.knowledgeDispatch?.host, "antigravity");
    assert.equal(closed.knowledgeDispatch?.model, "Gemini Helium (High)");
    assert.equal(closed.knowledgeDispatch?.preferReuse, true);
    assert.match(closed.knowledgeDispatch?.leadInstruction ?? "", /send_message/);
    assert.match(closed.knowledgeDispatch?.leadInstruction ?? "", /knowledgeDispatch\.model/);
    assert.match(closed.knowledgeDispatch?.leadInstruction ?? "", /Gemini Helium \(High\)/);
    assert.match(closed.knowledgeDispatch?.leadInstruction ?? "", /flash_lite/);
    assert.match(closed.knowledgeDispatch?.leadInstruction ?? "", /Do not check whether it is busy/i);
    assert.equal(closed.knowledgeDispatch?.sourceSessionKey, parentSession);
    assert.match(closed.knowledgeDispatch?.prompt ?? "", /claw-invoke\.mjs/);

    // 6. Write parent transcript and let isolated writer session read knowledge materials.
    const logsDir = path.join(appDataDir, "brain", parentSession, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const planDoc = JSON.parse(fs.readFileSync(closed.knowledgeDispatch.sourcePlan, "utf8"));
    const midTime = new Date(Date.parse(planDoc.createdAt) + 1).toISOString();
    fs.writeFileSync(path.join(logsDir, "transcript_full.jsonl"), [
      JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(Date.parse(planDoc.createdAt) - 1000).toISOString(), content: "<USER_REQUEST>\nBuild vertical slice\n</USER_REQUEST>" }),
      JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", created_at: midTime, content: "Implemented and verified." }),
    ].join("\n") + "\n", "utf8");

    const materialsRes = runBridge([
      "knowledge", "materials",
      "--source-session-key", closed.knowledgeDispatch.sourceSessionKey,
      "--source-plan", closed.knowledgeDispatch.sourcePlan,
    ], {
      cwd: projectDir,
      env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: writerSession },
    });
    assert.equal(materialsRes.status, 0, materialsRes.stderr);
    const materials = JSON.parse(materialsRes.stdout);
    assert.equal(materials.ok, true);
    assert.equal(materials.conversationStatus, "available");
    assert.ok(fs.existsSync(materials.templatePath));
    assert.ok(fs.existsSync(materials.assignmentsPath));
    const reportLines = fs.readFileSync(materials.reportPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(reportLines[0].message, "Build vertical slice");

    // 7. Complete first auxiliary plan in writerSession, then reuse the same writerSession for a second sequential source plan.
    const aux1Create = runBridge([
      "plan", "create", "Knowledge 1",
      "--no-knowledge-capture",
      "--template-file", materials.templatePath,
    ], {
      cwd: projectDir,
      env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: writerSession },
    });
    assert.equal(aux1Create.status, 0, aux1Create.stderr);
    const aux1TaskDone = runBridge(["task", "done", "--id", "1"], {
      cwd: projectDir,
      env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: writerSession },
    });
    assert.equal(aux1TaskDone.status, 0, aux1TaskDone.stderr);
    const aux1Done = runBridge(["plan", "done", "--retrospective", "No edit needed for first plan."], {
      cwd: projectDir,
      env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: writerSession },
    });
    assert.equal(aux1Done.status, 0, aux1Done.stderr);
    assert.equal(JSON.parse(aux1Done.stdout).knowledgeDispatch, undefined);

    const create2Res = runBridge(["plan", "create", "Second sequential plan"], {
      cwd: projectDir,
      env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: parentSession },
    });
    assert.equal(create2Res.status, 0, create2Res.stderr);
    const start2Res = runBridge([
      "plan", "start",
      "--requirements", "Verify reused writer session handles a second sequential plan",
      "--add-task", "Finish second task",
    ], {
      cwd: projectDir,
      env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: parentSession },
    });
    assert.equal(start2Res.status, 0, start2Res.stderr);
    assert.equal(runBridge(["task", "done", "--id", "2"], {
      cwd: projectDir,
      env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: parentSession },
    }).status, 0);
    // Append a second plan's transcript BEFORE parent runs plan.done so claw-invoke.mjs stages it into .claw/runtime.
    fs.appendFileSync(path.join(logsDir, "transcript_full.jsonl"), [
      JSON.stringify({ step_index: 2, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(Date.now() - 500).toISOString(), content: "<USER_REQUEST>\nSecond plan user instruction\n</USER_REQUEST>" }),
      JSON.stringify({ step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(Date.now() - 100).toISOString(), content: "Second plan assistant reply." }),
    ].join("\n") + "\n", "utf8");
    // Override Antigravity finalizer model via personal project-override.json and verify pass-through.
    fs.writeFileSync(
      path.join(projectDir, ".claw", "project-override.json"),
      JSON.stringify({ knowledgeWriterByHost: { antigravity: { model: "pro" } } }, null, 2),
      "utf8",
    );
    const closed2Res = runBridge(["plan", "done", "--retrospective", "Completed second plan."], {
      cwd: projectDir,
      env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: parentSession },
    });
    assert.equal(closed2Res.status, 0, closed2Res.stderr);
    const closed2 = JSON.parse(closed2Res.stdout);
    assert.equal(closed2.knowledgeDispatch?.preferReuse, true);
    assert.equal(closed2.knowledgeDispatch?.model, "pro");

    // Run writer knowledge materials with an isolated appDataDir that has NO access to parentSession's brain/ logs.
    const isolatedWriterAppData = path.join(tempRoot, "writer-app-data");
    fs.mkdirSync(isolatedWriterAppData, { recursive: true });
    const materials2Res = runBridge([
      "knowledge", "materials",
      "--source-session-key", closed2.knowledgeDispatch.sourceSessionKey,
      "--source-plan", closed2.knowledgeDispatch.sourcePlan,
    ], {
      cwd: projectDir,
      env: { ...baseEnv, ANTIGRAVITY_APP_DATA_DIR: isolatedWriterAppData, ANTIGRAVITY_CONVERSATION_ID: writerSession },
    });
    assert.equal(materials2Res.status, 0, materials2Res.stderr);
    const materials2 = JSON.parse(materials2Res.stdout);
    assert.equal(materials2.ok, true);
    assert.equal(materials2.conversationStatus, "available");
    const report2Lines = fs.readFileSync(materials2.reportPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(report2Lines.some((entry) => entry.role === "user" && entry.message === "Second plan user instruction"));
    assert.notEqual(materials2.templatePath, materials.templatePath);
    const aux2Create = runBridge([
      "plan", "create", "Knowledge 2",
      "--no-knowledge-capture",
      "--template-file", materials2.templatePath,
    ], {
      cwd: projectDir,
      env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: writerSession },
    });
    assert.equal(aux2Create.status, 0, aux2Create.stderr);
    assert.equal(runBridge(["task", "done", "--id", "1"], {
      cwd: projectDir,
      env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: writerSession },
    }).status, 0);
    const aux2Done = runBridge(["plan", "done", "--retrospective", "No edit needed for second plan."], {
      cwd: projectDir,
      env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: writerSession },
    });
    assert.equal(aux2Done.status, 0, aux2Done.stderr);
    assert.equal(JSON.parse(aux2Done.stdout).knowledgeDispatch, undefined);
  } finally {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch { /* Best-effort temp cleanup on Windows when a detached maintenance worker exits asynchronously. */ }
  }
});

test("SessionStart fails open with host identity when claw CLI is missing", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claw-ag-missing-cli-"));
  try {
    const out = runHook(
      { conversationId: "missing-cli-session", cwd: tempRoot },
      { ...process.env, CLAW_BIN: path.join(tempRoot, "does-not-exist-claw") },
    );
    const text = out.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    assert.match(text, /\[claw host\]\nplatform: antigravity/);
    assert.match(text, /not found on PATH/i);
  } finally {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch { /* Best-effort temp cleanup on Windows when a detached maintenance worker exits asynchronously. */ }
  }
});

test("claw-knowledge-writer agent explicitly declares shell and file-edit tools and flash_lite fallback model", () => {
  const agentDoc = fs.readFileSync(path.join(adapterRoot, "agents", "claw-knowledge-writer.md"), "utf8");
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(agentDoc)?.[1] ?? "";
  assert.match(frontmatter, /^model:\s*flash_lite\b/m, "claw-knowledge-writer.md must default frontmatter model to flash_lite");
  for (const tool of ["read_file", "edit_file", "write_file", "run_command"]) {
    assert.match(frontmatter, new RegExp(`-\\s+${tool}\\b`), `claw-knowledge-writer.md must grant ${tool}`);
  }
});
