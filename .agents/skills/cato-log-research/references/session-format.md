# Research session format (version 1)

A research session is one JSON object. The viewer validates it strictly: an unknown field or a bad value rejects the whole session, and the error usually names the field (for example `notes[2].anchor.timestamp must be a timestamp like 2026-11-18T10:02:13.441`). Bad `view` values are reported by the viewer's internal names: `logLevel` for `levels`, `searchText` for `filter`, `searchQuery` for `search`. Fix the named field and resend.

## Contents

- [Complete example](#complete-example)
- [Top-level fields](#top-level-fields)
- [Anchors: pointing at a line](#anchors-pointing-at-a-line)
- [Timestamps from Cato log formats](#timestamps-from-cato-log-formats)
- [View](#view)
- [Notes and focus](#notes-and-focus)
- [Replies](#replies)
- [Local service API](#local-service-api)

## Complete example

```json
{
  "format": "cato-log-research",
  "version": 1,
  "title": "Tunnel drops after sleep",
  "summary": "The tunnel keepalive expired 4 s after the Mac woke, and the client reconnected 0.6 s later.\nDNS retries afterwards are a side effect, not the cause.",
  "logs": [{ "name": "CatoClient.log", "content": "…the log text…" }],
  "view": {
    "source": "CatoClient.log",
    "range": { "from": "2026-11-18T10:00:00", "to": "2026-11-18T10:05:00" },
    "search": "keepalive"
  },
  "notes": [
    {
      "anchor": { "line": 3, "timestamp": "2026-11-18T10:02:13.441", "contains": "keepalive timeout" },
      "title": "Root cause: keepalive expired",
      "body": "Expired 4 s after wake; the PoP had already dropped the session.",
      "severity": "high"
    }
  ],
  "focus": {
    "anchor": { "timestamp": "2026-11-18T10:02:13.441", "contains": "keepalive timeout" },
    "select": false,
    "highlight": true
  }
}
```

## Top-level fields

| Field | Required | Limits | Meaning |
| --- | --- | --- | --- |
| `format` | yes | exactly `"cato-log-research"` | |
| `version` | yes | exactly `1` | |
| `title` | no | 200 chars | Shown in the banner. |
| `summary` | no | 20,000 chars | Plain text (newlines kept), shown in the banner. |
| `logs` | no | up to 50 files, 16 MB for the whole request through the service | `{ name, content }`. `name` is a bare file name ending in `.log`, `.txt` or `.ips`, unique in the session. It becomes the tab name. |
| `replaceTabs` | no | boolean | Close the person's open tabs first. Defaults to `true` when `logs` is present, otherwise `false`. |
| `view` | no | | Filters for the tab being shown. See [View](#view). |
| `notes` | no | up to 500 | See [Notes and focus](#notes-and-focus). |
| `focus` | no | | The line to scroll to. |
| `$schema` | no | | Ignored. |

Without `logs`, the session applies to tabs the person already has open (for example live-log tabs or files they opened). Name them with `source`.

## Anchors: pointing at a line

```json
{ "source": "CatoClient.log", "file": "cato_vpn_2.log", "line": 1834, "timestamp": "2026-11-18T10:02:13.441", "contains": "keepalive timeout" }
```

At least one of `line`, `timestamp` or `contains` is required.

- `source` (512 chars): the tab to look in. Matching order: the exact tab id or name, then a case-insensitive name, then a live-log key (`vpn`, `antitamper` on Windows; `app`, `ext`, `dns`, `antitamper`, `agent`, `daemon`, `install` on macOS), then a unique partial name. An ambiguous partial name matches nothing, so be specific. If omitted, it defaults to `view.source`, else the first embedded log, else the tab the person is looking at.
- `file`: in a tab that merges several files, the base name of the file the line came from.
- `line`: the 1-based line number in that file, as `grep -n` prints it. Continuation lines of a multi-line record belong to the record's first line.
- `timestamp`: see the next section.
- `contains` (500 chars): text that must appear on the line, case-insensitive. Use a short phrase that is distinctive within a few seconds of the timestamp. Don't use the whole line, which includes columns the viewer may format differently.

The viewer resolves an anchor, most precise first:

1. the line with that `line` number whose text contains `contains` (`match: "line"`)
2. the closest `timestamp` whose text contains `contains` (`match: "timestamp"`)
3. the first line containing `contains`, when no timestamp is given (`match: "contains"`)
4. otherwise the nearest line number or time (`match: "nearest-line"` / `"nearest-time"`, `exact: false`). Treat this as a miss and fix the anchor.

## Timestamps from Cato log formats

Anchor and range timestamps must be ISO-style: `YYYY-MM-DD`, or `YYYY-MM-DDTHH:MM:SS` with an optional `.fff` (up to 6 digits) and an optional `Z` or `±HH:MM`. Without a zone they are read the same way the viewer reads the log's own timestamps, so convert a log timestamp to this form without adding a zone.

| Log line starts with | Platform | Anchor timestamp |
| --- | --- | --- |
| `2026-11-18 10:02:13:441 [Module:Line] …` | macOS app / daemon | `2026-11-18T10:02:13.441` (the last `:` becomes `.`) |
| `18/11/26 10:02:13.441 [I] [tag] [PPPP:TTTT] …` | Windows service logs (`cato_vpn` and others) | `2026-11-18T10:02:13.441` (DD/MM/YY) |
| `18/11/26 10:02:13.441 [I] [desc] [pid:tid] …` | Windows UI trace (`CatoClient.Trace.*`) | `2026-11-18T10:02:13.441` (DD/MM/YY) |
| `[11/18/26 10:02:13.441] [I] [module] [pid] [tid] [File.cpp:123] …` | Windows DEM / spdlog (`cato_dem*`) | `2026-11-18T10:02:13.441` (MM/DD/YY) |
| `[pid:tid:1118/100213.441:ERROR:file.cc(42)] …` | Windows (Chromium-based) | no year in the line: use `contains` and `line`; take the year from the file's dates |
| `[2026-Nov-18 10:02:13.441] [thread] [Module] - [I] - …` | Android | `2026-11-18T10:02:13.441` |

Windows date order depends on the log: service logs and the UI trace are day first (`31/08/25`), DEM logs are month first (`08/31/25`). The viewer detects the order per file the same way. If every date in a file is ambiguous (both numbers ≤ 12), use the file name's creation time or the bundle's date to decide.

Log times are UTC (see [log-locations.md](log-locations.md#time-zones)), but don't add `Z`: copy the time as it appears in the line, because the viewer reads the log's own timestamps the same way, so they match.

A `range.to` date with no time covers that whole day.

## View

| Field | Meaning |
| --- | --- |
| `source` | Tab to show. Same matching as anchors. |
| `range` | `{ "from"?, "to"? }`, ISO timestamps. Hides records outside the window. |
| `filter` | Filter expression; records that don't match are hidden. |
| `filterMode`, `searchMode` | `"text"` (default) or `"regex"` (pattern ≤ 256 chars). |
| `filterCaseSensitive`, `searchCaseSensitive` | booleans, default false |
| `search` | Highlights matches without hiding anything; the person steps through them with next/previous. |
| `levels` | Any of `"all"`, `"error"`, `"warning"`, `"info"`, `"debug"`, `"verbose"`. |
| `module` | One module name, or `"all"`. |
| `contextLines` | 0–1000 lines of context shown around filter matches. |

Filter and search expressions use the viewer's grammar: terms joined by `&&` and `||`, `!` to negate, parentheses to group, and `"quotes"` for literal text that contains operators. For example, `tunnel && (timeout || "reset by peer") && !heartbeat`. `#gap=30` matches a record that comes 30 s or more after the previous one, which is useful for finding stalls. The filter together with the range must fit in 4,096 characters, and it must compile; a broken regex rejects the session.

Prefer `search` over `filter` for the key term. A filter hides lines, and a hidden line can't be scrolled to (`visible: false`).

## Notes and focus

Note fields: `anchor` (required), `title` (required, ≤ 120 chars), `body` (≤ 4,000 chars), `severity` (`info`, `low`, `medium`, `high` or `critical`). Notes appear as sticky chips marked **AI**. The body shows when the person hovers a chip, and clicking a chip scrolls to its line. A second note on the same line replaces the first.

`focus`: `anchor` (required), `select` (open the line's detail panel; default false), `highlight` (flash the line; default true). Its tab becomes the visible tab, and `view` applies to it.

## Replies

`open` (and `POST /agent/session`) returns:

```json
{
  "ok": true,
  "source": "CatoClient.log",
  "notesAdded": 3,
  "warnings": ["Note \"Recovery\": exact line not found; pinned to the nearest line 41."],
  "focus": { "ok": true, "source": "CatoClient.log", "line": 3, "timestamp": "2026-11-18 10:02:13:441",
             "match": "timestamp", "exact": true, "visible": true, "deltaMs": 0 }
}
```

A rejected session returns `{ "ok": false, "error": "<field>: <problem>", "notesAdded": 0, "warnings": [] }`.

`goto` returns the `focus` shape, or `{ "ok": false, "reason": "invalid" | "source-not-found" | "not-found" }`.

Service-level failures carry `reason`: `no-viewer` (no viewer tab is listening), `timeout` (the viewer didn't answer within 60 s for a session or 15 s for a command), `viewer-closed`.

## Local service API

The CLI wraps these. They are on `http://127.0.0.1:4000`, need the header `X-Agent-Token: <contents of ~/.cato-log-viewer/agent-token>`, and are refused when the request has an `Origin` header.

| Route | Body | Reply |
| --- | --- | --- |
| `GET /agent/status` | none | `{ ok, version, viewers }` |
| `POST /agent/session` | the session JSON, `Content-Type: application/json`, ≤ 16 MB | session reply |
| `POST /agent/command` | `{ "action": "goto", "anchor": {…}, "select"?, "highlight"? }`, ≤ 64 KB | goto reply |

```sh
curl -s -X POST http://127.0.0.1:4000/agent/session \
  -H "X-Agent-Token: $(cat ~/.cato-log-viewer/agent-token)" \
  -H 'Content-Type: application/json' --data-binary @tunnel-drops.research.json
```

On Windows PowerShell, read the token with `Get-Content "$HOME\.cato-log-viewer\agent-token"`, and use `Invoke-RestMethod -Method Post -ContentType 'application/json' -InFile <file>` with the same header.

HTTP status codes: 400 bad body or unknown `action`, 401 bad token, 403 `Origin` present, 404 unknown route, 409 no viewer, 411 (macOS) chunked body or no `Content-Length`, 413 too large, 415 wrong content type, 502 viewer closed, 504 timeout.
