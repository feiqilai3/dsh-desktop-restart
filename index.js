/**
 * dsh-desktop-restart — host half.
 *
 * One job: restart the whole desktop app (main process + Host + renderer) from
 * inside the Host process, without a visible console window and without the
 * six-second "please close yourself" dance.
 *
 * How:
 *   1. write restart.ps1 (ASCII, PowerShell 5.1 compatible) into
 *      %LOCALAPPDATA%\dsh-desktop-restart\
 *   2. start a tiny PowerShell "launcher" that immediately spawns the real
 *      helper with CREATE_NO_WINDOW and exits — the helper is therefore
 *      orphaned, so `taskkill /F /T` on the app tree cannot kill it
 *   3. the helper collects the descendant tree, force-stops it, waits until the
 *      main process is really gone, then Start-Process's the same exe
 *
 * Fallbacks: WMI Win32_Process.Create (no console either), then a detached
 * cmd.exe running the same script.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync, appendFileSync, readFileSync, unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';

const API_BASE = '/api/dsh-desktop-restart';
const SCRIPT_NAME = 'restart.ps1';
const LOG_NAME = 'restart.log';
const PLUGIN_LOG_NAME = 'plugin.log';
const PS_PATH = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

export const inject = ['webServer'];

export function apply(ctx, config) {
  const disposers = [];
  try {
    disposers.push(ctx.webServer.register({ kind: 'exact', path: `${API_BASE}/status`, handler: statusHandler }));
    disposers.push(ctx.webServer.register({ kind: 'exact', path: `${API_BASE}/restart`, handler: restartHandler }));
    appLog('apply: routes registered');
    // Leftovers from the cmd-based implementation: they only confuse people.
    for (const stale of ['restart-helper.cmd', 'runner.cmd', 'restart.log.tmp']) {
      try {
        const p = join(dataDir(), stale);
        if (existsSync(p)) unlinkSync(p);
      } catch { /* ignore */ }
    }
  } catch (error) {
    appLog(`apply failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  }
  return () => {
    for (const dispose of disposers) {
      try {
        dispose();
      } catch { /* ignore */ }
    }
  };
}

function dataDir() {
  const base = process.env.LOCALAPPDATA || process.env.TEMP || '.';
  return join(base, 'dsh-desktop-restart');
}

function ensureDataDir() {
  const dir = dataDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

function appLog(line) {
  try {
    ensureDataDir();
    const stamp = new Date().toISOString().replace('T', ' ').slice(0, 23);
    appendFileSync(join(dataDir(), PLUGIN_LOG_NAME), `[${stamp}] ${line}\r\n`, 'utf8');
  } catch { /* logging must never break the call */ }
}

function resolveDesktopExe() {
  const candidates = [process.env.DSH_NODE_EXECUTABLE, process.execPath];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate.length === 0) continue;
    if (!candidate.toLowerCase().endsWith('.exe')) continue;
    if (!basename(candidate).toLowerCase().includes('deepseek')) continue;
    if (!existsSync(candidate)) continue;
    return candidate;
  }
  return null;
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(payload);
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (typeof origin !== 'string' || origin.length === 0) return true;
  const host = req.headers.host;
  if (typeof host !== 'string') return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function readTail(file, maxChars) {
  try {
    const text = readFileSync(file, 'utf8');
    return text.length > maxChars ? text.slice(-maxChars) : text;
  } catch {
    return '';
  }
}

/** Does `pid` still belong to `exe`? match / mismatch / unknown. */
function probeTarget(pid, exe) {
  try {
    const result = spawnSync('tasklist.exe', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
      windowsHide: true,
      timeout: 8000,
      encoding: 'utf8',
    });
    const out = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    appLog(`probe: rc=${result.status} out=${out.trim().slice(0, 300)}`);
    if (!out.trim()) return { verdict: 'unknown', detail: `rc=${result.status} empty output` };
    const wanted = basename(exe).toLowerCase();
    const verdict = out.toLowerCase().includes(wanted) ? 'match' : 'mismatch';
    return { verdict, detail: out.trim().slice(0, 300) };
  } catch (error) {
    appLog(`probe failed: ${error instanceof Error ? error.message : String(error)}`);
    return { verdict: 'unknown', detail: 'probe threw' };
  }
}

const SCRIPT_BODY = String.raw`
param([int]$MainPid = 0, [string]$Exe = '')
$ErrorActionPreference = 'SilentlyContinue'
$log = Join-Path $PSScriptRoot 'restart.log'

function Say([string]$m) {
  $line = '[{0}] ps-helper: {1}' -f (Get-Date).ToString('HH:mm:ss.fff'), $m
  Add-Content -Path $log -Value $line -Encoding ASCII
}

Say ('start main={0} exe={1} pid={2}' -f $MainPid, $Exe, $PID)

# Give the launcher time to exit so we are no longer inside the app's tree.
Start-Sleep -Milliseconds 300

if ($MainPid -le 0 -or [string]::IsNullOrEmpty($Exe)) {
  Say 'abort - missing arguments'
  exit 2
}

$target = Get-Process -Id $MainPid
if (-not $target) {
  Say ('pid {0} is already gone, only relaunching' -f $MainPid)
} else {
  $path = $target.Path
  if ($path -and ($path -ne $Exe)) {
    Say ('abort - pid {0} is {1}, not {2}' -f $MainPid, $path, $Exe)
    exit 3
  }
  $tree = New-Object 'System.Collections.Generic.List[int]'
  $queue = New-Object 'System.Collections.Generic.Queue[int]'
  $queue.Enqueue($MainPid)
  $snapshot = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId
  while ($queue.Count -gt 0) {
    $cur = $queue.Dequeue()
    $tree.Add([int]$cur)
    foreach ($row in $snapshot) {
      if ([int]$row.ParentProcessId -eq [int]$cur) { $queue.Enqueue([int]$row.ProcessId) }
    }
  }
  Say ('tree = {0}' -f ($tree -join ','))
  $started = Get-Date
  foreach ($procId in $tree) {
    if ($procId -eq $PID) { continue }
    Stop-Process -Id $procId -Force
  }
  & taskkill.exe /F /T /PID $MainPid | Out-Null
  $deadline = (Get-Date).AddSeconds(6)
  while ((Get-Process -Id $MainPid) -and ((Get-Date) -lt $deadline)) { Start-Sleep -Milliseconds 100 }
  if (Get-Process -Id $MainPid) {
    Say 'main survived the force kill'
    exit 5
  }
  Say ('main is gone after {0} ms' -f [int]((Get-Date) - $started).TotalMilliseconds)
}

Say ('relaunching {0}' -f $Exe)
$leaf = [System.IO.Path]::GetFileNameWithoutExtension($Exe)
$exeDir = Split-Path -Path $Exe -Parent
$observed = $false
for ($attempt = 0; $attempt -lt 2; $attempt++) {
  if ($attempt -eq 0) {
    Say 'relaunching through explorer (the path that has always worked)'
    Start-Process -FilePath explorer.exe -ArgumentList ('"{0}"' -f $Exe)
  } else {
    Say ('explorer got us nowhere, starting it directly in {0}' -f $exeDir)
    try { Start-Process -FilePath $Exe -WorkingDirectory $exeDir -ErrorAction Stop }
    catch { Say ('start-process threw: {0}' -f $_.Exception.Message) }
  }
  for ($i = 0; $i -lt 24; $i++) {
    Start-Sleep -Milliseconds 250
    $now = @(Get-Process -Name $leaf -ErrorAction SilentlyContinue | Where-Object { $_.Id -ne $MainPid })
    if ($now.Count -gt 0) { $observed = $true; break }
  }
  if ($observed) { Say ('attempt {0} worked, pid {1}' -f ($attempt + 1), (@(Get-Process -Name $leaf -ErrorAction SilentlyContinue | Where-Object { $_.Id -ne $MainPid } | Select-Object -First 1).Id)); break }
}
if ($observed) { Say 'relaunch observed' } else { Say 'ERROR relaunch failed - start the app by hand' }
Say 'done'
`;

function writeScript() {
  const dir = ensureDataDir();
  const path = join(dir, SCRIPT_NAME);
  const body = `${SCRIPT_BODY.trim()}\r\n`;
  let current = '';
  try {
    current = readFileSync(path, 'utf8');
  } catch { /* not there yet */ }
  if (current !== body) writeFileSync(path, body, 'utf8');
  return path;
}

function toEncodedCommand(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/**
 * Starts `restart.ps1` through a launcher that dies immediately, leaving the
 * helper orphaned. Returns true when the launcher process was created.
 */
function launchOrphaned(scriptPath, mainPid, exe) {
  const dir = dataDir();
  const innerArgs = `-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${scriptPath}" -MainPid ${mainPid} -Exe "${exe}"`;
  const launcher = [
    '$ErrorActionPreference = "Continue"',
    `$log = Join-Path '${dir}' 'restart.log'`,
    '$stamp = (Get-Date).ToString("HH:mm:ss.fff")',
    `Add-Content -LiteralPath $log -Value ('[' + $stamp + '] launcher: start pid=' + $PID) -Encoding ASCII`,
    'try {',
    '$psi = New-Object System.Diagnostics.ProcessStartInfo',
    `$psi.FileName = '${PS_PATH}'`,
    `$psi.Arguments = '${innerArgs}'`,
    `$psi.WorkingDirectory = '${dir}'`,
    '$psi.UseShellExecute = $false',
    '$psi.CreateNoWindow = $true',
    '$psi.WindowStyle = "Hidden"',
    '$p = [System.Diagnostics.Process]::Start($psi)',
    `Add-Content -LiteralPath $log -Value ('[' + $stamp + '] launcher: inner pid=' + $p.Id) -Encoding ASCII`,
    '} catch {',
    `Add-Content -LiteralPath $log -Value ('[' + $stamp + '] launcher failed: ' + $_.Exception.Message) -Encoding ASCII`,
    '}',
  ].join('\r\n');
  try {
    // NOT detached: PowerShell needs a console, and DETACHED_PROCESS makes it
    // exit before running anything. windowsHide keeps the console invisible and
    // the launcher is gone in a few dozen milliseconds anyway.
    const child = spawn(PS_PATH, ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', toEncodedCommand(launcher)], {
      cwd: dir,
      windowsHide: true,
      stdio: 'ignore',
    });
    child.unref();
    appLog(`launcher spawned, pid=${child.pid ?? 'unknown'}`);
    return true;
  } catch (error) {
    appLog(`launcher failed: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/** Fallback: WMI creates the helper, so it is not in the app tree at all. */
function launchViaWmi(scriptPath, mainPid, exe) {
  const commandLine = `"${PS_PATH}" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${scriptPath}" -MainPid ${mainPid} -Exe "${exe}"`;
  const script = [
    `$arguments = @{ CommandLine = '${commandLine}'; CurrentDirectory = '${dataDir()}' }`,
    '$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments $arguments',
    '"CREATE_RESULT " + $r.ReturnValue',
  ].join('; ');
  try {
    const result = spawnSync(PS_PATH, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', toEncodedCommand(script)], {
      windowsHide: true,
      timeout: 15000,
      encoding: 'utf8',
    });
    const out = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    appLog(`wmi: rc=${result.status} out=${out.trim().slice(0, 200)}`);
    return /CREATE_RESULT\s+0/.test(out);
  } catch (error) {
    appLog(`wmi failed: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

function statusHandler(req, res) {
  if (!sameOrigin(req)) return sendJson(res, 403, { ok: false, error: 'cross-origin request refused' });
  if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { ok: false, error: 'GET only' });
  const exe = resolveDesktopExe();
  const dir = dataDir();
  return sendJson(res, 200, {
    ok: true,
    platform: process.platform,
    desktop: exe !== null,
    supported: exe !== null && process.platform === 'win32',
    hostPid: process.pid,
    mainPid: process.ppid,
    exe,
    mode: 'powershell-orphan',
    scriptPath: join(dir, SCRIPT_NAME),
    logPath: join(dir, LOG_NAME),
    logTail: readTail(join(dir, LOG_NAME), 1500),
  });
}

function restartHandler(req, res) {
  if (!sameOrigin(req)) return sendJson(res, 403, { ok: false, error: 'cross-origin request refused' });
  if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' });
  const exe = resolveDesktopExe();
  if (!exe) return sendJson(res, 409, { ok: false, error: 'this is not a packaged desktop install' });
  if (process.platform !== 'win32') return sendJson(res, 409, { ok: false, error: 'windows only' });

  const mainPid = process.ppid;
  const probe = probeTarget(mainPid, exe);
  if (probe.verdict === 'mismatch') {
    appLog(`refused: pid ${mainPid} does not look like ${exe} (${probe.detail})`);
    return sendJson(res, 409, { ok: false, error: `pid ${mainPid} does not belong to ${exe} any more` });
  }

  let method = 'none';
  try {
    const scriptPath = writeScript();
    appLog(`restart requested: main=${mainPid} exe=${exe} probe=${probe.verdict}`);
    if (launchOrphaned(scriptPath, mainPid, exe)) method = 'powershell-orphan';
    else if (launchViaWmi(scriptPath, mainPid, exe)) method = 'wmi';
    if (method === 'none') {
      appLog('restart failed: no launcher could be created');
      return sendJson(res, 500, { ok: false, error: 'could not start the restart helper' });
    }
    return sendJson(res, 202, { ok: true, method, mainPid, exe, logPath: join(dataDir(), LOG_NAME) });
  } catch (error) {
    appLog(`restart threw: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    return sendJson(res, 500, { ok: false, error: 'restart request failed' });
  }
}
