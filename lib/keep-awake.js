'use strict';
/**
 * Zero-Dependency OS Idle Keep-Awake Helper (`extension/lib/keep-awake.js`).
 *
 * Prevents CPU & network idle sleep (while allowing monitor/display sleep on Win+L)
 * strictly for the single poller-leader IDE window while Mobile Mode or remote task
 * execution is active.
 *
 * Architectural safeguards (v2.0.35):
 *  - Windows: single-thread PowerShell helper with `windowsHide: true` (no `-WindowStyle Hidden`
 *    flash), calling Win32 `SetThreadExecutionState(0x80000001)` (`ES_CONTINUOUS | ES_SYSTEM_REQUIRED`).
 *    Stays on the same thread waiting on stdin EOF in 60s slices, checking parent PID liveness
 *    and battery discharge < 20% via Win32_Battery. Gracefully handles Constrained Language Mode.
 *  - macOS: `/usr/bin/caffeinate -i -w <parentPid>` + 60s `pmset -g batt` low-battery guard.
 *  - Linux: `systemd-inhibit --what=idle:sleep --mode=block cat` (exits immediately on stdin EOF,
 *    never orphan `sleep infinity`) + 60s `/sys/class/power_supply/BAT*` low-battery guard.
 *  - AC vs Battery power: holds indefinitely on AC power while parent lives (zero 4h cutoff on AC),
 *    and auto-releases on battery below 20% or after 4 hours on battery without phone activity.
 */

const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');

const HOOK_VERSION = '2.0.41';
const HOOK_BUILD = 2041;
const DEFAULT_MAX_INACTIVITY_MS = 4 * 60 * 60 * 1000; // 4 hours
const DEFAULT_MIN_BATTERY_PCT = 20;
const BATTERY_POLL_MS = 60 * 1000;
const AC_RECHECK_COOLDOWN_MS = 5 * 60 * 1000;

function buildWindowsKeepAwakePsScript(parentPid, minBatteryPct = DEFAULT_MIN_BATTERY_PCT) {
  const safePid = Math.max(1, Math.floor(Number(parentPid) || process.pid));
  const safeMinPct = Math.max(5, Math.min(95, Math.floor(Number(minBatteryPct) || DEFAULT_MIN_BATTERY_PCT)));
  return [
    '$ErrorActionPreference = "Stop"',
    'try {',
    '  Add-Type -Namespace PrySky -Name PowerKeepAwake -MemberDefinition \'[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags);\'',
    '} catch {',
    '  [Console]::Error.WriteLine("CLM_BLOCKED: " + $_.Exception.Message)',
    '  exit 2',
    '}',
    '$prev = [PrySky.PowerKeepAwake]::SetThreadExecutionState([uint32]"0x80000001")',
    'if ($prev -eq 0) { [Console]::Error.WriteLine("SET_EXEC_STATE_FAILED"); exit 3 }',
    '[Console]::Out.WriteLine("KEEP_AWAKE_ACTIVE")',
    '[Console]::Out.Flush()',
    'try {',
    '  $bats0 = @(Get-CimInstance -ClassName Win32_Battery -ErrorAction SilentlyContinue)',
    '  $initBatt = $false',
    '  foreach ($b0 in $bats0) {',
    '    if ($b0.BatteryStatus -eq 1) {',
    '      $initBatt = $true',
    `      if ($null -ne $b0.EstimatedChargeRemaining -and [int]$b0.EstimatedChargeRemaining -lt ${safeMinPct}) {`,
    '        [Console]::Out.WriteLine("LOW_BATTERY:" + [int]$b0.EstimatedChargeRemaining)',
    '        [Console]::Out.Flush()',
    '        exit 4',
    '      }',
    '    }',
    '  }',
    '  [Console]::Out.WriteLine("POWER_SOURCE:" + $(if ($initBatt) { "BATTERY" } else { "AC" }))',
    '  [Console]::Out.Flush()',
    '} catch {}',
    'try {',
    '  $readTask = [Console]::In.ReadLineAsync()',
    '  while ($true) {',
    '    if ($readTask.Wait(60000)) { break }',
    `    $p = Get-Process -Id ${safePid} -ErrorAction SilentlyContinue`,
    '    if (-not $p) { break }',
    '    try {',
    '      $bats = @(Get-CimInstance -ClassName Win32_Battery -ErrorAction SilentlyContinue)',
    '      $onBatt = $false',
    '      foreach ($b in $bats) {',
    '        if ($b.BatteryStatus -eq 1) {',
    '          $onBatt = $true',
    `          if ($null -ne $b.EstimatedChargeRemaining -and [int]$b.EstimatedChargeRemaining -lt ${safeMinPct}) {`,
    '            [Console]::Out.WriteLine("LOW_BATTERY:" + [int]$b.EstimatedChargeRemaining)',
    '            [Console]::Out.Flush()',
    '            exit 4',
    '          }',
    '        }',
    '      }',
    '      [Console]::Out.WriteLine("POWER_SOURCE:" + $(if ($onBatt) { "BATTERY" } else { "AC" }))',
    '      [Console]::Out.Flush()',
    '    } catch {}',
    '    [void][PrySky.PowerKeepAwake]::SetThreadExecutionState([uint32]"0x80000001")',
    '  }',
    '} finally {',
    '  [void][PrySky.PowerKeepAwake]::SetThreadExecutionState([uint32]"0x80000000")',
    '}'
  ].join('; ');
}

function parseDarwinPmsetBattery(output) {
  const txt = String(output || '');
  const onBattery = /Now drawing from 'Battery Power'/i.test(txt) || /\bdischarging\b/i.test(txt);
  const m = /(\d{1,3})%/.exec(txt);
  const pct = m ? Number(m[1]) : null;
  return { onBattery, percent: Number.isFinite(pct) ? pct : null };
}

function readLinuxBatterySysfs(sysfsRoot = '/sys/class/power_supply') {
  try {
    if (!fs.existsSync(sysfsRoot)) return { onBattery: false, percent: null };
    const entries = fs.readdirSync(sysfsRoot).filter(n => /^BAT/i.test(n));
    for (const name of entries) {
      const statusPath = path.join(sysfsRoot, name, 'status');
      const capPath = path.join(sysfsRoot, name, 'capacity');
      if (!fs.existsSync(statusPath) || !fs.existsSync(capPath)) continue;
      const status = fs.readFileSync(statusPath, 'utf8').trim();
      const cap = Number(fs.readFileSync(capPath, 'utf8').trim());
      if (/^discharging$/i.test(status) && Number.isFinite(cap)) {
        return { onBattery: true, percent: cap };
      }
    }
  } catch (_) {}
  return { onBattery: false, percent: null };
}

function createKeepAwakeController(opts = {}) {
  const platform = opts.platform || process.platform;
  const spawnFn = opts.spawnFn || spawn;
  const execFileFn = opts.execFileFn || execFile;
  const parentPid = Number(opts.parentPid) || process.pid;
  const maxInactivityMs = Math.max(60000, Number(opts.maxInactivityMs) || DEFAULT_MAX_INACTIVITY_MS);
  const minBatteryPct = Math.max(5, Math.min(95, Number(opts.minBatteryPercent) || DEFAULT_MIN_BATTERY_PCT));
  const batteryPollMs = Math.max(5000, Number(opts.batteryPollMs) || BATTERY_POLL_MS);
  const onStateChange = typeof opts.onStateChange === 'function' ? opts.onStateChange : () => {};
  const onLog = typeof opts.onLog === 'function' ? opts.onLog : () => {};

  let child = null;
  let active = false;
  let confirmedByKernel = false;
  let detectedOnBattery = typeof opts.onBattery === 'boolean' ? opts.onBattery : false;
  let pauseReason = ''; // '' | 'inactivity_4h' | 'low_battery' | 'clm_blocked' | 'unsupported'
  let lowBatteryUntilMs = 0;
  let inactivityRecheckAtMs = 0;
  let clmBlockedPermanent = false;
  let batteryTimer = null;

  function emitChange() {
    try {
      onStateChange({
        active,
        pauseReason,
        onBattery: detectedOnBattery,
        pid: child && child.pid ? Number(child.pid) : 0
      });
    } catch (_) {}
  }

  function clearBatteryTimer() {
    if (batteryTimer) {
      clearInterval(batteryTimer);
      batteryTimer = null;
    }
  }

  function stopChild(nextReason = '') {
    clearBatteryTimer();
    const proc = child;
    child = null;
    const wasActive = active;
    const prevReason = pauseReason;
    active = false;
    confirmedByKernel = false;
    pauseReason = nextReason;

    if (proc) {
      try {
        if (proc.stdin && !proc.stdin.destroyed) {
          proc.stdin.end();
        }
      } catch (_) {}
      try {
        proc.kill();
      } catch (_) {}
    }

    if (wasActive || prevReason !== nextReason) {
      emitChange();
    }
  }

  function startPosixBatteryMonitor() {
    clearBatteryTimer();
    if (platform !== 'darwin' && platform !== 'linux') return;
    const checkOnce = () => {
      if (!child) return;
      if (platform === 'darwin') {
        execFileFn('/usr/bin/pmset', ['-g', 'batt'], { timeout: 3000 }, (err, stdout) => {
          if (err || !child) return;
          const b = parseDarwinPmsetBattery(stdout);
          detectedOnBattery = Boolean(b.onBattery);
          if (b.onBattery && b.percent !== null && b.percent < minBatteryPct) {
            lowBatteryUntilMs = Date.now() + 5 * 60 * 1000;
            onLog(`Keep-Awake paused due to low battery (${b.percent}%).`);
            stopChild('low_battery');
          }
        });
      } else if (platform === 'linux') {
        const b = readLinuxBatterySysfs(opts.linuxSysfsRoot);
        detectedOnBattery = Boolean(b.onBattery);
        if (b.onBattery && b.percent !== null && b.percent < minBatteryPct) {
          lowBatteryUntilMs = Date.now() + 5 * 60 * 1000;
          onLog(`Keep-Awake paused due to low battery (${b.percent}%).`);
          stopChild('low_battery');
        }
      }
    };
    checkOnce();
    batteryTimer = setInterval(checkOnce, batteryPollMs);
    if (batteryTimer && typeof batteryTimer.unref === 'function') batteryTimer.unref();
  }

  function startChild() {
    if (child || clmBlockedPermanent) return;

    try {
      if (platform === 'win32') {
        const psScript = buildWindowsKeepAwakePsScript(parentPid, minBatteryPct);
        const proc = spawnFn(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', psScript],
          {
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe']
          }
        );
        child = proc;
        if (typeof proc.unref === 'function') proc.unref();
        if (proc.stdout && typeof proc.stdout.unref === 'function') proc.stdout.unref();
        if (proc.stderr && typeof proc.stderr.unref === 'function') proc.stderr.unref();
        active = true;
        pauseReason = '';
        emitChange();

        let stdoutBuf = '';
        let stderrBuf = '';
        if (proc.stdout) {
          proc.stdout.on('data', (chunk) => {
            const piece = String(chunk || '');
            stdoutBuf += piece;
            if (stdoutBuf.length > 4096) stdoutBuf = stdoutBuf.slice(-2048);
            if (!confirmedByKernel && stdoutBuf.includes('KEEP_AWAKE_ACTIVE')) {
              confirmedByKernel = true;
              emitChange();
            }
            if (/POWER_SOURCE:BATTERY\b/.test(piece)) {
              detectedOnBattery = true;
            } else if (/POWER_SOURCE:AC\b/.test(piece)) {
              detectedOnBattery = false;
            }
            if (piece.includes('LOW_BATTERY') || stdoutBuf.includes('LOW_BATTERY')) {
              detectedOnBattery = true;
              lowBatteryUntilMs = Date.now() + 5 * 60 * 1000;
              onLog('Keep-Awake paused on Windows due to battery < 20%.');
              stopChild('low_battery');
            }
          });
        }
        if (proc.stderr) {
          proc.stderr.on('data', (chunk) => {
            stderrBuf += String(chunk || '');
          });
        }
        proc.on('error', (err) => {
          onLog(`Keep-Awake spawn error: ${err && err.message ? err.message : String(err)}`);
          if (child === proc) stopChild('unsupported');
        });
        proc.on('close', (code) => {
          if (child !== proc) return;
          child = null;
          clearBatteryTimer();
          active = false;
          if (code === 2 || /CLM_BLOCKED/i.test(stderrBuf)) {
            clmBlockedPermanent = true;
            pauseReason = 'clm_blocked';
            onLog('Keep-Awake disabled: PowerShell Constrained Language Mode blocked Add-Type.');
          } else if (code === 4 || /LOW_BATTERY/i.test(stdoutBuf)) {
            lowBatteryUntilMs = Date.now() + 5 * 60 * 1000;
            pauseReason = 'low_battery';
          }
          emitChange();
        });
        return;
      }

      if (platform === 'darwin') {
        const proc = spawnFn(
          '/usr/bin/caffeinate',
          ['-i', '-w', String(parentPid)],
          {
            stdio: ['ignore', 'ignore', 'ignore']
          }
        );
        child = proc;
        if (typeof proc.unref === 'function') proc.unref();
        if (proc.stdout && typeof proc.stdout.unref === 'function') proc.stdout.unref();
        if (proc.stderr && typeof proc.stderr.unref === 'function') proc.stderr.unref();
        active = true;
        pauseReason = '';
        startPosixBatteryMonitor();
        emitChange();
        proc.on('error', () => {
          if (child === proc) stopChild('unsupported');
        });
        proc.on('close', () => {
          if (child !== proc) return;
          child = null;
          clearBatteryTimer();
          active = false;
          emitChange();
        });
        return;
      }

      if (platform === 'linux') {
        const proc = spawnFn(
          'systemd-inhibit',
          [
            '--what=idle:sleep',
            '--who=Agent Remote',
            '--why=Remote AI agent standby',
            '--mode=block',
            'cat'
          ],
          {
            stdio: ['pipe', 'ignore', 'ignore']
          }
        );
        child = proc;
        if (typeof proc.unref === 'function') proc.unref();
        if (proc.stdout && typeof proc.stdout.unref === 'function') proc.stdout.unref();
        if (proc.stderr && typeof proc.stderr.unref === 'function') proc.stderr.unref();
        active = true;
        pauseReason = '';
        startPosixBatteryMonitor();
        emitChange();
        proc.on('error', () => {
          // Silent no-op when systemd-inhibit binary is absent
          if (child === proc) stopChild('unsupported');
        });
        proc.on('close', () => {
          if (child !== proc) return;
          child = null;
          clearBatteryTimer();
          active = false;
          emitChange();
        });
        return;
      }
    } catch (err) {
      onLog(`Keep-Awake exception: ${err && err.message ? err.message : String(err)}`);
      stopChild('unsupported');
    }
  }

  /**
   * Synchronizes Keep-Awake state based on leader ownership, setting, remote activity, and 4h cap.
   */
  function sync(stateParams = {}) {
    const now = Number(stateParams.now) || Date.now();
    const enabled = stateParams.enabled !== false;
    const isLeader = Boolean(stateParams.isLeader);
    const shouldHoldBase = Boolean(
      stateParams.awayMode ||
      stateParams.taskBusy ||
      stateParams.heldWait
    );

    if (!enabled || !isLeader || !shouldHoldBase) {
      stopChild('');
      return getStatus();
    }

    if (clmBlockedPermanent) {
      return getStatus();
    }

    if (typeof stateParams.onBattery === 'boolean') {
      detectedOnBattery = stateParams.onBattery;
    } else if (!child && pauseReason === 'inactivity_4h' && inactivityRecheckAtMs > 0 && now >= inactivityRecheckAtMs) {
      if (platform === 'linux') {
        const b = readLinuxBatterySysfs(opts.linuxSysfsRoot);
        detectedOnBattery = Boolean(b.onBattery);
      } else if (typeof opts.onBattery !== 'boolean') {
        // Allow helper to re-probe power source every 5m after 4h battery pause in case AC charger was plugged back in
        detectedOnBattery = false;
      }
    }

    // 4-hour phone inactivity guard applies strictly on battery power; AC power holds indefinitely while parent lives
    const lastActivityAt = Number(stateParams.lastActivityAt) || 0;
    if (detectedOnBattery && !stateParams.taskBusy && lastActivityAt > 0 && (now - lastActivityAt) > maxInactivityMs) {
      inactivityRecheckAtMs = now + AC_RECHECK_COOLDOWN_MS;
      if (child || pauseReason !== 'inactivity_4h') {
        onLog('Keep-Awake auto-released after 4 hours on battery without phone activity.');
        stopChild('inactivity_4h');
      }
      return getStatus();
    }
    if (!detectedOnBattery && pauseReason === 'inactivity_4h') {
      pauseReason = '';
      inactivityRecheckAtMs = 0;
    }

    // Low-battery cooldown window (re-checks every 5 min in case user plugged in charger)
    if (lowBatteryUntilMs > now) {
      if (child) stopChild('low_battery');
      return getStatus();
    }

    if (!child) {
      startChild();
    }
    return getStatus();
  }

  function stop() {
    stopChild('');
  }

  function getPid() {
    return child && child.pid ? Number(child.pid) : 0;
  }

  function getStatus() {
    return {
      active: Boolean(active && child),
      confirmedByKernel: Boolean(confirmedByKernel && active && child),
      onBattery: Boolean(detectedOnBattery),
      pauseReason,
      pid: getPid()
    };
  }

  return {
    sync,
    stop,
    getPid,
    getStatus
  };
}

module.exports = {
  HOOK_VERSION,
  HOOK_BUILD,
  DEFAULT_MAX_INACTIVITY_MS,
  DEFAULT_MIN_BATTERY_PCT,
  buildWindowsKeepAwakePsScript,
  parseDarwinPmsetBattery,
  readLinuxBatterySysfs,
  createKeepAwakeController
};
