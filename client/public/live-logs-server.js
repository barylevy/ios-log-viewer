#!/usr/bin/env node
/**
 * Live Logs Server
 * Reads current Cato client log locations, sends the recent tail on connect,
 * then polls for new content every second and streams it to browser clients
 * over WebSocket.
 *
 * Windows only — installed once as a per-user background process by
 * scripts/cato-live-logs-win-install.ps1 (or started by hand). macOS uses
 * scripts/cato-live-logs-mac-server.pl, a LaunchDaemon installed once by
 * scripts/cato-live-logs-mac-install.sh.
 *
 * Tails the most recently modified cato_vpn_*.log inside the log directory.
 * Give the full path; nothing is appended to it:
 *   node live-logs-server.js --dir="C:\\Program Files (x86)\\Cato Networks\\Cato Client"
 *   set CATO_LOG_DIR=C:\\Program Files (x86)\\Cato Networks\\Cato Client
 *   the viewer's Settings ▸ Live Logs Settings dialog (persisted)
 *
 * The client connects to ws://localhost:4000
 *
 * AI research relay (see README "AI research sessions"): a local tool such as
 * scripts/cato-logview.js POSTs a research session or a goto command to
 * /agent/*, authenticated by the agent token in ~/.cato-log-viewer/agent-token.
 * The server forwards it to the most recently connected viewer tab on its
 * 'cato-research' WebSocket and returns the viewer's reply. It forwards text
 * only: nothing in an agent request is used as a path or a command.
 *
 * NOTE: this file is downloaded standalone by the in-app setup command, so it
 * must stay dependency-free apart from `ws`. It is also mirrored to
 * client/public/live-logs-server.js by scripts/sync-public.js — run that after
 * editing (client `predev`/`prebuild` do it automatically).
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { StringDecoder } = require('string_decoder');
const { randomBytes, timingSafeEqual } = require('crypto');

// CATO_LIVE_LOGS_PORT is for development and tests; installs always use 4000.
const PORT = /^\d{4,5}$/.test(process.env.CATO_LIVE_LOGS_PORT || '') ? Number(process.env.CATO_LIVE_LOGS_PORT) : 4000;
const POLL_MS = 1000; // how often to check for new bytes

// Access is limited to exact viewer origins and pairing tokens. The installer
// (cato-live-logs-win-install.ps1) stores both in ~/.cato-live-logs.json, one
// token per paired browser; --origin/--token add to them for a manual start.
function optionValue(name, argv = process.argv.slice(2)) {
  const inline = argv.find(argument => argument.startsWith(`${name}=`));
  if (inline) return inline.slice(name.length + 1);
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}
const PROD_ORIGIN = 'https://cato-client-log-viewer.vercel.app';
const ORIGIN_PATTERN = /^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/;
const TOKEN_PATTERN = /^[A-Za-z0-9-]{16,128}$/;

/** Origins and tokens saved by the installer, ignoring anything malformed. */
function storedPairing(file = path.join(os.homedir(), '.cato-live-logs.json')) {
  let stored = {};
  try { stored = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')) || {}; } catch { /* none yet */ }
  const list = (value, pattern) => (Array.isArray(value) ? value : [])
    .filter(item => typeof item === 'string' && pattern.test(item));
  return { origins: list(stored.origins, ORIGIN_PATTERN), tokens: list(stored.tokens, TOKEN_PATTERN) };
}
const PAIRING = storedPairing();
const cliToken = optionValue('--token') || process.env.CATO_VIEWER_TOKEN;
// Nothing paired yet: a random token, printed at startup for manual pairing.
const VIEWER_TOKEN = cliToken || (PAIRING.tokens.length ? null : randomBytes(24).toString('hex'));
const VIEWER_TOKENS = [...new Set([VIEWER_TOKEN, ...PAIRING.tokens].filter(Boolean))];
const configuredOrigin = optionValue('--origin') || process.env.CATO_VIEWER_ORIGIN;
const ALLOWED_ORIGINS = new Set([
  PROD_ORIGIN,
  ...(configuredOrigin ? [new URL(configuredOrigin).origin] : []),
  ...PAIRING.origins,
  ...(configuredOrigin || PAIRING.origins.length ? [] : [
    'http://localhost:3000', 'http://127.0.0.1:3000',
    'http://localhost:5173', 'http://127.0.0.1:5173',
  ]),
]);
const MAX_BUFFER_BYTES = 8 * 1024 * 1024;

// ─── AI research relay settings ──────────────────────────────────────────────
const AGENT_TOKEN_FILE = path.join(os.homedir(), '.cato-log-viewer', 'agent-token');
const MAX_SESSION_BYTES = 16 * 1024 * 1024;
const MAX_COMMAND_BYTES = 64 * 1024;
const SESSION_TIMEOUT_MS = 60 * 1000;
const COMMAND_TIMEOUT_MS = 15 * 1000;
const AGENT_COMMANDS = new Set(['goto']);

/**
 * The agent token local tools use for /agent/*. Kept in a file only this user
 * can read; created on first start. Separate from the browser pairing tokens,
 * which never leave the browser and the installer.
 */
function loadOrCreateAgentToken(file = AGENT_TOKEN_FILE) {
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (TOKEN_PATTERN.test(existing)) return existing;
  } catch { /* create it */ }
  const token = randomBytes(24).toString('hex');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${token}\n`, { mode: 0o600 });
  return token;
}
let AGENT_TOKEN = null; // set by start(); tests pass their own

function isAllowedOrigin(origin, allowedOrigins = ALLOWED_ORIGINS) {
  return typeof origin === 'string' && allowedOrigins.has(origin);
}
function tokenMatches(value, token) {
  if (typeof value !== 'string' || typeof token !== 'string') return false;
  const provided = Buffer.from(value);
  const expected = Buffer.from(token);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}
/** Whether `value` is any paired token (each compared in constant time). */
function tokenAllowed(value, tokens = VIEWER_TOKENS) {
  let ok = false;
  for (const token of tokens) ok = tokenMatches(value, token) || ok;
  return ok;
}
function isLoopbackHost(host) {
  return host === `localhost:${PORT}` || host === `127.0.0.1:${PORT}`;
}
function websocketAuthorized(request) {
  const protocols = (request.headers['sec-websocket-protocol'] || '').split(',').map(value => value.trim());
  return isLoopbackHost(request.headers.host) && isAllowedOrigin(request.headers.origin) && tokenAllowed(protocols[1]);
}

// ─── Source definitions ───────────────────────────────────────────────────────
// Each entry becomes one tab in the viewer; every source tails the most
// recently modified matching file in a directory.
const HOME = os.homedir();

/**
 * The first candidate directory that exists, else candidates[0] so callers
 * still have a path to report. Used where a folder's exact name isn't certain.
 */
function firstExistingDir(candidates) {
  for (const dir of candidates) {
    try { if (fs.statSync(dir).isDirectory()) return dir; } catch { /* try next */ }
  }
  return candidates[0];
}

// ─── Windows paths ────────────────────────────────────────────────────────────
// The user gives the full directory holding the logs — the installed client's
//   C:\Program Files (x86)\Cato Networks\Cato Client
// or a dev build output folder such as
//   C:\Users\you\ws\endpoint\endpoint\sdp\win\Product\Debug\x64
const WIN_LOG_PATTERN = /^cato_vpn_.*\.log$/i;

// Anti-tamper logs live in their own subfolder of the configured directory.
// A support bundle confirms the folder is "AntiTamperLogs"; the bare
// "AntiTamper" spelling is accepted as a fallback. Filenames aren't assumed —
// we tail the newest log/txt in there.
const WIN_ANTITAMPER_SUBDIRS = ['AntiTamperLogs', 'AntiTamper'];
const WIN_ANTITAMPER_PATTERN = /\.(log|txt)$/i;

/**
 * The anti-tamper folder under `dir`: the first candidate that exists, else the
 * preferred name so /config can report where we looked.
 */
function resolveAntiTamperDir(dir) {
  if (!dir) return null;
  return firstExistingDir(WIN_ANTITAMPER_SUBDIRS.map(name => path.join(dir, name)));
}

const CONFIG_FILE = path.join(HOME, '.cato-live-logs.json');

/**
 * Clean up a user-supplied log directory: trim whitespace and any trailing
 * separators. The path is used exactly as given — nothing is appended.
 * @returns {string|null} the directory, or null when the input is empty
 */
function normalizeLogDir(dir) {
  if (!dir) return null;
  const trimmed = String(dir).trim().replace(/[\\/]+$/, '');
  return trimmed || (/^[A-Za-z]:[\\/]$/.test(String(dir).trim()) ? String(dir).trim() : null);
}

/** All regular files in `dir` matching `pattern`, with stat info. */
function listMatchingFiles(dir, pattern) {
  if (!dir) return [];
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }

  const out = [];
  for (const name of names) {
    if (pattern && !pattern.test(name)) continue;
    const full = path.join(dir, name);
    try {
      const stat = fs.statSync(full);
      if (!stat.isFile()) continue;
      out.push({ name, path: full, mtimeMs: stat.mtimeMs, size: stat.size });
    } catch { /* skip unreadable files */ }
  }
  return out;
}

/** The most recently modified matching file, or null. */
function pickLatestFile(dir, pattern) {
  let best = null;
  for (const f of listMatchingFiles(dir, pattern)) {
    if (!best || f.mtimeMs > best.mtimeMs) best = f;
  }
  return best;
}

// ─── Windows configuration ────────────────────────────────────────────────────

function readStoredConfig() {
  try {
    const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { return {}; }
}

function writeStoredConfig(cfg) {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
}

/**
 * Read --dir=<path> or --dir <path> from argv.
 * `--root` is accepted as a legacy spelling — it used to mean a parent folder
 * that a fixed sub-path was appended to, and now means the directory itself.
 */
function dirFromArgv(argv) {
  const args = argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    for (const flag of ['--dir', '--root']) {
      if (args[i].startsWith(`${flag}=`)) return args[i].slice(flag.length + 1);
      if (args[i] === flag && args[i + 1]) return args[i + 1];
    }
  }
  return null;
}

let winLogDir = dirFromArgv(process.argv)
  || process.env.CATO_LOG_DIR
  || process.env.CATO_LOG_ROOT
  || readStoredConfig().logDir
  || null;

/**
 * The installed Cato Client's log folder, when it exists — used whenever no
 * folder was chosen, so a normal install needs no configuration. A chosen
 * folder (a dev build, say) always wins.
 * @returns {string|null}
 */
function defaultLogDir(env = process.env) {
  for (const base of [env['ProgramFiles(x86)'], env.ProgramFiles]) {
    if (!base) continue;
    const dir = path.join(base, 'Cato Networks', 'Cato Client');
    try { if (fs.statSync(dir).isDirectory()) return dir; } catch { /* try next */ }
  }
  return null;
}

/** The folder in use: the chosen one, else the installed client's. */
function effectiveLogDir() {
  return normalizeLogDir(winLogDir) || defaultLogDir();
}

/** The Windows sources for a given log directory. */
function winSourcesFor(dir) {
  if (!dir) return [];
  return [
    { key: 'vpn', label: 'CatoVPN', type: 'latest', path: dir, pattern: WIN_LOG_PATTERN },
    {
      key: 'antitamper',
      label: 'AntiTamper',
      type: 'latest',
      path: resolveAntiTamperDir(dir),
      pattern: WIN_ANTITAMPER_PATTERN,
    },
  ];
}

function buildWindowsSources() {
  return winSourcesFor(effectiveLogDir());
}

let SOURCES = buildWindowsSources();

/**
 * Report a directory source for /config: where we're looking, whether it's
 * there, and what's inside. Makes "is it watching the right folder?" answerable
 * without reading the server's stdout.
 */
function describeDir(dir, pattern) {
  let exists = false;
  try { exists = !!dir && fs.statSync(dir).isDirectory(); } catch { exists = false; }

  const matches = exists ? listMatchingFiles(dir, pattern) : [];
  const latest = matches.reduce((best, f) => (!best || f.mtimeMs > best.mtimeMs ? f : best), null);

  return {
    dir,
    exists,
    currentFile: latest ? latest.name : null,
    matchCount: matches.length,
  };
}

/** Snapshot of the current configuration, served at GET /config. */
function configInfo() {
  const resolvedDir = effectiveLogDir();
  let dirExists = false;
  try { dirExists = !!resolvedDir && fs.statSync(resolvedDir).isDirectory(); } catch { dirExists = false; }

  const matches = dirExists ? listMatchingFiles(resolvedDir, WIN_LOG_PATTERN) : [];
  const latest = matches.reduce((best, f) => (!best || f.mtimeMs > best.mtimeMs ? f : best), null);

  // The anti-tamper subfolder is optional — its absence is reported, not an error.
  const antiTamper = describeDir(resolveAntiTamperDir(resolvedDir), WIN_ANTITAMPER_PATTERN);

  return {
    platform: process.platform,
    configurable: true,
    needsConfig: !dirExists,
    logDir: resolvedDir,
    resolvedDir,
    dirExists,
    currentFile: latest ? latest.name : null,
    matchCount: matches.length,
    antiTamper,
    port: PORT,
  };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Natural sort so log.1 < log.2 < log.10 */
function naturalSort(a, b) {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

// How much existing text a newly connected client receives, so the viewer has
// something to show immediately instead of waiting for the next write. The
// client trims this to the current day; this cap just keeps the connect
// message bounded when a source holds months of history.
const INITIAL_TAIL_LINES = 5000;

/**
 * The last `n` lines of `text`, found by scanning back from the end so a
 * multi-megabyte buffer isn't split into an array just to take its tail.
 */
function tailLines(text, n) {
  if (!text) return '';

  let idx = text.length;
  for (let i = 0; i < n; i++) {
    const prev = text.lastIndexOf('\n', idx - 1);
    if (prev === -1) return text; // fewer than n lines — send it all
    idx = prev;
  }
  return text.slice(idx + 1);
}

/** Read `length` bytes from `filePath` starting at byte offset `start`. */
function readRange(filePath, start, length) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(length);
    let read = 0;
    while (read < length) {
      const n = fs.readSync(fd, buf, read, length - read, start + read);
      if (n <= 0) break;
      read += n;
    }
    return buf.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

function boundLogText(text) {
  if (Buffer.byteLength(text, 'utf8') <= MAX_BUFFER_BYTES) return text;
  // At most four UTF-8 bytes per UTF-16 code unit; this conservative tail stays bounded.
  const tail = text.slice(-Math.floor(MAX_BUFFER_BYTES / 4));
  const newline = tail.indexOf('\n');
  return newline >= 0 ? tail.slice(newline + 1) : tail;
}

// Per-'latest'-source tail bookkeeping: which file we're on and how many bytes
// of it we've consumed. Lets us read only the new bytes instead of re-reading a
// growing dev log every second.
const tails = {};    // { [key]: { filePath, size } | null }
const decoders = {}; // { [key]: StringDecoder } — keeps multi-byte chars intact across reads

/**
 * Tail the most recently modified matching file.
 * `forceReset` is true when we switched files or the file was truncated, which
 * makes the polling loop resend everything instead of diffing.
 */
function readLatest(src) {
  const key = src.key;
  const latest = pickLatestFile(src.path, src.pattern);
  const prev = tails[key];

  if (!latest) {
    tails[key] = null;
    decoders[key] = null;
    return { content: '', forceReset: !!prev };
  }

  const sameFile = prev && prev.filePath === latest.path;

  if (sameFile && latest.size === prev.size) {
    return { content: state[key] || '', forceReset: false };
  }

  if (sameFile && latest.size > prev.size) {
    const start = Math.max(prev.size, latest.size - MAX_BUFFER_BYTES);
    const buf = readRange(latest.path, start, latest.size - start);
    tails[key] = { filePath: latest.path, size: start + buf.length };
    const skipped = start > prev.size;
    const appended = (skipped ? '' : state[key] || '') + decoders[key].write(buf);
    const bounded = boundLogText(appended);
    return { content: bounded, forceReset: skipped || bounded.length !== appended.length };
  }

  // New file, or the current one was truncated/rotated in place — start over.
  let buf;
  try { buf = readRange(latest.path, Math.max(0, latest.size - MAX_BUFFER_BYTES), Math.min(latest.size, MAX_BUFFER_BYTES)); } catch { return { content: state[key] || '', forceReset: false }; }
  decoders[key] = new StringDecoder('utf8');
  tails[key] = { filePath: latest.path, size: latest.size };
  const text = decoders[key].write(buf);
  return { content: latest.size > MAX_BUFFER_BYTES ? text.slice(text.indexOf('\n') + 1) : text, forceReset: true };
}

/** @returns {{content: string, forceReset: boolean}} */
function readSource(src) {
  return readLatest(src);
}

// ─── State ────────────────────────────────────────────────────────────────────
// We track the last known content length per source so we can diff cheaply.
const state = {}; // { [key]: string } — always the full current content

function init() {
  if (SOURCES.length === 0) {
    const info = configInfo();
    console.log(`  ✗ No log folder configured, and no installed Cato Client folder found.`);
    console.log(`    Set one with --dir="<full path to the log folder>", the CATO_LOG_DIR env var,`);
    console.log(`    or the viewer's Settings ▸ Live Logs Settings dialog.`);
    if (info.logDir) console.log(`    Configured folder "${info.logDir}" does not exist.`);
    return;
  }

  for (const src of SOURCES) {
    state[src.key] = readSource(src).content;

    if (src.type === 'latest') {
      const tail = tails[src.key];
      if (tail) {
        console.log(`  ✓ ${src.label}: ${path.basename(tail.filePath)} (${state[src.key].length} bytes)`);
        console.log(`    watching ${src.path}`);
      } else {
        console.log(`  ✗ ${src.label}: no ${src.pattern} file found in ${src.path}`);
      }
    } else if (state[src.key].length > 0) {
      console.log(`  ✓ ${src.label}: ${state[src.key].length} bytes`);
    } else {
      console.log(`  ✗ ${src.label}: not found or empty (${src.path})`);
    }
  }
}

// ─── HTTP + WebSocket server ───────────────────────────────────────────────────
function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** Collect a request body as UTF-8 text, capped at `limit` bytes. */
function readTextBody(req, limit, cb) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) {
    req.resume();
    return cb(Object.assign(new Error('Request body too large'), { status: 413 }));
  }
  const chunks = [];
  let size = 0;
  let tooLarge = false;
  req.on('data', chunk => {
    if (tooLarge) return;
    size += chunk.length;
    if (size > limit) { tooLarge = true; chunks.length = 0; return; }
    chunks.push(chunk);
  });
  req.on('end', () => {
    if (tooLarge) return cb(Object.assign(new Error('Request body too large'), { status: 413 }));
    try {
      cb(null, new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    } catch {
      cb(Object.assign(new Error('Request body is not UTF-8 text'), { status: 400 }));
    }
  });
  req.on('error', err => cb(err));
}

/** Collect a JSON request body (capped, so a stray large POST can't blow up). */
function readJsonBody(req, cb, limit = 64 * 1024) {
  readTextBody(req, limit, (err, text) => {
    if (err) return cb(err);
    try { cb(null, text ? JSON.parse(text) : {}); } catch { cb(new Error('Invalid JSON body')); }
  });
}

// ─── AI research relay ────────────────────────────────────────────────────────
const pendingReplies = new Map(); // id -> { viewer, finish }
let viewerSequence = 0;

function researchViewers(clients = wss ? wss.clients : []) {
  return [...clients].filter(client => client.research && client.readyState === 1);
}

/**
 * Send one request to the newest viewer tab and resolve with its reply.
 * @returns {Promise<{status: number, body: object}>}
 */
function relayToViewer(action, fields, timeoutMs, clients) {
  const viewers = researchViewers(clients);
  if (!viewers.length) {
    return Promise.resolve({ status: 409, body: { ok: false, reason: 'no-viewer',
      error: 'No viewer is connected. Open the log viewer in the browser paired with this service.' } });
  }
  const viewer = viewers.reduce((newest, client) => (client.sequence > newest.sequence ? client : newest));
  const id = randomBytes(12).toString('hex');
  return new Promise(resolve => {
    const timer = setTimeout(() => finish(504, { ok: false, reason: 'timeout', error: 'The viewer did not answer in time.' }), timeoutMs);
    function finish(status, body) {
      clearTimeout(timer);
      pendingReplies.delete(id);
      resolve({ status, body });
    }
    pendingReplies.set(id, { viewer, finish });
    viewer.send(JSON.stringify({ type: 'agent', id, action, ...fields }));
  });
}

/** A viewer's answer to a relayed request; anything else on the socket is ignored. */
function handleViewerMessage(viewer, data) {
  if (data.length > 64 * 1024) return;
  let message;
  try { message = JSON.parse(String(data)); } catch { return; }
  if (!message || message.type !== 'agent-result' || typeof message.id !== 'string') return;
  const entry = pendingReplies.get(message.id);
  if (!entry || entry.viewer !== viewer) return;
  const result = message.result;
  entry.finish(200, result && typeof result === 'object' && !Array.isArray(result)
    ? result : { ok: false, error: 'The viewer sent an invalid reply.' });
}

function failPendingFor(viewer) {
  for (const entry of pendingReplies.values()) {
    if (entry.viewer === viewer) entry.finish(502, { ok: false, reason: 'viewer-closed', error: 'The viewer closed before answering.' });
  }
}

/**
 * /agent/* for local tools. Browsers always send Origin on these requests, so
 * requiring its absence keeps web pages out even if one learned the token.
 */
function handleAgentRequest(req, res, route, agentToken = AGENT_TOKEN, clients = undefined) {
  if (req.headers.origin !== undefined) return sendJson(res, 403, { ok: false, error: 'Agent requests are not accepted from web pages.' });
  if (!agentToken || !tokenMatches(req.headers['x-agent-token'], agentToken)) {
    return sendJson(res, 401, { ok: false, error: `Missing or wrong X-Agent-Token. It is in ${AGENT_TOKEN_FILE}.` });
  }
  if (route === '/agent/status' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, version: 1, viewers: researchViewers(clients).length });
  }
  if (req.method !== 'POST' || (route !== '/agent/session' && route !== '/agent/command')) {
    return sendJson(res, 404, { ok: false, error: 'Unknown agent route.' });
  }
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) {
    return sendJson(res, 415, { ok: false, error: 'Send Content-Type: application/json.' });
  }
  const reply = ({ status, body }) => sendJson(res, status, body);
  if (route === '/agent/session') {
    // Forwarded as text: the viewer parses and validates it.
    return readTextBody(req, MAX_SESSION_BYTES, (err, text) => {
      if (err) return sendJson(res, err.status || 400, { ok: false, error: err.message });
      relayToViewer('openSession', { payloadText: text }, SESSION_TIMEOUT_MS, clients).then(reply);
    });
  }
  return readJsonBody(req, (err, body) => {
    if (err) return sendJson(res, 400, { ok: false, error: err.message });
    if (!body || typeof body !== 'object' || Array.isArray(body) || !AGENT_COMMANDS.has(body.action)) {
      return sendJson(res, 400, { ok: false, error: `action must be one of: ${[...AGENT_COMMANDS].join(', ')}.` });
    }
    const { action, ...payload } = body;
    relayToViewer(action, { payload }, COMMAND_TIMEOUT_MS, clients).then(reply);
  }, MAX_COMMAND_BYTES);
}

function handleRequest(req, res) {
  if (!isLoopbackHost(req.headers.host)) return sendJson(res, 403, { error: 'Invalid host.' });
  const route = (req.url || '').split('?')[0];
  if (route.startsWith('/agent/')) return handleAgentRequest(req, res, route);
  const origin = req.headers.origin;
  if (origin && !isAllowedOrigin(origin)) return sendJson(res, 403, { error: 'Viewer origin is not allowed.' });
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Viewer-Token');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  // Every route, /health included, needs a paired token: an unpaired browser is
  // sent to the install command, which pairs it.
  if (!tokenAllowed(req.headers['x-viewer-token'])) {
    return sendJson(res, 401, { error: 'Pair this viewer: run the install command from its Live Logs setup.' });
  }

  if (route === '/sources') {
    return sendJson(res, 200, SOURCES.map(s => ({ key: s.key, label: s.label })));
  }

  if (route === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }

  if (route === '/config' && req.method === 'GET') {
    return sendJson(res, 200, configInfo());
  }

  if (route === '/config' && req.method === 'POST') {
    return readJsonBody(req, (err, body) => {
      if (err) return sendJson(res, 400, { error: err.message });

      if (!body || typeof body !== 'object' || Array.isArray(body)) return sendJson(res, 400, { error: 'Expected a configuration object.' });
      // `root` is the legacy field name; both carry the full directory now.
      const raw = typeof body.logDir === 'string' ? body.logDir
        : typeof body.root === 'string' ? body.root
        : '';
      const dir = normalizeLogDir(raw);
      if (!dir) return sendJson(res, 400, { error: 'Please enter the log folder path.' });

      let exists = false;
      try { exists = fs.statSync(dir).isDirectory(); } catch { exists = false; }
      if (!exists) {
        return sendJson(res, 400, { error: `Folder not found: ${dir}` });
      }

      applyWinLogDir(dir);
      return sendJson(res, 200, configInfo());
    });
  }

  res.writeHead(404); res.end('Not found');
}

// Assigned in start(). Requiring this file (tests) leaves them null so no
// listener is opened and no polling timer is scheduled.
let WebSocket = null;
let server = null;
let wss = null;

/** Point every connected client at the newly configured folder. */
function applyWinLogDir(dir) {
  winLogDir = dir;
  try {
    writeStoredConfig({ ...readStoredConfig(), logDir: dir });
  } catch (e) {
    console.error('[live-logs] Could not persist config:', e.message);
  }

  for (const key of Object.keys(state)) delete state[key];
  for (const key of Object.keys(tails)) delete tails[key];

  SOURCES = buildWindowsSources();
  console.log(`\n[live-logs] Log folder changed to: ${dir}`);
  init();

  // Clear each client's tab and stream from the new file's end onwards, which
  // matches what happens on a fresh connection.
  if (!wss) return;
  for (const src of SOURCES) {
    const msg = JSON.stringify({
      type: 'reset',
      sourceKey: src.key,
      label: src.label,
      content: tailLines(state[src.key], INITIAL_TAIL_LINES),
    });
    wss.clients.forEach(client => {
      if (client.research || client.readyState !== WebSocket.OPEN) return;
      if (client.bufferedAmount > MAX_BUFFER_BYTES) { client.close(1008, 'Client is too slow. Reconnect to resume.'); return; }
      client.clientOffsets[src.key] = state[src.key].length;
      client.send(msg);
    });
  }
}

function handleConnection(ws) {
  if (ws.protocol === 'cato-research') {
    // A viewer tab waiting for AI research requests; it receives no log stream.
    ws.research = true;
    ws.sequence = ++viewerSequence;
    ws.on('message', data => handleViewerMessage(ws, data));
    ws.on('close', () => failPendingFor(ws));
    ws.on('error', err => console.error('[live-logs] WS error:', err.message));
    return;
  }
  console.log('[live-logs] Client connected');

  // Offsets mark where each source stands RIGHT NOW, so the polling loop only
  // streams bytes written after this moment. The initial message carries the
  // recent tail of what's already there so the viewer isn't blank until the
  // next write — the client drops anything older than today.
  const offsets = {}; // { [sourceKey]: number }
  for (const src of SOURCES) {
    offsets[src.key] = state[src.key].length;
    ws.send(JSON.stringify({
      type: 'initial',
      sourceKey: src.key,
      label: src.label,
      content: tailLines(state[src.key], INITIAL_TAIL_LINES),
    }));
  }

  // Attach offsets to the socket so the polling loop can use them
  ws.clientOffsets = offsets;

  ws.on('error', err => console.error('[live-logs] WS error:', err.message));
  ws.on('close', () => console.log('[live-logs] Client disconnected'));
}

// ─── Polling loop ─────────────────────────────────────────────────────────────
function poll() {
  if (![...wss.clients].some(client => !client.research)) return; // No log clients — skip work

  for (const src of SOURCES) {
    const prev = state[src.key];
    let result;
    try { result = readSource(src); } catch (error) {
      console.warn(`[live-logs] Unable to read ${src.key}: ${error.message}`);
      continue;
    }
    const { content: curr, forceReset } = result;

    if (curr === prev && !forceReset) continue; // Nothing changed

    // forceReset means we switched to a different file — never treat that as an
    // append, even if the new content happens to start with the old.
    const isAppend = !forceReset && curr.length > prev.length && curr.startsWith(prev);
    state[src.key] = curr;

    wss.clients.forEach(client => {
      if (client.research || client.readyState !== WebSocket.OPEN) return;
      if (client.bufferedAmount > MAX_BUFFER_BYTES) { client.close(1008, 'Client is too slow. Reconnect to resume.'); return; }

      const clientOffset = client.clientOffsets[src.key] ?? 0;

      let msg;
      if (isAppend && curr.length > clientOffset) {
        // Send only the bytes this client hasn't seen yet
        const newContent = curr.slice(clientOffset);
        msg = JSON.stringify({ type: 'append', sourceKey: src.key, label: src.label, content: newContent });
        client.clientOffsets[src.key] = curr.length;
      } else if (!isAppend) {
        // File rotated/truncated — reset client offset and send everything from 0
        msg = JSON.stringify({ type: 'reset', sourceKey: src.key, label: src.label, content: curr });
        client.clientOffsets[src.key] = curr.length;
      }

      if (msg) client.send(msg);
    });
  }
}

// ─── Start ────────────────────────────────────────────────────────────────────
function start() {
  WebSocket = require('ws');
  try {
    AGENT_TOKEN = loadOrCreateAgentToken();
  } catch (error) {
    console.error(`[live-logs] AI research relay disabled: cannot write ${AGENT_TOKEN_FILE}: ${error.message}`);
  }

  console.log('[live-logs] Initialising sources...');
  init();

  server = http.createServer(handleRequest);
  wss = new WebSocket.Server({
    server, maxPayload: 64 * 1024,
    verifyClient: ({ req }) => websocketAuthorized(req),
    handleProtocols: protocols => protocols.has('cato-logs') ? 'cato-logs'
      : protocols.has('cato-research') ? 'cato-research' : false,
  });
  wss.on('connection', handleConnection);
  setInterval(poll, POLL_MS);

  // ws forwards the HTTP server's 'error' to the WebSocketServer too, so both
  // need a listener — otherwise a listen failure throws before we can print
  // anything useful.
  let handledError = false;
  const onServerError = (err) => {
    if (handledError) return;
    handledError = true;

    if (err.code === 'EADDRINUSE') {
      // Check if it's our own server already running on that port
      http.get(`http://127.0.0.1:${PORT}/health`, (res) => {
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => {
          // Ours answers /health with ok, or 401 when this process has no token.
          if (body.trim() === 'ok' || res.statusCode === 401) {
            console.log(`\n[live-logs] Server is already running on port ${PORT} — nothing to do.`);
            console.log('[live-logs] Connect the viewer and click Online.\n');
          } else {
            printPortConflict();
          }
          process.exit(0);
        });
      }).on('error', printPortConflict);
    } else {
      console.error('[live-logs] Server error:', err.message);
      process.exit(1);
    }
  };
  server.on('error', onServerError);
  wss.on('error', onServerError);

  server.listen(PORT, '127.0.0.1', () => {
    console.log(`\n[live-logs] Server ready at ws://localhost:${PORT}`);
    if (VIEWER_TOKEN) console.log(`[live-logs] Pairing token: ${VIEWER_TOKEN}`);
    console.log(`[live-logs] Paired viewers: ${VIEWER_TOKENS.length}`);
    console.log(`[live-logs] Allowed viewer origins: ${[...ALLOWED_ORIGINS].join(', ')}`);
    if (AGENT_TOKEN) console.log(`[live-logs] AI research relay: agent token in ${AGENT_TOKEN_FILE}`);
    console.log('[live-logs] Press Ctrl-C to stop.\n');
  });
}

function printPortConflict() {
  console.error(`\n[live-logs] ERROR: Port ${PORT} is already in use by another process.`);
  console.error(`\nTo free it, run:`);
  console.error(`  netstat -ano | findstr :${PORT}`);
  console.error(`  taskkill /PID <pid> /F\n`);
  console.error(`Then start the server again.\n`);
  process.exit(1);
}

// Only start listening when run directly — `require`ing this file (tests) just
// exposes the pure path helpers below.
if (require.main === module) start();

module.exports = {
  isAllowedOrigin, tokenMatches, tokenAllowed, storedPairing, isLoopbackHost, websocketAuthorized, handleRequest, boundLogText,
  loadOrCreateAgentToken, handleAgentRequest, handleViewerMessage, failPendingFor, MAX_SESSION_BYTES,
  WIN_LOG_PATTERN,
  WIN_ANTITAMPER_SUBDIRS,
  WIN_ANTITAMPER_PATTERN,
  firstExistingDir,
  resolveAntiTamperDir,
  winSourcesFor,
  normalizeLogDir,
  listMatchingFiles,
  pickLatestFile,
  dirFromArgv,
  defaultLogDir,
};
