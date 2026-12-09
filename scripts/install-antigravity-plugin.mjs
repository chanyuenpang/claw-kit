import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildHostPluginArtifact } from "./host-plugin-artifacts.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
function option(name) {
  const index = process.argv.indexOf(name);
  if (index < 0) return undefined;
  if (!process.argv[index + 1] || process.argv[index + 1].startsWith("--")) throw new Error("Missing " + name + " value");
  return path.resolve(process.argv[index + 1]);
}

const sourceRoot = option("--source-root") ?? repoRoot;
const targetDir = option("--target-dir") ?? path.join(os.homedir(), ".gemini", "config", "plugins", "claw-kit");

async function pruneStaleEntries(stagedDir, targetDir) {
  let entries;
  try {
    entries = await fs.readdir(targetDir, { withFileTypes: true });
  } catch {
    return;
  }
  const stagedNames = new Set(await fs.readdir(stagedDir));
  for (const entry of entries) {
    const targetPath = path.join(targetDir, entry.name);
    const stagedPath = path.join(stagedDir, entry.name);
    if (!stagedNames.has(entry.name)) {
      try {
        await fs.rm(targetPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch (error) {
        if (error?.code !== "EBUSY" && error?.code !== "EPERM") throw error;
      }
    } else if (entry.isDirectory()) {
      await pruneStaleEntries(stagedPath, targetPath);
    }
  }
}

// Build outside the watched Antigravity plugins root to avoid Windows directory-rename EPERM races.
const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "claw-antigravity-install-"));
try {
  const staged = path.join(tempRoot, "claw-kit");
  const result = await buildHostPluginArtifact({
    sourceRoot,
    targetHost: "antigravity",
    outputRoot: staged,
  });
  await fs.mkdir(path.dirname(targetDir), { recursive: true });
  let needsPrune = false;
  try {
    await fs.rm(targetDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  } catch (error) {
    if (error?.code !== "EBUSY" && error?.code !== "EPERM") throw error;
    needsPrune = true;
  }
  await fs.cp(staged, targetDir, { recursive: true, force: true });
  if (needsPrune) {
    await pruneStaleEntries(staged, targetDir);
  }
  console.log(`Installed antigravity plugin ${result.version} to ${targetDir}`);
} finally {
  await fs.rm(tempRoot, { recursive: true, force: true });
}
