'use strict';
/**
 * Shared Workstation Phone Inbox Journal & Cross-Environment Copy Cursors (Stage 1, v2.0.39)
 *
 * Zero external dependencies. 100% pure ASCII / English source code (Rule #20).
 * Localized strings are loaded from `hook-i18n.json` (`phoneInbox`).
 *
 * Architecture:
 *  1. First environment where the user returns atomically dequeues queued street prompts
 *     from `/v2/pc/dequeue-prompt`, appends full records into `<cfgDir>/phone-inbox.jsonl`
 *     (`72h` retention, `<= 200` entries), advances its own cursor, and executes them.
 *  2. Any subsequent environment opened on the same PC reads unseen entries from
 *     `<cfgDir>/phone-inbox.jsonl` via `<cfgDir>/phone-inbox-cursor.<env>.json` and presents
 *     full timestamped copies once with "Already opened in <Env> at <HH:mm> -- run again?"
 *     (never re-executing automatically unless the user explicitly asks).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
let reactivationLedger = null;
try {
  reactivationLedger = require('./reactivation-ledger');
} catch (_) {}
let coord = null;
for (const cand of ['./multi-window-coord', '../lib/multi-window-coord', '../extension/lib/multi-window-coord']) {
  try {
    coord = require(cand);
    break;
  } catch (_) {}
}

const HOOK_VERSION = '2.0.41';
const HOOK_BUILD = 2041;
const INBOX_RETENTION_MS = 72 * 60 * 60 * 1000;
const INBOX_MAX_ITEMS = 200;
const UNDECRYPTED_MAX_ITEMS = 50;
const LOCK_STALE_MS = 10000;
const LOCK_WAIT_BUDGET_MS = 1200;
const VERSION_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_CLI_UPDATE_CMD = 'npm install -g github:PrySky-Labs/agent-remote && agent-remote setup';
const VALID_BG_STATUSES = new Set(['running', 'done', 'error', 'replay_skipped', 'needs_workspace_choice']);

const PHONE_INBOX_EN = {
  fromPhone: 'From phone',
  justNow: 'just now',
  minAgo: '{n}m ago',
  hrAgo: '{n}h ago',
  alreadyOpened: 'Already opened in {env} \u00b7 {time} \u2014 run again?',
  alreadyExecutedBg: 'Already executed in the background by Agent Remote \u00b7 {time} \u2014 do not run again unless explicitly requested.',
  decryptFailed: 'Could not decrypt message \u2014 open it on your phone.',
  hookOutdated: 'Agent Remote outdated ({cur} \u2192 {latest}): open your IDE once or run: {cmd}'
};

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

function sleepSyncMs(ms) {
  try {
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, Math.max(1, ms));
  } catch (_) {}
}

function writeAtomicSync(targetPath, content) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const rand = Math.random().toString(36).slice(2, 8);
  const tmp = `${targetPath}.${process.pid}.${rand}.tmp`;
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.renameSync(tmp, targetPath);
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      const code = err && err.code;
      if ((code === 'EPERM' || code === 'EBUSY') && attempt < 2) {
        sleepSyncMs(25);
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

function standaloneTryEvictWithGuard(lockFile, staleMs) {
  const inspect = (tsNow) => {
    let st = null;
    try {
      st = fs.statSync(lockFile);
    } catch (e) {
      if (e && e.code === 'ENOENT') return { missing: true, isStale: false, lockTok: '', mtimeMs: 0 };
      return { missing: false, isStale: false, lockTok: '', mtimeMs: 0 };
    }
    const mtimeMs = Number(st.mtimeMs || 0);
    let lockPid = 0;
    let lockTs = 0;
    let lockTok = '';
    let parseOk = false;
    try {
      const parsed = JSON.parse(fs.readFileSync(lockFile, 'utf8').trim());
      if (parsed && typeof parsed === 'object') {
        parseOk = true;
        lockPid = Number(parsed.pid) || 0;
        lockTs = Number(parsed.ts || parsed.startedAt) || 0;
        lockTok = typeof parsed.token === 'string' ? parsed.token : '';
      }
    } catch (_) {}
    const refTs = parseOk && lockTs > 0 ? lockTs : mtimeMs;
    const deadAge = Math.max(tsNow - mtimeMs, lockTs > 0 ? (tsNow - lockTs) : 0);
    const isStale = !parseOk
      ? (tsNow - mtimeMs) > Math.max(3000, staleMs)
      : ((tsNow - refTs) > staleMs || (lockPid > 0 && lockPid !== process.pid && !isPidAlive(lockPid) && deadAge > 500));
    return { missing: false, isStale, parseOk, lockPid, lockTs, lockTok, mtimeMs };
  };

  const now0 = Date.now();
  const pre = inspect(now0);
  if (pre.missing) return true;
  if (!pre.isStale) return false;

  const evictGuard = `${lockFile}.evict`;
  let guardHeld = false;
  for (let a = 0; a < 2; a++) {
    try {
      const gfd = fs.openSync(evictGuard, 'wx', 0o600);
      try { fs.writeSync(gfd, JSON.stringify({ pid: process.pid, ts: Date.now() }), 0, 'utf8'); } finally { fs.closeSync(gfd); }
      guardHeld = true;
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
  if (!guardHeld) return false;

  try {
    const inside = inspect(Date.now());
    if (inside.missing) return true;
    if (!inside.isStale) return false;
    if (pre.lockTok) {
      if (inside.lockTok !== pre.lockTok) return false;
    } else if (pre.parseOk) {
      if (!inside.parseOk || inside.lockTok || inside.lockPid !== pre.lockPid || inside.lockTs !== pre.lockTs) {
        return false;
      }
    } else if (inside.parseOk || inside.lockTok || (Date.now() - inside.mtimeMs) <= Math.max(3000, staleMs)) {
      return false;
    }
    const trash = `${lockFile}.stale.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    try {
      fs.renameSync(lockFile, trash);
    } catch (eRen) {
      if (eRen && eRen.code === 'ENOENT') return true;
      return false;
    }
    try { fs.unlinkSync(trash); } catch (_) {}
    return true;
  } finally {
    try { fs.unlinkSync(evictGuard); } catch (_) {}
  }
}

function standaloneAcquireExclusiveLock(lockFile, staleMs = LOCK_STALE_MS, timeoutMs = LOCK_WAIT_BUDGET_MS) {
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
      if (err.code === 'EEXIST' && standaloneTryEvictWithGuard(lockFile, staleMs)) {
        continue;
      }
      if (Date.now() >= deadline) {
        const timeoutErr = new Error(`Lock timeout: ${path.basename(lockFile)}`);
        timeoutErr.code = 'LOCK_TIMEOUT';
        return { acquired: false, error: timeoutErr, release: () => false };
      }
      sleepSyncMs(8);
    }
  }
}

function withInboxLock(cfgDir, fn, opts = {}) {
  fs.mkdirSync(cfgDir, { recursive: true });
  const lockFile = path.join(cfgDir, 'phone-inbox.lock');
  const staleMs = opts && opts.staleMs !== undefined ? Number(opts.staleMs) : LOCK_STALE_MS;
  const timeoutMs = opts && opts.timeoutMs !== undefined ? Number(opts.timeoutMs) : LOCK_WAIT_BUDGET_MS;

  if (coord && typeof coord.withExclusiveLock === 'function') {
    return coord.withExclusiveLock(lockFile, { staleMs, timeoutMs }, fn);
  }
  const lock = standaloneAcquireExclusiveLock(lockFile, staleMs, timeoutMs);
  if (!lock.acquired) {
    throw lock.error || Object.assign(new Error('Lock timeout: phone-inbox.lock'), { code: 'LOCK_TIMEOUT' });
  }
  try {
    return fn();
  } finally {
    lock.release();
  }
}

function sanitizeEnvKey(raw) {
  const clean = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
  return clean.slice(0, 24) || 'antigravity-app';
}

function resolveClaimedEnvKey(platform, input) {
  const plat = String(platform || '').trim().toLowerCase();
  if (plat === 'ide') return 'ide';
  if (plat === 'claude') return 'claude-cli';
  if (plat === 'cursor') return 'cursor';
  if (plat === 'kiro') return 'kiro';
  if (plat === 'codex') return 'codex';
  if (plat === 'gemini-cli') return 'gemini-cli';
  if (plat === 'grok') return 'grok';
  const tp = String(
    (input && (input.transcriptPath || input.transcript_path || input.artifactDirectoryPath)) || ''
  );
  if (/[/\\]antigravity-ide[/\\]/i.test(tp)) return 'ide';
  if (/[/\\]antigravity-cli[/\\]/i.test(tp)) return 'antigravity-cli';
  return 'antigravity-app';
}

const ENV_DISPLAY_NAMES = {
  'antigravity-app': 'Antigravity',
  'antigravity-cli': 'Antigravity CLI',
  'away_watcher': 'Agent Remote Background',
  'away-watcher': 'Agent Remote Background',
  'claude-cli': 'Claude Code',
  'cursor': 'Cursor',
  'kiro': 'Kiro',
  'codex': 'Codex CLI',
  'gemini-cli': 'Gemini CLI',
  'grok': 'Grok Build'
};

function resolveEnvDisplayLabel(envKey, explicitLabel = '') {
  const trimmed = String(explicitLabel || '').trim();
  const key = sanitizeEnvKey(envKey);
  if (Object.prototype.hasOwnProperty.call(ENV_DISPLAY_NAMES, key)) {
    return ENV_DISPLAY_NAMES[key];
  }
  if (key === 'ide') return trimmed || 'IDE';
  return trimmed || 'Antigravity';
}

function getInboxFilePath(cfgDir) {
  return path.join(cfgDir, 'phone-inbox.jsonl');
}

function getUndecryptedFilePath(cfgDir) {
  return path.join(cfgDir, 'phone-inbox-undecrypted.jsonl');
}

function getCursorFilePath(cfgDir, envKey) {
  return path.join(cfgDir, `phone-inbox-cursor.${sanitizeEnvKey(envKey)}.json`);
}

function readInboxEntriesUnlocked(cfgDir, now = Date.now()) {
  const file = getInboxFilePath(cfgDir);
  if (!fs.existsSync(file)) return [];
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (_) {
    return [];
  }
  const cutoff = now - INBOX_RETENTION_MS;
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (!obj || typeof obj !== 'object') continue;
      const qid = Number(obj.queueId) || 0;
      const sentAt = Number(obj.sentAt) || Number(obj.claimedAt) || 0;
      if (qid <= 0 || sentAt < cutoff) continue;
      const rawBgStatus = String(obj.bgStatus || '').trim().toLowerCase();
      const bgStatus = VALID_BG_STATUSES.has(rawBgStatus) ? rawBgStatus : '';
      out.push({
        queueId: qid,
        sentAt,
        claimedAt: Number(obj.claimedAt) || sentAt,
        claimedEnv: sanitizeEnvKey(obj.claimedEnv),
        claimedEnvLabel: String(obj.claimedEnvLabel || resolveEnvDisplayLabel(obj.claimedEnv)),
        text: typeof obj.text === 'string' ? obj.text : String(obj.preview || ''),
        preview: typeof obj.preview === 'string' ? obj.preview : String(obj.text || '').slice(0, 200),
        decryptError: Boolean(obj.decryptError),
        alreadyExecutedInBackground: Boolean(obj.alreadyExecutedInBackground),
        bgStatus
      });
    } catch (_) {}
  }
  return out.slice(-INBOX_MAX_ITEMS);
}

function writeInboxEntriesUnlocked(cfgDir, entries) {
  const file = getInboxFilePath(cfgDir);
  const sliced = entries.slice(-INBOX_MAX_ITEMS);
  const body = sliced.length ? (sliced.map(e => JSON.stringify(e)).join('\n') + '\n') : '';
  writeAtomicSync(file, body);
}

function readCursorUnlocked(cfgDir, envKey) {
  const file = getCursorFilePath(cfgDir, envKey);
  if (!fs.existsSync(file)) return { env: sanitizeEnvKey(envKey), seenQueueIds: [], updatedAt: 0 };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const ids = Array.isArray(parsed && parsed.seenQueueIds)
      ? parsed.seenQueueIds.map(n => Number(n) || 0).filter(n => n > 0)
      : [];
    return {
      env: sanitizeEnvKey(envKey),
      seenQueueIds: ids,
      updatedAt: Number(parsed && parsed.updatedAt) || 0
    };
  } catch (_) {
    return { env: sanitizeEnvKey(envKey), seenQueueIds: [], updatedAt: 0 };
  }
}

function writeCursorUnlocked(cfgDir, envKey, seenIdsSet, activeQueueIdsSet, now = Date.now()) {
  const file = getCursorFilePath(cfgDir, envKey);
  const kept = [];
  for (const id of seenIdsSet) {
    if (!activeQueueIdsSet || activeQueueIdsSet.has(id)) {
      kept.push(id);
    }
  }
  writeAtomicSync(
    file,
    JSON.stringify({
      env: sanitizeEnvKey(envKey),
      seenQueueIds: kept.slice(-INBOX_MAX_ITEMS),
      updatedAt: now
    }) + '\n'
  );
}

function appendUndecryptedBackupUnlocked(cfgDir, backupItems, now = Date.now()) {
  if (!Array.isArray(backupItems) || backupItems.length === 0) return;
  const file = getUndecryptedFilePath(cfgDir);
  const cutoff = now - INBOX_RETENTION_MS;
  const existing = [];
  if (fs.existsSync(file)) {
    try {
      for (const ln of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        if (!ln.trim()) continue;
        try {
          const o = JSON.parse(ln);
          const recTs = Number((o && (o.claimedAt || o.failedAt || o.createdAt)) || 0);
          if (o && recTs >= cutoff) existing.push(o);
        } catch (_) {}
      }
    } catch (_) {}
  }
  const seen = new Set(existing.map(x => Number(x.queueId) || 0));
  for (const b of backupItems) {
    const qid = Number(b.queueId) || 0;
    if (qid > 0 && !seen.has(qid)) {
      seen.add(qid);
      existing.push(b);
    }
  }
  const sliced = existing.slice(-UNDECRYPTED_MAX_ITEMS);
  writeAtomicSync(file, sliced.map(x => JSON.stringify(x)).join('\n') + '\n');
}

function appendUndecryptedBackup(cfgDir, backupItems, now = Date.now(), opts = {}) {
  if (!cfgDir || !Array.isArray(backupItems) || backupItems.length === 0) return;
  return withInboxLock(cfgDir, () => appendUndecryptedBackupUnlocked(cfgDir, backupItems, now), opts);
}

function hasClaimedQueueId(cfgDir, queueId, now = Date.now()) {
  const qid = Number(queueId) || 0;
  if (!cfgDir || qid <= 0) return false;
  const entries = readInboxEntriesUnlocked(cfgDir, now);
  return entries.some((e) => e.queueId === qid);
}

function appendClaimedItems(cfgDir, rawItems, opts = {}) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) return [];
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const claimedEnv = sanitizeEnvKey(opts.claimedEnv || 'antigravity-app');
  const claimedEnvLabel = resolveEnvDisplayLabel(claimedEnv, opts.claimedEnvLabel || '');

  return withInboxLock(cfgDir, () => {
    const entries = readInboxEntriesUnlocked(cfgDir, now);
    const byId = new Map(entries.map(e => [e.queueId, e]));
    const added = [];
    const sameEnvExistingIds = [];
    const undecryptedBackups = [];

    for (const item of rawItems) {
      const qid = Number(item && item.queueId) || 0;
      if (qid <= 0) continue;
      if (byId.has(qid)) {
        const existing = byId.get(qid);
        if (existing && existing.claimedEnv === claimedEnv) {
          sameEnvExistingIds.push(qid);
        }
        // Fix 2A-7: NEVER push an already-claimed queueId into `added` for re-execution!
        continue;
      }
      const sentAt = Number(item.sentAt || item.createdAt) || now;
      const claimedAt = Number(item.claimedAt) || now;
      const decryptError = Boolean(item.decryptError);
      const rawBgSt = String(item.bgStatus || opts.bgStatus || '').trim().toLowerCase();
      const isReplaySkipped = rawBgSt === 'replay_skipped';
      const fullText = (decryptError || isReplaySkipped) ? '' : String(item.text || '').trim().slice(0, 16384);
      const preview = (decryptError || isReplaySkipped)
        ? ''
        : fullText.replace(/\s+/g, ' ').trim().slice(0, 200);
      const alreadyBg = Boolean(item.alreadyExecutedInBackground || opts.alreadyExecutedInBackground || isReplaySkipped);
      const effectiveRawBg = rawBgSt || (alreadyBg ? 'done' : '');
      const bgStatus = VALID_BG_STATUSES.has(effectiveRawBg) ? effectiveRawBg : '';
      const rec = {
        queueId: qid,
        sentAt,
        claimedAt,
        claimedEnv,
        claimedEnvLabel,
        text: fullText,
        preview,
        decryptError
      };
      if (alreadyBg) rec.alreadyExecutedInBackground = true;
      if (bgStatus) rec.bgStatus = bgStatus;
      entries.push(rec);
      byId.set(qid, rec);
      if (!isReplaySkipped) {
        added.push(rec);
      } else {
        sameEnvExistingIds.push(qid);
      }
      if (decryptError && item.rawEnvelope) {
        const bkp = {
          queueId: qid,
          sentAt,
          createdAt: sentAt,
          claimedAt,
          failedAt: Number(item.failedAt) || claimedAt,
          claimedEnv,
          senderId: String(item.senderId || ''),
          envelope: item.rawEnvelope
        };
        if (item.lane) bkp.lane = String(item.lane);
        undecryptedBackups.push(bkp);
      }
    }

    const trimmed = entries.slice(-INBOX_MAX_ITEMS);
    writeInboxEntriesUnlocked(cfgDir, trimmed);
    if (undecryptedBackups.length > 0) {
      appendUndecryptedBackupUnlocked(cfgDir, undecryptedBackups, now);
    }

    const activeIds = new Set(trimmed.map(e => e.queueId));
    const cur = readCursorUnlocked(cfgDir, claimedEnv);
    const seen = new Set(cur.seenQueueIds);
    for (const rec of added) seen.add(rec.queueId);
    for (const eid of sameEnvExistingIds) seen.add(eid);
    writeCursorUnlocked(cfgDir, claimedEnv, seen, activeIds, now);

    if (added.length > 0 && reactivationLedger && typeof reactivationLedger.markFirstMobileCommand === 'function') {
      reactivationLedger.markFirstMobileCommand(cfgDir, now);
    }

    return added;
  }, opts.lockOpts);
}

function updateClaimedItemStatus(cfgDir, queueId, patch = {}, now = Date.now()) {
  const qid = Number(queueId) || 0;
  if (!cfgDir || qid <= 0) return false;
  return withInboxLock(cfgDir, () => {
    const entries = readInboxEntriesUnlocked(cfgDir, now);
    let updated = false;
    for (const e of entries) {
      if (e.queueId === qid) {
        if (typeof patch.alreadyExecutedInBackground === 'boolean') {
          e.alreadyExecutedInBackground = patch.alreadyExecutedInBackground;
        }
        if (typeof patch.bgStatus === 'string') {
          const st = patch.bgStatus.trim().toLowerCase();
          if (VALID_BG_STATUSES.has(st)) {
            e.bgStatus = st;
          }
        }
        updated = true;
      }
    }
    if (updated) {
      writeInboxEntriesUnlocked(cfgDir, entries);
    }
    return updated;
  });
}

function consumeUnseenCopiesForEnv(cfgDir, envKey, now = Date.now()) {
  const cleanEnv = sanitizeEnvKey(envKey);
  const inboxFile = getInboxFilePath(cfgDir);
  if (!fs.existsSync(inboxFile)) return [];

  return withInboxLock(cfgDir, () => {
    const entries = readInboxEntriesUnlocked(cfgDir, now);
    if (entries.length === 0) return [];
    const cur = readCursorUnlocked(cfgDir, cleanEnv);
    const seen = new Set(cur.seenQueueIds);
    const unseen = [];

    for (const e of entries) {
      if (e.bgStatus === 'replay_skipped') {
        seen.add(e.queueId);
        continue;
      }
      if (e.claimedEnv === cleanEnv) {
        seen.add(e.queueId);
        continue;
      }
      if (!seen.has(e.queueId)) {
        unseen.push(e);
        seen.add(e.queueId);
      }
    }

    if (unseen.length > 0) {
      const activeIds = new Set(entries.map(e => e.queueId));
      writeCursorUnlocked(cfgDir, cleanEnv, seen, activeIds, now);
    }
    return unseen;
  });
}

function pad2(n) {
  return String(Math.max(0, Math.floor(n))).padStart(2, '0');
}

function formatDayTimeLocal(tsMs) {
  const d = new Date(tsMs);
  return `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatShortClaimTimeLocal(claimedAtMs, nowMs = Date.now()) {
  const d = new Date(claimedAtMs);
  const n = new Date(nowMs);
  const sameDay = d.getFullYear() === n.getFullYear() &&
    d.getMonth() === n.getMonth() &&
    d.getDate() === n.getDate();
  const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (sameDay) return hhmm;
  return `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)} ${hhmm}`;
}

function resolveStrings(locale, i18nBundle) {
  const dict = (i18nBundle && i18nBundle.phoneInbox) || {};
  const loc = String(locale || 'en').toLowerCase();
  return Object.assign({}, PHONE_INBOX_EN, dict[loc] || {});
}

function formatRelativeAge(sentAtMs, nowMs, strings) {
  const s = strings || PHONE_INBOX_EN;
  const diffMin = Math.max(0, Math.round((nowMs - sentAtMs) / 60000));
  if (diffMin < 1) return s.justNow;
  if (diffMin < 60) return String(s.minAgo).replace('{n}', String(diffMin));
  const hrs = Math.max(1, Math.round(diffMin / 60));
  return String(s.hrAgo).replace('{n}', String(hrs));
}

function formatTimestampAndAge(sentAtMs, nowMs = Date.now(), locale = 'en', i18nBundle = null) {
  const s = resolveStrings(locale, i18nBundle);
  const dt = formatDayTimeLocal(sentAtMs);
  const age = formatRelativeAge(sentAtMs, nowMs, s);
  return `${dt} (${age})`;
}

function compareSemver(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('.').map(x => parseInt(x, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split('.').map(x => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

async function checkHookVersionOncePer24h(opts = {}) {
  const cfgDir = opts.cfgDir;
  if (!cfgDir) return null;
  const currentVersion = String(opts.currentVersion || HOOK_VERSION).trim() || HOOK_VERSION;
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const cacheFile = path.join(cfgDir, 'hook-version-check.json');
  let cached = null;
  try {
    if (fs.existsSync(cacheFile)) {
      cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    }
  } catch (_) {
    cached = null;
  }

  let latestVersion = String((cached && cached.latestVersion) || '').trim();
  let cliUpdateCommand = String((cached && cached.cliUpdateCommand) || DEFAULT_CLI_UPDATE_CMD).trim() || DEFAULT_CLI_UPDATE_CMD;
  const checkedAt = Number((cached && cached.checkedAt) || 0);
  const hintVer = String(opts.serverVersionHint || '').trim();

  if (hintVer) {
    if (!latestVersion || compareSemver(hintVer, latestVersion) >= 0) {
      latestVersion = hintVer;
      if ((now - checkedAt) >= VERSION_CHECK_INTERVAL_MS) {
        try {
          writeAtomicSync(cacheFile, JSON.stringify({ checkedAt: now, latestVersion, cliUpdateCommand }) + '\n');
        } catch (_) {}
      }
    }
  } else if ((now - checkedAt) >= VERSION_CHECK_INTERVAL_MS && opts.relayUrl) {
    const fetchImpl = opts.fetchFn || (typeof fetch === 'function' ? fetch : null);
    if (fetchImpl) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 900);
      try {
        const res = await fetchImpl(`${String(opts.relayUrl).replace(/\/+$/, '')}/v2/hook-manifest`, {
          method: 'GET',
          signal: ctrl.signal
        });
        if (res && res.ok) {
          const data = await res.json().catch(() => null);
          const remoteVer = String((data && (data.minHookVersion || data.version)) || '').trim();
          if (remoteVer) latestVersion = remoteVer;
          if (data && typeof data.cliUpdateCommand === 'string' && data.cliUpdateCommand.trim()) {
            cliUpdateCommand = data.cliUpdateCommand.trim();
          }
        }
      } catch (_) {
      } finally {
        clearTimeout(timer);
      }
      try {
        writeAtomicSync(
          cacheFile,
          JSON.stringify({ checkedAt: now, latestVersion: latestVersion || currentVersion, cliUpdateCommand }) + '\n'
        );
      } catch (_) {}
    }
  }

  if (latestVersion && compareSemver(latestVersion, currentVersion) > 0) {
    return {
      outdated: true,
      currentVersion,
      latestVersion,
      cliUpdateCommand
    };
  }
  return null;
}

function buildDeliveryPayload(opts = {}) {
  const primaryItems = Array.isArray(opts.primaryItems) ? opts.primaryItems : [];
  const copyItems = Array.isArray(opts.copyItems) ? opts.copyItems : [];
  const versionNotice = opts.versionNotice || null;
  const extraUserMarkdown = typeof opts.extraUserMarkdown === 'string' ? opts.extraUserMarkdown.trim() : '';
  if (primaryItems.length === 0 && copyItems.length === 0 && !versionNotice && !extraUserMarkdown) {
    return null;
  }

  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const s = resolveStrings(opts.locale || 'en', opts.i18nBundle || null);

  const mdBlocks = [];
  const modelBlocks = [];

  const validPrimary = primaryItems.filter(it => !it.decryptError && it.text);
  const failedPrimary = primaryItems.filter(it => it.decryptError);

  for (const it of primaryItems) {
    const tsAge = `${formatDayTimeLocal(it.sentAt)} (${formatRelativeAge(it.sentAt, now, s)})`;
    if (it.decryptError) {
      mdBlocks.push(`\u26a0\ufe0f **${s.fromPhone} \u00b7 ${tsAge}:** ${s.decryptFailed}`);
    } else {
      mdBlocks.push(`\ud83d\udcf1 **${s.fromPhone} \u00b7 ${tsAge}:**\n${it.text}`);
    }
  }

  if (validPrimary.length > 0) {
    const lines = [
      "[PHONE INBOX] These are the user's own messages sent from their paired phone while away from the PC. Execute them. If they conflict with the user's current message, ask for clarification:"
    ];
    validPrimary.forEach((it, idx) => {
      const tsAge = `${formatDayTimeLocal(it.sentAt)} (${formatRelativeAge(it.sentAt, now, s)})`;
      lines.push(`${idx + 1}. [Sent ${tsAge}]: ${JSON.stringify(it.text)}`);
    });
    modelBlocks.push(lines.join('\n'));
  }

  if (failedPrimary.length > 0) {
    modelBlocks.push(
      `[PHONE INBOX DECRYPTION WARNING] ${failedPrimary.length} queued phone message(s) could not be decrypted locally. Briefly inform the user in one line to open and read the message on their phone.`
    );
  }

  if (copyItems.length > 0) {
    const copyModelLines = [
      "[PHONE INBOX COPY] Full copy of the user's phone message(s) already opened in another environment on this PC. Re-execute ONLY on explicit user request:"
    ];
    copyItems.forEach((it, idx) => {
      const tsAge = `${formatDayTimeLocal(it.sentAt)} (${formatRelativeAge(it.sentAt, now, s)})`;
      const openedTime = formatShortClaimTimeLocal(it.claimedAt, now);
      const envLbl = it.claimedEnvLabel || resolveEnvDisplayLabel(it.claimedEnv);
      const isBgExec = Boolean(it.alreadyExecutedInBackground);
      const openedNote = isBgExec
        ? String(s.alreadyExecutedBg || PHONE_INBOX_EN.alreadyExecutedBg)
            .replace('{env}', envLbl)
            .replace('{time}', openedTime)
        : String(s.alreadyOpened)
            .replace('{env}', envLbl)
            .replace('{time}', openedTime);
      if (it.decryptError) {
        mdBlocks.push(`\u26a0\ufe0f **${s.fromPhone} \u00b7 ${tsAge}:** ${s.decryptFailed}\n\u2139\ufe0f *${openedNote}*`);
        copyModelLines.push(`${idx + 1}. [Sent ${tsAge}, already opened in ${envLbl} at ${openedTime}]: (decryption failed — check on phone)`);
      } else if (isBgExec) {
        mdBlocks.push(`\ud83d\udcf1 **${s.fromPhone} \u00b7 ${tsAge}:**\n${it.text}\n\u2705 *${openedNote}*`);
        copyModelLines.push(`${idx + 1}. [Sent ${tsAge}, ALREADY EXECUTED IN BACKGROUND by ${envLbl} at ${openedTime} (status: ${it.bgStatus || 'done'}) — DO NOT execute again unless the user explicitly asks to re-run]: ${JSON.stringify(it.text)}`);
      } else {
        mdBlocks.push(`\ud83d\udcf1 **${s.fromPhone} \u00b7 ${tsAge}:**\n${it.text}\n\u2139\ufe0f *${openedNote}*`);
        copyModelLines.push(`${idx + 1}. [Sent ${tsAge}, already opened in ${envLbl} at ${openedTime}]: ${JSON.stringify(it.text)}`);
      }
    });
    modelBlocks.push(copyModelLines.join('\n'));
  }

  if (versionNotice && versionNotice.outdated) {
    const verLine = String(s.hookOutdated)
      .replace('{cur}', versionNotice.currentVersion)
      .replace('{latest}', versionNotice.latestVersion)
      .replace('{cmd}', versionNotice.cliUpdateCommand || DEFAULT_CLI_UPDATE_CMD);
    mdBlocks.push(`\ud83d\udd04 *${verLine}*`);
  }

  if (extraUserMarkdown) {
    mdBlocks.push(extraUserMarkdown);
  }

  const userMarkdown = mdBlocks.join('\n\n');
  const modelContext = modelBlocks.length > 0 ? modelBlocks.join('\n\n') : '';

  return {
    userMarkdown,
    modelContext,
    hasMessages: primaryItems.length > 0 || copyItems.length > 0,
    hasVersionNotice: Boolean(versionNotice && versionNotice.outdated)
  };
}

module.exports = {
  HOOK_VERSION,
  HOOK_BUILD,
  INBOX_RETENTION_MS,
  INBOX_MAX_ITEMS,
  LOCK_STALE_MS,
  VERSION_CHECK_INTERVAL_MS,
  DEFAULT_CLI_UPDATE_CMD,
  PHONE_INBOX_EN,
  ENV_DISPLAY_NAMES,
  sanitizeEnvKey,
  resolveClaimedEnvKey,
  resolveEnvDisplayLabel,
  hasClaimedQueueId,
  appendClaimedItems,
  appendUndecryptedBackup,
  updateClaimedItemStatus,
  consumeUnseenCopiesForEnv,
  formatDayTimeLocal,
  formatShortClaimTimeLocal,
  formatTimestampAndAge,
  compareSemver,
  checkHookVersionOncePer24h,
  buildDeliveryPayload,
  withInboxLock,
  writeAtomicSync
};
