import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";

const repo = "chanyuenpang/claw-kit";
const api = "repos/" + repo;
const gh = (...args) => execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();

// The existing candidate owner verifies the trial, source and hashes first.
// Uploading a draft is reversible. Dispatching a publish is not.
export function stageNpmPackage({ directory, candidate, pkg }, run = gh) {
  const file = path.basename(pkg.file);
  const tag = "npm-stage-" + file + "-" + randomUUID();
  run("release", "create", tag, path.join(directory, "artifacts", pkg.file), "--repo", repo,
    "--draft", "--target", "main", "--title", "Staging " + file, "--notes", candidate.sourceRevision);
  const draft = JSON.parse(run("release", "view", tag, "--repo", repo, "--json", "databaseId,isDraft,assets"));
  const sha256 = candidate.files[pkg.file];
  if (!draft.isDraft || !Number.isSafeInteger(draft.databaseId) || draft.assets.length !== 1
      || draft.assets[0].name !== file || draft.assets[0].digest !== "sha256:" + sha256) {
    throw new Error("Staging draft or tarball digest mismatch: " + tag);
  }
  return {
    publish() {
      const job = JSON.parse(run("api", api + "/actions/workflows/publish-npm.yml/dispatches",
        "-H", "X-GitHub-Api-Version: 2026-03-10", "-f", "ref=main",
        "-f", "inputs[release]=" + draft.databaseId, "-f", "inputs[package]=" + pkg.name,
        "-f", "inputs[version]=" + candidate.version, "-f", "inputs[source]=" + candidate.sourceRevision,
        "-f", "inputs[sha256]=" + sha256));
      if (!Number.isSafeInteger(job.workflow_run_id)) throw new Error("Missing workflow run ID for " + file);
      console.log(job.html_url);
      const id = String(job.workflow_run_id);
      // A skipped or cancelled job is never evidence of a successful upload.
      try { run("run", "watch", id, "--repo", repo, "--compact", "--interval", "5"); }
      catch { console.warn("Watch interrupted. Reading upload status from", job.html_url); }
      const result = JSON.parse(run("api", api + "/actions/runs/" + id + "/attempts/1/jobs"));
      if (!result.jobs.some(j => j.steps?.some(s => s.name === "Publish tarball" && s.conclusion === "success"))) {
        throw new Error("No accepted upload for " + file + ". Inspect " + job.html_url + " before recovery.");
      }
    },
    cleanup() {
      // Called only after the local owner has persisted acceptance.
      try {
        const endpoint = api + "/releases/" + draft.databaseId;
        const current = JSON.parse(run("api", endpoint));
        if (current.draft && current.tag_name === tag && current.assets.length === 0) run("api", endpoint, "-X", "DELETE");
      } catch { console.warn("Upload accepted. Staging draft cleanup deferred:", draft.databaseId); }
    },
  };
}
