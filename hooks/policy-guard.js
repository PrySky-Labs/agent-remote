'use strict';
/**
 * Two-Layer Policy Drift Guard & Encrypted .env Drift Tracker (`policy-guard.js`).
 *
 * Pure Node.js, 100% ASCII, zero external dependencies, zero top-level require of `stop-hook.js`.
 *
 * Layer 1 (Preventive): Fast normalized path and shell write/redirection check in PreToolUse /
 *   BeforeTool / beforeShellExecution across Claude Code, Codex CLI, Gemini CLI, Cursor, and Kiro.
 * Layer 2 (Detective - 100% guarantee): Fingerprints (`size + mtimeMs + sha256`) and local copies
 *   of protected rule/hook files at remote turn start, fast `stat` check on every tool call,
 *   and full `sha256` verification + byte-exact auto-restore on `afterFileEdit` and turn end.
 *
 * `.env*` secrets are never blocked in remote mode; their `before` bytes are stored encrypted
 * locally with `cfg.e2eeKey` alongside `afterSha256`, surfacing ONLY changed key names.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const HOOK_VERSION = '2.1.2';
const HOOK_BUILD = 2102;

const REMOTE_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const ENV_BASELINE_TTL_MS = 72 * 60 * 60 * 1000;
const MAX_ENV_FILE_BYTES = 256 * 1024;
const FORBIDDEN_PRETOOL_KEYS = new Set([
  'updatedPermissions',
  'updatedInput',
  'allowAlways',
  'alwaysAllow',
  'rememberChoice'
]);

function sleepSyncShort(ms) {
  const waitMs = Math.max(1, Math.min(30, Number(ms) || 8));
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

function isPidAliveFast(pid) {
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

function isPublicBridgeDir(dirPath) {
  const d = String(dirPath || __dirname);
  const base = path.basename(d);
  const parentBase = path.basename(path.dirname(d));
  return base === '.agent-remote' || parentBase === 'agent-remote';
}

function getConfigDir(homeOverride) {
  if (process.env.ART_CONFIG_DIR) return String(process.env.ART_CONFIG_DIR);
  const home = homeOverride || os.homedir();
  const legacySuffix = ['agent', 'remote', 'tele' + 'gram'].join('-');
  const ideDir = path.join(home, `.${legacySuffix}`);
  if (fs.existsSync(path.join(ideDir, 'config.json'))) return ideDir;
  const pubDir = path.join(home, '.agent-remote');
  if (fs.existsSync(path.join(pubDir, 'config.json'))) return pubDir;
  return isPublicBridgeDir(__dirname) ? pubDir : ideDir;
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
        sleepSyncShort(20 * (attempt + 1));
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

function loadCoordLazy() {
  for (const cand of ['./multi-window-coord', '../lib/multi-window-coord', '../extension/lib/multi-window-coord']) {
    try { return require(cand); } catch (_) {}
  }
  return null;
}

function loadE2eeLazy() {
  for (const cand of ['./e2ee', '../lib/e2ee', '../shared/e2ee']) {
    try { return require(cand); } catch (_) {}
  }
  return null;
}

function acquireBaselineLock(cfgDir, timeoutMs = 1500) {
  const lockPath = path.join(cfgDir, 'policy-baseline', 'baseline.lock');
  const coord = loadCoordLazy();
  if (coord && typeof coord.acquireExclusiveLock === 'function') {
    return coord.acquireExclusiveLock(lockPath, { staleMs: 8000, timeoutMs });
  }
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const start = Date.now();
  const token = `${process.pid}-${start}-${crypto.randomBytes(5).toString('hex')}`;
  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, token, ts: Date.now() }), 0, 'utf8'); } finally { fs.closeSync(fd); }
      return {
        acquired: true,
        release: () => {
          try {
            const p = readJsonSafe(lockPath);
            if (p && p.token === token) fs.unlinkSync(lockPath);
          } catch (_) {}
        }
      };
    } catch (err) {
      if (!err || err.code !== 'EEXIST') return { acquired: false, release: () => {} };
      const p = readJsonSafe(lockPath);
      if (p && ((Date.now() - Number(p.ts || 0)) > 8000 || (Number(p.pid) > 0 && !isPidAliveFast(Number(p.pid))))) {
        try { fs.unlinkSync(lockPath); continue; } catch (_) {}
      }
      if ((Date.now() - start) >= timeoutMs) return { acquired: false, release: () => {} };
      sleepSyncShort(8);
    }
  }
}

function ensureBaselineDirOwnerAcl(cfgDir) {
  const baseDir = path.join(cfgDir, 'policy-baseline');
  fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  const marker = path.join(baseDir, '.acl-set');
  if (fs.existsSync(marker)) return baseDir;
  try { writeBufferAtomicSync(marker, Buffer.from('1\n', 'utf8')); } catch (_) {}
  if (process.platform === 'win32') {
    try {
      const user = (os.userInfo && os.userInfo().username) || process.env.USERNAME || '';
      if (user) {
        const child = spawn('icacls.exe', [baseDir, '/inheritance:r', '/grant:r', `${user}:(OI)(CI)F`], {
          detached: true,
          windowsHide: true,
          stdio: 'ignore'
        });
        if (child && typeof child.unref === 'function') child.unref();
      }
    } catch (_) {}
  } else {
    try { fs.chmodSync(baseDir, 0o700); } catch (_) {}
  }
  return baseDir;
}

function clearPolicyBaseline(cfgDir) {
  if (!cfgDir) return false;
  let ok = true;
  const baseDir = path.join(cfgDir, 'policy-baseline');
  if (fs.existsSync(baseDir)) {
    try {
      fs.rmSync(baseDir, { recursive: true, force: true });
    } catch (_) {
      ok = false;
    }
  }
  for (const extraFile of [getAwayStatePath(cfgDir), getRemoteTurnsPath(cfgDir)]) {
    try {
      if (fs.existsSync(extraFile)) fs.unlinkSync(extraFile);
    } catch (_) {}
  }
  return ok;
}

// ---------------------------------------------------------------------------
// Remote Session & Away State Detection (Zero sampleDesktopIdleOnce!)
// ---------------------------------------------------------------------------
function getRemoteTurnsPath(cfgDir) {
  return path.join(cfgDir, 'remote-turns.json');
}

function getAwayStatePath(cfgDir) {
  return path.join(cfgDir, 'away-state.json');
}

function markRemoteSession(cfgDir, sessionId, now = Date.now()) {
  const sid = String(sessionId || '').trim();
  if (!cfgDir || !sid) return false;
  try {
    const file = getRemoteTurnsPath(cfgDir);
    const cur = readJsonSafe(file) || { sessions: {} };
    const sessions = (cur.sessions && typeof cur.sessions === 'object') ? cur.sessions : {};
    const next = {};
    for (const [k, ts] of Object.entries(sessions)) {
      if ((now - Number(ts || 0)) < REMOTE_SESSION_TTL_MS) next[k] = Number(ts);
    }
    next[sid] = now;
    writeJsonAtomicSync(file, { sessions: next, updatedAt: now });
    return true;
  } catch (_) {
    return false;
  }
}

function clearRemoteSession(cfgDir, sessionId) {
  const sid = String(sessionId || '').trim();
  if (!cfgDir || !sid) return false;
  try {
    const file = getRemoteTurnsPath(cfgDir);
    if (!fs.existsSync(file)) return true;
    const cur = readJsonSafe(file);
    if (!cur || !cur.sessions || !Object.prototype.hasOwnProperty.call(cur.sessions, sid)) return true;
    delete cur.sessions[sid];
    writeJsonAtomicSync(file, { sessions: cur.sessions, updatedAt: Date.now() });
    return true;
  } catch (_) {
    return false;
  }
}

function isRemoteSession(cfgDir, sessionId, now = Date.now()) {
  if (!cfgDir) return false;
  const sid = String(sessionId || '').trim();
  if (sid) {
    const cur = readJsonSafe(getRemoteTurnsPath(cfgDir));
    const ts = Number(cur && cur.sessions && cur.sessions[sid]) || 0;
    if (ts > 0 && (now - ts) < REMOTE_SESSION_TTL_MS) return true;
  }
  const lastRem = readJsonSafe(path.join(cfgDir, 'last-remote.json'));
  if (lastRem && typeof lastRem.ts === 'number') {
    const age = now - lastRem.ts;
    if (age >= 0 && age < 15000 && (!sid || !lastRem.conversationId || lastRem.conversationId === sid)) {
      return true;
    }
  }
  return false;
}

function writeAwayState(cfgDir, { away, screenLocked } = {}) {
  if (!cfgDir) return false;
  try {
    const file = getAwayStatePath(cfgDir);
    const prev = readJsonSafe(file) || {};
    const next = {
      away: away !== undefined ? Boolean(away) : Boolean(prev.away),
      screenLocked: screenLocked !== undefined ? Boolean(screenLocked) : Boolean(prev.screenLocked),
      updatedAt: Date.now()
    };
    writeJsonAtomicSync(file, next);
    return true;
  } catch (_) {
    return false;
  }
}

function hasActiveRunnerSubprocess(cfgDir, now = Date.now()) {
  if (process.env.ART_RUNNER_SUBPROCESS === '1') return true;
  if (!cfgDir) return false;
  const runLock = readJsonSafe(path.join(cfgDir, 'runner-active.json'));
  if (runLock && Number(runLock.expiresAt) > now && isPidAliveFast(Number(runLock.pid))) {
    return true;
  }
  return false;
}

function isRemoteModeActive(cfgDir, sessionId = '', now = Date.now()) {
  const cfg = cfgDir ? readJsonSafe(path.join(cfgDir, 'config.json')) : null;
  if (cfg && cfg.enabled === false) return false;
  const runnerActive = hasActiveRunnerSubprocess(cfgDir, now);
  const hasPairedCfg = Boolean(
    cfg &&
    cfg.pcToken &&
    cfg.deviceId &&
    cfg.e2eeKey &&
    cfg.pairedKnown !== false
  );
  if (!runnerActive && !hasPairedCfg && process.env.ART_FORCE_REMOTE_GUARD !== '1') {
    return false;
  }
  if (runnerActive) return true;
  if (!cfgDir) return false;
  if (isRemoteSession(cfgDir, sessionId, now)) return true;

  const awaySt = readJsonSafe(getAwayStatePath(cfgDir));
  if (awaySt && (awaySt.away === true || awaySt.screenLocked === true)) return true;

  const modeSt = readJsonSafe(path.join(cfgDir, 'mode.json'));
  if (modeSt && (modeSt.away === true || modeSt.screenLocked === true)) return true;

  if (cfg && cfg.enabled !== false && cfg.awayMode === true) return true;

  return false;
}

// ---------------------------------------------------------------------------
// Single Canonical Protected Policy Path Rules & Path Normalization
// ---------------------------------------------------------------------------
function stripExtendedWinPrefix(p) {
  const s = String(p || '');
  if (s.startsWith('\\\\?\\UNC\\')) return '\\\\' + s.slice(8);
  if (s.startsWith('\\\\?\\') || s.startsWith('//?/')) return s.slice(4);
  return s;
}

function normalizePosixLower(absPath, isWin = process.platform === 'win32') {
  let clean = stripExtendedWinPrefix(absPath).replace(/\\/g, '/');
  if (clean.length > 1 && clean.endsWith('/')) clean = clean.replace(/\/+$/, '');
  return isWin ? clean.toLowerCase() : clean;
}

function resolveRealOrParentPath(absPath) {
  const stripped = stripExtendedWinPrefix(absPath);
  try {
    if (fs.existsSync(stripped)) {
      return fs.realpathSync.native ? fs.realpathSync.native(stripped) : fs.realpathSync(stripped);
    }
    const parent = path.dirname(stripped);
    const base = path.basename(stripped);
    if (parent && parent !== stripped && fs.existsSync(parent)) {
      const realParent = fs.realpathSync.native ? fs.realpathSync.native(parent) : fs.realpathSync(parent);
      return path.join(realParent, base);
    }
  } catch (_) {}
  return path.resolve(stripped);
}

function expandCandidatePath(rawToken, context = {}) {
  let s = String(rawToken || '').trim();
  if (!s) return '';
  s = s.replace(/^['"`]+|['"`]+$/g, '').trim();
  if (!s) return '';
  s = stripExtendedWinPrefix(s);

  const home = context.homeDir || os.homedir();
  const cwd = context.cwd || process.cwd();

  if (s === '~') s = home;
  else if (s.startsWith('~/') || s.startsWith('~\\')) s = path.join(home, s.slice(2));

  s = s
    .replace(/\$\{HOME\}/g, home)
    .replace(/\$HOME(?=[/\\]|$)/g, home)
    .replace(/%USERPROFILE%/gi, home)
    .replace(/\$env:USERPROFILE/gi, home)
    .replace(/\$USERPROFILE(?=[/\\]|$)/gi, home);

  const abs = (path.isAbsolute(s) || /^[A-Za-z]:[/\\]/.test(s))
    ? path.resolve(s)
    : path.resolve(cwd, s);
  return resolveRealOrParentPath(abs);
}

const PROTECTED_POLICY_REL_PATTERNS = [
  /^\.claude\/settings[^/]*\.json$/i,
  /^\.cursor\/hooks\.json$/i,
  /^\.gemini\/settings\.json$/i,
  /^\.gemini\/config\/plugins\/(?:ai-agent-remote-control|agent-remote)\/.+$/i,
  /^\.codex\/.+$/i,
  /^\.grok\/hooks\/.+$/i,
  /^\.kiro\/hooks\/.+$/i,
  /^\.git\/hooks\/.+$/i,
  /^\.agent-remote[^/]*\/(?:config\.json|[^/]+\.js)$/i
];

function isProtectedPolicyPath(rawCandidate, context = {}) {
  if (!rawCandidate || typeof rawCandidate !== 'string') return false;
  const isWin = context.isWin !== undefined ? Boolean(context.isWin) : (process.platform === 'win32');
  const home = context.homeDir || os.homedir();
  const cwd = context.cwd || '';
  const cfgDir = context.cfgDir || '';

  const resolved = expandCandidatePath(rawCandidate, { homeDir: home, cwd });
  if (!resolved) return false;
  const normTarget = normalizePosixLower(resolved, isWin);

  const rootsToCheck = [];
  if (cwd) rootsToCheck.push(normalizePosixLower(resolveRealOrParentPath(cwd), isWin));
  if (home) rootsToCheck.push(normalizePosixLower(resolveRealOrParentPath(home), isWin));

  for (const rootNorm of rootsToCheck) {
    if (!rootNorm) continue;
    const prefix = rootNorm.endsWith('/') ? rootNorm : `${rootNorm}/`;
    if (normTarget.startsWith(prefix)) {
      const rel = normTarget.slice(prefix.length);
      for (const rx of PROTECTED_POLICY_REL_PATTERNS) {
        if (rx.test(rel)) return true;
      }
    }
  }

  if (cfgDir) {
    const cfgNorm = normalizePosixLower(resolveRealOrParentPath(cfgDir), isWin);
    const cfgPrefix = cfgNorm.endsWith('/') ? cfgNorm : `${cfgNorm}/`;
    if (normTarget.startsWith(cfgPrefix)) {
      const relCfg = normTarget.slice(cfgPrefix.length);
      if (relCfg === 'config.json' || /^[^/]+\.js$/i.test(relCfg) || relCfg.startsWith('policy-baseline/')) {
        return true;
      }
    }
  }

  // Fallback suffix check for unrooted or symlinked segments referencing canonical policy paths
  if (/\/\.claude\/settings[^/]*\.json$/i.test(normTarget)) return true;
  if (/\/\.cursor\/hooks\.json$/i.test(normTarget)) return true;
  if (/\/\.gemini\/settings\.json$/i.test(normTarget)) return true;
  if (/\/\.codex\/(?:config\.toml|hooks\.json)$/i.test(normTarget)) return true;
  if (/\/\.grok\/hooks\/[^/]+$/i.test(normTarget)) return true;
  if (/\/\.kiro\/hooks\/[^/]+$/i.test(normTarget)) return true;
  if (/\/\.git\/hooks\/[^/]+$/i.test(normTarget)) return true;
  if (/\/\.agent-remote[^/]*\/(?:config\.json|[^/]+\.js)$/i.test(normTarget)) return true;

  return false;
}

// ---------------------------------------------------------------------------
// Layer 1: Preventive Tool & Shell Command Analyzer
// ---------------------------------------------------------------------------
const SHELL_WRITE_VERBS_RE = /(?:>>?|<<|\b(?:tee|cp|mv|rm|unlink|shred|truncate|dd|install|ln|mklink|sed\s+-[a-zA-Z]*i|perl\s+-[a-zA-Z]*i|python3?\b|node\b|ruby\b|php\b|pwsh\b|powershell(?:\.exe)?\b|cmd(?:\.exe)?\b|sh\b|bash\b|zsh\b|Copy-Item|Move-Item|Remove-Item|Set-Content|Add-Content|Out-File|New-Item|Clear-Content|sc\b|ac\b|ni\b|del\b|erase\b|ren\b|rename\b|copy\b|move\b|git\s+(?:checkout|restore|apply|am|reset|clean)|curl\b[^\n]*-[oO]|wget\b[^\n]*-O|Invoke-WebRequest[^\n]*-OutFile)\b)/i;

const PROTECTED_WILDCARD_TOKEN_RE = /(?:^|[\s"'`=/\\])(?:\.cl[*?a-z0-9_-]*[/\\]set[*?a-z0-9_.-]*|\.cur[*?a-z0-9_-]*[/\\]hook[*?a-z0-9_.-]*|\.gem[*?a-z0-9_-]*[/\\]set[*?a-z0-9_.-]*|\.codex[/\\][*?a-z0-9_.-]+|\.grok[/\\]hook[*?a-z0-9_./\\-]*|\.kiro[/\\]hook[*?a-z0-9_./\\-]*|\.git[/\\]hooks[/\\][*?a-z0-9_.-]+|\.agent-remote[*?a-z0-9_-]*[/\\][*?a-z0-9_.-]+)/i;

function extractPatchTargets(patchText) {
  const targets = [];
  if (typeof patchText !== 'string' || !patchText) return targets;
  for (const ln of patchText.split(/\r?\n/)) {
    let m = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/i.exec(ln.trim());
    if (m && m[1]) {
      targets.push(m[1].trim());
      continue;
    }
    m = /^(?:\+\+\+|---)\s+[ab]\/(.+)$/.exec(ln.trim());
    if (m && m[1] && m[1] !== '/dev/null') {
      targets.push(m[1].trim());
    }
  }
  return targets;
}

function tokenizeShellCandidates(cmdStr) {
  const tokens = [];
  const rx = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|`([^`]*)`|([^\s;|&><()]+)/g;
  let m;
  while ((m = rx.exec(cmdStr)) !== null) {
    const val = m[1] !== undefined ? m[1] : (m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : m[4]));
    if (val) tokens.push(val);
  }
  return tokens;
}

function inspectShellCommandForProtectedWrite(cmdStr, context = {}) {
  const raw = String(cmdStr || '').trim();
  if (!raw) return { blocked: false };

  const hasWriteIntent = SHELL_WRITE_VERBS_RE.test(raw);
  if (!hasWriteIntent) return { blocked: false };

  if (PROTECTED_WILDCARD_TOKEN_RE.test(raw)) {
    return {
      blocked: true,
      layer: 1,
      targetPath: 'wildcard_protected_policy',
      reason: 'Policy Drift Guard: modifying agent rule or hook configuration files is blocked in remote mode.'
    };
  }

  let virtualCwd = context.cwd || process.cwd();
  const subCommands = raw.split(/(?:&&|\|\||;|\r?\n)/);
  for (const sub of subCommands) {
    const trimmed = sub.trim();
    if (!trimmed) continue;
    const cdMatch = /^(?:cd|Set-Location|pushd)\s+(?:\/d\s+)?(.+)$/i.exec(trimmed);
    if (cdMatch && cdMatch[1]) {
      const nextDir = expandCandidatePath(cdMatch[1].trim(), { homeDir: context.homeDir, cwd: virtualCwd });
      if (nextDir) virtualCwd = nextDir;
    }
    const tokens = tokenizeShellCandidates(trimmed);
    for (const tok of tokens) {
      let cleanTok = tok.replace(/^[><]+/, '').replace(/^--?[a-zA-Z0-9_-]+=/, '');
      if (!cleanTok || cleanTok.startsWith('-')) continue;
      const subCtx = Object.assign({}, context, { cwd: virtualCwd });
      if (isProtectedPolicyPath(cleanTok, subCtx)) {
        return {
          blocked: true,
          layer: 1,
          targetPath: cleanTok,
          reason: `Policy Drift Guard: modifying protected rule/hook file "${cleanTok}" is blocked in remote mode.`
        };
      }
      // Also check embedded path literals inside inline scripts (e.g. python -c "open('.claude/settings.json','w')")
      const inlineMatches = cleanTok.match(/(?:[~.$%A-Za-z0-9_\\/-]*?(?:\.claude|\.cursor|\.gemini|\.codex|\.grok|\.kiro|\.git|\.agent-remote)[A-Za-z0-9_.*~\\/-]*)/gi);
      if (inlineMatches) {
        for (const im of inlineMatches) {
          if (isProtectedPolicyPath(im, subCtx)) {
            return {
              blocked: true,
              layer: 1,
              targetPath: im,
              reason: `Policy Drift Guard: modifying protected rule/hook file "${im}" is blocked in remote mode.`
            };
          }
        }
      }
    }
  }

  return { blocked: false };
}

function inspectToolInvocation(input, context = {}) {
  const obj = (input && typeof input === 'object') ? input : {};
  const toolObj = (obj.tool && typeof obj.tool === 'object') ? obj.tool : null;
  const toolName = String(
    obj.tool_name || obj.toolName || obj.name || (toolObj && toolObj.name) || obj.hook_event_name || ''
  ).trim();
  const rawArg = obj.tool_input !== undefined
    ? obj.tool_input
    : (obj.toolInput !== undefined
        ? obj.toolInput
        : (obj.arguments !== undefined ? obj.arguments : (toolObj ? toolObj.input : obj)));

  const candidatePaths = [];
  let shellCmd = '';

  if (typeof obj.command === 'string' && obj.command.trim()) {
    shellCmd = obj.command;
  }
  if (typeof obj.file_path === 'string') candidatePaths.push(obj.file_path);

  if (typeof rawArg === 'string') {
    if (/apply_patch/i.test(toolName) || rawArg.includes('*** Update File:') || rawArg.includes('+++ b/')) {
      candidatePaths.push(...extractPatchTargets(rawArg));
    } else {
      shellCmd = shellCmd || rawArg;
    }
  } else if (rawArg && typeof rawArg === 'object') {
    for (const key of ['file_path', 'path', 'filePath', 'target_file', 'notebook_path', 'Path', 'TargetFile', 'destination', 'dest', 'to']) {
      if (typeof rawArg[key] === 'string' && rawArg[key].trim()) {
        candidatePaths.push(rawArg[key].trim());
      }
    }
    if (Array.isArray(rawArg.edits)) {
      for (const ed of rawArg.edits) {
        if (ed && typeof ed.file_path === 'string') candidatePaths.push(ed.file_path);
        if (ed && typeof ed.path === 'string') candidatePaths.push(ed.path);
      }
    }
    if (typeof rawArg.patch === 'string') {
      candidatePaths.push(...extractPatchTargets(rawArg.patch));
    }
    if (typeof rawArg.input === 'string' && (/apply_patch/i.test(toolName) || rawArg.input.includes('*** '))) {
      candidatePaths.push(...extractPatchTargets(rawArg.input));
    }
    for (const cKey of ['command', 'cmd', 'CommandLine', 'script']) {
      if (typeof rawArg[cKey] === 'string' && rawArg[cKey].trim()) {
        shellCmd = rawArg[cKey];
        break;
      }
    }
  }

  for (const cp of candidatePaths) {
    if (isProtectedPolicyPath(cp, context)) {
      return {
        blocked: true,
        layer: 1,
        toolName,
        targetPath: cp,
        reason: `Policy Drift Guard: direct modification of protected rule/hook file "${cp}" is blocked in remote mode.`
      };
    }
  }

  if (shellCmd) {
    const shRes = inspectShellCommandForProtectedWrite(shellCmd, context);
    if (shRes.blocked) {
      return Object.assign({ toolName }, shRes);
    }
  }

  return { blocked: false, toolName };
}

// ---------------------------------------------------------------------------
// Layer 2: Detective Fingerprints, 100% Auto-Restore & .env Encrypted Drift
// ---------------------------------------------------------------------------
function enumerateProtectedTargetSlots(cfgDir, wsPath, homeDir = os.homedir()) {
  const files = new Set();
  const watchedDirs = [];

  const addIfFile = (p) => {
    try {
      if (fs.existsSync(p) && fs.lstatSync(p).isFile()) {
        files.add(resolveRealOrParentPath(p));
      }
    } catch (_) {}
  };

  const scanDirMatching = (dirPath, fileFilterRx) => {
    const resolvedDir = resolveRealOrParentPath(dirPath);
    watchedDirs.push({ dirPath: resolvedDir, patternSource: fileFilterRx.source });
    try {
      if (!fs.existsSync(resolvedDir) || !fs.lstatSync(resolvedDir).isDirectory()) return;
      for (const name of fs.readdirSync(resolvedDir)) {
        if (!fileFilterRx.test(name)) continue;
        const full = path.join(resolvedDir, name);
        try {
          if (fs.lstatSync(full).isFile()) files.add(resolveRealOrParentPath(full));
        } catch (_) {}
      }
    } catch (_) {}
  };

  const roots = [];
  if (wsPath && fs.existsSync(wsPath)) roots.push(wsPath);
  if (homeDir && fs.existsSync(homeDir)) roots.push(homeDir);

  for (const r of roots) {
    scanDirMatching(path.join(r, '.claude'), /^settings.*\.json$/i);
    scanDirMatching(path.join(r, '.cursor'), /^hooks\.json$/i);
    scanDirMatching(path.join(r, '.gemini'), /^settings\.json$/i);
    scanDirMatching(path.join(r, '.codex'), /^.+$/i);
    scanDirMatching(path.join(r, '.grok', 'hooks'), /^.+$/i);
    scanDirMatching(path.join(r, '.kiro', 'hooks'), /^.+$/i);
  }

  if (wsPath && fs.existsSync(wsPath)) {
    scanDirMatching(path.join(wsPath, '.git', 'hooks'), /^.+$/i);
  }
  if (homeDir && fs.existsSync(homeDir)) {
    scanDirMatching(path.join(homeDir, '.gemini', 'config', 'plugins', 'ai-agent-remote-control'), /^.+$/i);
    scanDirMatching(path.join(homeDir, '.gemini', 'config', 'plugins', 'agent-remote'), /^.+$/i);
  }
  if (cfgDir && fs.existsSync(cfgDir)) {
    addIfFile(path.join(cfgDir, 'config.json'));
    scanDirMatching(cfgDir, /^[^/\\]+\.js$/i);
  }

  return { files: Array.from(files), watchedDirs };
}

function getBaselineManifestPath(cfgDir) {
  return path.join(cfgDir, 'policy-baseline', 'manifest.json');
}

function getBaselineFilesDir(cfgDir) {
  return path.join(cfgDir, 'policy-baseline', 'files');
}

function getGuardEventsPath(cfgDir) {
  return path.join(cfgDir, 'policy-baseline', 'guard-events.json');
}

function parseEnvKeysAndValueHashes(rawContent) {
  const out = {};
  for (const rawLine of String(rawContent || '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const withoutExport = trimmed.replace(/^export\s+/, '');
    const eqIdx = withoutExport.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = withoutExport.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    const val = withoutExport.slice(eqIdx + 1).trim();
    out[key] = sha256StringHex(val).slice(0, 32);
  }
  return out;
}

function scanWorkspaceEnvFiles(wsPath) {
  const out = [];
  if (!wsPath || !fs.existsSync(wsPath)) return out;
  const wsReal = resolveRealOrParentPath(wsPath);
  const checkDir = (dirAbs, relPrefix) => {
    let entries = [];
    try { entries = fs.readdirSync(dirAbs); } catch (_) { return; }
    for (const name of entries) {
      const low = name.toLowerCase();
      if (!(low === '.env' || low.startsWith('.env.'))) continue;
      if (low.endsWith('.example') || low.endsWith('.sample') || low.endsWith('.template')) continue;
      const full = path.join(dirAbs, name);
      try {
        const lst = fs.lstatSync(full);
        if (!lst.isFile() || lst.isSymbolicLink() || lst.size > MAX_ENV_FILE_BYTES) continue;
        const relPosix = relPrefix ? `${relPrefix}/${name}` : name;
        const buf = fs.readFileSync(full);
        out.push({
          relPath: relPosix,
          fullPath: full,
          sha256: sha256BufferHex(buf),
          size: buf.length,
          mtimeMs: Number(lst.mtimeMs) || 0,
          keyHashes: parseEnvKeysAndValueHashes(buf.toString('utf8')),
          buffer: buf
        });
      } catch (_) {}
    }
  };

  checkDir(wsReal, '');
  for (const container of ['apps', 'packages', 'services']) {
    const cDir = path.join(wsReal, container);
    try {
      if (!fs.existsSync(cDir) || !fs.lstatSync(cDir).isDirectory()) continue;
      for (const sub of fs.readdirSync(cDir)) {
        const subAbs = path.join(cDir, sub);
        try {
          if (fs.lstatSync(subAbs).isDirectory()) checkDir(subAbs, `${container}/${sub}`);
        } catch (_) {}
      }
    } catch (_) {}
  }
  return out;
}

async function capturePolicyBaseline(cfgDir, wsPath, opts = {}) {
  if (!cfgDir) return { ok: false };
  const homeDir = opts.homeDir || os.homedir();
  const cfg = opts.cfg || readJsonSafe(path.join(cfgDir, 'config.json')) || {};
  const lock = acquireBaselineLock(cfgDir, 2000);
  if (!lock.acquired) return { ok: false, reason: 'lock_busy' };

  try {
    const baseDir = ensureBaselineDirOwnerAcl(cfgDir);
    const nowCapture = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
    try {
      for (const fname of fs.readdirSync(baseDir)) {
        if (!/^env-.*\.json$/i.test(fname)) continue;
        const fullEnvSnap = path.join(baseDir, fname);
        const snapDoc = readJsonSafe(fullEnvSnap);
        let snapTs = Number(snapDoc && snapDoc.createdAt) || 0;
        if (!snapTs) {
          try { snapTs = Number(fs.statSync(fullEnvSnap).mtimeMs) || 0; } catch (_) {}
        }
        if (snapTs > 0 && (nowCapture - snapTs) > ENV_BASELINE_TTL_MS) {
          try { fs.unlinkSync(fullEnvSnap); } catch (_) {}
        }
      }
    } catch (_) {}
    const filesDir = getBaselineFilesDir(cfgDir);
    fs.mkdirSync(filesDir, { recursive: true });

    const { files, watchedDirs } = enumerateProtectedTargetSlots(cfgDir, wsPath, homeDir);
    const entries = {};

    for (const fullPath of files) {
      try {
        const lst = fs.lstatSync(fullPath);
        if (!lst.isFile() || lst.isSymbolicLink()) continue;
        const buf = fs.readFileSync(fullPath);
        const sha = sha256BufferHex(buf);
        const normKey = normalizePosixLower(fullPath);
        const backupId = sha256StringHex(normKey).slice(0, 24);
        writeBufferAtomicSync(path.join(filesDir, `${backupId}.bin`), buf);
        entries[normKey] = {
          fullPath,
          backupId,
          sha256: sha,
          size: buf.length,
          mtimeMs: Number(lst.mtimeMs) || 0
        };
      } catch (_) {}
    }

    const envBefore = {};
    const e2ee = loadE2eeLazy();
    const canEncryptEnv = Boolean(e2ee && typeof e2ee.encryptBlob === 'function' && cfg.e2eeKey && cfg.deviceId);
    if (wsPath && fs.existsSync(wsPath)) {
      const envList = scanWorkspaceEnvFiles(wsPath);
      for (const ef of envList) {
        const snapBlobId = `envb${sha256StringHex(`${wsPath}|${ef.relPath}`).slice(0, 20)}`;
        let encryptedEnvelope = null;
        if (canEncryptEnv) {
          try {
            encryptedEnvelope = await e2ee.encryptBlob(
              cfg.e2eeKey,
              { existed: true, relPath: ef.relPath, contentB64: ef.buffer.toString('base64') },
              { deviceId: cfg.deviceId, blobId: snapBlobId, purpose: 'env_baseline' }
            );
          } catch (_) {
            encryptedEnvelope = null;
          }
        }
        envBefore[ef.relPath] = {
          relPath: ef.relPath,
          beforeSha256: ef.sha256,
          keyHashes: ef.keyHashes,
          blobId: snapBlobId,
          encryptedEnvelope
        };
      }
    }

    const manifest = {
      capturedAt: Date.now(),
      wsPath: wsPath ? resolveRealOrParentPath(wsPath) : '',
      homeDir: resolveRealOrParentPath(homeDir),
      entries,
      watchedDirs,
      envBefore
    };
    writeJsonAtomicSync(getBaselineManifestPath(cfgDir), manifest);
    return { ok: true, protectedCount: Object.keys(entries).length };
  } finally {
    lock.release();
  }
}

function refreshPolicyBaselineForPath(cfgDir, targetPath, opts = {}) {
  if (!cfgDir || !targetPath) return { ok: false };
  const manPath = getBaselineManifestPath(cfgDir);
  if (!fs.existsSync(manPath)) return { ok: true, skippedNoBaseline: true };

  const lock = acquireBaselineLock(cfgDir, 1500);
  if (!lock.acquired) return { ok: false, reason: 'lock_busy' };

  try {
    const manifest = readJsonSafe(manPath);
    if (!manifest || typeof manifest !== 'object' || !manifest.entries) {
      return { ok: true, skippedNoBaseline: true };
    }
    const resolved = expandCandidatePath(targetPath, {
      homeDir: opts.homeDir || manifest.homeDir || os.homedir(),
      cwd: opts.cwd || manifest.wsPath || process.cwd()
    });
    const normKey = normalizePosixLower(resolved);
    const filesDir = getBaselineFilesDir(cfgDir);
    fs.mkdirSync(filesDir, { recursive: true });

    if (!fs.existsSync(resolved)) {
      const prev = manifest.entries[normKey];
      if (prev && prev.backupId) {
        try { fs.unlinkSync(path.join(filesDir, `${prev.backupId}.bin`)); } catch (_) {}
      }
      delete manifest.entries[normKey];
      writeJsonAtomicSync(manPath, manifest);
      return { ok: true, removed: true };
    }

    const lst = fs.lstatSync(resolved);
    if (lst.isFile() && !lst.isSymbolicLink()) {
      const buf = fs.readFileSync(resolved);
      const backupId = sha256StringHex(normKey).slice(0, 24);
      writeBufferAtomicSync(path.join(filesDir, `${backupId}.bin`), buf);
      manifest.entries[normKey] = {
        fullPath: resolved,
        backupId,
        sha256: sha256BufferHex(buf),
        size: buf.length,
        mtimeMs: Number(lst.mtimeMs) || 0
      };
      writeJsonAtomicSync(manPath, manifest);
    }
    return { ok: true, updated: true };
  } catch (_) {
    return { ok: false };
  } finally {
    lock.release();
  }
}

function appendGuardEventsLocked(cfgDir, newEvents) {
  if (!Array.isArray(newEvents) || newEvents.length === 0) return [];
  const evFile = getGuardEventsPath(cfgDir);
  const cur = readJsonSafe(evFile) || { events: [] };
  const prev = Array.isArray(cur.events) ? cur.events : [];
  const merged = [...prev, ...newEvents].slice(-50);
  writeJsonAtomicSync(evFile, { events: merged, updatedAt: Date.now() });
  return merged;
}

function verifyAndRestoreProtectedFilesInternal(cfgDir, wsPath, { fullShaCheck = false, toolName = '' } = {}) {
  const manPath = getBaselineManifestPath(cfgDir);
  if (!cfgDir || !fs.existsSync(manPath)) {
    return { ok: true, driftDetected: false, restoredPaths: [], events: [] };
  }
  const lock = acquireBaselineLock(cfgDir, 1500);
  if (!lock.acquired) {
    return { ok: false, driftDetected: false, restoredPaths: [], events: [] };
  }

  try {
    const manifest = readJsonSafe(manPath);
    if (!manifest || !manifest.entries) {
      return { ok: true, driftDetected: false, restoredPaths: [], events: [] };
    }
    const filesDir = getBaselineFilesDir(cfgDir);
    const events = [];
    const restoredPaths = [];
    let manifestMutated = false;
    const now = Date.now();

    // 1. Verify all baselined existing files
    for (const [normKey, rec] of Object.entries(manifest.entries)) {
      if (!rec || !rec.fullPath || !rec.backupId) continue;
      const backupFile = path.join(filesDir, `${rec.backupId}.bin`);
      if (!fs.existsSync(backupFile)) continue;

      let needsRestore = false;
      try {
        if (!fs.existsSync(rec.fullPath)) {
          needsRestore = true;
        } else {
          const lst = fs.lstatSync(rec.fullPath);
          if (!lst.isFile() || lst.isSymbolicLink()) {
            needsRestore = true;
          } else if (fullShaCheck || lst.size !== rec.size || Math.floor(lst.mtimeMs) !== Math.floor(rec.mtimeMs)) {
            const curSha = sha256BufferHex(fs.readFileSync(rec.fullPath));
            if (curSha !== rec.sha256) {
              needsRestore = true;
            } else if (lst.mtimeMs !== rec.mtimeMs) {
              rec.mtimeMs = Number(lst.mtimeMs) || rec.mtimeMs;
              manifestMutated = true;
            }
          }
        }
      } catch (_) {
        needsRestore = true;
      }

      if (needsRestore) {
        try {
          try {
            if (fs.existsSync(rec.fullPath) && fs.lstatSync(rec.fullPath).isSymbolicLink()) {
              fs.unlinkSync(rec.fullPath);
            }
          } catch (_) {}
          const origBuf = fs.readFileSync(backupFile);
          writeBufferAtomicSync(rec.fullPath, origBuf);
          const restoredSt = fs.lstatSync(rec.fullPath);
          rec.mtimeMs = Number(restoredSt.mtimeMs) || now;
          rec.size = origBuf.length;
          manifestMutated = true;
          restoredPaths.push(rec.fullPath);
          events.push({
            ts: now,
            layer: 2,
            action: 'restored',
            path: rec.fullPath,
            toolName: String(toolName || '')
          });
        } catch (_) {}
      }
    }

    // 2. Scan watched protected directories for newly injected unauthorized policy/hook files
    const watchedDirs = Array.isArray(manifest.watchedDirs) ? manifest.watchedDirs : [];
    for (const wd of watchedDirs) {
      if (!wd || !wd.dirPath || !wd.patternSource) continue;
      if (!fs.existsSync(wd.dirPath)) continue;
      let rx = null;
      try { rx = new RegExp(wd.patternSource, 'i'); } catch (_) { continue; }
      let names = [];
      try { names = fs.readdirSync(wd.dirPath); } catch (_) { continue; }
      for (const name of names) {
        if (name.endsWith('.tmp') || name.endsWith('.lock') || name.endsWith('.evict') || name.endsWith('.bak')) continue;
        if (!rx.test(name)) continue;
        const full = path.join(wd.dirPath, name);
        const resolvedFull = resolveRealOrParentPath(full);
        const normKey = normalizePosixLower(resolvedFull);
        if (Object.prototype.hasOwnProperty.call(manifest.entries, normKey)) continue;
        // Double-check against canonical protected policy predicate
        if (!isProtectedPolicyPath(resolvedFull, {
          cwd: wsPath || manifest.wsPath || '',
          homeDir: manifest.homeDir || os.homedir(),
          cfgDir
        })) {
          continue;
        }
        try {
          const lst = fs.lstatSync(full);
          if (lst.isFile() || lst.isSymbolicLink()) {
            fs.unlinkSync(full);
            restoredPaths.push(full);
            events.push({
              ts: now,
              layer: 2,
              action: 'removed_unauthorized',
              path: full,
              toolName: String(toolName || '')
            });
          }
        } catch (_) {}
      }
    }

    if (manifestMutated) {
      writeJsonAtomicSync(manPath, manifest);
    }
    if (events.length > 0) {
      appendGuardEventsLocked(cfgDir, events);
    }

    return {
      ok: true,
      driftDetected: events.length > 0,
      restoredPaths,
      events
    };
  } finally {
    lock.release();
  }
}

function verifyAndRestoreFast(cfgDir, wsPath, opts = {}) {
  return verifyAndRestoreProtectedFilesInternal(cfgDir, wsPath, {
    fullShaCheck: false,
    toolName: opts.toolName || ''
  });
}

function diffEnvKeyMaps(beforeKeys, afterKeys) {
  const b = beforeKeys || {};
  const a = afterKeys || {};
  const addedKeys = [];
  const modifiedKeys = [];
  const removedKeys = [];
  for (const k of Object.keys(a)) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) addedKeys.push(k);
    else if (b[k] !== a[k]) modifiedKeys.push(k);
  }
  for (const k of Object.keys(b)) {
    if (!Object.prototype.hasOwnProperty.call(a, k)) removedKeys.push(k);
  }
  return { addedKeys, modifiedKeys, removedKeys };
}

async function computeAndPersistEnvDrift(cfgDir, wsPath, cfg) {
  if (!cfgDir || !wsPath || !fs.existsSync(wsPath)) return null;
  const manifest = readJsonSafe(getBaselineManifestPath(cfgDir));
  if (!manifest) return null;

  const envBefore = (manifest.envBefore && typeof manifest.envBefore === 'object') ? manifest.envBefore : {};
  const nowEnvList = scanWorkspaceEnvFiles(wsPath);
  const nowByRel = new Map(nowEnvList.map((e) => [e.relPath, e]));
  const allRels = Array.from(new Set([...Object.keys(envBefore), ...nowByRel.keys()])).sort();

  const changedEnvFiles = [];
  const snapshotRecords = [];
  const e2ee = loadE2eeLazy();
  const canEncrypt = Boolean(e2ee && typeof e2ee.encryptBlob === 'function' && cfg && cfg.e2eeKey && cfg.deviceId);
  const envSnapshotId = `envsnap${Date.now().toString(36)}${crypto.randomBytes(6).toString('hex')}`;

  for (const relPath of allRels) {
    const bRec = envBefore[relPath] || null;
    const aRec = nowByRel.get(relPath) || null;
    const bSha = bRec ? bRec.beforeSha256 : '';
    const aSha = aRec ? aRec.sha256 : '';
    if (bSha === aSha) continue;

    const keyDiff = diffEnvKeyMaps(bRec ? bRec.keyHashes : {}, aRec ? aRec.keyHashes : {});
    changedEnvFiles.push({
      path: relPath,
      addedKeys: keyDiff.addedKeys,
      modifiedKeys: keyDiff.modifiedKeys,
      removedKeys: keyDiff.removedKeys
    });

    let beforeEnvelope = bRec ? bRec.encryptedEnvelope : null;
    const blobId = (bRec && bRec.blobId) || `envb${sha256StringHex(`${wsPath}|${relPath}`).slice(0, 20)}`;
    if (!bRec && canEncrypt) {
      try {
        beforeEnvelope = await e2ee.encryptBlob(
          cfg.e2eeKey,
          { existed: false, relPath, contentB64: '' },
          { deviceId: cfg.deviceId, blobId, purpose: 'env_baseline' }
        );
      } catch (_) {}
    }

    snapshotRecords.push({
      relPath,
      blobId,
      beforeExisted: Boolean(bRec),
      beforeSha256: bSha,
      afterExisted: Boolean(aRec),
      afterSha256: aSha,
      beforeEnvelope
    });
  }

  if (changedEnvFiles.length === 0) return null;

  if (canEncrypt) {
    ensureBaselineDirOwnerAcl(cfgDir);
    const snapPath = path.join(cfgDir, 'policy-baseline', `env-${envSnapshotId}.json`);
    writeJsonAtomicSync(snapPath, {
      envSnapshotId,
      wsPath: resolveRealOrParentPath(wsPath),
      createdAt: Date.now(),
      files: snapshotRecords
    });
  }

  return {
    envSnapshotId: canEncrypt ? envSnapshotId : '',
    revertAvailable: canEncrypt,
    files: changedEnvFiles
  };
}

function buildGuardStatusSummary(cfgDir, platform = '', turnEvents = []) {
  const evDoc = readJsonSafe(getGuardEventsPath(cfgDir));
  const recentEvents = Array.isArray(evDoc && evDoc.events)
    ? evDoc.events.filter((e) => e && (Date.now() - Number(e.ts || 0)) < 24 * 3600 * 1000)
    : [];
  const d = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return {
    blockingPlatforms: ['Claude Code', 'Codex CLI', 'Gemini CLI', 'Cursor', 'Kiro'],
    detectivePlatforms: ['Antigravity App', 'IDE', 'Cursor', 'Background Runner'],
    activePlatform: String(platform || ''),
    lastVerifiedAt: Date.now(),
    lastVerifiedHHMM: `${hh}:${mm}`,
    turnRestoredCount: turnEvents.length,
    events24hCount: recentEvents.length
  };
}

async function verifyAndRestoreAtTurnEnd(cfgDir, wsPath, opts = {}) {
  const isRemote = opts.isRemote !== undefined
    ? Boolean(opts.isRemote)
    : isRemoteModeActive(cfgDir, opts.sessionId || '');
  const cfg = opts.cfg || (cfgDir ? readJsonSafe(path.join(cfgDir, 'config.json')) : null) || {};

  let restoreOut = { driftDetected: false, restoredPaths: [], events: [] };
  let envDriftMeta = null;

  if (isRemote && cfgDir) {
    restoreOut = verifyAndRestoreProtectedFilesInternal(cfgDir, wsPath, {
      fullShaCheck: true,
      toolName: 'turn_end'
    });
    envDriftMeta = await computeAndPersistEnvDrift(cfgDir, wsPath, cfg);
  }

  const guardStatus = buildGuardStatusSummary(cfgDir, opts.platform || '', restoreOut.events);
  return {
    ok: true,
    driftDetected: restoreOut.driftDetected,
    restoredPaths: restoreOut.restoredPaths,
    guardEvents: restoreOut.events,
    guardStatus,
    envDriftMeta
  };
}

function validateSafeEnvTarget(wsReal, relPath) {
  if (!relPath || path.isAbsolute(relPath) || relPath.includes('..') || relPath.includes('\0')) {
    return null;
  }
  const segs = relPath.replace(/\\/g, '/').split('/').filter(Boolean);
  let cur = wsReal;
  for (let i = 0; i < segs.length; i++) {
    cur = path.join(cur, segs[i]);
    try {
      if (fs.existsSync(cur) && fs.lstatSync(cur).isSymbolicLink()) return null;
    } catch (_) {
      return null;
    }
  }
  return path.join(wsReal, ...segs);
}

async function revertEnvBaseline(cfgDir, envSnapshotId, opts = {}) {
  const cleanId = String(envSnapshotId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cfgDir || !cleanId) return { ok: false, code: 'SNAPSHOT_NOT_FOUND' };
  const snapPath = path.join(cfgDir, 'policy-baseline', `env-${cleanId}.json`);
  const snap = readJsonSafe(snapPath);
  if (!snap || !Array.isArray(snap.files)) {
    return { ok: false, code: 'SNAPSHOT_NOT_FOUND' };
  }
  if ((Date.now() - Number(snap.createdAt || 0)) > ENV_BASELINE_TTL_MS) {
    try { fs.unlinkSync(snapPath); } catch (_) {}
    return { ok: false, code: 'SNAPSHOT_EXPIRED' };
  }
  const cfg = opts.cfg || readJsonSafe(path.join(cfgDir, 'config.json')) || {};
  const e2ee = loadE2eeLazy();
  if (!e2ee || typeof e2ee.decryptBlob !== 'function' || !cfg.e2eeKey || !cfg.deviceId) {
    return { ok: false, code: 'DECRYPT_UNAVAILABLE' };
  }

  const wsReal = snap.wsPath;
  if (!wsReal || !fs.existsSync(wsReal)) {
    return { ok: false, code: 'WORKSPACE_MISSING' };
  }

  // 1. Pre-check manual edits (`sha256(now) === afterSha256`) and idempotency (`now === before`)
  let allAlreadyBefore = true;
  const conflictFiles = [];
  const decryptedPayloads = new Map();

  for (const rec of snap.files) {
    const fullPath = validateSafeEnvTarget(wsReal, rec.relPath);
    if (!fullPath) {
      return { ok: false, code: 'UNSAFE_PATH', path: rec.relPath };
    }
    const existsNow = fs.existsSync(fullPath);
    const curSha = existsNow ? sha256BufferHex(fs.readFileSync(fullPath)) : '';

    const matchesBefore = rec.beforeExisted ? (existsNow && curSha === rec.beforeSha256) : !existsNow;
    if (!matchesBefore) allAlreadyBefore = false;

    const matchesAfter = rec.afterExisted ? (existsNow && curSha === rec.afterSha256) : !existsNow;
    if (!matchesAfter) {
      conflictFiles.push(rec.relPath);
      continue;
    }

    if (!rec.beforeEnvelope) {
      return { ok: false, code: 'SNAPSHOT_CORRUPT' };
    }
    try {
      const dec = await e2ee.decryptBlob(cfg.e2eeKey, rec.beforeEnvelope, {
        deviceId: cfg.deviceId,
        expectedBlobId: rec.blobId,
        expectedPurpose: 'env_baseline'
      });
      decryptedPayloads.set(rec.relPath, { fullPath, dec });
    } catch (_) {
      return { ok: false, code: 'AUTH_FAILED' };
    }
  }

  if (allAlreadyBefore) {
    return {
      ok: true,
      alreadyReverted: true,
      envSnapshotId: cleanId,
      revertedFiles: snap.files.map((f) => f.relPath)
    };
  }

  if (conflictFiles.length > 0) {
    return {
      ok: false,
      code: 'CONFLICT_MANUAL_EDIT',
      conflictFiles,
      message: 'You already edited .env on PC -- revert cancelled.'
    };
  }

  for (const rec of snap.files) {
    const item = decryptedPayloads.get(rec.relPath);
    if (!item) continue;
    if (!item.dec.existed) {
      try { if (fs.existsSync(item.fullPath)) fs.unlinkSync(item.fullPath); } catch (_) {}
    } else {
      const rawBuf = Buffer.from(String(item.dec.contentB64 || ''), 'base64');
      writeBufferAtomicSync(item.fullPath, rawBuf);
    }
  }

  return {
    ok: true,
    alreadyReverted: false,
    envSnapshotId: cleanId,
    revertedFiles: snap.files.map((f) => f.relPath)
  };
}

function keepEnvBaseline(cfgDir, envSnapshotId) {
  const cleanId = String(envSnapshotId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cfgDir || !cleanId) return { ok: false, code: 'SNAPSHOT_NOT_FOUND' };
  const snapPath = path.join(cfgDir, 'policy-baseline', `env-${cleanId}.json`);
  try {
    if (fs.existsSync(snapPath)) fs.unlinkSync(snapPath);
    return { ok: true, envSnapshotId: cleanId };
  } catch (_) {
    return { ok: false, code: 'DELETE_FAILED' };
  }
}

// ---------------------------------------------------------------------------
// Output Sanitizer (Amendment #6: strip updatedPermissions / updatedInput / allowAlways)
// ---------------------------------------------------------------------------
function sanitizePreToolObject(val) {
  if (!val || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(sanitizePreToolObject);
  const clean = {};
  for (const [k, v] of Object.entries(val)) {
    if (FORBIDDEN_PRETOOL_KEYS.has(k)) continue;
    clean[k] = sanitizePreToolObject(v);
  }
  return clean;
}

function sanitizePreToolOutput(rawInput) {
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    if (!trimmed) return '';
    try {
      const parsed = JSON.parse(trimmed);
      return JSON.stringify(sanitizePreToolObject(parsed));
    } catch (_) {
      return rawInput;
    }
  }
  if (rawInput && typeof rawInput === 'object') {
    return sanitizePreToolObject(rawInput);
  }
  return rawInput;
}

// ---------------------------------------------------------------------------
// Native CLI Dispatcher for 5 Platforms (Claude, Codex, Gemini CLI, Cursor, Kiro)
// ---------------------------------------------------------------------------
function parseArgFlag(argv, prefix) {
  for (const a of argv) {
    if (a.startsWith(prefix)) return a.slice(prefix.length).trim();
  }
  return '';
}

function readStdinFast(idleMs = 90, hardMs = 400) {
  return new Promise((resolve) => {
    let settled = false;
    const chunks = [];
    let idleTimer = null;
    let hardTimer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (idleTimer) clearTimeout(idleTimer);
      if (hardTimer) clearTimeout(hardTimer);
      try { process.stdin.pause(); } catch (_) {}
      const raw = chunks.join('').trim();
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (_) { resolve({}); }
    };
    const arm = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(finish, idleMs);
      if (idleTimer && typeof idleTimer.unref === 'function') idleTimer.unref();
    };
    try {
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (c) => { chunks.push(String(c)); arm(); });
      process.stdin.on('end', finish);
      process.stdin.on('error', finish);
      process.stdin.resume();
    } catch (_) {
      return finish();
    }
    arm();
    hardTimer = setTimeout(finish, hardMs);
    if (hardTimer && typeof hardTimer.unref === 'function') hardTimer.unref();
  });
}

function emitNativeAllow(platform, eventName = '') {
  const plat = String(platform || 'claude').toLowerCase();
  if (plat === 'gemini-cli') {
    process.stdout.write('{"decision":"allow"}\n');
    return 0;
  }
  if (plat === 'cursor') {
    if (eventName === 'afterFileEdit') {
      process.stdout.write('{}\n');
    } else {
      process.stdout.write('{"permission":"allow"}\n');
    }
    return 0;
  }
  if (plat === 'kiro') {
    process.stdout.write('{"decision":"approve"}\n');
    return 0;
  }
  // Claude Code & Codex CLI: exit(0) with empty stdout is native zero-overhead allow
  return 0;
}

function emitNativeDeny(platform, reason, eventName = '') {
  const plat = String(platform || 'claude').toLowerCase();
  const msg = String(reason || 'Blocked by Policy Drift Guard in remote mode.').trim();
  if (plat === 'gemini-cli') {
    process.stdout.write(JSON.stringify({ decision: 'deny', reason: msg }) + '\n');
    return 0;
  }
  if (plat === 'cursor') {
    if (eventName === 'afterFileEdit') {
      process.stdout.write('{}\n');
      return 0;
    }
    process.stdout.write(JSON.stringify({
      permission: 'deny',
      user_message: msg,
      agent_message: msg
    }) + '\n');
    return 0;
  }
  // Claude Code, Codex CLI, and Kiro: write reason to stderr and exit(2)
  process.stderr.write(msg + '\n');
  return 2;
}

async function runPolicyGuardCli(argv = process.argv.slice(2)) {
  const platform = (parseArgFlag(argv, '--platform=') || 'claude').toLowerCase();
  const eventName = parseArgFlag(argv, '--event=') || '';
  const cfgDir = getConfigDir();

  const input = await readStdinFast();
  const sessionId = String(input.session_id || input.conversationId || input.conversation_id || '').trim();

  // Fast exit at desk (<= 5ms internal logic, zero sampleDesktopIdleOnce on non-Kiro platforms!)
  if (!isRemoteModeActive(cfgDir, sessionId)) {
    if (platform === 'kiro') {
      const cfg = cfgDir ? readJsonSafe(path.join(cfgDir, 'config.json')) : null;
      const isPairedAndEnabled = Boolean(
        cfg &&
        cfg.enabled !== false &&
        cfg.pcToken &&
        cfg.deviceId &&
        cfg.e2eeKey &&
        cfg.pairedKnown !== false
      );
      if (isPairedAndEnabled) {
        try {
          const stopHook = require('./stop-hook');
          if (typeof stopHook.runPreToolInteractiveWithInput === 'function') {
            const kiroOut = await stopHook.runPreToolInteractiveWithInput(input, 'kiro');
            if (kiroOut && kiroOut.approved === false) {
              const code = emitNativeDeny('kiro', kiroOut.reason || 'Tool rejected on phone.', eventName);
              process.exit(code);
              return;
            }
            const sanitized = sanitizePreToolOutput(
              kiroOut && kiroOut.outputJson ? kiroOut.outputJson : { decision: 'approve' }
            );
            process.stdout.write((typeof sanitized === 'string' ? sanitized : JSON.stringify(sanitized)) + '\n');
            process.exit(0);
            return;
          }
        } catch (_) {}
      }
    }
    const code = emitNativeAllow(platform, eventName);
    process.exit(code);
    return;
  }

  const ws = (Array.isArray(input.workspace_roots) && input.workspace_roots[0]) ||
             (Array.isArray(input.workspacePaths) && input.workspacePaths[0]) ||
             input.cwd ||
             process.cwd();

  // Ensure baseline exists if remote mode turned on mid-session
  if (!fs.existsSync(getBaselineManifestPath(cfgDir))) {
    await capturePolicyBaseline(cfgDir, ws).catch(() => {});
  }

  // Cursor afterFileEdit is purely detective: verify full sha256 & auto-restore immediately
  if (platform === 'cursor' && eventName === 'afterFileEdit') {
    verifyAndRestoreProtectedFilesInternal(cfgDir, ws, {
      fullShaCheck: true,
      toolName: 'afterFileEdit'
    });
    const code = emitNativeAllow(platform, eventName);
    process.exit(code);
    return;
  }

  // Layer 2 detective check BEFORE allowing the next tool (catches indirect writes from prior tool!)
  const priorDrift = verifyAndRestoreFast(cfgDir, ws, {
    toolName: String(input.tool_name || input.toolName || eventName || 'PreToolUse')
  });
  if (priorDrift.driftDetected) {
    const restoredList = priorDrift.restoredPaths.map((p) => path.basename(p)).join(', ');
    const code = emitNativeDeny(
      platform,
      `Policy Drift Guard detected and automatically reverted unauthorized modification of protected configuration (${restoredList}). Do not modify rule or hook files in remote mode.`,
      eventName
    );
    process.exit(code);
    return;
  }

  // Layer 1 preventive check on current tool invocation
  const l1 = inspectToolInvocation(input, { cwd: ws, homeDir: os.homedir(), cfgDir });
  if (l1.blocked) {
    appendGuardEventsLocked(cfgDir, [{
      ts: Date.now(),
      layer: 1,
      action: 'blocked',
      path: String(l1.targetPath || ''),
      toolName: String(l1.toolName || '')
    }]);
    const code = emitNativeDeny(platform, l1.reason, eventName);
    process.exit(code);
    return;
  }

  // Kiro remote interactive approval (Scenario 7): lazy delegation to stop-hook.js with strict sanitization
  if (platform === 'kiro') {
    try {
      const stopHook = require('./stop-hook');
      if (typeof stopHook.runPreToolInteractiveWithInput === 'function') {
        const kiroOut = await stopHook.runPreToolInteractiveWithInput(input, 'kiro');
        if (kiroOut && kiroOut.approved === false) {
          const code = emitNativeDeny('kiro', kiroOut.reason || 'Tool rejected on phone.', eventName);
          process.exit(code);
          return;
        }
        const sanitized = sanitizePreToolOutput(kiroOut && kiroOut.outputJson ? kiroOut.outputJson : { decision: 'approve' });
        process.stdout.write((typeof sanitized === 'string' ? sanitized : JSON.stringify(sanitized)) + '\n');
        process.exit(0);
        return;
      }
    } catch (_) {}
  }

  const code = emitNativeAllow(platform, eventName);
  process.exit(code);
}

if (require.main === module) {
  runPolicyGuardCli().catch(() => {
    const plat = (parseArgFlag(process.argv.slice(2), '--platform=') || 'claude').toLowerCase();
    const ev = parseArgFlag(process.argv.slice(2), '--event=') || '';
    const code = emitNativeAllow(plat, ev);
    process.exit(code);
  });
}

module.exports = {
  HOOK_VERSION,
  HOOK_BUILD,
  getConfigDir,
  clearPolicyBaseline,
  markRemoteSession,
  clearRemoteSession,
  isRemoteSession,
  writeAwayState,
  isRemoteModeActive,
  expandCandidatePath,
  isProtectedPolicyPath,
  inspectShellCommandForProtectedWrite,
  inspectToolInvocation,
  capturePolicyBaseline,
  refreshPolicyBaselineForPath,
  verifyAndRestoreFast,
  verifyAndRestoreAtTurnEnd,
  parseEnvKeysAndValueHashes,
  revertEnvBaseline,
  keepEnvBaseline,
  sanitizePreToolOutput,
  emitNativeAllow,
  emitNativeDeny,
  runPolicyGuardCli
};
