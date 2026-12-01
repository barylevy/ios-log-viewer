import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import useResearchSession, { type ResearchSessionDeps } from '../useResearchSession';
import { parseLogContent } from '../LogParser';

function dependencies(): ResearchSessionDeps {
  return {
    files: [{ id: 'client.log', name: 'client.log', fileObj: new File(['log'], 'client.log') }],
    currentFileName: 'client.log',
    allFileLogs: {},
    filteredLogs: [],
    isBusy: false,
    isFileLoading: () => false,
    loadFile: vi.fn(),
    clearTabs: vi.fn(),
    requestFileLoad: vi.fn(),
    showTab: vi.fn(),
    updateFilters: vi.fn(),
    addResearchNotes: vi.fn(),
    setSelectedLog: vi.fn(),
  };
}

it('loads an unopened tab before resolving goto', async () => {
  const deps = dependencies();
  let loading = false;
  deps.isFileLoading = () => loading;
  deps.requestFileLoad = vi.fn(() => {
    loading = true;
  });
  const { result, rerender } = renderHook((input) => useResearchSession(input), {
    initialProps: deps,
  });
  let reply!: ReturnType<typeof result.current.goto>;
  act(() => {
    reply = result.current.goto({ anchor: { source: 'client.log', line: 1 } });
  });
  expect(deps.requestFileLoad).toHaveBeenCalledExactlyOnceWith('client.log', deps.files[0].fileObj);
  const logs = parseLogContent('2026-11-18 10:00:00:000 [Tunnel:1] [I] [t:1] [p:2] tunnel up');
  loading = false;
  rerender({ ...deps, allFileLogs: { 'client.log': logs }, filteredLogs: logs });
  expect(await reply).toMatchObject({ ok: true, line: 1, visible: true });
});

it('returns not-found if parsing the requested tab fails', async () => {
  let loading = false;
  const deps = dependencies();
  deps.isFileLoading = () => loading;
  deps.requestFileLoad = vi.fn(() => {
    loading = true;
  });
  const { result, rerender } = renderHook((input) => useResearchSession(input), {
    initialProps: deps,
  });
  let reply!: ReturnType<typeof result.current.goto>;
  act(() => {
    reply = result.current.goto({ anchor: { line: 1 } });
  });
  loading = false;
  rerender({ ...deps });
  expect(await reply).toEqual({ ok: false, reason: 'not-found' });
  expect(deps.requestFileLoad).toHaveBeenCalledOnce();
});
