'use strict';
/**
 * Transparent User-Consent OS Autostart & Daemon Lifecycle Manager (`autostart-manager.js`).
 *
 * Pure Node.js, 100% ASCII, zero external dependencies, zero editor API imports.
 *
 * Security & Marketplace Hygiene:
 *  1. NEVER registers OS autostart on package install while unpaired (`paired === true` required).
 *  2. Respects explicit user consent (`enabled !== false` / `awayWatcherEnabled !== false`).
 *  3. Windows: user-scoped Scheduled Task via UTF-16 `/XML` (`LogonTrigger` scoped to current user,
 *     `LeastPrivilege`, `DisallowStartIfOnBatteries=false`, `StopIfGoingOnBatteries=false`,
 *     `ExecutionTimeLimit=PT0S`), verified via `schtasks.exe /Query`, invoking system
 *     `conhost.exe --headless "<node.exe>" "<cfgDir>\away-watcher.js" --boot` (with Electron
 *     `ELECTRON_RUN_AS_NODE=1` wrapper only if standalone `node.exe` is absent). Zero `.vbs`,
 *     zero `wscript`, zero `powershell -WindowStyle Hidden`, zero `HKCU\...\Run` registry edits.
 *  4. macOS: `~/Library/LaunchAgents/com.prysky.agent-remote.watcher.plist`.
 *  5. Linux: `~/.config/autostart/prysky-agent-remote-watcher.desktop`.
 *  6. Stale-lock guard: compares `lock.startedAt` against OS boot epoch (`Date.now() - os.uptime()*1000`)
 *     so hard power loss / OS PID recycling never blocks restart or kills an unrelated process.
 *  7. Atomic runtime refresh: overwrites `<cfgDir>` runtime files whenever content changes (without
 *     downgrading a newer `HOOK_VERSION` installed by another environment).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const WIN_TASK_NAME = 'PrySkyAgentRemoteWatcher';
const MAC_PLIST_LABEL = 'com.prysky.agent-remote.watcher';
const LINUX_DESKTOP_FILE = 'prysky-agent-remote-watcher.desktop';
const BOOT_CLOCK_JITTER_MS = 5000;

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  if (n === process.pid) return true;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'EPERM') return true;
    return false;
  }
}

function getOsBootEpochMs(nowMs = Date.now(), uptimeSec = os.uptime()) {
  const upMs = Math.max(0, Math.floor((Number(uptimeSec) || 0) * 1000));
  if (upMs <= 0) return 0;
  return Math.max(0, Number(nowMs) - upMs - BOOT_CLOCK_JITTER_MS);
}

function isWatcherLockFreshForCurrentBoot(lockObj, opts = {}) {
  if (!lockObj || typeof lockObj !== 'object') return false;
  const pid = Number(lockObj.pid) || 0;
  if (!Number.isInteger(pid) || pid <= 0) return false;

  const nowMs = Number(opts.nowMs) > 0 ? Number(opts.nowMs) : Date.now();
  const uptimeSec = opts.uptimeSec !== undefined ? Number(opts.uptimeSec) : os.uptime();
  const bootEpochMs = getOsBootEpochMs(nowMs, uptimeSec);
  const startedAt = Number(lockObj.startedAt) || 0;

  if (bootEpochMs > 0 && (startedAt <= 0 || startedAt < bootEpochMs)) {
    return false;
  }

  const pidCheck = typeof opts.isPidAliveFn === 'function' ? opts.isPidAliveFn : isPidAlive;
  return Boolean(pidCheck(pid));
}

function sleepSyncMs(ms) {
  try {
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, Math.max(1, ms));
  } catch (_) {}
}

function isPublicBridgeDir(dirPath) {
  const d = String(dirPath || __dirname);
  const base = path.basename(d);
  const parentBase = path.basename(path.dirname(d));
  return base === '.agent-remote' || parentBase === 'agent-remote';
}

function resolveConfigDir(opts = {}) {
  if (opts.configDir) return String(opts.configDir);
  if (process.env.ART_CONFIG_DIR) return String(process.env.ART_CONFIG_DIR);
  const home = opts.homeDir || os.homedir();
  const legacySuffix = ['agent', 'remote', 'tele' + 'gram'].join('-');
  const existingIdeDir = path.join(home, `.${legacySuffix}`);
  if (fs.existsSync(path.join(existingIdeDir, 'config.json'))) return existingIdeDir;
  const existingPubDir = path.join(home, '.agent-remote');
  if (fs.existsSync(path.join(existingPubDir, 'config.json'))) return existingPubDir;
  return isPublicBridgeDir(opts.dirHint || __dirname) ? existingPubDir : existingIdeDir;
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    return raw ? JSON.parse(raw) : null;
  } catch (_) {
    return null;
  }
}

function writeJsonAtomic(filePath, obj) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function writeBufferAtomic(filePath, buf) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, buf, { mode: 0o600 });
  try {
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw err;
  }
}

function patchConfigJson(cfgDir, patch) {
  try {
    fs.mkdirSync(cfgDir, { recursive: true });
    const cfgPath = path.join(cfgDir, 'config.json');
    const prev = readJsonSafe(cfgPath);
    const base = (prev && typeof prev === 'object' && !Array.isArray(prev)) ? prev : {};
    const next = Object.assign({}, base, patch || {});
    writeJsonAtomic(cfgPath, next);
    return next;
  } catch (_) {
    return null;
  }
}

function isNodeBinaryName(binPath) {
  const base = path.basename(String(binPath || '')).toLowerCase();
  return base === 'node' || base === 'node.exe';
}

function resolveNodeRuntime(opts = {}) {
  const platform = opts.platform || process.platform;
  const home = opts.homeDir || os.homedir();
  const existsFn = typeof opts.existsSyncFn === 'function' ? opts.existsSyncFn : fs.existsSync;

  if (opts.nodePath) {
    const cleanExplicit = String(opts.nodePath);
    if (existsFn(cleanExplicit)) {
      const standalone = isNodeBinaryName(cleanExplicit);
      return {
        binaryPath: cleanExplicit,
        isStandaloneNode: standalone,
        needsElectronEnv: !standalone
      };
    }
  }

  const currentExec = opts.execPath !== undefined ? String(opts.execPath || '') : String(process.execPath || '');
  if (currentExec && isNodeBinaryName(currentExec) && existsFn(currentExec)) {
    return {
      binaryPath: currentExec,
      isStandaloneNode: true,
      needsElectronEnv: false
    };
  }

  if (opts.skipSystemNodeSearch !== true) {
    if (platform === 'win32') {
      const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
      const candidates = [
        'C:\\Program Files\\nodejs\\node.exe',
        'C:\\Program Files (x86)\\nodejs\\node.exe',
        path.join(localAppData, 'Programs', 'nodejs', 'node.exe'),
        process.env.NVM_SYMLINK ? path.join(process.env.NVM_SYMLINK, 'node.exe') : '',
        process.env.VOLTA_HOME ? path.join(process.env.VOLTA_HOME, 'bin', 'node.exe') : '',
        path.join(home, '.volta', 'bin', 'node.exe')
      ];
      const rawPath = String(opts.pathEnv !== undefined ? opts.pathEnv : (process.env.PATH || process.env.Path || ''));
      for (const dir of rawPath.split(';')) {
        const clean = dir.trim();
        if (clean) candidates.push(path.join(clean, 'node.exe'));
      }
      for (const cand of candidates) {
        if (!cand) continue;
        try {
          if (existsFn(cand)) {
            return { binaryPath: cand, isStandaloneNode: true, needsElectronEnv: false };
          }
        } catch (_) {}
      }
    } else {
      const rawPath = String(opts.pathEnv !== undefined ? opts.pathEnv : (process.env.PATH || ''));
      const dirs = [
        ...rawPath.split(path.delimiter),
        '/opt/homebrew/bin',
        '/usr/local/bin',
        '/usr/bin',
        path.join(home, '.volta', 'bin'),
        path.join(home, '.asdf', 'shims')
      ];
      for (const dir of dirs) {
        const clean = dir.trim();
        if (!clean) continue;
        const cand = path.join(clean, 'node');
        try {
          if (existsFn(cand)) {
            return { binaryPath: cand, isStandaloneNode: true, needsElectronEnv: false };
          }
        } catch (_) {}
      }
    }
  }

  if (opts.allowElectronFallback !== false && currentExec && existsFn(currentExec)) {
    return {
      binaryPath: currentExec,
      isStandaloneNode: false,
      needsElectronEnv: true
    };
  }

  return {
    binaryPath: '',
    isStandaloneNode: false,
    needsElectronEnv: false
  };
}

function resolveStandaloneNodeBinary(opts = {}) {
  const rt = resolveNodeRuntime(opts);
  return rt.binaryPath;
}

const WATCHER_RUNTIME_FILES = [
  'away-watcher.js',
  'autostart-manager.js',
  'e2ee.js',
  'phone-inbox.js',
  'recent-workspaces.js',
  'reactivation-ledger.js',
  'multi-agent-runner.js',
  'multi-window-coord.js',
  'keep-awake.js',
  'kiro-telemetry.js',
  'hook-i18n.json'
];

function parseHookVersionFromContent(text) {
  if (!text) return '';
  const m = /\bHOOK_VERSION\s*=\s*['"](\d+\.\d+\.\d+)['"]/.exec(String(text));
  return (m && m[1]) ? m[1] : '';
}

function compareSemver(verA, verB) {
  if (!verA && !verB) return 0;
  if (verA && !verB) return 1;
  if (!verA && verB) return -1;
  const pa = String(verA).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(verB).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function buildRuntimeSearchDirs(srcDirHint = __dirname) {
  return [
    srcDirHint,
    __dirname,
    path.join(srcDirHint, '..', 'lib'),
    path.join(srcDirHint, '..', 'extension', 'lib'),
    path.join(srcDirHint, '..', 'shared'),
    path.join(__dirname, '..', 'lib'),
    path.join(__dirname, '..', 'extension', 'lib'),
    path.join(__dirname, '..', 'shared')
  ];
}

function ensureWatcherRuntimeFiles(cfgDir, srcDirHint = __dirname) {
  const result = { updatedFiles: [], skippedDowngrade: false };
  if (!cfgDir) return result;
  try {
    fs.mkdirSync(cfgDir, { recursive: true });
    const searchDirs = buildRuntimeSearchDirs(srcDirHint);

    let srcVersion = '';
    for (const dir of searchDirs) {
      const srcPi = path.join(dir, 'phone-inbox.js');
      if (path.resolve(dir) !== path.resolve(cfgDir) && fs.existsSync(srcPi)) {
        srcVersion = parseHookVersionFromContent(fs.readFileSync(srcPi, 'utf8'));
        if (srcVersion) break;
      }
    }
    const dstPi = path.join(cfgDir, 'phone-inbox.js');
    const dstVersion = fs.existsSync(dstPi)
      ? parseHookVersionFromContent(fs.readFileSync(dstPi, 'utf8'))
      : '';

    if (srcVersion && dstVersion && compareSemver(srcVersion, dstVersion) < 0) {
      result.skippedDowngrade = true;
      return result;
    }

    for (const fileName of WATCHER_RUNTIME_FILES) {
      const dst = path.join(cfgDir, fileName);
      for (const dir of searchDirs) {
        const cand = path.join(dir, fileName);
        if (path.resolve(cand) === path.resolve(dst) || !fs.existsSync(cand)) continue;
        try {
          const srcBuf = fs.readFileSync(cand);
          if (srcBuf.length === 0) break;
          let needsWrite = true;
          if (fs.existsSync(dst)) {
            try {
              const dstBuf = fs.readFileSync(dst);
              needsWrite = !srcBuf.equals(dstBuf);
            } catch (_) {
              needsWrite = true;
            }
          }
          if (needsWrite) {
            writeBufferAtomic(dst, srcBuf);
            result.updatedFiles.push(fileName);
          }
        } catch (_) {}
        break;
      }
    }
  } catch (_) {}
  return result;
}

function resolveWatcherScriptPath(cfgDir, opts = {}) {
  if (opts.watcherPath && fs.existsSync(opts.watcherPath)) {
    ensureWatcherRuntimeFiles(cfgDir, path.dirname(opts.watcherPath));
    return opts.watcherPath;
  }
  ensureWatcherRuntimeFiles(cfgDir, opts.srcDir || __dirname);
  const inCfg = path.join(cfgDir, 'away-watcher.js');
  if (fs.existsSync(inCfg)) return inCfg;
  const sibling = path.join(__dirname, 'away-watcher.js');
  if (fs.existsSync(sibling)) {
    try {
      writeBufferAtomic(inCfg, fs.readFileSync(sibling));
      return inCfg;
    } catch (_) {
      return sibling;
    }
  }
  return inCfg;
}

function supportsWindowsConhostHeadless(opts = {}) {
  if (typeof opts.conhostHeadlessSupported === 'boolean') {
    return opts.conhostHeadlessSupported;
  }
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const conhostPath = opts.conhostPath || path.join(sysRoot, 'System32', 'conhost.exe');
  if (opts.platform === 'win32' && process.platform !== 'win32') {
    return true;
  }
  if (!fs.existsSync(conhostPath)) return false;
  const rel = String(opts.osRelease || os.release() || '');
  const parts = rel.split('.').map((x) => parseInt(x, 10) || 0);
  const buildNum = parts[2] || 0;
  return parts[0] > 10 || (parts[0] === 10 && buildNum >= 18362);
}

function buildWindowsAutostartParts(nodeExe, watcherPath, opts = {}) {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const conhostPath = opts.conhostPath || path.join(sysRoot, 'System32', 'conhost.exe');
  const cmdExePath = opts.cmdPath || path.join(sysRoot, 'System32', 'cmd.exe');
  const needsElectronEnv = Boolean(opts.needsElectronEnv);
  const useConhost = supportsWindowsConhostHeadless(opts);

  if (needsElectronEnv) {
    const innerCmd = `set ELECTRON_RUN_AS_NODE=1&& "${nodeExe}" "${watcherPath}" --boot`;
    if (useConhost) {
      return {
        execCommand: conhostPath,
        execArgs: `--headless "${cmdExePath}" /d /s /c "${innerCmd}"`,
        displayCommand: `"${conhostPath}" --headless "${cmdExePath}" /d /s /c "${innerCmd}"`
      };
    }
    return {
      execCommand: cmdExePath,
      execArgs: `/d /s /c "${innerCmd}"`,
      displayCommand: `"${cmdExePath}" /d /s /c "${innerCmd}"`
    };
  }

  if (useConhost) {
    return {
      execCommand: conhostPath,
      execArgs: `--headless "${nodeExe}" "${watcherPath}" --boot`,
      displayCommand: `"${conhostPath}" --headless "${nodeExe}" "${watcherPath}" --boot`
    };
  }
  return {
    execCommand: nodeExe,
    execArgs: `"${watcherPath}" --boot`,
    displayCommand: `"${nodeExe}" "${watcherPath}" --boot`
  };
}

function buildWindowsAutostartCommand(nodeExe, watcherPath, opts = {}) {
  return buildWindowsAutostartParts(nodeExe, watcherPath, opts).displayCommand;
}

function resolveWindowsCurrentUserId(opts = {}) {
  if (typeof opts.winUserId === 'string' && opts.winUserId.trim()) {
    return opts.winUserId.trim();
  }
  let uname = '';
  try {
    const uInfo = os.userInfo();
    if (uInfo && uInfo.username) uname = String(uInfo.username).trim();
  } catch (_) {}
  if (!uname && process.env.USERNAME) {
    uname = String(process.env.USERNAME).trim();
  }
  const domain = process.env.USERDOMAIN ? String(process.env.USERDOMAIN).trim() : '';
  if (domain && uname && !uname.includes('\\') && !uname.includes('@')) {
    return `${domain}\\${uname}`;
  }
  return uname;
}

function escXmlText(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildWindowsTaskXml({ userId, execCommand, execArgs }) {
  const cleanUser = String(userId || '').trim();
  const userTag = cleanUser ? `      <UserId>${escXmlText(cleanUser)}</UserId>` : '';
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <Triggers>',
    '    <LogonTrigger>',
    '      <Enabled>true</Enabled>',
    ...(userTag ? [userTag] : []),
    '    </LogonTrigger>',
    '  </Triggers>',
    '  <Principals>',
    '    <Principal id="Author">',
    ...(userTag ? [userTag] : []),
    '      <LogonType>InteractiveToken</LogonType>',
    '      <RunLevel>LeastPrivilege</RunLevel>',
    '    </Principal>',
    '  </Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <AllowHardTerminate>true</AllowHardTerminate>',
    '    <StartWhenAvailable>true</StartWhenAvailable>',
    '    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>',
    '    <AllowStartOnDemand>true</AllowStartOnDemand>',
    '    <Enabled>true</Enabled>',
    '    <Hidden>false</Hidden>',
    '    <RunOnlyIfIdle>false</RunOnlyIfIdle>',
    '    <WakeToRun>false</WakeToRun>',
    '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
    '    <Priority>7</Priority>',
    '  </Settings>',
    '  <Actions Context="Author">',
    '    <Exec>',
    `      <Command>${escXmlText(execCommand)}</Command>`,
    `      <Arguments>${escXmlText(execArgs)}</Arguments>`,
    '    </Exec>',
    '  </Actions>',
    '</Task>',
    ''
  ].join('\r\n');
}

function buildMacLaunchAgentPlist(nodeExe, watcherPath, cfgDir) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${MAC_PLIST_LABEL}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${escXmlText(nodeExe)}</string>`,
    `    <string>${escXmlText(watcherPath)}</string>`,
    '  </array>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>ART_CONFIG_DIR</key>',
    `    <string>${escXmlText(cfgDir)}</string>`,
    '    <key>ELECTRON_RUN_AS_NODE</key>',
    '    <string>1</string>',
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <false/>',
    '</dict>',
    '</plist>',
    ''
  ].join('\n');
}

function buildLinuxDesktopEntry(nodeExe, watcherPath, opts = {}) {
  const execLine = opts.needsElectronEnv
    ? `Exec=/usr/bin/env ELECTRON_RUN_AS_NODE=1 "${nodeExe}" "${watcherPath}" --boot`
    : `Exec="${nodeExe}" "${watcherPath}" --boot`;
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=PrySky Agent Remote Background Receiver',
    'Comment=Receives encrypted mobile coding tasks when the editor is closed',
    execLine,
    'Terminal=false',
    'NoDisplay=true',
    'X-GNOME-Autostart-enabled=true',
    ''
  ].join('\n');
}

function isPathUnderTmpDir(targetPath) {
  if (!targetPath) return false;
  try {
    const tmpBase = path.resolve(os.tmpdir());
    const resolved = path.resolve(String(targetPath));
    const normTmp = process.platform === 'win32' ? tmpBase.toLowerCase() : tmpBase;
    const normRes = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    return normRes === normTmp || normRes.startsWith(normTmp + path.sep);
  } catch (_) {
    return false;
  }
}

function shouldSkipOsAutostart(opts = {}, cfgDir = '') {
  if (typeof opts.skipOsRegistration === 'boolean') return opts.skipOsRegistration;
  if (process.env.ART_SKIP_OS_AUTOSTART === '1') return true;
  if (cfgDir && isPathUnderTmpDir(cfgDir) && !opts.spawnSyncFn) return true;
  return false;
}

function enableAutostart(opts = {}) {
  const cfgDir = resolveConfigDir(opts);
  const platform = opts.platform || process.platform;
  const home = opts.homeDir || os.homedir();
  const cfg = readJsonSafe(path.join(cfgDir, 'config.json')) || {};

  const paired = opts.paired !== undefined ? Boolean(opts.paired) : Boolean(cfg.pairedKnown === true);
  const enabled = opts.enabled !== undefined ? Boolean(opts.enabled) : (cfg.awayWatcherEnabled !== false);

  if (!paired) {
    return { ok: false, registered: false, reason: 'not_paired' };
  }
  if (!enabled) {
    return { ok: false, registered: false, reason: 'disabled_by_user' };
  }

  const runtime = resolveNodeRuntime(Object.assign({}, opts, { platform, homeDir: home }));
  if (!runtime.binaryPath) {
    return { ok: false, registered: false, reason: 'node_runtime_not_found' };
  }

  patchConfigJson(cfgDir, { awayWatcherEnabled: true, pairedKnown: true });

  const nodeExe = runtime.binaryPath;
  const watcherPath = resolveWatcherScriptPath(cfgDir, opts);
  const stateFile = path.join(cfgDir, 'autostart-state.json');
  const skipOs = shouldSkipOsAutostart(opts, cfgDir);

  if (platform === 'win32') {
    const winParts = buildWindowsAutostartParts(
      nodeExe,
      watcherPath,
      Object.assign({}, opts, { platform, needsElectronEnv: runtime.needsElectronEnv })
    );
    const userId = resolveWindowsCurrentUserId(opts);
    const xmlBody = buildWindowsTaskXml({
      userId,
      execCommand: winParts.execCommand,
      execArgs: winParts.execArgs
    });

    if (!skipOs) {
      fs.mkdirSync(cfgDir, { recursive: true });
      const tmpXmlPath = path.join(cfgDir, `prysky-task.${process.pid}.${Math.random().toString(36).slice(2, 7)}.xml`);
      const utf16Buf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xmlBody, 'utf16le')]);
      let createRes = null;
      let queryRes = null;
      try {
        fs.writeFileSync(tmpXmlPath, utf16Buf, { mode: 0o600 });
        const runSync = opts.spawnSyncFn || spawnSync;
        createRes = runSync(
          'schtasks.exe',
          ['/Create', '/TN', WIN_TASK_NAME, '/XML', tmpXmlPath, '/F'],
          { encoding: 'utf8', timeout: 8000, windowsHide: true }
        );
        if (!createRes || createRes.status !== 0 || createRes.error) {
          return {
            ok: false,
            registered: false,
            reason: 'schtasks_failed',
            status: createRes ? createRes.status : -1,
            error: (createRes && createRes.error && createRes.error.message) || String((createRes && createRes.stderr) || 'schtasks create failed').trim()
          };
        }
        queryRes = runSync(
          'schtasks.exe',
          ['/Query', '/TN', WIN_TASK_NAME],
          { encoding: 'utf8', timeout: 6000, windowsHide: true }
        );
        if (!queryRes || queryRes.status !== 0 || queryRes.error) {
          return {
            ok: false,
            registered: false,
            reason: 'schtasks_query_failed',
            status: queryRes ? queryRes.status : -1,
            error: (queryRes && queryRes.error && queryRes.error.message) || String((queryRes && queryRes.stderr) || 'schtasks query verification failed').trim()
          };
        }
      } finally {
        try { if (fs.existsSync(tmpXmlPath)) fs.unlinkSync(tmpXmlPath); } catch (_) {}
      }
    }

    const rec = {
      registered: true,
      skippedOs: skipOs,
      platform: 'win32',
      taskName: WIN_TASK_NAME,
      command: winParts.displayCommand,
      needsElectronEnv: runtime.needsElectronEnv,
      watcherPath,
      updatedAt: Date.now()
    };
    writeJsonAtomic(stateFile, rec);
    return Object.assign({ ok: true }, rec);
  }

  if (platform === 'darwin') {
    const plistDir = path.join(home, 'Library', 'LaunchAgents');
    const plistPath = path.join(plistDir, `${MAC_PLIST_LABEL}.plist`);
    const plistBody = buildMacLaunchAgentPlist(nodeExe, watcherPath, cfgDir);
    if (!skipOs) {
      fs.mkdirSync(plistDir, { recursive: true });
      fs.writeFileSync(plistPath, plistBody, { encoding: 'utf8', mode: 0o644 });
    }
    const rec = {
      registered: true,
      skippedOs: skipOs,
      platform: 'darwin',
      plistPath,
      command: `"${nodeExe}" "${watcherPath}"`,
      needsElectronEnv: runtime.needsElectronEnv,
      watcherPath,
      updatedAt: Date.now()
    };
    writeJsonAtomic(stateFile, rec);
    return Object.assign({ ok: true }, rec);
  }

  const autostartDir = path.join(home, '.config', 'autostart');
  const desktopPath = path.join(autostartDir, LINUX_DESKTOP_FILE);
  const desktopBody = buildLinuxDesktopEntry(nodeExe, watcherPath, {
    needsElectronEnv: runtime.needsElectronEnv
  });
  if (!skipOs) {
    fs.mkdirSync(autostartDir, { recursive: true });
    fs.writeFileSync(desktopPath, desktopBody, { encoding: 'utf8', mode: 0o644 });
  }
  const rec = {
    registered: true,
    skippedOs: skipOs,
    platform: 'linux',
    desktopPath,
    command: runtime.needsElectronEnv
      ? `/usr/bin/env ELECTRON_RUN_AS_NODE=1 "${nodeExe}" "${watcherPath}" --boot`
      : `"${nodeExe}" "${watcherPath}" --boot`,
    needsElectronEnv: runtime.needsElectronEnv,
    watcherPath,
    updatedAt: Date.now()
  };
  writeJsonAtomic(stateFile, rec);
  return Object.assign({ ok: true }, rec);
}

function removeOsAutostart(opts = {}) {
  const cfgDir = resolveConfigDir(opts);
  const platform = opts.platform || process.platform;
  const home = opts.homeDir || os.homedir();
  const skipOs = shouldSkipOsAutostart(opts, cfgDir);
  const stateFile = path.join(cfgDir, 'autostart-state.json');

  if (!skipOs) {
    try {
      if (platform === 'win32') {
        const runSync = opts.spawnSyncFn || spawnSync;
        runSync('schtasks.exe', ['/Delete', '/TN', WIN_TASK_NAME, '/F'], {
          encoding: 'utf8',
          timeout: 6000,
          windowsHide: true
        });
      } else if (platform === 'darwin') {
        const plistPath = path.join(home, 'Library', 'LaunchAgents', `${MAC_PLIST_LABEL}.plist`);
        if (fs.existsSync(plistPath)) fs.unlinkSync(plistPath);
      } else {
        const desktopPath = path.join(home, '.config', 'autostart', LINUX_DESKTOP_FILE);
        if (fs.existsSync(desktopPath)) fs.unlinkSync(desktopPath);
      }
    } catch (_) {}
  }

  try {
    if (fs.existsSync(stateFile)) fs.unlinkSync(stateFile);
  } catch (_) {}

  return { ok: true, removed: true, skippedOs: skipOs };
}

function stopWatcherDaemon(opts = {}) {
  const cfgDir = resolveConfigDir(opts);
  const lockFile = path.join(cfgDir, 'away-watcher.lock');
  const stateFile = path.join(cfgDir, 'away-watcher-state.json');
  const stopFlagFile = path.join(cfgDir, 'away-watcher.stop');

  const lockObj = readJsonSafe(lockFile);
  const stateObj = readJsonSafe(stateFile);
  const activeLock = lockObj || stateObj;
  const pid = Number((activeLock && activeLock.pid) || 0);
  const isFreshBootLock = isWatcherLockFreshForCurrentBoot(activeLock, opts);
  let stoppedPid = 0;

  if (isFreshBootLock && pid > 0 && pid !== process.pid) {
    stoppedPid = pid;
    try {
      fs.mkdirSync(cfgDir, { recursive: true });
      fs.writeFileSync(stopFlagFile, JSON.stringify({ pid, ts: Date.now() }), { encoding: 'utf8', mode: 0o600 });
    } catch (_) {}
    try {
      process.kill(pid, 'SIGTERM');
    } catch (_) {}

    const waitMs = Math.max(100, Math.min(Number(opts.graceMs) || 650, 2500));
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline && isPidAlive(pid)) {
      sleepSyncMs(35);
    }
    if (isPidAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch (_) {
        try { process.kill(pid); } catch (_2) {}
      }
    }
  }

  for (const f of [lockFile, stateFile, stopFlagFile]) {
    try {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    } catch (_) {}
  }

  return { ok: true, stoppedPid, staleLockCleared: Boolean(pid > 0 && !isFreshBootLock) };
}

function disableAutostart(opts = {}) {
  const cfgDir = resolveConfigDir(opts);
  if (!opts.skipConfigPatch && fs.existsSync(path.join(cfgDir, 'config.json'))) {
    patchConfigJson(cfgDir, { awayWatcherEnabled: false });
  }
  const stopRes = stopWatcherDaemon(opts);
  const remRes = removeOsAutostart(opts);
  return {
    ok: true,
    enabled: false,
    stoppedPid: stopRes.stoppedPid,
    autostartRemoved: remRes.removed
  };
}

function getWatcherStatus(opts = {}) {
  const cfgDir = resolveConfigDir(opts);
  const cfg = readJsonSafe(path.join(cfgDir, 'config.json')) || {};
  const lockObj = readJsonSafe(path.join(cfgDir, 'away-watcher.lock'));
  const stateObj = readJsonSafe(path.join(cfgDir, 'away-watcher-state.json'));
  const autoObj = readJsonSafe(path.join(cfgDir, 'autostart-state.json'));

  const activeLock = lockObj || stateObj;
  const pid = Number((activeLock && activeLock.pid) || 0);
  const running = isWatcherLockFreshForCurrentBoot(activeLock, opts);

  return {
    configDir: cfgDir,
    paired: Boolean(cfg.pairedKnown === true),
    enabled: Boolean(cfg.awayWatcherEnabled === true),
    consentConfigured: typeof cfg.awayWatcherEnabled === 'boolean',
    running,
    pid: running ? pid : 0,
    stalePid: (!running && pid > 0) ? pid : 0,
    connected: Boolean(running && stateObj && stateObj.connected),
    wsState: running ? String((stateObj && stateObj.wsState) || 'running') : 'stopped',
    autostartRegistered: Boolean(autoObj && autoObj.registered),
    autostartCommand: String((autoObj && autoObj.command) || '')
  };
}

function ensureWatcherRunning(opts = {}) {
  const cfgDir = resolveConfigDir(opts);
  const st = getWatcherStatus(Object.assign({}, opts, { configDir: cfgDir }));
  const paired = opts.paired !== undefined ? Boolean(opts.paired) : st.paired;
  const enabled = opts.enabled !== undefined ? Boolean(opts.enabled) : st.enabled;

  if (!paired || !enabled) {
    return { ok: false, spawned: false, running: false, reason: !paired ? 'not_paired' : 'disabled' };
  }
  if (st.running) {
    return { ok: true, spawned: false, running: true, pid: st.pid };
  }
  if (
    (process.env.ART_DISABLE_WATCHER_AUTOSPAWN === '1' ||
      (isPathUnderTmpDir(cfgDir) && process.env.ART_ALLOW_TMP_WATCHER_SPAWN !== '1')) &&
    !opts.forceSpawn &&
    !opts.spawnFn
  ) {
    return { ok: false, spawned: false, running: false, reason: 'autospawn_disabled' };
  }

  const watcherPath = resolveWatcherScriptPath(cfgDir, opts);
  if (!fs.existsSync(watcherPath)) {
    return { ok: false, spawned: false, running: false, reason: 'script_missing' };
  }

  const runtime = resolveNodeRuntime(opts);
  if (!runtime.binaryPath) {
    return { ok: false, spawned: false, running: false, reason: 'node_runtime_not_found' };
  }

  const spawnFn = opts.spawnFn || spawn;
  try {
    const child = spawnFn(runtime.binaryPath, [watcherPath], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: Object.assign({}, process.env, {
        ART_CONFIG_DIR: cfgDir,
        ELECTRON_RUN_AS_NODE: '1'
      }, opts.extraEnv || {})
    });
    if (child && typeof child.unref === 'function') child.unref();
    return { ok: true, spawned: true, running: true, pid: (child && child.pid) || 0 };
  } catch (err) {
    return { ok: false, spawned: false, running: false, reason: 'spawn_failed', error: err && err.message };
  }
}

module.exports = {
  WIN_TASK_NAME,
  MAC_PLIST_LABEL,
  LINUX_DESKTOP_FILE,
  isPidAlive,
  getOsBootEpochMs,
  isWatcherLockFreshForCurrentBoot,
  resolveConfigDir,
  resolveNodeRuntime,
  resolveStandaloneNodeBinary,
  WATCHER_RUNTIME_FILES,
  parseHookVersionFromContent,
  compareSemver,
  ensureWatcherRuntimeFiles,
  resolveWatcherScriptPath,
  supportsWindowsConhostHeadless,
  buildWindowsAutostartParts,
  buildWindowsAutostartCommand,
  resolveWindowsCurrentUserId,
  buildWindowsTaskXml,
  buildMacLaunchAgentPlist,
  buildLinuxDesktopEntry,
  enableAutostart,
  removeOsAutostart,
  stopWatcherDaemon,
  disableAutostart,
  getWatcherStatus,
  ensureWatcherRunning
};
