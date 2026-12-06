# dsh-desktop-restart

**English** | [中文](README.zh-CN.md)

## What it is

A DSH plugin that adds one button to the desktop app's sidebar: **restart the app**. Not "close the window" — the whole process tree goes down and a fresh instance comes back by itself. Click → ~3 seconds → a usable window, with no console window flashing in between.

Built for the situation where plugin, host, or shell code changed and you need it live *now*.

## What it does, and what it does not

It does:

- Kills the app's main process and every descendant (host, renderer, GPU, utility, plugin subprocesses).
- Relaunches the same executable with the correct working directory.
- Confirms a new process actually appeared, and reports failure when it did not.

It does not:

- Restart the window only, or reload plugins in place.
- Touch any process outside the target app's own tree.
- Preserve in-flight work: running turns, streaming replies, and unsaved composer text die with the processes.

## Install

Put the plugin directory into the profile, either through the plugin page in the app or with the plugin manager:

```bash
dsh plugin install /path/to/dsh-desktop-restart
```

The button appears at the foot of the sidebar, directly above Settings, on the next host start.

## Usage

| State | Look | Meaning |
| --- | --- | --- |
| idle | grey arrow | clickable |
| armed | amber arrow | first click registered, waiting for the second |
| busy | blue, spinner | request sent, app is going down |
| failed | red | request refused; reason is in `plugin.log` |

- **Two clicks are required.** The second click must land within 4.5 seconds of the first. Arming expires by itself; a stray click never throws away a running session.
- In the collapsed 56 px rail only the icon shows; the label appears when the sidebar is expanded.
- Restarting closes the window once and reopens it. Everything the GUI was showing comes back from persisted state, not from memory.

## Input and output, precisely

### Preconditions for any successful restart

| Condition | Checked by | Behaviour when it fails |
| --- | --- | --- |
| Same-origin request | `Origin` header, when present, must have the same `host` as the request's `Host` header | `403` |
| Correct HTTP method | see the two endpoints below | `405` |
| A packaged desktop install | `DSH_NODE_EXECUTABLE`, else `process.execPath`: must be an existing `.exe` whose basename contains `deepseek` | `409`, `this is not a packaged desktop install` |
| Windows | `process.platform === 'win32'` | `409`, `windows only` |
| Target still ours | `tasklist /FI "PID eq <main>" /FO CSV /NH` must mention the executable name | `409`, `pid N does not belong to <exe> any more` |

`Origin` absent means same-origin (a plain `fetch` from the app's own page normally omits it); when present it must match exactly, otherwise the request is refused. `probeTarget` answers `match` (name found), `mismatch` (tasklist answered but without the name), or `unknown` (empty output, timeout, tasklist refused). Only `mismatch` blocks a restart — `unknown` proceeds, because a refused `tasklist` is not evidence that the pid is somebody else's.

### `GET /api/dsh-desktop-restart/status`

Request: `GET` or `HEAD`, no body, no parameters.

`200` response body:

| Field | Type | Meaning |
| --- | --- | --- |
| `ok` | `true` | request understood |
| `platform` | `string` | `process.platform`, e.g. `win32` |
| `desktop` | `boolean` | an executable could be resolved |
| `supported` | `boolean` | `desktop` **and** Windows |
| `hostPid` | `number` | the host process serving this request (`process.pid`) |
| `mainPid` | `number` | the app's main process (`process.ppid`) |
| `exe` | `string \| null` | resolved executable path, `null` when unsupported |
| `mode` | `string` | `"powershell-orphan"` |
| `scriptPath` | `string` | where the restart script is written |
| `logPath` | `string` | helper log file |
| `logTail` | `string` | last 1500 characters of the helper log, `""` if absent |

### `POST /api/dsh-desktop-restart/restart`

Request: `POST`, no body required, no parameters.

`202` response body — the request was accepted and the helper has been started:

| Field | Type | Meaning |
| --- | --- | --- |
| `ok` | `true` | helper launched |
| `method` | `"powershell-orphan" \| "wmi"` | how the helper was started |
| `mainPid` | `number` | pid that was handed to the helper |
| `exe` | `string` | executable that will be relaunched |
| `logPath` | `string` | helper log file |

Error responses: `403` cross-origin; `405` non-POST; `409` with `this is not a packaged desktop install` / `windows only` / `pid N does not belong to <exe> any more`; `500` with `could not start the restart helper` or `restart request failed`.

`202` means "the restart has been staged", not "the restart succeeded" — the process serving the response is the one about to die. The verdict is in `restart.log`.

### The helper

Invoked as `powershell.exe -File restart.ps1 -MainPid <pid> -Exe "<path>"`.

| Step | Output into `restart.log` |
| --- | --- |
| start | `ps-helper: start main=<pid> exe=<path> pid=<helper pid>` |
| target check | `ps-helper: abort - pid <pid> is <actual>, not <exe>` (exit `3`) |
| tree kill | `ps-helper: tree = <pid>,<pid>,...` then `main is gone after <n> ms` (exit `5` if it survives) |
| relaunch | `relaunching through explorer (...)` then `attempt N worked, pid <new>` / `relaunch observed` / `ERROR relaunch failed` |
| end | `ps-helper: done` |

Exit codes: `0` restart completed, `3` target mismatch (nothing was killed), `5` the main process survived the force kill.

## Logs

| File | Content |
| --- | --- |
| `%LOCALAPPDATA%\dsh-desktop-restart\restart.log` | helper steps, ASCII, one line per action |
| `%LOCALAPPDATA%\dsh-desktop-restart\plugin.log` | host-side: probe result, refusal reasons, launcher pid, exceptions |
| `%LOCALAPPDATA%\dsh-desktop-restart\restart.ps1` | the script actually executed on the next request |

## Requirements and limits

- Windows + DSH desktop build. In CLI or headless environments there is no main process to restart; `status` reports `desktop: false`, `supported: false`, and the button reports that it is unavailable.
- The restart is a hard restart: `Stop-Process -Force` after a short grace period, so the app does not get to run its own shutdown hooks.

## Notes from building it

- `spawn(..., { detached: true })` maps to `DETACHED_PROCESS`, and PowerShell then **exits without running anything**. Detachment has to come from an orphaned child process, not from that flag.
- `WMI`'s `Win32_Process.Create` works as a fallback, but security software on some machines blocks script hosts launched that way, so it is not the primary path.
- Relaunching without `-WorkingDirectory` produces an instance that exits immediately because it cannot find its resources.
- `tasklist` can answer `Access is denied.`; treat that as "no verdict", not as "wrong process".

## License

MIT
