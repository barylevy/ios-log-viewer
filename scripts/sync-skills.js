#!/usr/bin/env node
/** Generate the Claude research skill from the canonical .agents copy. */
const fs = require("fs");
const path = require("path");

function statIfPresent(file) {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

function syncSkillDirectory(source, destination) {
  if (!fs.lstatSync(source).isDirectory())
    throw new Error(`Not a skill directory: ${source}`);
  const entries = fs
    .readdirSync(source, { withFileTypes: true })
    .filter((entry) => entry.name !== ".DS_Store");
  // Never follow source links or write through a link in the generated tree.
  for (const entry of entries) {
    if (!entry.isFile() && !entry.isDirectory())
      throw new Error(
        `Unsupported skill entry: ${path.join(source, entry.name)}`,
      );
  }
  const existingDirectory = statIfPresent(destination);
  if (existingDirectory && !existingDirectory.isDirectory())
    fs.rmSync(destination, { force: true });
  fs.mkdirSync(destination, { recursive: true });
  const names = new Set(entries.map((entry) => entry.name));
  for (const name of fs.readdirSync(destination)) {
    if (!names.has(name))
      fs.rmSync(path.join(destination, name), { recursive: true, force: true });
  }
  for (const entry of entries) {
    const src = path.join(source, entry.name);
    const dest = path.join(destination, entry.name);
    if (entry.isDirectory()) {
      syncSkillDirectory(src, dest);
      continue;
    }
    const existing = statIfPresent(dest);
    if (existing && !existing.isFile())
      fs.rmSync(dest, { recursive: true, force: true });
    if (
      !existing?.isFile() ||
      !fs.readFileSync(src).equals(fs.readFileSync(dest))
    )
      fs.copyFileSync(src, dest);
    fs.chmodSync(dest, fs.statSync(src).mode & 0o777);
  }
}

function syncSkills() {
  const root = path.join(__dirname, "..");
  syncSkillDirectory(
    path.join(root, ".agents", "skills", "cato-log-research"),
    path.join(root, ".claude", "skills", "cato-log-research"),
  );
  console.log(
    "[sync-skills] Generated .claude/skills/cato-log-research from .agents/skills/cato-log-research",
  );
}

if (require.main === module) syncSkills();
module.exports = { syncSkillDirectory, syncSkills };
