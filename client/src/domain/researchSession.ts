import { findNearestLogIndex } from './logNavigation';
import { compileQuery, updateQueryRange } from './logQuery';
import { readFilterData } from './filterPresets';
import type { LogFilters, LogRecord, NoteSeverity } from './logRecord';
import { parseTimestamp } from './timestamps';

/**
 * A research session is the contract between an AI investigation and the viewer:
 * which logs to show, how to filter them, which lines to annotate, and where to scroll.
 * Sessions come from outside the app (files, URLs, other tools), so every field is
 * whitelisted and bounded here before it reaches viewer state.
 */
export const RESEARCH_SESSION_FORMAT = 'cato-log-research';
export const RESEARCH_SESSION_VERSION = 1;

export const SESSION_LIMITS = {
  textBytes: 256 * 1024 * 1024,
  embeddedLogs: 50,
  notes: 500,
  title: 200,
  summary: 20_000,
  noteTitle: 120,
  noteBody: 4000,
  source: 512,
  contains: 500,
} as const;

export type { NoteSeverity };
const SEVERITIES: readonly NoteSeverity[] = ['info', 'low', 'medium', 'high', 'critical'];

/** Points at one log line. Every field is optional, but at least one must be present. */
export interface LogAnchor {
  /** Tab to search: a file name, tab id, or live source key. Defaults to the session's view source. */
  source?: string;
  /** Source file name inside a merged tab (records carry their own `sourceFile`). */
  file?: string;
  /** 1-based line number in the source file. Fastest, but changes if the file changes. */
  line?: number;
  /** ISO-style timestamp, e.g. 2026-11-18T10:02:13.441. Survives re-parsing and rotation. */
  timestamp?: string;
  /** Case-insensitive text the line must contain. Disambiguates lines with equal timestamps. */
  contains?: string;
}

export interface ResearchNote {
  anchor: LogAnchor;
  title: string;
  body?: string;
  severity?: NoteSeverity;
}

export interface ResearchFocus {
  anchor: LogAnchor;
  /** Open the line's detail view. */
  select: boolean;
  /** Flash-highlight the line after scrolling. */
  highlight: boolean;
}

export interface ResearchView {
  source?: string;
  filters: Partial<LogFilters>;
}

export interface EmbeddedLog {
  name: string;
  content: string;
}

export interface ResearchSession {
  title: string;
  summary: string;
  logs: EmbeddedLog[];
  /** Close open tabs before loading embedded logs. Defaults to true when logs are embedded. */
  replaceTabs: boolean;
  view: ResearchView | null;
  notes: ResearchNote[];
  focus: ResearchFocus | null;
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function rejectUnknownKeys(value: Json, allowed: readonly string[], where: string): void {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length) throw new Error(`Unknown field ${where}.${unknown[0].slice(0, 80)}.`);
}

function readString(value: unknown, where: string, max: number, required = false): string {
  if (value === undefined && !required) return '';
  if (typeof value !== 'string') throw new Error(`${where} must be a string.`);
  if (required && !value.trim()) throw new Error(`${where} must not be empty.`);
  if (value.length > max) throw new Error(`${where} must be at most ${max} characters.`);
  return value;
}

function readBoolean(value: unknown, where: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new Error(`${where} must be true or false.`);
  return value;
}

const ISO_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}:\d{2}(?:[:.]\d{1,6})?(?:Z|[+-]\d{2}:\d{2})?)?$/;

/** Accept only the timestamp form the query grammar's ranges understand. */
function readTimestamp(value: unknown, where: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !ISO_TIMESTAMP.test(value) || parseTimestamp(value) === null)
    throw new Error(`${where} must be a timestamp like 2026-11-18T10:02:13.441.`);
  return value;
}

export function readAnchor(value: unknown, where = 'anchor'): LogAnchor {
  if (!isObject(value)) throw new Error(`${where} must be an object.`);
  rejectUnknownKeys(value, ['source', 'file', 'line', 'timestamp', 'contains'], where);
  const anchor: LogAnchor = {};
  if (value.source !== undefined)
    anchor.source = readString(value.source, `${where}.source`, SESSION_LIMITS.source, true);
  if (value.file !== undefined)
    anchor.file = readString(value.file, `${where}.file`, SESSION_LIMITS.source, true);
  if (value.line !== undefined) {
    if (typeof value.line !== 'number' || !Number.isSafeInteger(value.line) || value.line < 1)
      throw new Error(`${where}.line must be a positive whole number.`);
    anchor.line = value.line;
  }
  anchor.timestamp = readTimestamp(value.timestamp, `${where}.timestamp`);
  if (anchor.timestamp === undefined) delete anchor.timestamp;
  if (value.contains !== undefined)
    anchor.contains = readString(
      value.contains,
      `${where}.contains`,
      SESSION_LIMITS.contains,
      true,
    );
  if (anchor.line === undefined && anchor.timestamp === undefined && anchor.contains === undefined)
    throw new Error(`${where} needs a line, timestamp, or contains.`);
  return anchor;
}

function readView(value: unknown): ResearchView | null {
  if (value === undefined) return null;
  if (!isObject(value)) throw new Error('view must be an object.');
  rejectUnknownKeys(
    value,
    [
      'source',
      'range',
      'filter',
      'filterMode',
      'filterCaseSensitive',
      'search',
      'searchMode',
      'searchCaseSensitive',
      'levels',
      'module',
      'contextLines',
    ],
    'view',
  );
  // Reuse the filter-preset whitelist so sessions cannot set anything presets cannot.
  const filters = readFilterData({
    searchText: value.filter,
    searchQuery: value.search,
    selectedModule: value.module,
    filterMode: value.filterMode,
    searchMode: value.searchMode,
    filterCaseSensitive: value.filterCaseSensitive,
    searchCaseSensitive: value.searchCaseSensitive,
    contextLines: value.contextLines,
    logLevel: value.levels,
  });
  if (filters.logLevel && !filters.logLevel.length) filters.logLevel = ['all'];

  if (value.range !== undefined) {
    if (!isObject(value.range)) throw new Error('view.range must be an object.');
    rejectUnknownKeys(value.range, ['from', 'to'], 'view.range');
    const from = readTimestamp(value.range.from, 'view.range.from');
    const to = readTimestamp(value.range.to, 'view.range.to');
    if (from && to && parseTimestamp(from)! > parseTimestamp(to)!)
      throw new Error('view.range.from must not be after view.range.to.');
    let text = filters.searchText ?? '';
    if (from) text = updateQueryRange(text, 'dateFrom', from);
    if (to) text = updateQueryRange(text, 'dateTo', to);
    filters.searchText = text;
  }

  // Validate and apply the same modes, even if this tab previously used regex.
  if (filters.searchText !== undefined) {
    filters.filterMode ??= 'text';
    filters.filterCaseSensitive ??= false;
  }
  if (filters.searchQuery !== undefined) {
    filters.searchMode ??= 'text';
    filters.searchCaseSensitive ??= false;
  }

  // Reject a broken filter here rather than showing the user an empty, erroring view.
  const checks: [string | undefined, LogFilters['filterMode'] | undefined, string][] = [
    [filters.searchText, filters.filterMode, 'view.filter'],
    [filters.searchQuery, filters.searchMode, 'view.search'],
  ];
  for (const [text, mode, where] of checks) {
    if (!text) continue;
    const error = compileQuery(text, mode).error;
    if (error) throw new Error(`${where}: ${error}`);
  }

  const view: ResearchView = { filters };
  if (value.source !== undefined)
    view.source = readString(value.source, 'view.source', SESSION_LIMITS.source, true);
  return view;
}

function readNotes(value: unknown): ResearchNote[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('notes must be a list.');
  if (value.length > SESSION_LIMITS.notes)
    throw new Error(`notes may contain at most ${SESSION_LIMITS.notes} entries.`);
  return value.map((item: unknown, index) => {
    const where = `notes[${index}]`;
    if (!isObject(item)) throw new Error(`${where} must be an object.`);
    rejectUnknownKeys(item, ['anchor', 'title', 'body', 'severity'], where);
    const note: ResearchNote = {
      anchor: readAnchor(item.anchor, `${where}.anchor`),
      title: readString(item.title, `${where}.title`, SESSION_LIMITS.noteTitle, true),
    };
    const body = readString(item.body, `${where}.body`, SESSION_LIMITS.noteBody);
    if (body) note.body = body;
    if (item.severity !== undefined) {
      if (!SEVERITIES.includes(item.severity as NoteSeverity))
        throw new Error(`${where}.severity must be one of ${SEVERITIES.join(', ')}.`);
      note.severity = item.severity as NoteSeverity;
    }
    return note;
  });
}

export function readFocus(value: unknown, where = 'focus'): ResearchFocus | null {
  if (value === undefined) return null;
  if (!isObject(value)) throw new Error(`${where} must be an object.`);
  rejectUnknownKeys(value, ['anchor', 'select', 'highlight'], where);
  return {
    anchor: readAnchor(value.anchor, `${where}.anchor`),
    select: readBoolean(value.select, `${where}.select`, false),
    highlight: readBoolean(value.highlight, `${where}.highlight`, true),
  };
}

function readLogs(value: unknown): EmbeddedLog[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('logs must be a list.');
  if (value.length > SESSION_LIMITS.embeddedLogs)
    throw new Error(`logs may contain at most ${SESSION_LIMITS.embeddedLogs} files.`);
  const names = new Set<string>();
  return value.map((item: unknown, index) => {
    const where = `logs[${index}]`;
    if (!isObject(item)) throw new Error(`${where} must be an object.`);
    rejectUnknownKeys(item, ['name', 'content'], where);
    const name = readString(item.name, `${where}.name`, 255, true);
    // A bare file name only: the viewer never touches the filesystem with it.
    if (/[\\/]/.test(name) || name === '.' || name === '..' || !/\.(log|txt|ips)$/i.test(name))
      throw new Error(`${where}.name must be a plain .log, .txt, or .ips file name.`);
    if (names.has(name)) throw new Error(`${where}.name "${name}" is used twice.`);
    names.add(name);
    if (typeof item.content !== 'string') throw new Error(`${where}.content must be a string.`);
    return { name, content: item.content };
  });
}

/** Validate untrusted JSON. Throws an Error with a field-specific message on invalid input. */
export function readResearchSession(value: unknown): ResearchSession {
  if (!isObject(value)) throw new Error('A research session must be a JSON object.');
  if (value.format !== RESEARCH_SESSION_FORMAT)
    throw new Error(`format must be "${RESEARCH_SESSION_FORMAT}".`);
  if (value.version !== RESEARCH_SESSION_VERSION)
    throw new Error(`Unsupported research session version ${String(value.version).slice(0, 80)}.`);
  rejectUnknownKeys(
    value,
    [
      'format',
      'version',
      'title',
      'summary',
      'logs',
      'replaceTabs',
      'view',
      'notes',
      'focus',
      '$schema',
    ],
    'session',
  );
  const logs = readLogs(value.logs);
  return {
    title: readString(value.title, 'title', SESSION_LIMITS.title),
    summary: readString(value.summary, 'summary', SESSION_LIMITS.summary),
    logs,
    replaceTabs: readBoolean(value.replaceTabs, 'replaceTabs', logs.length > 0),
    view: readView(value.view),
    notes: readNotes(value.notes),
    focus: readFocus(value.focus),
  };
}

/** Parse session text, enforcing the size limit before JSON.parse allocates the object graph. */
export function parseResearchSessionText(text: string): ResearchSession {
  if (text.length > SESSION_LIMITS.textBytes) throw new Error('The research session is too large.');
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('The research session is not valid JSON.');
  }
  return readResearchSession(value);
}

/** Cheap check used to route dropped/opened `.json` files: is this a session, or something else? */
export function looksLikeResearchSession(text: string): boolean {
  return text.slice(0, 4096).includes(`"${RESEARCH_SESSION_FORMAT}"`);
}

/** Decode the `#research=` URL fragment (base64url-encoded UTF-8 JSON). */
export function decodeSessionFragment(hash: string): string | null {
  const match = /^#research=([A-Za-z0-9_-]+={0,2})$/.exec(hash);
  if (!match) return null;
  if (match[1].length > 2 * 1024 * 1024) throw new Error('The research link is too long.');
  const base64 = match[1].replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='));
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

export function encodeSessionFragment(json: string): string {
  const bytes = new TextEncoder().encode(json);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `#research=${btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

// ===== Source and anchor resolution =====

export interface SourceTab {
  id: string;
  name: string;
}

/**
 * Map a session `source` to an open tab. Exact id/name wins; otherwise a case-insensitive
 * name match, then a unique partial match. Ambiguous partial matches resolve to nothing,
 * so a note is never silently attached to the wrong file.
 */
export function resolveSourceTab(tabs: readonly SourceTab[], source: string): string | null {
  const exact = tabs.find((tab) => tab.id === source || tab.id === `live:${source}`);
  if (exact) return exact.id;
  const names = tabs.filter((tab) => tab.name === source);
  if (names.length) return names.length === 1 ? names[0].id : null;
  const lower = source.toLowerCase();
  const named = tabs.filter(
    (tab) => tab.name.toLowerCase() === lower || tab.id.toLowerCase() === `live:${lower}`,
  );
  if (named.length === 1) return named[0].id;
  const partial = tabs.filter((tab) => tab.name.toLowerCase().includes(lower));
  return partial.length === 1 ? partial[0].id : null;
}

export type AnchorMatch = 'line' | 'timestamp' | 'contains' | 'nearest-line' | 'nearest-time';

export interface AnchorResolution {
  index: number;
  record: LogRecord;
  match: AnchorMatch;
  /** False when the viewer fell back to an approximate position. */
  exact: boolean;
  /** Distance from the requested timestamp, when one was given and the record has a time. */
  deltaMs: number | null;
}

function baseName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

/**
 * Find the line an anchor points at. Strategy, most to least precise:
 *   1. exact line number whose text contains `contains`
 *   2. closest timestamp whose text contains `contains`
 *   3. first line containing `contains`
 *   4. nearest line number, then nearest timestamp (approximate; `exact` is false)
 */
export function resolveAnchor(
  logs: readonly LogRecord[],
  anchor: LogAnchor,
): AnchorResolution | null {
  const wantedFile = anchor.file ? baseName(anchor.file) : null;
  const contains = anchor.contains?.toLowerCase() ?? null;
  const target = anchor.timestamp ? parseTimestamp(anchor.timestamp) : null;
  const inFile = (record: LogRecord) =>
    !wantedFile || (!!record.sourceFile && baseName(record.sourceFile) === wantedFile);
  const hasText = (record: LogRecord) =>
    !contains || `${record.message}\n${record.raw}`.toLowerCase().includes(contains);
  const result = (index: number, match: AnchorMatch, exact: boolean): AnchorResolution => {
    const record = logs[index];
    return {
      index,
      record,
      match,
      exact,
      deltaMs:
        target !== null && record.timestampMs !== null
          ? Math.abs(record.timestampMs - target)
          : null,
    };
  };

  if (anchor.line !== undefined) {
    const index = logs.findIndex(
      (record) => record.lineNumber === anchor.line && inFile(record) && hasText(record),
    );
    if (index >= 0) return result(index, 'line', true);
  }

  const nearestTime = (textRequired: boolean): number => {
    if (target === null) return -1;
    let best = -1;
    let bestDistance = Infinity;
    for (let index = 0; index < logs.length; index++) {
      const record = logs[index];
      if (record.timestampMs === null || !inFile(record)) continue;
      if (textRequired && !hasText(record)) continue;
      const distance = Math.abs(record.timestampMs - target);
      if (distance < bestDistance) {
        best = index;
        bestDistance = distance;
      }
    }
    return best;
  };

  const timed = nearestTime(true);
  if (timed >= 0) {
    const exact = contains !== null || logs[timed].timestampMs === target;
    return result(timed, exact ? 'timestamp' : 'nearest-time', exact);
  }

  if (contains && target === null) {
    const index = logs.findIndex((record) => inFile(record) && hasText(record));
    if (index >= 0) return result(index, 'contains', true);
  }

  if (anchor.line !== undefined) {
    const pool = wantedFile ? logs.filter(inFile) : logs;
    const index = findNearestLogIndex(pool, anchor.line);
    if (index >= 0) return result(logs.indexOf(pool[index]), 'nearest-line', false);
  }
  const approximate = nearestTime(false);
  if (approximate >= 0) return result(approximate, 'nearest-time', false);
  return null;
}
