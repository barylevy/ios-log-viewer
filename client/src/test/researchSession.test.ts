import { describe, expect, it } from 'vitest';
import { parseLogContent } from '../LogParser';
import { compileQuery } from '../domain/logQuery';
import {
  decodeSessionFragment,
  encodeSessionFragment,
  looksLikeResearchSession,
  parseResearchSessionText,
  readResearchSession,
  resolveAnchor,
  resolveSourceTab,
} from '../domain/researchSession';

const base = { format: 'cato-log-research', version: 1 };
const logs = parseLogContent(
  [
    '2026-11-18 10:00:00:000 [Tunnel:1] [I] [t:1] [p:2] tunnel up',
    '2026-11-18 10:02:13:441 [Tunnel:2] [E] [t:1] [p:2] keepalive timeout',
    '2026-11-18 10:02:13:441 [Tunnel:3] [I] [t:1] [p:2] reconnecting',
    '2026-11-18 10:05:00:000 [Dns:4] [W] [t:1] [p:2] dns retry',
  ].join('\n'),
);

describe('research session validation', () => {
  it('accepts a complete session and folds the time range into the filter', () => {
    const session = readResearchSession({
      ...base,
      title: 'Tunnel drops',
      summary: 'Keepalive expired.',
      view: {
        range: { from: '2026-11-18T10:00:00', to: '2026-11-18T10:03:00' },
        filter: 'tunnel',
        search: 'timeout',
        levels: ['error', 'warning'],
        contextLines: 2,
      },
      notes: [
        {
          anchor: { timestamp: '2026-11-18T10:02:13.441', contains: 'keepalive' },
          title: 'Root cause',
          body: 'Expired after wake.',
          severity: 'high',
        },
      ],
      focus: { anchor: { line: 2 }, select: true },
    });
    const filters = session.view!.filters;
    expect(filters.searchQuery).toBe('timeout');
    expect(filters.logLevel).toEqual(['error', 'warning']);
    expect(filters.contextLines).toBe(2);
    const query = compileQuery(filters.searchText);
    expect(query.error).toBeNull();
    expect(query.timeStart).not.toBeNull();
    expect(query.timeEnd).not.toBeNull();
    expect(session.focus).toEqual({ anchor: { line: 2 }, select: true, highlight: true });
    expect(session.replaceTabs).toBe(false);
  });

  it.each([
    [{ format: 'other', version: 1 }, /format/],
    [{ ...base, version: 2 }, /version/],
    [{ ...base, surprise: true }, /Unknown field session.surprise/],
    [{ ...base, notes: [{ anchor: {}, title: 'x' }] }, /needs a line, timestamp, or contains/],
    [{ ...base, notes: [{ anchor: { line: 0 }, title: 'x' }] }, /positive whole number/],
    [{ ...base, notes: [{ anchor: { line: 1 }, title: '' }] }, /must not be empty/],
    [{ ...base, notes: [{ anchor: { line: 1 }, title: 'x', severity: 'bad' }] }, /severity/],
    [{ ...base, focus: { anchor: { timestamp: 'yesterday' } } }, /timestamp like/],
    [{ ...base, view: { range: { from: '2026-11-19', to: '2026-11-18' } } }, /not be after/],
    [{ ...base, view: { filter: '(', filterMode: 'regex' } }, /view.filter/],
    [{ ...base, view: { levels: ['loud'] } }, /log levels/],
    [{ ...base, logs: [{ name: '../etc/passwd.log', content: '' }] }, /plain .log/],
    [{ ...base, logs: [{ name: 'run.sh', content: '' }] }, /plain .log/],
    [
      {
        ...base,
        logs: [
          { name: 'a.log', content: '' },
          { name: 'a.log', content: '' },
        ],
      },
      /used twice/,
    ],
    [{ ...base, title: 'x'.repeat(201) }, /at most 200/],
  ])('rejects invalid input %#', (input, message) => {
    expect(() => readResearchSession(input)).toThrow(message);
  });

  it('defaults to replacing tabs when logs are embedded', () => {
    const session = readResearchSession({ ...base, logs: [{ name: 'a.log', content: 'x' }] });
    expect(session.replaceTabs).toBe(true);
  });

  it('sets explicit text modes for expressions so saved regex preferences cannot change them', () => {
    expect(
      readResearchSession({ ...base, view: { filter: 'a.b', search: 'c.d' } }).view?.filters,
    ).toMatchObject({
      filterMode: 'text',
      searchMode: 'text',
      filterCaseSensitive: false,
      searchCaseSensitive: false,
    });
  });

  it('reports malformed JSON without leaking parser details', () => {
    expect(() => parseResearchSessionText('{')).toThrow('not valid JSON');
  });

  it('round-trips the URL fragment, including non-ASCII text', () => {
    const json = JSON.stringify({ ...base, title: 'ניתוח — tunnel' });
    expect(decodeSessionFragment(encodeSessionFragment(json))).toBe(json);
    expect(decodeSessionFragment('#other=1')).toBeNull();
    expect(looksLikeResearchSession(json)).toBe(true);
    expect(looksLikeResearchSession('{"presets":[]}')).toBe(false);
  });
});

describe('anchor resolution', () => {
  it('prefers an exact line whose text matches', () => {
    const result = resolveAnchor(logs, { line: 2, contains: 'KEEPALIVE' });
    expect(result).toMatchObject({ match: 'line', exact: true });
    expect(result!.record.message).toContain('keepalive');
  });

  it('uses the timestamp plus text to pick between lines with equal times', () => {
    const result = resolveAnchor(logs, {
      timestamp: '2026-11-18T10:02:13.441',
      contains: 'reconnecting',
    });
    expect(result).toMatchObject({ match: 'timestamp', exact: true, deltaMs: 0 });
    expect(result!.record.message).toContain('reconnecting');
  });

  it('falls back from a stale line number to the timestamp', () => {
    const result = resolveAnchor(logs, {
      line: 999,
      timestamp: '2026-11-18T10:05:00',
      contains: 'dns',
    });
    expect(result).toMatchObject({ match: 'timestamp', exact: true });
  });

  it('finds text alone', () => {
    expect(resolveAnchor(logs, { contains: 'dns retry' })).toMatchObject({ match: 'contains' });
  });

  it('marks approximate positions as inexact', () => {
    expect(resolveAnchor(logs, { timestamp: '2026-11-18T10:04:59' })).toMatchObject({
      match: 'nearest-time',
      exact: false,
      deltaMs: 1000,
    });
    expect(resolveAnchor(logs, { line: 3, contains: 'missing' })).toMatchObject({
      match: 'nearest-line',
      exact: false,
    });
    expect(
      resolveAnchor(logs, { timestamp: '2026-11-18T10:04:59', contains: 'missing' }),
    ).toMatchObject({ match: 'nearest-time', exact: false });
    expect(resolveAnchor(logs, { contains: 'missing' })).toBeNull();
    expect(resolveAnchor([], { line: 1 })).toBeNull();
  });
});

describe('source resolution', () => {
  const tabs = [
    { id: 'CatoClient.log', name: 'CatoClient.log' },
    { id: 'CatoClient.dns.log', name: 'CatoClient.dns.log' },
    { id: 'live:tunnel', name: 'Tunnel' },
  ];
  it('matches ids, names, and live keys', () => {
    expect(resolveSourceTab(tabs, 'CatoClient.log')).toBe('CatoClient.log');
    expect(resolveSourceTab(tabs, 'catoclient.dns.log')).toBe('CatoClient.dns.log');
    expect(resolveSourceTab(tabs, 'tunnel')).toBe('live:tunnel');
    expect(resolveSourceTab(tabs, 'dns')).toBe('CatoClient.dns.log');
  });
  it('refuses ambiguous partial matches', () => {
    expect(resolveSourceTab(tabs, 'CatoClient')).toBeNull();
    expect(resolveSourceTab(tabs, 'nothing')).toBeNull();
  });
  it('requires an id when two tabs have the same exact name', () => {
    const duplicates = [
      { id: 'a/client.log', name: 'client.log' },
      { id: 'b/client.log', name: 'client.log' },
    ];
    expect(resolveSourceTab(duplicates, 'client.log')).toBeNull();
    expect(resolveSourceTab(duplicates, 'b/client.log')).toBe('b/client.log');
  });
});
