import { forwardRef, useImperativeHandle, type ReactNode } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import App from '../App';
import type { LogRecord } from '../domain/logRecord';
import { clearSession } from '../utils/sessionStorage';

const scrollToIndex = vi.hoisted(() => vi.fn());

vi.mock('react-virtuoso', () => ({
  Virtuoso: forwardRef<
    { scrollToIndex: () => void },
    { data: LogRecord[]; itemContent: (index: number, log: LogRecord) => ReactNode }
  >(({ data, itemContent }, ref) => {
    useImperativeHandle(ref, () => ({ scrollToIndex }));
    return (
      <div>
        {data.map((log, index) => (
          <div key={log.id}>{itemContent(index, log)}</div>
        ))}
      </div>
    );
  }),
}));

beforeEach(async () => {
  scrollToIndex.mockClear();
  localStorage.clear();
  sessionStorage.clear();
  await clearSession(true);
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
});

const content = [
  '2026-11-18 10:00:00:000 [Tunnel:1] [I] [t:1] [p:2] tunnel up',
  '2026-11-18 10:02:13:441 [Tunnel:2] [E] [t:1] [p:2] keepalive timeout',
  '2026-11-18 10:02:14:000 [Tunnel:3] [I] [t:1] [p:2] reconnecting',
  '2026-11-18 10:09:00:000 [Dns:4] [W] [t:1] [p:2] late dns retry',
].join('\n');

const session = {
  format: 'cato-log-research',
  version: 1,
  title: 'Tunnel drops after sleep',
  summary: 'Keepalive expired <b>4s</b> after wake.',
  logs: [{ name: 'CatoClient.log', content }],
  view: { range: { from: '2026-11-18T10:00:00', to: '2026-11-18T10:05:00' } },
  notes: [
    {
      anchor: { timestamp: '2026-11-18T10:02:13.441', contains: 'keepalive' },
      title: 'Root cause',
      body: 'Expired after wake.',
      severity: 'high',
    },
    { anchor: { source: 'nope.log', line: 1 }, title: 'Lost note' },
  ],
  focus: { anchor: { line: 3, contains: 'reconnecting' } },
};

async function waitForApi() {
  await waitFor(() => expect(window.catoLogViewer).toBeDefined());
  return window.catoLogViewer!;
}

/** Commands resolve only after React renders, so wait outside act() rather than inside it. */
async function settle<T>(promise: Promise<T>): Promise<T> {
  let value: { result: T } | undefined;
  void promise.then((result) => (value = { result }));
  await waitFor(() => expect(value).toBeDefined());
  return value!.result;
}

it('opens a session: loads logs, filters by time, pins notes, scrolls, and reports back', async () => {
  render(<App />);
  const api = await waitForApi();
  const result = await settle(api.openSession(session));

  expect(result).toMatchObject({
    ok: true,
    source: 'CatoClient.log',
    notesAdded: 1,
    focus: { ok: true, line: 3, match: 'line', exact: true, visible: true },
  });
  expect(result.warnings).toEqual(['No open log matches source "nope.log".']);

  // The time range hides the 10:09 record.
  expect(screen.getByText('reconnecting')).toBeInTheDocument();
  expect(screen.queryByText('late dns retry')).not.toBeInTheDocument();

  // The note is an AI-marked sticky, and the summary renders as text, not HTML.
  expect(screen.getByRole('button', { name: /AI note.*Root cause/ })).toBeInTheDocument();
  const banner = screen.getByRole('region', { name: 'AI research session' });
  expect(banner).toHaveTextContent('Tunnel drops after sleep');
  expect(banner).toHaveTextContent('Keepalive expired <b>4s</b> after wake.');
  expect(banner.querySelector('b')).toBeNull();

  await waitFor(() =>
    expect(scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 2 })),
  );
});

it('goto reports where it landed and when the line is hidden by filters', async () => {
  render(<App />);
  const api = await waitForApi();
  await settle(api.openSession({ ...session, notes: [], focus: undefined }));

  expect(await settle(api.goto({ anchor: { contains: 'late dns retry' } }))).toMatchObject({
    ok: true,
    line: 4,
    visible: false,
  });

  expect(await settle(api.goto({ anchor: { contains: 'not in the log' } }))).toEqual({
    ok: false,
    reason: 'not-found',
  });

  expect(await settle(api.goto({ anchor: { source: 'missing.log', line: 1 } }))).toEqual({
    ok: false,
    reason: 'source-not-found',
  });

  expect(await settle(api.goto({ anchor: {} }))).toMatchObject({ ok: false, reason: 'invalid' });
});

it('shows a readable error for an invalid session instead of changing the view', async () => {
  render(<App />);
  const api = await waitForApi();
  const result = await settle(api.openSession('{"format":"cato-log-research","version":9}'));
  expect(result).toMatchObject({ ok: false });
  expect(screen.getByRole('region', { name: 'AI research session' })).toHaveTextContent(
    'Unsupported research session version 9.',
  );
});

it('does not focus a different file when the requested focus source is missing', async () => {
  render(<App />);
  const api = await waitForApi();
  const result = await settle(
    api.openSession({
      ...session,
      notes: [],
      focus: { anchor: { source: 'missing.log', line: 2 } },
    }),
  );
  expect(result.focus).toEqual({ ok: false, reason: 'source-not-found' });
  expect(result.warnings).toContain('No open log matches source "missing.log".');
});

it('applies a dropped session after loading the log files dropped with it', async () => {
  const { container } = render(<App />);
  await waitForApi();
  const sessionFile = new File(
    [
      JSON.stringify({
        format: 'cato-log-research',
        version: 1,
        title: 'Dropped investigation',
        view: { source: 'client' },
        notes: [{ anchor: { contains: 'keepalive timeout' }, title: 'Dropped evidence' }],
      }),
    ],
    'findings.json',
    { type: 'application/json' },
  );
  fireEvent.drop(container.querySelector('.viewer-shell')!, {
    dataTransfer: { types: ['Files'], files: [sessionFile, new File([content], 'client.log')] },
  });
  expect(
    await screen.findByRole('button', { name: /AI note.*Dropped evidence/ }),
  ).toBeInTheDocument();
  expect(screen.getByRole('region', { name: 'AI research session' })).not.toHaveTextContent(
    'No open log',
  );
});

it('shows the focus tab when several logs are embedded, not the first tab alphabetically', async () => {
  render(<App />);
  const api = await waitForApi();
  const result = await settle(
    api.openSession({
      format: 'cato-log-research',
      version: 1,
      logs: [
        {
          name: 'app_log.txt',
          content: '2026-11-18 10:00:00:000 [App:1] [I] [t:1] [p:2] app woke up',
        },
        { name: 'extension_log.txt', content },
      ],
      focus: { anchor: { source: 'extension_log.txt', contains: 'keepalive timeout' } },
    }),
  );
  expect(result).toMatchObject({
    ok: true,
    source: 'extension_log.txt',
    focus: { ok: true, line: 2, exact: true },
  });
  expect(screen.getByText('keepalive timeout')).toBeInTheDocument();
  expect(screen.queryByText('app woke up')).not.toBeInTheDocument();
});
