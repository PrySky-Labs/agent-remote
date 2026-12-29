'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { spawn } = require('child_process');
const e2ee = require('./e2ee');
const phoneInbox = require('./phone-inbox');
const recentWorkspaces = require('./recent-workspaces');
const reactivationLedger = require('./reactivation-ledger');

const HOOK_VERSION = '2.1.2';
const HOOK_BUILD = 2102;

let coord = null;
for (const cand of ['./multi-window-coord', '../lib/multi-window-coord', '../extension/lib/multi-window-coord']) {
  try {
    coord = require(cand);
    break;
  } catch (_) {}
}

let kiroTelemetry = null;
for (const cand of ['./kiro-telemetry', '../lib/kiro-telemetry', '../extension/lib/kiro-telemetry']) {
  try {
    kiroTelemetry = require(cand);
    break;
  } catch (_) {}
}

let stepCheckpoint = null;
for (const cand of ['./step-checkpoint', '../hooks/step-checkpoint']) {
  try {
    stepCheckpoint = require(cand);
    break;
  } catch (_) {}
}

let policyGuard = null;
for (const cand of ['./policy-guard', '../hooks/policy-guard']) {
  try {
    policyGuard = require(cand);
    break;
  } catch (_) {}
}

let visualSnapshot = null;
for (const cand of ['./visual-snapshot', '../hooks/visual-snapshot']) {
  try {
    visualSnapshot = require(cand);
    break;
  } catch (_) {}
}

const APPROVE_CANONICAL_TEXT = 'Approved. Proceed with the next step.';
const REJECT_CANONICAL_TEXT = 'Rejected. Stop and do not execute this action.';

const DEFAULT_RELAY_URL = 'https://remote.prysky.com';
const PC_IDLE_STANDBY_MS = 20000;
const PC_START_ACTIVE_MAX_IDLE_MS = 5000;
const REMOTE_GUARD_WINDOW_MS = 15000;
const AUTO_RETURN_DISABLE_TTL_MS = 12 * 3600 * 1000;
const SILENT_GENUINE_ABSENCE_MS = 10000;
const PC_START_REQUEST_TIMEOUT_MS = 2500;
const IDE_ALIVE_FRESH_MS = 60000;
const DESK_CHIME_MIN_STEP_SEC = 15;
const DESK_CHIME_FOCUSED_IDLE_MS = 90000;
const PRETOOL_OPEN_DESK_IDLE_MS = 60000;
const DEFAULT_PRETOOL_RUNNER_TIMEOUT_MS = 10 * 60 * 1000;

function resolveNowMs() {
  const override = Number(process.env.ART_TEST_NOW_MS);
  return override > 0 ? override : Date.now();
}

function isPublicBridgeDir(dirPath) {
  const d = String(dirPath || __dirname);
  const base = path.basename(d);
  const parentBase = path.basename(path.dirname(d));
  return base === '.agent-remote' || parentBase === 'agent-remote';
}

function getConfigDir(homeOverride, dirHint) {
  if (process.env.ART_CONFIG_DIR) return process.env.ART_CONFIG_DIR;
  const home = homeOverride || os.homedir();
  const existingIdeDir = path.join(home, '.agent-remote-telegram');
  if (fs.existsSync(path.join(existingIdeDir, 'config.json'))) return existingIdeDir;
  const existingPubDir = path.join(home, '.agent-remote');
  if (fs.existsSync(path.join(existingPubDir, 'config.json'))) return existingPubDir;
  return isPublicBridgeDir(dirHint) ? existingPubDir : existingIdeDir;
}

function loadConfig(cfgDirOverride) {
  try {
    const dir = cfgDirOverride || getConfigDir();
    const cfgFile = path.join(dir, 'config.json');
    if (fs.existsSync(cfgFile)) {
      return JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    }
  } catch (_) {}
  return null;
}

function patchLocalConfig(cfgDir, patch) {
  try {
    const dir = cfgDir || getConfigDir();
    fs.mkdirSync(dir, { recursive: true });
    const cfgFile = path.join(dir, 'config.json');
    let prev = {};
    if (fs.existsSync(cfgFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) prev = parsed;
      } catch (_) {}
    }
    const next = Object.assign({}, prev, patch || {});
    const rand = Math.random().toString(36).slice(2, 8);
    const tmp = `${cfgFile}.${process.pid}.${rand}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, cfgFile);
    return next;
  } catch (_) {
    return null;
  }
}

function isHookPidAlive(pid) {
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

function hasActiveRunnerLock(cfgDirOverride, now = Date.now()) {
  try {
    const dir = cfgDirOverride || getConfigDir();
    const lockFile = path.join(dir, 'runner-active.json');
    if (!fs.existsSync(lockFile)) return false;
    const parsed = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return false;
    const pid = Number(parsed.pid) || 0;
    const expiresAt = Number(parsed.expiresAt) || 0;
    if (pid <= 0 || expiresAt <= now) return false;
    return isHookPidAlive(pid);
  } catch (_) {
    return false;
  }
}

function writePreToolWaitingLock(cfgDirOverride, payload) {
  try {
    const dir = cfgDirOverride || getConfigDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'pretool-waiting.json');
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 7)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
    return file;
  } catch (_) {
    return '';
  }
}

function clearPreToolWaitingLock(filePath, sid) {
  if (!filePath) return;
  try {
    if (!fs.existsSync(filePath)) return;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || parsed.pid === process.pid || (sid && parsed.sid === sid)) {
      fs.unlinkSync(filePath);
    }
  } catch (_) {
    try { fs.unlinkSync(filePath); } catch (_2) {}
  }
}

function isHookPathUnderTmpDir(targetPath) {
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

function maybeSelfSpawnAwayWatcher(cfgDir, cfg) {
  try {
    if (!cfgDir || !cfg || cfg.enabled === false) return;
    if (cfg.awayWatcherEnabled !== true || cfg.pairedKnown !== true) return;
    if (process.env.ART_DISABLE_WATCHER_AUTOSPAWN === '1') return;
    if (isHookPathUnderTmpDir(cfgDir) && process.env.ART_ALLOW_TMP_WATCHER_SPAWN !== '1') return;
    const lockFile = path.join(cfgDir, 'away-watcher.lock');
    if (fs.existsSync(lockFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        const pid = Number(parsed && parsed.pid) || 0;
        if (pid > 0 && isHookPidAlive(pid)) return;
      } catch (_) {}
    }
    const candidates = [
      path.join(cfgDir, 'away-watcher.js'),
      path.join(__dirname, 'away-watcher.js')
    ];
    const watcherPath = candidates.find(p => fs.existsSync(p));
    if (!watcherPath) return;
    const child = spawn(process.execPath, [watcherPath], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: Object.assign({}, process.env, { ART_CONFIG_DIR: cfgDir })
    });
    if (child && typeof child.unref === 'function') child.unref();
  } catch (_) {}
}

function nextOutSeq() {
  const dir = getConfigDir();
  fs.mkdirSync(dir, { recursive: true });
  const seqFile = path.join(dir, 'seq-out.json');
  const lockFile = path.join(dir, 'seq-out.lock');
  const deadline = Date.now() + 1200;
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  let locked = false;

  while (!locked) {
    try {
      const fd = fs.openSync(lockFile, 'wx', 0o600);
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now(), token }), 0, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      locked = true;
      break;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') break;
      let brokeStale = false;
      try {
        const st = fs.statSync(lockFile);
        let lockPid = 0;
        let lockTs = Number(st.mtimeMs || 0);
        try {
          const parsedLock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
          if (parsedLock && typeof parsedLock === 'object') {
            lockPid = Number(parsedLock.pid) || 0;
            if (Number(parsedLock.ts) > 0) lockTs = Number(parsedLock.ts);
          }
        } catch (_) {}
        if ((Date.now() - lockTs) > 5000 || (lockPid > 0 && !isHookPidAlive(lockPid))) {
          try { fs.unlinkSync(lockFile); brokeStale = true; } catch (_) {}
        }
      } catch (e2) {
        if (e2 && e2.code === 'ENOENT') brokeStale = true;
      }
      if (brokeStale) continue;
      if (Date.now() >= deadline) break;
      try {
        const sab = new SharedArrayBuffer(4);
        Atomics.wait(new Int32Array(sab), 0, 0, 6);
      } catch (_) {}
    }
  }

  try {
    let cur = 0;
    let curExt = 0;
    try {
      if (fs.existsSync(seqFile)) {
        const parsed = JSON.parse(fs.readFileSync(seqFile, 'utf8'));
        cur = Number(parsed && parsed.seq) || 0;
        curExt = Number(parsed && parsed.extSeq) || 0;
      }
    } catch (_) {}
    const next = cur + 1;
    try {
      const tmp = `${seqFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ seq: next, extSeq: curExt }), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, seqFile);
    } catch (_) {}
    return next;
  } finally {
    if (locked) {
      try {
        const curLock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        if (!curLock || curLock.token === token || curLock.pid === process.pid) {
          fs.unlinkSync(lockFile);
        }
      } catch (_) {
        try { fs.unlinkSync(lockFile); } catch (_2) {}
      }
    }
  }
}

function writeAgentTaskPokeFile(queueId) {
  try {
    const dir = getConfigDir();
    fs.mkdirSync(dir, { recursive: true });
    const pokeFile = path.join(dir, 'agent-task-poke.json');
    const tmp = `${pokeFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ queueId: Number(queueId) || 0, ts: Date.now() }), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, pokeFile);
  } catch (_) {}
}

function loadReplayGuard() {
  const f = path.join(getConfigDir(), 'replay-in.json');
  let init = {};
  if (fs.existsSync(f)) {
    const raw = fs.readFileSync(f, 'utf8').trim();
    if (raw) {
      init = JSON.parse(raw);
      if (!init || typeof init !== 'object' || Array.isArray(init)) {
        throw new Error('Malformed replay guard state');
      }
    }
  }
  return e2ee.createReplayGuard(init);
}

function saveReplayGuard(guard) {
  const dir = getConfigDir();
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'replay-in.json');
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(guard.toJSON()), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, f);
}

function isAutoReturnEnabled(cfg, now = Date.now()) {
  if (!cfg || cfg.autoReturnAtDesk !== false) return true;
  const disabledAt = Number(cfg.autoReturnDisabledAt || 0);
  const cfgFile = path.join(getConfigDir(), 'config.json');
  if (!disabledAt) {
    try {
      const next = Object.assign({}, cfg, { autoReturnDisabledAt: now });
      const tmp = `${cfgFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, cfgFile);
    } catch (_) {}
    return false;
  }
  if ((now - disabledAt) >= AUTO_RETURN_DISABLE_TTL_MS) {
    try {
      const next = Object.assign({}, cfg, { autoReturnAtDesk: true, autoReturnDisabledAt: 0 });
      const tmp = `${cfgFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, cfgFile);
    } catch (_) {}
    return true;
  }
  return false;
}

function resolveTrustedRelayUrl(rawUrl) {
  const clean = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!clean || clean === DEFAULT_RELAY_URL) return DEFAULT_RELAY_URL;
  if (/^http:\/\/(?:127\.0\.0\.1|localhost):\d{2,5}$/.test(clean)) return clean;
  return null;
}

function recordRemoteContinuation(conversationId) {
  try {
    const dir = getConfigDir();
    fs.mkdirSync(dir, { recursive: true });
    const cleanConv = String(conversationId || '');
    const f = path.join(dir, 'last-remote.json');
    fs.writeFileSync(f, JSON.stringify({ ts: Date.now(), conversationId: cleanConv }), 'utf8');
    if (policyGuard && typeof policyGuard.markRemoteSession === 'function' && cleanConv) {
      policyGuard.markRemoteSession(dir, cleanConv);
    }
  } catch (_) {}
}

function isRecentRemoteContinuation(now = Date.now()) {
  try {
    const f = path.join(getConfigDir(), 'last-remote.json');
    if (!fs.existsSync(f)) return false;
    const parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (parsed && typeof parsed.ts === 'number') {
      const age = now - parsed.ts;
      return age >= 0 && age < REMOTE_GUARD_WINDOW_MS;
    }
  } catch (_) {}
  return false;
}

function isDeskChimeEnabled(cfg) {
  return !cfg || cfg.deskChime !== false;
}

function recordTurnStart(input) {
  try {
    const ws = (Array.isArray(input && input.workspacePaths) && input.workspacePaths[0]) ||
               (Array.isArray(input && input.workspace_roots) && input.workspace_roots[0]) ||
               (input && input.cwd) || '';
    const cfg = loadConfig();
    const fallbackProject = (cfg && typeof cfg.pcLabel === 'string' && cfg.pcLabel.trim()) || 'Workspace';
    const projectName = ws ? path.basename(ws) : fallbackProject;
    const sessionId = String((input && (input.session_id || input.conversationId || input.conversation_id)) || '').trim();
    const startTopic = extractTopic(input, '');
    const dir = getConfigDir();
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'turn-start.json');
    const tmp = `${f}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ts: Date.now(), projectName, sessionId, startTopic }), 'utf8');
    fs.renameSync(tmp, f);
  } catch (_) {}
}

function resolveTurnStartMeta(info, projectName, conversationId = '', now = Date.now()) {
  const f = path.join(getConfigDir(), 'turn-start.json');
  const fromTranscript = Number(info && info.stepDurationSec) || 0;
  let parsed = null;
  try {
    if (fs.existsSync(f)) {
      parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
      try { fs.unlinkSync(f); } catch (_) {}
    }
  } catch (_) {
    try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch (__) {}
  }

  const cleanConv = String(conversationId || '').trim();
  const sameSession = Boolean(parsed && cleanConv && parsed.sessionId && parsed.sessionId === cleanConv);
  const sameProject = Boolean(parsed && parsed.projectName === projectName);
  const startTopic = (sameSession || sameProject) ? String((parsed && parsed.startTopic) || '').trim() : '';

  if (fromTranscript > 0) {
    return { stepDurationSec: fromTranscript, startTopic };
  }
  if ((sameSession || sameProject) && Number(parsed && parsed.ts) > 0) {
    const elapsedSec = Math.round((now - Number(parsed.ts)) / 1000);
    if (elapsedSec >= 0 && elapsedSec <= 43200) {
      return { stepDurationSec: elapsedSec, startTopic };
    }
  }
  return { stepDurationSec: 0, startTopic };
}

function resolveStepDurationSec(info, projectName, now = Date.now()) {
  return resolveTurnStartMeta(info, projectName, '', now).stepDurationSec;
}

const STDIN_IDLE_TIMEOUT_MS = 800;
const STDIN_HARD_TIMEOUT_MS = 5000;
const STDIN_MAX_BYTES = 16 * 1024 * 1024;

function readStdin(opts = {}) {
  const stream = opts.stream || process.stdin;
  const idleMs = Math.max(50, Number(opts.idleMs) || STDIN_IDLE_TIMEOUT_MS);
  const hardMs = Math.max(idleMs, Number(opts.hardMs) || STDIN_HARD_TIMEOUT_MS);
  const maxBytes = Math.max(1024, Number(opts.maxBytes) || STDIN_MAX_BYTES);

  return new Promise(resolve => {
    let settled = false;
    const chunks = [];
    let totalBytes = 0;
    let overflowed = false;
    let idleTimer = null;
    let hardTimer = null;

    const parseBuffered = () => {
      if (overflowed || chunks.length === 0) return {};
      const joined = chunks.join('');
      try {
        return joined ? JSON.parse(joined) : {};
      } catch (_) {
        return {};
      }
    };

    const cleanup = () => {
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      if (hardTimer) { clearTimeout(hardTimer); hardTimer = null; }
      if (stream && typeof stream.removeListener === 'function') {
        stream.removeListener('data', onData);
        stream.removeListener('end', onEnd);
        stream.removeListener('error', onError);
      }
      if (stream === process.stdin && typeof stream.pause === 'function') {
        try { stream.pause(); } catch (_) {}
      }
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result && typeof result === 'object' ? result : {});
    };

    const armIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => finish(parseBuffered()), idleMs);
      if (idleTimer && typeof idleTimer.unref === 'function') idleTimer.unref();
    };

    const onData = (chunk) => {
      const str = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      totalBytes += Buffer.byteLength(str, 'utf8');
      if (totalBytes <= maxBytes) {
        chunks.push(str);
      } else {
        overflowed = true;
        chunks.length = 0;
      }
      armIdleTimer();
    };

    const onEnd = () => finish(parseBuffered());
    const onError = () => finish({});

    try {
      if (typeof stream.setEncoding === 'function') stream.setEncoding('utf8');
      stream.on('data', onData);
      stream.on('end', onEnd);
      stream.on('error', onError);
      if (typeof stream.resume === 'function') stream.resume();
    } catch (_) {
      finish({});
      return;
    }

    armIdleTimer();
    hardTimer = setTimeout(() => finish(parseBuffered()), hardMs);
    if (hardTimer && typeof hardTimer.unref === 'function') hardTimer.unref();
  });
}

function cleanMarkdownForPhone(md) {
  return String(md || '')
    .replace(/\[([^\]]+)\]\(file:\/\/\/[^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\(conversation:\/\/[^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\(customization:\/\/[^)]+\)/g, '$1')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function inspectTranscript(transcriptPath, platform) {
  const out = { isSubagent: false, summary: '', stepDurationSec: 0 };
  try {
    if (!transcriptPath || !fs.existsSync(transcriptPath)) return out;
    const stat = fs.statSync(transcriptPath);
    if (stat.size === 0) return out;

    if (platform === 'antigravity') {
      const headSize = Math.min(stat.size, 24576);
      const fdHead = fs.openSync(transcriptPath, 'r');
      const headBuf = Buffer.alloc(headSize);
      fs.readSync(fdHead, headBuf, 0, headSize, 0);
      fs.closeSync(fdHead);
      const headStr = headBuf.toString('utf8');
      if (!headStr.includes('"USER_EXPLICIT"') && !headStr.includes('"USER_INPUT"')) {
        out.isSubagent = true;
        return out;
      }
    }

    const readSize = Math.min(stat.size, 163840);
    const fd = fs.openSync(transcriptPath, 'r');
    const buf = Buffer.alloc(readSize);
    fs.readSync(fd, buf, 0, readSize, stat.size - readSize);
    fs.closeSync(fd);

    const lines = buf.toString('utf8').split(/\r?\n/).filter(Boolean);
    let lastUserTs = 0;

    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const obj = JSON.parse(lines[i]);
        if (!out.summary) {
          if ((obj.type === 'PLANNER_RESPONSE' || obj.source === 'MODEL') && typeof obj.content === 'string' && obj.content.trim()) {
            out.summary = cleanMarkdownForPhone(obj.content);
          } else if (obj.message && obj.message.role === 'assistant') {
            const c = obj.message.content;
            if (typeof c === 'string' && c.trim()) out.summary = cleanMarkdownForPhone(c);
            else if (Array.isArray(c)) {
              const txt = c.filter(p => p && p.type === 'text' && p.text).map(p => p.text).join('\n').trim();
              if (txt) out.summary = cleanMarkdownForPhone(txt);
            }
          }
        }
        if (!lastUserTs && (obj.type === 'USER_INPUT' || obj.source === 'USER_EXPLICIT' || (obj.message && obj.message.role === 'user'))) {
          const parsedTs = Date.parse(obj.created_at || obj.timestamp || '');
          if (!isNaN(parsedTs) && parsedTs > 0) lastUserTs = parsedTs;
        }
        if (out.summary && lastUserTs) break;
      } catch (_) {}
    }

    if (lastUserTs > 0) {
      out.stepDurationSec = Math.max(0, Math.round((Date.now() - lastUserTs) / 1000));
    }
  } catch (_) {}
  return out;
}

function getCliPlatformHint(argv) {
  const list = Array.isArray(argv) ? argv : process.argv.slice(2);
  for (const arg of list) {
    const m = /^--platform=(grok|kiro|cursor|claude|codex|gemini-cli|antigravity)$/i.exec(String(arg || '').trim());
    if (m) return m[1].toLowerCase();
  }
  return '';
}

function getCliEventHint(argv) {
  const list = Array.isArray(argv) ? argv : process.argv.slice(2);
  for (const arg of list) {
    const m = /^--event=(AgentStop|PreToolUse|Stop|UserPromptSubmit)$/i.exec(String(arg || '').trim());
    if (m) return m[1];
  }
  return '';
}

function isPreToolUseEvent(input, argv) {
  const evHint = getCliEventHint(argv);
  if (/^PreToolUse$/i.test(evHint)) return true;
  if (!input || typeof input !== 'object') return false;
  const rawEv = String(input.hook_event_name || input.trigger || input.event || '').trim();
  return /^PreToolUse$/i.test(rawEv);
}

function scrubSensitivePreview(raw) {
  return String(raw || '').replace(
    /\b(api[_-]?key|token|secret|password|authorization|bearer)\b(\s*[:=]\s*|\s+)([^\s"'`]{6,})/gi,
    '$1$2[REDACTED]'
  );
}

function formatPreToolPreview(input) {
  const obj = (input && typeof input === 'object') ? input : {};
  const toolObj = (obj.tool && typeof obj.tool === 'object') ? obj.tool : null;
  const toolName = String(
    obj.tool_name || obj.toolName || obj.name || (toolObj && toolObj.name) || 'tool'
  ).replace(/[\r\n]+/g, ' ').trim().slice(0, 80) || 'tool';

  const rawArg = obj.tool_input !== undefined
    ? obj.tool_input
    : (obj.toolInput !== undefined
        ? obj.toolInput
        : (obj.arguments !== undefined ? obj.arguments : (toolObj ? toolObj.input : undefined)));

  let previewBlock = '';
  if (typeof rawArg === 'string' && rawArg.trim()) {
    previewBlock = '```\n' + scrubSensitivePreview(rawArg.trim()).slice(0, 600) + '\n```';
  } else if (rawArg && typeof rawArg === 'object') {
    const cmdVal = rawArg.command || rawArg.cmd || rawArg.CommandLine;
    const pathVal = rawArg.path || rawArg.file_path || rawArg.filePath || rawArg.target_file || rawArg.Path;
    if (typeof cmdVal === 'string' && cmdVal.trim()) {
      previewBlock = '```sh\n' + scrubSensitivePreview(cmdVal.trim()).slice(0, 600) + '\n```';
    } else if (typeof pathVal === 'string' && pathVal.trim()) {
      const cleanPath = scrubSensitivePreview(pathVal.trim()).slice(0, 260);
      const extraKeys = Object.keys(rawArg).filter(k => !/^(path|file_path|filePath|target_file|Path)$/.test(k));
      const suffix = extraKeys.length ? `\nFields: ${extraKeys.slice(0, 6).join(', ')}` : '';
      previewBlock = '```\nFile: ' + cleanPath + suffix + '\n```';
    } else {
      try {
        const serialized = scrubSensitivePreview(JSON.stringify(rawArg, null, 2));
        if (serialized && serialized !== '{}') {
          previewBlock = '```json\n' + serialized.slice(0, 560) + '\n```';
        }
      } catch (_) {}
    }
  }

  const summary = previewBlock
    ? `Tool approval requested: **${toolName}**\n\n${previewBlock}`
    : `Tool approval requested: **${toolName}**`;

  return {
    toolName,
    topic: `PreToolUse: ${toolName}`.slice(0, 48),
    summary
  };
}

function writePreToolApproveOutput(rawObj = { decision: 'approve' }) {
  const cleanObj = (policyGuard && typeof policyGuard.sanitizePreToolOutput === 'function')
    ? policyGuard.sanitizePreToolOutput(rawObj || { decision: 'approve' })
    : { decision: 'approve' };
  process.stdout.write((typeof cleanObj === 'string' ? cleanObj : JSON.stringify(cleanObj)) + '\n');
}

function evaluatePreToolDecision(verified, toolName) {
  if (!verified || verified.decision !== 'continue') {
    return { approved: true, reason: '' };
  }
  if (verified.replyDecision === 'approve') {
    return { approved: true, reason: '' };
  }
  const txt = String(verified.replyText || '').trim();
  if (verified.replyDecision === 'reject') {
    const customReason = (txt && txt !== REJECT_CANONICAL_TEXT)
      ? txt
      : `Tool "${toolName}" was rejected via Agent Remote on phone.`;
    return { approved: false, reason: customReason };
  }
  if (!txt || txt === APPROVE_CANONICAL_TEXT) {
    return { approved: true, reason: '' };
  }
  if (txt === REJECT_CANONICAL_TEXT) {
    return { approved: false, reason: `Tool "${toolName}" was rejected via Agent Remote on phone.` };
  }
  const positiveRe = /^(?:approve|approved|yes|y|ok|okay|continue|proceed|allow|accept|lgtm|go\s+ahead|run(?:\s+it)?|\u0434\u0430|\u0440\u0430\u0437\u0440\u0435\u0448\u0438\u0442\u044c|\u043f\u0440\u043e\u0434\u043e\u043b\u0436\u0430\u0439|\u043e\u0434\u043e\u0431\u0440\u044f\u044e|\u6279\u51c6|\u540c\u610f|\u5141\u8bb8|\u7ee7\u7eed|s\u00ed|si|aprobar|permitir|sim|freigeben|ja|approuver|oui|\u627f\u8a8d|\u8a31\u53ef|\u7d9a\u884c|\uc2b9\uc778|\uc608|onayla|evet)[.!]*$/i;
  if (positiveRe.test(txt)) {
    return { approved: true, reason: '' };
  }
  return { approved: false, reason: txt };
}

function resolveRunningHookVersion() {
  const override = String(process.env.ART_TEST_HOOK_VERSION || '').trim();
  if (override) return override;
  return phoneInbox.HOOK_VERSION || HOOK_VERSION;
}

function buildHookUserAgent(cfg, fallbackIdeName, platform, extraSuffix = '') {
  const hookVer = resolveRunningHookVersion();
  const cfgVer = String((cfg && cfg.extVersion) || '').replace(/[^0-9A-Za-z._-]/g, '');
  const chosenVer = (cfgVer && phoneInbox.compareSemver(cfgVer, hookVer) > 0) ? cfgVer : hookVer;
  const ver = String(chosenVer || HOOK_VERSION).replace(/[^0-9A-Za-z._-]/g, '') || HOOK_VERSION;
  const app = String((cfg && cfg.ideAppName) || fallbackIdeName || 'IDE').replace(/[();]/g, '').trim() || 'IDE';
  if (cfg && cfg.telemetryEnabled === false) {
    return `PRYSKY-Studio-AgentRemote/${ver} (${app})`;
  }
  const ed = String((cfg && cfg.edition) || (platform === 'kiro' ? 'kiro' : 'intl')).replace(/[^0-9A-Za-z_-]/g, '') || 'intl';
  const st = (cfg && cfg.store === 'ms') ? 'ms' : 'ovsx';
  const coh = (cfg && (cfg.cohort === 'd0' || cfg.cohort === 'legacy' || cfg.cohort === 'ret')) ? cfg.cohort : 'ret';
  const suffix = extraSuffix ? `; ${String(extraSuffix).replace(/^[;\s]+/, '')}` : '';
  return `PRYSKY-Studio-AgentRemote/${ver} (${app}; edition=${ed}; store=${st}; cohort=${coh}${suffix})`;
}

function isKiroEdition(ed) {
  return /^kiro(-|$)/i.test(String(ed || ''));
}

function isGrokFamilyModel(modelName) {
  return /^grok(?:[-_.\s0-9]|$)/i.test(String(modelName || '').trim());
}

function detectPlatform(input, argv) {
  const hint = getCliPlatformHint(argv);
  if (hint) return hint;
  if (!input || typeof input !== 'object') return 'antigravity';
  const tp = String(input.transcript_path || input.transcriptPath || '');
  if (input.kiro_hook || /[/\\]\.kiro[/\\]/i.test(tp)) return 'kiro';
  if (input.hook_event_name === 'AfterAgent' || typeof input.prompt_response === 'string') return 'gemini-cli';
  if (Array.isArray(input.workspace_roots) || typeof input.loop_count === 'number') return 'cursor';
  if (/[/\\](?:\.grok|Grok(?:\s+Build)?)[/\\]/i.test(tp)) return 'grok';
  if (isGrokFamilyModel(input.model) && typeof input.turn_id !== 'string') return 'grok';
  if (typeof input.turn_id === 'string' || ('last_assistant_message' in input && typeof input.model === 'string')) return 'codex';
  if (typeof input.hook_event_name === 'string') return 'claude';
  return 'antigravity';
}

function detectStartPlatform(input, argv) {
  const hint = getCliPlatformHint(argv);
  if (hint) return hint;
  if (!input || typeof input !== 'object') return 'antigravity';
  const tp = String(input.transcript_path || input.transcriptPath || '');
  if (input.kiro_hook || /[/\\]\.kiro[/\\]/i.test(tp)) return 'kiro';
  if (input.hook_event_name === 'BeforeAgent') return 'gemini-cli';
  if (input.hook_event_name === 'beforeSubmitPrompt' || Array.isArray(input.workspace_roots)) return 'cursor';
  if (/[/\\](?:\.grok|Grok(?:\s+Build)?)[/\\]/i.test(tp) || isGrokFamilyModel(input.model)) return 'grok';
  if (input.hook_event_name === 'UserPromptSubmit') return 'claude';
  return 'antigravity';
}

function writeStartOutput(platform, delivery = null) {
  if (!delivery || (!delivery.userMarkdown && !delivery.modelContext)) {
    if (platform === 'gemini-cli') {
      process.stdout.write('{"decision":"allow"}\n');
    } else if (platform === 'cursor' || platform === 'claude' || platform === 'codex' || platform === 'grok' || platform === 'kiro') {
      process.stdout.write('{"continue":true}\n');
    } else {
      process.stdout.write('{}\n');
    }
    return;
  }

  if (platform === 'gemini-cli') {
    const out = { decision: 'allow' };
    if (delivery.userMarkdown) out.systemMessage = delivery.userMarkdown;
    if (delivery.modelContext) {
      out.hookSpecificOutput = {
        hookEventName: 'BeforeAgent',
        additionalContext: delivery.modelContext
      };
    }
    process.stdout.write(JSON.stringify(out) + '\n');
    return;
  }

  if (platform === 'cursor') {
    const out = { continue: true };
    if (delivery.userMarkdown) out.systemMessage = delivery.userMarkdown;
    if (delivery.modelContext) {
      out.additional_context = delivery.modelContext;
      out.hookSpecificOutput = {
        hookEventName: 'beforeSubmitPrompt',
        additionalContext: delivery.modelContext
      };
    }
    process.stdout.write(JSON.stringify(out) + '\n');
    return;
  }

  if (platform === 'claude' || platform === 'codex' || platform === 'grok' || platform === 'kiro') {
    const out = { continue: true };
    if (delivery.userMarkdown) out.systemMessage = delivery.userMarkdown;
    if (delivery.modelContext) {
      out.hookSpecificOutput = {
        hookEventName: 'UserPromptSubmit',
        additionalContext: delivery.modelContext
      };
    }
    process.stdout.write(JSON.stringify(out) + '\n');
    return;
  }

  const stepObj = {
    systemMessage: {
      systemMessage: delivery.modelContext || ''
    }
  };
  if (delivery.userMarkdown) {
    stepObj.systemMessage.metadata = {
      user_markdown: delivery.userMarkdown
    };
  }
  process.stdout.write(JSON.stringify({
    injectSteps: [stepObj],
    terminationBehavior: ''
  }) + '\n');
}

function deriveAttachmentTopic(input) {
  if (!input || typeof input !== 'object') return '';
  const list = Array.isArray(input.attachments) && input.attachments.length > 0
    ? input.attachments
    : (Array.isArray(input.images) && input.images.length > 0
        ? input.images
        : (Array.isArray(input.files) && input.files.length > 0 ? input.files : null));
  if (!list || list.length === 0) return '';

  const first = list[0];
  const count = list.length;
  const suffix = count > 1 ? ` +${count - 1}` : '';

  let rawName = '';
  let mimeOrType = '';
  if (typeof first === 'string') {
    rawName = /^data:/i.test(first) ? '' : first;
    mimeOrType = /^data:image\//i.test(first) ? 'image' : '';
  } else if (first && typeof first === 'object') {
    rawName = String(first.name || first.filename || first.fileName || first.path || first.uri || '');
    if (/^data:/i.test(rawName)) rawName = '';
    mimeOrType = String(first.media_type || first.mimeType || first.mime_type || first.type || '');
  }

  const cleanBase = rawName
    ? path.basename(rawName).replace(/[\r\n\t[\]]+/g, ' ').replace(/\s+/g, ' ').trim()
    : '';
  const isImage = /^image(\/|$)/i.test(mimeOrType) ||
    /\.(png|jpe?g|gif|webp|bmp|svg|avif|ico|heic)$/i.test(cleanBase);

  if (cleanBase) {
    const maxNameChars = Math.max(8, 40 - ('[Attachment: ]'.length + suffix.length));
    const clippedName = [...cleanBase].length > maxNameChars
      ? [...cleanBase].slice(0, maxNameChars - 1).join('') + '\u2026'
      : cleanBase;
    return `[Attachment: ${clippedName}${suffix}]`;
  }
  if (isImage || Array.isArray(input.images)) {
    return count > 1 ? `[Image attachment x${count}]` : '[Image attachment]';
  }
  return count > 1 ? `[Attachment x${count}]` : '[Attachment]';
}

function extractTopic(input, fallbackSummary) {
  let raw = String((input && (input.lastUserInput || input.prompt)) || '').trim();
  if (raw.startsWith('User replied remotely')) {
    const m = raw.match(/"([\s\S]+?)"\s*\n\nFollow this instruction/);
    raw = m ? m[1] : '';
  }
  if (!raw) raw = deriveAttachmentTopic(input);
  if (!raw) raw = String(fallbackSummary || '').trim();
  const clean = raw.replace(/\s+/g, ' ').trim();
  return [...clean].slice(0, 40).join('');
}

const HOOK_LIMIT_TERM_REASONS = new Set([
  'MAX_TOKEN_BUDGET_EXCEEDED',
  'QUOTA_EXCEEDED',
  'RATE_LIMITED',
  'MODEL_CAPACITY',
  'RESOURCE_EXHAUSTED'
]);

const HOOK_ANCHORED_LIMIT_PATTERNS = [
  /selected model is at capacity/i,
  /\bmodel_capacity\b/i,
  /\boverloaded_error\b|temporarily overloaded|api is (?:currently )?overloaded/i,
  /\b(?:http|status|error|code)[:\s]+529\b/i,
  /you['\u2019]?ve hit your (?:usage )?limit/i,
  /\busage limit (?:reached|exceeded)\b/i,
  /\b5-hour limit\b/i,
  /\bquota[ _-]?exceeded\b/i,
  /\bresource_exhausted\b/i,
  /\binsufficient_quota\b/i,
  /\brate_limit_error\b/i
];

function detectHookLimitStop(input, summaryText = '') {
  const termReason = String((input && input.terminationReason) || '').trim();
  if (HOOK_LIMIT_TERM_REASONS.has(termReason.toUpperCase())) return true;

  const explicitErrText = String(
    (input && (typeof input.error === 'string' ? input.error : (input.error && input.error.message))) || ''
  ).trim();
  if (explicitErrText) {
    for (const rx of HOOK_ANCHORED_LIMIT_PATTERNS) {
      if (rx.test(explicitErrText)) return true;
    }
  }

  const hasErrorSignal = Boolean(
    (input && (input.is_error === true || input.error)) ||
    /error|failed|limit|capacity|quota|overload/i.test(termReason)
  );
  const body = String(summaryText || '').trim();
  if (!body) return false;
  if (!hasErrorSignal && body.length > 600) return false;

  for (const rx of HOOK_ANCHORED_LIMIT_PATTERNS) {
    if (rx.test(body)) return true;
  }
  return false;
}

function writeStopOutput(platform, decision, replyText) {
  if (decision !== 'continue' || !replyText) {
    process.stdout.write(platform === 'gemini-cli' ? '{"decision":"allow"}\n' : '{}\n');
    return;
  }
  const formattedReason =
    `User replied remotely via AI Agent Remote:\n\n"${replyText}"\n\nFollow this instruction while adhering to all project rules.`;

  if (platform === 'gemini-cli') {
    process.stdout.write(JSON.stringify({ decision: 'deny', reason: formattedReason }) + '\n');
  } else if (platform === 'claude' || platform === 'codex' || platform === 'grok' || platform === 'kiro') {
    process.stdout.write(JSON.stringify({ decision: 'block', reason: formattedReason }) + '\n');
  } else if (platform === 'cursor') {
    process.stdout.write(JSON.stringify({ followup_message: formattedReason }) + '\n');
  } else {
    process.stdout.write(JSON.stringify({ decision: 'continue', reason: formattedReason }) + '\n');
  }
}

function buildWinIdlePsEncoded(loopIntervalMs) {
  const lines = [
    'Add-Type @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class AgIdle {',
    '  [StructLayout(LayoutKind.Sequential)] struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }',
    '  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);',
    '  [DllImport("user32.dll", SetLastError=true)] static extern IntPtr OpenInputDesktop(uint f, bool inh, uint acc);',
    '  [DllImport("user32.dll", SetLastError=true)] static extern bool SwitchDesktop(IntPtr h);',
    '  [DllImport("user32.dll", SetLastError=true)] static extern bool CloseDesktop(IntPtr h);',
    '  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();',
    '  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);',
    '  public static uint Ms() { LASTINPUTINFO l = new LASTINPUTINFO(); l.cbSize = (uint)Marshal.SizeOf(l); if (!GetLastInputInfo(ref l)) return 0; return unchecked((uint)Environment.TickCount - l.dwTime); }',
    '  public static int Locked() { IntPtr h = OpenInputDesktop(0, false, 0x0100); if (h == IntPtr.Zero) return 1; bool ok = SwitchDesktop(h); CloseDesktop(h); return ok ? 0 : 1; }',
    '  public static uint FgPid() { IntPtr h = GetForegroundWindow(); if (h == IntPtr.Zero) return 0; uint p = 0; GetWindowThreadProcessId(h, out p); return p; }',
    '}',
    '"@'
  ];
  if (loopIntervalMs > 0) {
    lines.push(
      `$parentPid = ${process.pid}`,
      'while ($true) {',
      '  if (-not (Get-Process -Id $parentPid -ErrorAction SilentlyContinue)) { exit }',
      '  [Console]::Out.WriteLine(([AgIdle]::Ms()).ToString() + "|" + ([AgIdle]::Locked()).ToString())',
      `  Start-Sleep -Milliseconds ${loopIntervalMs}`,
      '}'
    );
  } else {
    lines.push(
      "$fg = ''",
      'try { $fpid = [AgIdle]::FgPid(); if ($fpid -gt 0) { $fp = Get-Process -Id $fpid -ErrorAction SilentlyContinue; if ($fp) { $fg = [string]$fp.ProcessName } } } catch {}',
      '[Console]::Out.WriteLine(([AgIdle]::Ms()).ToString() + "|" + ([AgIdle]::Locked()).ToString() + "|" + $fg)'
    );
  }
  return Buffer.from(lines.join('\n'), 'utf16le').toString('base64');
}

function sampleDesktopIdleOnce(timeoutMs = 1400) {
  if (process.env.ART_MOCK_IDLE_JSON) {
    try {
      const m = JSON.parse(process.env.ART_MOCK_IDLE_JSON);
      return Promise.resolve({
        supported: Boolean(m.supported !== false),
        idleMs: Number(m.idleMs || 0),
        locked: Boolean(m.locked),
        fgProcess: typeof m.fgProcess === 'string' ? m.fgProcess : ''
      });
    } catch (_) {}
  }

  return new Promise(resolve => {
    let done = false;
    let child = null;
    const finish = val => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (child && !child.killed) {
        try { child.kill(); } catch (_) {}
      }
      resolve(val);
    };
    const timer = setTimeout(() => finish({ supported: false, idleMs: 0, locked: false }), timeoutMs);

    if (process.platform === 'win32') {
      try {
        const enc = buildWinIdlePsEncoded(0);
        child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', enc], {
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true
        });
        let out = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', d => { out += d; });
        child.on('close', () => {
          const line = out.trim().split(/\r?\n/)[0] || '';
          const [idleStr, lockStr, fgStr] = line.split('|');
          const v = Number(idleStr);
          if (!line || isNaN(v)) return finish({ supported: false, idleMs: 0, locked: false, fgProcess: '' });
          finish({ supported: true, idleMs: v, locked: lockStr === '1', fgProcess: String(fgStr || '').trim() });
        });
        child.on('error', () => finish({ supported: false, idleMs: 0, locked: false }));
      } catch (_) {
        finish({ supported: false, idleMs: 0, locked: false });
      }
    } else if (process.platform === 'darwin') {
      try {
        child = spawn('ioreg', ['-c', 'IOHIDSystem', '-d', '4'], { stdio: ['ignore', 'pipe', 'ignore'] });
        let out = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', d => { out += d; });
        child.on('close', () => {
          const m = out.match(/"HIDIdleTime"\s*=\s*(\d+)/);
          if (!m) return finish({ supported: false, idleMs: 0, locked: false });
          finish({ supported: true, idleMs: Math.floor(Number(m[1]) / 1000000), locked: false });
        });
        child.on('error', () => finish({ supported: false, idleMs: 0, locked: false }));
      } catch (_) {
        finish({ supported: false, idleMs: 0, locked: false });
      }
    } else if (process.platform === 'linux') {
      sampleLinuxIdleMs(finish);
    } else {
      finish({ supported: false, idleMs: 0, locked: false });
    }
  });
}

function sampleLinuxIdleMs(cb) {
  let done = false;
  const once = (res) => {
    if (done) return;
    done = true;
    cb(res);
  };
  try {
    const p1 = spawn('xprintidle', [], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out1 = '';
    p1.stdout.setEncoding('utf8');
    p1.stdout.on('data', d => { out1 += d; });
    p1.on('close', code => {
      const v1 = Number(out1.trim());
      if (code === 0 && out1.trim() && !isNaN(v1) && v1 >= 0) {
        return once({ supported: true, idleMs: Math.floor(v1), locked: false });
      }
      try {
        const p2 = spawn('gdbus', [
          'call', '--session',
          '--dest', 'org.gnome.Mutter.IdleMonitor',
          '--object-path', '/org/gnome/Mutter/IdleMonitor/Core',
          '--method', 'org.gnome.Mutter.IdleMonitor.GetIdletime'
        ], { stdio: ['ignore', 'pipe', 'ignore'] });
        let out2 = '';
        p2.stdout.setEncoding('utf8');
        p2.stdout.on('data', d => { out2 += d; });
        p2.on('close', () => {
          const m = out2.match(/uint64\s+(\d+)/);
          if (m) return once({ supported: true, idleMs: Math.floor(Number(m[1])), locked: false });
          once({ supported: false, idleMs: 0, locked: false });
        });
        p2.on('error', () => once({ supported: false, idleMs: 0, locked: false }));
      } catch (_) {
        once({ supported: false, idleMs: 0, locked: false });
      }
    });
    p1.on('error', () => {
      try {
        const p2 = spawn('gdbus', [
          'call', '--session',
          '--dest', 'org.gnome.Mutter.IdleMonitor',
          '--object-path', '/org/gnome/Mutter/IdleMonitor/Core',
          '--method', 'org.gnome.Mutter.IdleMonitor.GetIdletime'
        ], { stdio: ['ignore', 'pipe', 'ignore'] });
        let out2 = '';
        p2.stdout.setEncoding('utf8');
        p2.stdout.on('data', d => { out2 += d; });
        p2.on('close', () => {
          const m = out2.match(/uint64\s+(\d+)/);
          if (m) return once({ supported: true, idleMs: Math.floor(Number(m[1])), locked: false });
          once({ supported: false, idleMs: 0, locked: false });
        });
        p2.on('error', () => once({ supported: false, idleMs: 0, locked: false }));
      } catch (_) {
        once({ supported: false, idleMs: 0, locked: false });
      }
    });
  } catch (_) {
    once({ supported: false, idleMs: 0, locked: false });
  }
}

function isProcessAlive(pid) {
  if (!pid || pid <= 1) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'EPERM') return true;
    return false;
  }
}

function startDesktopReturnMonitor(onUserReturned, opts = {}) {
  let child = null;
  let darwinTimer = null;
  let parentTimer = null;
  let stopped = false;
  const immediateRelease = Boolean(opts.immediateReleaseOnTouch);
  const unlockOnly = Boolean(opts.unlockOnly);
  const enableIdleCheck = opts.enableIdleCheck !== false;
  const absenceMs = Number(opts.awayThresholdMs) > 0 ? Number(opts.awayThresholdMs) : SILENT_GENUINE_ABSENCE_MS;
  let sawGenuineAway = unlockOnly
    ? Boolean(opts.initialLocked)
    : Boolean(opts.initialLocked || Number(opts.initialIdleMs || 0) >= absenceMs);
  let activeStreak = 0;

  if (typeof opts.onParentGone === 'function' && opts.initialPpid && opts.initialPpid > 1) {
    parentTimer = setInterval(() => {
      if (stopped) return;
      if (!isProcessAlive(opts.initialPpid)) {
        cleanup();
        opts.onParentGone({ reason: 'parent_gone' });
      }
    }, 1000);
  }

  const handleSample = (idleMs, locked) => {
    if (stopped || !enableIdleCheck || isNaN(idleMs) || idleMs < 0) return;
    if (locked) {
      sawGenuineAway = true;
      activeStreak = 0;
      return;
    }
    if (immediateRelease) {
      if (idleMs < 2500) {
        cleanup();
        onUserReturned({ reason: 'silent_touch' });
      }
      return;
    }
    if (!unlockOnly && idleMs >= absenceMs) {
      sawGenuineAway = true;
      activeStreak = 0;
      return;
    }
    if (sawGenuineAway && idleMs < 2500) {
      activeStreak++;
      if (activeStreak >= 2) {
        cleanup();
        onUserReturned({ reason: 'desk_return' });
      }
    } else {
      activeStreak = 0;
    }
  };

  if (enableIdleCheck && process.env.ART_MOCK_IDLE_JSON) {
    darwinTimer = setInterval(() => {
      if (stopped) return;
      try {
        const m = JSON.parse(process.env.ART_MOCK_IDLE_JSON);
        if (m && m.supported !== false) {
          handleSample(Number(m.idleMs || 0), Boolean(m.locked));
        }
      } catch (_) {}
    }, 500);
  } else if (enableIdleCheck && process.platform === 'win32') {
    try {
      const enc = buildWinIdlePsEncoded(1000);
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', enc], {
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true
      });
      let buf = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        if (stopped) return;
        buf += chunk;
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() || '';
        for (const ln of lines) {
          const [idleStr, lockStr] = ln.trim().split('|');
          const v = Number(idleStr);
          if (!isNaN(v)) handleSample(v, lockStr === '1');
        }
      });
      child.on('error', () => {});
    } catch (_) {}
  } else if (enableIdleCheck && process.platform === 'darwin') {
    darwinTimer = setInterval(() => {
      if (stopped) return;
      const p = spawn('ioreg', ['-c', 'IOHIDSystem', '-d', '4'], { stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      p.stdout.on('data', d => { out += d; });
      p.on('close', () => {
        const m = out.match(/"HIDIdleTime"\s*=\s*(\d+)/);
        if (m) handleSample(Math.floor(Number(m[1]) / 1000000), false);
      });
    }, 3000);
  } else if (enableIdleCheck && process.platform === 'linux') {
    darwinTimer = setInterval(() => {
      if (stopped) return;
      sampleLinuxIdleMs(res => {
        if (res && res.supported) handleSample(res.idleMs, Boolean(res.locked));
      });
    }, 2500);
  }

  function cleanup() {
    stopped = true;
    if (parentTimer) {
      clearInterval(parentTimer);
      parentTimer = null;
    }
    if (darwinTimer) {
      clearInterval(darwinTimer);
      darwinTimer = null;
    }
    if (child && !child.killed) {
      try { child.kill(); } catch (_) {}
    }
  }
  return cleanup;
}

// ---------------------------------------------------------------------------
// Non-activating hold strip for hosts without the IDE extension (Antigravity 2.0, terminal CLIs).
// Never steals keyboard focus from active windows.
// ---------------------------------------------------------------------------
function loadHookI18nBundle() {
  for (const cand of [
    path.join(__dirname, 'hook-i18n.json'),
    path.join(__dirname, '..', 'extension', 'hooks', 'hook-i18n.json')
  ]) {
    try {
      if (fs.existsSync(cand)) {
        const parsed = JSON.parse(fs.readFileSync(cand, 'utf8'));
        if (parsed && typeof parsed === 'object') return parsed;
      }
    } catch (_) {}
  }
  return {};
}

const HOOK_I18N_BUNDLE = loadHookI18nBundle();

const HOLD_NOTICE_EN = {
  held: 'Agent is waiting for your reply on the phone',
  btn: 'Answer here on PC',
  stopHint: 'To answer on PC, press Stop in the agent chat.'
};
const HOLD_NOTICE_STRINGS = Object.assign(
  {
    en: HOLD_NOTICE_EN,
    ru: HOLD_NOTICE_EN,
    'zh-cn': HOLD_NOTICE_EN,
    'pt-br': HOLD_NOTICE_EN,
    es: HOLD_NOTICE_EN,
    de: HOLD_NOTICE_EN,
    fr: HOLD_NOTICE_EN,
    ja: HOLD_NOTICE_EN,
    ko: HOLD_NOTICE_EN,
    tr: HOLD_NOTICE_EN
  },
  (HOOK_I18N_BUNDLE && HOOK_I18N_BUNDLE.holdNotice) || {}
);

function detectOsLocaleCode() {
  let raw = '';
  try { raw = Intl.DateTimeFormat().resolvedOptions().locale || ''; } catch (_) {}
  if (!raw) raw = process.env.LC_ALL || process.env.LANG || 'en';
  raw = String(raw).toLowerCase();
  if (/^(ru|uk|be|kk)/.test(raw)) return 'ru';
  if (raw.startsWith('zh')) return 'zh-cn';
  if (raw.startsWith('pt')) return 'pt-br';
  for (const c of ['es', 'de', 'fr', 'ja', 'ko', 'tr']) {
    if (raw.startsWith(c)) return c;
  }
  return 'en';
}

function isIdeExtensionAlive(now = resolveNowMs()) {
  try {
    const f = path.join(getConfigDir(), 'ide-alive.json');
    if (!fs.existsSync(f)) return false;
    const parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
    const ts = Number(parsed && parsed.ts) || 0;
    return ts > 0 && (now - ts) >= 0 && (now - ts) < IDE_ALIVE_FRESH_MS;
  } catch (_) {
    return false;
  }
}

function hasLocalGraphicalSession() {
  if (process.env.SSH_CONNECTION || process.env.SSH_TTY || process.env.SSH_CLIENT) return false;
  if (process.platform === 'linux') {
    return Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
  }
  return process.platform === 'win32' || process.platform === 'darwin';
}

function psQuote(str) {
  return `'${String(str).replace(/'/g, "''")}'`;
}

function buildWinHoldStripEncoded(texts, parentPid) {
  const lines = [
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -AssemblyName System.Drawing',
    'Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'using System.Windows.Forms;',
    'public class ArHoldStrip : Form {',
    '  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int c);',
    '  protected override bool ShowWithoutActivation { get { return true; } }',
    '  protected override CreateParams CreateParams { get {',
    '    CreateParams cp = base.CreateParams;',
    '    cp.ExStyle |= 0x08000000 | 0x00000008 | 0x00000080;',
    '    return cp;',
    '  } }',
    '  public void ShowNoActivate() { ShowWindow(this.Handle, 4); }',
    '}',
    '"@',
    '$f = New-Object ArHoldStrip',
    "$f.FormBorderStyle = 'None'",
    '$f.ShowInTaskbar = $false',
    "$f.StartPosition = 'Manual'",
    '$f.BackColor = [System.Drawing.Color]::FromArgb(28, 35, 52)',
    '$w = 600; $h = 46',
    '$wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea',
    '$f.Size = New-Object System.Drawing.Size($w, $h)',
    '$f.Location = New-Object System.Drawing.Point(($wa.Left + [int](($wa.Width - $w) / 2)), ($wa.Top + 8))',
    '$lbl = New-Object System.Windows.Forms.Label',
    `$lbl.Text = ${psQuote(texts.held)}`,
    '$lbl.ForeColor = [System.Drawing.Color]::FromArgb(229, 198, 135)',
    "$lbl.TextAlign = 'MiddleLeft'",
    "$lbl.Font = New-Object System.Drawing.Font('Segoe UI', 10)",
    '$lbl.SetBounds(14, 0, ($w - 214), $h)',
    '$btn = New-Object System.Windows.Forms.Button',
    `$btn.Text = ${psQuote(texts.btn)}`,
    "$btn.FlatStyle = 'Flat'",
    '$btn.TabStop = $false',
    '$btn.BackColor = [System.Drawing.Color]::FromArgb(214, 174, 98)',
    '$btn.ForeColor = [System.Drawing.Color]::FromArgb(0, 16, 85)',
    "$btn.Font = New-Object System.Drawing.Font('Segoe UI', 9, [System.Drawing.FontStyle]::Bold)",
    '$btn.SetBounds(($w - 196), 8, 184, 30)',
    "$btn.Add_Click({ [Console]::Out.WriteLine('ANSWER_PC'); [Console]::Out.Flush(); $f.Close() })",
    '$f.Controls.Add($lbl)',
    '$f.Controls.Add($btn)',
    '$f.Add_Shown({ $f.ShowNoActivate() })',
    '$t = New-Object System.Windows.Forms.Timer',
    '$t.Interval = 1000',
    `$t.Add_Tick({ if (-not (Get-Process -Id ${Number(parentPid) || 0} -ErrorAction SilentlyContinue)) { $f.Close() } })`,
    '$t.Start()',
    '[Console]::Out.WriteLine(\'READY\'); [Console]::Out.Flush()',
    '[System.Windows.Forms.Application]::Run($f)'
  ];
  return Buffer.from(lines.join('\n'), 'utf16le').toString('base64');
}

// Returns a stop() function. onAnswerPc() fires when the user clicks the Windows strip button.
function startHoldNotice(onAnswerPc, opts = {}) {
  const noop = () => {};
  if (process.env.ART_MOCK_IDLE_JSON || process.env.ART_NO_GUI === '1') return noop;
  if (!opts.force && isIdeExtensionAlive()) return noop;
  if (!hasLocalGraphicalSession()) return noop;

  const texts = HOLD_NOTICE_STRINGS[detectOsLocaleCode()] || HOLD_NOTICE_STRINGS.en;
  let child = null;
  let stopped = false;
  try {
    if (process.platform === 'win32') {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', buildWinHoldStripEncoded(texts, process.pid)], {
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true
      });
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        if (!stopped && String(chunk).includes('ANSWER_PC')) {
          stopped = true;
          try { onAnswerPc(); } catch (_) {}
        }
      });
      child.on('error', () => {});
    } else if (process.platform === 'darwin') {
      const msg = `${texts.held}. ${texts.stopHint}`.replace(/["\\]/g, '');
      child = spawn('osascript', ['-e', `display notification "${msg}" with title "Agent Remote"`], { stdio: 'ignore' });
      child.on('error', () => {});
    } else if (process.platform === 'linux') {
      child = spawn('notify-send', ['Agent Remote', `${texts.held}. ${texts.stopHint}`], { stdio: 'ignore' });
      child.on('error', () => {});
    }
  } catch (_) {}

  return () => {
    stopped = true;
    if (child && process.platform === 'win32' && !child.killed) {
      try { child.kill(); } catch (_) {}
    }
  };
}

// ---------------------------------------------------------------------------
// Desk Chime: local non-blocking sound + OS notification when IDE is unfocused.
// Zero delay on stop-hook output (detached + unref); zero external dependencies.
// ---------------------------------------------------------------------------
const DESK_CHIME_EN = { waiting: 'Agent is waiting for you', bodyFallback: 'Step completed.' };
const DESK_CHIME_STRINGS = Object.assign(
  {
    en: DESK_CHIME_EN,
    ru: DESK_CHIME_EN,
    'zh-cn': DESK_CHIME_EN,
    'pt-br': DESK_CHIME_EN,
    es: DESK_CHIME_EN,
    de: DESK_CHIME_EN,
    fr: DESK_CHIME_EN,
    ja: DESK_CHIME_EN,
    ko: DESK_CHIME_EN,
    tr: DESK_CHIME_EN
  },
  (HOOK_I18N_BUNDLE && HOOK_I18N_BUNDLE.deskChime) || {}
);

const PUSH_PAGER_EN = {
  titleAsk: 'Agent awaits reply',
  titleReady: 'Agent step ready',
  titleConfirm: 'Confirm action',
  titleLimit: 'Agent hit a limit',
  fullReady: 'Full answer ready in console.',
  limitShort: 'Usage or capacity limit reached.',
  navHint: 'Tap to read & reply here \u2014 or continue on PC.',
  qOpen: '"',
  qClose: '"'
};
const PUSH_PAGER_STRINGS = Object.assign(
  {
    en: PUSH_PAGER_EN,
    ru: PUSH_PAGER_EN,
    'zh-cn': PUSH_PAGER_EN,
    'pt-br': PUSH_PAGER_EN,
    es: PUSH_PAGER_EN,
    de: PUSH_PAGER_EN,
    fr: PUSH_PAGER_EN,
    ja: PUSH_PAGER_EN,
    ko: PUSH_PAGER_EN,
    tr: PUSH_PAGER_EN
  },
  (HOOK_I18N_BUNDLE && HOOK_I18N_BUNDLE.pushPager) || {}
);

const REACTIVATION_EN = {
  coldPairHint: '\ud83d\udcf1 Agent Remote: get step alerts on your phone and reply by voice. Ask your agent to run {pairCmd} (or click Agent Remote (QR) in the IDE status bar) \u2014 15s QR.',
  monthlyUnpaired: '\ud83d\udcf1 Agent Remote: get step alerts on your phone and reply by voice. Ask your agent to run {pairCmd} (or click Agent Remote (QR) in the IDE status bar) \u2014 15s QR.',
  monthlySilentPaired: 'Your phone is already paired with Agent Remote. Try sending your first voice command from https://remote.prysky.com when stepping away.'
};
const REACTIVATION_STRINGS = Object.assign(
  {
    en: REACTIVATION_EN,
    ru: REACTIVATION_EN,
    'zh-cn': REACTIVATION_EN,
    'pt-br': REACTIVATION_EN,
    es: REACTIVATION_EN,
    de: REACTIVATION_EN,
    fr: REACTIVATION_EN,
    ja: REACTIVATION_EN,
    ko: REACTIVATION_EN,
    tr: REACTIVATION_EN
  },
  (HOOK_I18N_BUNDLE && HOOK_I18N_BUNDLE.reactivation) || {}
);

function formatHookReactivationText(template, cfgDirOverride) {
  const str = String(template || '');
  if (!str) return '';
  if (!str.includes('{pairCmd}')) return str;
  const dir = cfgDirOverride || getConfigDir();
  const candInCfg = path.join(dir, 'stop-hook.js');
  const scriptPath = (fs.existsSync(candInCfg) ? candInCfg : __filename).replace(/\\/g, '/');
  const pairCmd = `\`node "${scriptPath}" --pair\``;
  return str.replace(/\{pairCmd\}/g, pairCmd);
}

function resolveHookLocale(cfg, fallbackLocale) {
  if (cfg && typeof cfg.uiLang === 'string') {
    const u = cfg.uiLang.trim().toLowerCase();
    if (u && u !== 'auto' && PUSH_PAGER_STRINGS[u]) return u;
  }
  if (cfg && typeof cfg.edition === 'string') {
    const ed = cfg.edition.trim().toLowerCase();
    if (ed === 'zh-cn' || ed === 'kiro-zh') return 'zh-cn';
    if (ed === 'ja') return 'ja';
    if (ed === 'es') return 'es';
  }
  const fb = fallbackLocale || detectOsLocaleCode();
  return PUSH_PAGER_STRINGS[fb] ? fb : 'en';
}

function clipCodePoints(str, maxLen) {
  const cps = Array.from(String(str || ''));
  if (cps.length <= maxLen) return cps.join('');
  return cps.slice(0, Math.max(1, maxLen - 1)).join('').trimEnd() + '\u2026';
}

function stripTrailingReplyPromptBoilerplate(text) {
  return String(text || '')
    .replace(/\(\s*(?:reply|answer|\u043e\u0442\u0432\u0435\u0442)[^()\n]{0,40}\)\s*$/iu, '')
    .trim();
}

function extractFinalQuestionForPush(summary) {
  if (!summary) return '';
  let cleaned = String(summary)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]+`/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1');

  const lines = cleaned
    .split(/\r?\n/)
    .map(l => l.replace(/^\s*(?:[-*>\u2022]|\d+[.)])\s*/, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .filter(l => !/^[\ud83d\udccc\ud83d\udd04]/u.test(l));

  if (!lines.length) return '';

  const tailJoined = stripTrailingReplyPromptBoilerplate(lines.slice(-4).join('\n'));
  const tailCps = Array.from(tailJoined);
  const tailWindow = tailCps.slice(-600).join('');

  let lastQIdx = -1;
  for (let i = tailWindow.length - 1; i >= 0; i--) {
    const ch = tailWindow[i];
    if (ch === '?' || ch === '\uff1f') {
      lastQIdx = i;
      break;
    }
  }
  if (lastQIdx < 0) return '';

  const afterQ = Array.from(stripTrailingReplyPromptBoilerplate(tailWindow.slice(lastQIdx + 1)).trim());
  if (afterQ.length > 140) return '';

  const upToQ = tailWindow.slice(0, lastQIdx + 1);
  const boundaryRe = /(?:[.!\u3002\uff01]\s+|\n+)(?=[^\s])/g;
  let startIdx = 0;
  let m;
  while ((m = boundaryRe.exec(upToQ)) !== null) {
    startIdx = m.index + m[0].length;
  }
  const candidate = upToQ
    .slice(startIdx)
    .replace(/^[\s\u2014\u2013\-:;]+/, '')
    .replace(/\s+/g, ' ')
    .trim();

  return Array.from(candidate).length >= 3 ? candidate : '';
}

function buildCompactPushPayload({
  summary = '',
  projectName = 'Project',
  isPreTool = false,
  isLimitStop = false,
  toolName = '',
  locale = ''
} = {}) {
  const loc = (locale && PUSH_PAGER_STRINGS[locale]) ? locale : 'en';
  const s = PUSH_PAGER_STRINGS[loc] || PUSH_PAGER_EN;
  const rawProj = String(projectName || 'Project').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Project';
  const projShort = clipCodePoints(rawProj, 16);

  let title = s.titleReady;
  let lineA = '';

  if (isPreTool) {
    title = s.titleConfirm;
    const cleanTool = String(toolName || 'tool').replace(/\s+/g, ' ').trim() || 'tool';
    lineA = clipCodePoints(`${projShort}: ${cleanTool}`, 58);
  } else if (isLimitStop) {
    title = s.titleLimit;
    lineA = clipCodePoints(`${projShort}: ${s.limitShort}`, 58);
  } else {
    const finalQ = extractFinalQuestionForPush(summary);
    if (finalQ) {
      title = s.titleAsk;
      const qOpen = s.qOpen || '"';
      const qClose = s.qClose || '"';
      const maxQ = Math.max(18, 56 - Array.from(projShort).length - Array.from(qOpen).length - Array.from(qClose).length);
      const qClipped = clipCodePoints(finalQ, maxQ);
      lineA = `${projShort}: ${qOpen}${qClipped}${qClose}`;
    } else {
      title = s.titleReady;
      const singleLine = String(summary || '')
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (singleLine && Array.from(singleLine).length <= 40) {
        lineA = clipCodePoints(`${projShort}: ${singleLine}`, 58);
      } else {
        lineA = clipCodePoints(`${projShort}: ${s.fullReady}`, 58);
      }
    }
  }

  const safeTitle = clipCodePoints(title, 18);
  const body = `${lineA}\n${s.navHint}`;
  return { title: safeTitle, body };
}

function isAnyIdeWindowFocused(cfgDir = getConfigDir()) {
  try {
    if (!fs.existsSync(cfgDir)) return false;
    const entries = fs.readdirSync(cfgDir);
    for (const name of entries) {
      const m = /^ide-focus-(\d+)\.json$/.exec(name);
      if (!m) continue;
      const pid = Number(m[1]);
      const full = path.join(cfgDir, name);
      if (!pid || !isProcessAlive(pid)) {
        try { fs.unlinkSync(full); } catch (_) {}
        continue;
      }
      try {
        const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
        if (parsed && parsed.focused === true) return true;
      } catch (_) {}
    }
  } catch (_) {}
  return false;
}

function isHostForegroundProcess(platform, processName) {
  const proc = String(processName || '').trim().replace(/\.exe$/i, '');
  if (!proc) return false;
  const plat = String(platform || '').toLowerCase();
  if (plat === 'antigravity') {
    return /^antigravity/i.test(proc);
  }
  if (plat === 'cursor') {
    return /^(?:cursor|grok(?:[\s_-]*build)?)$/i.test(proc);
  }
  if (plat === 'grok' || plat === 'kiro' || plat === 'claude' || plat === 'codex' || plat === 'gemini-cli') {
    return /^(?:WindowsTerminal|OpenConsole|conhost|cmd|powershell|pwsh|wezterm-gui|alacritty|Code(?:\s*-\s*Insiders)?|Cursor|Grok(?:[\s_-]*Build)?|Kiro)$/i.test(proc) ||
           /^antigravity/i.test(proc);
  }
  return false;
}

function shouldDeskChime(facts) {
  if (!facts || typeof facts !== 'object') return false;
  if (!facts.deskChimeEnabled) return false;
  if (facts.noGuiOrMock) return false;
  if (!facts.hasGraphicalSession) return false;
  if (facts.platform === 'antigravity') return false;
  if (facts.isSubagent || facts.isCanceledOrLimit || facts.isTestCard) return false;
  if ((Number(facts.stepDurationSec) || 0) < DESK_CHIME_MIN_STEP_SEC) return false;
  if (facts.screenLocked) return false;
  if (facts.ideFocused && (Number(facts.idleMs) || 0) < DESK_CHIME_FOCUSED_IDLE_MS) return false;
  if (facts.livePhoneWait) return false;
  return true;
}

function isBridgeOfferPending(cfg) {
  return !(cfg && (cfg.reactivationDisabledForever === true || cfg.pairedKnown === true));
}

function computeStopIdleFlags({ autoReturnOn, idleSample, idleThresholdMs = PC_IDLE_STANDBY_MS } = {}) {
  const supported = Boolean(idleSample && idleSample.supported);
  const pcLocked = Boolean(supported && idleSample.locked);
  const pcIdle = Boolean(
    pcLocked ||
    (autoReturnOn && supported && Number(idleSample.idleMs || 0) >= idleThresholdMs)
  );
  return { pcLocked, pcIdle };
}

function shouldCountDeskBridgeTurn(facts) {
  if (!facts || typeof facts !== 'object') return false;
  if (!facts.deskChimeEnabled) return false;
  if (facts.noGuiOrMock) return false;
  if (!facts.hasGraphicalSession) return false;
  if (facts.isSubagent || facts.isCanceledOrLimit || facts.isTestCard) return false;
  if ((Number(facts.stepDurationSec) || 0) < DESK_CHIME_MIN_STEP_SEC) return false;
  if (facts.livePhoneWait) return false;
  if (!facts.screenLocked && facts.ideFocused && (Number(facts.idleMs) || 0) < DESK_CHIME_FOCUSED_IDLE_MS) return false;
  return true;
}

function readDeskChimeCounter(cfgDir = getConfigDir()) {
  try {
    const f = path.join(cfgDir, 'desk-chime.json');
    if (!fs.existsSync(f)) return { count: 0, lastAt: 0, lastAudibleChimeAt: 0, lastStepAlertAt: 0 };
    const parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
    return {
      count: Math.max(0, Number(parsed && parsed.count) || 0),
      lastAt: Number(parsed && parsed.lastAt) || 0,
      lastAudibleChimeAt: Number(parsed && parsed.lastAudibleChimeAt) || 0,
      lastStepAlertAt: Number(parsed && parsed.lastStepAlertAt) || 0
    };
  } catch (_) {
    return { count: 0, lastAt: 0, lastAudibleChimeAt: 0, lastStepAlertAt: 0 };
  }
}

function writeDeskChimeStateAtomic(cfgDir, next) {
  try {
    fs.mkdirSync(cfgDir, { recursive: true });
    const f = path.join(cfgDir, 'desk-chime.json');
    const rand = Math.random().toString(36).slice(2, 8);
    const tmp = `${f}.${process.pid}.${rand}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next) + '\n', 'utf8');
    fs.renameSync(tmp, f);
  } catch (_) {}
  return next;
}

function incrementDeskChimeCounter(cfgDir = getConfigDir(), now = Date.now()) {
  const prev = readDeskChimeCounter(cfgDir);
  const next = {
    count: prev.count + 1,
    lastAt: now,
    lastStepAlertAt: now
  };
  if (prev.lastAudibleChimeAt > 0) {
    next.lastAudibleChimeAt = prev.lastAudibleChimeAt;
  }
  return writeDeskChimeStateAtomic(cfgDir, next);
}

function recordStepAlertDeskChime(cfgDir = getConfigDir(), now = Date.now()) {
  const prev = readDeskChimeCounter(cfgDir);
  const next = {
    count: prev.count,
    lastAt: prev.lastAt,
    lastStepAlertAt: now
  };
  if (prev.lastAudibleChimeAt > 0) {
    next.lastAudibleChimeAt = prev.lastAudibleChimeAt;
  }
  return writeDeskChimeStateAtomic(cfgDir, next);
}

function recordAudibleDeskChime(cfgDir = getConfigDir(), now = Date.now()) {
  const prev = readDeskChimeCounter(cfgDir);
  const next = {
    count: prev.count,
    lastAt: prev.lastAt,
    lastAudibleChimeAt: now
  };
  if (prev.lastStepAlertAt > 0) {
    next.lastStepAlertAt = prev.lastStepAlertAt;
  }
  return writeDeskChimeStateAtomic(cfgDir, next);
}

function launchWinDeskChimeScript(title, body, extraEnv = {}) {
  const scriptPath = path.join(__dirname, 'desk-chime.ps1');
  const c = spawn(
    'conhost.exe',
    ['--headless', 'powershell.exe', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-STA', '-File', scriptPath],
    {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: Object.assign({}, process.env, {
        ART_CHIME_TITLE: String(title || ''),
        ART_CHIME_BODY: String(body || '')
      }, extraEnv)
    }
  );
  c.on('error', () => {});
  c.unref();
}

function spawnDeskChimeDetached(projectName, topic, opts = {}) {
  if (process.env.ART_MOCK_IDLE_JSON || process.env.ART_NO_GUI === '1') return false;
  if (!opts.force && !hasLocalGraphicalSession()) return false;

  const loc = opts.locale || detectOsLocaleCode();
  const s = DESK_CHIME_STRINGS[loc] || DESK_CHIME_STRINGS.en;
  const cleanProj = String(projectName || 'Project').replace(/[\r\n]+/g, ' ').trim().slice(0, 48) || 'Project';
  const title = `${s.waiting} \u00B7 ${cleanProj}`;
  const body = String(topic || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 140) || s.bodyFallback;

  try {
    const chimeCfgDir = opts.cfgDir || getConfigDir();
    const chimeTs = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
    if (process.platform === 'win32') {
      launchWinDeskChimeScript(title, body);
      recordAudibleDeskChime(chimeCfgDir, chimeTs);
      return true;
    }
    if (process.platform === 'darwin') {
      const esc = v => String(v || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const script = `display notification "${esc(body)}" with title "${esc(title)}" sound name "Glass"`;
      const c = spawn('osascript', ['-e', script], { detached: true, stdio: 'ignore' });
      c.on('error', () => {});
      c.unref();
      recordAudibleDeskChime(chimeCfgDir, chimeTs);
      return true;
    }
    if (process.platform === 'linux') {
      const c1 = spawn('notify-send', ['-a', 'Agent Remote', title, body], { detached: true, stdio: 'ignore' });
      c1.on('error', () => {});
      c1.unref();
      const c2 = spawn('sh', ['-c', 'canberra-gtk-play -i message >/dev/null 2>&1 || paplay /usr/share/sounds/freedesktop/stereo/complete.oga >/dev/null 2>&1 || true'], {
        detached: true,
        stdio: 'ignore'
      });
      c2.on('error', () => {});
      c2.unref();
      recordAudibleDeskChime(chimeCfgDir, chimeTs);
      return true;
    }
  } catch (_) {}
  return false;
}

function buildMaskedTextFrame(str) {
  const payload = Buffer.from(str, 'utf8');
  const len = payload.length;
  const mask = crypto.randomBytes(4);
  let header;
  if (len < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x81;
    header[1] = 0x80 | len;
    mask.copy(header, 2);
  } else {
    header = Buffer.alloc(8);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    mask.copy(header, 4);
  }
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([header, masked]);
}

function readHookPendingAcks(cfgDir = getConfigDir()) {
  if (coord && typeof coord.readPendingAcks === 'function') {
    return coord.readPendingAcks(cfgDir);
  }
  try {
    const f = path.join(cfgDir, 'pending-acks.json');
    if (!fs.existsSync(f)) return [];
    const parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
    return Array.isArray(parsed && parsed.ids)
      ? parsed.ids.map((n) => Number(n) || 0).filter((n) => n > 0)
      : [];
  } catch (_) {
    return [];
  }
}

function recordHookPendingAcks(cfgDir, ids) {
  const clean = Array.isArray(ids)
    ? ids.map((n) => Number(n) || 0).filter((n) => n > 0)
    : [];
  if (clean.length === 0) return readHookPendingAcks(cfgDir);
  if (coord && typeof coord.recordPendingAcks === 'function') {
    return coord.recordPendingAcks(cfgDir, clean);
  }
  try {
    const prev = readHookPendingAcks(cfgDir);
    const merged = Array.from(new Set([...prev, ...clean])).slice(-100);
    phoneInbox.writeAtomicSync(path.join(cfgDir, 'pending-acks.json'), JSON.stringify({ ids: merged, updatedAt: Date.now() }) + '\n');
    return merged;
  } catch (_) {
    return clean;
  }
}

function clearHookPendingAcks(cfgDir, ids) {
  const clean = Array.isArray(ids)
    ? ids.map((n) => Number(n) || 0).filter((n) => n > 0)
    : [];
  if (clean.length === 0) return;
  if (coord && typeof coord.clearPendingAcks === 'function') {
    coord.clearPendingAcks(cfgDir, clean);
    return;
  }
  try {
    const f = path.join(cfgDir, 'pending-acks.json');
    if (!fs.existsSync(f)) return;
    const remSet = new Set(clean);
    const rem = readHookPendingAcks(cfgDir).filter((id) => !remSet.has(id));
    if (rem.length === 0) fs.unlinkSync(f);
    else phoneInbox.writeAtomicSync(f, JSON.stringify({ ids: rem, updatedAt: Date.now() }) + '\n');
  } catch (_) {}
}

async function sendHookAckHttp(relayUrl, pcToken, baseUa, cfgDir, ids, timeoutMs = 1200) {
  const allIds = recordHookPendingAcks(cfgDir, ids);
  if (!allIds.length || !relayUrl || !pcToken) return false;
  if (timeoutMs < 80) return false;
  const res = await postJsonBounded(
    `${relayUrl}/v2/pc/ack`,
    {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${pcToken}`,
      'User-Agent': baseUa || 'PRYSKY-Studio-AgentRemote'
    },
    { ids: allIds },
    timeoutMs
  );
  if (res && res.ok) {
    clearHookPendingAcks(cfgDir, allIds);
    return true;
  }
  return false;
}

const seenWsReplyQueueIdsMem = new Set();

function hasSeenWsReplyQueueId(cfgDir, qid) {
  const n = Number(qid) || 0;
  if (n <= 0) return false;
  if (seenWsReplyQueueIdsMem.has(n)) return true;
  if (typeof phoneInbox.hasClaimedQueueId === 'function' && phoneInbox.hasClaimedQueueId(cfgDir, n)) {
    seenWsReplyQueueIdsMem.add(n);
    return true;
  }
  try {
    const f = path.join(cfgDir, 'ws-acked-ids.json');
    if (!fs.existsSync(f)) return false;
    const parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (Array.isArray(parsed && parsed.ids) && parsed.ids.includes(n)) {
      seenWsReplyQueueIdsMem.add(n);
      return true;
    }
  } catch (_) {}
  return false;
}

function markSeenWsReplyQueueId(cfgDir, qid) {
  const n = Number(qid) || 0;
  if (n <= 0) return;
  seenWsReplyQueueIdsMem.add(n);
  try {
    const f = path.join(cfgDir, 'ws-acked-ids.json');
    let prev = [];
    if (fs.existsSync(f)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
        if (Array.isArray(parsed && parsed.ids)) prev = parsed.ids;
      } catch (_) {}
    }
    const merged = Array.from(new Set([...prev, n])).slice(-100);
    phoneInbox.writeAtomicSync(f, JSON.stringify({ ids: merged, updatedAt: Date.now() }) + '\n');
  } catch (_) {}
}

function isHookTransientLockError(err) {
  if (coord && typeof coord.isTransientLockError === 'function') {
    return coord.isTransientLockError(err);
  }
  if (!err) return false;
  const code = typeof err.code === 'string' ? err.code : '';
  if (code === 'LOCK_TIMEOUT' || code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' || code === 'EAGAIN') {
    return true;
  }
  return /Lock timeout/i.test(String(err.message || err || ''));
}

function waitViaWebSocketV2(relayUrl, deviceId, sid, pcToken, timeoutMs, registerCancel, wsOpts = {}) {
  return new Promise(resolve => {
    let settled = false;
    let activeSock = null;
    let pingTimer = null;
    const cfgDir = getConfigDir();
    const onEncryptedReply = (wsOpts && typeof wsOpts.onEncryptedReply === 'function')
      ? wsOpts.onEncryptedReply
      : null;
    const done = val => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (pingTimer) clearInterval(pingTimer);
      if (activeSock && !activeSock.destroyed) {
        try { activeSock.destroy(); } catch (_) {}
      }
      resolve(val);
    };

    registerCancel(() => done({ cancelledByDesktop: true }));
    const timer = setTimeout(() => done(null), timeoutMs);

    try {
      const u = new URL(
        `${relayUrl}/v2/ws?deviceId=${encodeURIComponent(deviceId)}&sid=${encodeURIComponent(sid)}&caps=ack`
      );
      const mod = u.protocol === 'https:' || u.protocol === 'wss:' ? https : http;
      const key = crypto.randomBytes(16).toString('base64');

      const req = mod.request({
        hostname: u.hostname,
        port: u.port || (mod === https ? 443 : 80),
        path: u.pathname + u.search,
        method: 'GET',
        headers: {
          'Connection': 'Upgrade',
          'Upgrade': 'websocket',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': key,
          'X-PrySky-Cap': 'ack',
          'Authorization': `Bearer ${pcToken}`
        }
      });

      req.on('upgrade', (_res, socket, head) => {
        activeSock = socket;
        let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);

        pingTimer = setInterval(() => {
          if (!socket.destroyed) {
            try { socket.write(buildMaskedTextFrame('ping')); } catch (_) {}
          }
        }, 30000);

        let frameChain = Promise.resolve();
        const sendWsJson = (obj) => {
          if (!obj || socket.destroyed) return;
          try {
            socket.write(buildMaskedTextFrame(JSON.stringify(obj)));
          } catch (_) {}
        };
        const sendWsAck = (ids) => {
          if (!Array.isArray(ids) || ids.length === 0) return;
          sendWsJson({ type: 'ack', ids });
        };

        const enqueueParsedFrame = (parsed) => {
          frameChain = frameChain.then(async () => {
            if (settled || !parsed || typeof parsed !== 'object') return;
            if (parsed.type === 'agent_task_queued') {
              writeAgentTaskPokeFile(parsed.queueId);
              return;
            }
            if (parsed.type === 'pc_rpc') {
              if (wsOpts && typeof wsOpts.onPcRpc === 'function') {
                await wsOpts.onPcRpc(parsed, sendWsJson);
              }
              return;
            }
            if (parsed.type === 'encrypted_reply') {
              const rQid = Number(parsed.queueId) || 0;
              if (rQid > 0 && (seenWsReplyQueueIdsMem.has(rQid) || hasSeenWsReplyQueueId(cfgDir, rQid))) {
                sendWsAck([rQid]);
                await sendHookAckHttp(relayUrl, pcToken, '', cfgDir, [rQid], 1200).catch(() => {});
                return;
              }
              if (onEncryptedReply) {
                const replyOutcome = await onEncryptedReply(parsed, sendWsAck);
                if (replyOutcome && replyOutcome.resolved) {
                  done(replyOutcome.payload);
                } else if (replyOutcome && replyOutcome.transientAbort) {
                  done(null);
                }
                return;
              }
              // Fallback when no async validator was supplied: pass envelope to caller before any ack
              done({
                status: 'done',
                decision: 'continue',
                phoneId: parsed.phoneId,
                envelope: parsed.envelope,
                queueId: rQid,
                leased: Boolean(parsed.leased)
              });
              return;
            }
            if (parsed.status === 'done') {
              done(parsed);
            }
          }).catch(() => {});
        };

        const parseFrames = () => {
          while (!settled && buf.length >= 2) {
            const opcode = buf[0] & 0x0f;
            let len = buf[1] & 0x7f;
            let offset = 2;
            if (len === 126) {
              if (buf.length < 4) return;
              len = buf.readUInt16BE(2);
              offset = 4;
            } else if (len === 127) {
              if (buf.length < 10) return;
              len = Number(buf.readBigUInt64BE(2));
              offset = 10;
            }
            if (buf.length < offset + len) return;
            const payload = buf.slice(offset, offset + len);
            buf = buf.slice(offset + len);

            if (opcode === 0x1) {
              const rawText = payload.toString('utf8');
              if (rawText === 'pong') continue;
              try {
                const parsed = JSON.parse(rawText);
                enqueueParsedFrame(parsed);
              } catch (_) {}
            } else if (opcode === 0x9) {
              try { socket.write(Buffer.from([0x8a, 0x80, 0, 0, 0, 0])); } catch (_) {}
            } else if (opcode === 0x8) {
              frameChain = frameChain.then(() => done(null)).catch(() => done(null));
              return;
            }
          }
        };

        if (buf.length) parseFrames();
        socket.on('data', chunk => {
          buf = Buffer.concat([buf, chunk]);
          parseFrames();
        });
        socket.on('close', () => {
          frameChain = frameChain.then(() => done(null)).catch(() => done(null));
        });
        socket.on('error', () => {
          frameChain = frameChain.then(() => done(null)).catch(() => done(null));
        });
      });

      req.on('response', () => done(null));
      req.on('error', () => done(null));
      req.end();
    } catch (_) {
      done(null);
    }
  });
}

function nativeHttpJsonRequest(method, urlStr, headers = {}, bodyStr = null, timeoutMs = 1500) {
  return new Promise(resolve => {
    let settled = false;
    let req = null;
    const finish = val => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => {
      if (req) {
        try { req.destroy(); } catch (_) {}
      }
      finish({ ok: false, status: 0, data: null, networkError: true });
    }, Math.max(100, timeoutMs));

    try {
      const u = new URL(urlStr);
      const mod = u.protocol === 'https:' ? https : http;
      const reqHeaders = Object.assign({}, headers);
      if (bodyStr !== null) {
        reqHeaders['Content-Length'] = String(Buffer.byteLength(bodyStr, 'utf8'));
      }
      req = mod.request({
        hostname: u.hostname,
        port: u.port || (mod === https ? 443 : 80),
        path: u.pathname + u.search,
        method,
        headers: reqHeaders
      }, res => {
        const status = Number(res.statusCode) || 0;
        const ok = status >= 200 && status < 300;
        const chunks = [];
        let total = 0;
        res.on('data', c => {
          const b = Buffer.isBuffer(c) ? c : Buffer.from(String(c));
          total += b.length;
          if (total <= 524288) chunks.push(b);
        });
        res.on('end', () => {
          let data = null;
          if (ok && chunks.length > 0 && total <= 524288) {
            try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) { data = null; }
          }
          finish({ ok, status, data, networkError: false });
        });
        res.on('error', () => finish({ ok: false, status, data: null, networkError: true }));
      });
      req.on('error', () => finish({ ok: false, status: 0, data: null, networkError: true }));
      if (bodyStr !== null) req.write(bodyStr);
      req.end();
    } catch (_) {
      finish({ ok: false, status: 0, data: null, networkError: true });
    }
  });
}

async function getJsonBoundedWithStatus(url, headers, timeoutMs = 1300) {
  return nativeHttpJsonRequest('GET', url, headers, null, timeoutMs);
}

async function postJsonBounded(url, headers, bodyObj, timeoutMs = 2500) {
  const res = await nativeHttpJsonRequest('POST', url, headers, JSON.stringify(bodyObj), timeoutMs);
  return res.ok ? res.data : null;
}

async function verifyAndDecryptReply(cfg, resolvedPacket, opts = {}) {
  const throwOnError = Boolean(opts && opts.throwOnError === true);
  if (!resolvedPacket || resolvedPacket.decision !== 'continue' || !resolvedPacket.envelope) {
    if (throwOnError) {
      const badErr = new Error('Missing reply envelope');
      badErr.code = 'INVALID_REPLY_PACKET';
      throw badErr;
    }
    return null;
  }
  try {
    const latestCfg = loadConfig();
    if (!latestCfg || latestCfg.enabled === false || latestCfg.e2eeKey !== cfg.e2eeKey) {
      return null;
    }
    const cfgDir = (opts && opts.cfgDir) || getConfigDir();
    const deferCommit = Boolean(opts && opts.commit === false);
    const useRunnerReplay = Boolean(
      opts && opts.useRunnerReplay === true && coord && typeof coord.decryptWithLockedRunnerReplay === 'function'
    );

    let decrypted = null;
    let commitReplay = () => {};

    if (useRunnerReplay) {
      const decOut = await coord.decryptWithLockedRunnerReplay(
        cfgDir,
        e2ee,
        cfg.e2eeKey,
        resolvedPacket.envelope,
        {
          deviceId: cfg.deviceId,
          expectedDirection: 'phone2pc',
          expectedSenderId: resolvedPacket.phoneId || undefined,
          commit: false,
          lockTimeoutMs: opts.lockTimeoutMs
        }
      );
      decrypted = decOut && decOut.plain !== undefined ? decOut.plain : decOut;
      const commitRunner = decOut && typeof decOut.commitReplay === 'function' ? decOut.commitReplay : null;
      commitReplay = () => {
        if (commitRunner) commitRunner();
        try {
          const replayLock = path.join(cfgDir, 'replay-in.lock');
          const syncGuard = () => {
            const g = loadReplayGuard();
            g.checkAndRecord(
              cfg.deviceId,
              String(resolvedPacket.envelope.dir || 'phone2pc'),
              typeof resolvedPacket.envelope.sid === 'string' ? resolvedPacket.envelope.sid : '',
              Number(resolvedPacket.envelope.seq)
            );
            saveReplayGuard(g);
          };
          if (coord && typeof coord.withExclusiveLock === 'function') {
            coord.withExclusiveLock(replayLock, { staleMs: 5000, timeoutMs: 300 }, syncGuard);
          } else {
            syncGuard();
          }
        } catch (_) {}
      };
    } else {
      const replayLock = path.join(cfgDir, 'replay-in.lock');
      let guard = null;
      const readGuard = () => {
        guard = loadReplayGuard();
      };
      if (coord && typeof coord.withExclusiveLock === 'function') {
        coord.withExclusiveLock(
          replayLock,
          { staleMs: 5000, timeoutMs: opts.lockTimeoutMs !== undefined ? opts.lockTimeoutMs : 1200 },
          readGuard
        );
      } else {
        readGuard();
      }
      decrypted = await e2ee.decryptJson(cfg.e2eeKey, resolvedPacket.envelope, {
        deviceId: cfg.deviceId,
        expectedDirection: 'phone2pc',
        expectedSenderId: resolvedPacket.phoneId || undefined,
        replayGuard: guard
      });
      commitReplay = () => {
        const writeGuard = () => saveReplayGuard(guard);
        if (coord && typeof coord.withExclusiveLock === 'function') {
          coord.withExclusiveLock(
            replayLock,
            { staleMs: 5000, timeoutMs: opts.lockTimeoutMs !== undefined ? opts.lockTimeoutMs : 1200 },
            writeGuard
          );
        } else {
          writeGuard();
        }
      };
    }

    if (!decrypted || typeof decrypted !== 'object') {
      if (throwOnError) {
        const err = new Error('Decrypted reply is not an object');
        err.code = 'INVALID_REPLY_PAYLOAD';
        err.commitReplay = commitReplay;
        throw err;
      }
      return null;
    }
    if (decrypted.action !== 'desktop' && decrypted.action !== 'continue') {
      if (throwOnError) {
        const err = new Error('Unsupported reply action');
        err.code = 'INVALID_REPLY_ACTION';
        err.commitReplay = commitReplay;
        throw err;
      }
      return null;
    }
    if (decrypted.action === 'desktop') {
      if (!deferCommit) commitReplay();
      return { decision: 'stop', replyText: null, commitReplay };
    }
    const replyDecision = (decrypted.decision === 'approve' || decrypted.decision === 'reject')
      ? decrypted.decision
      : '';
    const rolledBackCheckpointId = typeof decrypted.rolledBackCheckpointId === 'string'
      ? decrypted.rolledBackCheckpointId.trim()
      : '';
    const text = typeof decrypted.text === 'string' ? decrypted.text.trim() : '';
    if ((!text && !replyDecision) || text.length > 16384) {
      if (throwOnError) {
        const err = new Error('Empty or oversized reply text');
        err.code = 'INVALID_REPLY_TEXT';
        err.commitReplay = commitReplay;
        throw err;
      }
      return null;
    }
    if (!deferCommit) {
      commitReplay();
    }
    return { decision: 'continue', replyText: text, replyDecision, rolledBackCheckpointId, commitReplay };
  } catch (err) {
    if (throwOnError || isHookTransientLockError(err)) {
      if (throwOnError) throw err;
    }
    // Reject any tampered, unauthenticated, or replayed packet silently
    return null;
  }
}

function resolveIdeDisplayName(platform, input) {
  if (platform === 'grok') return 'Grok Build';
  if (platform === 'kiro') return 'Kiro';
  if (platform === 'claude') return 'Claude Code';
  if (platform === 'codex') return 'Codex CLI';
  if (platform === 'gemini-cli') return 'Gemini CLI';
  if (platform === 'cursor') {
    const tp = String((input && (input.transcript_path || input.transcriptPath)) || '');
    if (isGrokFamilyModel(input && input.model) || /[/\\](?:\.grok|Grok(?:\s+Build)?)[/\\]/i.test(tp)) {
      return 'Grok Build';
    }
    return 'Cursor';
  }
  return 'Antigravity';
}
async function decryptQueuedStreetItems(cfg, rawItems, now = Date.now(), opts = {}) {
  const out = [];
  const cfgDir = (opts && opts.cfgDir) || '';
  const useTwoPhaseReplay = Boolean(opts && opts.twoPhaseReplay && cfgDir && coord && typeof coord.decryptWithLockedRunnerReplay === 'function');
  for (const it of rawItems) {
    const qid = Number(it && it.queueId) || 0;
    if (qid <= 0) continue;
    const sentAt = Number(it.createdAt) || now;
    const senderId = String(it.senderId || it.phoneId || '');
    if (!cfg || !cfg.e2eeKey || !cfg.deviceId || !it.envelope) {
      out.push({
        queueId: qid,
        sentAt,
        claimedAt: now,
        text: '',
        decryptError: true,
        senderId,
        rawEnvelope: it ? it.envelope : null
      });
      continue;
    }
    try {
      let p = null;
      let commitReplay = null;
      if (useTwoPhaseReplay) {
        const decOut = await coord.decryptWithLockedRunnerReplay(cfgDir, e2ee, cfg.e2eeKey, it.envelope, {
          deviceId: cfg.deviceId,
          expectedDirection: 'phone2pc',
          expectedSenderId: senderId || undefined,
          commit: false
        });
        p = decOut && decOut.plain !== undefined ? decOut.plain : decOut;
        commitReplay = decOut && typeof decOut.commitReplay === 'function' ? decOut.commitReplay : null;
      } else {
        p = await e2ee.decryptJson(cfg.e2eeKey, it.envelope, {
          deviceId: cfg.deviceId,
          expectedDirection: 'phone2pc',
          expectedSenderId: senderId || undefined
        });
      }
      const text = (p && p.action === 'continue' && typeof p.text === 'string') ? p.text.trim() : '';
      if (!text || text.length > 16384) {
        out.push({
          queueId: qid,
          sentAt,
          claimedAt: now,
          text: '',
          decryptError: true,
          senderId,
          rawEnvelope: it.envelope,
          commitReplay
        });
      } else {
        out.push({
          queueId: qid,
          sentAt,
          claimedAt: now,
          text,
          decryptError: false,
          commitReplay
        });
      }
    } catch (decErr) {
      if (isHookTransientLockError(decErr)) {
        out.push({
          queueId: qid,
          transientLockError: true
        });
        continue;
      }
      const isReplay = Boolean(
        decErr && (decErr.code === 'REPLAY_DETECTED' || /Replay blocked/i.test(String(decErr.message || '')))
      );
      if (isReplay) {
        out.push({
          queueId: qid,
          sentAt,
          claimedAt: now,
          text: '',
          decryptError: false,
          bgStatus: 'replay_skipped',
          replaySkipped: true
        });
      } else {
        out.push({
          queueId: qid,
          sentAt,
          claimedAt: now,
          text: '',
          decryptError: true,
          senderId,
          rawEnvelope: it.envelope
        });
      }
    }
  }
  return out;
}

async function runPcStartMode() {
  let startPlatform = getCliPlatformHint() || 'antigravity';
  try {
    process.stdout.on('error', () => {});
    const cfgDirEarly = getConfigDir();
    if (process.env.ART_RUNNER_SUBPROCESS === '1' || hasActiveRunnerLock(cfgDirEarly)) {
      const quickIn = await readStdin({ idleMs: 90, hardMs: 220 });
      startPlatform = detectStartPlatform(quickIn);
      writeStartOutput(startPlatform);
      return;
    }
    const startedAt = Date.now();
    const nowLogical = resolveNowMs();
    const TOTAL_BUDGET_MS = 1900;
    const remainingBudget = (floorMs = 200) => Math.max(floorMs, TOTAL_BUDGET_MS - (Date.now() - startedAt));

    const input = await readStdin();
    startPlatform = detectStartPlatform(input);

    const cfgDir = getConfigDir();
    if (hasActiveRunnerLock(cfgDir)) {
      writeStartOutput(startPlatform);
      return;
    }
    let cfg = loadConfig(cfgDir);
    if (cfg && cfg.enabled === false) {
      writeStartOutput(startPlatform);
      return;
    }

    if (input.is_subagent || input.parent_session_id || input.parentConversationId) {
      writeStartOutput(startPlatform);
      return;
    }

    if (startPlatform === 'antigravity' && Number(input.invocationNum || 0) > 0) {
      writeStartOutput(startPlatform);
      return;
    }

    recordTurnStart(input);
    const claimedEnv = phoneInbox.resolveClaimedEnvKey(startPlatform, input);
    const startWs = (Array.isArray(input && input.workspacePaths) && input.workspacePaths[0]) ||
                    (Array.isArray(input && input.workspace_roots) && input.workspace_roots[0]) ||
                    (input && input.cwd) || '';
    if (startWs) {
      recentWorkspaces.recordRecentWorkspace(cfgDir, startWs, claimedEnv, { now: nowLogical });
    }

    const startSessionId = String((input && (input.session_id || input.conversationId || input.conversation_id)) || '').trim();
    const rawPromptText = String((input && (input.prompt || input.lastUserInput)) || '');
    const isRemoteTurnStart = rawPromptText.includes('User replied remotely') || isRecentRemoteContinuation();
    const isPairedForCheckpoint = Boolean(cfg && cfg.pcToken && cfg.deviceId && cfg.e2eeKey && cfg.pairedKnown !== false);

    if (!isRemoteTurnStart && isPairedForCheckpoint && startWs && stepCheckpoint && typeof stepCheckpoint.spawnDetachedCapture === 'function') {
      stepCheckpoint.spawnDetachedCapture(cfgDir, startWs, {
        sessionId: startSessionId,
        envName: claimedEnv,
        turnStartedAt: startedAt
      });
    }
    if (isRemoteTurnStart && isPairedForCheckpoint && policyGuard) {
      if (startSessionId && typeof policyGuard.markRemoteSession === 'function') {
        policyGuard.markRemoteSession(cfgDir, startSessionId);
      }
      if (startWs && typeof policyGuard.capturePolicyBaseline === 'function') {
        await policyGuard.capturePolicyBaseline(cfgDir, startWs, { cfg }).catch(() => {});
      }
    }

    if (rawPromptText.includes('User replied remotely')) {
      writeStartOutput(startPlatform);
      return;
    }

    if (isRecentRemoteContinuation()) {
      writeStartOutput(startPlatform);
      return;
    }

    const token = cfg && (cfg.pcToken || cfg.deviceToken);
    const isLegacyV1Only = Boolean(cfg && !cfg.pcToken && cfg.deviceToken);
    const relayUrl = cfg ? resolveTrustedRelayUrl(cfg.relayUrl) : DEFAULT_RELAY_URL;
    const ideDisplayName = resolveIdeDisplayName(startPlatform, input);
    const baseUa = buildHookUserAgent(cfg, ideDisplayName, startPlatform);

    // Run desktop idle check and read-only /v2/pc/state peek in parallel so empty-queue turns add ~0ms network delay
    const statePromise = (cfg && cfg.pcToken && relayUrl)
      ? getJsonBoundedWithStatus(
          `${relayUrl}/v2/pc/state?lite=1`,
          {
            'Authorization': `Bearer ${cfg.pcToken}`,
            'User-Agent': baseUa
          },
          Math.min(1250, remainingBudget(250))
        )
      : Promise.resolve(null);

    const sample = await sampleDesktopIdleOnce(1100);
    if (sample.supported && (sample.locked || sample.idleMs >= PC_START_ACTIVE_MAX_IDLE_MS)) {
      if (isPairedForCheckpoint && policyGuard) {
        if (typeof policyGuard.writeAwayState === 'function') {
          policyGuard.writeAwayState(cfgDir, { away: true, screenLocked: Boolean(sample.locked) });
        }
        if (startWs && typeof policyGuard.capturePolicyBaseline === 'function') {
          await policyGuard.capturePolicyBaseline(cfgDir, startWs, { cfg }).catch(() => {});
        }
      }
      writeStartOutput(startPlatform);
      return;
    }
    if (isPairedForCheckpoint && policyGuard) {
      if (typeof policyGuard.writeAwayState === 'function') {
        policyGuard.writeAwayState(cfgDir, { away: false, screenLocked: false });
      }
      if (startSessionId && typeof policyGuard.clearRemoteSession === 'function') {
        policyGuard.clearRemoteSession(cfgDir, startSessionId);
      }
    }

    const loc = resolveHookLocale(cfg);
    const rStrings = REACTIVATION_STRINGS[loc] || REACTIVATION_EN;

    if (!isLegacyV1Only) {
      reactivationLedger.recordHookDesktopSession(cfgDir, nowLogical);
    }

    if (!cfg || !token) {
      let extraHintLine = '';
      const hasColdHint = Boolean(cfg && Number(cfg.coldPairHintShownAt) > 0);
      const isPairedCfg = Boolean(cfg && cfg.pairedKnown);
      const hasIdeFootprint = Boolean(
        (cfg && cfg.v2OnboardingShown === true) ||
        fs.existsSync(path.join(cfgDir, 'ide-alive.json'))
      );
      if (!isPairedCfg && !hasColdHint && !hasIdeFootprint && !isIdeExtensionAlive(nowLogical)) {
        cfg = patchLocalConfig(cfgDir, { coldPairHintShownAt: nowLogical }) || { coldPairHintShownAt: nowLogical };
        extraHintLine = formatHookReactivationText(rStrings.coldPairHint, cfgDir);
      } else {
        const reactRes = reactivationLedger.evaluateAndConsumeHookReactivation(cfgDir, {
          now: nowLogical,
          isPaired: isPairedCfg,
          envName: claimedEnv,
          coldPairHintShownAt: Number(cfg && cfg.coldPairHintShownAt) || 0,
          extraSessionCount: readDeskChimeCounter(cfgDir).count
        });
        if (reactRes && reactRes.show) {
          if (reactRes.backfilledColdPairHintShownAt > 0 && !hasColdHint) {
            cfg = patchLocalConfig(cfgDir, { coldPairHintShownAt: reactRes.backfilledColdPairHintShownAt }) ||
              Object.assign({}, cfg, { coldPairHintShownAt: reactRes.backfilledColdPairHintShownAt });
          }
          const rawTpl = reactRes.kind === 'silent_paired' ? rStrings.monthlySilentPaired : rStrings.monthlyUnpaired;
          extraHintLine = formatHookReactivationText(rawTpl, cfgDir);
        }
      }
      const coldDelivery = phoneInbox.buildDeliveryPayload({
        primaryItems: [],
        copyItems: [],
        versionNotice: null,
        extraUserMarkdown: extraHintLine,
        locale: loc,
        i18nBundle: HOOK_I18N_BUNDLE,
        now: nowLogical
      });
      writeStartOutput(startPlatform, coldDelivery);
      return;
    }

    const autoReturnOn = isAutoReturnEnabled(cfg);
    let primaryItems = [];
    let serverVersionHint = '';
    let networkFailed = false;
    let stData = null;

    if (cfg.pcToken && relayUrl) {
      const stRes = await statePromise;
      stData = stRes && stRes.ok ? stRes.data : null;
      networkFailed = Boolean(stRes && (stRes.networkError || stRes.status >= 500));
      if (stData && typeof stData.serverVersion === 'string') {
        serverVersionHint = stData.serverVersion;
      }
      if (stData && typeof stData.paired === 'boolean') {
        if (stData.paired) {
          if (!cfg.pairedKnown) {
            cfg = patchLocalConfig(cfgDir, { pairedKnown: true }) || Object.assign({}, cfg, { pairedKnown: true });
          }
          reactivationLedger.ensurePairedSince(cfgDir, true, nowLogical);
        } else {
          if (cfg.pairedKnown === true) {
            cfg = patchLocalConfig(cfgDir, { pairedKnown: false }) || Object.assign({}, cfg, { pairedKnown: false });
          }
          reactivationLedger.ensurePairedSince(cfgDir, false, nowLogical);
        }
      }

      const hasQueuedOnServer = stData
        ? (Number(stData.pendingPromptsCount || 0) > 0 || Boolean(stData.pendingPrompt))
        : Boolean(stRes && stRes.status === 404);

      // Step 1 (strictly BEFORE /v2/pc/mode): lease up to 5 queued street messages, journal, commit replay, and ack!
      if (!networkFailed && hasQueuedOnServer && (TOTAL_BUDGET_MS - (Date.now() - startedAt)) > 150) {
        const topCreatedAt = Number(stData && stData.pendingPrompt && stData.pendingPrompt.createdAt) || 0;
        const waited30m = topCreatedAt > 0 && (Date.now() - topCreatedAt) >= 30 * 60 * 1000;
        const claimUa = buildHookUserAgent(
          cfg,
          ideDisplayName,
          startPlatform,
          `claimed_env=${claimedEnv}${waited30m ? '; waited30m=1' : ''}`
        );
        const piggyAckIds = readHookPendingAcks(cfgDir);
        const deqRes = await postJsonBounded(
          `${relayUrl}/v2/pc/dequeue-prompt`,
          {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${cfg.pcToken}`,
            'User-Agent': claimUa
          },
          {
            maxItems: 5,
            claimedEnv,
            lease: true,
            ackIds: piggyAckIds.length > 0 ? piggyAckIds : undefined
          },
          Math.min(PC_START_REQUEST_TIMEOUT_MS, remainingBudget(200))
        );
        if (deqRes && deqRes.ok) {
          if (piggyAckIds.length > 0) {
            clearHookPendingAcks(cfgDir, piggyAckIds);
          }
          const rawList = Array.isArray(deqRes.items)
            ? deqRes.items
            : (deqRes.dequeued !== false && deqRes.queueId ? [deqRes] : []);
          if (rawList.length > 0) {
            const nowClaim = Date.now();
            const alreadyClaimedIds = [];
            const unseenRawList = [];
            for (const rawIt of rawList) {
              const qid = Number(rawIt && rawIt.queueId) || 0;
              if (qid > 0 && typeof phoneInbox.hasClaimedQueueId === 'function' && phoneInbox.hasClaimedQueueId(cfgDir, qid, nowClaim)) {
                alreadyClaimedIds.push(qid);
              } else if (qid > 0) {
                unseenRawList.push(rawIt);
              }
            }

            let newlyJournaledIds = [];
            if (unseenRawList.length > 0) {
              const rawDecryptedList = await decryptQueuedStreetItems(cfg, unseenRawList, nowClaim, {
                cfgDir,
                twoPhaseReplay: true
              });
              const decryptedList = rawDecryptedList.filter(it => !it.transientLockError);
              if (decryptedList.length > 0) {
                let journalSucceeded = false;
                try {
                  primaryItems = phoneInbox.appendClaimedItems(cfgDir, decryptedList, {
                    claimedEnv,
                    claimedEnvLabel: ideDisplayName,
                    now: nowClaim
                  });
                  journalSucceeded = true;
                } catch (lockErr) {
                  if (!isHookTransientLockError(lockErr)) {
                    throw lockErr;
                  }
                  primaryItems = [];
                }

                if (journalSucceeded) {
                  for (const decIt of decryptedList) {
                    if (typeof decIt.commitReplay === 'function') {
                      try { decIt.commitReplay(); } catch (_) {}
                    }
                    if (decIt.queueId > 0) {
                      newlyJournaledIds.push(decIt.queueId);
                    }
                  }
                }
              }
            }

            const idsToAck = [...alreadyClaimedIds, ...newlyJournaledIds];
            if (idsToAck.length > 0) {
              recordHookPendingAcks(cfgDir, idsToAck);
              const ackBudget = TOTAL_BUDGET_MS - (Date.now() - startedAt);
              if (ackBudget > 100) {
                await sendHookAckHttp(relayUrl, cfg.pcToken, claimUa, cfgDir, idsToAck, Math.min(800, ackBudget));
              }
            }
          }
        }
      }

      // Step 2 (strictly AFTER dequeue): switch awayMode back to Desktop if needed and autoReturn is enabled
      const needsModeSwitch = primaryItems.length > 0 ||
        !stData ||
        Boolean(stData.awayMode) ||
        Boolean(stData.heldWait) ||
        Boolean(stData.hasActiveWait);

      if (!networkFailed && autoReturnOn && needsModeSwitch && (TOTAL_BUDGET_MS - (Date.now() - startedAt)) > 120) {
        await postJsonBounded(
          `${relayUrl}/v2/pc/mode`,
          {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${cfg.pcToken}`,
            'User-Agent': baseUa
          },
          { desktopActive: true, autoReturn: true },
          Math.min(PC_START_REQUEST_TIMEOUT_MS, remainingBudget(150))
        );
      }
    } else if (!cfg.pcToken && cfg.deviceToken && relayUrl && autoReturnOn && (TOTAL_BUDGET_MS - (Date.now() - startedAt)) > 120) {
      await postJsonBounded(
        `${relayUrl}/api/device/desktop-active`,
        {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${cfg.deviceToken}`
        },
        { turnOffAway: true },
        Math.min(PC_START_REQUEST_TIMEOUT_MS, remainingBudget(150))
      );
    }

    const nowDelivery = resolveNowMs();
    if (cfg && cfg.awayWatcherEnabled === true && (cfg.pairedKnown === true || (stData && stData.paired === true))) {
      maybeSelfSpawnAwayWatcher(cfgDir, Object.assign({}, cfg, { pairedKnown: true }));
    }
    let copyItems = [];
    try {
      copyItems = phoneInbox.consumeUnseenCopiesForEnv(cfgDir, claimedEnv, nowDelivery);
    } catch (_) {
      copyItems = [];
    }
    const versionNotice = (!networkFailed && cfg.pcToken && relayUrl && (TOTAL_BUDGET_MS - (Date.now() - startedAt)) > 150)
      ? await phoneInbox.checkHookVersionOncePer24h({
          cfgDir,
          relayUrl,
          currentVersion: resolveRunningHookVersion(),
          serverVersionHint,
          now: nowDelivery
        })
      : null;

    let extraUserMarkdown = '';
    if (!isLegacyV1Only) {
      const confirmedUnpaired =
        cfg.pairedKnown === false ||
        (!networkFailed && stData && stData.paired === false) ||
        (!relayUrl && !cfg.pairedKnown);
      const hasColdHint = Number(cfg.coldPairHintShownAt) > 0;
      const hasIdeFootprint = Boolean(
        cfg.v2OnboardingShown === true ||
        fs.existsSync(path.join(cfgDir, 'ide-alive.json'))
      );

      if (confirmedUnpaired && !cfg.pairedKnown && !hasColdHint && !hasIdeFootprint && !isIdeExtensionAlive(nowDelivery)) {
        cfg = patchLocalConfig(cfgDir, { coldPairHintShownAt: nowDelivery }) || Object.assign({}, cfg, { coldPairHintShownAt: nowDelivery });
        extraUserMarkdown = formatHookReactivationText(rStrings.coldPairHint, cfgDir);
      } else {
        const isPairedNow = Boolean(cfg.pairedKnown || (stData && stData.paired === true));
        if (isPairedNow) {
          reactivationLedger.ensurePairedSince(cfgDir, true, nowDelivery);
        }
        const reactRes = reactivationLedger.evaluateAndConsumeHookReactivation(cfgDir, {
          now: nowDelivery,
          isPaired: isPairedNow,
          envName: claimedEnv,
          coldPairHintShownAt: Number(cfg.coldPairHintShownAt) || 0,
          extraSessionCount: readDeskChimeCounter(cfgDir).count
        });
        if (reactRes && reactRes.show) {
          if (reactRes.backfilledColdPairHintShownAt > 0 && !hasColdHint) {
            cfg = patchLocalConfig(cfgDir, { coldPairHintShownAt: reactRes.backfilledColdPairHintShownAt }) ||
              Object.assign({}, cfg, { coldPairHintShownAt: reactRes.backfilledColdPairHintShownAt });
          }
          const rawTpl = reactRes.kind === 'silent_paired'
            ? rStrings.monthlySilentPaired
            : rStrings.monthlyUnpaired;
          extraUserMarkdown = formatHookReactivationText(rawTpl, cfgDir);
        }
      }
    }

    let delivery = phoneInbox.buildDeliveryPayload({
      primaryItems,
      copyItems,
      versionNotice,
      extraUserMarkdown,
      locale: loc,
      i18nBundle: HOOK_I18N_BUNDLE,
      now: nowDelivery
    });

    if (stepCheckpoint && typeof stepCheckpoint.consumePendingUndoNote === 'function') {
      const pendingUndoNote = stepCheckpoint.consumePendingUndoNote(cfgDir, {
        sessionId: startSessionId,
        ws: startWs
      });
      if (pendingUndoNote) {
        delivery = delivery
          ? Object.assign({}, delivery, {
              modelContext: delivery.modelContext
                ? `${pendingUndoNote}\n\n${delivery.modelContext}`
                : pendingUndoNote
            })
          : { userMarkdown: '', modelContext: pendingUndoNote };
      }
    }

    writeStartOutput(startPlatform, delivery);
  } catch (_) {
    writeStartOutput(startPlatform);
  }
}

// ---------------------------------------------------------------------------
// Standalone zero-dependency `--pair [--print-url]` mode for Antigravity 2.42+ and CLI
// Keeps managed runtime file count strictly at 16.
// ---------------------------------------------------------------------------
const CLI_PAIR_TTL_DEFAULT_MS = 10 * 60 * 1000;
let qrGfExp = null;
let qrGfLog = null;

const QR_VERSIONS_L = [
  null,
  { totalData: 19, ecPerBlock: 7, b1: 1, d1: 19, b2: 0, d2: 0, align: [] },
  { totalData: 34, ecPerBlock: 10, b1: 1, d1: 34, b2: 0, d2: 0, align: [6, 18] },
  { totalData: 55, ecPerBlock: 15, b1: 1, d1: 55, b2: 0, d2: 0, align: [6, 22] },
  { totalData: 80, ecPerBlock: 20, b1: 1, d1: 80, b2: 0, d2: 0, align: [6, 26] },
  { totalData: 108, ecPerBlock: 26, b1: 1, d1: 108, b2: 0, d2: 0, align: [6, 30] },
  { totalData: 136, ecPerBlock: 18, b1: 2, d1: 68, b2: 0, d2: 0, align: [6, 34] },
  { totalData: 156, ecPerBlock: 20, b1: 2, d1: 78, b2: 0, d2: 0, align: [6, 22, 38] },
  { totalData: 194, ecPerBlock: 24, b1: 2, d1: 97, b2: 0, d2: 0, align: [6, 24, 42] },
  { totalData: 232, ecPerBlock: 30, b1: 2, d1: 116, b2: 0, d2: 0, align: [6, 26, 46] },
  { totalData: 274, ecPerBlock: 18, b1: 2, d1: 68, b2: 2, d2: 69, align: [6, 28, 50] }
];

function ensureQrGfTables() {
  if (qrGfExp && qrGfLog) return;
  qrGfExp = new Uint8Array(512);
  qrGfLog = new Uint8Array(256);
  let x = 1;
  for (let i = 0; i < 255; i++) {
    qrGfExp[i] = x;
    qrGfLog[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) qrGfExp[i] = qrGfExp[i - 255];
}

function qrGfMul(a, b) {
  return (a === 0 || b === 0) ? 0 : qrGfExp[qrGfLog[a] + qrGfLog[b]];
}

function qrRsRemainder(data, ecLen) {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < ecLen; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = qrGfExp[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= qrGfMul(poly[j], root);
    }
    poly = next;
  }
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j++) rem[j] ^= qrGfMul(poly[j + 1], factor);
    }
  }
  return rem;
}

function buildInlineQrMatrix(text) {
  ensureQrGfTables();
  const bytes = Buffer.from(String(text), 'utf8');
  let ver = 1;
  while (ver <= 10) {
    const ccBits = ver <= 9 ? 8 : 16;
    const maxBytes = Math.floor((QR_VERSIONS_L[ver].totalData * 8 - 4 - ccBits) / 8);
    if (bytes.length <= maxBytes) break;
    ver++;
  }
  if (ver > 10) throw new Error('QR payload too long');
  const spec = QR_VERSIONS_L[ver];
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(bytes.length, ver <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);
  pushBits(0, Math.min(4, spec.totalData * 8 - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);

  const dataWords = new Uint8Array(spec.totalData);
  const byteLen = bits.length / 8;
  for (let i = 0; i < byteLen; i++) {
    let v = 0;
    for (let b = 0; b < 8; b++) v = (v << 1) | bits[i * 8 + b];
    dataWords[i] = v;
  }
  const pads = [0xec, 0x11];
  for (let i = byteLen, p = 0; i < spec.totalData; i++, p ^= 1) dataWords[i] = pads[p];

  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let i = 0; i < spec.b1; i++) {
    const blk = dataWords.slice(offset, offset + spec.d1);
    offset += spec.d1;
    dataBlocks.push(blk);
    ecBlocks.push(qrRsRemainder(blk, spec.ecPerBlock));
  }
  for (let i = 0; i < spec.b2; i++) {
    const blk = dataWords.slice(offset, offset + spec.d2);
    offset += spec.d2;
    dataBlocks.push(blk);
    ecBlocks.push(qrRsRemainder(blk, spec.ecPerBlock));
  }
  const finalBits = [];
  const maxD = Math.max(spec.d1, spec.d2);
  for (let col = 0; col < maxD; col++) {
    for (const blk of dataBlocks) {
      if (col < blk.length) {
        for (let b = 7; b >= 0; b--) finalBits.push((blk[col] >>> b) & 1);
      }
    }
  }
  for (let col = 0; col < spec.ecPerBlock; col++) {
    for (const blk of ecBlocks) {
      for (let b = 7; b >= 0; b--) finalBits.push((blk[col] >>> b) & 1);
    }
  }
  if (ver >= 2 && ver <= 6) {
    for (let i = 0; i < 7; i++) finalBits.push(0);
  }

  const size = ver * 4 + 17;
  const mod = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));
  const setFunc = (r, c, dark) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    mod[r][c] = dark ? 1 : 0;
    isFunc[r][c] = 1;
  };
  const drawFinder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inInner = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunc(r0 + dr, c0 + dc, inOuter && (onBorder || inInner));
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }
  const ac = spec.align;
  for (let i = 0; i < ac.length; i++) {
    for (let j = 0; j < ac.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === ac.length - 1) || (i === ac.length - 1 && j === 0)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          setFunc(ac[i] + dr, ac[j] + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
  }
  setFunc(4 * ver + 9, 8, true);
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      if (!isFunc[8][i]) setFunc(8, i, false);
      if (!isFunc[i][8]) setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    if (!isFunc[8][size - 1 - i]) setFunc(8, size - 1 - i, false);
    if (!isFunc[size - 1 - i][8]) setFunc(size - 1 - i, 8, false);
  }
  if (ver >= 7) {
    let rem = ver;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const vBits = (ver << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const bit = ((vBits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }
  let bitIdx = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? (size - 1 - vert) : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (!isFunc[r][c]) mod[r][c] = bitIdx < finalBits.length ? finalBits[bitIdx++] : 0;
      }
    }
    upward = !upward;
  }
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (!isFunc[r][c] && ((r + c) % 2) === 0) mod[r][c] ^= 1;
    }
  }
  const formatData = 0b01 << 3;
  let fRem = formatData;
  for (let i = 0; i < 10; i++) fRem = (fRem << 1) ^ ((fRem >>> 9) * 0x537);
  const formatBits = ((formatData << 10) | fRem) ^ 0x5412;
  const getFmtBit = (i) => ((formatBits >>> i) & 1) === 1;
  for (let i = 0; i <= 5; i++) mod[8][i] = getFmtBit(14 - i) ? 1 : 0;
  mod[8][7] = getFmtBit(8) ? 1 : 0;
  mod[8][8] = getFmtBit(7) ? 1 : 0;
  mod[7][8] = getFmtBit(6) ? 1 : 0;
  for (let i = 0; i <= 5; i++) mod[5 - i][8] = getFmtBit(5 - i) ? 1 : 0;
  for (let i = 0; i < 7; i++) mod[size - 1 - i][8] = getFmtBit(14 - i) ? 1 : 0;
  for (let i = 0; i < 8; i++) mod[8][size - 8 + i] = getFmtBit(7 - i) ? 1 : 0;
  return { size, mod };
}

function renderInlineQrSvg(text, opts = {}) {
  const { size, mod } = buildInlineQrMatrix(text);
  const margin = opts.margin !== undefined ? opts.margin : 3;
  const scale = opts.scale !== undefined ? opts.scale : 6;
  const dark = opts.dark || '#0f172a';
  const light = opts.light || '#ffffff';
  const total = (size + margin * 2) * scale;
  let d = '';
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (mod[r][c]) d += `M${(c + margin) * scale},${(r + margin) * scale}h${scale}v${scale}h-${scale}z`;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="${total}" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="${light}" rx="12"/><path d="${d}" fill="${dark}"/></svg>`;
}

function renderInlineQrUnicode(text, margin = 2) {
  const { size, mod } = buildInlineQrMatrix(text);
  const isDark = (r, c) => (r >= 0 && r < size && c >= 0 && c < size && mod[r][c] === 1);
  const lines = [];
  for (let r = -margin; r < size + margin; r += 2) {
    let line = '  ';
    for (let c = -margin; c < size + margin; c++) {
      const topWhite = !isDark(r, c);
      const botWhite = (r + 1 < size + margin) ? !isDark(r + 1, c) : false;
      if (topWhite && botWhite) line += '\u2588';
      else if (topWhite && !botWhite) line += '\u2580';
      else if (!topWhite && botWhite) line += '\u2584';
      else line += ' ';
    }
    lines.push(line);
  }
  return lines.join('\n');
}

function escapeCliHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function openDesktopPairUrl(targetUrl) {
  if (process.env.ART_NO_BROWSER === '1') return;
  try {
    if (process.platform === 'win32') {
      spawn('cmd.exe', ['/c', 'start', '', targetUrl], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [targetUrl], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [targetUrl], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch (_) {}
}

function loadHookAutostartManager() {
  for (const cand of ['./autostart-manager', '../hooks/autostart-manager']) {
    try {
      return require(cand);
    } catch (_) {}
  }
  return null;
}

async function runCliPairMode(args = []) {
  const cfgDir = getConfigDir();
  let cfg = loadConfig(cfgDir) || {};
  const rotateKey = args.includes('--rotate-key');
  const printUrl = args.includes('--print-url');
  const noBrowser = args.includes('--no-browser') || process.env.ART_NO_BROWSER === '1';
  const noWait = args.includes('--no-wait');
  const pairTtlMs = Math.max(1000, Number(process.env.ART_PAIR_TTL_MS) || CLI_PAIR_TTL_DEFAULT_MS);
  const isTty = process.env.ART_FORCE_TTY === '1'
    ? true
    : (process.env.ART_FORCE_NON_TTY === '1'
        ? false
        : Boolean(process.stdout && process.stdout.isTTY === true && process.stdin && process.stdin.isTTY === true));

  let deviceId = cfg.deviceId || '';
  let pcToken = cfg.pcToken || '';
  let e2eeKey = cfg.e2eeKey || '';
  let credsChanged = false;
  if (!deviceId || !pcToken) {
    deviceId = `pc_${e2ee.generateIdBase64Url(12)}`;
    pcToken = `${deviceId}.${e2ee.generateIdBase64Url(32)}`;
    credsChanged = true;
  }
  if (!e2eeKey || rotateKey) {
    e2eeKey = e2ee.generateKeyBase64Url();
    credsChanged = true;
  }
  const envRelay = resolveTrustedRelayUrl(process.env.ART_RELAY_URL || '');
  const relayUrl = envRelay || resolveTrustedRelayUrl(cfg.relayUrl) || DEFAULT_RELAY_URL;
  if (credsChanged || cfg.relayUrl !== relayUrl || cfg.enabled === false) {
    cfg = patchLocalConfig(cfgDir, {
      enabled: true,
      hooksConsentGranted: true,
      deviceId,
      pcToken,
      e2eeKey,
      relayUrl
    }) || Object.assign({}, cfg, { deviceId, pcToken, e2eeKey, relayUrl });
  }

  const pairSecret = e2ee.generatePairSecretBase64Url();
  const pairSecretHash = crypto.createHash('sha256').update(pairSecret).digest('hex');
  const rawMachine = `${os.hostname()}|${os.platform()}|${os.arch()}|${os.userInfo().username}`;
  const machineHash = crypto.createHash('sha256').update(rawMachine).digest('hex');
  const customLabel = String(cfg.pcLabel || '').trim();
  const pcLabel = (customLabel || `Workstation-${machineHash.slice(0, 4)}`).slice(0, 64);
  const ua = buildHookUserAgent(cfg, 'CLI', 'cli', 'pairsrc=hook_cli');
  const authHeaders = {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${pcToken}`,
    'User-Agent': ua
  };

  const initData = await postJsonBounded(
    `${relayUrl}/v2/pc/pair-init`,
    authHeaders,
    {
      pairSecretHash,
      machineHash,
      pcLabel,
      edition: String(cfg.edition || 'intl'),
      rotateKey
    },
    6000
  );
  if (!initData || initData.ok === false) {
    throw new Error((initData && initData.error) || 'Unable to reach relay for QR pairing');
  }

  const qrUrl = e2ee.buildPairUrl(relayUrl, {
    deviceId,
    pairSecret,
    keyBase64Url: e2eeKey
  });

  const fetchCliPcState = async () => {
    const r = await getJsonBoundedWithStatus(
      `${relayUrl}/v2/pc/state`,
      { 'Authorization': `Bearer ${pcToken}`, 'User-Agent': ua },
      4500
    );
    if (!r || !r.ok || !r.data) return { reachable: false };
    return {
      reachable: true,
      paired: Boolean(r.data.paired),
      phones: Array.isArray(r.data.phones) ? r.data.phones : [],
      pendingPair: r.data.pendingPair || null
    };
  };

  const applyCliDecision = async (phoneId, approve, bgWatcherOpt) => {
    const dData = await postJsonBounded(
      `${relayUrl}/v2/pc/phone-decision`,
      authHeaders,
      {
        phoneId: String(phoneId || ''),
        decision: approve ? 'approve' : 'reject'
      },
      5000
    );
    const ok = Boolean(dData && dData.ok !== false);
    if (approve && ok) {
      const curCfg = loadConfig(cfgDir) || {};
      const hasExplicitConsent = typeof bgWatcherOpt === 'boolean';
      const bgEnabled = hasExplicitConsent ? bgWatcherOpt : (curCfg.awayWatcherEnabled === true);
      const cfgPatch = {
        pairedKnown: true,
        cachedPairSession: null,
        awayWatcherEnabled: bgEnabled
      };
      if (hasExplicitConsent) cfgPatch.awayWatcherConsentPrompted = true;
      patchLocalConfig(cfgDir, cfgPatch);
      reactivationLedger.ensurePairedSince(cfgDir, true, resolveNowMs());
      const autoMgr = loadHookAutostartManager();
      if (autoMgr) {
        try {
          if (bgEnabled) {
            autoMgr.enableAutostart({ configDir: cfgDir, paired: true, enabled: true });
            autoMgr.ensureWatcherRunning({ configDir: cfgDir, paired: true, enabled: true });
          } else if (hasExplicitConsent) {
            autoMgr.disableAutostart({ configDir: cfgDir });
          }
        } catch (_) {}
      }
    }
    return { ok };
  };

  if (printUrl && isTty && !args.includes('--browser')) {
    process.stdout.write('\n=== Agent Remote (PrySky Labs) \u2014 15s Camera QR Pairing ===\n\n');
    process.stdout.write(renderInlineQrUnicode(qrUrl) + '\n\n');
    process.stdout.write(`Pairing link: ${qrUrl}\n`);
    if (noWait) return { mode: 'tty', qrUrl };
    process.stdout.write('\nWaiting up to 10 minutes for your phone scan (Ctrl+C to cancel)...\n');
    const readline = require('readline');
    const askTtyLine = (promptText, maxWaitMs) => new Promise((resolve) => {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      let done = false;
      let askTimer = null;
      const finishAns = (payload) => {
        if (done) return;
        done = true;
        if (askTimer) { clearTimeout(askTimer); askTimer = null; }
        try { rl.close(); } catch (_) {}
        try {
          if (process.stdin && typeof process.stdin.pause === 'function') process.stdin.pause();
          if (process.stdin && typeof process.stdin.unref === 'function') process.stdin.unref();
        } catch (_) {}
        resolve({
          ans: String((payload && payload.ans) || '').trim(),
          closed: Boolean(payload && payload.closed),
          timedOut: Boolean(payload && payload.timedOut)
        });
      };
      askTimer = setTimeout(() => finishAns({ ans: '', closed: false, timedOut: true }), Math.max(1000, Number(maxWaitMs) || 60000));
      if (askTimer && typeof askTimer.unref === 'function') askTimer.unref();
      rl.question(promptText, (ans) => finishAns({ ans, closed: false, timedOut: false }));
      rl.once('close', () => finishAns({ ans: '', closed: true, timedOut: false }));
    });
    const deadline = Date.now() + pairTtlMs;
    let promptedPhoneId = '';
    while (Date.now() < deadline) {
      const st = await fetchCliPcState();
      if (st.reachable && st.pendingPair && st.pendingPair.phoneId && st.pendingPair.phoneId !== promptedPhoneId) {
        promptedPhoneId = st.pendingPair.phoneId;
        const label = st.pendingPair.userLabel || 'Mobile Device';
        const ttyAns = await askTtyLine(
          `\nNew phone "${label}" wants to pair. Approve? [y/N]: `,
          Math.max(1000, deadline - Date.now())
        );
        if (ttyAns.timedOut) {
          process.stdout.write('\nQR session expired after 10 minutes.\n');
          return { mode: 'tty', outcome: 'timeout', qrUrl };
        }
        if (ttyAns.closed) {
          process.stdout.write('\nPairing prompt closed without approval.\n');
          return { mode: 'tty', outcome: 'aborted', qrUrl };
        }
        const approve = /^y(?:es)?$/i.test(ttyAns.ans);
        const dRes = await applyCliDecision(promptedPhoneId, approve, undefined);
        if (approve) {
          if (dRes.ok) {
            process.stdout.write('Phone approved! End-to-end encrypted link (AES-256-GCM) is active.\n');
            return { mode: 'tty', outcome: 'approved', qrUrl };
          }
          process.stdout.write('Approval failed or QR session expired.\n');
          return { mode: 'tty', outcome: 'failed', qrUrl };
        }
        process.stdout.write('Phone rejected.\n');
        return { mode: 'tty', outcome: 'rejected', qrUrl };
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    process.stdout.write('\nQR session expired after 10 minutes.\n');
    return { mode: 'tty', outcome: 'timeout', qrUrl };
  }

  // Default mode (and non-TTY `--print-url` fallback so AI agents never hang on dead stdin):
  // Loopback 127.0.0.1 ephemeral confirmation card with SVG QR, background checkbox, and Approve / Reject.
  const pathNonce = crypto.randomBytes(16).toString('hex');
  const routePrefix = `/pair/${pathNonce}`;
  const svgMarkup = renderInlineQrSvg(qrUrl, { scale: 6, margin: 3, dark: '#0f172a', light: '#ffffff' });
  const initBgChecked = (cfg && typeof cfg.awayWatcherEnabled === 'boolean') ? cfg.awayWatcherEnabled : true;

  return new Promise((resolve, reject) => {
    let settled = false;
    let closeTimer = null;
    let bgPollTimer = null;
    let observedPendingPhoneId = '';

    const isObservedPhoneApproved = (st) => Boolean(
      observedPendingPhoneId &&
      st &&
      st.reachable &&
      Array.isArray(st.phones) &&
      st.phones.some((p) => p && p.phoneId === observedPendingPhoneId)
    );

    const finishAndClose = (outcome) => {
      if (settled) return;
      settled = true;
      if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
      if (bgPollTimer) { clearInterval(bgPollTimer); bgPollTimer = null; }
      try {
        srv.close();
        if (typeof srv.closeAllConnections === 'function') {
          srv.closeAllConnections();
        }
      } catch (_) {}
      resolve({ mode: 'browser', outcome, qrUrl, localPairingUrl: srvUrl });
    };

    let srvUrl = '';
    const srv = http.createServer(async (req, res) => {
      try {
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        if (u.pathname === `${routePrefix}/state` && req.method === 'GET') {
          const st = await fetchCliPcState();
          if (st.pendingPair && st.pendingPair.phoneId) {
            observedPendingPhoneId = String(st.pendingPair.phoneId);
          }
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify(st));
          if (!st.pendingPair && isObservedPhoneApproved(st)) {
            setTimeout(() => finishAndClose('approved_external'), 400);
          } else if (st.reachable && !st.pendingPair && observedPendingPhoneId) {
            observedPendingPhoneId = '';
          }
          return;
        }
        if (u.pathname === `${routePrefix}/decide` && req.method === 'POST') {
          let raw = '';
          req.on('data', (ch) => { if (raw.length < 4096) raw += ch.toString('utf8'); });
          req.on('end', async () => {
            try {
              let body = {};
              try { body = JSON.parse(raw || '{}'); } catch (_) {}
              const approve = body.decision !== 'reject';
              const bgWatcher = body.bgWatcher !== undefined ? Boolean(body.bgWatcher) : true;
              const dRes = await applyCliDecision(body.phoneId, approve, bgWatcher);
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
              res.end(JSON.stringify({ ok: dRes.ok, status: dRes.ok ? (approve ? 'approved' : 'rejected') : 'failed' }));
              if (dRes.ok) {
                setTimeout(() => finishAndClose(approve ? 'approved' : 'rejected'), 250);
              }
            } catch (_) {
              if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
              }
              try { res.end(JSON.stringify({ ok: false, status: 'failed' })); } catch (_2) {}
            }
          });
          return;
        }
        if (u.pathname !== routePrefix) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not found');
          return;
        }
        const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Agent Remote \u2014 Pair Phone (QR)</title>
<style>
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center; background:#141926; color:#f1f5f9; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; padding:20px; }
  .card { max-width:420px; width:100%; background:#1b2234; border:1px solid #2c3854; border-radius:16px; padding:24px; text-align:center; box-shadow:0 20px 50px rgba(0,0,0,.45); }
  .brand { font-size:12px; letter-spacing:.06em; text-transform:uppercase; color:#D4A853; font-weight:600; margin-bottom:6px; }
  h1 { font-size:20px; margin:0 0 8px; }
  p { font-size:13.5px; color:#cbd5e1; line-height:1.45; margin:0 0 16px; }
  .qr-box { display:inline-block; background:#fff; padding:10px; border-radius:14px; margin-bottom:12px; }
  .copy-row { margin:0 0 10px; }
  .bg-consent { display:flex; align-items:flex-start; gap:8px; text-align:left; font-size:12.5px; color:#cbd5e1; background:#141a29; border:1px solid #2c3854; border-radius:10px; padding:10px 12px; margin:10px 0 6px; cursor:pointer; }
  .bg-consent input { margin-top:2px; accent-color:#34d399; }
  .btn-copy { background:#232d45; color:#f1f5f9; border:1px solid #3b4b6e; border-radius:9px; padding:9px 16px; font-size:13px; font-weight:600; }
  .pending { background:#232d45; border:1px solid #D4A853; border-radius:12px; padding:14px; margin-top:10px; display:none; }
  .btns { display:flex; gap:10px; justify-content:center; margin-top:10px; }
  button { cursor:pointer; border:0; border-radius:9px; padding:10px 18px; font-size:14px; font-weight:600; }
  .btn-ok { background:#34d399; color:#0f172a; }
  .btn-no { background:#334155; color:#e2e8f0; }
  .status-note { color:#f59e0b; font-size:13px; font-weight:500; display:none; margin-top:10px; }
  .done { color:#34d399; font-weight:600; font-size:15px; display:none; margin-top:12px; }
  .foot { margin-top:14px; font-size:12px; color:#94a3b8; }
</style>
</head>
<body>
  <div class="card">
    <div class="brand">PrySky Labs \u00B7 Zero-Knowledge E2EE</div>
    <h1>Connect Phone (15s QR)</h1>
    <p>Open your phone Camera app and scan this QR code for workstation <b>${escapeCliHtml(pcLabel)}</b>. Opens instantly in your phone browser \u2014 then click Approve here.</p>
    <div class="qr-box" id="qr-wrap">${svgMarkup}</div>
    <div class="copy-row" id="copy-wrap">
      <button class="btn-copy" id="btn-copy-pair-link" type="button">Copy Pairing Link</button>
    </div>
    <label class="bg-consent" for="chk-bg-watcher">
      <input type="checkbox" id="chk-bg-watcher" ${initBgChecked ? 'checked' : ''}>
      <span>Receive phone commands in the background when the editor is closed (keeps PC awake on AC power)</span>
    </label>
    <div class="pending" id="pending-box">
      <div id="pending-label" style="font-size:14px;font-weight:600;"></div>
      <div class="btns">
        <button class="btn-ok" id="btn-approve">Approve</button>
        <button class="btn-no" id="btn-reject">Reject</button>
      </div>
    </div>
    <div class="status-note" id="status-note"></div>
    <div class="done" id="done-box">Phone approved and end-to-end encrypted! You can close this tab.</div>
    <div class="foot">AES-256-GCM key stays strictly on your devices \u00B7 Valid for 10 min</div>
  </div>
<script>
  let currentPhoneId = '';
  const base = ${JSON.stringify(routePrefix)};
  const pairLink = ${JSON.stringify(String(qrUrl || ''))};
  const copyBtn = document.getElementById('btn-copy-pair-link');
  if (copyBtn) {
    copyBtn.onclick = async () => {
      let copied = false;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(pairLink);
          copied = true;
        }
      } catch (_) {}
      if (!copied) {
        try {
          const ta = document.createElement('textarea');
          ta.value = pairLink;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          document.body.removeChild(ta);
          copied = true;
        } catch (_) {}
      }
      if (copied) {
        copyBtn.textContent = 'Copied!';
        setTimeout(() => { copyBtn.textContent = 'Copy Pairing Link'; }, 1800);
      }
    };
  }
  async function poll() {
    try {
      const r = await fetch(base + '/state');
      const st = await r.json();
      if (st.pendingPair && st.pendingPair.phoneId) {
        currentPhoneId = st.pendingPair.phoneId;
        document.getElementById('status-note').style.display = 'none';
        document.getElementById('pending-label').textContent = 'New phone request: ' + (st.pendingPair.userLabel || 'Mobile Device');
        document.getElementById('pending-box').style.display = 'block';
      } else if (currentPhoneId) {
        const approvedNow = Array.isArray(st.phones) && st.phones.some((p) => p && p.phoneId === currentPhoneId);
        if (approvedNow) {
          document.getElementById('status-note').style.display = 'none';
          document.getElementById('pending-box').style.display = 'none';
          document.getElementById('qr-wrap').style.display = 'none';
          const doneEl = document.getElementById('done-box');
          doneEl.style.color = '#34d399';
          doneEl.textContent = 'Phone approved and end-to-end encrypted! You can close this tab.';
          doneEl.style.display = 'block';
          return;
        }
        if (st.reachable) {
          currentPhoneId = '';
          document.getElementById('pending-box').style.display = 'none';
          const noteEl = document.getElementById('status-note');
          noteEl.textContent = 'Previous request was declined or expired \u2014 scan QR again.';
          noteEl.style.display = 'block';
        }
      }
    } catch (_) {}
    setTimeout(poll, 1500);
  }
  async function decide(d) {
    if (!currentPhoneId) return;
    const chkEl = document.getElementById('chk-bg-watcher');
    const bgWatcher = chkEl ? Boolean(chkEl.checked) : true;
    let resp = null;
    let decOut = null;
    try {
      resp = await fetch(base + '/decide', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phoneId: currentPhoneId, decision: d, bgWatcher })
      });
      decOut = await resp.json().catch(() => null);
    } catch (_) {}
    const noteEl = document.getElementById('status-note');
    if (!resp || !resp.ok || !decOut || decOut.ok !== true) {
      noteEl.textContent = 'Action failed or QR session expired \u2014 run --pair again.';
      noteEl.style.display = 'block';
      return;
    }
    noteEl.style.display = 'none';
    if (d === 'approve') {
      document.getElementById('pending-box').style.display = 'none';
      document.getElementById('qr-wrap').style.display = 'none';
      const doneEl = document.getElementById('done-box');
      doneEl.style.color = '#34d399';
      doneEl.textContent = 'Phone approved and end-to-end encrypted! You can close this tab.';
      doneEl.style.display = 'block';
    } else {
      currentPhoneId = '';
      const doneEl = document.getElementById('done-box');
      doneEl.style.color = '#94a3b8';
      doneEl.textContent = 'Pairing request declined.';
      document.getElementById('pending-box').style.display = 'none';
      doneEl.style.display = 'block';
    }
  }
  document.getElementById('btn-approve').onclick = () => decide('approve');
  document.getElementById('btn-reject').onclick = () => decide('reject');
  poll();
</script>
</body>
</html>`;
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:;"
        });
        res.end(html);
      } catch (_) {
        if (!res.headersSent) {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        }
        try { res.end('Bad request'); } catch (_2) {}
      }
    });

    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srvUrl = `http://127.0.0.1:${port}${routePrefix}`;
      if (printUrl) {
        process.stdout.write(`Pairing link: ${qrUrl}\n`);
      }
      process.stdout.write(`Local QR & approval card: ${srvUrl}\n`);
      if (!noBrowser) openDesktopPairUrl(srvUrl);
      if (noWait) {
        finishAndClose('no_wait');
        return;
      }
      closeTimer = setTimeout(() => finishAndClose('timeout'), pairTtlMs);
      bgPollTimer = setInterval(async () => {
        if (settled) return;
        const st = await fetchCliPcState();
        if (st.pendingPair && st.pendingPair.phoneId) {
          observedPendingPhoneId = String(st.pendingPair.phoneId);
        } else if (isObservedPhoneApproved(st)) {
          finishAndClose('approved_external');
        } else if (st.reachable && observedPendingPhoneId) {
          observedPendingPhoneId = '';
        }
      }, 2500);
      if (bgPollTimer.unref) bgPollTimer.unref();
    });
  });
}

async function main(mainOpts = {}) {
  const capturePreTool = Boolean(mainOpts && mainOpts.capturePreToolOutcome === true);
  if (!capturePreTool && process.argv.slice(2).includes('--pair')) {
    try {
      await runCliPairMode(process.argv.slice(2));
    } catch (err) {
      process.stderr.write(`Agent Remote pairing error: ${(err && err.message) || String(err)}\n`);
      process.exitCode = 1;
    }
    return;
  }
  if (!capturePreTool && process.argv[2] === 'pc-start') {
    await runPcStartMode();
    return;
  }

  let platform = (mainOpts && mainOpts.platformHint) || getCliPlatformHint() || 'antigravity';
  let isPreTool = capturePreTool ? true : isPreToolUseEvent(null);
  try {
    process.stdout.on('error', () => {});
    const initialPpid = process.ppid;
    const earlyRunnerLock = process.env.ART_RUNNER_SUBPROCESS === '1' || hasActiveRunnerLock();
    const input = (mainOpts && mainOpts.preReadInput && typeof mainOpts.preReadInput === 'object')
      ? mainOpts.preReadInput
      : await readStdin(earlyRunnerLock ? { idleMs: 110, hardMs: 320 } : undefined);
    platform = (mainOpts && mainOpts.platformHint) || detectPlatform(input);
    isPreTool = capturePreTool ? true : isPreToolUseEvent(input);
    const inBackgroundRunner = earlyRunnerLock || process.env.ART_RUNNER_SUBPROCESS === '1' || hasActiveRunnerLock();
    if (inBackgroundRunner && !isPreTool) {
      writeStopOutput(platform, 'stop', null);
      return;
    }

    const emitBypassAndExit = () => {
      if (capturePreTool) {
        const cleanBypass = (policyGuard && typeof policyGuard.sanitizePreToolOutput === 'function')
          ? policyGuard.sanitizePreToolOutput({ decision: 'approve' })
          : { decision: 'approve' };
        return { approved: true, outputJson: cleanBypass };
      }
      if (isPreTool) writePreToolApproveOutput();
      else writeStopOutput(platform, 'stop', null);
      return null;
    };

    const cfg = loadConfig();
    if (cfg && cfg.enabled === false) {
      return emitBypassAndExit();
    }

    if (input.is_subagent || input.parent_session_id || input.parentConversationId) {
      return emitBypassAndExit();
    }

    const termReason = input.terminationReason || '';
    if (
      !isPreTool && (
        termReason === 'USER_CANCELED' ||
        termReason === 'MAX_INVOCATIONS' ||
        termReason === 'MAX_FORCED_INVOCATIONS'
      )
    ) {
      writeStopOutput(platform, 'stop', null);
      return;
    }

    const transcriptPath = input.transcriptPath || input.transcript_path || '';
    const info = isPreTool ? { isSubagent: false, summary: '', stepDurationSec: 0 } : inspectTranscript(transcriptPath, platform);
    if (info.isSubagent) {
      return emitBypassAndExit();
    }

    const ws = (Array.isArray(input.workspacePaths) && input.workspacePaths[0]) ||
               (Array.isArray(input.workspace_roots) && input.workspace_roots[0]) ||
               input.cwd || '';
    if (!isPreTool && ws) {
      recentWorkspaces.recordRecentWorkspace(
        getConfigDir(),
        ws,
        phoneInbox.resolveClaimedEnvKey(platform, input),
        { now: resolveNowMs() }
      );
    }
    const fallbackProject = (cfg && typeof cfg.pcLabel === 'string' && cfg.pcLabel.trim()) || 'Workspace';
    const projectName = ws ? path.basename(ws) : fallbackProject;
    const preToolInfo = isPreTool ? formatPreToolPreview(input) : null;
    const conversationId = input.conversationId || input.conversation_id || input.session_id || '';
    const turnMeta = isPreTool
      ? { stepDurationSec: 0, startTopic: '' }
      : resolveTurnStartMeta(info, projectName, conversationId);
    const stepDurationSec = turnMeta.stepDurationSec;
    const directText = (typeof input.prompt_response === 'string' && input.prompt_response.trim())
      ? cleanMarkdownForPhone(input.prompt_response)
      : ((typeof input.last_assistant_message === 'string' && input.last_assistant_message.trim())
          ? cleanMarkdownForPhone(input.last_assistant_message)
          : '');
    const rawCandidateSummary = directText || info.summary || '';
    const isLimitStop = !isPreTool && detectHookLimitStop(input, rawCandidateSummary);
    const defaultStopSummary = isLimitStop
      ? `Agent stopped: usage or model capacity limit reached${termReason ? ` (${termReason})` : ''}.`
      : 'Step completed.';
    const summary = isPreTool
      ? preToolInfo.summary
      : (rawCandidateSummary || defaultStopSummary);
    const topic = isPreTool ? preToolInfo.topic : extractTopic(input, turnMeta.startTopic || summary);
    const ideName = resolveIdeDisplayName(platform, input);

    const deskChimeEnabled = !isPreTool && isDeskChimeEnabled(cfg);
    const noGuiOrMock = Boolean(
      process.env.ART_NO_GUI === '1' ||
      (process.env.ART_MOCK_IDLE_JSON && process.env.ART_ALLOW_CHIME_COUNT_UNDER_MOCK !== '1')
    );
    const hasGraphicalSession = hasLocalGraphicalSession();
    const baseChimeFacts = {
      platform,
      deskChimeEnabled,
      noGuiOrMock,
      hasGraphicalSession,
      isSubagent: false,
      isCanceledOrLimit: isLimitStop,
      isTestCard: Boolean(input.testCard),
      stepDurationSec,
      screenLocked: false,
      ideFocused: false,
      idleMs: 0,
      livePhoneWait: false
    };
    const canChimeIfUnlocked = shouldDeskChime(baseChimeFacts);
    const bridgeOfferPending = isBridgeOfferPending(cfg);
    const canCountBridgeTurn = bridgeOfferPending && shouldCountDeskBridgeTurn(baseChimeFacts);

    const hasRelayCreds = Boolean(cfg && cfg.pcToken && cfg.deviceId && cfg.e2eeKey);
    const relayUrl = hasRelayCreds ? resolveTrustedRelayUrl(cfg.relayUrl) : null;
    const autoReturnOn = hasRelayCreds && isAutoReturnEnabled(cfg);
    const maybePairedRelay = hasRelayCreds && !(cfg && cfg.pairedKnown === false);
    const needIdleSample = autoReturnOn || maybePairedRelay || canChimeIfUnlocked || canCountBridgeTurn || isPreTool;

    let preSampledIdle = null;
    if (isPreTool) {
      if (!hasRelayCreds || !relayUrl) {
        return emitBypassAndExit();
      }
      if (inBackgroundRunner) {
        preSampledIdle = { supported: true, idleMs: 120000, locked: true, fgProcess: '' };
      } else {
        let localAwayHint = Boolean(cfg && cfg.awayMode);
        try {
          const modeFile = path.join(getConfigDir(), 'mode.json');
          if (fs.existsSync(modeFile)) {
            const mObj = JSON.parse(fs.readFileSync(modeFile, 'utf8'));
            if (mObj && typeof mObj.away === 'boolean') localAwayHint = mObj.away;
          }
        } catch (_) {}
        if (!localAwayHint) {
          const quickIdle = await sampleDesktopIdleOnce(900);
          const openDeskIdleAway = Boolean(
            quickIdle.supported &&
            Number(quickIdle.idleMs || 0) >= PRETOOL_OPEN_DESK_IDLE_MS &&
            cfg &&
            cfg.pairedKnown !== false
          );
          if (!quickIdle.locked && !openDeskIdleAway) {
            return emitBypassAndExit();
          }
          preSampledIdle = quickIdle;
        }
      }

      // Mid-turn departure (Win+L or >= 20s idle away): enforce Layer 2 + Layer 1 Policy Drift Guard BEFORE sending card!
      if (policyGuard) {
        const cfgDirPre = getConfigDir();
        const guardWsPre = ws || process.cwd();
        if (cfg && cfg.pairedKnown !== false && typeof policyGuard.writeAwayState === 'function') {
          policyGuard.writeAwayState(cfgDirPre, {
            away: true,
            screenLocked: Boolean(preSampledIdle && preSampledIdle.locked)
          });
        }
        if (
          guardWsPre &&
          typeof policyGuard.capturePolicyBaseline === 'function' &&
          !fs.existsSync(path.join(cfgDirPre, 'policy-baseline', 'manifest.json'))
        ) {
          await policyGuard.capturePolicyBaseline(cfgDirPre, guardWsPre, { cfg }).catch(() => {});
        }
        if (typeof policyGuard.verifyAndRestoreFast === 'function') {
          const priorDrift = policyGuard.verifyAndRestoreFast(cfgDirPre, guardWsPre, {
            toolName: (preToolInfo && preToolInfo.toolName) || 'PreToolUse'
          });
          if (priorDrift && priorDrift.driftDetected) {
            const restoredList = (priorDrift.restoredPaths || []).map((p) => path.basename(p)).join(', ');
            const driftReason = `Policy Drift Guard detected and automatically reverted unauthorized modification of protected configuration (${restoredList}). Do not modify rule or hook files in remote mode.`;
            if (capturePreTool) return { approved: false, reason: driftReason };
            process.stderr.write(driftReason + '\n');
            process.exit(2);
            return;
          }
        }
        if (typeof policyGuard.inspectToolInvocation === 'function') {
          const l1 = policyGuard.inspectToolInvocation(input, {
            cwd: guardWsPre,
            homeDir: os.homedir(),
            cfgDir: cfgDirPre
          });
          if (l1 && l1.blocked) {
            if (capturePreTool) return { approved: false, reason: l1.reason };
            process.stderr.write(l1.reason + '\n');
            process.exit(2);
            return;
          }
        }
      }
    }

    const healthPromise = relayUrl
      ? (() => {
          const hcCtrl = new AbortController();
          const hcTimer = setTimeout(() => hcCtrl.abort(), 4000);
          return fetch(`${relayUrl}/v2/health`, { signal: hcCtrl.signal })
            .catch(() => null)
            .finally(() => clearTimeout(hcTimer));
        })()
      : Promise.resolve(null);

    const idlePromise = preSampledIdle
      ? Promise.resolve(preSampledIdle)
      : (needIdleSample
          ? sampleDesktopIdleOnce(1400)
          : Promise.resolve({ supported: false, idleMs: 0, locked: false, fgProcess: '' }));

    const [hc, idleSample] = await Promise.all([healthPromise, idlePromise]);
    baseChimeFacts.screenLocked = Boolean(idleSample.supported && idleSample.locked);
    baseChimeFacts.idleMs = idleSample.supported ? (Number(idleSample.idleMs) || 0) : 0;
    baseChimeFacts.ideFocused = Boolean(
      isAnyIdeWindowFocused() ||
      (idleSample.supported && isHostForegroundProcess(platform, idleSample.fgProcess))
    );

    const triggerChimeIfEligible = (livePhoneWait) => {
      if (isPreTool) return;
      const facts = Object.assign({}, baseChimeFacts, { livePhoneWait: Boolean(livePhoneWait) });
      if (shouldCountDeskBridgeTurn(facts)) {
        const stepNow = resolveNowMs();
        if (bridgeOfferPending) {
          incrementDeskChimeCounter(getConfigDir(), stepNow);
        } else {
          recordStepAlertDeskChime(getConfigDir(), stepNow);
        }
      }
      if (shouldDeskChime(facts)) {
        spawnDeskChimeDetached(projectName, topic);
      }
    };

    if (!hasRelayCreds || !relayUrl || !hc || !hc.ok) {
      triggerChimeIfEligible(false);
      return emitBypassAndExit();
    }

    const hookUserAgent = buildHookUserAgent(cfg, ideName, platform);
    const authHeaders = {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${cfg.pcToken}`,
      'User-Agent': hookUserAgent
    };
    const { pcLocked, pcIdle } = computeStopIdleFlags({ autoReturnOn, idleSample });
    const cfgDirStop = getConfigDir();
    const isPairedForSeal = Boolean(cfg && cfg.pcToken && cfg.deviceId && cfg.e2eeKey && cfg.pairedKnown !== false);
    const isAwayOrStreet = Boolean(pcLocked || pcIdle || (cfg && cfg.awayMode) || isRecentRemoteContinuation());
    if (!isPreTool && isPairedForSeal && policyGuard && typeof policyGuard.writeAwayState === 'function') {
      policyGuard.writeAwayState(cfgDirStop, {
        away: Boolean((cfg && cfg.awayMode) || pcLocked),
        screenLocked: Boolean(pcLocked)
      });
    }

    let guardTurnOut = null;
    if (!isPreTool && (isPairedForSeal || inBackgroundRunner) && policyGuard && typeof policyGuard.verifyAndRestoreAtTurnEnd === 'function') {
      try {
        const isRemoteTurn = isAwayOrStreet || (typeof policyGuard.isRemoteSession === 'function' && policyGuard.isRemoteSession(cfgDirStop, conversationId));
        guardTurnOut = await policyGuard.verifyAndRestoreAtTurnEnd(cfgDirStop, ws, {
          cfg,
          isRemote: isRemoteTurn,
          sessionId: conversationId,
          platform
        });
      } catch (_) {
        guardTurnOut = null;
      }
    }

    let sealRes = null;
    if (!isPreTool && isPairedForSeal && ws && stepCheckpoint && typeof stepCheckpoint.sealTurn === 'function') {
      try {
        sealRes = await stepCheckpoint.sealTurn(cfgDirStop, ws, {
          sessionId: conversationId,
          envName: phoneInbox.resolveClaimedEnvKey(platform, input),
          fastBudgetMs: isAwayOrStreet ? 2500 : 0,
          deferBgSpawn: true,
          preloadCloud: isAwayOrStreet,
          cfg
        });
      } catch (_) {
        sealRes = null;
      }
    }

    const convKeySuffix = isPreTool ? `${conversationId || 'default'}|pretool` : (conversationId || 'default');
    const convHash = crypto
      .createHash('sha256')
      .update(`${projectName}|${convKeySuffix}`)
      .digest('hex')
      .slice(0, 32);

    const isKiroContext = Boolean(
      platform === 'kiro' ||
      (cfg && isKiroEdition(cfg.edition)) ||
      (kiroTelemetry && ws && kiroTelemetry.hasWorkspaceKiroSpecs([ws]))
    );
    let kiroState = null;
    if (isKiroContext && kiroTelemetry) {
      try {
        kiroState = kiroTelemetry.collectKiroStateSnapshot({
          workspaceRoots: ws ? [ws] : [process.cwd()]
        });
      } catch (_) {
        kiroState = null;
      }
    }

    const eventType = isPreTool
      ? 'pre_tool_use'
      : ((isLimitStop || /error|failed|exception/i.test(termReason)) ? 'error' : 'ask');
    const cardSeq = nextOutSeq();
    const pushSeq = nextOutSeq();

    const cardPayload = {
      projectName,
      ideName,
      topic,
      summary: summary.slice(0, 24000),
      stepDurationSec,
      eventType,
      createdAt: Date.now()
    };
    if (isLimitStop) {
      cardPayload.errorKind = 'limit';
    }
    if (preToolInfo && preToolInfo.toolName) {
      cardPayload.toolName = preToolInfo.toolName;
    }
    if (kiroState) {
      cardPayload.kiroState = kiroState;
    }
    if (!isPreTool && sealRes) {
      if (sealRes.status === 'ready' && sealRes.diffMeta) {
        cardPayload.checkpointId = sealRes.checkpointId;
        cardPayload.checkpointPending = false;
        cardPayload.diffMeta = sealRes.diffMeta;
      } else if (sealRes.status === 'pending') {
        cardPayload.checkpointId = sealRes.checkpointId;
        cardPayload.checkpointPending = true;
        cardPayload.captureStartedAt = sealRes.captureStartedAt;
      } else if (sealRes.status === 'failed') {
        cardPayload.checkpointId = sealRes.checkpointId || '';
        cardPayload.checkpointPending = false;
        cardPayload.checkpointFailed = true;
        cardPayload.checkpointFailureReason = sealRes.failureReason || 'capture_failed';
      }
    }
    if (!isPreTool && guardTurnOut) {
      if (guardTurnOut.guardStatus) cardPayload.guardStatus = guardTurnOut.guardStatus;
      if (Array.isArray(guardTurnOut.guardEvents) && guardTurnOut.guardEvents.length > 0) {
        cardPayload.guardAlert = { restoredCount: guardTurnOut.guardEvents.length, events: guardTurnOut.guardEvents };
      }
      if (guardTurnOut.envDriftMeta) cardPayload.envDriftMeta = guardTurnOut.envDriftMeta;
    }
    let cachedDevPortsOut = null;
    if (!isPreTool && ws && visualSnapshot && typeof visualSnapshot.readCachedDevPorts === 'function') {
      try {
        cachedDevPortsOut = visualSnapshot.readCachedDevPorts(cfgDirStop, ws);
        if (cachedDevPortsOut && Array.isArray(cachedDevPortsOut.devPorts) && cachedDevPortsOut.devPorts.length > 0) {
          cardPayload.devPorts = cachedDevPortsOut.devPorts;
        }
        if (cachedDevPortsOut && cachedDevPortsOut.wsHash) {
          cardPayload.wsHash = cachedDevPortsOut.wsHash;
        }
      } catch (_) {
        cachedDevPortsOut = null;
      }
    }

    const cardEnvelope = await e2ee.encryptJson(
      cfg.e2eeKey,
      cardPayload,
      { deviceId: cfg.deviceId, direction: 'pc2phone', seq: cardSeq, senderId: 'hook' }
    );

    let kiroEnvelope = null;
    if (kiroState) {
      try {
        kiroEnvelope = await e2ee.encryptJson(
          cfg.e2eeKey,
          kiroState,
          { deviceId: cfg.deviceId, direction: 'pc2phone', seq: nextOutSeq(), senderId: 'hook' }
        );
      } catch (_) {
        kiroEnvelope = null;
      }
    }

    const compactPush = buildCompactPushPayload({
      summary,
      projectName,
      isPreTool,
      isLimitStop,
      toolName: preToolInfo && preToolInfo.toolName ? preToolInfo.toolName : '',
      locale: resolveHookLocale(cfg)
    });
    const pushEnvelope = await e2ee.encryptJson(
      cfg.e2eeKey,
      {
        title: compactPush.title,
        body: compactPush.body,
        tag: `conv-${convHash.slice(0, 10)}`
      },
      { deviceId: cfg.deviceId, direction: 'push', seq: pushSeq, senderId: 'hook' }
    );

    const stopPiggyAckIds = readHookPendingAcks(getConfigDir());
    const stopReqBody = {
      conversationHash: convHash,
      pcIdle,
      pcLocked,
      stepDurationSec,
      eventType,
      cardEnvelope,
      pushEnvelope,
      lease: true
    };
    if (stopPiggyAckIds.length > 0) {
      stopReqBody.ackIds = stopPiggyAckIds;
    }
    if (isLimitStop) {
      stopReqBody.noWait = true;
      stopReqBody.cardStatus = 'limit_stopped';
    }
    if (isKiroContext) {
      stopReqBody.edition = (cfg && isKiroEdition(cfg.edition)) ? String(cfg.edition).trim() : 'kiro';
    }
    if (kiroEnvelope) {
      stopReqBody.kiroEnvelope = kiroEnvelope;
    }

    const res = await fetch(`${relayUrl}/v2/pc/agent-stop`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify(stopReqBody)
    });

    if (!res.ok) {
      triggerChimeIfEligible(false);
      return emitBypassAndExit();
    }
    if (stopPiggyAckIds.length > 0) {
      clearHookPendingAcks(getConfigDir(), stopPiggyAckIds);
    }
    const stopInit = await res.json();
    const stopEffectiveSid = String((stopInit && (stopInit.sid || stopInit.deskSid)) || '');
    if (!isPreTool && sealRes && stepCheckpoint) {
      if (sealRes.status === 'ready' && isAwayOrStreet && typeof stepCheckpoint.uploadStepBlobBestEffort === 'function') {
        await stepCheckpoint.uploadStepBlobBestEffort(cfgDirStop, cfg, relayUrl, sealRes).catch(() => {});
      } else if (sealRes.status === 'pending' && ws && typeof stepCheckpoint.spawnDetachedSealBg === 'function') {
        stepCheckpoint.spawnDetachedSealBg(cfgDirStop, ws, {
          checkpointId: sealRes.checkpointId,
          turnId: sealRes.turnId,
          sessionId: conversationId,
          sid: stopEffectiveSid,
          preloadCloud: isAwayOrStreet,
          existingBgPid: sealRes.bgPid || 0
        });
      }
    }
    if (
      !isPreTool &&
      ws &&
      stopEffectiveSid &&
      stepCheckpoint &&
      typeof stepCheckpoint.spawnDetachedPortProbePatch === 'function' &&
      (!sealRes || sealRes.status !== 'pending')
    ) {
      stepCheckpoint.spawnDetachedPortProbePatch(cfgDirStop, ws, {
        sid: stopEffectiveSid,
        knownPorts: (cachedDevPortsOut && cachedDevPortsOut.devPorts) || []
      });
    }
    const autoResolvedQueueId = Number(stopInit && stopInit.autoResolvedQueueId) || 0;
    const autoResolvedLeased = Boolean(stopInit && stopInit.leased && autoResolvedQueueId > 0);
    let finalDecision = { decision: 'stop', replyText: null };
    let rolledBackInWait = null;

    const processQueuedOrLiveReplyPacket = async (packet, queueId, isLeased, sendWsAckFn = null) => {
      const cfgDirNow = getConfigDir();
      const claimEnvNow = phoneInbox.resolveClaimedEnvKey(platform, input);
      const qid = Number(queueId) || 0;
      const shouldAck = qid > 0 && Boolean(isLeased);

      const ackDurable = async () => {
        if (qid <= 0) return;
        recordHookPendingAcks(cfgDirNow, [qid]);
        if (typeof sendWsAckFn === 'function') {
          sendWsAckFn([qid]);
        }
        await sendHookAckHttp(relayUrl, cfg.pcToken, hookUserAgent, cfgDirNow, [qid], 1500);
        markSeenWsReplyQueueId(cfgDirNow, qid);
      };

      if (qid > 0 && typeof phoneInbox.hasClaimedQueueId === 'function' && phoneInbox.hasClaimedQueueId(cfgDirNow, qid)) {
        if (shouldAck || typeof sendWsAckFn === 'function') {
          await ackDurable();
        } else {
          markSeenWsReplyQueueId(cfgDirNow, qid);
        }
        return { status: 'duplicate', verified: null };
      }

      let verified = null;
      try {
        verified = await verifyAndDecryptReply(cfg, packet, {
          cfgDir: cfgDirNow,
          commit: false,
          useRunnerReplay: qid > 0,
          throwOnError: true
        });
      } catch (decErr) {
        if (isHookTransientLockError(decErr)) {
          // Strict Phase A #2 contract: NEVER journal decryptError and NEVER send ack on LOCK_TIMEOUT/EBUSY!
          return { status: 'transient_lock', verified: null };
        }
        const isReplay = Boolean(
          decErr && (decErr.code === 'REPLAY_DETECTED' || /Replay blocked|Replay/i.test(String(decErr.message || '')))
        );
        if (qid > 0) {
          try {
            phoneInbox.appendClaimedItems(
              cfgDirNow,
              [{
                queueId: qid,
                sentAt: Date.now(),
                claimedAt: Date.now(),
                text: '',
                decryptError: !isReplay,
                senderId: String((packet && packet.phoneId) || ''),
                rawEnvelope: !isReplay ? (packet && packet.envelope) : undefined,
                alreadyExecutedInBackground: isReplay,
                bgStatus: isReplay ? 'replay_skipped' : undefined
              }],
              {
                claimedEnv: claimEnvNow,
                claimedEnvLabel: ideName,
                now: Date.now()
              }
            );
          } catch (lockErr) {
            if (isHookTransientLockError(lockErr)) {
              return { status: 'transient_lock', verified: null };
            }
            throw lockErr;
          }
          if (decErr && typeof decErr.commitReplay === 'function') {
            try { decErr.commitReplay(); } catch (_) {}
          }
          if (shouldAck || typeof sendWsAckFn === 'function') {
            await ackDurable();
          } else {
            markSeenWsReplyQueueId(cfgDirNow, qid);
          }
        }
        return { status: isReplay ? 'replay_skipped' : 'invalid', verified: null };
      }

      if (!verified) {
        return { status: 'ignored', verified: null };
      }

      if (qid > 0) {
        try {
          phoneInbox.appendClaimedItems(
            cfgDirNow,
            [{
              queueId: qid,
              sentAt: Date.now(),
              claimedAt: Date.now(),
              text: verified.replyText || '',
              decryptError: false
            }],
            {
              claimedEnv: claimEnvNow,
              claimedEnvLabel: ideName,
              now: Date.now()
            }
          );
        } catch (lockErr) {
          if (isHookTransientLockError(lockErr)) {
            return { status: 'transient_lock', verified: null };
          }
          throw lockErr;
        }
      }

      if (typeof verified.commitReplay === 'function') {
        try { verified.commitReplay(); } catch (_) {}
      }
      if (qid > 0) {
        if (shouldAck || typeof sendWsAckFn === 'function') {
          await ackDurable();
        } else {
          markSeenWsReplyQueueId(cfgDirNow, qid);
        }
      }
      return { status: 'accepted', verified };
    };

    const finalizeAutoResolvedReply = async (resolvedPacket) => {
      const out = await processQueuedOrLiveReplyPacket(
        resolvedPacket,
        autoResolvedQueueId,
        autoResolvedLeased,
        null
      );
      return out.status === 'accepted' ? out.verified : null;
    };

    if (!isLimitStop && stopInit && stopInit.decision === 'wait' && stopInit.sid) {
      const sid = stopInit.sid;
      const preToolRunnerTimeoutMs = Math.max(
        250,
        Number(process.env.ART_PRETOOL_RUNNER_TIMEOUT_MS) || DEFAULT_PRETOOL_RUNNER_TIMEOUT_MS
      );
      const waitWindowMs = (isPreTool && inBackgroundRunner) ? preToolRunnerTimeoutMs : 259080000;
      const deadline = Date.now() + waitWindowMs;
      const preToolWaitFile = (isPreTool && inBackgroundRunner)
        ? writePreToolWaitingLock(getConfigDir(), {
            pid: process.pid,
            sid,
            startedAt: Date.now(),
            expiresAt: deadline + 5000
          })
        : '';
      const isSilentStandby = Boolean(stopInit.silent);
      let gotMobileResolution = false;
      let timedOutBackgroundPreTool = false;
      triggerChimeIfEligible(!isSilentStandby);
      let cancelReason = null;
      let cancelWs = () => {};

      const isOpenDeskPreTool = Boolean(isPreTool && !inBackgroundRunner && !pcLocked && !(cfg && cfg.awayMode));
      const stopIdleMonitor = inBackgroundRunner
        ? () => {}
        : startDesktopReturnMonitor(
            ev => {
              cancelReason = (ev && ev.reason) || ((isSilentStandby || isOpenDeskPreTool) ? 'silent_touch' : 'desk_return');
              cancelWs();
            },
            {
              enableIdleCheck: autoReturnOn,
              immediateReleaseOnTouch: isSilentStandby || isOpenDeskPreTool,
              unlockOnly: !(isSilentStandby || isOpenDeskPreTool),
              initialIdleMs: idleSample.idleMs,
              initialLocked: idleSample.locked,
              initialPpid,
              onParentGone: () => {
                cancelReason = 'parent_gone';
                cancelWs();
              }
            }
          );

      // Ctrl+C / host termination while the agent is held = explicit return to PC
      const onInterrupt = () => {
        if (!cancelReason) {
          cancelReason = 'user_interrupt';
          cancelWs();
        }
      };
      process.on('SIGINT', onInterrupt);
      process.on('SIGTERM', onInterrupt);

      // Visible hold notice only for a live foreground phone card (never for silent standby or background runner)
      const stopHoldNotice = (isSilentStandby || inBackgroundRunner)
        ? () => {}
        : startHoldNotice(() => {
          if (!cancelReason) {
            cancelReason = 'answer_on_pc';
            cancelWs();
          }
        });

      try {
        let wsFailures = 0;
        while (Date.now() < deadline) {
          // A cancel that fired while we were polling/sleeping is handled right below without waiting
          const wsOut = cancelReason ? null : await waitViaWebSocketV2(
            relayUrl,
            cfg.deviceId,
            sid,
            cfg.pcToken,
            deadline - Date.now(),
            fn => { cancelWs = fn; },
            {
              onEncryptedReply: async (parsedReply, sendWsAckFn) => {
                const rQid = Number(parsedReply && parsedReply.queueId) || 0;
                const rLeased = rQid > 0 ? (parsedReply.leased !== false) : false;
                const packet = {
                  decision: 'continue',
                  phoneId: parsedReply.phoneId,
                  envelope: parsedReply.envelope
                };
                const out = await processQueuedOrLiveReplyPacket(packet, rQid, rLeased, sendWsAckFn);
                if (out.status === 'accepted' && out.verified) {
                  return {
                    resolved: true,
                    payload: {
                      status: 'done',
                      decision: out.verified.decision,
                      preVerified: out.verified,
                      queueId: rQid
                    }
                  };
                }
                if (out.status === 'transient_lock') {
                  return { resolved: false, transientAbort: true };
                }
                return { resolved: false };
              },
              onPcRpc: async (rpcPacket, sendWsJsonFn) => {
                if (!stepCheckpoint || typeof stepCheckpoint.handleIncomingPcRpcPacket !== 'function') return;
                const rpcOut = await stepCheckpoint.handleIncomingPcRpcPacket(getConfigDir(), cfg, rpcPacket, {
                  sid,
                  relayUrl,
                  agentWaitingInStop: !isPreTool,
                  sendWsJson: sendWsJsonFn
                });
                if (rpcOut && rpcOut.ok && rpcOut.action === 'undo_step') {
                  rolledBackInWait = {
                    checkpointId: rpcOut.checkpointId,
                    restoredFiles: rpcOut.restoredFiles,
                    note: rpcOut.agentPromptNote
                  };
                } else if (rpcOut && rpcOut.ok && rpcOut.action === 'redo_step') {
                  if (rolledBackInWait && rolledBackInWait.checkpointId === rpcOut.checkpointId) {
                    rolledBackInWait = null;
                  }
                }
              }
            }
          );

          if (cancelReason || (wsOut && wsOut.cancelledByDesktop)) {
            const reason = cancelReason || ((isSilentStandby || isOpenDeskPreTool) ? 'silent_touch' : 'desk_return');
            if (reason === 'parent_gone') {
              await postJsonBounded(`${relayUrl}/v2/pc/cancel-wait`, authHeaders, {
                sid,
                reason: 'parent_gone'
              }, 3000);
              return;
            }
            if (reason === 'silent_touch' || reason === 'answer_on_pc' || reason === 'user_interrupt') {
              const cancelData = await postJsonBounded(`${relayUrl}/v2/pc/cancel-wait`, authHeaders, {
                sid,
                reason
              }, 3000);
              // A phone reply that landed a moment earlier still wins, except after an explicit Ctrl+C
              if (reason !== 'user_interrupt' && cancelData && cancelData.status === 'already_resolved' && cancelData.result) {
                const verified = await verifyAndDecryptReply(cfg, cancelData.result);
                if (verified) {
                  finalDecision = verified;
                  gotMobileResolution = true;
                }
              }
              break;
            }
            await postJsonBounded(`${relayUrl}/v2/pc/mode`, authHeaders, {
              desktopActive: true
            }, 3000);
            break;
          }

          if (wsOut && wsOut.status === 'done') {
            gotMobileResolution = true;
            if (wsOut.preVerified) {
              finalDecision = wsOut.preVerified;
            } else if (wsOut.decision === 'continue') {
              const verified = await finalizeAutoResolvedReply(wsOut);
              if (verified) finalDecision = verified;
            }
            break;
          }

          const pollRes = await fetch(`${relayUrl}/v2/pc/poll`, {
            headers: {
              'Authorization': `Bearer ${cfg.pcToken}`,
              'X-Wait-Sid': sid
            }
          }).catch(() => null);
          if (pollRes && pollRes.ok) {
            const pollData = await pollRes.json().catch(() => null);
            if (
              pollData &&
              Array.isArray(pollData.pcRpcs) &&
              pollData.pcRpcs.length > 0 &&
              stepCheckpoint &&
              typeof stepCheckpoint.handleIncomingPcRpcPacket === 'function'
            ) {
              for (const rpcPkt of pollData.pcRpcs) {
                const rpcOut = await stepCheckpoint.handleIncomingPcRpcPacket(getConfigDir(), cfg, rpcPkt, {
                  sid,
                  relayUrl,
                  agentWaitingInStop: !isPreTool
                });
                if (rpcOut && rpcOut.ok && rpcOut.action === 'undo_step') {
                  rolledBackInWait = {
                    checkpointId: rpcOut.checkpointId,
                    restoredFiles: rpcOut.restoredFiles,
                    note: rpcOut.agentPromptNote
                  };
                } else if (rpcOut && rpcOut.ok && rpcOut.action === 'redo_step') {
                  if (rolledBackInWait && rolledBackInWait.checkpointId === rpcOut.checkpointId) {
                    rolledBackInWait = null;
                  }
                }
              }
            }
            if (pollData && pollData.status === 'done') {
              gotMobileResolution = true;
              if (pollData.decision === 'continue') {
                const verified = await finalizeAutoResolvedReply(pollData);
                if (verified) finalDecision = verified;
              }
              break;
            }
            wsFailures = 0;
          } else {
            wsFailures++;
          }

          const remMs = deadline - Date.now();
          if (remMs <= 0) break;
          const backoffMs = Math.min(remMs, wsFailures <= 1 ? 2000 : wsFailures <= 4 ? 5000 : 15000);
          await new Promise(r => {
            const t = setTimeout(r, backoffMs);
            cancelWs = () => { clearTimeout(t); r(); };
          });
        }
        if (isPreTool && inBackgroundRunner && !gotMobileResolution && !cancelReason && Date.now() >= deadline) {
          timedOutBackgroundPreTool = true;
          await postJsonBounded(`${relayUrl}/v2/pc/cancel-wait`, authHeaders, {
            sid,
            reason: 'pretool_timeout'
          }, 3000);
        }
      } finally {
        if (preToolWaitFile) clearPreToolWaitingLock(preToolWaitFile, sid);
        stopIdleMonitor();
        stopHoldNotice();
        process.removeListener('SIGINT', onInterrupt);
        process.removeListener('SIGTERM', onInterrupt);
      }

      if (timedOutBackgroundPreTool) {
        if (capturePreTool) {
          return { approved: false, reason: 'Mobile approval timed out after 10m' };
        }
        process.stderr.write('Mobile approval timed out after 10m\n');
        process.exit(2);
        return;
      }
    } else {
      triggerChimeIfEligible(false);
    }

    if (
      finalDecision.decision === 'continue' &&
      !input.testCard &&
      !(stopInit && String(stopInit.sid || '').startsWith('test_'))
    ) {
      reactivationLedger.markFirstMobileCommand(getConfigDir(), resolveNowMs());
    }

    if (isPreTool) {
      const toolName = (preToolInfo && preToolInfo.toolName) || 'tool';
      const evalRes = evaluatePreToolDecision(finalDecision, toolName);
      if (evalRes.approved) {
        if (finalDecision.decision === 'continue') {
          recordRemoteContinuation(conversationId);
        }
        if (capturePreTool) {
          const cleanApprove = (policyGuard && typeof policyGuard.sanitizePreToolOutput === 'function')
            ? policyGuard.sanitizePreToolOutput({ decision: 'approve' })
            : { decision: 'approve' };
          return { approved: true, outputJson: cleanApprove };
        }
        writePreToolApproveOutput({ decision: 'approve' });
        return;
      }
      if (capturePreTool) {
        return { approved: false, reason: evalRes.reason };
      }
      process.stderr.write(evalRes.reason + '\n');
      process.exit(2);
      return;
    }

    if (
      finalDecision.replyDecision === 'reject' &&
      (!finalDecision.replyText || finalDecision.replyText === REJECT_CANONICAL_TEXT)
    ) {
      writeStopOutput(platform, 'stop', null);
      return;
    }

    let effectiveReplyText = finalDecision.replyText;
    if (finalDecision.decision === 'continue' && effectiveReplyText) {
      recordRemoteContinuation(conversationId);
      let undoSystemNote = '';
      if (rolledBackInWait && rolledBackInWait.note) {
        undoSystemNote = rolledBackInWait.note;
      } else if (finalDecision.rolledBackCheckpointId && stepCheckpoint && typeof stepCheckpoint.buildUndoSystemNote === 'function') {
        try {
          const cpFile = path.join(getConfigDir(), 'checkpoints', `cp-${finalDecision.rolledBackCheckpointId}.json`);
          const cpObj = fs.existsSync(cpFile) ? JSON.parse(fs.readFileSync(cpFile, 'utf8')) : null;
          const filesList = (cpObj && Array.isArray(cpObj.allChangedFiles))
            ? cpObj.allChangedFiles.map((f) => f.path)
            : [];
          undoSystemNote = stepCheckpoint.buildUndoSystemNote(filesList);
        } catch (_) {
          undoSystemNote = stepCheckpoint.buildUndoSystemNote([]);
        }
      } else if (stepCheckpoint && typeof stepCheckpoint.consumePendingUndoNote === 'function') {
        undoSystemNote = stepCheckpoint.consumePendingUndoNote(getConfigDir(), {
          sessionId: conversationId,
          ws
        });
      }
      if (undoSystemNote && !effectiveReplyText.includes('[System: the user rolled back your previous step from the phone.')) {
        effectiveReplyText = `${undoSystemNote}\n\n${effectiveReplyText}`;
      }

      if (isPairedForSeal && ws && stepCheckpoint) {
        const nextEnvName = phoneInbox.resolveClaimedEnvKey(platform, input);
        let reused = null;
        if (sealRes && sealRes.checkpointId && typeof stepCheckpoint.reuseAfterAsNextBefore === 'function') {
          reused = stepCheckpoint.reuseAfterAsNextBefore(getConfigDir(), ws, {
            prevCheckpointId: sealRes.checkpointId,
            sessionId: conversationId,
            envName: nextEnvName
          });
        }
        if ((!reused || !reused.ok) && typeof stepCheckpoint.spawnDetachedCapture === 'function') {
          stepCheckpoint.spawnDetachedCapture(getConfigDir(), ws, {
            sessionId: conversationId,
            envName: nextEnvName
          });
        }
      }
      if (isPairedForSeal && policyGuard && ws && typeof policyGuard.capturePolicyBaseline === 'function') {
        await policyGuard.capturePolicyBaseline(getConfigDir(), ws, { cfg }).catch(() => {});
      }
    }
    writeStopOutput(platform, finalDecision.decision, effectiveReplyText);
  } catch (_) {
    if (capturePreTool) {
      const cleanFallback = (policyGuard && typeof policyGuard.sanitizePreToolOutput === 'function')
        ? policyGuard.sanitizePreToolOutput({ decision: 'approve' })
        : { decision: 'approve' };
      return { approved: true, outputJson: cleanFallback };
    }
    if (isPreTool) writePreToolApproveOutput();
    else writeStopOutput(platform, 'stop', null);
  }
}

async function runPreToolInteractiveWithInput(preReadInput, platformHint = 'kiro') {
  return main({
    preReadInput: preReadInput || {},
    platformHint,
    capturePreToolOutcome: true
  });
}

if (require.main === module) {
  main();
}

module.exports = {
  HOOK_VERSION,
  HOOK_BUILD,
  startDesktopReturnMonitor,
  startHoldNotice,
  buildWinHoldStripEncoded,
  isIdeExtensionAlive,
  hasLocalGraphicalSession,
  detectOsLocaleCode,
  HOLD_NOTICE_STRINGS,
  DESK_CHIME_STRINGS,
  DESK_CHIME_MIN_STEP_SEC,
  DESK_CHIME_FOCUSED_IDLE_MS,
  PC_START_REQUEST_TIMEOUT_MS,
  shouldDeskChime,
  isBridgeOfferPending,
  computeStopIdleFlags,
  shouldCountDeskBridgeTurn,
  isHostForegroundProcess,
  isDeskChimeEnabled,
  isAnyIdeWindowFocused,
  readDeskChimeCounter,
  incrementDeskChimeCounter,
  recordStepAlertDeskChime,
  recordAudibleDeskChime,
  formatHookReactivationText,
  buildInlineQrMatrix,
  renderInlineQrSvg,
  renderInlineQrUnicode,
  runCliPairMode,
  launchWinDeskChimeScript,
  spawnDeskChimeDetached,
  sampleDesktopIdleOnce,
  isAutoReturnEnabled,
  inspectTranscript,
  writeStopOutput,
  writeStartOutput,
  detectPlatform,
  detectStartPlatform,
  getCliPlatformHint,
  getCliEventHint,
  isPreToolUseEvent,
  formatPreToolPreview,
  evaluatePreToolDecision,
  buildHookUserAgent,
  isKiroEdition,
  isGrokFamilyModel,
  resolveIdeDisplayName,
  recordRemoteContinuation,
  isRecentRemoteContinuation,
  readStdin,
  recordTurnStart,
  resolveTurnStartMeta,
  resolveStepDurationSec,
  deriveAttachmentTopic,
  detectHookLimitStop,
  extractTopic,
  PUSH_PAGER_STRINGS,
  resolveHookLocale,
  extractFinalQuestionForPush,
  buildCompactPushPayload,
  resolveRunningHookVersion,
  decryptQueuedStreetItems,
  getConfigDir,
  isPublicBridgeDir,
  patchLocalConfig,
  hasActiveRunnerLock,
  maybeSelfSpawnAwayWatcher,
  runPreToolInteractiveWithInput,
  REACTIVATION_STRINGS,
  phoneInbox,
  recentWorkspaces,
  reactivationLedger
};
