'use strict';
/**
 * Zero-dependency Kiro local telemetry & spec checklist scanner for Agent Remote.
 * Shared between extension/extension.js and extension/hooks/stop-hook.js.
 * 100% English ASCII. Never logs or transmits raw source code.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const HOOK_VERSION = '2.0.41';
const HOOK_BUILD = 2041;
const MAX_TASKS_ITEMS = 25;
const MAX_TASK_TITLE_LEN = 140;
const MAX_SESSION_FILE_BYTES = 8 * 1024 * 1024;
const MAX_SCAN_AGE_MS = 40 * 24 * 60 * 60 * 1000;
const KIRO_USD_PER_CREDIT = 0.04;
const DEFAULT_FREE_PLAN_CREDITS = 50;

const MODEL_PRICING = [
  { match: /opus-3|claude-3-opus|opus-4-[01]\b|claude-opus-4-202505/i, in: 15.0, out: 75.0, cacheRead: 1.5, cacheWrite: 18.75 },
  { match: /opus/i, in: 5.0, out: 25.0, cacheRead: 0.5, cacheWrite: 6.25 },
  { match: /haiku/i, in: 0.8, out: 4.0, cacheRead: 0.08, cacheWrite: 1.0 },
  { match: /claude|sonnet/i, in: 3.0, out: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  { match: /flash-lite/i, in: 0.1, out: 0.4, cacheRead: 0.025, cacheWrite: 0.1 },
  { match: /flash/i, in: 0.3, out: 2.5, cacheRead: 0.075, cacheWrite: 0.3 },
  { match: /gemini-4|gemini-3|carbon/i, in: 1.5, out: 10.0, cacheRead: 0.35, cacheWrite: 1.5 },
  { match: /gemini/i, in: 1.25, out: 10.0, cacheRead: 0.31, cacheWrite: 1.25 },
  { match: /mini|nano/i, in: 0.4, out: 1.6, cacheRead: 0.1, cacheWrite: 0.4 },
  { match: /o3|gpt-4\.1|gpt-4o/i, in: 2.0, out: 8.0, cacheRead: 0.5, cacheWrite: 2.0 },
  { match: /codex|gpt-5|gpt-6/i, in: 1.5, out: 10.0, cacheRead: 0.375, cacheWrite: 1.5 },
  { match: /grok.*mini|grok-3-fast/i, in: 0.3, out: 0.5, cacheRead: 0.075, cacheWrite: 0.3 },
  { match: /grok/i, in: 3.0, out: 15.0, cacheRead: 0.75, cacheWrite: 3.0 },
  { match: /deepseek-reasoner|deepseek-r1/i, in: 0.55, out: 2.19, cacheRead: 0.14, cacheWrite: 0.55 },
  { match: /deepseek/i, in: 0.27, out: 1.1, cacheRead: 0.07, cacheWrite: 0.27 },
  { match: /kimi|moonshot/i, in: 0.6, out: 2.5, cacheRead: 0.15, cacheWrite: 0.6 },
  { match: /qwen/i, in: 0.4, out: 1.2, cacheRead: 0.1, cacheWrite: 0.4 },
  { match: /glm/i, in: 0.5, out: 1.5, cacheRead: 0.12, cacheWrite: 0.5 }
];

const DEFAULT_RATE = { in: 2.0, out: 10.0, cacheRead: 0.25, cacheWrite: 2.5 };

function getRateForModel(modelName) {
  const m = String(modelName || '');
  for (let i = 0; i < MODEL_PRICING.length; i++) {
    if (MODEL_PRICING[i].match.test(m)) return MODEL_PRICING[i];
  }
  return DEFAULT_RATE;
}

function computeTokenUsd(modelName, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens) {
  const r = getRateForModel(modelName);
  const inTok = Math.max(0, Number(inputTokens) || 0);
  const outTok = Math.max(0, Number(outputTokens) || 0);
  const crTok = Math.max(0, Number(cacheReadTokens) || 0);
  const cwTok = Math.max(0, Number(cacheWriteTokens) || 0);
  return (inTok * r.in + outTok * r.out + crTok * r.cacheRead + cwTok * r.cacheWrite) / 1000000;
}

function parseTimestamp(raw, fallbackMs) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw < 1e11 ? raw * 1000 : raw;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return fallbackMs || Date.now();
}

function extractDirectCreditNumber(obj) {
  if (!obj || typeof obj !== 'object') return 0;
  for (const key of ['credits', 'creditsUsed', 'creditCost', 'credit_cost', 'credits_used', 'meteredCredits']) {
    const val = Number(obj[key]);
    if (Number.isFinite(val) && val > 0) return val;
  }
  return 0;
}

function parseClaudeJsonl(content, filePath, fallbackMs) {
  const byRequest = new Map();
  const projectKey = path.basename(path.dirname(filePath || 'kiro-session'));
  const lines = String(content || '').split('\n');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line[0] !== '{') continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch (_) {
      continue;
    }
    const msg = obj.message || obj;
    const usage = (msg && msg.usage) || obj.usage;
    const directCr = extractDirectCreditNumber(usage) || extractDirectCreditNumber(msg) || extractDirectCreditNumber(obj);
    if ((!usage || typeof usage !== 'object') && directCr <= 0) continue;

    const inTok = usage ? (Number(usage.input_tokens || usage.inputTokens || usage.promptTokens) || 0) : 0;
    const cwTok = usage ? (Number(usage.cache_creation_input_tokens || usage.cacheWriteInputTokens) || 0) : 0;
    const crTok = usage ? (Number(usage.cache_read_input_tokens || usage.cacheReadInputTokens || usage.cachedTokens) || 0) : 0;
    const outTok = usage ? (Number(usage.output_tokens || usage.outputTokens || usage.completionTokens) || 0) : 0;
    if (inTok + cwTok + crTok + outTok === 0 && directCr <= 0) continue;

    const globalId = (msg && msg.id) || obj.requestId || obj.uuid || null;
    const dedupKey = globalId ? String(globalId) : `${filePath}:${i}`;
    const ts = parseTimestamp(obj.timestamp || obj.created_at || (msg && msg.created_at), fallbackMs);
    const rawModel = (msg && msg.model) || obj.model || '';
    const model = rawModel || 'claude-sonnet-4-5';
    const usd = computeTokenUsd(model, inTok, outTok, crTok, cwTok);

    const prev = byRequest.get(dedupKey);
    if (!prev || outTok >= prev.outputTokens) {
      byRequest.set(dedupKey, {
        agent: 'kiro',
        dedupId: globalId ? String(globalId) : null,
        ts,
        model,
        modelExplicit: Boolean(rawModel),
        inputTokens: inTok,
        cacheReadTokens: crTok,
        cacheWriteTokens: cwTok,
        outputTokens: outTok,
        usd,
        credits: directCr,
        project: obj.cwd || projectKey,
        estimated: false
      });
    }
  }
  return Array.from(byRequest.values());
}

function parseKiroSessionFile(content, filePath, fallbackMs) {
  const trimmed = String(content || '').trim();
  if (!trimmed) return [];
  if (trimmed.includes('\n{') || /\.jsonl$/i.test(filePath || '')) {
    return parseClaudeJsonl(trimmed, filePath, fallbackMs);
  }
  let doc;
  try {
    doc = JSON.parse(trimmed);
  } catch (_) {
    return [];
  }
  if (!doc || typeof doc !== 'object') return [];
  const docDirectCredits = extractDirectCreditNumber(doc) || extractDirectCreditNumber(doc.usage);
  const msgs = Array.isArray(doc.history)
    ? doc.history
    : Array.isArray(doc.messages)
      ? doc.messages
      : Array.isArray(doc.transcript)
        ? doc.transcript
        : null;

  if (!msgs || msgs.length === 0) {
    if (docDirectCredits > 0) {
      const fallbackModel = String(doc.model || 'claude-sonnet-4-5');
      return [{
        agent: 'kiro',
        dedupId: `kiro-doc:${doc.sessionId || doc.id || path.basename(filePath || 'session')}`,
        ts: parseTimestamp(doc.updatedAt || doc.createdAt || doc.timestamp, fallbackMs),
        model: fallbackModel,
        modelExplicit: Boolean(doc.model),
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        usd: docDirectCredits * KIRO_USD_PER_CREDIT,
        credits: docDirectCredits,
        project: doc.workspacePath || doc.cwd || 'kiro-session',
        estimated: false
      }];
    }
    return [];
  }

  const events = [];
  const projectKey = doc.workspacePath || doc.cwd || path.basename(path.dirname(filePath || 'kiro')) || 'kiro-session';
  const sessionId = String(doc.sessionId || doc.id || path.basename(filePath || 'session'));
  let pendingInChars = 0;
  let sumItemCredits = 0;

  for (let i = 0; i < msgs.length; i++) {
    const item = msgs[i];
    if (!item || typeof item !== 'object') continue;
    const m = item.message && typeof item.message === 'object' ? item.message : item;
    const usage = item.usage || m.usage;
    const rawModel = item.model || m.model || doc.model || '';
    const model = rawModel || 'claude-sonnet-4-5';
    const ts = parseTimestamp(item.timestamp || m.timestamp || doc.updatedAt || doc.createdAt, fallbackMs);
    const itemCr = extractDirectCreditNumber(usage) || extractDirectCreditNumber(item) || extractDirectCreditNumber(m);
    if (itemCr > 0) sumItemCredits += itemCr;

    if (usage && typeof usage === 'object') {
      const inTok = Number(usage.input_tokens || usage.inputTokens || usage.promptTokens) || 0;
      const crTok = Number(usage.cache_read_input_tokens || usage.cacheReadInputTokens || usage.cachedTokens) || 0;
      const cwTok = Number(usage.cache_creation_input_tokens || usage.cacheWriteInputTokens) || 0;
      const outTok = Number(usage.output_tokens || usage.outputTokens || usage.completionTokens) || 0;
      if (inTok + crTok + cwTok + outTok > 0 || itemCr > 0) {
        const usd = computeTokenUsd(model, inTok, outTok, crTok, cwTok);
        events.push({
          agent: 'kiro',
          dedupId: `kiro:${sessionId}:${m.id || item.id || i}`,
          ts,
          model,
          modelExplicit: Boolean(rawModel),
          inputTokens: inTok,
          cacheReadTokens: crTok,
          cacheWriteTokens: cwTok,
          outputTokens: outTok,
          usd,
          credits: itemCr,
          project: projectKey,
          estimated: false
        });
        pendingInChars = 0;
        continue;
      }
    }

    const role = String(m.role || item.role || item.type || '').toLowerCase();
    const bodyLen = JSON.stringify(m.content || item.content || m.text || '').length;
    if (role === 'user' || role === 'human') {
      pendingInChars += bodyLen;
    } else if ((role === 'assistant' || role === 'agent' || role === 'model') && bodyLen > 12) {
      const inTok = Math.max(40, Math.ceil(pendingInChars / 4));
      const outTok = Math.max(25, Math.ceil(bodyLen / 4));
      const usd = computeTokenUsd(model, inTok, outTok, 0, 0);
      events.push({
        agent: 'kiro',
        dedupId: `kiro:${sessionId}:${m.id || item.id || i}`,
        ts,
        model,
        modelExplicit: Boolean(rawModel),
        inputTokens: inTok,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: outTok,
        usd,
        credits: itemCr,
        project: projectKey,
        estimated: true
      });
      pendingInChars = 0;
    }
  }

  if (docDirectCredits > 0 && sumItemCredits === 0 && events.length > 0) {
    events[events.length - 1].credits = docDirectCredits;
  }
  return events;
}

function deduplicateEvents(events) {
  const byId = new Map();
  const list = [];
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (!ev.dedupId) {
      list.push(ev);
      continue;
    }
    const prev = byId.get(ev.dedupId);
    if (!prev || ev.outputTokens >= prev.outputTokens) {
      byId.set(ev.dedupId, ev);
    }
  }
  return list.concat(Array.from(byId.values()));
}

function getAppDataRoot(homeDir) {
  const home = homeDir || os.homedir();
  if (process.platform === 'win32') {
    return (!homeDir && process.env.APPDATA) ? process.env.APPDATA : path.join(home, 'AppData', 'Roaming');
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support');
  }
  return (!homeDir && process.env.XDG_CONFIG_HOME) ? process.env.XDG_CONFIG_HOME : path.join(home, '.config');
}

function collectJsonFilesSync(rootDir, maxDepth, nowMs, out) {
  if (maxDepth < 0 || !rootDir) return;
  let entries;
  try {
    if (!fs.existsSync(rootDir)) return;
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch (_) {
    return;
  }
  for (let i = 0; i < entries.length; i++) {
    const ent = entries[i];
    const full = path.join(rootDir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === 'node_modules' || ent.name === '.git') continue;
      collectJsonFilesSync(full, maxDepth - 1, nowMs, out);
    } else if (ent.isFile() && (ent.name.endsWith('.json') || ent.name.endsWith('.jsonl'))) {
      try {
        const st = fs.statSync(full);
        if (st.size > 0 && st.size <= MAX_SESSION_FILE_BYTES && (nowMs - st.mtimeMs) <= MAX_SCAN_AGE_MS) {
          out.push({ path: full, mtimeMs: st.mtimeMs, size: st.size });
        }
      } catch (_) {}
    }
  }
}

function readKiroStorageQuotaHints(homeDir, appData) {
  const hint = { directUsed: null, planCredits: null, creditBalance: null };
  const candidateDirs = [
    path.join(appData, 'Kiro', 'User', 'globalStorage', 'kiro.kiroagent'),
    path.join(appData, 'Kiro', 'User', 'globalStorage', 'kiro.kiro-for-vscode'),
    path.join(appData, 'Code', 'User', 'globalStorage', 'kiro.kiro-for-vscode'),
    path.join(appData, 'Code', 'User', 'globalStorage', 'kiro.kiroagent'),
    path.join(homeDir, '.kiro')
  ];
  for (const dir of candidateDirs) {
    let entries;
    try {
      if (!fs.existsSync(dir)) continue;
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      const full = path.join(dir, ent.name);
      try {
        const st = fs.statSync(full);
        if (st.size <= 2 || st.size > 512 * 1024) continue;
        const obj = JSON.parse(fs.readFileSync(full, 'utf8'));
        if (!obj || typeof obj !== 'object') continue;
        const src = (obj.usage && typeof obj.usage === 'object') ? obj.usage : obj;
        const used = Number(src.creditsUsed ?? src.usedCredits ?? obj.creditsUsed);
        const bal = Number(src.creditBalance ?? src.remainingCredits ?? obj.creditBalance);
        const lim = Number(src.planCredits ?? src.creditLimit ?? src.totalCredits ?? obj.planCredits);
        if (Number.isFinite(lim) && lim > 0) hint.planCredits = lim;
        if (Number.isFinite(used) && used >= 0) hint.directUsed = used;
        if (Number.isFinite(bal) && bal >= 0) hint.creditBalance = bal;
      } catch (_) {}
    }
  }
  return hint;
}

function collectKiroCreditsSnapshot(options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const appData = options.appData || getAppDataRoot(homeDir);
  const nowMs = Number(options.nowMs) || Date.now();
  const nowDate = new Date(nowMs);
  const monthStartMs = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), 1, 0, 0, 0, 0);

  const sessionDirs = Array.isArray(options.sessionDirs)
    ? options.sessionDirs
    : [
        path.join(appData, 'Kiro', 'User', 'globalStorage', 'kiro.kiroagent', 'workspace-sessions'),
        path.join(appData, 'Kiro', 'User', 'globalStorage', 'kiro.kiro-for-vscode', 'workspace-sessions'),
        path.join(appData, 'Code', 'User', 'globalStorage', 'kiro.kiro-for-vscode', 'workspace-sessions'),
        path.join(appData, 'Code', 'User', 'globalStorage', 'kiro.kiroagent', 'workspace-sessions'),
        path.join(appData, 'Code - Insiders', 'User', 'globalStorage', 'kiro.kiro-for-vscode', 'workspace-sessions'),
        path.join(appData, 'Cursor', 'User', 'globalStorage', 'kiro.kiro-for-vscode', 'workspace-sessions'),
        path.join(homeDir, '.kiro', 'sessions')
      ];

  const seenRealPaths = new Set();
  const rawEvents = [];
  const activeSessionFiles = new Set();

  for (const sDir of sessionDirs) {
    const files = [];
    collectJsonFilesSync(sDir, 3, nowMs, files);
    for (const f of files) {
      let realKey = f.path;
      try { realKey = fs.realpathSync(f.path); } catch (_) {}
      if (seenRealPaths.has(realKey)) continue;
      seenRealPaths.add(realKey);
      try {
        const content = fs.readFileSync(f.path, 'utf8');
        const evs = parseKiroSessionFile(content, f.path, f.mtimeMs);
        let hasMonthEvent = false;
        for (let i = 0; i < evs.length; i++) {
          rawEvents.push(evs[i]);
          if (evs[i].ts >= monthStartMs) hasMonthEvent = true;
        }
        if (hasMonthEvent) activeSessionFiles.add(realKey);
      } catch (_) {}
    }
  }

  const deduped = deduplicateEvents(rawEvents).filter(ev => ev.ts >= monthStartMs);
  deduped.sort((a, b) => a.ts - b.ts);

  let usedUsd = 0;
  let directCreditsSum = 0;
  let lastModel = '';
  for (let i = 0; i < deduped.length; i++) {
    usedUsd += Number(deduped[i].usd || 0);
    directCreditsSum += Number(deduped[i].credits || 0);
    if (deduped[i].model) lastModel = deduped[i].model;
  }

  const hints = readKiroStorageQuotaHints(homeDir, appData);
  const planFreeCredits = hints.planCredits || DEFAULT_FREE_PLAN_CREDITS;
  let hasDirectCredits = false;
  let estCreditsUsed = 0;

  if (hints.directUsed !== null) {
    estCreditsUsed = hints.directUsed;
    hasDirectCredits = true;
  } else if (hints.creditBalance !== null && planFreeCredits >= hints.creditBalance) {
    estCreditsUsed = Math.max(0, planFreeCredits - hints.creditBalance);
    hasDirectCredits = true;
  } else if (directCreditsSum > 0) {
    estCreditsUsed = directCreditsSum;
    hasDirectCredits = true;
  } else {
    estCreditsUsed = usedUsd / KIRO_USD_PER_CREDIT;
  }

  return {
    usedUsd: Number(usedUsd.toFixed(2)),
    estCreditsUsed: Number(estCreditsUsed.toFixed(1)),
    directCredits: hasDirectCredits,
    planFreeCredits,
    sessionsCount: activeSessionFiles.size,
    lastModel: lastModel || 'claude-sonnet-4-5'
  };
}

function cleanTaskTitle(rawTitle) {
  return String(rawTitle || '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TASK_TITLE_LEN);
}

function parseTasksMarkdown(content, specName = '') {
  const lines = String(content || '').split(/\r?\n/);
  const allItems = [];
  let doneCount = 0;

  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*(?:[-*+]|\d+\.)\s*\[([ xX-])\]\s+(.+)$/.exec(lines[i]);
    if (!m) continue;
    const isDone = m[1].toLowerCase() === 'x';
    const title = cleanTaskTitle(m[2]);
    if (!title) continue;
    if (isDone) doneCount++;
    allItems.push({ done: isDone, title });
  }

  let items = allItems;
  if (allItems.length > MAX_TASKS_ITEMS) {
    const firstOpenIdx = allItems.findIndex(it => !it.done);
    const startIdx = firstOpenIdx > 5 ? Math.min(firstOpenIdx - 5, allItems.length - MAX_TASKS_ITEMS) : 0;
    items = allItems.slice(Math.max(0, startIdx), Math.max(0, startIdx) + MAX_TASKS_ITEMS);
  }

  return {
    specName: String(specName || ''),
    doneCount,
    totalCount: allItems.length,
    items
  };
}

function expandCandidateSpecsDirs(workspaceRoots) {
  const dirs = [];
  const seen = new Set();
  const roots = Array.isArray(workspaceRoots) ? workspaceRoots : [];

  for (const rawRoot of roots) {
    if (!rawRoot || typeof rawRoot !== 'string') continue;
    let cur = path.resolve(rawRoot);
    for (let up = 0; up <= 3; up++) {
      const specsDir = path.join(cur, '.kiro', 'specs');
      if (!seen.has(specsDir)) {
        seen.add(specsDir);
        dirs.push(specsDir);
      }
      const parent = path.dirname(cur);
      if (!parent || parent === cur) break;
      cur = parent;
    }
  }
  return dirs;
}

function scanWorkspaceKiroTasks(workspaceRoots) {
  const specsDirs = expandCandidateSpecsDirs(workspaceRoots);
  const candidates = [];

  for (const specsDir of specsDirs) {
    let entries;
    try {
      if (!fs.existsSync(specsDir)) continue;
      entries = fs.readdirSync(specsDir, { withFileTypes: true });
    } catch (_) {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const tasksFile = path.join(specsDir, ent.name, 'tasks.md');
      try {
        if (!fs.existsSync(tasksFile)) continue;
        const st = fs.statSync(tasksFile);
        if (st.isFile() && st.size <= 1024 * 1024) {
          candidates.push({
            specName: ent.name,
            filePath: tasksFile,
            mtimeMs: st.mtimeMs
          });
        }
      } catch (_) {}
    }
  }

  if (candidates.length === 0) {
    return {
      found: false,
      specName: '',
      doneCount: 0,
      totalCount: 0,
      items: [],
      updatedAtMs: 0
    };
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const active = candidates[0];
  try {
    const raw = fs.readFileSync(active.filePath, 'utf8');
    const parsed = parseTasksMarkdown(raw, active.specName);
    return {
      found: true,
      specName: parsed.specName,
      doneCount: parsed.doneCount,
      totalCount: parsed.totalCount,
      items: parsed.items,
      updatedAtMs: Math.round(active.mtimeMs)
    };
  } catch (_) {
    return {
      found: false,
      specName: active.specName,
      doneCount: 0,
      totalCount: 0,
      items: [],
      updatedAtMs: 0
    };
  }
}

function hasWorkspaceKiroSpecs(workspaceRoots) {
  const dirs = expandCandidateSpecsDirs(workspaceRoots);
  for (const d of dirs) {
    try {
      if (fs.existsSync(d)) return true;
    } catch (_) {}
  }
  return false;
}

function collectKiroStateSnapshot(options = {}) {
  const nowMs = Number(options.nowMs) || Date.now();
  const tasks = scanWorkspaceKiroTasks(options.workspaceRoots || []);
  const credits = collectKiroCreditsSnapshot(options);
  return {
    v: 1,
    updatedAt: nowMs,
    tasks: {
      found: tasks.found,
      specName: tasks.specName,
      doneCount: tasks.doneCount,
      totalCount: tasks.totalCount,
      items: tasks.items
    },
    credits
  };
}

module.exports = {
  KIRO_USD_PER_CREDIT,
  DEFAULT_FREE_PLAN_CREDITS,
  computeTokenUsd,
  parseTimestamp,
  parseClaudeJsonl,
  parseKiroSessionFile,
  parseTasksMarkdown,
  scanWorkspaceKiroTasks,
  hasWorkspaceKiroSpecs,
  collectKiroCreditsSnapshot,
  collectKiroStateSnapshot
};
