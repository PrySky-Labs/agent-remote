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

const MAX_RECENT_WORKSPACES = 15;
const RECENT_WORKSPACES_FILENAME = 'recent-workspaces.json';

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
  try {
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw err;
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
  } catch (_) {
    return null;
  }
}

module.exports = {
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
