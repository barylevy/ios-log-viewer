import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { readAgentRequest } from '../utils/useAgentChannel';

const require = createRequire(import.meta.url);
const {
  handleAgentRequest,
  handleViewerMessage,
  failPendingFor,
  loadOrCreateAgentToken,
  handleRequest,
} = require('../../../scripts/live-logs-server.js');
const { parseArgs, readLogFile, UsageError } = require('../../../scripts/cato-logview.js');

const AGENT = 'agent-token-0123456789';

function request(method: string, url: string, headers: Record<string, string>, body = '') {
  const stream = Readable.from(body ? [Buffer.from(body)] : []) as Readable & {
    method: string;
    url: string;
    headers: Record<string, string>;
  };
  stream.method = method;
  stream.url = url;
  stream.headers = { host: 'localhost:4000', ...headers };
  return stream;
}

function response() {
  let resolve: (value: { status: number; body: Record<string, unknown> }) => void;
  const done = new Promise<{ status: number; body: Record<string, unknown> }>((r) => (resolve = r));
  let status = 0;
  return {
    done,
    setHeader: vi.fn(),
    writeHead: vi.fn((code: number) => (status = code)),
    end: vi.fn((text: string) => resolve({ status, body: text ? JSON.parse(text) : {} })),
  };
}

function viewer(sequence: number) {
  return { research: true, readyState: 1, sequence, send: vi.fn() };
}

const agentHeaders = { 'x-agent-token': AGENT, 'content-type': 'application/json' };

describe('agent relay access control', () => {
  it('refuses requests from web pages, even with the right token', async () => {
    const res = response();
    handleAgentRequest(
      request('GET', '/agent/status', { ...agentHeaders, origin: 'http://localhost:3000' }),
      res,
      '/agent/status',
      AGENT,
      [],
    );
    expect((await res.done).status).toBe(403);
  });

  it('requires the agent token, not a viewer pairing token', async () => {
    const res = response();
    handleAgentRequest(
      request('GET', '/agent/status', { 'x-agent-token': 'wrong-token-0123456789' }),
      res,
      '/agent/status',
      AGENT,
      [],
    );
    expect((await res.done).status).toBe(401);
  });

  it('routes /agent/* before the viewer-token check and still checks the host', async () => {
    const res = response();
    handleRequest(
      { ...request('GET', '/agent/status', {}), headers: { host: 'evil.test:4000' } },
      res,
    );
    expect((await res.done).status).toBe(403);
  });

  it('reports how many viewers are listening', async () => {
    const res = response();
    handleAgentRequest(request('GET', '/agent/status', agentHeaders), res, '/agent/status', AGENT, [
      viewer(1),
      { research: false, readyState: 1 },
    ]);
    expect(await res.done).toEqual({ status: 200, body: { ok: true, version: 1, viewers: 1 } });
  });

  it('answers 409 when no viewer is connected', async () => {
    const res = response();
    handleAgentRequest(
      request('POST', '/agent/session', agentHeaders, '{}'),
      res,
      '/agent/session',
      AGENT,
      [],
    );
    expect(await res.done).toMatchObject({ status: 409, body: { reason: 'no-viewer' } });
  });

  it('rejects unknown commands and non-JSON content types', async () => {
    const bad = response();
    handleAgentRequest(
      request('POST', '/agent/command', agentHeaders, '{"action":"rm"}'),
      bad,
      '/agent/command',
      AGENT,
      [viewer(1)],
    );
    expect((await bad.done).status).toBe(400);
    const type = response();
    handleAgentRequest(
      request(
        'POST',
        '/agent/command',
        { 'x-agent-token': AGENT, 'content-type': 'text/plain' },
        '{}',
      ),
      type,
      '/agent/command',
      AGENT,
      [viewer(1)],
    );
    expect((await type.done).status).toBe(415);
  });

  it('refuses oversized sessions from their declared length', async () => {
    const res = response();
    handleAgentRequest(
      request('POST', '/agent/session', {
        ...agentHeaders,
        'content-length': String(17 * 1024 * 1024),
      }),
      res,
      '/agent/session',
      AGENT,
      [viewer(1)],
    );
    expect((await res.done).status).toBe(413);
  });
});

describe('agent relay round trip', () => {
  it('forwards a session as text to the newest viewer and returns its reply', async () => {
    const older = viewer(1);
    const newer = viewer(2);
    const res = response();
    handleAgentRequest(
      request('POST', '/agent/session', agentHeaders, '{"format":"cato-log-research"}'),
      res,
      '/agent/session',
      AGENT,
      [older, newer],
    );
    await vi.waitFor(() => expect(newer.send).toHaveBeenCalled());
    expect(older.send).not.toHaveBeenCalled();
    const sent = JSON.parse(newer.send.mock.calls[0][0]);
    expect(sent).toMatchObject({
      type: 'agent',
      action: 'openSession',
      payloadText: '{"format":"cato-log-research"}',
    });

    // Another socket cannot answer for this viewer.
    handleViewerMessage(older, JSON.stringify({ type: 'agent-result', id: sent.id, result: {} }));
    handleViewerMessage(
      newer,
      JSON.stringify({ type: 'agent-result', id: sent.id, result: { ok: true, notesAdded: 2 } }),
    );
    expect(await res.done).toEqual({ status: 200, body: { ok: true, notesAdded: 2 } });
  });

  it('forwards goto as an object and fails pending requests when the viewer closes', async () => {
    const tab = viewer(5);
    const res = response();
    handleAgentRequest(
      request('POST', '/agent/command', agentHeaders, '{"action":"goto","anchor":{"line":3}}'),
      res,
      '/agent/command',
      AGENT,
      [tab],
    );
    await vi.waitFor(() => expect(tab.send).toHaveBeenCalled());
    expect(JSON.parse(tab.send.mock.calls[0][0])).toMatchObject({
      action: 'goto',
      payload: { anchor: { line: 3 } },
    });
    failPendingFor(tab);
    expect(await res.done).toMatchObject({ status: 502, body: { reason: 'viewer-closed' } });
  });
});

describe('agent token file', () => {
  it('is created once, private, and reused', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'agent-')), 'nested', 'agent-token');
    const first = loadOrCreateAgentToken(file);
    expect(first).toMatch(/^[a-f0-9]{48}$/);
    expect(loadOrCreateAgentToken(file)).toBe(first);
    expect(readFileSync(file, 'utf8').trim()).toBe(first);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});

describe('viewer side of the relay', () => {
  it('accepts only well-formed requests', () => {
    const id = 'a'.repeat(24);
    expect(
      readAgentRequest(
        JSON.stringify({ type: 'agent', id, action: 'openSession', payloadText: '{}' }),
      ),
    ).toEqual({ id, action: 'openSession', input: '{}' });
    expect(
      readAgentRequest(
        JSON.stringify({ type: 'agent', id, action: 'goto', payload: { anchor: {} } }),
      ),
    ).toEqual({ id, action: 'goto', input: { anchor: {} } });
    for (const bad of [
      'not json',
      JSON.stringify({ type: 'agent', id: 'x', action: 'goto', payload: {} }),
      JSON.stringify({ type: 'agent', id, action: 'eval', payload: {} }),
      JSON.stringify({ type: 'agent', id, action: 'openSession', payload: {} }),
      JSON.stringify({ type: 'initial', id, action: 'goto', payload: {} }),
    ])
      expect(readAgentRequest(bad)).toBeNull();
  });
});

describe('cato-logview CLI', () => {
  it('parses repeatable, inline, and boolean options', () => {
    const spec = { log: 'list', title: 'value', select: 'flag' };
    expect(
      parseArgs(['s.json', '--log', 'a.log', '--log=b.log', '--title=x=y', '--select'], spec),
    ).toEqual({
      options: { log: ['a.log', 'b.log'], title: 'x=y', select: true },
      positional: ['s.json'],
    });
    expect(() => parseArgs(['--nope'], spec)).toThrow(UsageError);
    expect(() => parseArgs(['--select=1'], spec)).toThrow(UsageError);
  });
  it('embeds only log-like files, by base name', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-'));
    const file = join(dir, 'CatoClient.log');
    require('node:fs').writeFileSync(file, 'line one\n');
    expect(readLogFile(file)).toEqual({ name: 'CatoClient.log', content: 'line one\n' });
    expect(() => readLogFile(join(dir, 'secrets.json'))).toThrow(UsageError);
  });
});
