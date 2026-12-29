'use strict';
/**
 * Shadow Git Step Checkpoints, Secret-Scrubbed Micro-Diffs, and 3-Way Atomic Undo/Redo.
 *
 * Pure Node.js, 100% ASCII, zero external dependencies.
 *
 * Key guarantees:
 *  - Isolated shadow Git directory `<cfgDir>/shadow/<wsHash16>.git` with `--work-tree=<ws>`;
 *    zero writes to the user's `.git` repository.
 *  - Byte-exact CRLF and filter preservation via `info/attributes` (`* -text -filter -ident`).
 *  - Boot-epoch aware workspace lock (`checkBootEpoch: true`) with zero artificial 3s/10s cutoff;
 *    configurable `stallTimeoutMs` (default 120000ms) detects hung processes without killing large snapshots.
 *  - Automatic FS fallback (`<= 256 KB` per text file, `<= 2 MB` total) when `git` is unavailable.
 *  - Secret file body omission + token redaction (`<= 48 KB` UTF-8 diff payload).
 *  - 3-way conflict check (`now === after` for Undo, `now === before` for Redo), idempotent retries,
 *    and segment-by-segment `lstatSync` protection against symlinks and Windows NTFS junctions.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { spawn, spawnSync } = require('child_process');

const HOOK_VERSION = '2.1.2';
const HOOK_BUILD = 2102;

const DEFAULT_STALL_TIMEOUT_MS = 120000;
const DEFAULT_DIFF_CAP_BYTES = 49152;
const MAX_DIFF_META_FILES = 12;
const MAX_CHECKPOINTS_PER_WS = 20;
const CHECKPOINT_TTL_MS = 72 * 60 * 60 * 1000;
const SHADOW_GC_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_SHADOW_BYTES = 500 * 1024 * 1024;
const FS_MAX_FILE_BYTES = 256 * 1024;
const FS_MAX_TOTAL_BYTES = 2 * 1024 * 1024;
const DEFAULT_RELAY_URL = 'https://remote.prysky.com';

let coord = null;
for (const cand of ['./multi-window-coord', '../lib/multi-window-coord', '../extension/lib/multi-window-coord']) {
  try {
    coord = require(cand);
    break;
  } catch (_) {}
}

let e2ee = null;
for (const cand of ['./e2ee', '../lib/e2ee', '../shared/e2ee']) {
  try {
    e2ee = require(cand);
    break;
  } catch (_) {}
}

let phoneInbox = null;
for (const cand of ['./phone-inbox', '../hooks/phone-inbox']) {
  try {
    phoneInbox = require(cand);
    break;
  } catch (_) {}
}

const EXCLUDED_DIR_NAMES = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  'dist',
  'build',
  'out',
  '.next',
  'target'
]);

const EXCLUDED_EXT_NAMES = new Set(['.zip', '.7z', '.mp4', '.iso']);

const LOCKFILE_BASENAMES = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'cargo.lock',
  'poetry.lock',
  'uv.lock'
]);

const STEP_RPC_ACTIONS = new Set([
  'pull_step_diff',
  'undo_step',
  'redo_step',
  'revert_env',
  'keep_env',
  'capture_visual_snapshot'
]);

const SHADOW_INFO_ATTRIBUTES = '* -text -filter -ident\n';

const SHADOW_INFO_EXCLUDE = [
  '/.git/',
  '.git/',
  'node_modules/',
  '.venv/',
  'venv/',
  'dist/',
  'build/',
  'out/',
  '.next/',
  'target/',
  '*.zip',
  '*.7z',
  '*.mp4',
  '*.iso',
  ''
].join('\n');

function sleepSyncMs(ms) {
  const waitMs = Math.max(1, Math.min(50, Number(ms) || 10));
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
  } catch (_) {
    const end = Date.now() + waitMs;
    while (Date.now() < end) { /* short fallback spin */ }
  }
}

function sha256BufferHex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256StringHex(str) {
  return crypto.createHash('sha256').update(String(str || ''), 'utf8').digest('hex');
}

function isPidAliveLocal(pid) {
  if (coord && typeof coord.isPidAlive === 'function') return coord.isPidAlive(pid);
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

function writeBufferAtomicSync(filePath, buf) {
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
      if ((code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') && attempt < 2) {
        sleepSyncMs(25 * (attempt + 1));
        continue;
      }
      break;
    }
  }
  try { fs.unlinkSync(tmp); } catch (_) {}
  throw lastErr;
}

function writeJsonAtomicSync(filePath, obj) {
  writeBufferAtomicSync(filePath, Buffer.from(JSON.stringify(obj, null, 2) + '\n', 'utf8'));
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

function unlinkWithRetrySync(filePath) {
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (!fs.existsSync(filePath)) return;
      fs.unlinkSync(filePath);
      return;
    } catch (err) {
      if (err && err.code === 'ENOENT') return;
      lastErr = err;
      const code = err && err.code;
      if ((code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') && attempt < 2) {
        sleepSyncMs(25 * (attempt + 1));
        continue;
      }
      break;
    }
  }
  if (lastErr) throw lastErr;
}

function generateCheckpointId() {
  const ts36 = Date.now().toString(36).toLowerCase();
  const rnd = crypto.randomBytes(8).toString('hex').toLowerCase();
  return `cp${ts36}${rnd}`.slice(0, 32);
}

function generateTurnId() {
  return `turn_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
}

function resolveCanonicalWorkspace(wsPath) {
  const raw = String(wsPath || '').trim();
  if (!raw) return null;
  if (/^\\\\/.test(raw) || /^\/\//.test(raw) || /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    return null;
  }
  let realPath = '';
  try {
    if (!fs.existsSync(raw)) return null;
    const st = fs.statSync(raw);
    if (!st || !st.isDirectory()) return null;
    realPath = fs.realpathSync.native ? fs.realpathSync.native(raw) : fs.realpathSync(raw);
  } catch (_) {
    return null;
  }
  if (!realPath) return null;
  if (process.platform === 'win32') {
    let winPath = realPath.replace(/\//g, '\\');
    if (winPath.length > 3 && winPath.endsWith('\\')) winPath = winPath.replace(/\\+$/, '');
    if (/^[a-z]:\\?$/i.test(winPath)) return null;
    const lowerKey = winPath.toLowerCase();
    const wsHash = sha256StringHex(lowerKey).slice(0, 16);
    return { realPath: winPath, lowerKey, wsHash };
  }
  let posixPath = realPath;
  if (posixPath.length > 1 && posixPath.endsWith('/')) posixPath = posixPath.replace(/\/+$/, '');
  if (posixPath === '/') return null;
  const lowerKey = posixPath.toLowerCase();
  const wsHash = sha256StringHex(lowerKey).slice(0, 16);
  return { realPath: posixPath, lowerKey, wsHash };
}

function getShadowGitDir(cfgDir, wsHash) {
  return path.join(cfgDir, 'shadow', `${wsHash}.git`);
}

function getFsShadowRoot(cfgDir, wsHash) {
  return path.join(cfgDir, 'shadow', `fs-${wsHash}`);
}

function getCheckpointsDir(cfgDir) {
  return path.join(cfgDir, 'checkpoints');
}

function getShadowLockPath(cfgDir, wsHash) {
  return path.join(getCheckpointsDir(cfgDir), `shadow-${wsHash}.lock`);
}

function getTurnsMetaPath(cfgDir, wsHash) {
  return path.join(getCheckpointsDir(cfgDir), `turns-${wsHash}.json`);
}

function getTurnsMetaLockPath(cfgDir, wsHash) {
  return path.join(getCheckpointsDir(cfgDir), `turns-${wsHash}.lock`);
}

function getCheckpointFilePath(cfgDir, checkpointId) {
  const clean = String(checkpointId || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
  return path.join(getCheckpointsDir(cfgDir), `cp-${clean}.json`);
}

function acquireLockCompat(lockPath, opts = {}) {
  const checkBootEpoch = opts.checkBootEpoch === true;
  const timeoutMs = opts.timeoutMs !== undefined
    ? Number(opts.timeoutMs)
    : (opts.waitMs !== undefined ? Number(opts.waitMs) : 1500);
  const staleMs = checkBootEpoch ? 0 : (Number(opts.staleMs) || 5000);
  if (coord && typeof coord.acquireExclusiveLock === 'function') {
    return coord.acquireExclusiveLock(lockPath, {
      checkBootEpoch,
      staleMs,
      timeoutMs,
      maxWaitMs: timeoutMs,
      isPidAliveFn: opts.isPidAliveFn,
      nowFn: opts.nowFn,
      uptimeSec: opts.uptimeSec
    });
  }
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const start = Date.now();
  const deadline = start + Math.max(0, timeoutMs);
  const token = `${process.pid}-${start}-${crypto.randomBytes(6).toString('hex')}`;
  while (true) {
    const now = Date.now();
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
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
            const parsed = readJsonSafe(lockPath);
            if (parsed && parsed.token === token) fs.unlinkSync(lockPath);
            return true;
          } catch (_) {
            return false;
          }
        }
      };
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        return { acquired: false, error: err, release: () => false };
      }
      const parsed = readJsonSafe(lockPath);
      const deadOwner = parsed && Number(parsed.pid) > 0 && !isPidAliveLocal(Number(parsed.pid));
      const expired = !checkBootEpoch && staleMs > 0 && parsed && (now - Number(parsed.ts || 0)) > staleMs;
      if (deadOwner || expired) {
        try { fs.unlinkSync(lockPath); continue; } catch (_) {}
      }
      if (Date.now() >= deadline) {
        const te = new Error(`Lock timeout: ${path.basename(lockPath)}`);
        te.code = 'LOCK_TIMEOUT';
        return { acquired: false, error: te, release: () => false };
      }
      sleepSyncMs(10);
    }
  }
}

function acquireShadowWorkspaceLock(cfgDir, wsHash, opts = {}) {
  const waitMs = opts.waitMs !== undefined
    ? Number(opts.waitMs)
    : (opts.timeoutMs !== undefined ? Number(opts.timeoutMs) : 120000);
  return acquireLockCompat(getShadowLockPath(cfgDir, wsHash), Object.assign({}, opts, {
    checkBootEpoch: true,
    timeoutMs: waitMs,
    waitMs
  }));
}

function withTurnsMetaLock(cfgDir, wsHash, fn) {
  const lock = acquireLockCompat(getTurnsMetaLockPath(cfgDir, wsHash), {
    checkBootEpoch: false,
    staleMs: 5000,
    timeoutMs: 1500
  });
  if (!lock.acquired) {
    throw lock.error || Object.assign(new Error('Turns metadata lock timeout'), { code: 'LOCK_TIMEOUT' });
  }
  try {
    return fn();
  } finally {
    lock.release();
  }
}

function readTurnsMetaUnlocked(cfgDir, wsHash, wsRealPath = '') {
  const parsed = readJsonSafe(getTurnsMetaPath(cfgDir, wsHash));
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    parsed.activeTurns = (parsed.activeTurns && typeof parsed.activeTurns === 'object') ? parsed.activeTurns : {};
    parsed.checkpoints = Array.isArray(parsed.checkpoints) ? parsed.checkpoints : [];
    if (wsRealPath && !parsed.wsPath) parsed.wsPath = wsRealPath;
    parsed.wsHash = wsHash;
    return parsed;
  }
  return {
    wsPath: wsRealPath || '',
    wsHash,
    activeTurns: {},
    latestCheckpointId: '',
    checkpoints: [],
    lastGcAt: 0
  };
}

function pruneDeadActiveTurnsInPlace(meta, now = Date.now()) {
  if (!meta || !meta.activeTurns) return;
  for (const [tid, rec] of Object.entries(meta.activeTurns)) {
    if (!rec || typeof rec !== 'object') {
      delete meta.activeTurns[tid];
      continue;
    }
    const age = now - Number(rec.turnStartedAt || rec.captureStartedAt || 0);
    if (age > 2 * 60 * 60 * 1000) {
      delete meta.activeTurns[tid];
    }
  }
}

function buildCleanGitEnv(shadowGitDir, workTree, baseEnv = process.env) {
  const out = {};
  const src = baseEnv || process.env;
  for (const k of Object.keys(src)) {
    if (/^GIT_/i.test(k)) continue;
    out[k] = src[k];
  }
  if (shadowGitDir) out.GIT_DIR = shadowGitDir;
  if (workTree) out.GIT_WORK_TREE = workTree;
  out.GIT_TERMINAL_PROMPT = '0';
  out.GIT_OPTIONAL_LOCKS = '0';
  out.LC_ALL = 'C';
  return out;
}

function resolveGitBinary(opts = {}) {
  if (opts && typeof opts.gitBinary === 'string' && opts.gitBinary.trim()) {
    return opts.gitBinary.trim();
  }
  if (process.env.ART_TEST_GIT_BIN) {
    return String(process.env.ART_TEST_GIT_BIN).trim();
  }
  return 'git';
}

let cachedSystemGitAvailable = null;

function isGitAvailable(opts = {}) {
  if (opts && opts.forceFsBackend === true) return false;
  const bin = resolveGitBinary(opts);
  if (bin === 'git' && cachedSystemGitAvailable !== null) {
    return cachedSystemGitAvailable;
  }
  try {
    const res = spawnSync(bin, ['--version'], {
      encoding: 'utf8',
      timeout: 3500,
      windowsHide: true,
      env: buildCleanGitEnv('', '')
    });
    const ok = Boolean(!res.error && res.status === 0);
    if (bin === 'git') cachedSystemGitAvailable = ok;
    return ok;
  } catch (_) {
    if (bin === 'git') cachedSystemGitAvailable = false;
    return false;
  }
}

function computeShadowActivityPulse(shadowGitDir) {
  if (!shadowGitDir) return '';
  const parts = [];
  for (const rel of ['index', 'index.lock', 'HEAD', 'objects']) {
    try {
      const st = fs.statSync(path.join(shadowGitDir, rel));
      parts.push(`${rel}:${st.size}:${Math.floor(st.mtimeMs)}`);
    } catch (_) {
      parts.push(`${rel}:-`);
    }
  }
  return parts.join('|');
}

function runGitWithStallWatchdog(args, { shadowGitDir, workTree, stallTimeoutMs, gitBinary, binaryOutput = false } = {}) {
  const bin = resolveGitBinary({ gitBinary });
  const effectiveStallMs = Math.max(80, Number(stallTimeoutMs) || DEFAULT_STALL_TIMEOUT_MS);
  const env = buildCleanGitEnv(shadowGitDir, workTree);
  const spawnCwd = (workTree && fs.existsSync(workTree)) ? workTree : (shadowGitDir || os.tmpdir());

  return new Promise((resolve) => {
    let settled = false;
    let stalled = false;
    let child = null;
    const outChunks = [];
    const errChunks = [];
    let lastProgressAt = Date.now();
    let lastPulse = computeShadowActivityPulse(shadowGitDir);

    const checkIntervalMs = Math.max(30, Math.min(1000, Math.floor(effectiveStallMs / 3)));
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearInterval(watchdogTimer);
      resolve(res);
    };

    const watchdogTimer = setInterval(() => {
      if (settled) return;
      const curPulse = computeShadowActivityPulse(shadowGitDir);
      if (curPulse !== lastPulse) {
        lastPulse = curPulse;
        lastProgressAt = Date.now();
        return;
      }
      if ((Date.now() - lastProgressAt) >= effectiveStallMs) {
        stalled = true;
        if (child && !child.killed) {
          try { child.kill('SIGKILL'); } catch (_) {
            try { child.kill(); } catch (_2) {}
          }
        }
        finish({
          ok: false,
          code: -1,
          stalled: true,
          stdout: binaryOutput ? Buffer.alloc(0) : '',
          stderr: `Git process stalled with no progress for ${effectiveStallMs}ms`,
          failureReason: 'git_stalled'
        });
      }
    }, checkIntervalMs);
    if (watchdogTimer && typeof watchdogTimer.unref === 'function') watchdogTimer.unref();

    try {
      child = spawn(bin, args, {
        cwd: spawnCwd,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (spawnErr) {
      finish({
        ok: false,
        code: -1,
        stalled: false,
        stdout: binaryOutput ? Buffer.alloc(0) : '',
        stderr: String((spawnErr && spawnErr.message) || spawnErr),
        failureReason: (spawnErr && spawnErr.code === 'ENOENT') ? 'git_not_found' : 'git_spawn_failed'
      });
      return;
    }

    child.stdout.on('data', (chunk) => {
      lastProgressAt = Date.now();
      outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.stderr.on('data', (chunk) => {
      lastProgressAt = Date.now();
      errChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.on('error', (err) => {
      if (stalled) return;
      finish({
        ok: false,
        code: -1,
        stalled: false,
        stdout: binaryOutput ? Buffer.alloc(0) : '',
        stderr: String((err && err.message) || err),
        failureReason: (err && err.code === 'ENOENT') ? 'git_not_found' : 'git_error'
      });
    });
    child.on('close', (code) => {
      if (stalled) return;
      const outBuf = Buffer.concat(outChunks);
      const errStr = Buffer.concat(errChunks).toString('utf8').trim();
      const ok = code === 0;
      let failureReason = '';
      if (!ok) {
        if (/No space left on device|ENOSPC/i.test(errStr)) failureReason = 'ENOSPC';
        else failureReason = errStr ? errStr.split(/\r?\n/)[0].slice(0, 160) : `git_exit_${code}`;
      }
      finish({
        ok,
        code: Number(code) || 0,
        stalled: false,
        stdout: binaryOutput ? outBuf : outBuf.toString('utf8'),
        stderr: errStr,
        failureReason
      });
    });
  });
}

function buildShadowGitConfigText() {
  return [
    '[core]',
    '\trepositoryformatversion = 0',
    '\tfilemode = false',
    '\tbare = false',
    '\tlogallrefupdates = false',
    '\tautocrlf = false',
    '\tsafecrlf = false',
    '\tlongpaths = true',
    '\tignorecase = true',
    '\tsymlinks = false',
    '\tfsmonitor = false',
    '\tuntrackedCache = true',
    '\tquotepath = false',
    '[gc]',
    '\tauto = 0',
    '[user]',
    '\tname = Agent Remote Shadow',
    '\temail = shadow@local',
    ''
  ].join('\n');
}

async function ensureShadowRepoInitializedLocked(shadowGitDir, workTree, opts = {}) {
  fs.mkdirSync(path.dirname(shadowGitDir), { recursive: true });
  // Strictly inside shadow-<wsHash>.lock: clean up any orphan index.lock from a crashed prior git process
  const indexLockFile = path.join(shadowGitDir, 'index.lock');
  if (fs.existsSync(indexLockFile)) {
    try { unlinkWithRetrySync(indexLockFile); } catch (_) {}
  }

  const headFile = path.join(shadowGitDir, 'HEAD');
  if (!fs.existsSync(headFile)) {
    fs.mkdirSync(shadowGitDir, { recursive: true });
    const initRes = await runGitWithStallWatchdog(['init', '--bare', shadowGitDir], {
      shadowGitDir: '',
      workTree: '',
      stallTimeoutMs: opts.stallTimeoutMs,
      gitBinary: opts.gitBinary
    });
    if (!initRes.ok) {
      return initRes;
    }
  }

  const infoDir = path.join(shadowGitDir, 'info');
  fs.mkdirSync(infoDir, { recursive: true });
  const writeIfDiff = (targetFile, expectedStr) => {
    try {
      if (fs.existsSync(targetFile) && fs.readFileSync(targetFile, 'utf8') === expectedStr) {
        return;
      }
    } catch (_) {}
    writeBufferAtomicSync(targetFile, Buffer.from(expectedStr, 'utf8'));
  };
  writeIfDiff(path.join(shadowGitDir, 'config'), buildShadowGitConfigText());
  writeIfDiff(path.join(infoDir, 'attributes'), SHADOW_INFO_ATTRIBUTES);
  writeIfDiff(path.join(infoDir, 'exclude'), SHADOW_INFO_EXCLUDE);
  return { ok: true };
}

async function createShadowSnapshotLocked(shadowGitDir, workTree, refName, label, opts = {}) {
  const initRes = await ensureShadowRepoInitializedLocked(shadowGitDir, workTree, opts);
  if (!initRes.ok) return initRes;

  const addRes = await runGitWithStallWatchdog(['add', '-A', '--', '.'], {
    shadowGitDir,
    workTree,
    stallTimeoutMs: opts.stallTimeoutMs,
    gitBinary: opts.gitBinary
  });
  if (!addRes.ok) return addRes;

  const treeRes = await runGitWithStallWatchdog(['write-tree'], {
    shadowGitDir,
    workTree,
    stallTimeoutMs: opts.stallTimeoutMs,
    gitBinary: opts.gitBinary
  });
  if (!treeRes.ok) return treeRes;
  const treeOid = String(treeRes.stdout || '').trim();
  if (!/^[0-9a-f]{40,64}$/i.test(treeOid)) {
    return { ok: false, failureReason: 'invalid_tree_oid' };
  }

  const commitRes = await runGitWithStallWatchdog(['commit-tree', treeOid, '-m', String(label || 'checkpoint')], {
    shadowGitDir,
    workTree,
    stallTimeoutMs: opts.stallTimeoutMs,
    gitBinary: opts.gitBinary
  });
  if (!commitRes.ok) return commitRes;
  const commitOid = String(commitRes.stdout || '').trim();

  if (refName) {
    const refRes = await runGitWithStallWatchdog(['update-ref', refName, commitOid], {
      shadowGitDir,
      workTree,
      stallTimeoutMs: opts.stallTimeoutMs,
      gitBinary: opts.gitBinary
    });
    if (!refRes.ok) return refRes;
  }

  return { ok: true, treeOid, commitOid, refName };
}

function isExcludedRelSegment(segName, isDir) {
  const low = String(segName || '').toLowerCase();
  if (!low) return true;
  if (EXCLUDED_DIR_NAMES.has(low)) return true;
  if (!isDir) {
    const ext = path.extname(low);
    if (EXCLUDED_EXT_NAMES.has(ext)) return true;
  }
  return false;
}

function parseSimpleGitignorePredicates(wsReal) {
  const igPath = path.join(wsReal, '.gitignore');
  if (!fs.existsSync(igPath)) return [];
  const preds = [];
  try {
    const lines = fs.readFileSync(igPath, 'utf8').split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('#') || line.startsWith('!')) continue;
      const clean = line.replace(/^\/+/, '').replace(/\/+$/, '');
      if (!clean) continue;
      if (!clean.includes('/') && !clean.includes('*')) {
        const low = clean.toLowerCase();
        preds.push((relPosix, baseName) => baseName.toLowerCase() === low || relPosix.toLowerCase() === low || relPosix.toLowerCase().startsWith(low + '/'));
      } else if (clean.startsWith('*.') && !clean.slice(2).includes('*') && !clean.includes('/')) {
        const extLow = clean.slice(1).toLowerCase();
        preds.push((_relPosix, baseName) => baseName.toLowerCase().endsWith(extLow));
      }
    }
  } catch (_) {}
  return preds;
}

function isLikelyBinaryBuffer(buf) {
  const checkLen = Math.min(buf.length, 8192);
  for (let i = 0; i < checkLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function createFsSnapshotLocked(cfgDir, wsHash, wsReal, snapDirName) {
  const snapRoot = path.join(getFsShadowRoot(cfgDir, wsHash), snapDirName);
  const blobsDir = path.join(snapRoot, 'blobs');
  fs.mkdirSync(blobsDir, { recursive: true });
  const ignorePreds = parseSimpleGitignorePredicates(wsReal);

  const files = {};
  let totalStoredBytes = 0;
  let partialOverflow = false;

  const walk = (absDir, relPrefix) => {
    let entries = [];
    try {
      entries = fs.readdirSync(absDir);
    } catch (_) {
      return;
    }
    entries.sort();
    for (const name of entries) {
      const full = path.join(absDir, name);
      let lst = null;
      try {
        lst = fs.lstatSync(full);
      } catch (_) {
        continue;
      }
      if (!lst || lst.isSymbolicLink()) continue;
      const isDir = lst.isDirectory();
      if (isExcludedRelSegment(name, isDir)) continue;
      const relPosix = relPrefix ? `${relPrefix}/${name}` : name;
      if (ignorePreds.some((fn) => fn(relPosix, name))) continue;

      if (isDir) {
        walk(full, relPosix);
      } else if (lst.isFile()) {
        try {
          const size = Number(lst.size) || 0;
          if (size > FS_MAX_FILE_BYTES) {
            const raw = fs.readFileSync(full);
            files[relPosix] = {
              sha256: sha256BufferHex(raw),
              size,
              mtimeMs: Number(lst.mtimeMs) || 0,
              stored: false,
              binary: isLikelyBinaryBuffer(raw)
            };
            continue;
          }
          const buf = fs.readFileSync(full);
          const binary = isLikelyBinaryBuffer(buf);
          const sha = sha256BufferHex(buf);
          let stored = false;
          if (!binary && (totalStoredBytes + buf.length) <= FS_MAX_TOTAL_BYTES) {
            const blobFile = path.join(blobsDir, sha);
            if (!fs.existsSync(blobFile)) {
              writeBufferAtomicSync(blobFile, buf);
            }
            totalStoredBytes += buf.length;
            stored = true;
          } else if (!binary) {
            partialOverflow = true;
          }
          files[relPosix] = {
            sha256: sha,
            size: buf.length,
            mtimeMs: Number(lst.mtimeMs) || 0,
            stored,
            binary
          };
        } catch (_) {}
      }
    }
  };

  walk(wsReal, '');
  const manifest = { files, totalStoredBytes, partialOverflow, createdAt: Date.now() };
  writeJsonAtomicSync(path.join(snapRoot, 'manifest.json'), manifest);
  return { ok: true, snapDirName, manifest };
}

function detectModifiedFilesInWindow(wsReal, windowStartMs, windowEndMs, maxScan = 5000) {
  const startFloor = Math.floor(Number(windowStartMs) || 0);
  const endCeil = Math.ceil(Number(windowEndMs) || 0);
  if (startFloor <= 0 || endCeil <= startFloor) return false;
  let scanned = 0;
  let found = false;

  const walk = (absDir) => {
    if (found || scanned >= maxScan) return;
    let entries = [];
    try { entries = fs.readdirSync(absDir); } catch (_) { return; }
    for (const name of entries) {
      if (found || scanned >= maxScan) return;
      const full = path.join(absDir, name);
      let lst = null;
      try { lst = fs.lstatSync(full); } catch (_) { continue; }
      if (!lst || lst.isSymbolicLink()) continue;
      const isDir = lst.isDirectory();
      if (isExcludedRelSegment(name, isDir)) continue;
      if (isDir) {
        walk(full);
      } else if (lst.isFile()) {
        scanned++;
        const fileMs = Math.floor(Number(lst.mtimeMs) || 0);
        if (fileMs > startFloor && fileMs <= endCeil) {
          found = true;
          return;
        }
      }
    }
  };
  walk(wsReal);
  return found;
}

function isSecretFilePath(relPosixPath) {
  const norm = String(relPosixPath || '').replace(/\\/g, '/');
  const base = path.posix.basename(norm).toLowerCase();
  const lowPath = norm.toLowerCase();
  if (base === '.env' || base.startsWith('.env.') || base.endsWith('.env')) return true;
  if (base === '.npmrc' || base === '.pypirc') return true;
  if (base.startsWith('id_rsa') || base.startsWith('id_ed25519')) return true;
  if (/\.(?:pem|key|p12|pfx|keystore)$/i.test(base)) return true;
  if (/credentials/i.test(lowPath)) return true;
  if (/secret[^/]*\.json$/i.test(base)) return true;
  return false;
}

function isLockFilePath(relPosixPath) {
  const base = path.posix.basename(String(relPosixPath || '').replace(/\\/g, '/')).toLowerCase();
  return LOCKFILE_BASENAMES.has(base);
}

function scrubSecretTokens(rawText) {
  let out = String(rawText || '');
  out = out.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED]');
  out = out.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED]');
  out = out.replace(/-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED]');
  out = out.replace(/sk-ant-[A-Za-z0-9_-]{10,}/g, '[REDACTED]');
  out = out.replace(/sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}/g, '[REDACTED]');
  out = out.replace(/gh[pousr]_[A-Za-z0-9]{20,}/g, '[REDACTED]');
  out = out.replace(/github_pat_[A-Za-z0-9_]{20,}/g, '[REDACTED]');
  out = out.replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED]');
  out = out.replace(/AKIA[0-9A-Z]{16}/g, '[REDACTED]');
  out = out.replace(/xox[baprs]-[A-Za-z0-9-]{10,}/g, '[REDACTED]');
  out = out.replace(/eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[REDACTED]');
  out = out.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, '$1[REDACTED]');
  return out;
}

function computeSimpleLineDiff(beforeText, afterText) {
  const aLines = beforeText === '' ? [] : String(beforeText).split('\n');
  const bLines = afterText === '' ? [] : String(afterText).split('\n');
  if (aLines.length > 0 && aLines[aLines.length - 1] === '') aLines.pop();
  if (bLines.length > 0 && bLines[bLines.length - 1] === '') bLines.pop();

  let prefix = 0;
  while (prefix < aLines.length && prefix < bLines.length && aLines[prefix] === bLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    (prefix + suffix) < aLines.length &&
    (prefix + suffix) < bLines.length &&
    aLines[aLines.length - 1 - suffix] === bLines[bLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const removed = aLines.slice(prefix, aLines.length - suffix);
  const added = bLines.slice(prefix, bLines.length - suffix);
  const ctxBefore = aLines.slice(Math.max(0, prefix - 2), prefix);
  const ctxAfter = aLines.slice(aLines.length - suffix, Math.min(aLines.length, aLines.length - suffix + 2));
  const hunkLines = [];
  if (removed.length > 0 || added.length > 0) {
    const aStart = prefix - ctxBefore.length + 1;
    const aCount = ctxBefore.length + removed.length + ctxAfter.length;
    const bCount = ctxBefore.length + added.length + ctxAfter.length;
    hunkLines.push(`@@ -${Math.max(1, aStart)},${aCount} +${Math.max(1, aStart)},${bCount} @@`);
    for (const l of ctxBefore) hunkLines.push(` ${l}`);
    for (const l of removed) hunkLines.push(`-${l}`);
    for (const l of added) hunkLines.push(`+${l}`);
    for (const l of ctxAfter) hunkLines.push(` ${l}`);
  }
  return {
    addedCount: added.length,
    removedCount: removed.length,
    hunkText: hunkLines.join('\n')
  };
}

function buildScrubbedDiffFromEntries(entries, opts = {}) {
  const capBytes = Math.max(512, Number(opts.capBytes) || DEFAULT_DIFF_CAP_BYTES);
  const checkpointId = String(opts.checkpointId || '');
  const vcs = opts.vcs === 'fs' ? 'fs' : 'shadow';
  const partial = Boolean(opts.partial);
  const mixedTurn = Boolean(opts.mixedTurn);
  const undoAvailable = Boolean(opts.undoAvailable !== false && !partial && !mixedTurn);

  let totalAdded = 0;
  let totalRemoved = 0;
  const metaFiles = [];
  const sections = [];

  for (const ent of entries) {
    const relPath = String(ent.path || '').replace(/\\/g, '/');
    const st = ent.binary ? 'B' : (ent.status === 'A' || ent.status === 'D' ? ent.status : 'M');
    const addN = Math.max(0, Number(ent.added) || 0);
    const delN = Math.max(0, Number(ent.removed) || 0);
    totalAdded += addN;
    totalRemoved += delN;

    if (metaFiles.length < MAX_DIFF_META_FILES) {
      metaFiles.push({ p: relPath, s: st, a: addN, d: delN });
    }

    const header = `diff --git a/${relPath} b/${relPath}`;
    if (isSecretFilePath(relPath)) {
      sections.push(`${header}\n[Secret file body omitted: +${addN} / -${delN}]`);
    } else if (isLockFilePath(relPath)) {
      sections.push(`${header}\n[Lockfile body omitted: +${addN} / -${delN}]`);
    } else if (st === 'B') {
      sections.push(`${header}\n[Binary file omitted]`);
    } else {
      const cleanBody = scrubSecretTokens(ent.patchBody || '');
      sections.push(cleanBody ? `${header}\n${cleanBody}` : `${header}\n[${st} +${addN} / -${delN}]`);
    }
  }

  const fullJoined = sections.join('\n\n');
  const allLines = fullJoined ? fullJoined.split('\n') : [];
  let truncated = false;
  let diffText = fullJoined;

  if (Buffer.byteLength(fullJoined, 'utf8') > capBytes) {
    truncated = true;
    const reserveBytes = 72;
    const lineLimitBytes = Math.max(128, capBytes - reserveBytes);
    const kept = [];
    let usedBytes = 0;
    for (let i = 0; i < allLines.length; i++) {
      const lineStr = allLines[i];
      const addBytes = Buffer.byteLength(lineStr, 'utf8') + (kept.length > 0 ? 1 : 0);
      if ((usedBytes + addBytes) > lineLimitBytes) {
        const remLines = allLines.length - i;
        kept.push(`... (+${remLines} lines - view on PC)`);
        break;
      }
      kept.push(lineStr);
      usedBytes += addBytes;
    }
    diffText = kept.join('\n');
    if (Buffer.byteLength(diffText, 'utf8') > capBytes) {
      diffText = Buffer.from(diffText, 'utf8').subarray(0, capBytes - 4).toString('utf8');
    }
  }

  const diffMeta = {
    checkpointId,
    vcs,
    totalAdded,
    totalRemoved,
    partial,
    mixedTurn,
    undoAvailable,
    files: metaFiles,
    more: Math.max(0, entries.length - metaFiles.length)
  };

  return { diffMeta, diffText, truncated };
}

async function collectShadowGitDiffLocked(shadowGitDir, workTree, beforeTree, afterTree, opts = {}) {
  const rawRes = await runGitWithStallWatchdog(
    ['diff-tree', '-r', '--no-renames', '--root', beforeTree, afterTree],
    { shadowGitDir, workTree, stallTimeoutMs: opts.stallTimeoutMs, gitBinary: opts.gitBinary }
  );
  if (!rawRes.ok) return rawRes;

  const numRes = await runGitWithStallWatchdog(
    ['diff', '--no-renames', '--numstat', beforeTree, afterTree],
    { shadowGitDir, workTree, stallTimeoutMs: opts.stallTimeoutMs, gitBinary: opts.gitBinary }
  );
  if (!numRes.ok) return numRes;

  const numstatByPath = new Map();
  for (const ln of String(numRes.stdout || '').split(/\r?\n/)) {
    if (!ln.trim()) continue;
    const parts = ln.split('\t');
    if (parts.length < 3) continue;
    const isBin = parts[0] === '-' || parts[1] === '-';
    const p = parts.slice(2).join('\t');
    numstatByPath.set(p, {
      binary: isBin,
      added: isBin ? 0 : (parseInt(parts[0], 10) || 0),
      removed: isBin ? 0 : (parseInt(parts[1], 10) || 0)
    });
  }

  const changedFiles = [];
  for (const ln of String(rawRes.stdout || '').split(/\r?\n/)) {
    if (!ln.startsWith(':')) continue;
    const tabIdx = ln.indexOf('\t');
    if (tabIdx < 0) continue;
    const metaPart = ln.slice(1, tabIdx).trim().split(/\s+/);
    const relPath = ln.slice(tabIdx + 1);
    if (metaPart.length < 5 || !relPath) continue;
    const beforeMode = metaPart[0];
    const afterMode = metaPart[1];
    const beforeOid = metaPart[2];
    const afterOid = metaPart[3];
    const rawStatus = metaPart[4][0] || 'M';
    if (beforeMode === '160000' || afterMode === '160000') continue;

    let beforeSha256 = '';
    let afterSha256 = '';
    if (rawStatus !== 'A' && !/^0+$/.test(beforeOid)) {
      const bBlob = await runGitWithStallWatchdog(['cat-file', 'blob', beforeOid], {
        shadowGitDir, workTree, stallTimeoutMs: opts.stallTimeoutMs, gitBinary: opts.gitBinary, binaryOutput: true
      });
      if (!bBlob.ok) return bBlob;
      beforeSha256 = sha256BufferHex(bBlob.stdout);
    }
    if (rawStatus !== 'D' && !/^0+$/.test(afterOid)) {
      const aBlob = await runGitWithStallWatchdog(['cat-file', 'blob', afterOid], {
        shadowGitDir, workTree, stallTimeoutMs: opts.stallTimeoutMs, gitBinary: opts.gitBinary, binaryOutput: true
      });
      if (!aBlob.ok) return aBlob;
      afterSha256 = sha256BufferHex(aBlob.stdout);
    }

    const ns = numstatByPath.get(relPath) || { binary: false, added: 0, removed: 0 };
    let patchBody = '';
    if (!ns.binary && !isSecretFilePath(relPath) && !isLockFilePath(relPath)) {
      const pRes = await runGitWithStallWatchdog(
        ['diff', '--no-renames', '--no-color', '-U3', beforeTree, afterTree, '--', relPath],
        { shadowGitDir, workTree, stallTimeoutMs: opts.stallTimeoutMs, gitBinary: opts.gitBinary }
      );
      if (pRes.ok && pRes.stdout) {
        const lines = String(pRes.stdout).split(/\r?\n/);
        const hunkIdx = lines.findIndex((l) => l.startsWith('@@ ') || l.startsWith('--- '));
        patchBody = (hunkIdx >= 0 ? lines.slice(hunkIdx).join('\n') : String(pRes.stdout)).trim();
      }
    }

    changedFiles.push({
      path: relPath,
      status: rawStatus === 'A' || rawStatus === 'D' ? rawStatus : 'M',
      beforeOid,
      afterOid,
      beforeSha256,
      afterSha256,
      binary: ns.binary,
      added: ns.added,
      removed: ns.removed,
      patchBody
    });
  }

  return { ok: true, changedFiles };
}

function collectFsSnapshotDiffLocked(cfgDir, wsHash, beforeSnapName, afterSnapName) {
  const fsRoot = getFsShadowRoot(cfgDir, wsHash);
  const bMan = readJsonSafe(path.join(fsRoot, beforeSnapName, 'manifest.json'));
  const aMan = readJsonSafe(path.join(fsRoot, afterSnapName, 'manifest.json'));
  if (!bMan || !aMan || !bMan.files || !aMan.files) {
    return { ok: false, failureReason: 'fs_manifest_missing' };
  }

  const allPaths = Array.from(new Set([...Object.keys(bMan.files), ...Object.keys(aMan.files)])).sort();
  const changedFiles = [];
  let unstoredChanged = false;

  const readStoredText = (snapName, rec) => {
    if (!rec || !rec.stored) return '';
    try {
      return fs.readFileSync(path.join(fsRoot, snapName, 'blobs', rec.sha256), 'utf8');
    } catch (_) {
      return '';
    }
  };

  for (const relPath of allPaths) {
    const bRec = bMan.files[relPath] || null;
    const aRec = aMan.files[relPath] || null;
    if (bRec && aRec && bRec.sha256 === aRec.sha256) continue;

    const status = !bRec ? 'A' : (!aRec ? 'D' : 'M');
    const binary = Boolean((bRec && bRec.binary) || (aRec && aRec.binary));
    if ((bRec && !bRec.stored) || (aRec && !aRec.stored)) {
      unstoredChanged = true;
    }

    let added = 0;
    let removed = 0;
    let patchBody = '';
    if (!binary && (!bRec || bRec.stored) && (!aRec || aRec.stored)) {
      const bText = bRec ? readStoredText(beforeSnapName, bRec) : '';
      const aText = aRec ? readStoredText(afterSnapName, aRec) : '';
      const ld = computeSimpleLineDiff(bText, aText);
      added = ld.addedCount;
      removed = ld.removedCount;
      if (!isSecretFilePath(relPath) && !isLockFilePath(relPath)) {
        patchBody = ld.hunkText;
      }
    }

    changedFiles.push({
      path: relPath,
      status,
      beforeSnapName,
      afterSnapName,
      beforeSha256: bRec ? bRec.sha256 : '',
      afterSha256: aRec ? aRec.sha256 : '',
      beforeStored: bRec ? Boolean(bRec.stored) : true,
      afterStored: aRec ? Boolean(aRec.stored) : true,
      binary,
      added,
      removed,
      patchBody
    });
  }

  return { ok: true, changedFiles, unstoredChanged };
}

function invalidateLatestRedoInTurnsMeta(cfgDir, meta, newTurnId) {
  if (!meta || !meta.latestCheckpointId) return;
  const cpFile = getCheckpointFilePath(cfgDir, meta.latestCheckpointId);
  const cp = readJsonSafe(cpFile);
  if (cp && cp.redoAvailable) {
    cp.redoAvailable = false;
    cp.redoInvalidatedByTurn = String(newTurnId || 'next_turn');
    writeJsonAtomicSync(cpFile, cp);
  }
}

async function captureBefore(cfgDir, wsPath, opts = {}) {
  const canon = resolveCanonicalWorkspace(wsPath);
  if (!cfgDir || !canon) {
    return { ok: false, status: 'failed', failureReason: 'invalid_workspace' };
  }
  fs.mkdirSync(getCheckpointsDir(cfgDir), { recursive: true });

  const turnId = String(opts.turnId || generateTurnId());
  const checkpointId = String(opts.checkpointId || generateCheckpointId());
  const sessionId = String(opts.sessionId || '');
  const envName = String(opts.envName || '');
  const nowStart = Date.now();
  const turnStartedAt = Number(opts.turnStartedAt) > 0 ? Number(opts.turnStartedAt) : nowStart;

  let concurrent = false;
  withTurnsMetaLock(cfgDir, canon.wsHash, () => {
    const meta = readTurnsMetaUnlocked(cfgDir, canon.wsHash, canon.realPath);
    pruneDeadActiveTurnsInPlace(meta, nowStart);
    const otherTurnIds = Object.keys(meta.activeTurns).filter((id) => id !== turnId);
    if (otherTurnIds.length > 0) {
      concurrent = true;
      for (const oid of otherTurnIds) {
        if (meta.activeTurns[oid]) meta.activeTurns[oid].concurrent = true;
      }
    }
    invalidateLatestRedoInTurnsMeta(cfgDir, meta, turnId);
    meta.activeTurns[turnId] = {
      turnId,
      checkpointId,
      sessionId,
      envName,
      pid: process.pid,
      turnStartedAt,
      captureStartedAt: nowStart,
      captureEndedAt: 0,
      status: 'capturing',
      concurrent,
      raceDetectedInBefore: false
    };
    writeJsonAtomicSync(getTurnsMetaPath(cfgDir, canon.wsHash), meta);
  });

  const lock = acquireShadowWorkspaceLock(cfgDir, canon.wsHash, {
    waitMs: opts.lockWaitMs !== undefined ? opts.lockWaitMs : 180000,
    isPidAliveFn: opts.isPidAliveFn
  });
  if (!lock.acquired) {
    withTurnsMetaLock(cfgDir, canon.wsHash, () => {
      const meta = readTurnsMetaUnlocked(cfgDir, canon.wsHash, canon.realPath);
      if (meta.activeTurns[turnId]) {
        meta.activeTurns[turnId].status = 'failed';
        meta.activeTurns[turnId].failureReason = 'lock_timeout';
      }
      writeJsonAtomicSync(getTurnsMetaPath(cfgDir, canon.wsHash), meta);
    });
    return { ok: false, status: 'failed', turnId, checkpointId, failureReason: 'lock_timeout' };
  }

  try {
    const captureExecStartedAt = Date.now();
    if (Number(opts.simulateCaptureDelayMs) > 0) {
      await new Promise((r) => setTimeout(r, Number(opts.simulateCaptureDelayMs)));
    }

    const useGit = isGitAvailable(opts);
    let vcs = 'shadow';
    let beforeTree = '';
    let beforeRef = '';
    let beforeSnapName = '';

    if (useGit) {
      const shadowGitDir = getShadowGitDir(cfgDir, canon.wsHash);
      beforeRef = `refs/cp/${checkpointId}-before`;
      const snapRes = await createShadowSnapshotLocked(
        shadowGitDir,
        canon.realPath,
        beforeRef,
        `before:${checkpointId}`,
        opts
      );
      if (!snapRes.ok) {
        withTurnsMetaLock(cfgDir, canon.wsHash, () => {
          const meta = readTurnsMetaUnlocked(cfgDir, canon.wsHash, canon.realPath);
          if (meta.activeTurns[turnId]) {
            meta.activeTurns[turnId].status = 'failed';
            meta.activeTurns[turnId].failureReason = snapRes.failureReason || 'git_capture_failed';
          }
          writeJsonAtomicSync(getTurnsMetaPath(cfgDir, canon.wsHash), meta);
        });
        return {
          ok: false,
          status: 'failed',
          turnId,
          checkpointId,
          failureReason: snapRes.failureReason || 'git_capture_failed'
        };
      }
      beforeTree = snapRes.treeOid;
    } else {
      vcs = 'fs';
      beforeSnapName = `${checkpointId}-before`;
      createFsSnapshotLocked(cfgDir, canon.wsHash, canon.realPath, beforeSnapName);
    }

    const captureEndedAt = Date.now();
    const raceWindowStart = Math.min(turnStartedAt, captureExecStartedAt);
    const raceDetected = detectModifiedFilesInWindow(canon.realPath, raceWindowStart, captureEndedAt);

    let finalConcurrent = concurrent;
    withTurnsMetaLock(cfgDir, canon.wsHash, () => {
      const meta = readTurnsMetaUnlocked(cfgDir, canon.wsHash, canon.realPath);
      const cur = meta.activeTurns[turnId] || {};
      finalConcurrent = Boolean(concurrent || cur.concurrent);
      meta.activeTurns[turnId] = Object.assign({}, cur, {
        turnId,
        checkpointId,
        sessionId,
        envName,
        vcs,
        beforeTree,
        beforeRef,
        beforeSnapName,
        turnStartedAt,
        captureStartedAt: nowStart,
        captureEndedAt,
        status: 'captured',
        concurrent: finalConcurrent,
        raceDetectedInBefore: raceDetected
      });
      writeJsonAtomicSync(getTurnsMetaPath(cfgDir, canon.wsHash), meta);
    });

    return {
      ok: true,
      status: 'captured',
      turnId,
      checkpointId,
      wsHash: canon.wsHash,
      vcs,
      beforeTree,
      beforeRef,
      beforeSnapName,
      captureStartedAt: nowStart,
      captureEndedAt,
      concurrent: finalConcurrent,
      raceDetectedInBefore: raceDetected
    };
  } finally {
    lock.release();
  }
}

function reuseAfterAsNextBefore(cfgDir, wsPath, opts = {}) {
  const canon = resolveCanonicalWorkspace(wsPath);
  if (!cfgDir || !canon) return null;
  const prevId = String(opts.prevCheckpointId || '').trim();
  if (!prevId) return null;
  const prevCp = readJsonSafe(getCheckpointFilePath(cfgDir, prevId));
  if (!prevCp || prevCp.status !== 'ready' || prevCp.wsHash !== canon.wsHash) return null;

  const wasUndone = Number(prevCp.undoneAt) > 0;
  const vcs = prevCp.vcs === 'fs' ? 'fs' : 'shadow';
  const beforeTree = wasUndone ? prevCp.beforeTree : prevCp.afterTree;
  const beforeRef = wasUndone ? prevCp.beforeRef : prevCp.afterRef;
  const beforeSnapName = wasUndone ? prevCp.beforeSnapName : prevCp.afterSnapName;
  if (vcs === 'shadow' && !beforeTree) return null;
  if (vcs === 'fs' && !beforeSnapName) return null;

  const turnId = String(opts.turnId || generateTurnId());
  const checkpointId = String(opts.checkpointId || generateCheckpointId());
  const now = Date.now();

  withTurnsMetaLock(cfgDir, canon.wsHash, () => {
    const meta = readTurnsMetaUnlocked(cfgDir, canon.wsHash, canon.realPath);
    pruneDeadActiveTurnsInPlace(meta, now);
    const otherIds = Object.keys(meta.activeTurns).filter((id) => id !== turnId);
    const concurrent = otherIds.length > 0;
    if (concurrent) {
      for (const oid of otherIds) {
        if (meta.activeTurns[oid]) meta.activeTurns[oid].concurrent = true;
      }
    }
    invalidateLatestRedoInTurnsMeta(cfgDir, meta, turnId);
    meta.activeTurns[turnId] = {
      turnId,
      checkpointId,
      sessionId: String(opts.sessionId || ''),
      envName: String(opts.envName || ''),
      vcs,
      beforeTree,
      beforeRef,
      beforeSnapName,
      reusedFromCheckpointId: prevId,
      turnStartedAt: now,
      captureStartedAt: now,
      captureEndedAt: now,
      status: 'captured',
      concurrent,
      raceDetectedInBefore: false
    };
    writeJsonAtomicSync(getTurnsMetaPath(cfgDir, canon.wsHash), meta);
  });

  return { ok: true, turnId, checkpointId, reusedFromCheckpointId: prevId };
}

function spawnDetachedCapture(cfgDir, wsPath, opts = {}) {
  if (!cfgDir || !wsPath) return { ok: false, elapsedMs: 0 };
  const t0 = performance.now();
  const turnId = String(opts.turnId || generateTurnId());
  const checkpointId = String(opts.checkpointId || generateCheckpointId());
  const args = [
    __filename,
    'capture',
    '--cfg', String(cfgDir),
    '--ws', String(wsPath),
    '--turn', turnId,
    '--cp', checkpointId,
    '--session', String(opts.sessionId || ''),
    '--env', String(opts.envName || ''),
    '--started', String(Number(opts.turnStartedAt) || Date.now())
  ];
  try {
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: Object.assign({}, process.env, {
        ELECTRON_RUN_AS_NODE: '1',
        ART_CONFIG_DIR: String(cfgDir)
      })
    });
    if (child && typeof child.unref === 'function') child.unref();
    return { ok: true, turnId, checkpointId, pid: child.pid || 0, elapsedMs: performance.now() - t0 };
  } catch (err) {
    return { ok: false, error: err, elapsedMs: performance.now() - t0 };
  }
}

function findMatchingActiveTurn(meta, opts = {}) {
  const entries = Object.values((meta && meta.activeTurns) || {});
  if (entries.length === 0) return null;
  if (opts.turnId && meta.activeTurns[opts.turnId]) {
    return meta.activeTurns[opts.turnId];
  }
  if (opts.checkpointId) {
    const byCp = entries.find((e) => e && e.checkpointId === opts.checkpointId);
    if (byCp) return byCp;
  }
  if (opts.sessionId) {
    const matching = entries
      .filter((e) => e && e.sessionId === opts.sessionId)
      .sort((a, b) => Number(b.turnStartedAt || 0) - Number(a.turnStartedAt || 0));
    if (matching.length > 0) return matching[0];
  }
  entries.sort((a, b) => Number(b.turnStartedAt || 0) - Number(a.turnStartedAt || 0));
  return entries[0];
}

async function sealTurnCore(cfgDir, wsPath, opts = {}) {
  const canon = resolveCanonicalWorkspace(wsPath);
  if (!cfgDir || !canon) {
    return { ok: false, status: 'failed', failureReason: 'invalid_workspace' };
  }
  fs.mkdirSync(getCheckpointsDir(cfgDir), { recursive: true });

  // Wait for active captureBefore (if still running) by acquiring shadow-<wsHash>.lock
  const lock = acquireShadowWorkspaceLock(cfgDir, canon.wsHash, {
    waitMs: opts.lockWaitMs !== undefined ? opts.lockWaitMs : 180000,
    isPidAliveFn: opts.isPidAliveFn
  });
  if (!lock.acquired) {
    return { ok: false, status: 'failed', failureReason: 'lock_timeout' };
  }

  try {
    let turnRec = null;
    withTurnsMetaLock(cfgDir, canon.wsHash, () => {
      const meta = readTurnsMetaUnlocked(cfgDir, canon.wsHash, canon.realPath);
      turnRec = findMatchingActiveTurn(meta, opts);
    });

    if (!turnRec) {
      const reqCpId = String(opts.checkpointId || '').trim();
      if (reqCpId) {
        const existingCp = readJsonSafe(getCheckpointFilePath(cfgDir, reqCpId));
        if (existingCp && existingCp.status === 'ready') {
          return {
            ok: true,
            status: 'ready',
            checkpointId: reqCpId,
            turnId: existingCp.turnId,
            vcs: existingCp.vcs,
            undoPartial: Boolean(existingCp.undoPartial),
            mixedTurn: Boolean(existingCp.mixedTurn),
            undoAvailable: Boolean(existingCp.undoAvailable),
            diffMeta: existingCp.diffMeta,
            diffText: existingCp.diffText,
            truncated: Boolean(existingCp.truncated)
          };
        }
        if (existingCp && existingCp.status === 'failed') {
          return {
            ok: false,
            status: 'failed',
            checkpointId: reqCpId,
            failureReason: existingCp.failureReason || 'capture_failed'
          };
        }
      }
      return { ok: false, status: 'no_active_turn', failureReason: 'no_active_turn' };
    }

    const turnId = turnRec.turnId;
    const checkpointId = String(opts.checkpointId || turnRec.checkpointId || generateCheckpointId());

    if (turnRec.status === 'failed') {
      withTurnsMetaLock(cfgDir, canon.wsHash, () => {
        const meta = readTurnsMetaUnlocked(cfgDir, canon.wsHash, canon.realPath);
        delete meta.activeTurns[turnId];
        writeJsonAtomicSync(getTurnsMetaPath(cfgDir, canon.wsHash), meta);
      });
      const failedCp = {
        checkpointId,
        turnId,
        wsHash: canon.wsHash,
        wsPath: canon.realPath,
        status: 'failed',
        failureReason: turnRec.failureReason || 'before_capture_failed',
        createdAt: Date.now()
      };
      writeJsonAtomicSync(getCheckpointFilePath(cfgDir, checkpointId), failedCp);
      return Object.assign({ ok: false }, failedCp);
    }

    if (turnRec.status !== 'captured') {
      return { ok: false, status: 'failed', checkpointId, failureReason: 'before_snapshot_incomplete' };
    }

    const vcs = turnRec.vcs === 'fs' ? 'fs' : 'shadow';
    let afterTree = '';
    let afterRef = '';
    let afterSnapName = '';
    let changedFiles = [];
    let unstoredChanged = false;

    if (vcs === 'shadow') {
      const shadowGitDir = getShadowGitDir(cfgDir, canon.wsHash);
      afterRef = `refs/cp/${checkpointId}-after`;
      const afterSnap = await createShadowSnapshotLocked(
        shadowGitDir,
        canon.realPath,
        afterRef,
        `after:${checkpointId}`,
        opts
      );
      if (!afterSnap.ok) {
        withTurnsMetaLock(cfgDir, canon.wsHash, () => {
          const meta = readTurnsMetaUnlocked(cfgDir, canon.wsHash, canon.realPath);
          delete meta.activeTurns[turnId];
          writeJsonAtomicSync(getTurnsMetaPath(cfgDir, canon.wsHash), meta);
        });
        return {
          ok: false,
          status: 'failed',
          checkpointId,
          failureReason: afterSnap.failureReason || 'git_after_failed'
        };
      }
      afterTree = afterSnap.treeOid;

      if (afterTree !== turnRec.beforeTree) {
        const diffRes = await collectShadowGitDiffLocked(
          shadowGitDir,
          canon.realPath,
          turnRec.beforeTree,
          afterTree,
          opts
        );
        if (!diffRes.ok) {
          return {
            ok: false,
            status: 'failed',
            checkpointId,
            failureReason: diffRes.failureReason || 'git_diff_failed'
          };
        }
        changedFiles = diffRes.changedFiles;
      }
    } else {
      afterSnapName = `${checkpointId}-after`;
      createFsSnapshotLocked(cfgDir, canon.wsHash, canon.realPath, afterSnapName);
      const fsDiff = collectFsSnapshotDiffLocked(cfgDir, canon.wsHash, turnRec.beforeSnapName, afterSnapName);
      if (!fsDiff.ok) {
        return { ok: false, status: 'failed', checkpointId, failureReason: fsDiff.failureReason };
      }
      changedFiles = fsDiff.changedFiles;
      unstoredChanged = Boolean(fsDiff.unstoredChanged);
    }

    const startFloor = Math.floor(Number(turnRec.turnStartedAt) || 0);
    const endCeil = Math.ceil(Number(turnRec.captureEndedAt) || 0);
    let mtimeRace = Boolean(turnRec.raceDetectedInBefore);
    if (!mtimeRace && !turnRec.reusedFromCheckpointId && endCeil > startFloor) {
      for (const cf of changedFiles) {
        try {
          const full = path.join(canon.realPath, cf.path);
          if (fs.existsSync(full)) {
            const fm = Math.floor(Number(fs.lstatSync(full).mtimeMs) || 0);
            if (fm > startFloor && fm <= endCeil) {
              mtimeRace = true;
              break;
            }
          }
        } catch (_) {}
      }
    }

    const undoPartial = Boolean(mtimeRace || unstoredChanged);
    let mixedTurn = Boolean(turnRec.concurrent);
    const nowSealed = Date.now();

    withTurnsMetaLock(cfgDir, canon.wsHash, () => {
      const meta = readTurnsMetaUnlocked(cfgDir, canon.wsHash, canon.realPath);
      const liveRec = meta.activeTurns[turnId];
      if (liveRec && liveRec.concurrent) mixedTurn = true;
      delete meta.activeTurns[turnId];
      const remainingOtherIds = Object.keys(meta.activeTurns);
      if (remainingOtherIds.length > 0) {
        mixedTurn = true;
        for (const oid of remainingOtherIds) {
          if (meta.activeTurns[oid]) meta.activeTurns[oid].concurrent = true;
        }
      }
      meta.latestCheckpointId = checkpointId;
      meta.checkpoints = meta.checkpoints.filter((id) => id !== checkpointId);
      meta.checkpoints.push(checkpointId);
      writeJsonAtomicSync(getTurnsMetaPath(cfgDir, canon.wsHash), meta);
    });

    const undoAvailable = Boolean(changedFiles.length > 0 && !undoPartial && !mixedTurn);
    const scrubbed = buildScrubbedDiffFromEntries(changedFiles, {
      checkpointId,
      vcs,
      partial: undoPartial,
      mixedTurn,
      undoAvailable,
      capBytes: opts.capBytes
    });

    const storedChangedFiles = changedFiles.map((cf) => ({
      path: cf.path,
      status: cf.status,
      beforeOid: cf.beforeOid || '',
      afterOid: cf.afterOid || '',
      beforeSnapName: cf.beforeSnapName || '',
      afterSnapName: cf.afterSnapName || '',
      beforeSha256: cf.beforeSha256 || '',
      afterSha256: cf.afterSha256 || '',
      beforeStored: cf.beforeStored !== false,
      afterStored: cf.afterStored !== false,
      binary: Boolean(cf.binary),
      added: cf.added,
      removed: cf.removed
    }));

    const cpDoc = {
      checkpointId,
      turnId,
      sessionId: String(opts.sessionId || turnRec.sessionId || ''),
      envName: String(opts.envName || turnRec.envName || ''),
      wsHash: canon.wsHash,
      wsPath: canon.realPath,
      vcs,
      status: 'ready',
      beforeTree: turnRec.beforeTree || '',
      afterTree,
      beforeRef: turnRec.beforeRef || '',
      afterRef,
      beforeSnapName: turnRec.beforeSnapName || '',
      afterSnapName,
      turnStartedAt: turnRec.turnStartedAt,
      captureStartedAt: turnRec.captureStartedAt,
      captureEndedAt: turnRec.captureEndedAt,
      sealedAt: nowSealed,
      createdAt: nowSealed,
      undoPartial,
      mixedTurn,
      undoAvailable,
      redoAvailable: false,
      undoneAt: 0,
      redoneAt: 0,
      diffMeta: scrubbed.diffMeta,
      diffText: scrubbed.diffText,
      truncated: scrubbed.truncated,
      allChangedFiles: storedChangedFiles
    };

    writeJsonAtomicSync(getCheckpointFilePath(cfgDir, checkpointId), cpDoc);
    try { pruneCheckpointsUnlocked(cfgDir, canon.wsHash, canon.realPath, opts); } catch (_) {}

    return {
      ok: true,
      status: 'ready',
      checkpointId,
      turnId,
      vcs,
      undoPartial,
      mixedTurn,
      undoAvailable,
      diffMeta: scrubbed.diffMeta,
      diffText: scrubbed.diffText,
      truncated: scrubbed.truncated
    };
  } finally {
    lock.release();
  }
}

function spawnDetachedSealBg(cfgDir, wsPath, opts = {}) {
  if (!cfgDir || !wsPath) return { ok: false };
  if (opts.sid && opts.checkpointId) {
    try {
      fs.mkdirSync(getCheckpointsDir(cfgDir), { recursive: true });
      writeJsonAtomicSync(
        path.join(getCheckpointsDir(cfgDir), `pending-sid-${opts.checkpointId}.json`),
        {
          sid: String(opts.sid),
          preloadCloud: Boolean(opts.preloadCloud),
          updatedAt: Date.now()
        }
      );
    } catch (_) {}
  }
  const bgPidNum = Number(opts.existingBgPid) || 0;
  const pollDoneMarker = opts.checkpointId
    ? path.join(getCheckpointsDir(cfgDir), `seal-bg-polled-${opts.checkpointId}.json`)
    : '';
  const bgExitedSidPoll = Boolean(pollDoneMarker && fs.existsSync(pollDoneMarker));
  if (bgExitedSidPoll) {
    try { fs.unlinkSync(pollDoneMarker); } catch (_) {}
  }
  if (opts.onlyWriteSid || (bgPidNum > 0 && !bgExitedSidPoll && isPidAliveLocal(bgPidNum))) {
    return { ok: true, pid: bgPidNum, reusedBg: true };
  }
  const args = [
    __filename,
    'seal-bg',
    '--cfg', String(cfgDir),
    '--ws', String(wsPath),
    '--cp', String(opts.checkpointId || ''),
    '--turn', String(opts.turnId || ''),
    '--session', String(opts.sessionId || ''),
    '--sid', String(opts.sid || ''),
    '--preload', opts.preloadCloud ? '1' : '0'
  ];
  try {
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: Object.assign({}, process.env, {
        ELECTRON_RUN_AS_NODE: '1',
        ART_CONFIG_DIR: String(cfgDir)
      })
    });
    if (child && typeof child.unref === 'function') child.unref();
    return { ok: true, pid: child.pid || 0, child };
  } catch (err) {
    return { ok: false, error: err };
  }
}

async function sealTurn(cfgDir, wsPath, opts = {}) {
  const canon = resolveCanonicalWorkspace(wsPath);
  if (!cfgDir || !canon) {
    return { ok: false, status: 'failed', failureReason: 'invalid_workspace' };
  }

  if (opts.fastBudgetMs === undefined || opts.fastBudgetMs === null) {
    return sealTurnCore(cfgDir, wsPath, opts);
  }

  const budgetMs = Math.max(0, Number(opts.fastBudgetMs) || 0);
  let activeTurn = null;
  try {
    withTurnsMetaLock(cfgDir, canon.wsHash, () => {
      const meta = readTurnsMetaUnlocked(cfgDir, canon.wsHash, canon.realPath);
      activeTurn = findMatchingActiveTurn(meta, opts);
    });
  } catch (_) {}

  if (!activeTurn) {
    return { ok: false, status: 'no_active_turn', failureReason: 'no_active_turn' };
  }

  const checkpointId = String(opts.checkpointId || activeTurn.checkpointId || generateCheckpointId());
  const captureStartedAt = Number(activeTurn.captureStartedAt || activeTurn.turnStartedAt) || Date.now();

  if (budgetMs === 0) {
    if (!opts.deferBgSpawn) {
      spawnDetachedSealBg(cfgDir, canon.realPath, {
        checkpointId,
        turnId: activeTurn.turnId,
        sessionId: opts.sessionId || activeTurn.sessionId,
        sid: opts.sid || '',
        preloadCloud: Boolean(opts.preloadCloud)
      });
    }
    return {
      ok: true,
      status: 'pending',
      checkpointId,
      turnId: activeTurn.turnId,
      captureStartedAt
    };
  }

  const cpFile = getCheckpointFilePath(cfgDir, checkpointId);
  if (fs.existsSync(cpFile)) {
    const existing = readJsonSafe(cpFile);
    if (existing && existing.status === 'ready') {
      return {
        ok: true,
        status: 'ready',
        checkpointId,
        turnId: existing.turnId,
        vcs: existing.vcs,
        undoPartial: existing.undoPartial,
        mixedTurn: existing.mixedTurn,
        undoAvailable: existing.undoAvailable,
        diffMeta: existing.diffMeta,
        diffText: existing.diffText,
        truncated: existing.truncated
      };
    }
  }

  // Spawn background worker and wait up to budgetMs; if it exceeds budgetMs, let it finish cleanly in background!
  const bg = spawnDetachedSealBg(cfgDir, canon.realPath, {
    checkpointId,
    turnId: activeTurn.turnId,
    sessionId: opts.sessionId || activeTurn.sessionId,
    sid: opts.sid || '',
    preloadCloud: opts.preloadCloud !== false
  });

  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    const cp = readJsonSafe(cpFile);
    if (cp && (cp.status === 'ready' || cp.status === 'failed')) {
      try {
        writeJsonAtomicSync(
          path.join(getCheckpointsDir(cfgDir), `pending-sid-${checkpointId}.json`),
          { skipPatch: true, updatedAt: Date.now() }
        );
      } catch (_) {}
      if (cp.status === 'failed') {
        return {
          ok: false,
          status: 'failed',
          checkpointId,
          failureReason: cp.failureReason || 'capture_failed'
        };
      }
      return {
        ok: true,
        status: 'ready',
        checkpointId,
        turnId: cp.turnId,
        vcs: cp.vcs,
        undoPartial: cp.undoPartial,
        mixedTurn: cp.mixedTurn,
        undoAvailable: cp.undoAvailable,
        diffMeta: cp.diffMeta,
        diffText: cp.diffText,
        truncated: cp.truncated
      };
    }
    await new Promise((r) => setTimeout(r, 35));
  }

  return {
    ok: true,
    status: 'pending',
    checkpointId,
    turnId: activeTurn.turnId,
    captureStartedAt,
    bgPid: (bg && bg.pid) || 0
  };
}

function validateSafeWorkspaceRelPath(wsReal, rawRelPath) {
  if (typeof rawRelPath !== 'string' || !rawRelPath || rawRelPath.includes('\0')) {
    return { ok: false, reason: 'empty_or_null_byte' };
  }
  if (path.isAbsolute(rawRelPath) || /^[A-Za-z]:/.test(rawRelPath) || /^[/\\]/.test(rawRelPath)) {
    return { ok: false, reason: 'absolute_path_rejected' };
  }
  const normalized = rawRelPath.replace(/\\/g, '/');
  const segments = normalized.split('/');
  if (segments.length === 0) return { ok: false, reason: 'empty_segments' };
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      return { ok: false, reason: 'traversal_segment_rejected' };
    }
    if (seg.toLowerCase() === '.git') {
      return { ok: false, reason: 'git_internal_rejected' };
    }
  }

  const rootCanon = resolveCanonicalWorkspace(wsReal);
  if (!rootCanon) return { ok: false, reason: 'invalid_workspace_root' };
  const rootReal = rootCanon.realPath;
  const rootPrefix = process.platform === 'win32'
    ? (rootReal.toLowerCase() + '\\')
    : (rootReal + '/');

  let cursor = rootReal;
  let deepestExistingParent = rootReal;
  for (let i = 0; i < segments.length; i++) {
    cursor = path.join(cursor, segments[i]);
    let lst = null;
    try {
      lst = fs.lstatSync(cursor);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        continue;
      }
      return { ok: false, reason: 'lstat_error' };
    }
    // Reject BOTH symlinks AND Windows NTFS directory junctions!
    if (lst.isSymbolicLink()) {
      return { ok: false, reason: 'symlink_or_junction_rejected' };
    }
    if (i < segments.length - 1) {
      if (!lst.isDirectory()) {
        return { ok: false, reason: 'parent_not_directory' };
      }
      deepestExistingParent = cursor;
    } else if (!lst.isFile()) {
      return { ok: false, reason: 'target_not_regular_file' };
    }
  }

  try {
    const parentReal = fs.realpathSync.native
      ? fs.realpathSync.native(deepestExistingParent)
      : fs.realpathSync(deepestExistingParent);
    const cmpParent = process.platform === 'win32' ? parentReal.toLowerCase() : parentReal;
    const cmpRoot = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal;
    if (cmpParent !== cmpRoot && !cmpParent.startsWith(rootPrefix)) {
      return { ok: false, reason: 'realpath_escaped_workspace' };
    }
  } catch (_) {
    return { ok: false, reason: 'parent_realpath_failed' };
  }

  const fullTarget = path.join(rootReal, ...segments);
  const cmpTarget = process.platform === 'win32' ? fullTarget.toLowerCase() : fullTarget;
  if (!cmpTarget.startsWith(rootPrefix)) {
    return { ok: false, reason: 'target_escaped_workspace' };
  }

  return { ok: true, fullPath: fullTarget, relPosix: segments.join('/') };
}

function inspectCurrentDiskFileHash(fullPath) {
  try {
    const lst = fs.lstatSync(fullPath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return { exists: true, invalidType: true, sha256: '' };
    }
    const buf = fs.readFileSync(fullPath);
    return { exists: true, invalidType: false, sha256: sha256BufferHex(buf) };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { exists: false, invalidType: false, sha256: '' };
    }
    return { exists: true, invalidType: true, sha256: '' };
  }
}

async function readCheckpointFileBufferLocked(cfgDir, cp, cf, which, opts = {}) {
  if (cp.vcs === 'shadow') {
    const oid = which === 'before' ? cf.beforeOid : cf.afterOid;
    if (!oid || /^0+$/.test(oid)) return { ok: false, failureReason: 'missing_blob_oid' };
    const shadowGitDir = getShadowGitDir(cfgDir, cp.wsHash);
    const res = await runGitWithStallWatchdog(['cat-file', 'blob', oid], {
      shadowGitDir,
      workTree: cp.wsPath,
      stallTimeoutMs: opts.stallTimeoutMs,
      gitBinary: opts.gitBinary,
      binaryOutput: true
    });
    if (!res.ok) return { ok: false, failureReason: res.failureReason || 'cat_file_failed' };
    return { ok: true, buffer: res.stdout };
  }
  const snapName = which === 'before' ? (cf.beforeSnapName || cp.beforeSnapName) : (cf.afterSnapName || cp.afterSnapName);
  const sha = which === 'before' ? cf.beforeSha256 : cf.afterSha256;
  const blobPath = path.join(getFsShadowRoot(cfgDir, cp.wsHash), snapName, 'blobs', sha);
  if (!fs.existsSync(blobPath)) return { ok: false, failureReason: 'fs_blob_missing' };
  return { ok: true, buffer: fs.readFileSync(blobPath) };
}

async function checkDirExistedInGitTreeLocked(shadowGitDir, workTree, treeOid, relDirPosix, opts = {}) {
  if (!relDirPosix) return true;
  const res = await runGitWithStallWatchdog(['ls-tree', '-d', treeOid, '--', relDirPosix], {
    shadowGitDir,
    workTree,
    stallTimeoutMs: opts.stallTimeoutMs,
    gitBinary: opts.gitBinary
  });
  return Boolean(res.ok && String(res.stdout || '').trim().length > 0);
}

function checkDirExistedInFsManifest(cfgDir, wsHash, snapName, relDirPosix) {
  if (!relDirPosix) return true;
  const man = readJsonSafe(path.join(getFsShadowRoot(cfgDir, wsHash), snapName, 'manifest.json'));
  if (!man || !man.files) return false;
  const prefix = `${relDirPosix}/`;
  return Object.keys(man.files).some((k) => k.startsWith(prefix));
}

async function removeEmptyCreatedParentsLocked(cfgDir, cp, wsReal, relFilePosix, whichBase, opts = {}) {
  const parts = relFilePosix.split('/');
  parts.pop();
  while (parts.length > 0) {
    const relDir = parts.join('/');
    const absDir = path.join(wsReal, ...parts);
    const v = validateSafeWorkspaceRelPath(wsReal, `${relDir}/__probe__`);
    if (!v.ok) break;
    let entries = null;
    try {
      if (!fs.existsSync(absDir)) {
        parts.pop();
        continue;
      }
      const lst = fs.lstatSync(absDir);
      if (!lst.isDirectory() || lst.isSymbolicLink()) break;
      entries = fs.readdirSync(absDir);
    } catch (_) {
      break;
    }
    if (!entries || entries.length > 0) break;

    let existedInBase = false;
    if (cp.vcs === 'shadow') {
      const baseTree = whichBase === 'before' ? cp.beforeTree : cp.afterTree;
      existedInBase = await checkDirExistedInGitTreeLocked(
        getShadowGitDir(cfgDir, cp.wsHash),
        wsReal,
        baseTree,
        relDir,
        opts
      );
    } else {
      const baseSnap = whichBase === 'before' ? cp.beforeSnapName : cp.afterSnapName;
      existedInBase = checkDirExistedInFsManifest(cfgDir, cp.wsHash, baseSnap, relDir);
    }
    if (existedInBase) break;
    try {
      fs.rmdirSync(absDir);
    } catch (_) {
      break;
    }
    parts.pop();
  }
}

function buildUndoSystemNote(restoredFiles) {
  const list = Array.isArray(restoredFiles) && restoredFiles.length > 0
    ? restoredFiles.slice(0, 20).join(', ')
    : 'workspace files';
  return `[System: the user rolled back your previous step from the phone. Files restored to their pre-step state: ${list}. Do not re-apply these changes unless asked.]`;
}

function getUndoNotesPath(cfgDir) {
  return path.join(getCheckpointsDir(cfgDir), 'undo-notes.json');
}

function recordPendingUndoNote(cfgDir, { checkpointId, sessionId, wsHash, restoredFiles, note }) {
  try {
    const file = getUndoNotesPath(cfgDir);
    const cur = readJsonSafe(file) || { items: [] };
    const items = Array.isArray(cur.items) ? cur.items : [];
    const filtered = items.filter((x) => x && x.checkpointId !== checkpointId && (Date.now() - Number(x.createdAt || 0)) < CHECKPOINT_TTL_MS);
    filtered.push({
      checkpointId,
      sessionId: String(sessionId || ''),
      wsHash: String(wsHash || ''),
      restoredFiles: Array.isArray(restoredFiles) ? restoredFiles.slice(0, 30) : [],
      note: String(note || buildUndoSystemNote(restoredFiles)),
      createdAt: Date.now()
    });
    writeJsonAtomicSync(file, { items: filtered.slice(-30) });
  } catch (_) {}
}

function clearPendingUndoNoteByCheckpoint(cfgDir, checkpointId) {
  try {
    const file = getUndoNotesPath(cfgDir);
    const cur = readJsonSafe(file);
    if (!cur || !Array.isArray(cur.items)) return;
    const next = cur.items.filter((x) => x && x.checkpointId !== checkpointId);
    writeJsonAtomicSync(file, { items: next });
  } catch (_) {}
}

function consumePendingUndoNote(cfgDir, { sessionId = '', ws = '' } = {}) {
  try {
    if (!cfgDir) return '';
    const file = getUndoNotesPath(cfgDir);
    const cur = readJsonSafe(file);
    if (!cur || !Array.isArray(cur.items) || cur.items.length === 0) return '';
    const canon = ws ? resolveCanonicalWorkspace(ws) : null;
    const wsHash = canon ? canon.wsHash : '';
    const cleanSess = String(sessionId || '').trim();
    const now = Date.now();

    let matchIdx = -1;
    for (let i = cur.items.length - 1; i >= 0; i--) {
      const it = cur.items[i];
      if (!it || (now - Number(it.createdAt || 0)) > CHECKPOINT_TTL_MS) continue;
      if (cleanSess && it.sessionId && it.sessionId === cleanSess) {
        matchIdx = i;
        break;
      }
      if (wsHash && it.wsHash && it.wsHash === wsHash) {
        matchIdx = i;
        break;
      }
    }
    if (matchIdx < 0) return '';
    const chosen = cur.items[matchIdx];
    const remaining = cur.items.filter((_, idx) => idx !== matchIdx);
    writeJsonAtomicSync(file, { items: remaining });
    return String(chosen.note || '');
  } catch (_) {
    return '';
  }
}

function recordScenario9RollbackInboxEntry(cfgDir, restoredFiles, now = Date.now()) {
  if (!cfgDir || !phoneInbox || typeof phoneInbox.appendClaimedItems !== 'function') return;
  try {
    const d = new Date(now);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const listStr = Array.isArray(restoredFiles) && restoredFiles.length > 0
      ? restoredFiles.slice(0, 12).join(', ')
      : 'workspace files';
    const syntheticQid = now * 1000 + Math.floor(Math.random() * 900) + 100;
    phoneInbox.appendClaimedItems(
      cfgDir,
      [{
        queueId: syntheticQid,
        sentAt: now,
        claimedAt: now,
        text: `Step rolled back from phone at ${hh}:${mm}: ${listStr}`,
        decryptError: false,
        alreadyExecutedInBackground: true,
        bgStatus: 'done'
      }],
      {
        claimedEnv: 'phone_undo',
        claimedEnvLabel: 'Phone Remote',
        alreadyExecutedInBackground: true,
        bgStatus: 'done',
        now
      }
    );
  } catch (_) {}
}

function hasActiveWorkspaceRunner(cfgDir, wsReal, now = Date.now()) {
  try {
    const f = path.join(cfgDir, 'runner-active.json');
    if (!fs.existsSync(f)) return false;
    const parsed = readJsonSafe(f);
    if (!parsed || Number(parsed.expiresAt) <= now || !isPidAliveLocal(Number(parsed.pid))) return false;
    if (!parsed.cwd) return true;
    const c1 = resolveCanonicalWorkspace(parsed.cwd);
    const c2 = resolveCanonicalWorkspace(wsReal);
    return Boolean(c1 && c2 && c1.wsHash === c2.wsHash);
  } catch (_) {
    return false;
  }
}

async function undoStep(cfgDir, checkpointId, opts = {}) {
  if (!cfgDir || !checkpointId) {
    return { ok: false, code: 'CHECKPOINT_NOT_FOUND', message: 'Checkpoint ID is missing.' };
  }
  const cpFile = getCheckpointFilePath(cfgDir, checkpointId);
  const cp = readJsonSafe(cpFile);
  if (!cp || cp.status !== 'ready') {
    return { ok: false, code: 'CHECKPOINT_NOT_FOUND', message: 'Checkpoint not found or incomplete.' };
  }
  const now = Date.now();
  if ((now - Number(cp.createdAt || 0)) > CHECKPOINT_TTL_MS) {
    return { ok: false, code: 'CHECKPOINT_EXPIRED', message: 'Checkpoint expired (>72h).' };
  }
  const canon = resolveCanonicalWorkspace(cp.wsPath);
  if (!canon || canon.wsHash !== cp.wsHash) {
    return { ok: false, code: 'WORKSPACE_MISSING', message: 'Workspace folder is no longer available.' };
  }

  const lock = acquireShadowWorkspaceLock(cfgDir, canon.wsHash, { waitMs: 3500 });
  if (!lock.acquired) {
    return { ok: false, code: 'AGENT_BUSY', message: 'Agent is currently working in this workspace.' };
  }

  try {
    if (Number(opts.simulateUndoDelayMs) > 0) {
      await new Promise((r) => setTimeout(r, Number(opts.simulateUndoDelayMs)));
    }
    if (hasActiveWorkspaceRunner(cfgDir, canon.realPath, now)) {
      return { ok: false, code: 'AGENT_BUSY', message: 'Agent is currently running a task in this workspace.' };
    }

    let meta = null;
    withTurnsMetaLock(cfgDir, canon.wsHash, () => {
      meta = readTurnsMetaUnlocked(cfgDir, canon.wsHash, canon.realPath);
      pruneDeadActiveTurnsInPlace(meta, now);
    });
    if (Object.keys(meta.activeTurns).length > 0) {
      return { ok: false, code: 'AGENT_BUSY', message: 'Agent is currently working in this workspace.' };
    }
    if (meta.latestCheckpointId !== checkpointId) {
      return { ok: false, code: 'NOT_LATEST_STEP', message: 'Only the latest completed step in this folder can be rolled back.' };
    }
    if (cp.undoPartial) {
      return { ok: false, code: 'UNDO_PARTIAL', message: 'Rollback unavailable: files changed before initial snapshot completed.' };
    }
    if (cp.mixedTurn) {
      return { ok: false, code: 'MIXED_TURN', message: 'Rollback unavailable: overlapping agent turns modified this workspace.' };
    }

    const files = Array.isArray(cp.allChangedFiles) ? cp.allChangedFiles : [];
    if (files.length === 0) {
      return { ok: false, code: 'NO_CHANGES', message: 'No file changes recorded in this step.' };
    }

    const validatedTargets = [];
    const unsafeFiles = [];
    for (const cf of files) {
      const check = validateSafeWorkspaceRelPath(canon.realPath, cf.path);
      if (!check.ok) unsafeFiles.push({ path: cf.path, reason: check.reason });
      else validatedTargets.push({ cf, fullPath: check.fullPath, relPosix: check.relPosix });
    }
    if (unsafeFiles.length > 0) {
      return { ok: false, code: 'UNSAFE_PATH', unsafeFiles, message: 'Rollback refused due to unsafe path or symlink/junction.' };
    }

    let allMatchBefore = true;
    const conflictFiles = [];
    for (const item of validatedTargets) {
      const { cf, fullPath, relPosix } = item;
      const cur = inspectCurrentDiskFileHash(fullPath);

      const matchesBefore = cf.status === 'A'
        ? !cur.exists
        : (cur.exists && !cur.invalidType && cur.sha256 === cf.beforeSha256);
      if (!matchesBefore) allMatchBefore = false;

      const matchesAfter = cf.status === 'D'
        ? !cur.exists
        : (cur.exists && !cur.invalidType && cur.sha256 === cf.afterSha256);
      if (!matchesAfter) {
        conflictFiles.push(relPosix);
      }
    }

    const restoredPaths = validatedTargets.map((x) => x.relPosix);
    const systemNote = buildUndoSystemNote(restoredPaths);

    if (allMatchBefore) {
      return {
        ok: true,
        alreadyUndone: true,
        checkpointId,
        restoredFiles: restoredPaths,
        agentPromptNote: systemNote
      };
    }

    if (conflictFiles.length > 0) {
      return {
        ok: false,
        code: 'CONFLICT_MANUAL_EDIT',
        conflictFiles,
        message: 'You already edited these files on PC -- rollback cancelled.'
      };
    }

    // Pre-load all needed `before` buffers BEFORE mutating any file on disk
    const restoreBuffers = new Map();
    for (const item of validatedTargets) {
      if (item.cf.status === 'M' || item.cf.status === 'D') {
        const bRes = await readCheckpointFileBufferLocked(cfgDir, cp, item.cf, 'before', opts);
        if (!bRes.ok) {
          return { ok: false, code: 'SNAPSHOT_READ_FAILED', message: `Could not read snapshot blob (${bRes.failureReason}).` };
        }
        restoreBuffers.set(item.relPosix, bRes.buffer);
      }
    }

    for (const item of validatedTargets) {
      const { cf, fullPath, relPosix } = item;
      const recheck = validateSafeWorkspaceRelPath(canon.realPath, relPosix);
      if (!recheck.ok) {
        return { ok: false, code: 'UNSAFE_PATH', unsafeFiles: [{ path: relPosix, reason: recheck.reason }] };
      }
      if (cf.status === 'A') {
        unlinkWithRetrySync(fullPath);
        await removeEmptyCreatedParentsLocked(cfgDir, cp, canon.realPath, relPosix, 'before', opts);
      } else {
        writeBufferAtomicSync(fullPath, restoreBuffers.get(relPosix));
      }
    }

    if (cp.vcs === 'shadow' && restoredPaths.length > 0) {
      const shadowGitDir = getShadowGitDir(cfgDir, canon.wsHash);
      for (let i = 0; i < restoredPaths.length; i += 40) {
        const slice = restoredPaths.slice(i, i + 40);
        await runGitWithStallWatchdog(['add', '-A', '--', ...slice], {
          shadowGitDir,
          workTree: canon.realPath,
          stallTimeoutMs: opts.stallTimeoutMs,
          gitBinary: opts.gitBinary
        });
      }
    }

    const undoneNow = Date.now();
    cp.undoneAt = undoneNow;
    cp.redoAvailable = true;
    cp.redoExpiresAt = Number(cp.createdAt || undoneNow) + CHECKPOINT_TTL_MS;
    writeJsonAtomicSync(cpFile, cp);

    if (!opts.agentWaitingInStop) {
      recordPendingUndoNote(cfgDir, {
        checkpointId,
        sessionId: cp.sessionId,
        wsHash: canon.wsHash,
        restoredFiles: restoredPaths,
        note: systemNote
      });
    }
    if (opts.recordInboxNotice !== false) {
      recordScenario9RollbackInboxEntry(cfgDir, restoredPaths, undoneNow);
    }

    return {
      ok: true,
      alreadyUndone: false,
      checkpointId,
      restoredFiles: restoredPaths,
      redoAvailable: true,
      agentPromptNote: systemNote
    };
  } finally {
    lock.release();
  }
}

async function redoStep(cfgDir, checkpointId, opts = {}) {
  if (!cfgDir || !checkpointId) {
    return { ok: false, code: 'CHECKPOINT_NOT_FOUND', message: 'Checkpoint ID is missing.' };
  }
  const cpFile = getCheckpointFilePath(cfgDir, checkpointId);
  const cp = readJsonSafe(cpFile);
  if (!cp || cp.status !== 'ready') {
    return { ok: false, code: 'CHECKPOINT_NOT_FOUND', message: 'Checkpoint not found.' };
  }
  const now = Date.now();
  const redoExpiresAt = Number(cp.redoExpiresAt || (Number(cp.createdAt || 0) + CHECKPOINT_TTL_MS));
  if (now > redoExpiresAt) {
    return { ok: false, code: 'REDO_EXPIRED', message: 'Redo window expired (>72h).' };
  }
  const canon = resolveCanonicalWorkspace(cp.wsPath);
  if (!canon || canon.wsHash !== cp.wsHash) {
    return { ok: false, code: 'WORKSPACE_MISSING', message: 'Workspace folder is no longer available.' };
  }

  const lock = acquireShadowWorkspaceLock(cfgDir, canon.wsHash, { waitMs: 3500 });
  if (!lock.acquired) {
    return { ok: false, code: 'AGENT_BUSY', message: 'Agent is currently working in this workspace.' };
  }

  try {
    if (Number(opts.simulateUndoDelayMs) > 0) {
      await new Promise((r) => setTimeout(r, Number(opts.simulateUndoDelayMs)));
    }
    if (hasActiveWorkspaceRunner(cfgDir, canon.realPath, now)) {
      return { ok: false, code: 'AGENT_BUSY', message: 'Agent is currently running a task in this workspace.' };
    }
    let meta = null;
    withTurnsMetaLock(cfgDir, canon.wsHash, () => {
      meta = readTurnsMetaUnlocked(cfgDir, canon.wsHash, canon.realPath);
      pruneDeadActiveTurnsInPlace(meta, now);
    });
    if (Object.keys(meta.activeTurns).length > 0) {
      return { ok: false, code: 'AGENT_BUSY', message: 'Agent is currently working in this workspace.' };
    }
    if (meta.latestCheckpointId !== checkpointId || cp.redoInvalidatedByTurn) {
      return { ok: false, code: 'REDO_EXPIRED_NEW_TURN', message: 'Redo is no longer available after starting a new turn.' };
    }

    const files = Array.isArray(cp.allChangedFiles) ? cp.allChangedFiles : [];
    const validatedTargets = [];
    for (const cf of files) {
      const check = validateSafeWorkspaceRelPath(canon.realPath, cf.path);
      if (!check.ok) {
        return { ok: false, code: 'UNSAFE_PATH', unsafeFiles: [{ path: cf.path, reason: check.reason }] };
      }
      validatedTargets.push({ cf, fullPath: check.fullPath, relPosix: check.relPosix });
    }

    let allMatchAfter = true;
    const conflictFiles = [];
    for (const item of validatedTargets) {
      const { cf, fullPath, relPosix } = item;
      const cur = inspectCurrentDiskFileHash(fullPath);

      const matchesAfter = cf.status === 'D'
        ? !cur.exists
        : (cur.exists && !cur.invalidType && cur.sha256 === cf.afterSha256);
      if (!matchesAfter) allMatchAfter = false;

      const matchesBefore = cf.status === 'A'
        ? !cur.exists
        : (cur.exists && !cur.invalidType && cur.sha256 === cf.beforeSha256);
      if (!matchesBefore) {
        conflictFiles.push(relPosix);
      }
    }

    const restoredPaths = validatedTargets.map((x) => x.relPosix);
    if (allMatchAfter && Number(cp.redoneAt) >= Number(cp.undoneAt) && Number(cp.redoneAt) > 0) {
      return { ok: true, alreadyRedone: true, checkpointId, restoredFiles: restoredPaths };
    }

    if (!cp.redoAvailable || Number(cp.undoneAt) <= 0) {
      return { ok: false, code: 'REDO_NOT_AVAILABLE', message: 'Step has not been rolled back.' };
    }

    if (conflictFiles.length > 0) {
      return {
        ok: false,
        code: 'CONFLICT_MANUAL_EDIT',
        conflictFiles,
        message: 'Files were edited on PC after rollback -- redo cancelled.'
      };
    }

    const afterBuffers = new Map();
    for (const item of validatedTargets) {
      if (item.cf.status === 'A' || item.cf.status === 'M') {
        const aRes = await readCheckpointFileBufferLocked(cfgDir, cp, item.cf, 'after', opts);
        if (!aRes.ok) {
          return { ok: false, code: 'SNAPSHOT_READ_FAILED', message: `Could not read after snapshot (${aRes.failureReason}).` };
        }
        afterBuffers.set(item.relPosix, aRes.buffer);
      }
    }

    for (const item of validatedTargets) {
      const { cf, fullPath, relPosix } = item;
      const recheck = validateSafeWorkspaceRelPath(canon.realPath, relPosix);
      if (!recheck.ok) {
        return { ok: false, code: 'UNSAFE_PATH', unsafeFiles: [{ path: relPosix, reason: recheck.reason }] };
      }
      if (cf.status === 'D') {
        unlinkWithRetrySync(fullPath);
        await removeEmptyCreatedParentsLocked(cfgDir, cp, canon.realPath, relPosix, 'after', opts);
      } else {
        writeBufferAtomicSync(fullPath, afterBuffers.get(relPosix));
      }
    }

    if (cp.vcs === 'shadow' && restoredPaths.length > 0) {
      const shadowGitDir = getShadowGitDir(cfgDir, canon.wsHash);
      for (let i = 0; i < restoredPaths.length; i += 40) {
        const slice = restoredPaths.slice(i, i + 40);
        await runGitWithStallWatchdog(['add', '-A', '--', ...slice], {
          shadowGitDir,
          workTree: canon.realPath,
          stallTimeoutMs: opts.stallTimeoutMs,
          gitBinary: opts.gitBinary
        });
      }
    }

    cp.undoneAt = 0;
    cp.redoneAt = Date.now();
    cp.redoAvailable = false;
    writeJsonAtomicSync(cpFile, cp);
    clearPendingUndoNoteByCheckpoint(cfgDir, checkpointId);

    return {
      ok: true,
      alreadyRedone: false,
      checkpointId,
      restoredFiles: restoredPaths
    };
  } finally {
    lock.release();
  }
}

function computeDirSizeBytes(dirPath) {
  let total = 0;
  if (!fs.existsSync(dirPath)) return 0;
  const walk = (d) => {
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (_) { return; }
    for (const ent of entries) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) {
        try { total += Number(fs.statSync(full).size) || 0; } catch (_) {}
      }
    }
  };
  walk(dirPath);
  return total;
}

async function pruneCheckpointsUnlocked(cfgDir, wsHash, wsRealPath, opts = {}) {
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const maxCount = Math.max(1, Number(opts.maxCheckpoints) || MAX_CHECKPOINTS_PER_WS);
  const ttlMs = Math.max(1000, Number(opts.ttlMs) || CHECKPOINT_TTL_MS);
  const maxShadowBytes = Math.max(1024 * 1024, Number(opts.maxShadowBytes) || DEFAULT_MAX_SHADOW_BYTES);
  const shadowGitDir = getShadowGitDir(cfgDir, wsHash);
  const fsRoot = getFsShadowRoot(cfgDir, wsHash);

  let toRemoveIds = [];
  let shouldRunGc = false;
  withTurnsMetaLock(cfgDir, wsHash, () => {
    const meta = readTurnsMetaUnlocked(cfgDir, wsHash, wsRealPath);
    const validIds = [];
    for (const id of meta.checkpoints) {
      const cp = readJsonSafe(getCheckpointFilePath(cfgDir, id));
      if (!cp || (now - Number(cp.createdAt || 0)) > ttlMs) {
        toRemoveIds.push(id);
      } else {
        validIds.push(id);
      }
    }
    while (validIds.length > maxCount) {
      toRemoveIds.push(validIds.shift());
    }
    meta.checkpoints = validIds;
    if (meta.latestCheckpointId && !validIds.includes(meta.latestCheckpointId)) {
      meta.latestCheckpointId = validIds.length > 0 ? validIds[validIds.length - 1] : '';
    }
    if ((now - Number(meta.lastGcAt || 0)) >= SHADOW_GC_INTERVAL_MS) {
      shouldRunGc = true;
      meta.lastGcAt = now;
    }
    writeJsonAtomicSync(getTurnsMetaPath(cfgDir, wsHash), meta);
  });

  for (const id of toRemoveIds) {
    const cpPath = getCheckpointFilePath(cfgDir, id);
    try { if (fs.existsSync(cpPath)) fs.unlinkSync(cpPath); } catch (_) {}
    if (fs.existsSync(shadowGitDir)) {
      await runGitWithStallWatchdog(['update-ref', '-d', `refs/cp/${id}-before`], {
        shadowGitDir, workTree: wsRealPath, stallTimeoutMs: 10000, gitBinary: opts.gitBinary
      });
      await runGitWithStallWatchdog(['update-ref', '-d', `refs/cp/${id}-after`], {
        shadowGitDir, workTree: wsRealPath, stallTimeoutMs: 10000, gitBinary: opts.gitBinary
      });
    }
    if (fs.existsSync(fsRoot)) {
      for (const sub of [`${id}-before`, `${id}-after`]) {
        try { fs.rmSync(path.join(fsRoot, sub), { recursive: true, force: true }); } catch (_) {}
      }
    }
  }

  let recreatedShadow = false;
  if (fs.existsSync(shadowGitDir)) {
    const curBytes = computeDirSizeBytes(shadowGitDir);
    if (curBytes > maxShadowBytes) {
      try { fs.rmSync(shadowGitDir, { recursive: true, force: true }); } catch (_) {}
      if (wsRealPath && fs.existsSync(wsRealPath)) {
        await ensureShadowRepoInitializedLocked(shadowGitDir, wsRealPath, opts);
      }
      recreatedShadow = true;
    } else if (shouldRunGc && opts.allowGc === true) {
      await runGitWithStallWatchdog(['gc', '--prune=now', '--quiet'], {
        shadowGitDir, workTree: wsRealPath || '', stallTimeoutMs: 60000, gitBinary: opts.gitBinary
      });
    }
  }

  return { ok: true, prunedCount: toRemoveIds.length, recreatedShadow };
}

async function pruneCheckpoints(cfgDir, opts = {}) {
  if (!cfgDir) return { ok: false, prunedCount: 0 };
  const cpDir = getCheckpointsDir(cfgDir);
  if (!fs.existsSync(cpDir)) return { ok: true, prunedCount: 0 };
  let totalPruned = 0;
  let recreatedAny = false;
  const allFiles = fs.readdirSync(cpDir);
  const nowPrune = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  for (const auxName of allFiles) {
    if (/^(?:pending-sid|seal-bg-polled)-[A-Za-z0-9_-]+\.json$/.test(auxName)) {
      const auxFull = path.join(cpDir, auxName);
      try {
        const st = fs.statSync(auxFull);
        if ((nowPrune - st.mtimeMs) > 3600000) fs.unlinkSync(auxFull);
      } catch (_) {}
    } else if (/^dev-ports-[0-9a-f]{16}\.json$/.test(auxName)) {
      const auxFull = path.join(cpDir, auxName);
      try {
        const st = fs.statSync(auxFull);
        if ((nowPrune - st.mtimeMs) > 86400000) fs.unlinkSync(auxFull);
      } catch (_) {}
    }
  }
  const files = allFiles.filter((f) => /^turns-[0-9a-f]{16}\.json$/.test(f));
  for (const fname of files) {
    const meta = readJsonSafe(path.join(cpDir, fname));
    if (!meta || !meta.wsHash) continue;
    const lock = acquireShadowWorkspaceLock(cfgDir, meta.wsHash, { waitMs: 2500 });
    if (!lock.acquired) continue;
    try {
      const r = await pruneCheckpointsUnlocked(cfgDir, meta.wsHash, meta.wsPath || '', Object.assign({ allowGc: true }, opts));
      totalPruned += r.prunedCount;
      if (r.recreatedShadow) recreatedAny = true;
    } finally {
      lock.release();
    }
  }
  return { ok: true, prunedCount: totalPruned, recreatedShadow: recreatedAny };
}

// ---------------------------------------------------------------------------
// Isolated E2EE sequence streams for `seal` and `rpc` (preserves ext=8, hook=3)
// ---------------------------------------------------------------------------
function nextIsolatedStreamSeq(cfgDir, streamName, nowMs = Date.now()) {
  const seqFile = path.join(cfgDir, `seq-out-${streamName}.json`);
  const lockFile = path.join(cfgDir, `seq-out-${streamName}.lock`);
  const lock = acquireLockCompat(lockFile, { staleMs: 5000, timeoutMs: 1200 });
  if (!lock.acquired) {
    throw lock.error || Object.assign(new Error(`Lock timeout: seq-out-${streamName}`), { code: 'LOCK_TIMEOUT' });
  }
  try {
    const parsed = readJsonSafe(seqFile) || {};
    const cur = Number(parsed.seq) || 0;
    const next = Math.max(Number(nowMs) || Date.now(), cur + 1);
    writeJsonAtomicSync(seqFile, { seq: next, updatedAt: Date.now() });
    return next;
  } finally {
    lock.release();
  }
}

function resolveTrustedRelayUrl(rawUrl) {
  const clean = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!clean || clean === DEFAULT_RELAY_URL) return DEFAULT_RELAY_URL;
  if (/^http:\/\/(?:127\.0\.0\.1|localhost):\d{2,5}$/.test(clean)) return clean;
  return null;
}

function postJsonNative(urlStr, pcToken, bodyObj, timeoutMs = 4500) {
  return new Promise((resolve) => {
    let settled = false;
    let req = null;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => {
      if (req) { try { req.destroy(); } catch (_) {} }
      finish({ ok: false, status: 0, data: null });
    }, Math.max(200, timeoutMs));
    if (timer && typeof timer.unref === 'function') timer.unref();

    try {
      const u = new URL(urlStr);
      const mod = u.protocol === 'https:' ? https : http;
      const bodyStr = JSON.stringify(bodyObj);
      req = mod.request({
        hostname: u.hostname,
        port: u.port || (mod === https ? 443 : 80),
        path: u.pathname + u.search,
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${pcToken}`,
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(bodyStr, 'utf8'))
        }
      }, (res) => {
        const status = Number(res.statusCode) || 0;
        const chunks = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))));
        res.on('end', () => {
          let data = null;
          try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) {}
          finish({ ok: status >= 200 && status < 300, status, data });
        });
        res.on('error', () => finish({ ok: false, status, data: null }));
      });
      req.on('error', () => finish({ ok: false, status: 0, data: null }));
      req.write(bodyStr);
      req.end();
    } catch (_) {
      finish({ ok: false, status: 0, data: null });
    }
  });
}

async function encryptStepDiffBlob(cfg, checkpointId, payload) {
  if (!e2ee || typeof e2ee.encryptBlob !== 'function') {
    throw new Error('e2ee.encryptBlob is unavailable');
  }
  return e2ee.encryptBlob(
    cfg.e2eeKey,
    {
      checkpointId,
      diffMeta: payload.diffMeta,
      diffText: payload.diffText || '',
      truncated: Boolean(payload.truncated),
      createdAt: Date.now()
    },
    {
      deviceId: cfg.deviceId,
      blobId: checkpointId,
      purpose: 'step_diff'
    }
  );
}

async function uploadStepBlobBestEffort(cfgDir, cfg, rawRelayUrl, sealData) {
  try {
    if (!cfg || !cfg.pcToken || !cfg.deviceId || !cfg.e2eeKey || !sealData || !sealData.checkpointId) {
      return { ok: false };
    }
    const relayUrl = resolveTrustedRelayUrl(rawRelayUrl || cfg.relayUrl);
    if (!relayUrl) return { ok: false };
    const blobEnv = await encryptStepDiffBlob(cfg, sealData.checkpointId, sealData);
    const ctStr = JSON.stringify(blobEnv);
    const res = await postJsonNative(
      `${relayUrl}/v2/pc/step-blob`,
      cfg.pcToken,
      { blobId: sealData.checkpointId, ct: ctStr },
      4500
    );
    return { ok: res.ok, status: res.status, blobEnvelope: blobEnv };
  } catch (_) {
    return { ok: false };
  }
}

async function sendCatchUpCardPatchBestEffort(cfgDir, cfg, rawRelayUrl, sid, patchPayload) {
  try {
    if (!cfgDir || !cfg || !cfg.pcToken || !cfg.deviceId || !cfg.e2eeKey || !sid) {
      return { ok: false };
    }
    const relayUrl = resolveTrustedRelayUrl(rawRelayUrl || cfg.relayUrl);
    if (!relayUrl) return { ok: false };
    const seq = nextIsolatedStreamSeq(cfgDir, 'seal');
    const payloadWithSid = Object.assign({}, patchPayload || {}, { sid: String(sid) });
    const patchEnvelope = await e2ee.encryptJson(cfg.e2eeKey, payloadWithSid, {
      deviceId: cfg.deviceId,
      direction: 'pc2phone',
      seq,
      senderId: 'seal'
    });
    return postJsonNative(
      `${relayUrl}/v2/pc/card-patch`,
      cfg.pcToken,
      { sid, patchEnvelope },
      4500
    );
  } catch (_) {
    return { ok: false };
  }
}

// ---------------------------------------------------------------------------
// Unified Idempotent Step & Policy RPC Handler (`pc_rpc`)
// ---------------------------------------------------------------------------
function isStepRpcAction(rawAction) {
  return STEP_RPC_ACTIONS.has(String(rawAction || '').trim().toLowerCase());
}

function getRpcDedupPath(cfgDir) {
  return path.join(getCheckpointsDir(cfgDir), 'rpc-dedup.json');
}

function getRpcDedupLockPath(cfgDir) {
  return path.join(getCheckpointsDir(cfgDir), 'rpc-dedup.lock');
}

function loadPolicyGuardLazy() {
  for (const cand of ['./policy-guard', '../hooks/policy-guard']) {
    try { return require(cand); } catch (_) {}
  }
  return null;
}

function loadVisualSnapshotLazy() {
  for (const cand of ['./visual-snapshot', '../hooks/visual-snapshot']) {
    try { return require(cand); } catch (_) {}
  }
  return null;
}

const RPC_DEDUP_TTL_MS = 15 * 60 * 1000;
const RPC_IN_FLIGHT_MAX_MS = 15000;
const RPC_IN_FLIGHT_WAIT_MS = 6000;
const RPC_IN_FLIGHT_POLL_MS = 60;
const RPC_BLOB_MAX_SKEW_MS = 5 * 60 * 1000;

async function handleStepRpcCommand(cfgDir, cfg, cmdObj, opts = {}) {
  if (!cfgDir || !cmdObj || typeof cmdObj !== 'object') {
    return { ok: false, code: 'INVALID_RPC' };
  }
  const action = String(cmdObj.rpcAction || cmdObj.action || cmdObj.kind || cmdObj.taskKind || '').trim().toLowerCase();
  if (!STEP_RPC_ACTIONS.has(action)) {
    return { ok: false, code: 'UNSUPPORTED_RPC_ACTION', action };
  }
  const rpcId = String(cmdObj.rpcId || '').trim();
  let claimedInFlight = false;
  let waitForInFlight = false;

  if (rpcId) {
    const dedupLock = acquireLockCompat(getRpcDedupLockPath(cfgDir), { staleMs: 5000, timeoutMs: 1500 });
    if (dedupLock.acquired) {
      try {
        const now = Date.now();
        const dedup = readJsonSafe(getRpcDedupPath(cfgDir)) || {};
        const rec = dedup[rpcId];
        if (rec && rec.result && (now - Number(rec.ts || 0)) < RPC_DEDUP_TTL_MS) {
          return Object.assign({}, rec.result, { deduplicated: true });
        }
        if (
          rec &&
          rec.status === 'in_flight' &&
          (now - Number(rec.ts || 0)) < RPC_IN_FLIGHT_MAX_MS &&
          isPidAliveLocal(Number(rec.pid))
        ) {
          waitForInFlight = true;
        } else {
          const next = {};
          for (const [k, v] of Object.entries(dedup)) {
            if (v && (now - Number(v.ts || 0)) < RPC_DEDUP_TTL_MS) next[k] = v;
          }
          next[rpcId] = { status: 'in_flight', pid: process.pid, ts: now };
          writeJsonAtomicSync(getRpcDedupPath(cfgDir), next);
          claimedInFlight = true;
        }
      } finally {
        dedupLock.release();
      }
    }
  }

  if (waitForInFlight) {
    const waitDeadline = Date.now() + RPC_IN_FLIGHT_WAIT_MS;
    while (Date.now() <= waitDeadline) {
      await new Promise((r) => setTimeout(r, RPC_IN_FLIGHT_POLL_MS));
      const cur = readJsonSafe(getRpcDedupPath(cfgDir));
      const rec = cur && cur[rpcId];
      if (rec && rec.result) {
        return Object.assign({}, rec.result, { deduplicated: true });
      }
      if (!rec || (rec.status === 'in_flight' && !isPidAliveLocal(Number(rec.pid)))) {
        break;
      }
    }
    const afterWait = readJsonSafe(getRpcDedupPath(cfgDir));
    const recAfter = afterWait && afterWait[rpcId];
    if (recAfter && recAfter.result) {
      return Object.assign({}, recAfter.result, { deduplicated: true });
    }
    if (recAfter && recAfter.status === 'in_flight' && isPidAliveLocal(Number(recAfter.pid))) {
      return { ok: false, action, rpcId, code: 'RPC_IN_FLIGHT', deduplicated: true };
    }
  }

  let finalOut = null;
  try {
    let result = null;
    if (action === 'undo_step') {
      result = await undoStep(cfgDir, String(cmdObj.checkpointId || ''), {
        agentWaitingInStop: Boolean(opts.agentWaitingInStop),
        recordInboxNotice: opts.recordInboxNotice !== false,
        simulateUndoDelayMs: opts.simulateUndoDelayMs
      });
    } else if (action === 'redo_step') {
      result = await redoStep(cfgDir, String(cmdObj.checkpointId || ''), {});
    } else if (action === 'pull_step_diff') {
      const cpId = String(cmdObj.checkpointId || '').trim();
      const cp = readJsonSafe(getCheckpointFilePath(cfgDir, cpId));
      if (cp && cp.status === 'failed') {
        result = {
          ok: false,
          code: 'CHECKPOINT_FAILED',
          checkpointId: cpId,
          failureReason: cp.failureReason || 'capture_failed'
        };
      } else if (!cp || cp.status !== 'ready') {
        result = { ok: false, code: 'CHECKPOINT_NOT_FOUND', checkpointId: cpId };
      } else {
        const up = await uploadStepBlobBestEffort(cfgDir, cfg, opts.relayUrl || (cfg && cfg.relayUrl), cp);
        result = {
          ok: true,
          checkpointId: cpId,
          uploaded: Boolean(up.ok),
          diffMeta: cp.diffMeta,
          truncated: Boolean(cp.truncated)
        };
      }
    } else if (action === 'revert_env') {
      const pg = loadPolicyGuardLazy();
      result = pg && typeof pg.revertEnvBaseline === 'function'
        ? await pg.revertEnvBaseline(cfgDir, String(cmdObj.envSnapshotId || ''), { cfg })
        : { ok: false, code: 'POLICY_GUARD_UNAVAILABLE' };
    } else if (action === 'keep_env') {
      const pg = loadPolicyGuardLazy();
      result = pg && typeof pg.keepEnvBaseline === 'function'
        ? pg.keepEnvBaseline(cfgDir, String(cmdObj.envSnapshotId || ''))
        : { ok: false, code: 'POLICY_GUARD_UNAVAILABLE' };
    } else if (action === 'capture_visual_snapshot') {
      const vs = loadVisualSnapshotLazy();
      result = vs && typeof vs.startDetachedVisualSnapshot === 'function'
        ? vs.startDetachedVisualSnapshot(cfgDir, cfg, cmdObj, opts)
        : { ok: false, code: 'VISUAL_SNAPSHOT_UNAVAILABLE' };
    }

    finalOut = Object.assign({ action, rpcId }, result || { ok: false, code: 'UNKNOWN_ERROR' });
  } finally {
    if (rpcId) {
      const dedupLock = acquireLockCompat(getRpcDedupLockPath(cfgDir), { staleMs: 5000, timeoutMs: 1500 });
      if (dedupLock.acquired) {
        try {
          const now = Date.now();
          const dedup = readJsonSafe(getRpcDedupPath(cfgDir)) || {};
          const next = {};
          for (const [k, v] of Object.entries(dedup)) {
            if (v && (now - Number(v.ts || 0)) < RPC_DEDUP_TTL_MS) next[k] = v;
          }
          if (finalOut) {
            next[rpcId] = { status: 'done', pid: process.pid, ts: now, result: finalOut };
          } else if (claimedInFlight && next[rpcId] && next[rpcId].status === 'in_flight' && next[rpcId].pid === process.pid) {
            delete next[rpcId];
          }
          writeJsonAtomicSync(getRpcDedupPath(cfgDir), next);
        } finally {
          dedupLock.release();
        }
      }
    }
  }

  return finalOut;
}

async function handleIncomingPcRpcPacket(cfgDir, cfg, packet, opts = {}) {
  if (!cfgDir || !cfg || !cfg.e2eeKey || !cfg.deviceId || !packet || !packet.envelope) {
    return { ok: false, code: 'INVALID_PACKET' };
  }
  const outerRpcId = String(packet.rpcId || '').trim();
  let cmdObj = null;
  try {
    if (packet.envelope.kind === 'blob') {
      cmdObj = await e2ee.decryptBlob(cfg.e2eeKey, packet.envelope, {
        deviceId: cfg.deviceId,
        expectedBlobId: outerRpcId || packet.envelope.bid,
        expectedPurpose: 'pc_rpc'
      });
      const sentAtNum = Number(cmdObj && cmdObj.sentAt);
      if (!Number.isFinite(sentAtNum) || sentAtNum <= 0 || Math.abs(Date.now() - sentAtNum) > RPC_BLOB_MAX_SKEW_MS) {
        return { ok: false, code: 'RPC_EXPIRED' };
      }
    } else {
      cmdObj = await e2ee.decryptJson(cfg.e2eeKey, packet.envelope, {
        deviceId: cfg.deviceId,
        expectedDirection: 'phone2pc',
        expectedSenderId: packet.phoneId || undefined
      });
      const streamKey = `${cfg.deviceId}|${packet.envelope.dir || 'phone2pc'}|${packet.envelope.sid || ''}`;
      const seqNum = Number(packet.envelope.seq) || 0;
      const repLock = acquireLockCompat(getRpcDedupLockPath(cfgDir), { staleMs: 5000, timeoutMs: 1200 });
      if (repLock.acquired) {
        try {
          const repPath = path.join(getCheckpointsDir(cfgDir), 'rpc-replay.json');
          const repState = readJsonSafe(repPath) || {};
          const seenMap = (repState[streamKey] && typeof repState[streamKey] === 'object') ? repState[streamKey] : {};
          const EffectiveId = String((cmdObj && cmdObj.rpcId) || outerRpcId || '');
          if (seenMap[seqNum] && seenMap[seqNum] !== EffectiveId) {
            return { ok: false, code: 'REPLAY_DETECTED' };
          }
          seenMap[seqNum] = EffectiveId || 'seen';
          const keys = Object.keys(seenMap).map(Number).sort((a, b) => a - b);
          const trimmed = {};
          for (const k of keys.slice(-256)) trimmed[k] = seenMap[k];
          repState[streamKey] = trimmed;
          writeJsonAtomicSync(repPath, repState);
        } finally {
          repLock.release();
        }
      }
    }
  } catch (err) {
    return { ok: false, code: (err && err.code) || 'DECRYPT_FAILED' };
  }

  if (outerRpcId && cmdObj && !cmdObj.rpcId) {
    cmdObj.rpcId = outerRpcId;
  }

  const execRes = await handleStepRpcCommand(cfgDir, cfg, cmdObj, opts);
  const rpcId = String((cmdObj && cmdObj.rpcId) || outerRpcId || '');

  let respEnvelope = null;
  try {
    const seq = nextIsolatedStreamSeq(cfgDir, 'rpc');
    respEnvelope = await e2ee.encryptJson(cfg.e2eeKey, execRes, {
      deviceId: cfg.deviceId,
      direction: 'pc2phone',
      seq,
      senderId: 'rpc'
    });
  } catch (_) {}

  if (respEnvelope) {
    if (typeof opts.sendWsJson === 'function') {
      try {
        opts.sendWsJson({
          type: 'pc_rpc_result',
          rpcId,
          sid: opts.sid || packet.sid || '',
          resultEnvelope: respEnvelope
        });
      } catch (_) {}
    }
    const relayUrl = resolveTrustedRelayUrl(opts.relayUrl || cfg.relayUrl);
    if (relayUrl && cfg.pcToken && opts.postHttpResult !== false) {
      await postJsonNative(
        `${relayUrl}/v2/pc/rpc-result`,
        cfg.pcToken,
        { rpcId, sid: opts.sid || packet.sid || '', resultEnvelope: respEnvelope },
        3500
      );
    }
  }

  return Object.assign({}, execRes, { respEnvelope });
}

// ---------------------------------------------------------------------------
// CLI Entrypoint for Detached Background Workers (`capture` / `seal-bg`)
// ---------------------------------------------------------------------------
function parseCliFlag(argv, flagName) {
  const idx = argv.indexOf(flagName);
  if (idx >= 0 && idx + 1 < argv.length) return argv[idx + 1];
  return '';
}

function spawnDetachedPortProbePatch(cfgDir, wsPath, opts = {}) {
  if (!cfgDir || !wsPath || !opts.sid) return { ok: false };
  const prevCsv = Array.isArray(opts.knownPorts)
    ? opts.knownPorts.map((p) => Number(p && p.port) || Number(p) || 0).filter((n) => n > 0).sort((a, b) => a - b).join(',')
    : '';
  const args = [
    __filename,
    'probe-ports',
    '--cfg', String(cfgDir),
    '--ws', String(wsPath),
    '--sid', String(opts.sid),
    '--prev', prevCsv
  ];
  try {
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: Object.assign({}, process.env, {
        ELECTRON_RUN_AS_NODE: '1',
        ART_CONFIG_DIR: String(cfgDir)
      })
    });
    if (child && typeof child.unref === 'function') child.unref();
    return { ok: true, pid: child.pid || 0 };
  } catch (_) {
    return { ok: false };
  }
}

async function runCliMain() {
  const argv = process.argv.slice(2);
  const sub = argv[0] || '';
  const cfgDir = parseCliFlag(argv, '--cfg') || process.env.ART_CONFIG_DIR || '';
  const wsPath = parseCliFlag(argv, '--ws') || '';
  if (!cfgDir || !wsPath) return;

  if (sub === 'capture') {
    await captureBefore(cfgDir, wsPath, {
      turnId: parseCliFlag(argv, '--turn') || undefined,
      checkpointId: parseCliFlag(argv, '--cp') || undefined,
      sessionId: parseCliFlag(argv, '--session') || '',
      envName: parseCliFlag(argv, '--env') || '',
      turnStartedAt: Number(parseCliFlag(argv, '--started')) || Date.now()
    });
    const cfgCap = readJsonSafe(path.join(cfgDir, 'config.json'));
    if (cfgCap && cfgCap.pairedKnown !== false && cfgCap.pcToken && cfgCap.deviceId && cfgCap.e2eeKey) {
      const vs = loadVisualSnapshotLazy();
      if (vs && typeof vs.probeWorkspaceDevPorts === 'function') {
        await vs.probeWorkspaceDevPorts(cfgDir, wsPath).catch(() => null);
      }
    }
    return;
  }

  if (sub === 'probe-ports') {
    const sid = parseCliFlag(argv, '--sid') || '';
    const prevCsv = parseCliFlag(argv, '--prev') || '';
    const cfgProbe = readJsonSafe(path.join(cfgDir, 'config.json'));
    if (!cfgProbe || cfgProbe.pairedKnown === false || !cfgProbe.pcToken || !cfgProbe.deviceId || !cfgProbe.e2eeKey) {
      return;
    }
    const vs = loadVisualSnapshotLazy();
    if (!vs || typeof vs.probeWorkspaceDevPorts !== 'function') return;
    const probeOut = await vs.probeWorkspaceDevPorts(cfgDir, wsPath).catch(() => null);
    if (!sid || !probeOut || !Array.isArray(probeOut.publicPorts) || probeOut.publicPorts.length === 0) return;
    const nextCsv = probeOut.publicPorts.map((p) => Number(p.port)).sort((a, b) => a - b).join(',');
    if (nextCsv && nextCsv !== prevCsv) {
      await sendCatchUpCardPatchBestEffort(cfgDir, cfgProbe, cfgProbe.relayUrl, sid, {
        devPorts: probeOut.publicPorts,
        wsHash: probeOut.wsHash
      });
    }
    return;
  }

  if (sub === 'seal-bg') {
    const checkpointId = parseCliFlag(argv, '--cp') || '';
    const turnId = parseCliFlag(argv, '--turn') || '';
    const sessionId = parseCliFlag(argv, '--session') || '';
    let sid = parseCliFlag(argv, '--sid') || '';
    let preloadCloud = parseCliFlag(argv, '--preload') === '1';

    const sealOut = await sealTurnCore(cfgDir, wsPath, {
      checkpointId: checkpointId || undefined,
      turnId: turnId || undefined,
      sessionId
    });

    let cfg = readJsonSafe(path.join(cfgDir, 'config.json'));
    const hasPairedCfg = () => Boolean(cfg && cfg.pairedKnown !== false && cfg.pcToken && cfg.deviceId && cfg.e2eeKey);

    let probeOut = null;
    if (hasPairedCfg()) {
      const vs = loadVisualSnapshotLazy();
      if (vs && typeof vs.probeWorkspaceDevPorts === 'function') {
        probeOut = await vs.probeWorkspaceDevPorts(cfgDir, wsPath).catch(() => null);
      }
    }

    let blobUploaded = false;
    if (preloadCloud && sealOut.ok && sealOut.status === 'ready' && hasPairedCfg()) {
      const upEarly = await uploadStepBlobBestEffort(cfgDir, cfg, cfg.relayUrl, sealOut);
      blobUploaded = Boolean(upEarly && upEarly.ok);
    }

    const pendingSidFile = checkpointId
      ? path.join(getCheckpointsDir(cfgDir), `pending-sid-${checkpointId}.json`)
      : '';
    const pollDoneMarkerFile = checkpointId
      ? path.join(getCheckpointsDir(cfgDir), `seal-bg-polled-${checkpointId}.json`)
      : '';
    if (pendingSidFile) {
      const sidWaitBudgetMs = Math.max(240, Number(process.env.ART_SEAL_SID_WAIT_MS) || 30000);
      const pollDeadline = Date.now() + sidWaitBudgetMs;
      while (true) {
        if (fs.existsSync(pendingSidFile)) {
          const pObj = readJsonSafe(pendingSidFile);
          if (pObj && pObj.skipPatch) {
            try { fs.unlinkSync(pendingSidFile); } catch (_) {}
            return;
          }
          if (pObj && pObj.sid) {
            if (!sid) sid = String(pObj.sid);
            if (pObj.preloadCloud) preloadCloud = true;
            try { fs.unlinkSync(pendingSidFile); } catch (_) {}
            break;
          }
        }
        if (sid || Date.now() + 120 > pollDeadline) break;
        await new Promise((r) => setTimeout(r, 120));
      }
      if (!sid && pollDoneMarkerFile) {
        try {
          writeJsonAtomicSync(pollDoneMarkerFile, { pid: process.pid, exitedPollAt: Date.now() });
        } catch (_) {}
        if (fs.existsSync(pendingSidFile)) {
          const pLate = readJsonSafe(pendingSidFile);
          if (pLate && pLate.sid) {
            sid = String(pLate.sid);
            if (pLate.preloadCloud) preloadCloud = true;
            try { fs.unlinkSync(pendingSidFile); } catch (_) {}
            try { fs.unlinkSync(pollDoneMarkerFile); } catch (_) {}
          }
        }
      }
    }

    if (!hasPairedCfg()) {
      cfg = readJsonSafe(path.join(cfgDir, 'config.json'));
    }
    if (!hasPairedCfg()) return;

    const devPortsPatch = (probeOut && Array.isArray(probeOut.publicPorts) && probeOut.publicPorts.length > 0)
      ? { devPorts: probeOut.publicPorts, wsHash: probeOut.wsHash }
      : {};

    if (sealOut.ok && sealOut.status === 'ready') {
      if (preloadCloud && !blobUploaded) {
        await uploadStepBlobBestEffort(cfgDir, cfg, cfg.relayUrl, sealOut);
      }
      if (sid) {
        await sendCatchUpCardPatchBestEffort(cfgDir, cfg, cfg.relayUrl, sid, Object.assign({
          checkpointId: sealOut.checkpointId,
          checkpointPending: false,
          diffMeta: sealOut.diffMeta
        }, devPortsPatch));
        if (pollDoneMarkerFile) {
          try { fs.unlinkSync(pollDoneMarkerFile); } catch (_) {}
        }
      }
    } else if (sid) {
      await sendCatchUpCardPatchBestEffort(cfgDir, cfg, cfg.relayUrl, sid, Object.assign({
        checkpointId: checkpointId || '',
        checkpointPending: false,
        checkpointFailed: true,
        checkpointFailureReason: sealOut.failureReason || 'capture_failed'
      }, devPortsPatch));
      if (pollDoneMarkerFile) {
        try { fs.unlinkSync(pollDoneMarkerFile); } catch (_) {}
      }
    }
  }
}

if (require.main === module) {
  runCliMain().then(() => process.exit(0)).catch(() => process.exit(0));
}

module.exports = {
  HOOK_VERSION,
  HOOK_BUILD,
  DEFAULT_DIFF_CAP_BYTES,
  DEFAULT_STALL_TIMEOUT_MS,
  resolveCanonicalWorkspace,
  getShadowGitDir,
  getShadowLockPath,
  buildCleanGitEnv,
  isGitAvailable,
  isSecretFilePath,
  isLockFilePath,
  scrubSecretTokens,
  buildScrubbedDiff: buildScrubbedDiffFromEntries,
  buildScrubbedDiffFromEntries,
  validateSafeWorkspaceRelPath,
  captureBefore,
  spawnDetachedCapture,
  reuseAfterAsNextBefore,
  sealTurn,
  spawnDetachedSealBg,
  spawnDetachedPortProbePatch,
  undoStep,
  redoStep,
  pruneCheckpoints,
  buildUndoSystemNote,
  consumePendingUndoNote,
  recordPendingUndoNote,
  uploadStepBlobBestEffort,
  sendCatchUpCardPatchBestEffort,
  encryptStepDiffBlob,
  isStepRpcAction,
  handleStepRpcCommand,
  handleIncomingPcRpcPacket
};
