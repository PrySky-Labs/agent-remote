'use strict';
/**
 * Shared 3 x 30-Day Reactivation Ledger across IDE, Antigravity App, and CLI.
 *
 * Pure ASCII / English source (Rule #20). Zero external dependencies.
 * Persists `<configDir>/reactivation-state.json` atomically via `.tmp` rename with
 * zero writes to `context.globalState` on IDE startup (preserving `cohort=d0`).
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const HOOK_VERSION = '2.1.2';
const HOOK_BUILD = 2102;
const REACTIVATION_FILENAME = 'reactivation-state.json';
const REACTIVATION_LOCK_FILENAME = 'reactivation-state.lock';
const MAX_REACTIVATION_CYCLES = 3;
const REACTIVATION_CYCLE_MS = 30 * 86400000;
const AUTO_COLLAPSE_SNOOZE_MS = 24 * 3600000;
const AUTO_COLLAPSE_REPEAT_SNOOZE_MS = 7 * 86400000;
const PENDING_OFFER_TTL_MS = 60 * 1000;
const SILENT_PAIRED_WAIT_MS = 7 * 86400000;
const HOOK_FIRST_CYCLE_MIN_MS = 3 * 86400000;
const HOOK_SESSION_GAP_MS = 2 * 3600000;
const IDE_ALIVE_SUPPRESS_HOOK_MS = 24 * 3600000;

function sleepShortMs(ms) {
  const waitMs = Math.max(1, Math.min(30, Number(ms) || 20));
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
  } catch (_) {
    const end = Date.now() + waitMs;
    while (Date.now() < end) { /* short spin fallback */ }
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

function createDefaultReactivationState() {
  return {
    cycleCount: 0,
    nextEligibleAt: 0,
    autoCollapseSnoozeUntil: 0,
    autoCollapseCount: 0,
    disabledForever: false,
    firstMobileCommandAt: 0,
    pairedSinceAt: 0,
    firstSeenAt: 0,
    pendingOfferAt: 0,
    lastShownAt: 0,
    lastShownEnv: '',
    hookSessionsCount: 0,
    lastHookSessionAt: 0
  };
}

function getReactivationFilePath(configDir) {
  return path.join(configDir, REACTIVATION_FILENAME);
}

function normalizeReactivationState(raw) {
  const base = createDefaultReactivationState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  return {
    cycleCount: Math.max(0, Math.floor(Number(raw.cycleCount) || 0)),
    nextEligibleAt: Math.max(0, Number(raw.nextEligibleAt) || 0),
    autoCollapseSnoozeUntil: Math.max(0, Number(raw.autoCollapseSnoozeUntil) || 0),
    autoCollapseCount: Math.max(0, Math.floor(Number(raw.autoCollapseCount) || 0)),
    disabledForever: raw.disabledForever === true,
    firstMobileCommandAt: Math.max(0, Number(raw.firstMobileCommandAt) || 0),
    pairedSinceAt: Math.max(0, Number(raw.pairedSinceAt) || 0),
    firstSeenAt: Math.max(0, Number(raw.firstSeenAt) || 0),
    pendingOfferAt: Math.max(0, Number(raw.pendingOfferAt) || 0),
    lastShownAt: Math.max(0, Number(raw.lastShownAt) || 0),
    lastShownEnv: String(raw.lastShownEnv || '').slice(0, 40),
    hookSessionsCount: Math.max(0, Math.floor(Number(raw.hookSessionsCount) || 0)),
    lastHookSessionAt: Math.max(0, Number(raw.lastHookSessionAt) || 0)
  };
}

function readReactivationState(configDir) {
  if (!configDir) return createDefaultReactivationState();
  const file = getReactivationFilePath(configDir);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const trimmed = String(raw || '').trim();
      if (!trimmed) {
        return Object.assign(createDefaultReactivationState(), { exists: true, readError: true });
      }
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return Object.assign(createDefaultReactivationState(), { exists: true, readError: true });
      }
      return Object.assign(normalizeReactivationState(parsed), { exists: true, readError: false });
    } catch (err) {
      const code = err && err.code;
      if (code === 'ENOENT') {
        return createDefaultReactivationState();
      }
      if ((code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') && attempt < 2) {
        sleepShortMs(20);
        continue;
      }
      return Object.assign(createDefaultReactivationState(), { exists: true, readError: true });
    }
  }
  return Object.assign(createDefaultReactivationState(), { exists: true, readError: true });
}

function writeReactivationStateUnlocked(configDir, patchOrUpdater) {
  const prev = readReactivationState(configDir);
  // Theme C (2A-4): "Read Error != Empty" — refuse to overwrite an unreadable/corrupt existing ledger!
  if (prev && prev.readError === true) {
    return prev;
  }
  const patch = typeof patchOrUpdater === 'function' ? patchOrUpdater(prev) : patchOrUpdater;
  const next = normalizeReactivationState(Object.assign({}, prev, patch || {}));
  const file = getReactivationFilePath(configDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const rand = Math.random().toString(36).slice(2, 8);
  const tmp = `${file}.${process.pid}.${rand}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.renameSync(tmp, file);
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      const code = err && err.code;
      if ((code === 'EPERM' || code === 'EBUSY') && attempt < 2) {
        sleepShortMs(20);
        continue;
      }
      break;
    }
  }
  if (lastErr) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw lastErr;
  }
  return Object.assign(next, { exists: true, readError: false });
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

function standaloneEvictReactivationLock(lockFile, staleMs = 5000) {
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

function standaloneAcquireReactivationLock(lockFile, staleMs = 5000, timeoutMs = 1200) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const start = Date.now();
  const deadline = start + Math.max(0, Number(timeoutMs) || 0);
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
        return { acquired: false, error: err || new Error('Lock open failed'), release: () => false };
      }
      if (err.code === 'EEXIST' && standaloneEvictReactivationLock(lockFile, staleMs)) {
        continue;
      }
      if (Date.now() >= deadline) {
        const te = new Error(`Lock timeout: ${path.basename(lockFile)}`);
        te.code = 'LOCK_TIMEOUT';
        return { acquired: false, error: te, release: () => false };
      }
      sleepShortMs(8);
    }
  }
}

function withReactivationLock(configDir, fn, opts = {}) {
  const staleMs = opts && opts.staleMs !== undefined ? Number(opts.staleMs) : 5000;
  const timeoutMs = opts && opts.timeoutMs !== undefined ? Number(opts.timeoutMs) : 1200;
  const lockFile = path.join(configDir, REACTIVATION_LOCK_FILENAME);
  const coord = opts && opts.forceStandaloneLock ? null : loadCoordLazy();
  if (coord && typeof coord.withExclusiveLock === 'function') {
    return coord.withExclusiveLock(lockFile, { staleMs, timeoutMs }, fn);
  }
  const lock = standaloneAcquireReactivationLock(lockFile, staleMs, timeoutMs);
  if (!lock.acquired) {
    throw lock.error || Object.assign(new Error('Lock timeout: reactivation-state.lock'), { code: 'LOCK_TIMEOUT' });
  }
  try {
    return fn(lock);
  } finally {
    lock.release();
  }
}

function writeReactivationState(configDir, patchOrUpdater, opts = {}) {
  try {
    if (!configDir) return createDefaultReactivationState();
    if (opts && opts.skipLock === true) {
      return writeReactivationStateUnlocked(configDir, patchOrUpdater);
    }
    return withReactivationLock(
      configDir,
      () => writeReactivationStateUnlocked(configDir, patchOrUpdater),
      opts
    );
  } catch (_) {
    return Object.assign({}, readReactivationState(configDir), { writeError: true });
  }
}

function markFirstMobileCommand(configDir, now = Date.now()) {
  try {
    if (!configDir) return null;
    const cur = readReactivationState(configDir);
    if (cur.firstMobileCommandAt > 0) return cur;
    const ts = Number(now) > 0 ? Number(now) : Date.now();
    return writeReactivationState(configDir, { firstMobileCommandAt: ts });
  } catch (_) {
    return null;
  }
}

function ensurePairedSince(configDir, isPaired, now = Date.now()) {
  try {
    if (!configDir) return null;
    const cur = readReactivationState(configDir);
    const ts = Number(now) > 0 ? Number(now) : Date.now();
    if (isPaired) {
      if (cur.pairedSinceAt > 0) return cur;
      return writeReactivationState(configDir, { pairedSinceAt: ts });
    }
    if (cur.pairedSinceAt > 0) {
      return writeReactivationState(configDir, { pairedSinceAt: 0 });
    }
    return cur;
  } catch (_) {
    return null;
  }
}

function ensureFirstSeen(configDir, now = Date.now()) {
  try {
    if (!configDir) return null;
    const cur = readReactivationState(configDir);
    if (cur.readError || cur.firstSeenAt > 0) return cur;
    const ts = Number(now) > 0 ? Number(now) : Date.now();
    const firstTs = cur.lastHookSessionAt > 0 ? Math.min(cur.lastHookSessionAt, ts) : ts;
    return writeReactivationState(configDir, { firstSeenAt: firstTs });
  } catch (_) {
    return null;
  }
}

function recordHookDesktopSession(configDir, now = Date.now()) {
  try {
    if (!configDir) return createDefaultReactivationState();
    const cur = readReactivationState(configDir);
    if (cur.readError || cur.disabledForever || cur.firstMobileCommandAt > 0) return cur;
    const ts = Number(now) > 0 ? Number(now) : Date.now();
    const firstTs = cur.firstSeenAt > 0
      ? cur.firstSeenAt
      : (cur.lastHookSessionAt > 0 ? Math.min(cur.lastHookSessionAt, ts) : ts);
    if (cur.lastHookSessionAt <= 0 || (ts - cur.lastHookSessionAt) >= HOOK_SESSION_GAP_MS) {
      return writeReactivationState(configDir, {
        firstSeenAt: firstTs,
        hookSessionsCount: Math.min(50, cur.hookSessionsCount + 1),
        lastHookSessionAt: ts
      });
    }
    if (cur.firstSeenAt <= 0) {
      return writeReactivationState(configDir, { firstSeenAt: firstTs });
    }
    return cur;
  } catch (_) {
    return readReactivationState(configDir);
  }
}

function computeOutcomePatch(cur, choiceKind, ts, cleanEnv) {
  if (choiceKind === 'auto_collapse' || choiceKind === 'hook_shown') {
    const prevCollapses = Math.max(0, Math.floor(Number(cur.autoCollapseCount) || 0));
    if (prevCollapses === 0) {
      return {
        autoCollapseCount: 1,
        autoCollapseSnoozeUntil: ts + AUTO_COLLAPSE_SNOOZE_MS,
        pendingOfferAt: 0,
        lastShownAt: ts,
        lastShownEnv: cleanEnv
      };
    }
    if (prevCollapses === 1) {
      return {
        autoCollapseCount: 2,
        autoCollapseSnoozeUntil: ts + AUTO_COLLAPSE_REPEAT_SNOOZE_MS,
        pendingOfferAt: 0,
        lastShownAt: ts,
        lastShownEnv: cleanEnv
      };
    }
    // 3rd consecutive unseen dismissal/hook show in the same cycle consumes 1 monthly cycle (+30d)
    const nextCount = cur.cycleCount + 1;
    return {
      cycleCount: nextCount,
      nextEligibleAt: ts + REACTIVATION_CYCLE_MS,
      autoCollapseSnoozeUntil: 0,
      autoCollapseCount: 0,
      disabledForever: nextCount >= MAX_REACTIVATION_CYCLES ? true : cur.disabledForever,
      pendingOfferAt: 0,
      lastShownAt: ts,
      lastShownEnv: cleanEnv
    };
  }
  if (choiceKind === 'turn_off') {
    return {
      disabledForever: true,
      autoCollapseSnoozeUntil: 0,
      autoCollapseCount: 0,
      pendingOfferAt: 0,
      lastShownAt: ts,
      lastShownEnv: cleanEnv
    };
  }
  // Explicit 'try' ([Try It]) or 'remind_month' ([Not Now]): consumes 1 monthly cycle (+30d)
  const nextCount = cur.cycleCount + 1;
  return {
    cycleCount: nextCount,
    nextEligibleAt: ts + REACTIVATION_CYCLE_MS,
    autoCollapseSnoozeUntil: 0,
    autoCollapseCount: 0,
    disabledForever: nextCount >= MAX_REACTIVATION_CYCLES ? true : cur.disabledForever,
    pendingOfferAt: 0,
    lastShownAt: ts,
    lastShownEnv: cleanEnv
  };
}

function applyReactivationOutcome(configDir, choiceKind, now = Date.now(), envName = 'ide') {
  const ts = Number(now) > 0 ? Number(now) : Date.now();
  const cleanEnv = String(envName || 'ide').slice(0, 40);
  return writeReactivationState(configDir, (cur) => computeOutcomePatch(cur, choiceKind, ts, cleanEnv));
}

function isIdeAliveWithin(configDir, maxAgeMs = IDE_ALIVE_SUPPRESS_HOOK_MS, now = Date.now()) {
  try {
    if (!configDir) return false;
    const f = path.join(configDir, 'ide-alive.json');
    if (!fs.existsSync(f)) return false;
    const parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
    const ts = Number(parsed && parsed.ts) || 0;
    return ts > 0 && (now - ts) >= 0 && (now - ts) < maxAgeMs;
  } catch (_) {
    return false;
  }
}

function evaluateAndConsumeHookReactivation(configDir, opts = {}) {
  try {
    if (!configDir) return { show: false, kind: '' };
    const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
    if (isIdeAliveWithin(configDir, IDE_ALIVE_SUPPRESS_HOOK_MS, now)) {
      return { show: false, kind: '' };
    }
    return withReactivationLock(configDir, () => {
      const ledger = readReactivationState(configDir);
      if (ledger.readError || ledger.disabledForever || ledger.firstMobileCommandAt > 0) {
        return { show: false, kind: '' };
      }
      if (ledger.cycleCount >= MAX_REACTIVATION_CYCLES) {
        return { show: false, kind: '' };
      }
      if (ledger.nextEligibleAt > now || ledger.autoCollapseSnoozeUntil > now) {
        return { show: false, kind: '' };
      }
      const pendingAt = Number(ledger.pendingOfferAt || 0);
      if (pendingAt > 0 && (now - pendingAt) >= 0 && (now - pendingAt) < PENDING_OFFER_TTL_MS) {
        return { show: false, kind: '' };
      }
      const lastShown = Number(ledger.lastShownAt || 0);
      if (lastShown > 0 && (now - lastShown) >= 0 && (now - lastShown) < 24 * 3600 * 1000) {
        return { show: false, kind: '' };
      }

      const isPaired = Boolean(opts.isPaired);
      const envName = String(opts.envName || 'antigravity-app').slice(0, 40);

      if (isPaired) {
        if (ledger.pairedSinceAt > 0 && (now - ledger.pairedSinceAt) >= SILENT_PAIRED_WAIT_MS) {
          const wr = writeReactivationStateUnlocked(configDir, (cur) =>
            computeOutcomePatch(cur, 'hook_shown', now, envName)
          );
          if (!wr || wr.readError || wr.writeError) return { show: false, kind: '' };
          return { show: true, kind: 'silent_paired' };
        }
        return { show: false, kind: '' };
      }

      const sessionRecords = Math.max(
        ledger.hookSessionsCount,
        Math.max(0, Number(opts.extraSessionCount) || 0)
      );
      let coldPairHintShownAt = Math.max(0, Number(opts.coldPairHintShownAt) || 0);
      let backfilledColdPairHintShownAt = 0;
      if (coldPairHintShownAt <= 0) {
        const effectiveFirstSeen = ledger.firstSeenAt > 0
          ? ledger.firstSeenAt
          : (ledger.lastHookSessionAt > 0 ? ledger.lastHookSessionAt : 0);
        if (
          effectiveFirstSeen > 0 &&
          (now - effectiveFirstSeen) >= IDE_ALIVE_SUPPRESS_HOOK_MS &&
          sessionRecords >= 3
        ) {
          coldPairHintShownAt = effectiveFirstSeen;
          backfilledColdPairHintShownAt = effectiveFirstSeen;
        } else {
          return { show: false, kind: '' };
        }
      }
      const sinceColdHintMs = now - coldPairHintShownAt;
      const eligibleUnpaired =
        backfilledColdPairHintShownAt > 0 ||
        sinceColdHintMs >= REACTIVATION_CYCLE_MS ||
        (ledger.cycleCount === 0 && sinceColdHintMs >= HOOK_FIRST_CYCLE_MIN_MS && sessionRecords >= 3);

      if (!eligibleUnpaired) {
        return { show: false, kind: '' };
      }

      const wr = writeReactivationStateUnlocked(configDir, (cur) => {
        const patch = computeOutcomePatch(cur, 'hook_shown', now, envName);
        if (backfilledColdPairHintShownAt > 0 && cur.firstSeenAt <= 0) {
          patch.firstSeenAt = backfilledColdPairHintShownAt;
        }
        return patch;
      });
      if (!wr || wr.readError || wr.writeError) return { show: false, kind: '' };
      return backfilledColdPairHintShownAt > 0
        ? { show: true, kind: 'unpaired', backfilledColdPairHintShownAt }
        : { show: true, kind: 'unpaired' };
    }, opts);
  } catch (_) {
    return { show: false, kind: '' };
  }
}

module.exports = {
  HOOK_VERSION,
  HOOK_BUILD,
  REACTIVATION_FILENAME,
  REACTIVATION_LOCK_FILENAME,
  MAX_REACTIVATION_CYCLES,
  REACTIVATION_CYCLE_MS,
  AUTO_COLLAPSE_SNOOZE_MS,
  AUTO_COLLAPSE_REPEAT_SNOOZE_MS,
  PENDING_OFFER_TTL_MS,
  SILENT_PAIRED_WAIT_MS,
  HOOK_FIRST_CYCLE_MIN_MS,
  HOOK_SESSION_GAP_MS,
  IDE_ALIVE_SUPPRESS_HOOK_MS,
  createDefaultReactivationState,
  getReactivationFilePath,
  readReactivationState,
  writeReactivationState,
  withReactivationLock,
  markFirstMobileCommand,
  ensurePairedSince,
  ensureFirstSeen,
  recordHookDesktopSession,
  computeOutcomePatch,
  applyReactivationOutcome,
  isIdeAliveWithin,
  evaluateAndConsumeHookReactivation
};
