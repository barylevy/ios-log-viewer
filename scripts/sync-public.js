#!/usr/bin/env node
/**
 * Copies the live-logs scripts to client/public/ so the in-app setup command
 * downloads the current version, and the cato-logview CLI into the research
 * skill. Run automatically by the client's predev/prebuild scripts.
 */

const fs = require('fs');
const path = require('path');

const PUBLIC = path.join('client', 'public');
const SKILL_SCRIPTS = ['.agents', '.claude'].map(root =>
  path.join(root, 'skills', 'cato-log-research', 'scripts'));

// [source in scripts/, destination relative to the repository root]
const FILES = [
  ['live-logs-server.js', path.join(PUBLIC, 'live-logs-server.js')],
  ['cato-live-logs-mac-install.sh', path.join(PUBLIC, 'cato-live-logs-mac-install.sh')],
  ['cato-live-logs-mac-server.pl', path.join(PUBLIC, 'cato-live-logs-mac-server.pl')],
  ['cato-live-logs-win-install.ps1', path.join(PUBLIC, 'cato-live-logs-win-install.ps1')],
  ['cato-live-logs-win-uninstall.ps1', path.join(PUBLIC, 'cato-live-logs-win-uninstall.ps1')],
  ['package.json', path.join(PUBLIC, 'live-logs-server-package.json')],
  ['cato-logview.js', path.join(PUBLIC, 'cato-logview.js')],
  // The research skill ships the CLI it tells the AI to run.
  ...SKILL_SCRIPTS.map(destination => ['cato-logview.js', path.join(destination, 'cato-logview.js')]),
];

for (const [name, destination] of FILES) {
  const src = path.join(__dirname, name);
  const dest = path.join(__dirname, '..', destination);

  try {
    // Avoid rewriting identical files (skills may be mounted read-only by a host).
    if (fs.existsSync(dest) && fs.readFileSync(src).equals(fs.readFileSync(dest))) {
      console.log(`[sync-public] ${path.relative(process.cwd(), dest)} is current`);
      continue;
    }
    fs.copyFileSync(src, dest);
    console.log(`[sync-public] ${path.relative(process.cwd(), dest)} updated`);
  } catch (err) {
    process.exitCode = 1;
    console.error(`[sync-public] Could not copy ${name}: ${err.message}`);
  }
}
