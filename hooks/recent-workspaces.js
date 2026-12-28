'use strict';
/**
 * Shared Workstation Recent Workspaces Ledger across IDE, Antigravity App, and CLI.
 *
 * Pure ASCII / English source (Rule #20). Zero external dependencies.
 * Stores up to 15 validated local workspace folders in `<configDir>/recent-workspaces.json`
 * atomically via `.tmp` rename so project folder selection remains available on phone
 * even when all classic IDE windows are closed.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const HOOK_VERSION = '2.0.41';
const HOOK_BUILD = 2041;
const MAX_RECENT_WORKSPACES = 15;
const RECENT_WORKSPACES_FILENAME = 'recent-workspaces.json';
const RECENT_WORKSPACES_LOCK_FILENAME = 'recent-workspaces.lock';

function sleepSpinShort(ms) {
  const waitMs = Math.max(1, Math.min(30, Number(ms) || 10));
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
  } catch (_) {
    const end = Date.now() + waitMs;
    while (Date.now() < end) { /* short fallback spin */ }
  }
}

function isLocalPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  if (n === process.pid) return true;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function loadCoordLazy() {
  for (const cand of ['./multi-window-coord', '../lib/multi-window-coord', '../extension/lib/multi-window-coord']) {
    try {
      return require(cand);
    } catch (_) {}
  }
  return null;
}

function standaloneEvictRecentWsLock(lockFile, staleMs = 5000) {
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
      : ((tsNow - refTs) > staleMs || (lockPid > 0 && lockPid !== process.pid && !isLocalPidAlive(lockPid) && deadAge > 500));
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

function acquireRecentWsLock(configDir) {
  const lockFile = path.join(configDir, RECENT_WORKSPACES_LOCK_FILENAME);
  const coord = loadCoordLazy();
  if (coord && typeof coord.acquireExclusiveLock === 'function') {
    return coord.acquireExclusiveLock(lockFile, { staleMs: 5000, timeoutMs: 1200 });
  }
  fs.mkdirSync(configDir, { recursive: true });
  const start = Date.now();
  const deadline = start + 1200;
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
      if (err.code === 'EEXIST' && standaloneEvictRecentWsLock(lockFile, 5000)) {
        continue;
      }
      if (Date.now() >= deadline) {
        const te = new Error('Lock timeout: recent-workspaces.lock');
        te.code = 'LOCK_TIMEOUT';
        return { acquired: false, error: te, release: () => false };
      }
      sleepSpinShort(8);
    }
  }
}

function isRemoteOrUncPath(rawPath) {
  const s = String(rawPath || '').trim();
  if (!s) return true;
  if (/^\\\\/.test(s) || /^\/\//.test(s)) return true;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return true;
  if (/^ssh:/i.test(s) || /^vscode-remote:/i.test(s)) return true;
  return false;
}

function canonicalizeWorkspacePath(rawFsPath, platform = process.platform, realpathFn = null) {
  const input = String(rawFsPath || '').trim();
  if (!input || isRemoteOrUncPath(input)) return { realPath: '', normKey: '' };

  let resolved = input;
  try {
    if (typeof realpathFn === 'function') {
      resolved = realpathFn(input);
    } else if (fs.existsSync(input)) {
      resolved = fs.realpathSync.native ? fs.realpathSync.native(input) : fs.realpathSync(input);
    } else {
      resolved = path.resolve(input);
    }
  } catch (_) {
    resolved = path.resolve(input);
  }

  if (isRemoteOrUncPath(resolved)) return { realPath: '', normKey: '' };

  if (platform === 'win32') {
    let winPath = resolved.replace(/\//g, '\\');
    if (winPath.length > 3 && winPath.endsWith('\\')) {
      winPath = winPath.replace(/\\+$/, '');
    }
    if (/^[a-z]:\\/.test(winPath)) {
      winPath = winPath[0].toUpperCase() + winPath.slice(1);
    }
    return {
      realPath: winPath,
      normKey: winPath.toLowerCase()
    };
  }

  let posixPath = resolved;
  if (posixPath.length > 1 && posixPath.endsWith('/')) {
    posixPath = posixPath.replace(/\/+$/, '');
  }
  return {
    realPath: posixPath,
    normKey: posixPath
  };
}

function isFilesystemRootOrHome(normKey, opts = {}) {
  if (!normKey) return true;
  const platform = opts.platform || process.platform;
  if (platform === 'win32' && /^[a-z]:\\?$/i.test(normKey)) return true;
  if (platform !== 'win32' && normKey === '/') return true;
  const homeRaw = opts.homeDir || os.homedir();
  if (homeRaw) {
    const homeCanon = canonicalizeWorkspacePath(homeRaw, platform, opts.realpathFn);
    if (homeCanon.normKey && homeCanon.normKey === normKey) return true;
  }
  return false;
}

function computeRecentWsId(normKey) {
  if (!normKey) return '';
  const hex10 = crypto.createHash('sha256').update(String(normKey), 'utf8').digest('hex').slice(0, 10);
  return `ws_${hex10}`;
}

function getRecentWorkspacesFilePath(configDir) {
  return path.join(configDir, RECENT_WORKSPACES_FILENAME);
}

function writeAtomicJsonSync(filePath, dataObj) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const rand = Math.random().toString(36).slice(2, 8);
  const tmp = `${filePath}.${process.pid}.${rand}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(dataObj, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.renameSync(tmp, filePath);
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      const code = err && err.code;
      if ((code === 'EPERM' || code === 'EBUSY') && attempt < 2) {
        sleepSpinShort(25);
        continue;
      }
      break;
    }
  }
  if (lastErr) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw lastErr;
  }
}

function readRecentWorkspaces(configDir, opts = {}) {
  try {
    if (!configDir) return [];
    const file = getRecentWorkspacesFilePath(configDir);
    if (!fs.existsSync(file)) return [];
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const rawItems = Array.isArray(parsed)
      ? parsed
      : (parsed && Array.isArray(parsed.items) ? parsed.items : []);
    const platform = opts.platform || process.platform;
    const requireExists = opts.requireExists !== false;
    const seen = new Set();
    const out = [];

    for (const item of rawItems) {
      if (!item || typeof item !== 'object') continue;
      const p = String(item.path || '').trim();
      if (!p || isRemoteOrUncPath(p)) continue;
      if (requireExists) {
        try {
          if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) continue;
        } catch (_) {
          continue;
        }
      }
      const canon = canonicalizeWorkspacePath(p, platform, opts.realpathFn);
      if (!canon.realPath || !canon.normKey) continue;
      if (isFilesystemRootOrHome(canon.normKey, opts)) continue;
      if (seen.has(canon.normKey)) continue;
      seen.add(canon.normKey);

      const baseName = platform === 'win32'
        ? (path.win32.basename(canon.realPath) || canon.realPath)
        : (path.basename(canon.realPath) || canon.realPath);

      out.push({
        wsId: String(item.wsId || computeRecentWsId(canon.normKey)),
        name: String(item.name || baseName).slice(0, 80),
        path: canon.realPath,
        env: String(item.env || '').slice(0, 40),
        updatedAt: Number(item.updatedAt) || 0
      });
      if (out.length >= MAX_RECENT_WORKSPACES) break;
    }
    return out;
  } catch (_) {
    return [];
  }
}

function recordRecentWorkspace(configDir, folderPath, envName = '', opts = {}) {
  try {
    if (!configDir || !folderPath) return null;
    const raw = String(folderPath || '').trim();
    if (!raw || isRemoteOrUncPath(raw)) return null;
    if (!fs.existsSync(raw)) return null;
    const st = fs.statSync(raw);
    if (!st || !st.isDirectory()) return null;

    const platform = opts.platform || process.platform;
    const canon = canonicalizeWorkspacePath(raw, platform, opts.realpathFn);
    if (!canon.realPath || !canon.normKey) return null;
    if (isFilesystemRootOrHome(canon.normKey, opts)) return null;

    const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
    const wsId = computeRecentWsId(canon.normKey);
    const baseName = platform === 'win32'
      ? (path.win32.basename(canon.realPath) || canon.realPath)
      : (path.basename(canon.realPath) || canon.realPath);
    const entry = {
      wsId,
      name: String(opts.name || baseName).slice(0, 80),
      path: canon.realPath,
      env: String(envName || '').trim().slice(0, 40),
      updatedAt: now
    };

    const lock = acquireRecentWsLock(configDir);
    if (!lock.acquired) {
      return null;
    }
    try {
      const existing = readRecentWorkspaces(configDir, Object.assign({}, opts, { requireExists: false }));
      const merged = [entry];
      for (const prev of existing) {
        const prevCanon = canonicalizeWorkspacePath(prev.path, platform, opts.realpathFn);
        if (!prevCanon.normKey || prevCanon.normKey === canon.normKey) continue;
        merged.push(prev);
        if (merged.length >= MAX_RECENT_WORKSPACES) break;
      }

      writeAtomicJsonSync(getRecentWorkspacesFilePath(configDir), merged);
      return entry;
    } finally {
      lock.release();
    }
  } catch (_) {
    return null;
  }
}

module.exports = {
  HOOK_VERSION,
  HOOK_BUILD,
  MAX_RECENT_WORKSPACES,
  RECENT_WORKSPACES_FILENAME,
  isRemoteOrUncPath,
  canonicalizeWorkspacePath,
  isFilesystemRootOrHome,
  computeRecentWsId,
  getRecentWorkspacesFilePath,
  readRecentWorkspaces,
  recordRecentWorkspace
};
