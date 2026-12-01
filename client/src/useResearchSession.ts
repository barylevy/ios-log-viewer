import { useCallback, useEffect, useRef, useState } from 'react';
import { findNearestLogIndex } from './domain/logNavigation';
import type { LogFilters, LogRecord } from './domain/logRecord';
import {
  decodeSessionFragment,
  parseResearchSessionText,
  readFocus,
  readResearchSession,
  SESSION_LIMITS,
  resolveAnchor,
  resolveSourceTab,
  type AnchorMatch,
  type ResearchFocus,
  type ResearchSession,
} from './domain/researchSession';
import type { ViewerFile } from './domain/viewerTypes';
import type { ResearchNoteInput } from './useLogsModel';
import { readFileText } from './utils/readFileText';

const COMBINED_VIEW = 'Combined Files';
/** LogListView repositions on tab change after 100 ms; scroll after it so ours wins. */
const SCROLL_DELAY_MS = 300;

export type GotoResult =
  | {
      ok: true;
      source: string;
      line: number;
      timestamp: string;
      match: AnchorMatch;
      exact: boolean;
      visible: boolean;
      deltaMs: number | null;
    }
  | { ok: false; reason: 'invalid' | 'source-not-found' | 'not-found'; error?: string };

export interface SessionResult {
  ok: boolean;
  error?: string;
  source?: string;
  notesAdded: number;
  warnings: string[];
  focus?: GotoResult;
}

export interface ResearchBanner {
  title: string;
  summary: string;
  warnings: string[];
  error?: string;
}

interface PendingSession {
  session: ResearchSession;
  stage: 'load' | 'wait';
  requested: Set<string>;
  resolve: (result: SessionResult) => void;
}

interface FocusRequest {
  fileId: string;
  focus: ResearchFocus;
  resolve: (result: GotoResult) => void;
  requested?: boolean;
}

export interface ResearchSessionDeps {
  files: ViewerFile[];
  allFileLogs: Record<string, LogRecord[]>;
  filteredLogs: LogRecord[];
  currentFileName: string | null;
  isBusy: boolean;
  isFileLoading: (fileId: string) => boolean;
  loadFile: (file: File) => void;
  clearTabs: () => void;
  requestFileLoad: (fileId: string, input: File | File[]) => void;
  showTab: (fileId: string) => void;
  updateFilters: (changes: Partial<LogFilters>) => void;
  addResearchNotes: (fileId: string, notes: readonly ResearchNoteInput[]) => void;
  setSelectedLog: (record: LogRecord | null) => void;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Applies AI research sessions to the viewer: loads embedded logs, sets filters, pins notes,
 * and scrolls to a focus line. Also exposes `window.catoLogViewer` so a host (the macOS
 * client bridge, the local live-logs service, or a test harness) can drive the same commands.
 */
export default function useResearchSession(deps: ResearchSessionDeps) {
  const [pending, setPending] = useState<PendingSession | null>(null);
  const [focusRequest, setFocusRequest] = useState<FocusRequest | null>(null);
  const [banner, setBanner] = useState<ResearchBanner | null>(null);
  const depsRef = useRef(deps);
  depsRef.current = deps;

  const tabs = useCallback(
    () =>
      depsRef.current.files
        .filter((file) => file.id !== COMBINED_VIEW)
        .map((file) => ({ id: file.id, name: file.name })),
    [],
  );

  const openSession = useCallback((session: ResearchSession): Promise<SessionResult> => {
    return new Promise((resolve) => {
      setPending((previous) => {
        previous?.resolve({
          ok: false,
          error: 'Replaced by a newer research session.',
          notesAdded: 0,
          warnings: [],
        });
        return {
          session,
          stage: session.logs.length ? 'load' : 'wait',
          requested: new Set(),
          resolve,
        };
      });
      if (session.logs.length && session.replaceTabs) depsRef.current.clearTabs();
    });
  }, []);

  const showError = useCallback((error: string) => {
    setBanner({ title: 'Research session not opened', summary: '', warnings: [], error });
  }, []);

  /** Parse untrusted input (object or JSON text) and open it; never throws. */
  const openUntrustedSession = useCallback(
    async (input: unknown): Promise<SessionResult> => {
      let session: ResearchSession;
      try {
        session =
          typeof input === 'string' ? parseResearchSessionText(input) : readResearchSession(input);
      } catch (error) {
        showError(describe(error));
        return { ok: false, error: describe(error), notesAdded: 0, warnings: [] };
      }
      return openSession(session);
    },
    [openSession, showError],
  );

  const openSessionFile = useCallback(
    async (file: File): Promise<SessionResult> => {
      try {
        if (file.size > SESSION_LIMITS.textBytes)
          throw new Error('The research session is too large.');
        return await openUntrustedSession(await readFileText(file));
      } catch (error) {
        const message = describe(error);
        showError(message);
        return { ok: false, error: message, notesAdded: 0, warnings: [] };
      }
    },
    [openUntrustedSession, showError],
  );

  const goto = useCallback(
    (input: unknown): Promise<GotoResult> => {
      let focus: ResearchFocus | null;
      try {
        focus = readFocus(input, 'goto');
      } catch (error) {
        return Promise.resolve({ ok: false, reason: 'invalid', error: describe(error) });
      }
      if (!focus) return Promise.resolve({ ok: false, reason: 'invalid', error: 'goto is empty.' });
      const { currentFileName } = depsRef.current;
      const fileId = focus.anchor.source
        ? resolveSourceTab(tabs(), focus.anchor.source)
        : currentFileName !== COMBINED_VIEW
          ? currentFileName
          : null;
      if (!fileId) return Promise.resolve({ ok: false, reason: 'source-not-found' });
      depsRef.current.showTab(fileId);
      return new Promise((resolve) => {
        setFocusRequest((previous) => {
          previous?.resolve({ ok: false, reason: 'not-found', error: 'Replaced by a newer goto.' });
          return { fileId, focus, resolve };
        });
      });
    },
    [tabs],
  );

  // Stage 1: load embedded logs once the previous tabs are gone.
  useEffect(() => {
    if (!pending || pending.stage !== 'load' || deps.isBusy) return;
    if (pending.session.replaceTabs && deps.files.length) return;
    for (const log of pending.session.logs) {
      // lastModified 0 makes the tab id the plain file name, so `source` can name it.
      deps.loadFile(new File([log.content], log.name, { type: 'text/plain', lastModified: 0 }));
    }
    setPending({ ...pending, stage: 'wait' });
  }, [pending, deps]);

  // Stage 2: once every tab the session needs is parsed, apply view, notes, and focus.
  useEffect(() => {
    if (!pending || pending.stage !== 'wait' || deps.isBusy) return;
    const { session } = pending;
    const openTabs = tabs();
    if (session.logs.some((log) => !openTabs.some((tab) => tab.name === log.name))) return;

    const warnings: string[] = [];
    const resolveTab = (source: string | undefined, fallback: string | null) => {
      if (!source) return fallback;
      const id = resolveSourceTab(openTabs, source);
      if (!id) warnings.push(`No open log matches source "${source}".`);
      return id;
    };
    const current = deps.currentFileName !== COMBINED_VIEW ? deps.currentFileName : null;
    const defaultTab = session.logs.length
      ? resolveSourceTab(openTabs, session.logs[0].name)
      : current || openTabs[0]?.id || null;
    const viewTab = resolveTab(session.view?.source, defaultTab);
    const focusTab = session.focus ? resolveTab(session.focus.anchor.source, viewTab) : null;
    const activeTab = focusTab ?? viewTab;
    const noteTabs = session.notes.map((note) => resolveTab(note.anchor.source, viewTab));

    // Lazily loaded tabs (folders, groups) are parsed on demand; wait for them.
    const needed = new Set([activeTab, ...noteTabs].filter((id): id is string => !!id));
    let waiting = false;
    for (const id of needed) {
      if (deps.allFileLogs[id]) continue;
      const file = deps.files.find((entry) => entry.id === id);
      if (file?.fileObj && !pending.requested.has(id)) {
        pending.requested.add(id);
        deps.requestFileLoad(id, file.fileObj);
        waiting = true;
      } else if (deps.isFileLoading(id)) waiting = true;
    }
    if (waiting) return;

    const notesByTab = new Map<string, ResearchNoteInput[]>();
    session.notes.forEach((note, index) => {
      const tab = noteTabs[index];
      if (!tab) return;
      const resolution = resolveAnchor(deps.allFileLogs[tab] || [], note.anchor);
      if (!resolution) {
        warnings.push(`Note "${note.title}": no matching line.`);
        return;
      }
      if (!resolution.exact)
        warnings.push(
          `Note "${note.title}": exact line not found; pinned to the nearest line ${resolution.record.lineNumber}.`,
        );
      const list = notesByTab.get(tab) || [];
      list.push({
        record: resolution.record,
        title: note.title,
        body: note.body,
        severity: note.severity,
      });
      notesByTab.set(tab, list);
    });
    let notesAdded = 0;
    for (const [tab, notes] of notesByTab) {
      deps.addResearchNotes(tab, notes);
      notesAdded += notes.length;
    }

    if (activeTab) {
      deps.showTab(activeTab);
      // Dispatched after the tab switch, so the filters land on the tab being shown.
      if (session.view) deps.updateFilters(session.view.filters);
    } else if (session.view || session.focus) {
      warnings.push('No log is open to apply the view to.');
    }

    setBanner({ title: session.title, summary: session.summary, warnings });
    const finish = (focus?: GotoResult) =>
      pending.resolve({
        ok: true,
        source: activeTab ?? undefined,
        notesAdded,
        warnings,
        ...(focus ? { focus } : {}),
      });
    if (session.focus && focusTab) {
      setFocusRequest({ fileId: focusTab, focus: session.focus, resolve: finish });
    } else finish(session.focus ? { ok: false, reason: 'source-not-found' } : undefined);
    setPending(null);
  }, [pending, deps, tabs]);

  // Stage 3: scroll once the focus tab is active with its new filters applied.
  useEffect(() => {
    if (!focusRequest || deps.currentFileName !== focusRequest.fileId) return;
    const logs = deps.allFileLogs[focusRequest.fileId];
    if (!logs) {
      if (deps.isBusy || deps.isFileLoading(focusRequest.fileId)) return;
      const file = deps.files.find((entry) => entry.id === focusRequest.fileId);
      if (file?.fileObj && !focusRequest.requested) {
        deps.requestFileLoad(file.id, file.fileObj);
        setFocusRequest({ ...focusRequest, requested: true });
      } else {
        focusRequest.resolve({ ok: false, reason: 'not-found' });
        setFocusRequest(null);
      }
      return;
    }
    const { focus, resolve } = focusRequest;
    setFocusRequest(null);

    const resolution = resolveAnchor(logs, focus.anchor);
    if (!resolution) {
      resolve({ ok: false, reason: 'not-found' });
      return;
    }
    const { record } = resolution;
    let index = deps.filteredLogs.findIndex((log) => log.id === record.id);
    const visible = index >= 0;
    if (!visible) {
      window.dispatchEvent(
        new CustomEvent('showLogNotVisible', {
          detail: {
            lineNumber: record.lineNumber,
            message: `Line ${record.lineNumber} is hidden by the current filters; showing the nearest visible line.`,
          },
        }),
      );
      index = findNearestLogIndex(deps.filteredLogs, record.lineNumber);
    }
    if (index >= 0) {
      const target = deps.filteredLogs[index];
      setTimeout(() => {
        window.dispatchEvent(
          new CustomEvent('scrollToLogIndex', {
            detail: { index, logId: target.id, shouldHighlight: focus.highlight },
          }),
        );
      }, SCROLL_DELAY_MS);
    }
    if (focus.select && visible) deps.setSelectedLog(record);
    resolve({
      ok: true,
      source: focusRequest.fileId,
      line: record.lineNumber,
      timestamp: record.timestamp,
      match: resolution.match,
      exact: resolution.exact,
      visible,
      deltaMs: resolution.deltaMs,
    });
  }, [focusRequest, deps]);

  // `#research=<base64url JSON>` opens a session on load; the fragment never reaches a server.
  useEffect(() => {
    let text: string | null = null;
    try {
      text = decodeSessionFragment(window.location.hash);
    } catch (error) {
      showError(`The research link is invalid: ${describe(error)}`);
    }
    if (window.location.hash.startsWith('#research=')) {
      // Remove it so a reload does not re-apply notes the user may have edited.
      history.replaceState(null, '', window.location.pathname + window.location.search);
    }
    if (text !== null) void openUntrustedSession(text);
  }, [openUntrustedSession, showError]);

  // In-page API for hosts and automation. Same-origin only; it grants nothing new.
  useEffect(() => {
    const api = { version: 1, openSession: openUntrustedSession, goto };
    window.catoLogViewer = api;
    return () => {
      if (window.catoLogViewer === api) delete window.catoLogViewer;
    };
  }, [openUntrustedSession, goto]);

  return {
    banner,
    dismissBanner: useCallback(() => setBanner(null), []),
    openSession: openUntrustedSession,
    goto,
    openSessionFile,
    isApplying: pending !== null,
  };
}
