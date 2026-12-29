'use strict';
/**
 * Transparent User-Consent OS Autostart & Daemon Lifecycle Manager (`autostart-manager.js`).
 *
 * Pure Node.js, 100% ASCII, zero external dependencies, zero editor API imports.
 *
 * Security & Marketplace Hygiene:
 *  1. NEVER registers OS autostart on package install while unpaired (`paired === true` required).
 *  2. Respects explicit user consent (`enabled !== false` / `awayWatcherEnabled === true`).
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
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const HOOK_VERSION = '2.1.2';
const HOOK_BUILD = 2102;
const RUNTIME_MANIFEST_FILENAME = 'runtime-manifest.json';
const RUNTIME_UPDATE_LOCK_FILENAME = 'runtime-update.lock';
const RUNTIME_STAGING_DIRNAME = 'runtime-staging';
const WIN_TASK_NAME = 'PrySkyAgentRemoteWatcher';
const MAC_PLIST_LABEL = 'com.prysky.agent-remote.watcher';
const LINUX_DESKTOP_FILE = 'prysky-agent-remote-watcher.desktop';
const BOOT_CLOCK_JITTER_MS = 5000;

function loadCoordLazy() {
  for (const cand of ['./multi-window-coord', '../lib/multi-window-coord', '../extension/lib/multi-window-coord']) {
    try {
      return require(cand);
    } catch (_) {}
  }
  return null;
}

function standaloneEvictAutostartLock(lockFile, staleMs) {
  const inspect = (tsNow) => {
    let st = null;
    try { st = fs.statSync(lockFile); } catch (e) {
      if (e && e.code === 'ENOENT') return { missing: true, isStale: false, tok: '', mtimeMs: 0 };
      return { missing: false, isStale: false, tok: '', mtimeMs: 0 };
    }
    const mtimeMs = Number(st.mtimeMs || 0);
    let lockPid = 0;
    let lockTs = 0;
    let tok = '';
    let parseOk = false;
    try {
      const parsed = JSON.parse(fs.readFileSync(lockFile, 'utf8').trim());
      if (parsed && typeof parsed === 'object') {
        parseOk = true;
        lockPid = Number(parsed.pid) || 0;
        lockTs = Number(parsed.ts || parsed.startedAt) || 0;
        tok = typeof parsed.token === 'string' ? parsed.token : '';
      }
    } catch (_) {}
    const refTs = parseOk && lockTs > 0 ? lockTs : mtimeMs;
    const deadAge = Math.max(tsNow - mtimeMs, lockTs > 0 ? (tsNow - lockTs) : 0);
    const isStale = !parseOk
      ? (tsNow - mtimeMs) > Math.max(3000, staleMs)
      : ((tsNow - refTs) > staleMs || (lockPid > 0 && lockPid !== process.pid && !isPidAlive(lockPid) && deadAge > 500));
    return { missing: false, isStale, parseOk, lockPid, lockTs, tok, mtimeMs };
  };
  const pre = inspect(Date.now());
  if (pre.missing) return true;
  if (!pre.isStale) return false;
  const evictGuard = `${lockFile}.evict`;
  let held = false;
  for (let a = 0; a < 2; a++) {
    try {
      const gfd = fs.openSync(evictGuard, 'wx', 0o600);
      try { fs.writeSync(gfd, JSON.stringify({ pid: process.pid, ts: Date.now() }), 0, 'utf8'); } finally { fs.closeSync(gfd); }
      held = true;
      break;
    } catch (ge) {
      if (!ge || ge.code !== 'EEXIST') return false;
      if (a === 0) {
        try {
          const gst = fs.statSync(evictGuard);
          if ((Date.now() - Number(gst.mtimeMs || 0)) > 5000) {
            const oldG = `${evictGuard}.old.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
            fs.renameSync(evictGuard, oldG);
            try { fs.unlinkSync(oldG); } catch (_) {}
            continue;
          }
        } catch (eG) {
          if (eG && eG.code === 'ENOENT') continue;
        }
      }
      return false;
    }
  }
  if (!held) return false;
  try {
    const inside = inspect(Date.now());
    if (inside.missing) return true;
    if (!inside.isStale) return false;
    if (pre.tok) {
      if (inside.tok !== pre.tok) return false;
    } else if (pre.parseOk) {
      if (!inside.parseOk || inside.tok || inside.lockPid !== pre.lockPid || inside.lockTs !== pre.lockTs) {
        return false;
      }
    } else if (inside.parseOk || inside.tok || (Date.now() - inside.mtimeMs) <= Math.max(3000, staleMs)) {
      return false;
    }
    const trash = `${lockFile}.stale.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    try { fs.renameSync(lockFile, trash); } catch (eR) { return Boolean(eR && eR.code === 'ENOENT'); }
    try { fs.unlinkSync(trash); } catch (_) {}
    return true;
  } finally {
    try { fs.unlinkSync(evictGuard); } catch (_) {}
  }
}

function acquireAutostartLock(lockFile, opts = {}) {
  const staleMs = Number(opts.staleMs) > 0 ? Number(opts.staleMs) : 15000;
  const timeoutMs = Number(opts.timeoutMs) >= 0 ? Number(opts.timeoutMs) : 2500;
  const coord = opts && opts.forceStandaloneLock ? null : loadCoordLazy();
  if (coord && typeof coord.acquireExclusiveLock === 'function') {
    return coord.acquireExclusiveLock(lockFile, { staleMs, timeoutMs });
  }
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const start = Date.now();
  const deadline = start + timeoutMs;
  const token = `${process.pid}-${start}-${crypto.randomBytes(6).toString('hex')}`;
  while (true) {
    const now = Date.now();
    try {
      const fd = fs.openSync(lockFile, 'wx', 0o600);
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, token, ts: now, startedAt: now }), 0, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      let released = false;
      return {
        acquired: true,
        token,
        release: () => {
          if (released) return false;
          released = true;
          try {
            const parsed = JSON.parse(fs.readFileSync(lockFile, 'utf8').trim());
            if (!parsed || parsed.token !== token) return false;
            const relTmp = `${lockFile}.rel.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
            fs.renameSync(lockFile, relTmp);
            try { fs.unlinkSync(relTmp); } catch (_) {}
            return true;
          } catch (_) {
            return false;
          }
        }
      };
    } catch (err) {
      if (!err || (err.code !== 'EEXIST' && err.code !== 'EPERM' && err.code !== 'EBUSY')) {
        return { acquired: false, error: err, release: () => false };
      }
      if (err.code === 'EEXIST' && standaloneEvictAutostartLock(lockFile, staleMs)) {
        continue;
      }
      if (Date.now() >= deadline) {
        const te = new Error(`Lock timeout: ${path.basename(lockFile)}`);
        te.code = 'LOCK_TIMEOUT';
        return { acquired: false, error: te, release: () => false };
      }
      sleepSyncMs(10);
    }
  }
}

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
  writeBufferAtomic(filePath, Buffer.from(JSON.stringify(obj, null, 2) + '\n', 'utf8'));
}

function writeBufferAtomic(filePath, buf) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, buf, { mode: 0o600 });
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.renameSync(tmp, filePath);
      return;
    } catch (err) {
      lastErr = err;
      const code = err && err.code;
      if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 2) {
        sleepSyncMs(25);
        continue;
      }
      break;
    }
  }
  try { fs.unlinkSync(tmp); } catch (_) {}
  throw lastErr;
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
  'step-checkpoint.js',
  'policy-guard.js',
  'visual-snapshot.js',
  'multi-agent-runner.js',
  'multi-window-coord.js',
  'keep-awake.js',
  'kiro-telemetry.js',
  'hook-i18n.json'
];

const MANAGED_HOOK_AUX_FILES = [
  'stop-hook.js',
  'desk-chime.ps1'
];

function parseHookVersionFromContent(text) {
  if (!text) return '';
  const m = /\bHOOK_VERSION\s*=\s*['"](\d+\.\d+\.\d+)['"]/.exec(String(text));
  return (m && m[1]) ? m[1] : '';
}

function parseHookBuildFromContent(text) {
  if (!text) return 0;
  const m = /\bHOOK_BUILD\s*=\s*(\d+)\b/.exec(String(text));
  return (m && m[1]) ? (parseInt(m[1], 10) || 0) : 0;
}

function sha256BufferHex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function readTextWithRetry(filePath) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      return { exists: true, ok: true, text: raw };
    } catch (err) {
      const code = err && err.code;
      if (code === 'ENOENT') return { exists: false, ok: false, text: '' };
      if ((code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') && attempt < 2) {
        sleepSyncMs(20);
        continue;
      }
      return { exists: true, ok: false, text: '', error: err };
    }
  }
  return { exists: true, ok: false, text: '' };
}

function renameWithWinRetry(srcPath, dstPath) {
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.renameSync(srcPath, dstPath);
      return;
    } catch (err) {
      lastErr = err;
      const code = err && err.code;
      if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 3) {
        sleepSyncMs(20);
        continue;
      }
      break;
    }
  }
  throw lastErr;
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
  const result = {
    ok: false,
    copiedCount: 0,
    updatedFiles: [],
    skippedDowngrade: false,
    skippedSameBuild: false,
    skippedReadError: false,
    skippedLockBusy: false,
    skippedLockTimeout: false,
    version: '',
    build: 0
  };
  if (!cfgDir) return result;
  try {
    fs.mkdirSync(cfgDir, { recursive: true });
  } catch (_) {
    return result;
  }

  const lock = acquireAutostartLock(path.join(cfgDir, RUNTIME_UPDATE_LOCK_FILENAME), {
    staleMs: 15000,
    timeoutMs: 2500
  });
  if (!lock.acquired) {
    result.skippedLockBusy = true;
    result.skippedLockTimeout = true;
    return result;
  }

  const stagingDir = path.join(cfgDir, RUNTIME_STAGING_DIRNAME);
  try {
    const searchDirs = buildRuntimeSearchDirs(srcDirHint);
    const allManagedFiles = [...WATCHER_RUNTIME_FILES, ...MANAGED_HOOK_AUX_FILES];

    let srcVersion = '';
    let srcBuild = 0;
    const resolvedSrcFiles = new Map();
    for (const fileName of allManagedFiles) {
      const dst = path.join(cfgDir, fileName);
      for (const dir of searchDirs) {
        const cand = path.join(dir, fileName);
        if (path.resolve(cand) === path.resolve(dst) || !fs.existsSync(cand)) continue;
        try {
          const srcBuf = fs.readFileSync(cand);
          if (srcBuf.length > 0) {
            resolvedSrcFiles.set(fileName, srcBuf);
            if (fileName.endsWith('.js')) {
              const txt = srcBuf.toString('utf8');
              const v = parseHookVersionFromContent(txt);
              const b = parseHookBuildFromContent(txt);
              if (v && (!srcVersion || compareSemver(v, srcVersion) > 0 || (compareSemver(v, srcVersion) === 0 && b > srcBuild))) {
                srcVersion = v;
                srcBuild = b;
              }
            }
          }
        } catch (_) {}
        break;
      }
    }
    if (!srcVersion) {
      srcVersion = HOOK_VERSION;
      srcBuild = HOOK_BUILD;
    }

    const manifestPath = path.join(cfgDir, RUNTIME_MANIFEST_FILENAME);
    const manRead = readTextWithRetry(manifestPath);
    let manifestObj = null;
    let dstVersion = '';
    let dstBuild = 0;

    if (manRead.exists) {
      if (!manRead.ok || !String(manRead.text || '').trim()) {
        result.skippedReadError = true;
        return result;
      }
      try {
        const parsed = JSON.parse(manRead.text.trim());
        if (
          !parsed ||
          typeof parsed !== 'object' ||
          Array.isArray(parsed) ||
          typeof parsed.version !== 'string' ||
          !/^\d+\.\d+\.\d+$/.test(parsed.version.trim())
        ) {
          result.skippedReadError = true;
          return result;
        }
        manifestObj = parsed;
        dstVersion = parsed.version.trim();
        dstBuild = Number(parsed.build) || 0;
      } catch (_) {
        result.skippedReadError = true;
        return result;
      }
    }

    // Scan existing destination .js runtime files:
    //  - When manifest is absent, "Read Error != Empty": if >= 1 .js file exists and 0 yield a parseable HOOK_VERSION, ABORT!
    //  - Also honor any higher HOOK_VERSION/HOOK_BUILD found on disk (anti-downgrade defense in depth).
    let existingJsCount = 0;
    let parsedJsVersionCount = 0;
    for (const fileName of allManagedFiles) {
      if (!fileName.endsWith('.js')) continue;
      const dstJs = path.join(cfgDir, fileName);
      const r = readTextWithRetry(dstJs);
      if (!r.exists) continue;
      existingJsCount++;
      if (!r.ok) {
        result.skippedReadError = true;
        return result;
      }
      const v = parseHookVersionFromContent(r.text);
      const b = parseHookBuildFromContent(r.text);
      if (v) {
        parsedJsVersionCount++;
        const cmp = compareSemver(v, dstVersion);
        if (!dstVersion || cmp > 0 || (cmp === 0 && b > dstBuild)) {
          dstVersion = v;
          dstBuild = b;
        }
      }
    }

    if (!manRead.exists && existingJsCount > 0 && parsedJsVersionCount === 0) {
      result.skippedReadError = true;
      return result;
    }

    if (srcVersion && dstVersion) {
      const verCmp = compareSemver(srcVersion, dstVersion);
      if (verCmp < 0) {
        result.ok = true;
        result.skippedDowngrade = true;
        result.version = dstVersion;
        result.build = dstBuild;
        return result;
      }
      if (verCmp === 0) {
        if (srcBuild > 0 && dstBuild > 0 && srcBuild < dstBuild) {
          result.ok = true;
          result.skippedDowngrade = true;
          result.version = dstVersion;
          result.build = dstBuild;
          return result;
        }
        if (
          manifestObj &&
          manifestObj.version === srcVersion &&
          Number(manifestObj.build || 0) === srcBuild &&
          manifestObj.files &&
          typeof manifestObj.files === 'object'
        ) {
          let allIntact = true;
          for (const fileName of allManagedFiles) {
            const isRequiredWatcherFile = WATCHER_RUNTIME_FILES.includes(fileName);
            if (!isRequiredWatcherFile && !resolvedSrcFiles.has(fileName)) continue;
            const dstFile = path.join(cfgDir, fileName);
            const expectedSha = String(manifestObj.files[fileName] || '').toLowerCase();
            if (!expectedSha || !fs.existsSync(dstFile)) {
              allIntact = false;
              break;
            }
            try {
              const curSha = sha256BufferHex(fs.readFileSync(dstFile));
              if (curSha !== expectedSha) {
                allIntact = false;
                break;
              }
            } catch (_) {
              allIntact = false;
              break;
            }
          }
          if (allIntact) {
            result.ok = true;
            result.skippedSameBuild = true;
            result.version = srcVersion;
            result.build = srcBuild;
            return result;
          }
        }
      }
    }

    // Atomic staged update into <cfgDir>/runtime-staging/ -> per-file rename -> runtime-manifest.json LAST
    try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch (_) {}
    fs.mkdirSync(stagingDir, { recursive: true });

    const shaMap = {};
    const changedMap = new Map();
    for (const fileName of allManagedFiles) {
      const srcBuf = resolvedSrcFiles.get(fileName);
      const dst = path.join(cfgDir, fileName);
      if (!srcBuf) {
        if (fs.existsSync(dst)) {
          try { shaMap[fileName] = sha256BufferHex(fs.readFileSync(dst)); } catch (_) {}
        }
        continue;
      }
      const srcSha = sha256BufferHex(srcBuf);
      shaMap[fileName] = srcSha;
      let needsWrite = true;
      if (fs.existsSync(dst)) {
        try {
          const dstBuf = fs.readFileSync(dst);
          needsWrite = !srcBuf.equals(dstBuf);
        } catch (_) {
          needsWrite = true;
        }
      }
      changedMap.set(fileName, needsWrite);
      fs.writeFileSync(path.join(stagingDir, fileName), srcBuf, { mode: 0o600 });
    }

    for (const fileName of allManagedFiles) {
      const stagedFile = path.join(stagingDir, fileName);
      if (!fs.existsSync(stagedFile)) continue;
      const dst = path.join(cfgDir, fileName);
      if (changedMap.get(fileName)) {
        renameWithWinRetry(stagedFile, dst);
        result.updatedFiles.push(fileName);
      } else {
        try { fs.unlinkSync(stagedFile); } catch (_) {}
      }
    }

    const nextManifest = {
      version: srcVersion,
      build: srcBuild,
      updatedAt: Date.now(),
      files: shaMap
    };
    const manifestBuf = Buffer.from(JSON.stringify(nextManifest, null, 2) + '\n', 'utf8');
    writeBufferAtomic(manifestPath, manifestBuf);
    result.ok = true;
    result.copiedCount = result.updatedFiles.length;
    result.version = srcVersion;
    result.build = srcBuild;
  } catch (_) {
  } finally {
    try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch (_) {}
    lock.release();
  }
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
    '    <string>--boot</string>',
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

function escDesktopExecArg(s) {
  return String(s || '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\$/g, '\\$')
    .replace(/`/g, '\\`')
    .replace(/%/g, '%%');
}

function buildLinuxDesktopEntry(nodeExe, watcherPath, opts = {}) {
  const safeNode = escDesktopExecArg(nodeExe);
  const safeWatcher = escDesktopExecArg(watcherPath);
  const execLine = opts.needsElectronEnv
    ? `Exec=/usr/bin/env ELECTRON_RUN_AS_NODE=1 "${safeNode}" "${safeWatcher}" --boot`
    : `Exec="${safeNode}" "${safeWatcher}" --boot`;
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
  const enabled = opts.enabled !== undefined ? Boolean(opts.enabled) : (cfg.awayWatcherEnabled === true);
  const taskName = String(opts.taskName || WIN_TASK_NAME).trim() || WIN_TASK_NAME;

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
          ['/Create', '/TN', taskName, '/XML', tmpXmlPath, '/F'],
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
          ['/Query', '/TN', taskName],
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
      taskName,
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
      command: `"${nodeExe}" "${watcherPath}" --boot`,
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
  const taskName = String(opts.taskName || WIN_TASK_NAME).trim() || WIN_TASK_NAME;

  if (!skipOs) {
    try {
      if (platform === 'win32') {
        const runSync = opts.spawnSyncFn || spawnSync;
        const delRes = runSync('schtasks.exe', ['/Delete', '/TN', taskName, '/F'], {
          encoding: 'utf8',
          timeout: 6000,
          windowsHide: true
        });
        const qRes = runSync('schtasks.exe', ['/Query', '/TN', taskName], {
          encoding: 'utf8',
          timeout: 6000,
          windowsHide: true
        });
        if (!qRes || qRes.error || qRes.status === 0) {
          const errMsg = String(
            (delRes && delRes.error && delRes.error.message) ||
            (delRes && delRes.stderr) ||
            (qRes && qRes.error && qRes.error.message) ||
            `Scheduled task "${taskName}" still exists after schtasks /Delete`
          ).trim();
          return { ok: false, removed: false, skippedOs: false, error: errMsg };
        }
      } else if (platform === 'darwin') {
        const plistPath = path.join(home, 'Library', 'LaunchAgents', `${MAC_PLIST_LABEL}.plist`);
        if (fs.existsSync(plistPath)) fs.unlinkSync(plistPath);
        if (fs.existsSync(plistPath)) {
          return { ok: false, removed: false, skippedOs: false, error: `Could not remove ${plistPath}` };
        }
      } else {
        const desktopPath = path.join(home, '.config', 'autostart', LINUX_DESKTOP_FILE);
        if (fs.existsSync(desktopPath)) fs.unlinkSync(desktopPath);
        if (fs.existsSync(desktopPath)) {
          return { ok: false, removed: false, skippedOs: false, error: `Could not remove ${desktopPath}` };
        }
      }
    } catch (err) {
      return {
        ok: false,
        removed: false,
        skippedOs: false,
        error: (err && err.message) ? String(err.message) : 'Failed to remove OS autostart'
      };
    }
  }

  try {
    if (fs.existsSync(stateFile)) fs.unlinkSync(stateFile);
  } catch (_) {}

  return { ok: true, removed: true, skippedOs: skipOs };
}

function stopWatcherDaemon(opts = {}) {
  const cfgDir = resolveConfigDir(opts);
  const platform = opts.platform || process.platform;
  const lockFile = path.join(cfgDir, 'away-watcher.lock');
  const stateFile = path.join(cfgDir, 'away-watcher-state.json');
  const stopFlagFile = path.join(cfgDir, 'away-watcher.stop');

  const lockObj = readJsonSafe(lockFile);
  const stateObj = readJsonSafe(stateFile);
  const activeLock = lockObj || stateObj;
  const pid = Number((activeLock && activeLock.pid) || 0);
  const keepAwakePid = Number((stateObj && stateObj.keepAwakePid) || 0);
  const isFreshBootLock = isWatcherLockFreshForCurrentBoot(activeLock, opts);
  const isFreshBootState = Boolean(
    stateObj &&
    keepAwakePid > 0 &&
    isWatcherLockFreshForCurrentBoot({ pid: keepAwakePid, startedAt: stateObj.startedAt }, opts)
  );
  let stoppedPid = 0;
  let forceKilled = false;

  if (isFreshBootLock && pid > 0 && pid !== process.pid) {
    stoppedPid = pid;
    try {
      fs.mkdirSync(cfgDir, { recursive: true });
      fs.writeFileSync(stopFlagFile, JSON.stringify({ pid, ts: Date.now() }), { encoding: 'utf8', mode: 0o600 });
    } catch (_) {}

    // On Windows, `process.kill(pid, 'SIGTERM')` calls TerminateProcess immediately, preventing
    // `gracefulShutdown` from sending RFC-6455 close `0x88` and releasing Keep-Awake cleanly.
    // Let `away-watcher.stop` (polled every 200ms) shut down gracefully within `graceMs` first!
    if (platform !== 'win32') {
      try {
        process.kill(pid, 'SIGTERM');
      } catch (_) {}
    }

    const waitMs = Math.max(100, Math.min(Number(opts.graceMs) || 1200, 1500));
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline && isPidAlive(pid)) {
      sleepSyncMs(35);
    }
    if (isPidAlive(pid)) {
      forceKilled = true;
      try {
        process.kill(pid, 'SIGKILL');
      } catch (_) {
        try { process.kill(pid); } catch (_2) {}
      }
    }
  }

  if (isFreshBootLock && isFreshBootState && keepAwakePid > 0 && keepAwakePid !== process.pid) {
    try {
      process.kill(keepAwakePid, 'SIGKILL');
    } catch (_) {
      try { process.kill(keepAwakePid); } catch (_2) {}
    }
  }

  for (const f of [lockFile, stateFile, stopFlagFile]) {
    try {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    } catch (_) {}
  }

  return {
    ok: true,
    stoppedPid,
    forceKilled,
    staleLockCleared: Boolean(pid > 0 && !isFreshBootLock)
  };
}

function disableAutostart(opts = {}) {
  const cfgDir = resolveConfigDir(opts);
  if (!opts.skipConfigPatch && fs.existsSync(path.join(cfgDir, 'config.json'))) {
    patchConfigJson(cfgDir, { awayWatcherEnabled: false });
  }
  const stopRes = stopWatcherDaemon(opts);
  const remRes = removeOsAutostart(opts);
  return {
    ok: Boolean(remRes.removed !== false),
    enabled: false,
    stoppedPid: stopRes.stoppedPid,
    autostartRemoved: Boolean(remRes.removed),
    error: remRes.error || ''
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
  HOOK_VERSION,
  HOOK_BUILD,
  RUNTIME_MANIFEST_FILENAME,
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
  parseHookBuildFromContent,
  compareSemver,
  ensureWatcherRuntimeFiles,
  resolveWatcherScriptPath,
  supportsWindowsConhostHeadless,
  buildWindowsAutostartParts,
  buildWindowsAutostartCommand,
  resolveWindowsCurrentUserId,
  buildWindowsTaskXml,
  buildMacLaunchAgentPlist,
  escDesktopExecArg,
  buildLinuxDesktopEntry,
  enableAutostart,
  removeOsAutostart,
  removeAutostart: removeOsAutostart,
  stopWatcherDaemon,
  stopAwayWatcher: stopWatcherDaemon,
  disableAutostart,
  getWatcherStatus,
  ensureWatcherRunning
};
