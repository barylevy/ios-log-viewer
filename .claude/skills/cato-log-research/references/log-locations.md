# Where Cato Client logs are

These are the locations the viewer's live-logs service watches. In each folder the newest matching file is the current log; older files are rotations, so include them when the incident is older than the current file. Check a file's modification time and its first and last timestamps before relying on it.

## macOS

`GC` is the Cato group container `Library/Group Containers/CKGSB8CH43.group`.

| Live key | Log | Location | Readable by |
| --- | --- | --- | --- |
| `app` | Client app | `~/GC/AppLogs/*.log` and `*.txt`, except `AntiTamperLogs*` | the user |
| `agent` | User agent | `~/Library/Logs/CatoNetworksUserAgent/*.log`, `*.txt` | the user |
| `ext` | Network extension (tunnel) | `/private/var/root/GC/AppExtensionLogs/` | root only |
| `dns` | DNS relay extension | `/private/var/root/GC/DNSExtensionLogs/` | root only |
| `daemon` | Privileged helper | `/private/var/root/Library/Logs/com.catonetworks.mac.CatoClient.helper/` | root only |
| `antitamper` | Anti-tamper | `AntiTamperLogs*` in `/private/var/root/GC/AppLogs/`, `/private/var/root/GC/AntiTamperLogs/`, or `~/GC/AppLogs/` | mostly root |
| `install` | Installer | `/var/tmp/catoinstallext.txt` | root-owned |

Format: `2026-11-18 10:02:13:441 [File:Line] [I] [t:Thread] [p:PID] message`. Older builds wrote `[Thread] [Process]` without the `t:`/`p:` prefixes (and the daemon swapped them). Lines that start with whitespace, `{` or `}` continue the previous record, for example JSON payloads.

## Time zones

Cato-written log lines are in **UTC** on both platforms. The exceptions are macOS `system_logs.txt` and `.ips` crash reports, which are local time with an explicit offset, and the installer log (`install`), which has no per-line times, only local `date` banners. When the person gives a local time ("it dropped at 9 this morning"), convert it to UTC before searching, and say in your report that log times are UTC. Anchors and ranges copy the log's own time without a zone; see [session-format.md](session-format.md#timestamps-from-cato-log-formats).

The root-only logs usually hold the tunnel and DNS evidence. To read them you need `sudo`. Ask the person first, and read only the files you need (for example `sudo cat` or `sudo grep -n` on specific files), never with a recursive copy of root's Library. If they prefer not to, ask for a support bundle from the Cato Client, or work from the user-readable logs and say what you couldn't see.

## Windows

The installed client logs to `C:\Program Files (x86)\Cato Networks\Cato Client\`, or `C:\Program Files\Cato Networks\Cato Client\` on some installs. Dev builds log to their build output folder.

| Live key | Log | Location |
| --- | --- | --- |
| `vpn` | Client / tunnel | `cato_vpn_*.log` in the client folder; the newest is current |
| `antitamper` | Anti-tamper | `AntiTamperLogs\*.log` or `*.txt` under the client folder (`AntiTamper\` on some versions) |

Support bundles may also hold `cato_dem.log` (digital experience monitoring) and `browser.log` (Chromium-style lines).

Formats (levels are single letters: `E`, `W`, `I`, `D`, `V`; DEM logs also use `T` for trace and `C` for critical):

| Logs | Line starts with | Date order |
| --- | --- | --- |
| Service logs (`cato_vpn`, `cato_tnls`, `cato_ua`, `cato_fw`) | `18/11/26 10:02:13.441 [I] [tag] [PPPP:TTTT] [function : line] …` (no brackets around the date; pid and tid in hex) | day/month/year |
| UI trace (`CatoClient.Trace.*`) | `18/11/26 10:02:13.441 [I] [desc] [pid:tid] …` (decimal pid and tid, no function column) | day/month/year |
| DEM and other spdlog logs (`cato_dem*`) | `[11/18/26 10:02:13.441] [I] [module] [pid] [tid] [File.cpp:123] …` | month/day/year |

Service log file names end in the file's local creation time (`cato_vpn_<version>_<YYYYMMDDhhmmss>.log`), not an index.

Reading these normally needs no elevation. From PowerShell, `Select-String -Path 'C:\Program Files (x86)\Cato Networks\Cato Client\cato_vpn_*.log' -Pattern 'timeout'` shows line numbers, like `grep -n`.

## Support bundles and archives

The viewer opens `.zip` and `.tar.xz` bundles itself, but for research you need the text: extract the archive into a new, empty folder of your own, then search it. Bundles keep the per-platform layout, with names like `app_log.txt`, `daemon_log.txt` and `cato_vpn_*.log`. Embed only the files your findings refer to.

## Logs the person already has open

If the person is watching **Live Logs** in the viewer, its tabs are named by the live keys above. A session without `logs` can annotate those tabs (`"source": "ext"`), but live tabs only hold today's records, about 20,000 per source, starting from a recent tail of each file. Their line numbers therefore don't match `grep -n` on the file: anchor live tabs with `timestamp` + `contains`, not `line`. For anything older or bigger, embed the files instead.

## Deeper bundle knowledge

If you are working in the Cato `endpoint` repository, its `.agents/skills/skill-mac-ios-log-analysis.md` and `.agents/skills/skill-win-log-analysis.md` go further on bundle contents, timestamp zones, rotation, and which file answers which question. Use them for the analysis, and this skill to show the result in the viewer.
