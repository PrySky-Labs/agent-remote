'use strict';
/**
 * Multi-Window Coordination, Exclusive File Locks ('wx'), Monotonic Sequence Store,
 * Trusted Local Workspace Registry, and Runner Session Ownership Table.
 *
 * Designed per Agent Remote v2.0.35 architectural specification and audit:
 *  - Exclusive lock files via fs.openSync(lockPath, 'wx') with stale (>5s) and dead-PID recovery.
 *  - Zero in-memory sequence caching: every ext/hook sequence number is allocated under seq-out.lock.
 *  - Local workspace registry (<configDir>/workspaces/ws-<pid>.json) keyed by
 *    canonicalized realpath SHA-256 (Windows case/drive normalized), skipping remote WSL/SSH folders,
 *    and binding host sessionId to guard against OS PID reuse.
 *  - Runner session ownership table (runner-sessions.json) binding { sessionId -> agentId, wsId }
 *    so --resume only continues sessions created by our runner in the exact same project folder.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const HOOK_VERSION = '2.0.41';
const HOOK_BUILD = 2041;
let recentWorkspaces = null;
for (const cand of ['./recent-workspaces', '../hooks/recent-workspaces', '../../hooks/recent-workspaces']) {
  try {
    recentWorkspaces = require(cand);
    break;
  } catch (_) {}
}

const DEFAULT_LOCK_STALE_MS = 10000;
const DEFAULT_LOCK_WAIT_MS = 1200;
const WORKSPACE_TTL_MS = 45000;
const LEADER_TTL_MS = 65000;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_STORED_SESSIONS = 200;
const RUNNER_REPLAY_WINDOW = 256;
const MAX_PENDING_ACKS = 100;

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

function sleepSpinMs(ms) {
  const waitMs = Math.max(1, Math.min(25, Number(ms) || 5));
  try {
    const sab = new SharedArrayBuffer(4);
    const arr = new Int32Array(sab);
    Atomics.wait(arr, 0, 0, waitMs);
  } catch (_) {
    const end = Date.now() + waitMs;
    while (Date.now() < end) {
      // fallback busy wait if SharedArrayBuffer is unavailable
    }
  }
}

function computeCurrentBootEpochMs(nowMs = Date.now(), uptimeSec = os.uptime()) {
  const upMs = Math.max(0, Math.floor((Number(uptimeSec) || 0) * 1000));
  if (upMs <= 0) return 0;
  return Math.max(0, Number(nowMs) - upMs);
}

/**
 * Returns true when an error represents transient file-lock contention (`LOCK_TIMEOUT`, `EBUSY`, `EPERM`, `EAGAIN`).
 * Callers MUST NOT treat transient lock contention as a cryptographic decrypt failure and MUST NOT send cloud `ack`.
 */
function isTransientLockError(err) {
  if (!err) return false;
  const code = typeof err.code === 'string' ? err.code : '';
  if (code === 'LOCK_TIMEOUT' || code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' || code === 'EAGAIN') {
    return true;
  }
  const msg = String(err.message || err || '');
  return /Lock timeout/i.test(msg);
}

/**
 * Race-free stale lock inspection & eviction serialized by `<lockFile>.evict` (`wx`)
 * and executed via atomic `fs.renameSync(lockFile, trashPath)`
 * (NEVER calls `fs.unlinkSync(lockFile)` directly — closes 2A-3 & Phase B-1 #3 split-brain TOCTOU).
 */
function tryEvictStaleLockAtomic(lockFile, opts = {}) {
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;
  const checkBootEpoch = opts.checkBootEpoch === true;
  const staleMs = checkBootEpoch
    ? 0
    : (opts.staleMs !== undefined ? Math.max(0, Number(opts.staleMs) || 0) : DEFAULT_LOCK_STALE_MS);
  const pidCheck = typeof opts.isPidAliveFn === 'function' ? opts.isPidAliveFn : isPidAlive;
  const uptimeSec = opts.uptimeSec !== undefined ? Number(opts.uptimeSec) : os.uptime();
  const minEmptyAgeMs = checkBootEpoch ? 3000 : Math.max(3000, staleMs);

  function evaluateSnapshot(evalNow) {
    let st = null;
    try {
      st = fs.statSync(lockFile);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { exists: false, isStale: false, token: '', mtimeMs: 0, parseOk: false };
      }
      return { exists: true, isStale: false, token: '', mtimeMs: 0, parseOk: false, statError: true };
    }

    const mtimeMs = Number(st.mtimeMs || 0);
    let parsed = null;
    let parseOk = false;
    try {
      const raw = fs.readFileSync(lockFile, 'utf8').trim();
      if (raw) {
        const cand = JSON.parse(raw);
        if (cand && typeof cand === 'object' && !Array.isArray(cand)) {
          parsed = cand;
          parseOk = true;
        }
      }
    } catch (_) {
      parseOk = false;
    }

    const token = parseOk && typeof parsed.token === 'string' ? parsed.token : '';
    const observedPid = parseOk ? (Number(parsed.pid) || 0) : 0;
    const observedTs = parseOk ? (Number(parsed.ts || parsed.startedAt) || 0) : 0;
    const observedStartedAt = parseOk ? (Number(parsed.startedAt || parsed.ts) || 0) : 0;
    const currentBootEpochMs = checkBootEpoch ? computeCurrentBootEpochMs(evalNow, uptimeSec) : 0;

    let isStale = false;
    if (checkBootEpoch) {
      if (!parseOk || observedPid <= 0) {
        isStale = (evalNow - mtimeMs) > 3000;
      } else {
        const preBoot = currentBootEpochMs > 0 && (observedStartedAt <= 0 || observedStartedAt < (currentBootEpochMs - 2000));
        const deadOwner = observedPid !== process.pid && !pidCheck(observedPid);
        isStale = preBoot || deadOwner;
      }
    } else if (staleMs > 0) {
      if (!parseOk) {
        isStale = (evalNow - mtimeMs) > minEmptyAgeMs;
      } else {
        const refTs = observedTs > 0 ? observedTs : mtimeMs;
        const expired = (evalNow - refTs) > staleMs;
        const ageForDeadCheck = Math.max(evalNow - mtimeMs, observedTs > 0 ? (evalNow - observedTs) : 0);
        const deadOwner = observedPid > 0 && observedPid !== process.pid && !pidCheck(observedPid) && ageForDeadCheck > 500;
        isStale = expired || deadOwner;
      }
    }

    return {
      exists: true,
      isStale,
      token,
      mtimeMs,
      parseOk,
      observedPid,
      observedTs,
      observedStartedAt
    };
  }

  const outerNow = Number(nowFn());
  const outer = evaluateSnapshot(outerNow);
  if (!outer.exists) return true;
  if (!outer.isStale) return false;

  // Serialize stale-lock eviction via short-lived `<lockFile>.evict` guard lock (`wx`)
  const evictGuard = `${lockFile}.evict`;
  let guardAcquired = false;
  for (let gAttempt = 0; gAttempt < 2; gAttempt++) {
    try {
      const gFd = fs.openSync(evictGuard, 'wx', 0o600);
      try {
        fs.writeSync(gFd, `${process.pid}:${Number(nowFn())}`, 0, 'utf8');
      } finally {
        fs.closeSync(gFd);
      }
      guardAcquired = true;
      break;
    } catch (gErr) {
      if (!gErr || gErr.code !== 'EEXIST') return false;
      if (gAttempt === 0) {
        try {
          const gst = fs.statSync(evictGuard);
          if ((Number(nowFn()) - Number(gst.mtimeMs || 0)) > 5000) {
            const gTrash = `${evictGuard}.stale.${process.pid}.${Math.random().toString(36).slice(2, 7)}.tmp`;
            fs.renameSync(evictGuard, gTrash);
            try { fs.unlinkSync(gTrash); } catch (_) {}
            continue;
          }
        } catch (stErr) {
          if (stErr && stErr.code === 'ENOENT') continue;
        }
      }
      return false;
    }
  }
  if (!guardAcquired) return false;

  try {
    // Re-read & re-validate INSIDE `.evict` guard so a fresh lock acquired by another process is NEVER evicted
    const innerNow = Number(nowFn());
    const inner = evaluateSnapshot(innerNow);
    if (!inner.exists) return true;
    if (!inner.isStale) return false;
    if (outer.token) {
      if (!inner.token || inner.token !== outer.token) return false;
    } else if (outer.parseOk) {
      if (
        !inner.parseOk ||
        inner.token ||
        inner.observedPid !== outer.observedPid ||
        inner.observedTs !== outer.observedTs ||
        inner.observedStartedAt !== outer.observedStartedAt
      ) {
        return false;
      }
    } else {
      if (inner.parseOk || inner.token) return false;
      if ((innerNow - inner.mtimeMs) <= minEmptyAgeMs) return false;
    }

    const expectedToken = inner.token;
    const trashPath = `${lockFile}.stale.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    try {
      fs.renameSync(lockFile, trashPath);
    } catch (err) {
      if (err && err.code === 'ENOENT') return true;
      return false;
    }

    try {
      const trashRaw = fs.readFileSync(trashPath, 'utf8');
      let trashToken = '';
      try {
        const trashParsed = JSON.parse(trashRaw.trim());
        if (trashParsed && typeof trashParsed.token === 'string') {
          trashToken = trashParsed.token;
        }
      } catch (_) {}
      if ((expectedToken && trashToken && trashToken !== expectedToken) || (!expectedToken && trashToken)) {
        try {
          const fdRestore = fs.openSync(lockFile, 'wx', 0o600);
          try {
            fs.writeSync(fdRestore, trashRaw, 0, 'utf8');
          } finally {
            fs.closeSync(fdRestore);
          }
        } catch (_) {}
        try { fs.unlinkSync(trashPath); } catch (_) {}
        return false;
      }
    } catch (_) {}

    try { fs.unlinkSync(trashPath); } catch (_) {}
    return true;
  } finally {
    try { fs.unlinkSync(evictGuard); } catch (_) {}
  }
}

function safeReleaseExclusiveLock(lockFile, token) {
  if (!lockFile || !token) return false;
  for (let attempt = 0; attempt < 3; attempt++) {
    let parsed = null;
    try {
      const raw = fs.readFileSync(lockFile, 'utf8').trim();
      parsed = raw ? JSON.parse(raw) : null;
    } catch (err) {
      if (err && err.code === 'ENOENT') return false;
      if (err && (err.code === 'EBUSY' || err.code === 'EPERM') && attempt < 2) {
        sleepSpinMs(15);
        continue;
      }
      return false;
    }
    if (!parsed || parsed.token !== token) {
      return false;
    }
    const relTrash = `${lockFile}.rel.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    try {
      fs.renameSync(lockFile, relTrash);
    } catch (err) {
      if (err && err.code === 'ENOENT') return false;
      if (err && (err.code === 'EBUSY' || err.code === 'EPERM') && attempt < 2) {
        sleepSpinMs(15);
        continue;
      }
      return false;
    }
    try {
      const checkRaw = fs.readFileSync(relTrash, 'utf8');
      const checkObj = JSON.parse(checkRaw.trim());
      if (checkObj && typeof checkObj.token === 'string' && checkObj.token !== token) {
        try {
          const fdRestore = fs.openSync(lockFile, 'wx', 0o600);
          try {
            fs.writeSync(fdRestore, checkRaw, 0, 'utf8');
          } finally {
            fs.closeSync(fdRestore);
          }
        } catch (_) {}
        try { fs.unlinkSync(relTrash); } catch (_) {}
        return false;
      }
    } catch (_) {}
    try { fs.unlinkSync(relTrash); } catch (_) {}
    return true;
  }
  return false;
}

/**
 * Acquires an exclusive atomic file lock (`wx`) with race-free stale eviction (`rename` -> unlink)
 * and token-verified `release()`. NEVER falls back to unlocked execution.
 */
function acquireExclusiveLock(lockFile, opts = {}) {
  const safeOpts = (opts && typeof opts === 'object') ? opts : {};
  const checkBootEpoch = safeOpts.checkBootEpoch === true;
  const staleMs = checkBootEpoch
    ? 0
    : (safeOpts.staleMs !== undefined ? Math.max(0, Number(safeOpts.staleMs) || 0) : DEFAULT_LOCK_STALE_MS);
  const rawTimeout = safeOpts.timeoutMs !== undefined
    ? Number(safeOpts.timeoutMs)
    : (safeOpts.maxWaitMs !== undefined ? Number(safeOpts.maxWaitMs) : DEFAULT_LOCK_WAIT_MS);
  const timeoutMs = Math.max(0, Number.isFinite(rawTimeout) ? rawTimeout : DEFAULT_LOCK_WAIT_MS);
  const nowFn = typeof safeOpts.nowFn === 'function' ? safeOpts.nowFn : Date.now;

  try {
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  } catch (mkErr) {
    return {
      acquired: false,
      token: '',
      lockFile,
      error: mkErr,
      release: () => false
    };
  }

  const startWait = Number(nowFn());
  const deadline = startWait + timeoutMs;
  const randHex = crypto.randomBytes(6).toString('hex');
  const token = `${process.pid}-${startWait}-${randHex}`;

  while (true) {
    const now = Number(nowFn());
    const uptimeSec = safeOpts.uptimeSec !== undefined ? Number(safeOpts.uptimeSec) : os.uptime();
    const bootEpochMs = computeCurrentBootEpochMs(now, uptimeSec);
    try {
      const fd = fs.openSync(lockFile, 'wx', 0o600);
      try {
        const payload = JSON.stringify({
          pid: process.pid,
          token,
          ts: now,
          startedAt: now,
          bootEpochMs
        });
        fs.writeSync(fd, payload, 0, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      let released = false;
      return {
        acquired: true,
        token,
        lockFile,
        pid: process.pid,
        startedAt: now,
        bootEpochMs,
        release: () => {
          if (released) return false;
          released = true;
          return safeReleaseExclusiveLock(lockFile, token);
        }
      };
    } catch (err) {
      if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES') && Number(nowFn()) < deadline) {
        sleepSpinMs(8);
        continue;
      }
      if (!err || err.code !== 'EEXIST') {
        return {
          acquired: false,
          token: '',
          lockFile,
          error: err || new Error(`Failed to acquire lock: ${path.basename(lockFile)}`),
          release: () => false
        };
      }
      if (tryEvictStaleLockAtomic(lockFile, Object.assign({}, safeOpts, { staleMs, checkBootEpoch }))) {
        continue;
      }
      if (Number(nowFn()) >= deadline) {
        if (tryEvictStaleLockAtomic(lockFile, Object.assign({}, safeOpts, { staleMs, checkBootEpoch }))) {
          continue;
        }
        const timeoutErr = new Error(`Lock timeout: ${path.basename(lockFile)}`);
        timeoutErr.code = 'LOCK_TIMEOUT';
        return {
          acquired: false,
          token: '',
          lockFile,
          error: timeoutErr,
          release: () => false
        };
      }
      sleepSpinMs(8);
    }
  }
}

function withExclusiveLock(lockFile, opts, fn) {
  let actualOpts = opts;
  let actualFn = fn;
  if (typeof opts === 'function') {
    actualFn = opts;
    actualOpts = {};
  }
  const lock = acquireExclusiveLock(lockFile, actualOpts);
  if (!lock.acquired) {
    throw lock.error || Object.assign(new Error(`Lock timeout: ${path.basename(lockFile)}`), { code: 'LOCK_TIMEOUT' });
  }
  try {
    return actualFn(lock);
  } finally {
    lock.release();
  }
}

async function withExclusiveLockAsync(lockFile, opts, asyncFn) {
  let actualOpts = opts;
  let actualFn = asyncFn;
  if (typeof opts === 'function') {
    actualFn = opts;
    actualOpts = {};
  }
  const lock = acquireExclusiveLock(lockFile, actualOpts);
  if (!lock.acquired) {
    throw lock.error || Object.assign(new Error(`Lock timeout: ${path.basename(lockFile)}`), { code: 'LOCK_TIMEOUT' });
  }
  try {
    return await actualFn(lock);
  } finally {
    lock.release();
  }
}

function withFileLockSync(lockPath, fn, opts = {}) {
  const staleMs = Math.max(500, Number(opts && opts.staleMs) || 5000);
  const timeoutMs = Math.max(20, Number(opts && (opts.timeoutMs !== undefined ? opts.timeoutMs : opts.maxWaitMs)) || DEFAULT_LOCK_WAIT_MS);
  return withExclusiveLock(lockPath, { staleMs, timeoutMs }, fn);
}

function writeJsonAtomicSync(filePath, dataObj) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 7)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(dataObj), { encoding: 'utf8', mode: 0o600 });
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
        sleepSpinMs(20);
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

/**
 * Allocates a strictly monotonic E2EE sequence number on disk under seq-out.lock.
 * Never relies on an in-memory window counter.
 *  - kind === 'ext': returns >= Date.now(), stored in parsed.extSeq
 *  - kind === 'hook': returns cur + 1, stored in parsed.seq
 */
function nextLockedOutSeq(configDir, kind = 'ext', nowMs = Date.now()) {
  const seqFile = path.join(configDir, 'seq-out.json');
  const lockFile = path.join(configDir, 'seq-out.lock');
  return withFileLockSync(lockFile, () => {
    let parsed = {};
    try {
      if (fs.existsSync(seqFile)) {
        const raw = fs.readFileSync(seqFile, 'utf8').trim();
        if (raw) {
          const obj = JSON.parse(raw);
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
            parsed = obj;
          }
        }
      }
    } catch (_) {}

    const curHook = Number(parsed.seq) || 0;
    const curExt = Number(parsed.extSeq) || 0;
    if (kind === 'hook') {
      const nextHook = curHook + 1;
      writeJsonAtomicSync(seqFile, { seq: nextHook, extSeq: curExt });
      return nextHook;
    }
    const nextExt = Math.max(Number(nowMs) || Date.now(), curExt + 1);
    writeJsonAtomicSync(seqFile, { seq: curHook, extSeq: nextExt });
    return nextExt;
  });
}

/**
 * Allocates a strictly monotonic E2EE sequence number for the autonomous background watcher
 * (`senderId: 'watcher'`) under its own isolated `<configDir>/seq-out-watcher.json` + `.lock`,
 * guaranteeing zero race conditions with `'ext'` and `'hook'`.
 */
function nextLockedWatcherOutSeq(configDir, nowMs = Date.now()) {
  const seqFile = path.join(configDir, 'seq-out-watcher.json');
  const lockFile = path.join(configDir, 'seq-out-watcher.lock');
  return withFileLockSync(lockFile, () => {
    let curSeq = 0;
    try {
      if (fs.existsSync(seqFile)) {
        const raw = fs.readFileSync(seqFile, 'utf8').trim();
        if (raw) {
          const obj = JSON.parse(raw);
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
            curSeq = Number(obj.watcherSeq || obj.seq) || 0;
          }
        }
      }
    } catch (_) {}
    const nextSeq = Math.max(Number(nowMs) || Date.now(), curSeq + 1);
    writeJsonAtomicSync(seqFile, { watcherSeq: nextSeq, updatedAt: Number(nowMs) || Date.now() });
    return nextSeq;
  });
}

/**
 * Checks whether a classic IDE window is currently open and actively polling on this workstation.
 */
function isClassicIdeOpen(configDir, nowMs = Date.now()) {
  if (!configDir) return false;
  try {
    const aliveFile = path.join(configDir, 'ide-alive.json');
    if (!fs.existsSync(aliveFile)) return false;
    const aliveObj = JSON.parse(fs.readFileSync(aliveFile, 'utf8'));
    const aliveTs = Number(aliveObj && aliveObj.ts) || 0;
    if (aliveTs <= 0 || (nowMs - aliveTs) >= WORKSPACE_TTL_MS) return false;
    const alivePid = Number(aliveObj && aliveObj.pid) || 0;
    if (alivePid > 0 && !isPidAlive(alivePid)) return false;

    const leaderJsonFile = path.join(configDir, 'poller-leader.json');
    if (fs.existsSync(leaderJsonFile)) {
      const leaderObj = JSON.parse(fs.readFileSync(leaderJsonFile, 'utf8'));
      const leaderPid = Number(leaderObj && leaderObj.pid) || 0;
      const leaderTs = Number(leaderObj && leaderObj.ts) || 0;
      return Boolean(leaderPid > 0 && isPidAlive(leaderPid) && (nowMs - leaderTs) <= LEADER_TTL_MS);
    }

    const leaderLockFile = path.join(configDir, 'poller-leader.lock');
    if (fs.existsSync(leaderLockFile)) {
      const lockObj = JSON.parse(fs.readFileSync(leaderLockFile, 'utf8'));
      const lockPid = Number(lockObj && lockObj.pid) || 0;
      if (lockPid > 0) return isPidAlive(lockPid);
    }

    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Decrypts and validates a runner/prompt-lane E2EE packet while holding runner-replay-in.lock.
 * Uses a 256-sequence sliding window per stream (`deviceId|dir|sid`) so out-of-order dequeue
 * across `agent_task` and `pending_prompt` lanes succeeds while same-lane AND cross-lane replays
 * are strictly rejected with `REPLAY_DETECTED`.
 */
async function decryptWithLockedRunnerReplay(configDir, e2eeLib, e2eeKey, envelope, decryptOpts = {}) {
  const replayFile = path.join(configDir, 'runner-replay-in.json');
  const lockFile = path.join(configDir, 'runner-replay-in.lock');
  const deferCommit = Boolean(decryptOpts && decryptOpts.commit === false);

  // Decrypt ciphertext first (CPU-only WebCrypto), then validate replay state under lock
  const plain = await e2eeLib.decryptJson(e2eeKey, envelope, {
    deviceId: decryptOpts.deviceId,
    expectedDirection: decryptOpts.expectedDirection || 'phone2pc',
    expectedSenderId: decryptOpts.expectedSenderId
  });

  const dir = String(envelope.dir || decryptOpts.expectedDirection || 'phone2pc');
  const sid = typeof envelope.sid === 'string' ? envelope.sid : '';
  const seq = Number(envelope.seq);
  const streamKey = `${decryptOpts.deviceId}|${dir}|${sid}`;
  const seenKey = `__seen__|${streamKey}`;

  function readAndValidateReplayState() {
    let stateObj = {};
    try {
      if (fs.existsSync(replayFile)) {
        const raw = fs.readFileSync(replayFile, 'utf8').trim();
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            stateObj = parsed;
          }
        }
      }
    } catch (_) {}

    const prevMax = Number.isSafeInteger(stateObj[streamKey]) && stateObj[streamKey] > 0
      ? stateObj[streamKey]
      : 0;
    const rawSeen = Array.isArray(stateObj[seenKey]) ? stateObj[seenKey] : null;
    const seenSet = new Set();
    if (rawSeen) {
      for (const n of rawSeen) {
        if (Number.isSafeInteger(n) && n > 0) seenSet.add(n);
      }
    } else if (prevMax > 0) {
      if (seq <= prevMax) {
        const err = new Error(`Replay blocked: seq ${seq} <= ${prevMax}`);
        err.code = 'REPLAY_DETECTED';
        throw err;
      }
      seenSet.add(prevMax);
    }

    const windowFloor = Math.max(0, prevMax - RUNNER_REPLAY_WINDOW);
    if (seq <= windowFloor || seenSet.has(seq)) {
      const err = new Error(`Replay blocked: seq ${seq} (max=${prevMax})`);
      err.code = 'REPLAY_DETECTED';
      throw err;
    }

    return { stateObj, prevMax, seenSet };
  }

  function applyAndWriteReplayState(stateObj, prevMax, seenSet) {
    const nextMax = Math.max(prevMax, seq);
    const nextFloor = Math.max(0, nextMax - RUNNER_REPLAY_WINDOW);
    seenSet.add(seq);
    const prunedSeen = Array.from(seenSet)
      .filter((n) => n > nextFloor)
      .sort((a, b) => a - b);

    stateObj[streamKey] = nextMax;
    stateObj[seenKey] = prunedSeen;
    writeJsonAtomicSync(replayFile, stateObj);
  }

  const lockOpts = (decryptOpts && decryptOpts.lockTimeoutMs !== undefined)
    ? { timeoutMs: decryptOpts.lockTimeoutMs }
    : {};

  if (deferCommit) {
    withFileLockSync(lockFile, () => {
      readAndValidateReplayState();
    }, lockOpts);
    let committed = false;
    const commitReplay = () => {
      if (committed) return true;
      return withFileLockSync(lockFile, () => {
        if (committed) return true;
        let stateObj = {};
        try {
          if (fs.existsSync(replayFile)) {
            const raw = fs.readFileSync(replayFile, 'utf8').trim();
            if (raw) {
              const parsed = JSON.parse(raw);
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                stateObj = parsed;
              }
            }
          }
        } catch (_) {}
        const prevMax = Number.isSafeInteger(stateObj[streamKey]) && stateObj[streamKey] > 0
          ? stateObj[streamKey]
          : 0;
        const rawSeen = Array.isArray(stateObj[seenKey]) ? stateObj[seenKey] : null;
        const seenSet = new Set();
        if (rawSeen) {
          for (const n of rawSeen) {
            if (Number.isSafeInteger(n) && n > 0) seenSet.add(n);
          }
        } else if (prevMax > 0) {
          seenSet.add(prevMax);
        }
        applyAndWriteReplayState(stateObj, prevMax, seenSet);
        committed = true;
        return true;
      }, lockOpts);
    };
    return { plain, commitReplay };
  }

  withFileLockSync(lockFile, () => {
    const { stateObj, prevMax, seenSet } = readAndValidateReplayState();
    applyAndWriteReplayState(stateObj, prevMax, seenSet);
  }, lockOpts);

  return plain;
}

function sanitizeAckIds(rawIds) {
  if (!Array.isArray(rawIds)) return [];
  const out = [];
  const seen = new Set();
  for (const r of rawIds) {
    const n = Number(r);
    if (Number.isSafeInteger(n) && n > 0 && !seen.has(n)) {
      seen.add(n);
      out.push(n);
      if (out.length >= MAX_PENDING_ACKS) break;
    }
  }
  return out;
}

function readPendingAcks(configDir) {
  if (!configDir) return [];
  const ackFile = path.join(configDir, 'pending-acks.json');
  try {
    if (!fs.existsSync(ackFile)) return [];
    const parsed = JSON.parse(fs.readFileSync(ackFile, 'utf8'));
    return sanitizeAckIds(parsed && parsed.ids);
  } catch (_) {
    return [];
  }
}

function recordPendingAcks(configDir, newIds) {
  const cleanNew = sanitizeAckIds(newIds);
  if (!configDir || cleanNew.length === 0) return readPendingAcks(configDir);
  const ackFile = path.join(configDir, 'pending-acks.json');
  const lockFile = path.join(configDir, 'pending-acks.lock');
  try {
    return withExclusiveLock(lockFile, { staleMs: 5000, timeoutMs: 800 }, () => {
      let prev = [];
      try {
        if (fs.existsSync(ackFile)) {
          const parsed = JSON.parse(fs.readFileSync(ackFile, 'utf8'));
          prev = sanitizeAckIds(parsed && parsed.ids);
        }
      } catch (_) {}
      const merged = sanitizeAckIds([...prev, ...cleanNew]).slice(-MAX_PENDING_ACKS);
      writeJsonAtomicSync(ackFile, { ids: merged, updatedAt: Date.now() });
      return merged;
    });
  } catch (_) {
    return cleanNew;
  }
}

function clearPendingAcks(configDir, ackedIds) {
  const cleanAcked = sanitizeAckIds(ackedIds);
  if (!configDir || cleanAcked.length === 0) return;
  const ackFile = path.join(configDir, 'pending-acks.json');
  const lockFile = path.join(configDir, 'pending-acks.lock');
  try {
    if (!fs.existsSync(ackFile)) return;
    const removeSet = new Set(cleanAcked);
    withExclusiveLock(lockFile, { staleMs: 5000, timeoutMs: 800 }, () => {
      if (!fs.existsSync(ackFile)) return;
      let prev = [];
      try {
        const parsed = JSON.parse(fs.readFileSync(ackFile, 'utf8'));
        prev = sanitizeAckIds(parsed && parsed.ids);
      } catch (_) {}
      const rem = prev.filter((id) => !removeSet.has(id));
      if (rem.length === 0) {
        try { fs.unlinkSync(ackFile); } catch (_) {}
      } else {
        writeJsonAtomicSync(ackFile, { ids: rem, updatedAt: Date.now() });
      }
    });
  } catch (_) {}
}

function canonicalizeLocalWorkspacePath(rawFsPath, platform = process.platform, realpathFn = null) {
  const input = String(rawFsPath || '').trim();
  if (!input) return { realPath: '', normKey: '' };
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

function computeWorkspaceId(normKey) {
  if (!normKey) return '';
  return crypto.createHash('sha256').update(String(normKey), 'utf8').digest('hex').slice(0, 12);
}

function isRemoteOrVirtualWorkspaceFolder(folder, remoteName = '') {
  if (remoteName && String(remoteName).trim() !== '') return true;
  if (!folder || !folder.uri) return true;
  const scheme = String(folder.uri.scheme || 'file').toLowerCase();
  if (scheme !== 'file') return true;
  const fsPath = String(folder.uri.fsPath || '').trim();
  if (!fsPath) return true;
  // Skip UNC WSL mounts on Windows (\\wsl$\ or \\wsl.localhost\)
  if (/^\\\\wsl(?:\$|\.localhost)\\/i.test(fsPath)) return true;
  return false;
}

function getWorkspacesDir(configDir) {
  return path.join(configDir, 'workspaces');
}

function writeWindowWorkspaceHeartbeat(configDir, opts = {}) {
  const wsDir = getWorkspacesDir(configDir);
  const pid = Number(opts.pid) || process.pid;
  const ideSessionId = String(opts.ideSessionId || '');
  const ide = String(opts.ide || 'VS Code');
  const focused = Boolean(opts.focused);
  const now = Number(opts.now) || Date.now();
  const platform = opts.platform || process.platform;
  const remoteName = String(opts.remoteName || '');
  const rawFolders = Array.isArray(opts.workspaceFolders) ? opts.workspaceFolders : [];

  const entries = [];
  for (const f of rawFolders) {
    if (isRemoteOrVirtualWorkspaceFolder(f, remoteName)) continue;
    const { realPath, normKey } = canonicalizeLocalWorkspacePath(f.uri.fsPath, platform, opts.realpathFn);
    if (!realPath || !normKey) continue;
    const wsId = computeWorkspaceId(normKey);
    const baseName = path.win32 && platform === 'win32'
      ? (path.win32.basename(realPath) || realPath)
      : (path.basename(realPath) || realPath);
    const cleanName = String((f && f.name) ? f.name : baseName).slice(0, 80);
    entries.push({
      wsId,
      path: realPath,
      name: cleanName
    });
    if (recentWorkspaces && typeof recentWorkspaces.recordRecentWorkspace === 'function') {
      recentWorkspaces.recordRecentWorkspace(configDir, realPath, ide, {
        name: cleanName,
        now,
        platform,
        realpathFn: opts.realpathFn,
        homeDir: opts.homeDir
      });
    }
  }

  const hbFile = path.join(wsDir, `ws-${pid}.json`);
  if (entries.length === 0) {
    try { if (fs.existsSync(hbFile)) fs.unlinkSync(hbFile); } catch (_) {}
    return [];
  }

  let prevFocusTs = 0;
  try {
    if (fs.existsSync(hbFile)) {
      const prev = JSON.parse(fs.readFileSync(hbFile, 'utf8'));
      if (prev && prev.ideSessionId === ideSessionId && Number(prev.focusTs) > 0) {
        prevFocusTs = Number(prev.focusTs);
      }
    }
  } catch (_) {}

  const record = {
    pid,
    ideSessionId,
    ide,
    focused,
    focusTs: focused ? now : prevFocusTs,
    ts: now,
    folders: entries
  };
  writeJsonAtomicSync(hbFile, record);
  return entries;
}

function removeWindowWorkspaceHeartbeat(configDir, pid = process.pid) {
  const hbFile = path.join(getWorkspacesDir(configDir), `ws-${pid}.json`);
  try {
    if (fs.existsSync(hbFile)) fs.unlinkSync(hbFile);
  } catch (_) {}
}

/**
 * Reads all live workspace heartbeat files, prunes dead PIDs / expired heartbeats,
 * and deduplicates identical canonical workspace folders across multiple open IDEs
 * (giving priority to focused windows, then most recent focusTs/ts).
 */
function listLiveWorkspaces(configDir, opts = {}) {
  const wsDir = getWorkspacesDir(configDir);
  const now = Number(opts.now) || Date.now();
  const ttlMs = Math.max(5000, Number(opts.ttlMs) || WORKSPACE_TTL_MS);
  const pidAliveFn = typeof opts.isPidAliveFn === 'function' ? opts.isPidAliveFn : isPidAlive;
  const currentPid = Number(opts.currentPid) || process.pid;
  const currentIdeSessionId = opts.currentIdeSessionId !== undefined ? String(opts.currentIdeSessionId) : null;

  if (!fs.existsSync(wsDir)) return [];
  let files = [];
  try {
    files = fs.readdirSync(wsDir).filter(f => /^ws-\d+\.json$/.test(f));
  } catch (_) {
    return [];
  }

  const byWsId = new Map();

  for (const fname of files) {
    const full = path.join(wsDir, fname);
    let rec = null;
    try {
      rec = JSON.parse(fs.readFileSync(full, 'utf8'));
    } catch (_) {
      try { fs.unlinkSync(full); } catch (_2) {}
      continue;
    }
    if (!rec || typeof rec !== 'object') continue;
    const recPid = Number(rec.pid) || 0;
    const recTs = Number(rec.ts) || 0;
    const stale = (now - recTs) > ttlMs;
    const dead = !recPid || !pidAliveFn(recPid);
    const reusedPid = (recPid === currentPid && currentIdeSessionId !== null && rec.ideSessionId && rec.ideSessionId !== currentIdeSessionId);

    if (stale || dead || reusedPid) {
      try { fs.unlinkSync(full); } catch (_) {}
      continue;
    }

    const folders = Array.isArray(rec.folders) ? rec.folders : [];
    for (const folder of folders) {
      if (!folder || !folder.wsId || !folder.path) continue;
      const candidate = {
        wsId: String(folder.wsId),
        path: String(folder.path),
        name: String(folder.name || path.basename(folder.path) || 'Workspace').slice(0, 80),
        ide: String(rec.ide || 'VS Code').slice(0, 40),
        focused: Boolean(rec.focused),
        focusTs: Number(rec.focusTs) || 0,
        ts: recTs,
        pid: recPid
      };
      const existing = byWsId.get(candidate.wsId);
      if (!existing) {
        byWsId.set(candidate.wsId, candidate);
      } else {
        const candWins =
          (candidate.focused && !existing.focused) ||
          (candidate.focused === existing.focused && candidate.focusTs > existing.focusTs) ||
          (candidate.focused === existing.focused && candidate.focusTs === existing.focusTs && candidate.ts > existing.ts);
        if (candWins) {
          byWsId.set(candidate.wsId, candidate);
        }
      }
    }
  }

  return Array.from(byWsId.values()).sort((a, b) => {
    if (a.focused !== b.focused) return a.focused ? -1 : 1;
    if (b.focusTs !== a.focusTs) return b.focusTs - a.focusTs;
    if (b.ts !== a.ts) return b.ts - a.ts;
    return a.name.localeCompare(b.name);
  });
}

function listActiveWorkspaces(configDir, opts = {}) {
  const platform = opts.platform || process.platform;
  const live = listLiveWorkspaces(configDir, opts);
  const seenNormKeys = new Set();
  const out = [];

  for (const w of live) {
    const canon = canonicalizeLocalWorkspacePath(w.path, platform, opts.realpathFn);
    if (canon.normKey) seenNormKeys.add(canon.normKey);
    out.push(Object.assign({}, w, { isOpenWindow: true }));
  }

  if (recentWorkspaces && typeof recentWorkspaces.readRecentWorkspaces === 'function') {
    const recents = recentWorkspaces.readRecentWorkspaces(configDir, {
      platform,
      realpathFn: opts.realpathFn,
      homeDir: opts.homeDir,
      requireExists: opts.requireExists !== false
    });
    for (const r of recents) {
      const canon = canonicalizeLocalWorkspacePath(r.path, platform, opts.realpathFn);
      if (!canon.realPath || !canon.normKey) continue;
      if (seenNormKeys.has(canon.normKey)) continue;
      seenNormKeys.add(canon.normKey);
      out.push({
        wsId: String(r.wsId || recentWorkspaces.computeRecentWsId(canon.normKey)),
        path: canon.realPath,
        name: String(r.name || path.basename(canon.realPath) || 'Workspace').slice(0, 80),
        ide: String(r.env || '').slice(0, 40),
        env: String(r.env || '').slice(0, 40),
        focused: false,
        focusTs: 0,
        ts: Number(r.updatedAt) || 0,
        pid: 0,
        isOpenWindow: false
      });
    }
  }

  return out;
}

function resolveAllowedWorkspace(configDir, targetWsId, fallbackPaths = [], opts = {}) {
  const platform = opts.platform || process.platform;
  const active = listActiveWorkspaces(configDir, opts);
  const cleanId = String(targetWsId || '').trim().toLowerCase();
  if (cleanId && /^(?:[a-f0-9]{12}|ws_[a-f0-9]{10})$/.test(cleanId)) {
    const exact = active.find(w => {
      if (String(w.wsId || '').toLowerCase() === cleanId) return true;
      const canon = canonicalizeLocalWorkspacePath(w.path, platform, opts.realpathFn);
      if (!canon.normKey) return false;
      if (computeWorkspaceId(canon.normKey) === cleanId) return true;
      if (recentWorkspaces && recentWorkspaces.computeRecentWsId(canon.normKey) === cleanId) return true;
      return false;
    });
    if (exact && fs.existsSync(exact.path)) {
      return {
        wsId: exact.wsId,
        path: exact.path,
        name: exact.name,
        ide: exact.ide,
        isOpenWindow: Boolean(exact.isOpenWindow),
        matchedExact: true
      };
    }
  }
  if (active.length > 0) {
    const top = active[0];
    if (fs.existsSync(top.path)) {
      return {
        wsId: top.wsId,
        path: top.path,
        name: top.name,
        ide: top.ide,
        isOpenWindow: Boolean(top.isOpenWindow),
        matchedExact: false
      };
    }
  }
  for (const fp of (Array.isArray(fallbackPaths) ? fallbackPaths : [])) {
    if (fp && fs.existsSync(fp)) {
      const { realPath, normKey } = canonicalizeLocalWorkspacePath(fp, opts.platform || process.platform);
      return {
        wsId: computeWorkspaceId(normKey),
        path: realPath,
        name: path.basename(realPath) || 'Workspace',
        ide: '',
        matchedExact: false
      };
    }
  }
  return null;
}

function tryAcquireOrRenewPollerLeader(configDir, opts = {}) {
  const leaderFile = path.join(configDir, 'poller-leader.json');
  const lockFile = path.join(configDir, 'poller-leader.lock');
  const pid = Number(opts.pid) || process.pid;
  const ideSessionId = String(opts.ideSessionId || '');
  const now = Number(opts.now) || Date.now();
  const ttlMs = Math.max(4000, Number(opts.ttlMs) || LEADER_TTL_MS);
  const pidAliveFn = typeof opts.isPidAliveFn === 'function' ? opts.isPidAliveFn : isPidAlive;

  try {
    return withFileLockSync(lockFile, () => {
      let cur = null;
      try {
        if (fs.existsSync(leaderFile)) {
          cur = JSON.parse(fs.readFileSync(leaderFile, 'utf8'));
        }
      } catch (_) {
        cur = null;
      }

      const isSelf = Boolean(
        cur &&
        Number(cur.pid) === pid &&
        (!ideSessionId || !cur.ideSessionId || cur.ideSessionId === ideSessionId)
      );
      const isExpired = !cur || (now - Number(cur.ts || 0)) > ttlMs;
      const isDead = !cur || !pidAliveFn(Number(cur.pid));

      if (isSelf || isExpired || isDead) {
        writeJsonAtomicSync(leaderFile, { pid, ideSessionId, ts: now });
        return true;
      }
      return false;
    });
  } catch (_) {
    return false;
  }
}

function verifyPollerLeader(configDir, opts = {}) {
  const leaderFile = path.join(configDir, 'poller-leader.json');
  const pid = Number(opts.pid) || process.pid;
  const ideSessionId = String(opts.ideSessionId || '');
  const now = Number(opts.now) || Date.now();
  const ttlMs = Math.max(4000, Number(opts.ttlMs) || LEADER_TTL_MS);
  try {
    if (!fs.existsSync(leaderFile)) return false;
    const cur = JSON.parse(fs.readFileSync(leaderFile, 'utf8'));
    if (!cur || Number(cur.pid) !== pid) return false;
    if (ideSessionId && cur.ideSessionId && cur.ideSessionId !== ideSessionId) return false;
    if ((now - Number(cur.ts || 0)) > ttlMs) return false;
    return true;
  } catch (_) {
    return false;
  }
}

function releasePollerLeader(configDir, opts = {}) {
  const leaderFile = path.join(configDir, 'poller-leader.json');
  const lockFile = path.join(configDir, 'poller-leader.lock');
  const pid = Number(opts.pid) || process.pid;
  const ideSessionId = String(opts.ideSessionId || '');
  try {
    withFileLockSync(lockFile, () => {
      if (!fs.existsSync(leaderFile)) return;
      try {
        const cur = JSON.parse(fs.readFileSync(leaderFile, 'utf8'));
        if (cur && Number(cur.pid) === pid && (!ideSessionId || !cur.ideSessionId || cur.ideSessionId === ideSessionId)) {
          fs.unlinkSync(leaderFile);
        }
      } catch (_) {}
    });
  } catch (_) {}
}

function recordRunnerSession(configDir, { sessionId, agentId, wsId, cwd, now = Date.now() }) {
  const sid = String(sessionId || '').trim();
  const aid = String(agentId || '').trim().toLowerCase();
  const wid = String(wsId || '').trim().toLowerCase();
  if (!sid || !aid || !wid) return false;

  const sessFile = path.join(configDir, 'runner-sessions.json');
  const lockFile = path.join(configDir, 'runner-sessions.lock');

  try {
    withFileLockSync(lockFile, () => {
      let map = {};
      try {
        if (fs.existsSync(sessFile)) {
          const parsed = JSON.parse(fs.readFileSync(sessFile, 'utf8'));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            map = parsed;
          }
        }
      } catch (_) {}

      const cutoff = now - SESSION_TTL_MS;
      const entries = Object.entries(map)
        .filter(([k, v]) => k && v && typeof v === 'object' && Number(v.updatedAt || 0) > cutoff);

      const nextMap = {};
      for (const [k, v] of entries) {
        nextMap[k] = v;
      }
      const prev = nextMap[sid];
      nextMap[sid] = {
        agentId: aid,
        wsId: wid,
        cwd: String(cwd || ''),
        createdAt: (prev && Number(prev.createdAt)) || now,
        updatedAt: now
      };

      const keysSorted = Object.keys(nextMap).sort(
        (a, b) => Number(nextMap[b].updatedAt || 0) - Number(nextMap[a].updatedAt || 0)
      );
      const trimmed = {};
      for (const k of keysSorted.slice(0, MAX_STORED_SESSIONS)) {
        trimmed[k] = nextMap[k];
      }
      writeJsonAtomicSync(sessFile, trimmed);
    });
    return true;
  } catch (_) {
    return false;
  }
}

function verifyRunnerSessionOwnership(configDir, { sessionId, agentId, wsId, now = Date.now() }) {
  const sid = String(sessionId || '').trim();
  const aid = String(agentId || '').trim().toLowerCase();
  const wid = String(wsId || '').trim().toLowerCase();
  if (!sid || !aid || !wid) return false;

  const sessFile = path.join(configDir, 'runner-sessions.json');
  try {
    if (!fs.existsSync(sessFile)) return false;
    const map = JSON.parse(fs.readFileSync(sessFile, 'utf8'));
    if (!map || typeof map !== 'object') return false;
    const entry = map[sid];
    if (!entry || typeof entry !== 'object' || !entry.wsId) return false;
    if (String(entry.agentId || '').toLowerCase() !== aid) return false;
    if ((now - Number(entry.updatedAt || 0)) > SESSION_TTL_MS) return false;
    const storedWid = String(entry.wsId || '').toLowerCase();
    if (storedWid === wid) return true;
    if (entry.cwd) {
      const canon = canonicalizeLocalWorkspacePath(entry.cwd);
      if (canon.normKey) {
        const id12 = String(computeWorkspaceId(canon.normKey) || '').toLowerCase();
        const idRec = (recentWorkspaces && typeof recentWorkspaces.computeRecentWsId === 'function')
          ? String(recentWorkspaces.computeRecentWsId(canon.normKey) || '').toLowerCase()
          : '';
        if (id12 === wid || (idRec && idRec === wid)) return true;
      }
    }
    return false;
  } catch (_) {
    return false;
  }
}

function lookupWorkspaceIdByRunnerSession(configDir, sessionId, now = Date.now()) {
  const sid = String(sessionId || '').trim();
  if (!configDir || !sid) return '';
  const sessFile = path.join(configDir, 'runner-sessions.json');
  try {
    if (!fs.existsSync(sessFile)) return '';
    const map = JSON.parse(fs.readFileSync(sessFile, 'utf8'));
    if (!map || typeof map !== 'object') return '';
    const entry = map[sid];
    if (!entry || typeof entry !== 'object' || !entry.wsId) return '';
    if ((now - Number(entry.updatedAt || 0)) > SESSION_TTL_MS) return '';
    return String(entry.wsId || '').trim().toLowerCase();
  } catch (_) {
    return '';
  }
}

module.exports = {
  HOOK_VERSION,
  HOOK_BUILD,
  WORKSPACE_TTL_MS,
  LEADER_TTL_MS,
  SESSION_TTL_MS,
  RUNNER_REPLAY_WINDOW,
  isPidAlive,
  isTransientLockError,
  computeCurrentBootEpochMs,
  acquireExclusiveLock,
  withExclusiveLock,
  withExclusiveLockAsync,
  withFileLockSync,
  writeJsonAtomicSync,
  nextLockedOutSeq,
  nextLockedWatcherOutSeq,
  isClassicIdeOpen,
  decryptWithLockedRunnerReplay,
  readPendingAcks,
  recordPendingAcks,
  clearPendingAcks,
  canonicalizeLocalWorkspacePath,
  computeWorkspaceId,
  isRemoteOrVirtualWorkspaceFolder,
  writeWindowWorkspaceHeartbeat,
  removeWindowWorkspaceHeartbeat,
  listLiveWorkspaces,
  listActiveWorkspaces,
  resolveAllowedWorkspace,
  tryAcquireOrRenewPollerLeader,
  verifyPollerLeader,
  releasePollerLeader,
  recordRunnerSession,
  verifyRunnerSessionOwnership,
  lookupWorkspaceIdByRunnerSession
};
