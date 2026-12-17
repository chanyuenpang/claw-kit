import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { exportCodexMarketplace } from "./codex-plugin-bundle.mjs";
import { prepareCandidateVersions } from "./candidate-versions.mjs";
import { stageNpmPackage } from "./npm-actions.mjs";
import { inventory, verifyCandidate, verifyCliPromotionCandidate, startTrial, promoteCandidate, packCandidate, installCandidate, packageNames, WEEK_MS } from "./release-candidate.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
async function write(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, typeof value === "string" ? value : JSON.stringify(value, null, 2));
}
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "claw-beta-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  await fs.mkdir(source);
  git(source, "init", "-b", "main");
  git(source, "config", "user.email", "beta-test@example.invalid");
  git(source, "config", "user.name", "Beta test");
  await write(path.join(source, "source.txt"), "candidate source");
  git(source, "add", ".");
  git(source, "commit", "-m", "candidate");
  const directory = path.join(root, "candidate");
  const artifacts = path.join(directory, "artifacts");
  const codex = await exportCodexMarketplace({ outDir: path.join(artifacts, "marketplace") });
  const version = codex.version.split(".").slice(0, 3).join(".");
  const packages = packageNames.map((name) => ({ name, file: `npm/${name.split("/")[1]}-${version}.tgz` }));
  for (const pkg of packages) await write(path.join(artifacts, pkg.file), `frozen bytes: ${pkg.name}`);
  const candidate = { schemaVersion: 1, batch: "test", version, sourceRevision: git(source, "rev-parse", "HEAD"), createdAt: new Date(Date.now() - 2 * WEEK_MS).toISOString(), packages, codex: { version: codex.version, directory: "marketplace" }, files: await inventory(artifacts) };
  await write(path.join(directory, "candidate.json"), candidate);
  return { root, source, directory, candidate };
}

test("legacy frozen candidate pack is reuse, not a new same-version batch", async t => {
  const { directory } = await fixture(t);
  const before = await fs.readFile(path.join(directory, "candidate.json"));
  assert.equal(await packCandidate({ sourceRoot: "nonexistent-checkout", directory }), directory);
  assert.deepEqual(await fs.readFile(path.join(directory, "candidate.json")), before);
});

test("trial starts without installation evidence and enforces seven days", async (t) => {
  const { directory } = await fixture(t);
  const start = Date.now();
  await startTrial(directory, undefined, start);
  await assert.rejects(verifyCandidate(directory, { ready: true, now: start + WEEK_MS - 1 }), /seven days/);
  await verifyCandidate(directory, { ready: true, now: start + WEEK_MS });
  await assert.rejects(startTrial(directory), /EEXIST/);
});

test("explicit CLI waiver binds frozen identity without manufacturing a trial", async t => {
  const { directory, candidate } = await fixture(t);
  const options = { trialWaiver: "Owner explicitly waives this CLI candidate trial." };
  await assert.rejects(verifyCliPromotionCandidate(directory), /ENOENT/);
  await assert.rejects(verifyCliPromotionCandidate(directory, { trialWaiver: " " }), /authorization evidence/);
  const verified = await verifyCliPromotionCandidate(directory, options);
  const waiverPath = path.join(directory, "trial-waiver-cli.json");
  const bytes = await fs.readFile(waiverPath, "utf8");
  const waiver = JSON.parse(bytes);
  assert.equal(waiver.candidateHash, verified.manifestHash);
  assert.deepEqual(waiver.identities, packageNames.map(name => name + "@" + candidate.version));
  await verifyCliPromotionCandidate(directory, options);
  assert.equal(await fs.readFile(waiverPath, "utf8"), bytes);
  await assert.rejects(fs.stat(path.join(directory, "trial.json")), /ENOENT/);
  await assert.rejects(verifyCliPromotionCandidate(directory, { trialWaiver: "Different authority" }), /differs/);
  await write(path.join(directory, "candidate.json"), { ...candidate, batch: "changed" });
  await assert.rejects(verifyCliPromotionCandidate(directory, options), /differs/);
});

test("changed, missing and added artifacts cannot be promoted", async (t) => {
  const { directory, candidate } = await fixture(t);
  const file = path.join(directory, "artifacts", candidate.packages[0].file);
  const original = await fs.readFile(file);
  await fs.writeFile(file, "different package");
  await assert.rejects(verifyCandidate(directory), /artifacts changed/);
  await fs.rm(file);
  await assert.rejects(verifyCandidate(directory), /artifacts changed/);
  await fs.writeFile(file, original);
  await write(path.join(directory, "artifacts", "extra"), "extra");
  await assert.rejects(verifyCandidate(directory), /artifacts changed/);
});

test("manifest changes invalidate the recorded trial", async (t) => {
  const { directory, candidate } = await fixture(t);
  await startTrial(directory, undefined, Date.now() - WEEK_MS);
  await write(path.join(directory, "candidate.json"), { ...candidate, batch: "replacement" });
  await assert.rejects(verifyCandidate(directory, { ready: true }), /Trial does not identify/);
});

test("formal verification rejects changed source before remote operations", async (t) => {
  const { source, directory } = await fixture(t);
  await startTrial(directory, undefined, Date.now() - WEEK_MS);
  await promoteCandidate(directory, { sourceRoot: source }); // No remote needed for dry verification.
  await write(path.join(source, "source.txt"), "changed");
  await assert.rejects(promoteCandidate(directory, { sourceRoot: source, publish: true }), /Commit useful changes/);
});

test("promotion uploads original tarballs once in dependency order then pushes without registry gates", async (t) => {
  const { root, source, directory, candidate } = await fixture(t);
  const remote = path.join(root, "remote.git");
  git(root, "init", "--bare", remote);
  git(source, "remote", "add", "origin", remote);
  git(source, "push", "origin", "main");
  await write(path.join(source, "source.txt"), "new beta source");
  git(source, "commit", "-am", "local beta");
  candidate.sourceRevision = git(source, "rev-parse", "HEAD");
  await write(path.join(directory, "candidate.json"), candidate);
  await startTrial(directory, undefined, Date.now() - WEEK_MS);
  const calls = [];
  const options = { sourceRoot: source, publish: true, stagePackage(input) {
    const { pkg } = input;
    return stageNpmPackage(input, (...args) => {
      if (args[1] === "create") {
        assert.equal(args[3], path.join(directory, "artifacts", pkg.file));
        calls.push(pkg.name);
      } else if (args[1] === "view") {
        return JSON.stringify({ databaseId: 1, isDraft: true, assets: [
          { name: path.basename(pkg.file), digest: "sha256:" + candidate.files[pkg.file] },
        ] });
      } else if (args[1].endsWith("/dispatches")) {
        assert.notEqual(git(remote, "rev-parse", "main"), candidate.sourceRevision);
        assert.ok(args.includes("inputs[sha256]=" + candidate.files[pkg.file]));
        assert.ok(args.includes("inputs[package]=" + pkg.name));
        return JSON.stringify({ workflow_run_id: 2, html_url: "https://example.invalid/run/2" });
      } else if (args[1].endsWith("/jobs")) {
        return JSON.stringify({ jobs: [{ steps: [{ name: "Publish tarball", conclusion: "success" }] }] });
      } else if (args[1].endsWith("/releases/1")) return "{}";
      else assert.equal(args[1], "watch");
    });
  } };
  await promoteCandidate(directory, options);
  assert.equal(git(remote, "rev-parse", "main"), candidate.sourceRevision);
  await promoteCandidate(directory, options);
  assert.deepEqual(calls, packageNames);
});

test("a skipped publish step cannot count as acceptance or authorize redispatch", async t => {
  const { root, source, directory, candidate } = await fixture(t);
  const remote = path.join(root, "remote.git");
  git(root, "init", "--bare", remote);
  git(source, "remote", "add", "origin", remote);
  git(source, "push", "origin", "main");
  await startTrial(directory, undefined, Date.now() - WEEK_MS);
  let dispatches = 0;
  const options = { sourceRoot: source, publish: true, stagePackage(input) {
    return stageNpmPackage(input, (op, target) => {
      if (target === "view") return JSON.stringify({ databaseId: 1, isDraft: true, assets: [
        { name: path.basename(input.pkg.file), digest: "sha256:" + candidate.files[input.pkg.file] },
      ] });
      if (target.endsWith("/dispatches")) {
        dispatches++;
        return JSON.stringify({ workflow_run_id: 2, html_url: "https://example.invalid/run/2" });
      }
      if (target.endsWith("/jobs")) return JSON.stringify({ jobs: [{ steps: [{ name: "Publish tarball", conclusion: "skipped" }] }] });
    });
  } };
  await assert.rejects(promoteCandidate(directory, options), /No accepted upload/);
  await assert.rejects(promoteCandidate(directory, options), /do not resend/);
  assert.equal(dispatches, 1);
});

test("real npm packing and local installation preserve candidate bytes without a remote", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "claw-beta-pack-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  // Small npm workspaces exercise real pack/install; Codex uses actual source inputs.
  for (const relative of [".agents/skills", ".agents/plugins", "shared", "packages/codex-adapter", "packages/dsh-adapter"]) {
    await fs.cp(path.join(repo, relative), path.join(root, relative), { recursive: true, filter: (name) => !["node_modules", "dist", ".git"].includes(path.basename(name)) });
  }
  const { version } = JSON.parse(await fs.readFile(path.join(repo, "package.json")));
  const noop = 'node -e ""';
  await write(path.join(root, "package.json"), { name: "beta-fixture", private: true, version, workspaces: ["packages/core", "packages/cli", "packages/dsh-adapter"], scripts: { "check:template-versions": noop, "check:skill-sources": noop } });
  await write(path.join(root, ".gitignore"), "dist/\nnode_modules/\n");
  for (const [index, folder] of ["core", "cli"].entries()) {
    await write(path.join(root, "packages", folder, "package.json"), { name: packageNames[index], version, scripts: { build: noop }, ...(folder === "cli" ? { bin: { claw: "dist/bin.js" }, dependencies: { "@veewo/claw-core": version } } : {}) });
    if (folder === "cli") await write(path.join(root, "packages", folder, "dist", "bin.js"), `#!/usr/bin/env node\nconsole.log(${JSON.stringify(version)});\n`);
  }
  const dshPath = path.join(root, "packages/dsh-adapter/package.json");
  const dshManifest = JSON.parse(await fs.readFile(dshPath, "utf8"));
  dshManifest.scripts.build = noop; await write(dshPath, dshManifest);
  git(root, "init", "-b", "main");
  git(root, "config", "user.email", "beta-test@example.invalid");
  git(root, "config", "user.name", "Beta test");
  git(root, "add", ".");
  git(root, "commit", "-m", "fixture");
  const prepared = await prepareCandidateVersions({ sourceRoot: root, artifacts: ["cli", "codex", "dsh"] });
  const next = prepared.record.versions.cli.version;
  // The tiny compiled fixture derives its version from the package manifest.
  await fs.writeFile(path.join(root, "packages/cli/dist/bin.js"), `#!/usr/bin/env node\nimport fs from 'node:fs'; console.log(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url))).version);\n`);
  // dist is ignored and not candidate source; source version changes are committed.
  git(root, "add", "."); git(root, "commit", "-m", "prepare next version");
  const directory = await packCandidate({ sourceRoot: root, directory: prepared.directory });
  const frozen = (await verifyCandidate(directory)).candidate;
  assert.equal(frozen.artifacts.dsh.version, next + ".0");
  assert.equal(frozen.artifacts.dsh.npmVersion, next + "-rc.0");
  assert.ok(frozen.files[frozen.artifacts.dsh.file]);
  const before = frozen.files;
  const installed = await installCandidate(directory);
  assert.equal(installed.version, next);
  assert.deepEqual((await verifyCandidate(directory)).candidate.files, before);
  assert.equal(git(root, "remote"), "");
});

for (const legacy of [false, true]) {
  test('Cindy frozen candidate verifies ' + (legacy ? 'unchanged legacy snapshot' : 'private minimum without a Host extension'), async t => {
    const { directory, candidate } = await fixture(t);
    const artifacts = path.join(directory, 'artifacts');
    const shared = { name: '@veewo/claw-skills', version: '0.2.66', file: 'shared.tgz', sourceHash: 'a'.repeat(64) };
    const plugin = { version: candidate.version + '.0' };
    const requirement = { package: shared.name, minVersion: '0.2.65' };
    await write(path.join(artifacts, 'shared.tgz'), 'frozen fixture package bytes');
    await write(path.join(artifacts, 'cindy/plugin/ghost.json'), plugin);
    await write(path.join(artifacts, 'cindy/artifact.json'), { skillSourceHash: shared.sourceHash });
    if (legacy) await write(path.join(artifacts, 'cindy/plugin/node/shared-skills-contract.json'), { version: shared.version, sourceHash: shared.sourceHash });
    else await write(path.join(artifacts, 'cindy/plugin/node/shared-skills.json'), requirement);
    Object.assign(candidate, { schemaVersion: 2, state: 'frozen', packages: [], selected: ['cindy'], versions: { cindy: { version: plugin.version } },
      artifacts: { cindy: { directory: 'cindy', version: plugin.version, sharedSkills: shared } }, files: await inventory(artifacts) });
    await write(path.join(directory, 'candidate.json'), candidate);
    assert.equal((await verifyCandidate(directory)).candidate.artifacts.cindy.sharedSkills.version, shared.version);
    if (!legacy) {
      requirement.minVersion = '0.2.67';
      await write(path.join(artifacts, 'cindy/plugin/node/shared-skills.json'), requirement);
      candidate.files = await inventory(artifacts);
      await write(path.join(directory, 'candidate.json'), candidate);
      await assert.rejects(verifyCandidate(directory), /private skill requirement differs/);
      requirement.minVersion = '0.2.65';
      await write(path.join(artifacts, 'cindy/plugin/node/shared-skills.json'), requirement);
      plugin.globalSkills = requirement; // Withdrawn Host-dependent proposal must never publish.
      await write(path.join(artifacts, 'cindy/plugin/ghost.json'), plugin);
      candidate.files = await inventory(artifacts);
      await write(path.join(directory, 'candidate.json'), candidate);
      await assert.rejects(verifyCandidate(directory), /withdrawn Host globalSkills/);
    }
  });
}
