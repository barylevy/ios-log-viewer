#!/usr/bin/env node
/**
 * cato-logview — send AI research findings to the Cato log viewer.
 *
 * Talks to the local live-logs service (installed from the viewer's Live Logs
 * setup) on 127.0.0.1:4000, which relays to the viewer tab open in the paired
 * browser. No dependencies; Node 18+.
 *
 *   cato-logview status
 *   cato-logview open <session.json | -> [--log <file>]... [--title <text>] [--no-launch]
 *   cato-logview open --log <file> [--log <file>]... [--title <text>]
 *   cato-logview goto [--source <tab>] [--file <name>] [--line <n>] [--time <timestamp>]
 *                     [--contains <text>] [--select] [--no-highlight]
 *
 * Prints the viewer's JSON reply. Exit codes: 0 done, 1 the viewer could not do
 * it (see "reason"/"warnings"), 2 usage or connection error.
 *
 * The CLI reads log files itself and sends their text: the service never takes
 * a path. The agent token comes from ~/.cato-log-viewer/agent-token (or the
 * CATO_LOGVIEW_TOKEN environment variable).
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PORT = Number(process.env.CATO_LOGVIEW_PORT || 4000); // override for testing only
if (!Number.isInteger(PORT) || PORT < 1024 || PORT > 65535) {
  process.stderr.write('cato-logview: CATO_LOGVIEW_PORT must be a port number\n');
  process.exit(2);
}
const SERVICE = `http://127.0.0.1:${PORT}`;
const DEFAULT_VIEWER_URL = 'https://cato-client-log-viewer.vercel.app';
const TOKEN_FILE = path.join(os.homedir(), '.cato-log-viewer', 'agent-token');
const MAX_SESSION_BYTES = 16 * 1024 * 1024;
const LOG_NAME = /\.(log|txt|ips)$/i;

class UsageError extends Error {}

function fail(message, code = 2) {
  process.stderr.write(`cato-logview: ${message}\n`);
  process.exit(code);
}

/** Parse `--flag value`, `--flag=value` and boolean flags; repeatable flags collect arrays. */
function parseArgs(argv, spec) {
  const options = {};
  const positional = [];
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (!argument.startsWith('--') || argument === '-') {
      positional.push(argument);
      continue;
    }
    const [name, inline] = argument.slice(2).split(/=(.*)/s, 2);
    const kind = spec[name];
    if (!kind) throw new UsageError(`unknown option --${name}`);
    if (kind === 'flag') {
      if (inline !== undefined) throw new UsageError(`--${name} takes no value`);
      options[name] = true;
      continue;
    }
    const value = inline !== undefined ? inline : argv[++index];
    if (value === undefined) throw new UsageError(`--${name} needs a value`);
    if (kind === 'list') (options[name] ||= []).push(value);
    else options[name] = value;
  }
  return { options, positional };
}

function readToken() {
  const fromEnv = process.env.CATO_LOGVIEW_TOKEN;
  let token = fromEnv;
  if (!token) {
    try {
      token = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    } catch {
      fail(
        `no agent token at ${TOKEN_FILE}.\n` +
          'Install or update the live-logs service from the viewer (Live Logs setup, or ' +
          'Settings > Live Logs > Reinstall / Update), then try again.',
      );
    }
  }
  if (!/^[A-Za-z0-9-]{16,128}$/.test(token)) fail('the agent token is malformed.');
  return token;
}

async function call(token, method, route, body) {
  let response;
  try {
    response = await fetch(`${SERVICE}${route}`, {
      method,
      headers: {
        'X-Agent-Token': token,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body,
      signal: AbortSignal.timeout(90_000),
    });
  } catch {
    fail(
      `cannot reach the live-logs service on 127.0.0.1:${PORT}. Install it from the viewer ` +
        '(Live Logs setup) and make sure it is running.',
    );
  }
  let reply;
  try {
    reply = await response.json();
  } catch {
    fail(`the service answered ${response.status} without JSON.`);
  }
  return { status: response.status, reply };
}

/** Open the viewer in the default browser. The URL is validated; no shell is involved. */
function launchViewer(url) {
  const parsed = new URL(url);
  if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password)
    throw new UsageError('--viewer-url must be an http(s) URL');
  const target = parsed.href;
  const [command, args] =
    process.platform === 'darwin'
      ? ['open', [target]]
      : process.platform === 'win32'
        ? ['explorer.exe', [target]]
        : ['xdg-open', [target]];
  const child = spawn(command, args, { stdio: 'ignore', detached: true });
  child.on('error', () => {});
  child.unref();
}

async function waitForViewer(token, seconds) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const { reply } = await call(token, 'GET', '/agent/status');
    if (reply && reply.viewers > 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

/** Make sure a viewer tab is listening, opening one if needed. */
async function ensureViewer(token, options) {
  const { status, reply } = await call(token, 'GET', '/agent/status');
  if (status === 401) fail(reply.error || 'the agent token was refused.');
  if (status !== 200) fail(reply.error || `the service answered ${status}.`);
  if (reply.viewers > 0) return;
  if (options['no-launch']) return;
  const url = options['viewer-url'] || process.env.CATO_LOGVIEW_URL || DEFAULT_VIEWER_URL;
  process.stderr.write(`cato-logview: opening the viewer at ${url}\n`);
  launchViewer(url);
  const seconds = Number(options.wait ?? 30);
  if (!Number.isFinite(seconds) || seconds < 0) throw new UsageError('--wait must be seconds');
  if (!(await waitForViewer(token, seconds)))
    fail(
      'no viewer connected. Open the viewer in the browser you paired with Live Logs ' +
        '(or pass --viewer-url for a dev viewer), then run this again.',
    );
}

function readLogFile(file) {
  const name = path.basename(file);
  if (!LOG_NAME.test(name)) throw new UsageError(`${file}: only .log, .txt and .ips files can be embedded`);
  let content;
  try {
    content = new TextDecoder('utf-8', { fatal: false }).decode(fs.readFileSync(file));
  } catch (error) {
    throw new UsageError(`${file}: ${error.message}`);
  }
  return { name, content };
}

function readSessionInput(source) {
  try {
    return source === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(source, 'utf8');
  } catch (error) {
    throw new UsageError(`${source}: ${error.message}`);
  }
}

async function commandOpen(argv) {
  const { options, positional } = parseArgs(argv, {
    log: 'list',
    title: 'value',
    'viewer-url': 'value',
    wait: 'value',
    'no-launch': 'flag',
  });
  if (positional.length > 1) throw new UsageError('open takes one session file');
  if (!positional.length && !options.log) throw new UsageError('open needs a session file or --log');

  let session = { format: 'cato-log-research', version: 1 };
  if (positional.length) {
    try {
      session = JSON.parse(readSessionInput(positional[0]));
    } catch (error) {
      if (error instanceof UsageError) throw error;
      throw new UsageError(`${positional[0]} is not valid JSON`);
    }
    if (!session || typeof session !== 'object' || Array.isArray(session))
      throw new UsageError('the session must be a JSON object');
  }
  if (options.title) session.title = options.title;
  if (options.log) {
    const embedded = Array.isArray(session.logs) ? session.logs : [];
    session.logs = [...embedded, ...options.log.map(readLogFile)];
  }
  const body = JSON.stringify(session);
  if (Buffer.byteLength(body) > MAX_SESSION_BYTES)
    fail(
      `the session is ${(Buffer.byteLength(body) / 1048576).toFixed(1)} MB; the limit is 16 MB. ` +
        'Embed only the relevant part of large logs.',
    );

  const token = readToken();
  await ensureViewer(token, options);
  const { reply } = await call(token, 'POST', '/agent/session', body);
  report(reply);
}

async function commandGoto(argv) {
  const { options, positional } = parseArgs(argv, {
    source: 'value',
    file: 'value',
    line: 'value',
    time: 'value',
    contains: 'value',
    select: 'flag',
    'no-highlight': 'flag',
  });
  if (positional.length) throw new UsageError(`unexpected argument ${positional[0]}`);
  const anchor = {};
  if (options.source) anchor.source = options.source;
  if (options.file) anchor.file = options.file;
  if (options.line !== undefined) {
    if (!/^\d+$/.test(options.line)) throw new UsageError('--line must be a positive number');
    anchor.line = Number(options.line);
  }
  if (options.time) anchor.timestamp = options.time;
  if (options.contains) anchor.contains = options.contains;
  if (anchor.line === undefined && !anchor.timestamp && !anchor.contains)
    throw new UsageError('goto needs --line, --time or --contains');

  const token = readToken();
  const { reply } = await call(
    token,
    'POST',
    '/agent/command',
    JSON.stringify({
      action: 'goto',
      anchor,
      ...(options.select ? { select: true } : {}),
      ...(options['no-highlight'] ? { highlight: false } : {}),
    }),
  );
  report(reply);
}

async function commandStatus() {
  const token = readToken();
  const { reply } = await call(token, 'GET', '/agent/status');
  report(reply);
}

function report(reply) {
  process.stdout.write(`${JSON.stringify(reply, null, 2)}\n`);
  if (!reply || reply.ok !== true) process.exit(1);
  if (reply.focus && reply.focus.ok !== true) process.exit(1);
}

const USAGE = `Usage:
  cato-logview status
  cato-logview open <session.json | -> [--log <file>]... [--title <text>]
                    [--viewer-url <url>] [--wait <seconds>] [--no-launch]
  cato-logview open --log <file> [--log <file>]... [--title <text>]
  cato-logview goto [--source <tab>] [--file <name>] [--line <n>] [--time <timestamp>]
                    [--contains <text>] [--select] [--no-highlight]
`;

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  try {
    if (command === 'open') await commandOpen(rest);
    else if (command === 'goto') await commandGoto(rest);
    else if (command === 'status') await commandStatus();
    else if (command === 'help' || command === '--help' || command === '-h' || !command) {
      process.stdout.write(USAGE);
      if (!command) process.exit(2);
    } else throw new UsageError(`unknown command ${command}`);
  } catch (error) {
    if (error instanceof UsageError) fail(`${error.message}\n\n${USAGE}`);
    throw error;
  }
}

if (require.main === module) main();

module.exports = { parseArgs, readLogFile, launchViewer, UsageError };
