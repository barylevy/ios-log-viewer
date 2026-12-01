import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import useAgentChannel from '../utils/useAgentChannel';
import { getPairingToken, setPairingToken } from '../utils/liveLogsServer';

class Socket {
  static instances: Socket[] = [];
  static OPEN = 1;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  close = vi.fn(() => this.onclose?.());
  constructor(
    public url: string,
    public protocols: string[],
  ) {
    Socket.instances.push(this);
  }
}

beforeEach(() => {
  localStorage.clear();
  Socket.instances = [];
  vi.stubGlobal('WebSocket', Socket);
});
afterEach(() => vi.unstubAllGlobals());

it('connects after first-time setup and switches tokens without reconnecting for unrelated storage', () => {
  const { result, unmount } = renderHook(() =>
    useAgentChannel({
      openSession: vi.fn(),
      goto: vi.fn(),
    }),
  );
  expect(Socket.instances).toHaveLength(0);
  let token = '';
  act(() => {
    token = getPairingToken();
  });
  expect(Socket.instances[0].protocols).toEqual(['cato-research', token]);
  act(() => Socket.instances[0].onopen?.());
  expect(result.current.connected).toBe(true);
  act(() => window.dispatchEvent(new StorageEvent('storage', { key: 'logViewerFilters' })));
  expect(Socket.instances).toHaveLength(1);
  act(() => setPairingToken('replacement-token-0123456789'));
  expect(Socket.instances[0].close).toHaveBeenCalledOnce();
  expect(Socket.instances[1].protocols).toEqual(['cato-research', 'replacement-token-0123456789']);
  act(() => Socket.instances[1].onopen?.());
  // A late close event from the old socket must not disconnect the new one.
  act(() => Socket.instances[0].onclose?.());
  expect(result.current.connected).toBe(true);
  unmount();
  expect(Socket.instances[1].close).toHaveBeenCalledOnce();
});
