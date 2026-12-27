'use strict';
/**
 * Shared 3 x 30-Day Reactivation Ledger across IDE, Antigravity App, and CLI.
 *
 * Pure ASCII / English source (Rule #20). Zero external dependencies.
 * Persists `<configDir>/reactivation-state.json` atomically via `.tmp` rename with
 * zero writes to `context.globalState` on IDE startup (preserving `cohort=d0`).
 */

const fs = require('fs');
const path = require('path');

const REACTIVATION_FILENAME = 'reactivation-state.json';
const MAX_REACTIVATION_CYCLES = 3;
const REACTIVATION_CYCLE_MS = 30 * 86400000;
const AUTO_COLLAPSE_SNOOZE_MS = 24 * 3600000;
const SILENT_PAIRED_WAIT_MS = 7 * 86400000;
const HOOK_FIRST_CYCLE_MIN_MS = 3 * 86400000;
const HOOK_SESSION_GAP_MS = 2 * 3600000;
const IDE_ALIVE_SUPPRESS_HOOK_MS = 24 * 3600000;

function createDefaultReactivationState() {
  return {
    cycleCount: 0,
    nextEligibleAt: 0,
    autoCollapseSnoozeUntil: 0,
    autoCollapseCount: 0,
    disabledForever: false,
    firstMobileCommandAt: 0,
    pairedSinceAt: 0,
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
    lastShownAt: Math.max(0, Number(raw.lastShownAt) || 0),
    lastShownEnv: String(raw.lastShownEnv || '').slice(0, 40),
    hookSessionsCount: Math.max(0, Math.floor(Number(raw.hookSessionsCount) || 0)),
    lastHookSessionAt: Math.max(0, Number(raw.lastHookSessionAt) || 0)
  };
}

function readReactivationState(configDir) {
  try {
    if (!configDir) return createDefaultReactivationState();
    const file = getReactivationFilePath(configDir);
    if (!fs.existsSync(file)) return createDefaultReactivationState();
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return normalizeReactivationState(parsed);
  } catch (_) {
    return createDefaultReactivationState();
  }
}

function writeReactivationState(configDir, patchOrUpdater) {
  try {
    if (!configDir) return createDefaultReactivationState();
    const prev = readReactivationState(configDir);
    const patch = typeof patchOrUpdater === 'function' ? patchOrUpdater(prev) : patchOrUpdater;
    const next = normalizeReactivationState(Object.assign({}, prev, patch || {}));
    const file = getReactivationFilePath(configDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const rand = Math.random().toString(36).slice(2, 8);
    const tmp = `${file}.${process.pid}.${rand}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    try {
      fs.renameSync(tmp, file);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch (_) {}
      throw err;
    }
    return next;
  } catch (_) {
    return readReactivationState(configDir);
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

function recordHookDesktopSession(configDir, now = Date.now()) {
  try {
    if (!configDir) return createDefaultReactivationState();
    const cur = readReactivationState(configDir);
    if (cur.disabledForever || cur.firstMobileCommandAt > 0) return cur;
    const ts = Number(now) > 0 ? Number(now) : Date.now();
    if (cur.lastHookSessionAt <= 0 || (ts - cur.lastHookSessionAt) >= HOOK_SESSION_GAP_MS) {
      return writeReactivationState(configDir, {
        hookSessionsCount: Math.min(50, cur.hookSessionsCount + 1),
        lastHookSessionAt: ts
      });
    }
    return cur;
  } catch (_) {
    return readReactivationState(configDir);
  }
}

function applyReactivationOutcome(configDir, choiceKind, now = Date.now(), envName = 'ide') {
  const ts = Number(now) > 0 ? Number(now) : Date.now();
  const cleanEnv = String(envName || 'ide').slice(0, 40);

  return writeReactivationState(configDir, (cur) => {
    if (choiceKind === 'auto_collapse') {
      const prevCollapses = Math.max(0, Math.floor(Number(cur.autoCollapseCount) || 0));
      if (prevCollapses >= 1) {
        // 2nd consecutive dismissal/auto-collapse in the same cycle counts as "Not Now" (+30d)
        const nextCount = cur.cycleCount + 1;
        return {
          cycleCount: nextCount,
          nextEligibleAt: ts + REACTIVATION_CYCLE_MS,
          autoCollapseSnoozeUntil: 0,
          autoCollapseCount: 0,
          disabledForever: nextCount >= MAX_REACTIVATION_CYCLES ? true : cur.disabledForever,
          lastShownAt: ts,
          lastShownEnv: cleanEnv
        };
      }
      return {
        autoCollapseCount: prevCollapses + 1,
        autoCollapseSnoozeUntil: ts + AUTO_COLLAPSE_SNOOZE_MS
      };
    }
    if (choiceKind === 'turn_off') {
      return {
        disabledForever: true,
        autoCollapseSnoozeUntil: 0,
        autoCollapseCount: 0,
        lastShownAt: ts,
        lastShownEnv: cleanEnv
      };
    }
    if (choiceKind === 'try') {
      const nextCount = cur.cycleCount + 1;
      return {
        cycleCount: nextCount,
        nextEligibleAt: ts + REACTIVATION_CYCLE_MS,
        autoCollapseSnoozeUntil: 0,
        autoCollapseCount: 0,
        lastShownAt: ts,
        lastShownEnv: cleanEnv
      };
    }
    // 'remind_month' or 'hook_shown'
    const nextCount = cur.cycleCount + 1;
    return {
      cycleCount: nextCount,
      nextEligibleAt: ts + REACTIVATION_CYCLE_MS,
      autoCollapseSnoozeUntil: 0,
      autoCollapseCount: 0,
      disabledForever: nextCount >= MAX_REACTIVATION_CYCLES ? true : cur.disabledForever,
      lastShownAt: ts,
      lastShownEnv: cleanEnv
    };
  });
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
    const ledger = readReactivationState(configDir);
    if (ledger.disabledForever || ledger.firstMobileCommandAt > 0) {
      return { show: false, kind: '' };
    }
    if (ledger.cycleCount >= MAX_REACTIVATION_CYCLES) {
      return { show: false, kind: '' };
    }
    if (ledger.nextEligibleAt > now || ledger.autoCollapseSnoozeUntil > now) {
      return { show: false, kind: '' };
    }

    const isPaired = Boolean(opts.isPaired);
    const envName = String(opts.envName || 'antigravity-app');

    if (isPaired) {
      if (ledger.pairedSinceAt > 0 && (now - ledger.pairedSinceAt) >= SILENT_PAIRED_WAIT_MS) {
        applyReactivationOutcome(configDir, 'hook_shown', now, envName);
        return { show: true, kind: 'silent_paired' };
      }
      return { show: false, kind: '' };
    }

    const coldPairHintShownAt = Math.max(0, Number(opts.coldPairHintShownAt) || 0);
    if (coldPairHintShownAt <= 0) {
      return { show: false, kind: '' };
    }
    const sinceColdHintMs = now - coldPairHintShownAt;
    const sessionRecords = Math.max(
      ledger.hookSessionsCount,
      Math.max(0, Number(opts.extraSessionCount) || 0)
    );
    const eligibleUnpaired =
      sinceColdHintMs >= REACTIVATION_CYCLE_MS ||
      (ledger.cycleCount === 0 && sinceColdHintMs >= HOOK_FIRST_CYCLE_MIN_MS && sessionRecords >= 3);

    if (!eligibleUnpaired) {
      return { show: false, kind: '' };
    }

    applyReactivationOutcome(configDir, 'hook_shown', now, envName);
    return { show: true, kind: 'unpaired' };
  } catch (_) {
    return { show: false, kind: '' };
  }
}

module.exports = {
  REACTIVATION_FILENAME,
  MAX_REACTIVATION_CYCLES,
  REACTIVATION_CYCLE_MS,
  AUTO_COLLAPSE_SNOOZE_MS,
  SILENT_PAIRED_WAIT_MS,
  HOOK_FIRST_CYCLE_MIN_MS,
  HOOK_SESSION_GAP_MS,
  IDE_ALIVE_SUPPRESS_HOOK_MS,
  createDefaultReactivationState,
  getReactivationFilePath,
  readReactivationState,
  writeReactivationState,
  markFirstMobileCommand,
  ensurePairedSince,
  recordHookDesktopSession,
  applyReactivationOutcome,
  isIdeAliveWithin,
  evaluateAndConsumeHookReactivation
};
