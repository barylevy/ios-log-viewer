import { useEffect, useRef, useState } from 'react';
import type { GotoResult, SessionResult } from '../useResearchSession';
import { LIVE_SERVER_WS, PAIRING_TOKEN_CHANGED, readPairingToken } from './liveLogsServer';

/**
 * The viewer's side of the AI research relay (see scripts/live-logs-server.js).
 *
 * When this browser is paired with the local live-logs service, keep a
 * 'cato-research' WebSocket open to it. Local tools POST sessions and goto
 * commands to the service, which forwards them here; each is applied through
 * the same validated path as an opened session file, and the result is sent back.
 *
 * Protocol:
 *   service → viewer  { type: 'agent', id, action: 'openSession', payloadText }
 *                     { type: 'agent', id, action: 'goto', payload }
 *   viewer → service  { type: 'agent-result', id, result }
 */

// 25 warnings of at most ~800 UTF-16 code units fit below 64 KiB in UTF-8.
const MAX_WARNINGS_IN_REPLY = 25;
const RETRY_MIN_MS = 2000;
const RETRY_MAX_MS = 60_000;

export interface AgentHandlers {
  openSession: (input: unknown) => Promise<SessionResult>;
  goto: (input: unknown) => Promise<GotoResult>;
}

/** Keep replies small: the service accepts at most 64 KiB per message. */
function compactResult(result: SessionResult | GotoResult): SessionResult | GotoResult {
  if (!('warnings' in result) || result.warnings.length <= MAX_WARNINGS_IN_REPLY) return result;
  const extra = result.warnings.length - MAX_WARNINGS_IN_REPLY;
  return {
    ...result,
    warnings: [
      ...result.warnings.slice(0, MAX_WARNINGS_IN_REPLY),
      `…and ${extra} more (shown in the viewer).`,
    ],
  };
}

/** Validate a relayed request; anything malformed is dropped without a reply. */
export function readAgentRequest(
  data: unknown,
): { id: string; action: 'openSession' | 'goto'; input: unknown } | null {
  if (typeof data !== 'string') return null;
  let message: unknown;
  try {
    message = JSON.parse(data);
  } catch {
    return null;
  }
  if (!message || typeof message !== 'object' || Array.isArray(message)) return null;
  const { type, id, action, payload, payloadText } = message as Record<string, unknown>;
  if (type !== 'agent' || typeof id !== 'string' || !/^[a-f0-9]{16,64}$/.test(id)) return null;
  if (action === 'openSession' && typeof payloadText === 'string')
    return { id, action, input: payloadText };
  if (action === 'goto' && payload && typeof payload === 'object')
    return { id, action, input: payload };
  return null;
}

export default function useAgentChannel(handlers: AgentHandlers) {
  const [connected, setConnected] = useState(false);
  const handlersRef = useRef(handlers);
  useEffect(() => {
    handlersRef.current = handlers;
  });

  useEffect(() => {
    // Only a browser that went through Live Logs setup has a token; others never
    // contact localhost.
    let socket: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let delay = RETRY_MIN_MS;
    let stopped = false;
    let activeToken: string | null = null;

    const scheduleRetry = () => {
      if (stopped || retryTimer) return;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        connect();
      }, delay);
      delay = Math.min(delay * 2, RETRY_MAX_MS);
    };

    function connect() {
      const token = readPairingToken();
      activeToken = token;
      if (stopped || !token) return;
      const ws = new WebSocket(LIVE_SERVER_WS, ['cato-research', token]);
      socket = ws;
      ws.onopen = () => {
        if (stopped || socket !== ws) return;
        delay = RETRY_MIN_MS;
        setConnected(true);
      };
      ws.onmessage = async (event) => {
        if (stopped || socket !== ws) return;
        const request = readAgentRequest(event.data);
        if (!request) return;
        const { openSession, goto } = handlersRef.current;
        const result =
          request.action === 'openSession'
            ? await openSession(request.input)
            : await goto(request.input);
        if (ws.readyState === WebSocket.OPEN)
          ws.send(
            JSON.stringify({ type: 'agent-result', id: request.id, result: compactResult(result) }),
          );
      };
      ws.onclose = () => {
        if (stopped || socket !== ws) return;
        socket = null;
        setConnected(false);
        scheduleRetry();
      };
    }

    // Retry promptly when the user comes back to the tab.
    const onVisible = () => {
      if (document.visibilityState !== 'visible' || socket || stopped) return;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      delay = RETRY_MIN_MS;
      connect();
    };
    const onPairingChanged = () => {
      if (readPairingToken() === activeToken) return;
      const previous = socket;
      socket = null;
      previous?.close();
      setConnected(false);
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      delay = RETRY_MIN_MS;
      connect();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener(PAIRING_TOKEN_CHANGED, onPairingChanged);
    window.addEventListener('storage', onPairingChanged);
    connect();
    return () => {
      stopped = true;
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener(PAIRING_TOKEN_CHANGED, onPairingChanged);
      window.removeEventListener('storage', onPairingChanged);
      if (retryTimer) clearTimeout(retryTimer);
      socket?.close();
    };
  }, []);

  return { connected };
}
