import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { stageParentConversationSnapshot } from "../scripts/transcript-capture.mjs";

const collectorScript = fileURLToPath(new URL("../scripts/report-collector.mjs", import.meta.url));

test("collector extracts ordinary Antigravity conversation and respects plan boundaries", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "claw-ag-collector-"));
  try {
    const sessionId = "ag-parent-session";
    const planPath = path.join(root, "task", "plan.json");
    const report = path.join(root, "staging-report.jsonl");
    const logsDir = path.join(root, "brain", sessionId, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });

    const records = [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-03T19:00:00Z", content: "<USER_REQUEST>\nOld unrelated question\n</USER_REQUEST>" },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-03T19:00:05Z", content: "Old unrelated answer" },
      { step_index: 2, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-03T19:00:30Z", content: "<USER_REQUEST>\nBuild Antigravity adapter\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>" },
      { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-03T19:00:40Z", thinking: "internal reasoning", tool_calls: [{ name: "read_file" }] },
      { step_index: 4, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-03T19:00:45Z", content: "Starting plan creation now." },
      { step_index: 5, source: "SYSTEM_SDK", type: "SYSTEM_MESSAGE", status: "DONE", created_at: "2026-12-03T19:01:05Z", content: "Hidden system prompt" },
      { step_index: 6, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-03T19:01:10Z", content: "<USER_REQUEST>\nUse invoke_subagent and run_command\n</USER_REQUEST>" },
      { step_index: 7, source: "MODEL", type: "GENERIC", status: "DONE", created_at: "2026-12-03T19:01:15Z", content: "Command exited with code 0.\n" + JSON.stringify({ ok: true, command: "task.done", planPath }) },
      { step_index: 8, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-03T19:01:20Z", content: "Verified adapter implementation and tests." },
      { step_index: 9, source: "MODEL", type: "GENERIC", status: "DONE", created_at: "2026-12-03T19:01:40Z", content: "Command exited with code 0.\n" + JSON.stringify({ ok: true, command: "plan.create", planPath: path.join(root, "next", "plan.json") }) },
      { step_index: 10, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-03T19:01:45Z", content: "Belongs to next plan" },
      { step_index: 11, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-03T19:03:00Z", content: "After endedAt boundary" },
    ];

    fs.writeFileSync(path.join(logsDir, "transcript_full.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    fs.writeFileSync(path.join(logsDir, "transcript.jsonl"), "{\"type\":\"USER_INPUT\",\"created_at\":\"2026-12-03T19:01:10Z\",\"content\":\"truncated fallback\"}\n", "utf8");

    const result = spawnSync(process.execPath, [collectorScript], {
      env: { ...process.env, ANTIGRAVITY_APP_DATA_DIR: root },
      encoding: "utf8",
      input: JSON.stringify({
        host: "antigravity",
        sessionId,
        planPath,
        stagingReportPath: report,
        startedAt: "2026-12-03T19:01:00Z",
        endedAt: "2026-12-03T19:02:00Z",
      }),
    });

    assert.equal(result.status, 0, result.stderr);
    const events = fs.readFileSync(report, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(events.map(({ role, message }) => [role, message]), [
      ["user", "Build Antigravity adapter"],
      ["assistant", "Starting plan creation now."],
      ["user", "Use invoke_subagent and run_command"],
      ["assistant", "Verified adapter implementation and tests."],
    ]);
    assert.ok(events.every((event) => typeof event.turnId === "string" && event.turnId.startsWith("step:")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("collector returns structured error codes for invalid host, traversal/missing session, and bad boundary", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "claw-ag-collector-err-"));
  try {
    const badHost = spawnSync(process.execPath, [collectorScript], {
      env: { ...process.env, ANTIGRAVITY_APP_DATA_DIR: root },
      encoding: "utf8",
      input: JSON.stringify({ host: "codex", sessionId: "s1", stagingReportPath: path.join(root, "r1") }),
    });
    assert.equal(badHost.status, 2);
    assert.equal(JSON.parse(badHost.stderr).error.code, "ANTIGRAVITY_SOURCE_REQUEST_INVALID");

    const traversal = spawnSync(process.execPath, [collectorScript], {
      env: { ...process.env, ANTIGRAVITY_APP_DATA_DIR: root },
      encoding: "utf8",
      input: JSON.stringify({ host: "antigravity", sessionId: "../escape", stagingReportPath: path.join(root, "r2"), endedAt: "2026-12-03T19:02:00Z" }),
    });
    assert.equal(traversal.status, 3);
    assert.equal(JSON.parse(traversal.stderr).error.code, "ANTIGRAVITY_SOURCE_SESSION_UNAVAILABLE");

    const logsDir = path.join(root, "brain", "valid-session", ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(path.join(logsDir, "transcript.jsonl"), "", "utf8");
    const badBoundary = spawnSync(process.execPath, [collectorScript], {
      env: { ...process.env, ANTIGRAVITY_APP_DATA_DIR: root },
      encoding: "utf8",
      input: JSON.stringify({ host: "antigravity", sessionId: "valid-session", stagingReportPath: path.join(root, "r3"), startedAt: "2026-12-03T19:05:00Z", endedAt: "2026-12-03T19:02:00Z" }),
    });
    assert.equal(badBoundary.status, 4);
    assert.equal(JSON.parse(badBoundary.stderr).error.code, "ANTIGRAVITY_SOURCE_BOUNDARY_UNAVAILABLE");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("collector falls back to parent-staged snapshot when direct transcript is inaccessible in subagent sandbox", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "claw-ag-staged-"));
  const parentAppData = path.join(root, "parent-app-data");
  const subagentAppData = path.join(root, "subagent-app-data");
  const projectRoot = path.join(root, "project");
  fs.mkdirSync(subagentAppData, { recursive: true });
  try {
    const sessionId = "ag-parent-sandboxed";
    const planPath = path.join(projectRoot, ".claw", "tasks", "2026-12-08", "demo", "plan.json");
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    fs.writeFileSync(planPath, JSON.stringify({
      title: "Demo",
      createdAt: "2026-12-08T00:01:00Z",
      completedAt: "2026-12-08T00:02:00Z",
    }), "utf8");

    const logsDir = path.join(parentAppData, "brain", sessionId, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(path.join(logsDir, "transcript_full.jsonl"), [
      JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: "2026-12-08T00:00:45Z", content: "<USER_REQUEST>\nFix sandbox transcript capture\n</USER_REQUEST>" }),
      JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", created_at: "2026-12-08T00:01:30Z", content: "Staged snapshot in workspace." }),
    ].join("\n") + "\n", "utf8");

    const staged = stageParentConversationSnapshot({
      projectRoot,
      sessionId,
      planPath,
      env: { ...process.env, ANTIGRAVITY_APP_DATA_DIR: parentAppData },
    });
    assert.equal(staged, true);

    const report = path.join(root, "subagent-report.jsonl");
    const result = spawnSync(process.execPath, [collectorScript], {
      env: { ...process.env, ANTIGRAVITY_APP_DATA_DIR: subagentAppData },
      encoding: "utf8",
      input: JSON.stringify({
        host: "antigravity",
        sessionId,
        projectRoot,
        planPath,
        stagingReportPath: report,
        startedAt: "2026-12-08T00:01:00Z",
        endedAt: "2026-12-08T00:02:00Z",
      }),
    });
    assert.equal(result.status, 0, result.stderr);
    const events = fs.readFileSync(report, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(events.map(({ role, message }) => [role, message]), [
      ["user", "Fix sandbox transcript capture"],
      ["assistant", "Staged snapshot in workspace."],
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
