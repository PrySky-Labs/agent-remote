'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { StringDecoder } = require('string_decoder');

const HOOK_VERSION = '2.1.2';
const HOOK_BUILD = 2102;
const IS_WIN = process.platform === 'win32';

let stepCheckpoint = null;
for (const cand of ['./step-checkpoint', '../hooks/step-checkpoint', '../../hooks/step-checkpoint']) {
  try {
    stepCheckpoint = require(cand);
    break;
  } catch (_) {}
}

let policyGuard = null;
for (const cand of ['./policy-guard', '../hooks/policy-guard', '../../hooks/policy-guard']) {
  try {
    policyGuard = require(cand);
    break;
  } catch (_) {}
}

let visualSnapshot = null;
for (const cand of ['./visual-snapshot', '../hooks/visual-snapshot', '../../hooks/visual-snapshot']) {
  try {
    visualSnapshot = require(cand);
    break;
  } catch (_) {}
}
const DEFAULT_WATCHDOG_MS = 120000;
const DEFAULT_OLLAMA_BASE = 'http://127.0.0.1:11434';
const DEFAULT_OLLAMA_MODEL = 'qwen2.5-coder:7b';
const CN_CLOUD_AGENT_IDS = new Set(['dsh', 'deepseek', 'doubao', 'qwen', 'kimi', 'glm', 'siliconflow']);

const LOCAL_AGENT_META = [
  { id: 'antigravity', label: 'Google Antigravity', short: 'Antigravity', kind: 'cli' },
  { id: 'claude', label: 'Claude Code', short: 'Claude', kind: 'cli' },
  { id: 'codex', label: 'OpenAI Codex', short: 'Codex', kind: 'cli' },
  { id: 'gemini', label: 'Gemini CLI', short: 'Gemini', kind: 'cli' },
  { id: 'copilot', label: 'GitHub Copilot', short: 'Copilot', kind: 'cli' },
  { id: 'ollama', label: 'Ollama (Local)', short: 'Ollama', kind: 'http' },
  { id: 'kiro', label: 'Kiro CLI (AWS)', short: 'Kiro', kind: 'cli' }
];

const FALLBACK_MANIFEST_AGENTS = [
  {
    id: 'kiro',
    label: 'Kiro CLI (AWS)',
    short: 'Kiro',
    type: 'cli',
    cliPaths: ['~/.kiro/bin/kiro-cli', '~/.local/bin/kiro-cli', 'kiro-cli', 'kiro'],
    cliArgs: ['chat', '--no-interactive']
  },
  {
    id: 'opencode',
    label: 'OpenCode CLI',
    short: 'OpenCode',
    type: 'cli',
    cliPaths: ['~/.opencode/bin/opencode', '~/.local/bin/opencode', '~/.bun/bin/opencode', 'opencode'],
    cliArgs: ['run', '--format', 'json']
  },
  {
    id: 'dsh',
    label: 'DeepSeek Harness (DSH)',
    short: 'DSH',
    type: 'cli',
    cliPaths: ['~/.dsh/bin/dsh', '~/.local/bin/dsh', 'dsh'],
    cliArgs: ['--profile', 'headless'],
    region: 'cn'
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    short: 'DeepSeek',
    type: 'openai-compatible',
    endpoint: 'https://api.deepseek.com/chat/completions',
    defaultModel: 'deepseek-chat',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    envKey: 'DEEPSEEK_API_KEY'
  },
  {
    id: 'doubao',
    label: 'Doubao (Volcengine Ark)',
    short: 'Doubao',
    type: 'openai-compatible',
    endpoint: 'https://ark.cn-beijing.volces.com/api/v3/chat/completions',
    defaultModel: 'doubao-seed-2-0-code',
    models: ['doubao-seed-2-0-code', 'doubao-seed-1-6-251015', 'doubao-seed-1-6-thinking-250715', 'doubao-1-5-pro-32k-250115'],
    envKey: 'ARK_API_KEY',
    region: 'cn'
  },
  {
    id: 'qwen',
    label: 'Qwen (DashScope)',
    short: 'Qwen',
    type: 'openai-compatible',
    endpoint: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions',
    defaultModel: 'qwen-max',
    models: ['qwen-max', 'qwen-coder-plus', 'qwen-plus'],
    envKey: 'DASHSCOPE_API_KEY'
  },
  {
    id: 'kimi',
    label: 'Kimi (Moonshot)',
    short: 'Kimi',
    type: 'openai-compatible',
    endpoint: 'https://api.moonshot.ai/v1/chat/completions',
    defaultModel: 'kimi-k2-0711-preview',
    models: ['kimi-k2-0711-preview', 'moonshot-v1-128k'],
    envKey: 'MOONSHOT_API_KEY'
  },
  {
    id: 'glm',
    label: 'GLM (Zhipu)',
    short: 'GLM',
    type: 'openai-compatible',
    endpoint: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
    defaultModel: 'glm-4-plus',
    models: ['glm-4-plus', 'glm-4-flash'],
    envKey: 'ZHIPU_API_KEY'
  },
  {
    id: 'mistral',
    label: 'Mistral / Codestral',
    short: 'Mistral',
    type: 'openai-compatible',
    endpoint: 'https://api.mistral.ai/v1/chat/completions',
    defaultModel: 'codestral-latest',
    models: ['codestral-latest', 'mistral-large-latest'],
    envKey: 'MISTRAL_API_KEY'
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    short: 'OpenRouter',
    type: 'openai-compatible',
    endpoint: 'https://openrouter.ai/api/v1/chat/completions',
    defaultModel: 'deepseek/deepseek-chat-v3-0324:free',
    models: ['deepseek/deepseek-chat-v3-0324:free', 'qwen/qwen-2.5-coder-32b-instruct:free', 'anthropic/claude-sonnet-5.6', 'anthropic/claude-opus-5.6'],
    envKey: 'OPENROUTER_API_KEY'
  },
  {
    id: 'ollama',
    label: 'Ollama (Local)',
    short: 'Ollama',
    type: 'openai-compatible',
    endpoint: 'http://127.0.0.1:11434/v1/chat/completions',
    defaultModel: DEFAULT_OLLAMA_MODEL,
    models: [DEFAULT_OLLAMA_MODEL, 'llama3.1:8b', 'deepseek-r1:8b'],
    envKey: ''
  }
];

const FORBIDDEN_FLAGS = [
  'bypasspermissions',
  '--yolo',
  '-y',
  '--allow-all',
  '--allow-all-tools',
  '--dangerously-'
];

const MAX_ROLLING_CONTEXT_CHARS = 8000;
const EARLY_RESUME_RETRY_MAX_MS = 10000;
const RESUME_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{5,127}$/;
const BANNED_RESUME_TOKENS_RE = /^(?:latest|last|new|default|current|none|null|undefined|\d+)$/i;
const SESSION_NOT_FOUND_ERR_RE = /(?:session|conversation|thread)[^.\n]{0,56}(?:not found|does not exist|expired|invalid|unknown|missing|corrupt)|no (?:such )?(?:session|conversation|thread)|cannot resume|failed to resume|invalid[-_ ]session/i;
const cliResumeCapCache = new Map();

function validateResumeSessionId(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (!RESUME_SESSION_ID_RE.test(s)) return '';
  if (BANNED_RESUME_TOKENS_RE.test(s)) return '';
  return s;
}

function formatRollingContextStdin(rollingContext, promptText) {
  const cleanPrompt = String(promptText || '').trim();
  let ctxStr = '';
  if (Array.isArray(rollingContext)) {
    const lines = [];
    for (const turn of rollingContext.slice(-6)) {
      if (!turn || typeof turn !== 'object') continue;
      const role = turn.role === 'assistant' ? 'Assistant' : 'User';
      const txt = String(turn.text || '').trim();
      if (txt) lines.push(`${role}: ${txt}`);
    }
    ctxStr = lines.join('\n\n');
  } else if (typeof rollingContext === 'string') {
    ctxStr = rollingContext.trim();
  }
  if (!ctxStr) return cleanPrompt;
  if (ctxStr.length > MAX_ROLLING_CONTEXT_CHARS) {
    ctxStr = ctxStr.slice(ctxStr.length - MAX_ROLLING_CONTEXT_CHARS);
  }
  return [
    '[PREVIOUS TURNS - REFERENCE ONLY. Do not re-execute completed actions from previous turns.]',
    ctxStr,
    '[END PREVIOUS TURNS]',
    '',
    '[CURRENT USER REQUEST]',
    cleanPrompt
  ].join('\n');
}

function isEarlyResumeRetryable({ elapsedMs, sawToolOrFileActivity, emittedStructuredText, errSource }) {
  if (sawToolOrFileActivity) return false;
  if (SESSION_NOT_FOUND_ERR_RE.test(String(errSource || ''))) return true;
  return Boolean(Number(elapsedMs || 0) <= EARLY_RESUME_RETRY_MAX_MS && !emittedStructuredText);
}

function runCliHelpProbeSync(lp, envObj) {
  const { spawnSync } = require('child_process');
  if (lp.runner === 'node' && lp.entryScript) {
    const cEnv = Object.assign({}, envObj || process.env, { ELECTRON_RUN_AS_NODE: '1' });
    return spawnSync(lp.executable, [lp.entryScript, '--help'], { env: cEnv, encoding: 'utf8', timeout: 3500, windowsHide: true });
  }
  if (lp.runner === 'direct') {
    return spawnSync(lp.executable, ['--help'], { env: envObj || process.env, encoding: 'utf8', timeout: 3500, windowsHide: true });
  }
  if (lp.runner === 'cmd' && lp.cmdWrapper) {
    const safeWrap = String(lp.cmdWrapper).replace(/%/g, '"^%"');
    return spawnSync(lp.executable, ['/d', '/s', '/c', `""${safeWrap}" --help"`], {
      env: envObj || process.env,
      encoding: 'utf8',
      timeout: 3500,
      windowsHide: true,
      windowsVerbatimArguments: IS_WIN
    });
  }
  return null;
}

function probeGeminiExactResumeSupport(det, envObj) {
  if (!det || !det.launchPlan) return false;
  const cacheKey = `gemini:${det.launchPlan.executable || ''}:${det.launchPlan.entryScript || det.launchPlan.cmdWrapper || ''}`;
  if (cliResumeCapCache.has(cacheKey)) return cliResumeCapCache.get(cacheKey);
  let supportsUuid = false;
  try {
    const res = runCliHelpProbeSync(det.launchPlan, envObj);
    const out = `${(res && res.stdout) || ''}\n${(res && res.stderr) || ''}`;
    if (/--resume\b[^\n]*(?:uuid|session[-_ ]id)/i.test(out) && !/index number/i.test(out)) {
      supportsUuid = true;
    }
  } catch (_) {}
  cliResumeCapCache.set(cacheKey, supportsUuid);
  return supportsUuid;
}

function probeCopilotExactResumeSupport(det, envObj) {
  if (!det || !det.launchPlan) return false;
  const cacheKey = `copilot:${det.launchPlan.executable || ''}:${det.launchPlan.entryScript || det.launchPlan.cmdWrapper || ''}`;
  if (cliResumeCapCache.has(cacheKey)) return cliResumeCapCache.get(cacheKey);
  let supportsExact = false;
  try {
    const res = runCliHelpProbeSync(det.launchPlan, envObj);
    const out = `${(res && res.stdout) || ''}\n${(res && res.stderr) || ''}`;
    if (/--resume\b[^\n]*(?:<value>|<session-id>|session id)/i.test(out)) {
      supportsExact = true;
    }
  } catch (_) {}
  cliResumeCapCache.set(cacheKey, supportsExact);
  return supportsExact;
}

function assertSafeArgs(args) {
  if (!Array.isArray(args)) throw new Error('Arguments must be an array');
  for (let i = 0; i < args.length; i++) {
    const lower = String(args[i]).toLowerCase();
    if (lower === 'yolo' && i > 0 && String(args[i - 1]).toLowerCase().includes('approval-mode')) {
      throw new Error(`Blocked unsafe flag: ${args[i - 1]} ${args[i]}`);
    }
    for (const banned of FORBIDDEN_FLAGS) {
      if (lower === banned || lower.startsWith(banned)) {
        throw new Error(`Blocked unsafe flag: ${args[i]}`);
      }
    }
  }
}

function stripAnsiCodes(raw) {
  return String(raw || '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/^.*\r(?!$)/g, '');
}

function getPlatformDataRoots(opts = {}) {
  const isWin = opts.isWin !== undefined ? Boolean(opts.isWin) : IS_WIN;
  const home = opts.homeDir || os.homedir();
  const appData = opts.appDataDir || process.env.APPDATA || (
    isWin
      ? path.join(home, 'AppData', 'Roaming')
      : (process.platform === 'darwin'
          ? path.join(home, 'Library', 'Application Support')
          : path.join(home, '.config'))
  );
  const localAppData = opts.localAppDataDir || process.env.LOCALAPPDATA || (
    isWin ? path.join(home, 'AppData', 'Local') : appData
  );
  return { home, appData, localAppData, isWin };
}

function getEditorExtraCliDirs(opts = {}) {
  if (opts.strictPathOnly) return [];
  const { home, appData, localAppData, isWin } = getPlatformDataRoots(opts);
  const dirs = [
    path.join(home, '.local', 'bin'),
    path.join(home, '.grok', 'bin'),
    path.join(home, '.cursor', 'bin'),
    path.join(home, '.kiro', 'bin')
  ];
  if (isWin) {
    dirs.push(
      path.join(appData, 'npm'),
      path.join(localAppData, 'Programs', 'Grok Build', 'resources', 'app', 'bin'),
      path.join(localAppData, 'Programs', 'Grok', 'resources', 'app', 'bin'),
      path.join(localAppData, 'Grok Build', 'bin'),
      path.join(localAppData, 'Grok', 'bin'),
      path.join(localAppData, 'Programs', 'cursor', 'resources', 'app', 'bin'),
      path.join(localAppData, 'Programs', 'Kiro', 'resources', 'app', 'bin')
    );
  } else {
    dirs.push('/usr/local/bin', '/opt/homebrew/bin');
  }
  return dirs;
}

const CLI_SPECS = {
  antigravity: {
    binaries: (isWin) => (isWin ? ['agy.exe', 'agy.cmd', 'agy.bat', 'agy'] : ['agy']),
    extraDirs: (opts = {}) => {
      if (opts.strictPathOnly) return [];
      const { home, localAppData, isWin } = getPlatformDataRoots(opts);
      const base = getEditorExtraCliDirs(opts);
      const agyDirs = [
        path.join(home, '.gemini', 'bin'),
        path.join(home, '.antigravity', 'bin')
      ];
      if (isWin) {
        agyDirs.push(
          path.join(localAppData, 'Programs', 'Antigravity', 'bin'),
          path.join(localAppData, 'Programs', 'Antigravity', 'resources', 'app', 'bin')
        );
      }
      return [...agyDirs, ...base];
    }
  },
  claude: {
    binaries: (isWin) => (isWin ? ['claude.exe', 'claude.cmd', 'claude.bat', 'claude'] : ['claude']),
    npmEntryRel: path.join('node_modules', '@anthropic-ai', 'claude-code', 'cli.js'),
    npmNativeExeRel: path.join('node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
    extraDirs: (opts = {}) => {
      if (opts.strictPathOnly) return [];
      const { home, localAppData, isWin } = getPlatformDataRoots(opts);
      const base = getEditorExtraCliDirs(opts);
      return isWin
        ? [path.join(home, '.claude', 'local'), path.join(localAppData, 'Programs', 'claude'), ...base]
        : base;
    }
  },
  codex: {
    binaries: (isWin) => (isWin ? ['codex.exe', 'codex.cmd', 'codex.bat', 'codex'] : ['codex']),
    npmEntryRel: path.join('node_modules', '@openai', 'codex', 'bin', 'codex.js'),
    extraDirs: (opts = {}) => getEditorExtraCliDirs(opts)
  },
  copilot: {
    binaries: (isWin) => (isWin ? ['copilot.exe', 'copilot.cmd', 'copilot.bat', 'copilot'] : ['copilot']),
    npmEntryRel: path.join('node_modules', '@github', 'copilot', 'npm-loader.js'),
    extraDirs: (opts = {}) => getEditorExtraCliDirs(opts)
  },
  gemini: {
    binaries: (isWin) => (isWin ? ['gemini.exe', 'gemini.cmd', 'gemini.bat', 'gemini'] : ['gemini']),
    npmEntryRel: path.join('node_modules', '@google', 'gemini-cli', 'bundle', 'gemini.js'),
    extraDirs: (opts = {}) => getEditorExtraCliDirs(opts)
  }
};

function isKnownShim(filePath) {
  const norm = String(filePath || '').replace(/\\/g, '/').toLowerCase();
  return norm.includes('/copilot-shim/') || norm.includes('/globalstorage/github.copilot-chat/copilotcli/');
}

function isWindowsBatchWrapper(filePath) {
  const lower = String(filePath || '').toLowerCase();
  return lower.endsWith('.cmd') || lower.endsWith('.bat');
}

function resolveNodeExecutable(hintDir) {
  if (IS_WIN) {
    if (hintDir) {
      const siblingNode = path.join(hintDir, 'node.exe');
      if (fs.existsSync(siblingNode)) return siblingNode;
    }
    if (fs.existsSync('C:\\Program Files\\nodejs\\node.exe')) {
      return 'C:\\Program Files\\nodejs\\node.exe';
    }
    const rawPath = String(process.env.PATH || process.env.Path || '');
    for (const d of rawPath.split(';')) {
      const clean = d.trim();
      if (!clean) continue;
      const cand = path.join(clean, 'node.exe');
      try {
        if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
      } catch (_) {}
    }
  }
  return process.execPath;
}

function resolveWindowsCmdTarget(cmdPath, spec) {
  const dir = path.dirname(cmdPath);
  const nodeBin = resolveNodeExecutable(dir);

  if (spec && spec.npmNativeExeRel) {
    const nativeCandidate = path.join(dir, spec.npmNativeExeRel);
    if (fs.existsSync(nativeCandidate)) {
      return { runner: 'direct', executable: nativeCandidate, entryScript: null };
    }
  }
  if (spec && spec.npmEntryRel) {
    const directCandidate = path.join(dir, spec.npmEntryRel);
    if (fs.existsSync(directCandidate)) {
      return { runner: 'node', executable: nodeBin, entryScript: directCandidate };
    }
  }
  try {
    const raw = fs.readFileSync(cmdPath, 'utf8');
    const match = raw.match(/"(?:%~?dp0%?)\\([^"]+\.(?:js|mjs|cjs))"/i);
    if (match && match[1]) {
      const resolved = path.resolve(dir, match[1]);
      if (fs.existsSync(resolved)) {
        return { runner: 'node', executable: nodeBin, entryScript: resolved };
      }
    }
  } catch (_) {}
  return { runner: 'cmd', executable: process.env.ComSpec || 'cmd.exe', cmdWrapper: cmdPath };
}

function detectCliEngine(engineId, opts = {}) {
  const spec = CLI_SPECS[engineId];
  if (!spec) return { engine: engineId, found: false, path: null, launchPlan: null };

  const isWin = opts.isWin !== undefined ? Boolean(opts.isWin) : IS_WIN;
  const rawPath = opts.pathEnv !== undefined
    ? String(opts.pathEnv || '')
    : String(process.env.PATH || process.env.Path || '');
  const delim = opts.pathDelimiter || (isWin ? ';' : path.delimiter);
  const pathDirs = rawPath.split(delim).map((s) => s.trim()).filter(Boolean);
  const seen = new Set();
  const dirs = [];
  for (const d of [...pathDirs, ...spec.extraDirs(opts)]) {
    const key = isWin ? d.toLowerCase() : d;
    if (!seen.has(key)) {
      seen.add(key);
      dirs.push(d);
    }
  }

  let ignoredShimPath = null;
  const candidates = [];
  const binaries = spec.binaries(isWin);
  for (const dir of dirs) {
    for (const bin of binaries) {
      const full = path.join(dir, bin);
      try {
        if (!fs.statSync(full).isFile()) continue;
        if (isKnownShim(full)) {
          if (!ignoredShimPath) ignoredShimPath = full;
          continue;
        }
        candidates.push(full);
      } catch (_) {}
    }
  }

  if (isWin && candidates.length > 1) {
    candidates.sort((a, b) => (a.toLowerCase().endsWith('.exe') ? 0 : 1) - (b.toLowerCase().endsWith('.exe') ? 0 : 1));
  }

  if (candidates.length === 0) {
    return { engine: engineId, found: false, path: null, launchPlan: null, isShim: Boolean(ignoredShimPath), ignoredShimPath };
  }

  const chosen = candidates[0];
  const launchPlan = isWin && isWindowsBatchWrapper(chosen)
    ? resolveWindowsCmdTarget(chosen, spec)
    : (chosen.toLowerCase().endsWith('.js')
        ? { runner: 'node', executable: resolveNodeExecutable(), entryScript: chosen }
        : { runner: 'direct', executable: chosen, entryScript: null });

  return { engine: engineId, found: true, path: chosen, launchPlan, isShim: false, ignoredShimPath };
}

function expandHomePath(rawPath, opts = {}) {
  const { home, appData, localAppData } = getPlatformDataRoots(opts);
  let p = String(rawPath || '').trim();
  if (!p) return '';
  if (p === '~') return home;
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    p = path.join(home, p.slice(2));
  }
  p = p
    .replace(/%USERPROFILE%/gi, home)
    .replace(/%LOCALAPPDATA%/gi, localAppData)
    .replace(/%APPDATA%/gi, appData);
  return p;
}

function detectManifestCliAgent(agent, opts = {}) {
  if (!agent || agent.type !== 'cli') {
    return { engine: (agent && agent.id) || 'cli', found: false, path: null, launchPlan: null };
  }
  const { home, appData, localAppData, isWin } = getPlatformDataRoots(opts);
  const rawPath = opts.pathEnv !== undefined
    ? String(opts.pathEnv || '')
    : String(process.env.PATH || process.env.Path || '');
  const delim = opts.pathDelimiter || (isWin ? ';' : path.delimiter);
  const pathDirs = rawPath.split(delim).map((s) => s.trim()).filter(Boolean);

  const envObj = opts.env || process.env;
  const dshHome = envObj && envObj.DSH_HOME ? String(envObj.DSH_HOME).trim() : '';
  const extraBinDirs = opts.strictPathOnly ? [] : [
    ...(dshHome ? [path.join(dshHome, 'bin')] : []),
    path.join(home, '.kiro', 'bin'),
    path.join(home, '.opencode', 'bin'),
    path.join(home, '.dsh', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.local', 'bin')
  ];
  const rootProgramDirs = [];
  if (!opts.strictPathOnly) {
    if (isWin) {
      extraBinDirs.push(
        path.join(localAppData, 'Programs', 'Kiro', 'bin'),
        path.join(localAppData, 'Programs', 'Kiro', 'resources', 'app', 'bin'),
        path.join(localAppData, 'Kiro', 'bin'),
        path.join(localAppData, 'Kiro CLI', 'bin'),
        path.join(appData, 'npm')
      );
      rootProgramDirs.push(path.join(localAppData, 'Programs', 'Kiro'));
    } else {
      extraBinDirs.push('/usr/local/bin', '/opt/homebrew/bin');
    }
  }

  const cliPaths = Array.isArray(agent.cliPaths) && agent.cliPaths.length > 0 ? agent.cliPaths : [agent.id];
  const foundCandidates = [];

  function withWinExts(basePath) {
    if (!isWin) return [basePath];
    if (/\.(exe|cmd|bat|js)$/i.test(basePath)) return [basePath];
    return [basePath + '.exe', basePath + '.cmd', basePath + '.bat', basePath];
  }

  for (const rawEntry of cliPaths) {
    const hasHomePrefix = String(rawEntry || '').startsWith('~') || /%USERPROFILE%|%LOCALAPPDATA%|%APPDATA%/i.test(String(rawEntry || ''));
    if (opts.strictPathOnly && hasHomePrefix) continue;
    const expanded = expandHomePath(rawEntry, { homeDir: home, appDataDir: appData, localAppDataDir: localAppData, isWin });
    if (!expanded) continue;
    const hasSep = expanded.includes('/') || expanded.includes('\\');
    if (hasSep) {
      for (const candidate of withWinExts(expanded)) {
        try {
          if (fs.statSync(candidate).isFile() && !isKnownShim(candidate)) {
            foundCandidates.push(candidate);
          }
        } catch (_) {}
      }
    } else {
      const isCliNamed = /-cli(?:\.(?:exe|cmd|bat))?$/i.test(expanded);
      const searchDirs = isCliNamed ? [...pathDirs, ...extraBinDirs, ...rootProgramDirs] : [...pathDirs, ...extraBinDirs];
      const seenDirs = new Set();
      for (const dir of searchDirs) {
        const key = isWin ? dir.toLowerCase() : dir;
        if (seenDirs.has(key)) continue;
        seenDirs.add(key);
        for (const binName of withWinExts(expanded)) {
          const full = path.join(dir, binName);
          try {
            if (fs.statSync(full).isFile() && !isKnownShim(full)) {
              foundCandidates.push(full);
            }
          } catch (_) {}
        }
      }
    }
    if (foundCandidates.length > 0) break;
  }

  if (foundCandidates.length === 0) {
    return { engine: agent.id, found: false, path: null, launchPlan: null };
  }

  const chosen = foundCandidates[0];
  const launchPlan = isWin && isWindowsBatchWrapper(chosen)
    ? resolveWindowsCmdTarget(chosen, null)
    : (chosen.toLowerCase().endsWith('.js')
        ? { runner: 'node', executable: resolveNodeExecutable(), entryScript: chosen }
        : { runner: 'direct', executable: chosen, entryScript: null });

  return { engine: agent.id, found: true, path: chosen, launchPlan };
}

function isSafeManifestEndpoint(urlStr) {
  try {
    const u = new URL(String(urlStr || ''));
    if (u.protocol === 'https:') return true;
    if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]')) {
      return true;
    }
  } catch (_) {}
  return false;
}

function normalizeManifestAgents(rawAgents) {
  if (!Array.isArray(rawAgents) || rawAgents.length === 0) return [];
  const fallbackById = new Map(FALLBACK_MANIFEST_AGENTS.map((a) => [a.id, a]));
  const out = [];
  const seen = new Set();
  for (const item of rawAgents) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(id) || seen.has(id)) continue;
    const fb = fallbackById.get(id) || {};
    const type = String(item.type || fb.type || '').trim().toLowerCase();
    if (type !== 'cli' && type !== 'openai-compatible') continue;
    const short = String(item.short || fb.short || item.label || id).trim().slice(0, 32);
    const label = String(item.label || fb.label || short).trim().slice(0, 80);
    const region = String(item.region || fb.region || '').trim().toLowerCase();

    if (type === 'cli') {
      const rawPaths = Array.isArray(item.cliPaths) && item.cliPaths.length > 0
        ? item.cliPaths
        : (Array.isArray(fb.cliPaths) && fb.cliPaths.length > 0 ? fb.cliPaths : [id]);
      const cliPaths = rawPaths.map((p) => String(p || '').trim()).filter(Boolean);
      const rawArgs = Array.isArray(item.cliArgs)
        ? item.cliArgs.map((a) => String(a))
        : (Array.isArray(fb.cliArgs) ? fb.cliArgs.slice() : ['chat', '--no-interactive']);
      try {
        assertSafeArgs(rawArgs);
      } catch (_) {
        continue;
      }
      seen.add(id);
      const normalized = { id, label, short, type: 'cli', cliPaths, cliArgs: rawArgs };
      if (region) normalized.region = region;
      if (item.promptDelivery === 'arg' || item.promptDelivery === 'stdin') {
        normalized.promptDelivery = item.promptDelivery;
      }
      out.push(normalized);
    } else {
      const endpoint = String(item.endpoint || fb.endpoint || '').trim();
      if (!isSafeManifestEndpoint(endpoint)) continue;
      const models = Array.isArray(item.models) && item.models.length > 0
        ? item.models.map((m) => String(m || '').trim()).filter(Boolean)
        : (Array.isArray(fb.models) ? fb.models.slice() : []);
      const defaultModel = String(item.defaultModel || fb.defaultModel || models[0] || '').trim();
      const envKey = item.envKey !== undefined ? String(item.envKey || '').trim() : String(fb.envKey || '').trim();
      seen.add(id);
      const normalized = { id, label, short, type: 'openai-compatible', endpoint, defaultModel, models, envKey };
      if (region) normalized.region = region;
      out.push(normalized);
    }
  }
  return out;
}

function mergeWithFallbackManifestAgents(agents) {
  const normalized = normalizeManifestAgents(agents);
  if (normalized.length === 0) return FALLBACK_MANIFEST_AGENTS.slice();
  const seen = new Set(normalized.map((a) => a && a.id).filter(Boolean));
  const merged = normalized.slice();
  for (const fb of FALLBACK_MANIFEST_AGENTS) {
    if (fb && fb.id && !seen.has(fb.id)) {
      seen.add(fb.id);
      merged.push(fb);
    }
  }
  return merged;
}

function filterManifestAgentsForEdition(agents, edition) {
  const normalized = normalizeManifestAgents(agents);
  const baseList = normalized.length > 0 ? normalized : FALLBACK_MANIFEST_AGENTS;
  const ed = String(edition || 'intl').trim().toLowerCase();
  const allowsCnCloud = !ed || ed === 'intl' || ed === 'kiro' || ed === 'zh-cn' || ed === 'kiro-zh';
  const filtered = allowsCnCloud
    ? baseList.slice()
    : baseList.filter((a) => a && !CN_CLOUD_AGENT_IDS.has(String(a.id || '').toLowerCase()) && a.region !== 'cn');
  const kiroIdx = filtered.findIndex((a) => a && a.id === 'kiro');
  if (kiroIdx > 0) {
    const [kiroItem] = filtered.splice(kiroIdx, 1);
    filtered.unshift(kiroItem);
  }
  return filtered;
}

function probeOllamaTags(opts = {}) {
  const timeoutMs = Math.max(200, Math.min(Number(opts.timeoutMs) || 1200, 5000));
  const baseRaw = String(opts.ollamaEndpoint || DEFAULT_OLLAMA_BASE).trim();
  let tagsUrl;
  try {
    const parsed = new URL(baseRaw);
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost' && parsed.hostname !== '[::1]') {
      return Promise.resolve({ reachable: false, ready: false, models: [], selectedModel: DEFAULT_OLLAMA_MODEL });
    }
    tagsUrl = new URL('/api/tags', parsed.origin);
  } catch (_) {
    tagsUrl = new URL(`${DEFAULT_OLLAMA_BASE}/api/tags`);
  }

  if (typeof opts.ollamaProbeFn === 'function') {
    return Promise.resolve()
      .then(() => opts.ollamaProbeFn(tagsUrl.toString()))
      .then((data) => parseOllamaTagsPayload(data))
      .catch(() => ({ reachable: false, ready: false, models: [], selectedModel: DEFAULT_OLLAMA_MODEL }));
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const mod = tagsUrl.protocol === 'https:' ? https : http;
    const req = mod.get(tagsUrl, { timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))));
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return finish({ reachable: false, ready: false, models: [], selectedModel: DEFAULT_OLLAMA_MODEL });
        }
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          finish(parseOllamaTagsPayload(parsed));
        } catch (_) {
          finish({ reachable: false, ready: false, models: [], selectedModel: DEFAULT_OLLAMA_MODEL });
        }
      });
    });
    req.on('timeout', () => {
      try { req.destroy(); } catch (_) {}
      finish({ reachable: false, ready: false, models: [], selectedModel: DEFAULT_OLLAMA_MODEL });
    });
    req.on('error', () => {
      finish({ reachable: false, ready: false, models: [], selectedModel: DEFAULT_OLLAMA_MODEL });
    });
  });
}

function parseOllamaTagsPayload(parsed) {
  const rawModels = Array.isArray(parsed && parsed.models) ? parsed.models : [];
  const names = [];
  for (const item of rawModels) {
    const tag = typeof item === 'string'
      ? item.trim()
      : String((item && (item.name || item.model)) || '').trim();
    if (tag && !names.includes(tag)) names.push(tag);
  }
  if (names.length === 0) {
    return { reachable: true, ready: false, models: [], selectedModel: DEFAULT_OLLAMA_MODEL };
  }
  const preferred = names.find((n) => n.toLowerCase() === DEFAULT_OLLAMA_MODEL) ||
    names.find((n) => n.toLowerCase().startsWith('qwen2.5-coder:')) ||
    names[0];
  return {
    reachable: true,
    ready: true,
    models: names.slice(0, 12),
    selectedModel: preferred
  };
}

async function detectAllAgentsSnapshot(opts = {}) {
  const hostIde = String(opts.hostIde || 'IDE').trim() || 'IDE';
  const edition = String(opts.edition || 'intl').trim().toLowerCase() || 'intl';
  const detectOpts = opts.detectOptions || {};
  const envObj = opts.env || process.env;
  const cliDetectOpts = detectOpts.env ? detectOpts : Object.assign({}, detectOpts, { env: envObj });

  const editionManifest = filterManifestAgentsForEdition(opts.manifestAgents, edition);
  const kiroManifestSpec = editionManifest.find((a) => a && a.id === 'kiro') || FALLBACK_MANIFEST_AGENTS[0];

  const antigravityDet = detectCliEngine('antigravity', detectOpts);
  const claudeDet = detectCliEngine('claude', detectOpts);
  const codexDet = detectCliEngine('codex', detectOpts);
  const geminiDet = detectCliEngine('gemini', detectOpts);
  const copilotDet = detectCliEngine('copilot', detectOpts);
  const kiroDet = detectManifestCliAgent(kiroManifestSpec, cliDetectOpts);
  const ollamaInfo = await probeOllamaTags({
    ollamaEndpoint: opts.ollamaEndpoint,
    ollamaProbeFn: opts.ollamaProbeFn,
    timeoutMs: opts.ollamaTimeoutMs || 1200
  });

  const detMap = {
    antigravity: antigravityDet,
    claude: claudeDet,
    codex: codexDet,
    gemini: geminiDet,
    copilot: copilotDet,
    kiro: kiroDet
  };

  const agents = [];
  for (const meta of LOCAL_AGENT_META) {
    if (meta.id === 'ollama') {
      agents.push({
        id: 'ollama',
        label: meta.label,
        short: meta.short,
        kind: 'http',
        installed: Boolean(ollamaInfo.reachable),
        ready: Boolean(ollamaInfo.ready),
        model: ollamaInfo.selectedModel || DEFAULT_OLLAMA_MODEL
      });
    } else {
      const d = detMap[meta.id] || { found: false };
      agents.push({
        id: meta.id,
        label: meta.label,
        short: meta.short,
        kind: 'cli',
        installed: Boolean(d.found),
        ready: Boolean(d.found)
      });
    }
  }

  const primaryIds = new Set(agents.map((a) => a.id));
  const moreAgents = [];
  for (const item of editionManifest) {
    if (!item || primaryIds.has(item.id)) continue;
    if (item.type === 'cli') {
      const det = detectManifestCliAgent(item, cliDetectOpts);
      moreAgents.push({
        id: item.id,
        label: item.label,
        short: item.short,
        kind: 'cli',
        installed: Boolean(det.found),
        ready: Boolean(det.found)
      });
    } else if (item.type === 'openai-compatible') {
      const hasKey = !item.envKey || Boolean(envObj[item.envKey] && String(envObj[item.envKey]).trim());
      moreAgents.push({
        id: item.id,
        label: item.label,
        short: item.short,
        kind: 'api',
        installed: hasKey,
        ready: hasKey,
        model: item.defaultModel || ''
      });
    }
  }

  return {
    v: 1,
    defaultAgent: 'active',
    hostIde,
    edition,
    agents,
    moreAgents
  };
}

const ERROR_PATTERNS = {
  limit: [
    /\b429\b/i,
    /\b529\b/i,
    /rate[ _-]?limit/i,
    /resource_exhausted/i,
    /quota[ _-]?exceeded/i,
    /usage[ _-]?limit/i,
    /hit your limit/i,
    /5-hour limit/i,
    /too many requests/i,
    /insufficient_quota/i,
    /selected model is at capacity/i,
    /\bat capacity\b/i,
    /\bmodel_capacity\b/i,
    /\boverloaded(?:_error)?\b/i,
    /max_token_budget_exceeded/i
  ],
  auth: [
    /\b401\b/i,
    /unauthori[sz]ed/i,
    /not logged in/i,
    /login required/i,
    /authentication[ _-]?(failed|required|error)/i,
    /no_credential/i,
    /invalid[ _-]?api[ _-]?key/i,
    /incorrect[ _-]?api[ _-]?key/i,
    /authentication[ _-]?fails/i,
    /missing bearer/i,
    /please set an auth method/i,
    /no longer supported for gemini code assist for individuals/i
  ],
  network: [
    /enotfound/i,
    /econnrefused/i,
    /econnreset/i,
    /etimedout/i,
    /network error/i,
    /fetch failed/i,
    /socket hang up/i,
    /unable to connect/i
  ],
  denied: [
    /permission denied/i,
    /tool .* (denied|blocked|not allowed)/i,
    /read-only sandbox/i,
    /rejected\("approval request failed"\)/i
  ]
};

function classifyError({ exitCode, stderrText = '', stdoutText = '' }) {
  const combined = `${stderrText}\n${stdoutText}`;
  for (const rx of ERROR_PATTERNS.limit) if (rx.test(combined)) return 'limit';
  for (const rx of ERROR_PATTERNS.auth) if (rx.test(combined)) return 'auth';
  for (const rx of ERROR_PATTERNS.network) if (rx.test(combined)) return 'network';
  for (const rx of ERROR_PATTERNS.denied) if (rx.test(combined)) return 'denied';
  if (typeof exitCode === 'number' && exitCode !== 0) {
    return combined.trim().length > 0 ? 'unknown' : 'crash';
  }
  return 'unknown';
}

function killProcessTree(child) {
  return new Promise((resolve) => {
    if (!child || !child.pid) return resolve({ killed: false });
    const pid = child.pid;
    if (IS_WIN) {
      execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, (err) => {
        resolve({ killed: !err, pid, method: 'taskkill-tree' });
      });
    } else {
      try {
        process.kill(-pid, 'SIGKILL');
        resolve({ killed: true, pid, method: 'posix-pgrp' });
      } catch (_) {
        try {
          child.kill('SIGKILL');
          resolve({ killed: true, pid, method: 'sigkill' });
        } catch (__) {
          resolve({ killed: false, pid });
        }
      }
    }
  });
}

function spawnStreamProcess({ launchPlan, args, stdinText, cwd, env, configDir, watchdogMs, onStdoutLine, onStderrLine, onWatchdog }) {
  assertSafeArgs(args);
  const resolvedCfgDir = String(configDir || (env && env.ART_CONFIG_DIR) || process.env.ART_CONFIG_DIR || '').trim();

  let effectivePlan = launchPlan;
  if (IS_WIN && effectivePlan && effectivePlan.runner === 'direct' && isWindowsBatchWrapper(effectivePlan.executable)) {
    effectivePlan = {
      runner: 'cmd',
      executable: process.env.ComSpec || 'cmd.exe',
      cmdWrapper: effectivePlan.executable
    };
  }

  const executable = effectivePlan.executable;
  let finalArgs = [...args];
  if (effectivePlan.runner === 'node') {
    finalArgs = [effectivePlan.entryScript, ...args];
  } else if (effectivePlan.runner === 'cmd') {
    const quotedArgs = args.map((a) => {
      const raw = String(a);
      if (raw.length === 0) return '""';
      if (/[\s"&|<>^()%!]/.test(raw)) {
        const escaped = raw
          .replace(/(\\*)"/g, '$1$1\\"')
          .replace(/(\\+)$/, '$1$1')
          .replace(/%/g, '"^%"');
        return `"${escaped}"`;
      }
      return raw;
    });
    const safeCmdWrapper = String(effectivePlan.cmdWrapper || '').replace(/%/g, '"^%"');
    const innerCmd = `"${safeCmdWrapper}"${quotedArgs.length ? ' ' + quotedArgs.join(' ') : ''}`;
    finalArgs = ['/d', '/s', '/c', `"${innerCmd}"`];
  }

  const childEnv = Object.assign({}, env || process.env, {
    ART_RUNNER_SUBPROCESS: '1'
  });
  if (effectivePlan.runner === 'node' && executable === process.execPath) {
    childEnv.ELECTRON_RUN_AS_NODE = '1';
  }

  const child = spawn(executable, finalArgs, {
    cwd,
    env: childEnv,
    shell: false,
    windowsVerbatimArguments: Boolean(IS_WIN && effectivePlan.runner === 'cmd'),
    detached: !IS_WIN,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  });

  const outDec = new StringDecoder('utf8');
  const errDec = new StringDecoder('utf8');
  let outRem = '';
  let errRem = '';
  let wdTimer = null;
  let stoppedByCaller = false;
  let timedOutByWatchdog = false;

  const armWatchdog = () => {
    if (!watchdogMs || watchdogMs <= 0) return;
    if (wdTimer) clearTimeout(wdTimer);
    wdTimer = setTimeout(() => {
      if (resolvedCfgDir && hasActivePreToolWait(resolvedCfgDir)) {
        armWatchdog();
        return;
      }
      timedOutByWatchdog = true;
      if (onWatchdog) onWatchdog({ pid: child.pid, idleMs: watchdogMs });
      killProcessTree(child).then(() => {
        const cleanupTimer = setTimeout(() => {
          try { if (child.stdout) child.stdout.destroy(); } catch (_) {}
          try { if (child.stderr) child.stderr.destroy(); } catch (_) {}
          try { if (child.stdin) child.stdin.destroy(); } catch (_) {}
        }, 250);
        if (cleanupTimer && typeof cleanupTimer.unref === 'function') cleanupTimer.unref();
      });
    }, watchdogMs);
  };
  armWatchdog();

  child.stdout.on('data', (buf) => {
    armWatchdog();
    outRem += outDec.write(buf);
    let idx;
    while ((idx = outRem.indexOf('\n')) !== -1) {
      const line = outRem.slice(0, idx).replace(/\r$/, '');
      outRem = outRem.slice(idx + 1);
      if (onStdoutLine) onStdoutLine(line);
    }
  });

  child.stderr.on('data', (buf) => {
    armWatchdog();
    errRem += errDec.write(buf);
    let idx;
    while ((idx = errRem.indexOf('\n')) !== -1) {
      const line = errRem.slice(0, idx).replace(/\r$/, '');
      errRem = errRem.slice(idx + 1);
      if (onStderrLine) onStderrLine(line);
    }
  });

  const done = new Promise((resolve, reject) => {
    child.on('error', (err) => {
      if (wdTimer) clearTimeout(wdTimer);
      reject(err);
    });
    child.on('close', (code) => {
      if (wdTimer) clearTimeout(wdTimer);
      const tOut = outRem + outDec.end();
      if (tOut.trim() && onStdoutLine) onStdoutLine(tOut.replace(/\r$/, ''));
      const tErr = errRem + errDec.end();
      if (tErr.trim() && onStderrLine) onStderrLine(tErr.replace(/\r$/, ''));
      resolve({ exitCode: code, stoppedByCaller, timedOutByWatchdog });
    });
  });

  child.stdin.on('error', () => {});
  if (stdinText) child.stdin.write(Buffer.from(String(stdinText), 'utf8'));
  child.stdin.end();

  return {
    pid: child.pid,
    done,
    stop: async () => {
      stoppedByCaller = true;
      if (wdTimer) clearTimeout(wdTimer);
      return killProcessTree(child);
    }
  };
}

function parseClaudeLine(line, state) {
  let obj;
  try { obj = JSON.parse(line); } catch (_) { return []; }
  if (obj.session_id && !state.sessionId) state.sessionId = obj.session_id;
  const evs = [];
  if (obj.type === 'assistant' && obj.message && Array.isArray(obj.message.content)) {
    for (const b of obj.message.content) {
      if (b.type === 'tool_use') state.sawToolOrFileActivity = true;
      if (b.type === 'text' && b.text) evs.push({ type: 'text', text: b.text });
    }
  } else if (obj.type === 'user' && obj.message && Array.isArray(obj.message.content)) {
    for (const b of obj.message.content) {
      if (b && b.type === 'tool_result') state.sawToolOrFileActivity = true;
    }
  } else if (obj.type === 'result') {
    if (obj.is_error) state.fatalError = obj.result || 'Claude returned error';
    else if (typeof obj.result === 'string' && obj.result.trim() && !state.emittedStructuredText) {
      evs.push({ type: 'text', text: obj.result });
    }
  }
  return evs;
}

function parseCodexLine(line, state) {
  let obj;
  try { obj = JSON.parse(line); } catch (_) { return []; }
  const evs = [];
  if (obj.type === 'thread.started' && obj.thread_id) state.sessionId = obj.thread_id;
  else if ((obj.type === 'item.started' || obj.type === 'item.completed') && obj.item) {
    if (obj.item.type && obj.item.type !== 'agent_message' && obj.item.type !== 'reasoning') {
      state.sawToolOrFileActivity = true;
    }
    if (obj.type === 'item.completed' && obj.item.type === 'agent_message' && obj.item.text) {
      evs.push({ type: 'text', text: obj.item.text });
    }
  } else if (obj.type === 'turn.completed') {
    state.turnCompleted = true;
  } else if (obj.type === 'turn.failed') {
    state.fatalError = (obj.error && obj.error.message) || obj.message || 'Codex turn failed';
  } else if (obj.type === 'error') {
    state.lastTransientError = (obj.error && obj.error.message) || obj.message || '';
  }
  return evs;
}

function parseCopilotLine(line, state) {
  let obj;
  try { obj = JSON.parse(line); } catch (_) { return []; }
  const evs = [];
  if (obj.type === 'session.start' && obj.data && obj.data.sessionId) {
    state.sessionId = obj.data.sessionId;
  } else if (obj.type && /^(?:tool\.|permission|file\.|shell\.)/i.test(String(obj.type))) {
    state.sawToolOrFileActivity = true;
  } else if (obj.type === 'assistant.message' && obj.data && typeof obj.data.content === 'string' && obj.data.content) {
    evs.push({ type: 'text', text: obj.data.content });
  }
  return evs;
}

function extractAntigravityJsonFields(obj, state) {
  if (!obj || typeof obj !== 'object') return [];
  const sid = obj.session_id || obj.sessionId || obj.conversation_id || obj.conversationId ||
    (obj.session && (obj.session.id || obj.session.sessionId)) || '';
  if (sid && !state.sessionId) state.sessionId = String(sid);
  if (obj.type === 'tool_use' || obj.type === 'tool_result' || (typeof obj.type === 'string' && /^(?:tool|edit|write|shell|command)/i.test(obj.type))) {
    state.sawToolOrFileActivity = true;
  }
  const evs = [];
  if (obj.is_error || obj.status === 'error' || (obj.type === 'error' && (obj.error || obj.message))) {
    const errMsg = (obj.error && obj.error.message) ||
      (typeof obj.error === 'string' ? obj.error : '') ||
      (typeof obj.result === 'string' ? obj.result : '') ||
      obj.message ||
      'Antigravity CLI error';
    state.fatalError = String(errMsg);
    return evs;
  }
  if (obj.type === 'assistant' && obj.message && Array.isArray(obj.message.content)) {
    for (const b of obj.message.content) {
      if (b && b.type === 'tool_use') state.sawToolOrFileActivity = true;
      if (b && b.type === 'text' && b.text) evs.push({ type: 'text', text: String(b.text) });
    }
    return evs;
  }
  if (obj.type === 'message' && obj.role === 'assistant' && typeof obj.content === 'string' && obj.content) {
    evs.push({ type: 'text', text: obj.content });
    return evs;
  }
  for (const field of ['response', 'result', 'output', 'text', 'reply', 'content']) {
    if (typeof obj[field] === 'string' && obj[field].trim() && (!state.emittedStructuredText || obj.type !== 'result')) {
      evs.push({ type: 'text', text: obj[field] });
      return evs;
    }
  }
  return evs;
}

function parseAntigravityLine(line, state) {
  const trimmed = stripAnsiCodes(line).trim();
  if (!trimmed || !trimmed.startsWith('{') || !trimmed.endsWith('}')) return [];
  let obj;
  try { obj = JSON.parse(trimmed); } catch (_) { return []; }
  return extractAntigravityJsonFields(obj, state);
}

function parseGeminiLine(line, state) {
  let obj;
  try { obj = JSON.parse(line); } catch (_) { return []; }
  if (obj.session_id && !state.sessionId) state.sessionId = obj.session_id;
  if (obj.type === 'tool_use' || obj.type === 'tool_result') {
    state.sawToolOrFileActivity = true;
  }
  const evs = [];
  if (obj.type === 'message' && obj.role === 'assistant' && obj.content) {
    evs.push({ type: 'text', text: obj.content });
  } else if (obj.type === 'result' && obj.status === 'error') {
    state.fatalError = (obj.error && obj.error.message) || 'Gemini CLI error';
  }
  return evs;
}

function buildOpenCodePermissionJson(effectiveMode) {
  if (effectiveMode === 'read') {
    return JSON.stringify({
      '*': 'deny',
      read: 'allow',
      glob: 'allow',
      grep: 'allow',
      list: 'allow',
      lsp: 'allow',
      todoread: 'allow',
      edit: 'deny',
      bash: 'deny',
      task: 'deny',
      webfetch: 'deny',
      external_directory: 'deny'
    });
  }
  return JSON.stringify({
    '*': 'allow',
    bash: 'deny',
    external_directory: 'deny'
  });
}

function parseManifestCliLine(rawLine, state) {
  const clean = stripAnsiCodes(rawLine);
  const trimmed = clean.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object') {
        const sid = obj.session_id || obj.sessionID;
        if (sid && !state.sessionId) state.sessionId = sid;
        if (typeof obj.type === 'string' && /(?:tool|patch|edit|write|bash)/i.test(obj.type)) {
          state.sawToolOrFileActivity = true;
        }
        if (obj.type === 'text') {
          const txt = typeof obj.text === 'string'
            ? obj.text
            : (obj.part && typeof obj.part.text === 'string' ? obj.part.text : '');
          if (txt) {
            state.hasEmittedText = true;
            return [{ type: 'text', text: txt }];
          }
          return [];
        }
        if (obj.type === 'message' && obj.role === 'assistant' && typeof obj.content === 'string') {
          if (obj.content) {
            state.hasEmittedText = true;
            return [{ type: 'text', text: obj.content }];
          }
          return [];
        }
        if (obj.type === 'assistant' && obj.message) {
          if (typeof obj.message.content === 'string' && obj.message.content) {
            state.hasEmittedText = true;
            return [{ type: 'text', text: obj.message.content }];
          }
          if (Array.isArray(obj.message.content)) {
            const evs = [];
            for (const b of obj.message.content) {
              if (b && b.type === 'text' && typeof b.text === 'string' && b.text) {
                state.hasEmittedText = true;
                evs.push({ type: 'text', text: b.text });
              }
            }
            return evs;
          }
          return [];
        }
        if (obj.type === 'item.completed' && obj.item && obj.item.type === 'agent_message' && typeof obj.item.text === 'string') {
          if (obj.item.text) {
            state.hasEmittedText = true;
            return [{ type: 'text', text: obj.item.text }];
          }
          return [];
        }
        if (obj.type === 'result') {
          if (obj.is_error || obj.status === 'error') {
            const msg = (obj.error && obj.error.message) ||
              (typeof obj.error === 'string' ? obj.error : '') ||
              (typeof obj.result === 'string' ? obj.result : '') ||
              obj.message ||
              'CLI error';
            state.fatalError = String(msg);
            return [];
          }
          if (typeof obj.result === 'string' && obj.result.trim() && !state.hasEmittedText) {
            state.hasEmittedText = true;
            return [{ type: 'text', text: obj.result }];
          }
          return [];
        }
        if (obj.type === 'error' || obj.error) {
          const errObj = obj.error;
          const msg = (errObj && errObj.data && errObj.data.message) ||
            (errObj && errObj.message) ||
            (typeof errObj === 'string' ? errObj : '') ||
            obj.message ||
            'CLI error';
          state.fatalError = String(msg);
          return [];
        }
        if (typeof obj.type === 'string') {
          return [];
        }
      }
    } catch (_) {}
  }
  if (!trimmed) {
    if (state.hasEmittedText) state.pendingBlankLine = true;
    return [];
  }
  state.hasEmittedText = true;
  const prefix = state.pendingBlankLine ? '\n' : '';
  state.pendingBlankLine = false;
  return [{ type: 'text', text: prefix + clean }];
}

function collectGitDiffStat(workspaceDir, timeoutMs = 2500, env) {
  return new Promise((resolve) => {
    if (!workspaceDir || !fs.existsSync(workspaceDir)) return resolve('');
    const gitDir = path.join(workspaceDir, '.git');
    if (!fs.existsSync(gitDir)) return resolve('');
    const childEnv = Object.assign({}, env || process.env, {
      ART_RUNNER_SUBPROCESS: '1',
      GIT_OPTIONAL_LOCKS: '0'
    });
    execFile(
      'git',
      ['diff', '--stat'],
      { cwd: workspaceDir, timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024, env: childEnv },
      (err, stdout) => {
        if (err || !stdout) return resolve('');
        resolve(String(stdout).trim().slice(0, 2400));
      }
    );
  });
}

function buildCrossCheckPrompt({ promptText, sourceSummary, sourceIde, sourceTopic, gitDiffStat }) {
  const parts = [
    '[READ-ONLY SECOND-AGENT CROSS-CHECK]',
    'Inspect and advise only. Do NOT modify, create, or delete workspace files and do NOT run destructive shell commands.',
    `Perform a concise engineering cross-check of the primary agent output${sourceIde ? ` (${sourceIde})` : ''}${sourceTopic ? ` on "${sourceTopic}"` : ''}.`,
    'Focus on:',
    '1. Hidden bugs, race conditions, security risks, or edge cases.',
    '2. Missing validations or regressions.',
    '3. Clear verdict: APPROVE or CHANGES NEEDED with concise actionable bullets.'
  ];
  if (promptText && String(promptText).trim()) {
    parts.push('', `Reviewer focus from user: ${String(promptText).trim()}`);
  }
  if (gitDiffStat && String(gitDiffStat).trim()) {
    parts.push('', 'Workspace git diff --stat:', '```', String(gitDiffStat).trim(), '```');
  }
  if (sourceSummary && String(sourceSummary).trim()) {
    parts.push('', 'Primary agent step output:', '---', String(sourceSummary).trim().slice(0, 12000), '---');
  }
  return parts.join('\n');
}

function resolveAgentDisplay(agentId, catalog) {
  const cleanId = String(agentId || '').trim().toLowerCase();
  const local = LOCAL_AGENT_META.find((a) => a.id === cleanId);
  if (local) return { id: cleanId, label: local.label, short: local.short };
  const fromCat = (Array.isArray(catalog) ? catalog : []).find((a) => a && a.id === cleanId);
  if (fromCat) return { id: cleanId, label: fromCat.label || cleanId, short: fromCat.short || fromCat.label || cleanId };
  return { id: cleanId || 'agent', label: cleanId || 'Agent', short: cleanId || 'Agent' };
}

function formatMissingAgentSummary(agentMeta, detail) {
  const label = (agentMeta && agentMeta.label) || 'Selected agent';
  if (detail) return `${label} is not available on this PC: ${detail}`;
  const subject = /\bcli\b/i.test(label) ? label : `${label} CLI`;
  return `${subject} is not installed on this PC yet. Install it and sign in on your workstation, or pick another ready agent.`;
}

function formatAuthErrorSummary(agentMeta, rawErr, errorKind) {
  const label = (agentMeta && agentMeta.label) || 'Selected agent';
  const clean = stripAnsiCodes(rawErr || '').replace(/\s+/g, ' ').trim().slice(0, 260);
  if (errorKind === 'auth') {
    return `${label} requires sign-in or a valid API key on your PC.${clean ? ` Details: ${clean}` : ''}`;
  }
  if (errorKind === 'limit') {
    return `${label} reached its usage or rate limit.${clean ? ` Details: ${clean}` : ''}`;
  }
  if (errorKind === 'timeout') {
    return `${label} timed out without producing output and was stopped safely by watchdog.`;
  }
  return `${label} could not complete the request.${clean ? ` Details: ${clean}` : ''}`;
}

function callOpenAiCompatibleOnce({ isOllama, endpointUrl, modelName, apiKey, prompt, timeoutMs = 90000, httpRequest }) {
  function sendReq(urlStr, allowLegacyFallback) {
    return new Promise((resolve) => {
      let targetUrl;
      try {
        targetUrl = new URL(urlStr);
      } catch (_) {
        return resolve({ ok: false, errorKind: 'unknown', errorText: `Invalid endpoint URL: ${urlStr}` });
      }
      if (!isSafeManifestEndpoint(targetUrl.toString())) {
        return resolve({ ok: false, errorKind: 'denied', errorText: 'Blocked non-HTTPS external endpoint' });
      }
      if (isOllama && (targetUrl.pathname === '/' || targetUrl.pathname === '')) {
        targetUrl = new URL('/v1/chat/completions', targetUrl.origin);
      }

      const isLegacyOllamaChat = isOllama && targetUrl.pathname === '/api/chat';
      const payload = JSON.stringify({
        model: modelName,
        stream: false,
        messages: [{ role: 'user', content: prompt }]
      });
      const headers = {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload, 'utf8')
      };
      if (!isOllama && apiKey) {
        headers.Authorization = `Bearer ${apiKey}`;
      }
      if (targetUrl.hostname.toLowerCase().includes('openrouter.ai')) {
        headers['HTTP-Referer'] = 'https://prysky.com';
        headers['X-Title'] = 'Agent Remote';
      }

      const reqFn = typeof httpRequest === 'function'
        ? httpRequest
        : (u, opts, cb) => (u.protocol === 'https:' ? https : http).request(u, opts, cb);

      const req = reqFn(targetUrl, { method: 'POST', headers, timeout: timeoutMs }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          if (isOllama && allowLegacyFallback && res.statusCode === 404 && !isLegacyOllamaChat) {
            const legacyUrl = new URL('/api/chat', targetUrl.origin).toString();
            sendReq(legacyUrl, false).then(resolve);
            return;
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            const kind = classifyError({ exitCode: 1, stdoutText: `${res.statusCode} ${raw}` });
            return resolve({ ok: false, errorKind: kind, errorText: raw.slice(0, 260) });
          }
          try {
            const j = JSON.parse(raw);
            const choiceMsg = j.choices && j.choices[0] && j.choices[0].message;
            const text = (choiceMsg && (choiceMsg.content || choiceMsg.reasoning_content)) ||
              (j.message && j.message.content) ||
              j.response ||
              '';
            resolve({ ok: true, text: String(text || '').trim() });
          } catch (err) {
            resolve({ ok: false, errorKind: 'unknown', errorText: err.message });
          }
        });
      });

      if (req && typeof req.on === 'function') {
        req.on('timeout', () => {
          try { req.destroy(new Error('ETIMEDOUT: Request timed out')); } catch (_) {}
        });
        req.on('error', (err) => {
          const kind = classifyError({ exitCode: 1, stderrText: err.message });
          resolve({ ok: false, errorKind: kind, errorText: err.message });
        });
      }
      if (req && typeof req.write === 'function') req.write(payload);
      if (req && typeof req.end === 'function') req.end();
    });
  }

  return sendReq(endpointUrl, true);
}

const RUNNER_ACTIVE_LOCK_FILE = 'runner-active.json';

function writeRunnerActiveLock(configDir, payload) {
  if (!configDir) return '';
  try {
    fs.mkdirSync(configDir, { recursive: true });
    const lockPath = path.join(configDir, RUNNER_ACTIVE_LOCK_FILE);
    const tmpPath = `${lockPath}.${process.pid}.${Math.random().toString(36).slice(2, 7)}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, lockPath);
    return lockPath;
  } catch (_) {
    return '';
  }
}

function clearRunnerActiveLock(lockPath, token) {
  if (!lockPath) return;
  try {
    if (!fs.existsSync(lockPath)) return;
    const raw = fs.readFileSync(lockPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || !token || parsed.token === token || parsed.pid === process.pid) {
      fs.unlinkSync(lockPath);
    }
  } catch (_) {
    try { fs.unlinkSync(lockPath); } catch (_2) {}
  }
}

const PRETOOL_WAITING_LOCK_FILE = 'pretool-waiting.json';
const DEFAULT_RUNNER_LOCK_REFRESH_MS = 30000;

function hasActivePreToolWait(configDir, now = Date.now()) {
  if (!configDir) return false;
  try {
    const file = path.join(configDir, PRETOOL_WAITING_LOCK_FILE);
    if (!fs.existsSync(file)) return false;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Boolean(parsed && Number(parsed.expiresAt) > now);
  } catch (_) {
    return false;
  }
}

async function runAgentTask(params = {}) {
  const runnerLockDir = String(params.configDir || (params.env && params.env.ART_CONFIG_DIR) || process.env.ART_CONFIG_DIR || '').trim();
  const runnerLockToken = runnerLockDir ? `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` : '';
  const runnerLockCwd = (params.workspaceDir && fs.existsSync(params.workspaceDir)) ? params.workspaceDir : os.homedir();
  const runnerLockWatchdog = Math.max(1000, Number(params.watchdogMs) || DEFAULT_WATCHDOG_MS);
  const runnerLockStartedAt = Date.now();
  const runnerLockAgentId = String(params.agentId || '').trim().toLowerCase();
  const buildLockPayload = () => ({
    pid: process.pid,
    agentId: runnerLockAgentId,
    cwd: runnerLockCwd,
    startedAt: runnerLockStartedAt,
    expiresAt: Date.now() + runnerLockWatchdog + 60000,
    token: runnerLockToken
  });
  const runnerLockPath = runnerLockDir
    ? writeRunnerActiveLock(runnerLockDir, buildLockPayload())
    : '';
  const refreshMs = Math.max(100, Number(params.lockRefreshIntervalMs) || DEFAULT_RUNNER_LOCK_REFRESH_MS);
  const lockRefreshTimer = runnerLockPath
    ? setInterval(() => {
        writeRunnerActiveLock(runnerLockDir, buildLockPayload());
      }, refreshMs)
    : null;
  if (lockRefreshTimer && typeof lockRefreshTimer.unref === 'function') {
    lockRefreshTimer.unref();
  }
  try {
    return await runAgentTaskCore(Object.assign({}, params, runnerLockDir ? { configDir: runnerLockDir } : {}));
  } finally {
    if (lockRefreshTimer) clearInterval(lockRefreshTimer);
    if (runnerLockPath) {
      clearRunnerActiveLock(runnerLockPath, runnerLockToken);
    }
  }
}

async function runAgentTaskCore(params = {}) {
  const startedAt = Date.now();
  const agentId = String(params.agentId || '').trim().toLowerCase();
  const taskKind = params.taskKind === 'cross_check'
    ? 'cross_check'
    : (params.taskKind === 'handover' ? 'handover' : (params.taskKind === 'wake' ? 'wake' : 'prompt'));
  const validResumeId = taskKind === 'cross_check' ? '' : validateResumeSessionId(params.resumeSessionId);
  const rollingContext = taskKind === 'cross_check' ? '' : (params.rollingContext || '');
  const watchdogMs = Math.max(1000, Number(params.watchdogMs) || DEFAULT_WATCHDOG_MS);
  const envObj = params.env || process.env;
  const detectOpts = params.detectOptions || {};

  const catalog = normalizeManifestAgents(params.manifestAgents);
  const fullCatalog = catalog.length > 0 ? catalog : FALLBACK_MANIFEST_AGENTS;
  const agentMeta = resolveAgentDisplay(agentId, fullCatalog);

  const realCwd = (params.workspaceDir && fs.existsSync(params.workspaceDir))
    ? (fs.realpathSync.native ? fs.realpathSync.native(params.workspaceDir) : fs.realpathSync(params.workspaceDir))
    : os.homedir();

  const effectiveMode = taskKind === 'cross_check' ? 'read' : (params.mode === 'write' ? 'write' : 'read');
  let finalPrompt = String(params.promptText || '').trim();
  let topic = '';

  if (taskKind === 'cross_check') {
    const gitDiffStat = await collectGitDiffStat(realCwd, 2500, envObj);
    finalPrompt = buildCrossCheckPrompt({
      promptText: finalPrompt,
      sourceSummary: params.sourceSummary || '',
      sourceIde: params.sourceIde || '',
      sourceTopic: params.sourceTopic || '',
      gitDiffStat
    });
    const baseTopic = String(params.sourceTopic || 'Step review').replace(/\s+/g, ' ').trim().slice(0, 32);
    topic = `Cross-check (${agentMeta.short}): ${baseTopic}`.slice(0, 48);
  } else {
    if (!finalPrompt && taskKind === 'handover' && (params.sourceSummary || params.sourceTopic)) {
      finalPrompt = [
        '[STEP HANDOVER AFTER QUOTA / CAPACITY LIMIT]',
        `Primary agent (${params.sourceIde || 'IDE'}) hit a usage or model capacity limit${params.sourceTopic ? ` on "${params.sourceTopic}"` : ''}.`,
        'Continue and complete the pending task cleanly in the current workspace.',
        params.sourceSummary ? `\nLast step output:\n---\n${String(params.sourceSummary).slice(0, 8000)}\n---` : ''
      ].filter(Boolean).join('\n');
    }
    if (!finalPrompt) {
      return {
        ok: false,
        agentId,
        agentLabel: agentMeta.label,
        agentShort: agentMeta.short,
        taskKind,
        errorKind: 'invalid',
        topic: `${agentMeta.short}: Empty prompt`,
        summary: 'Prompt text was empty.',
        durationSec: 0
      };
    }
    if (taskKind === 'handover' && params.sourceTopic) {
      const baseTopic = String(params.sourceTopic).replace(/\s+/g, ' ').trim().slice(0, 32);
      topic = `Handover (${agentMeta.short}): ${baseTopic}`.slice(0, 48);
    } else {
      topic = [...finalPrompt.replace(/\s+/g, ' ').trim()].slice(0, 40).join('');
    }
  }

  const finishResult = (ok, summary, errorKind = '', extra = {}) => {
    const outObj = {
      ok,
      agentId,
      agentLabel: agentMeta.label,
      agentShort: agentMeta.short,
      taskKind,
      errorKind,
      topic,
      summary: String(summary || '').trim().slice(0, 24000) || (ok ? 'Completed.' : 'Agent task failed.'),
      durationSec: Math.max(0, Math.round((Date.now() - startedAt) / 1000)),
      sessionId: validateResumeSessionId(extra.sessionId) || '',
      usedResume: Boolean(extra.usedResume),
      retriedWithFallback: Boolean(extra.retriedWithFallback)
    };
    if (extra.checkpointId) outObj.checkpointId = extra.checkpointId;
    if (extra.diffMeta) outObj.diffMeta = extra.diffMeta;
    if (extra.guardStatus) outObj.guardStatus = extra.guardStatus;
    if (extra.guardAlert) outObj.guardAlert = extra.guardAlert;
    if (extra.envDriftMeta) outObj.envDriftMeta = extra.envDriftMeta;
    if (Array.isArray(extra.devPorts) && extra.devPorts.length > 0) outObj.devPorts = extra.devPorts;
    if (extra.wsHash) outObj.wsHash = extra.wsHash;
    return outObj;
  };

  const runnerCfgDir = String(params.configDir || (envObj && envObj.ART_CONFIG_DIR) || '').trim();
  let runnerCfg = null;
  if (runnerCfgDir) {
    try {
      const cfgPath = path.join(runnerCfgDir, 'config.json');
      if (fs.existsSync(cfgPath)) runnerCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    } catch (_) {}
  }

  if (
    taskKind !== 'cross_check' &&
    runnerCfgDir &&
    stepCheckpoint &&
    typeof stepCheckpoint.consumePendingUndoNote === 'function'
  ) {
    try {
      const undoNote = stepCheckpoint.consumePendingUndoNote(runnerCfgDir, {
        sessionId: validResumeId || String(params.resumeSessionId || ''),
        ws: realCwd
      });
      if (undoNote && !finalPrompt.includes('[System: the user rolled back your previous step from the phone.')) {
        finalPrompt = `${undoNote}\n\n${finalPrompt}`;
      }
    } catch (_) {}
  }

  let runnerCheckpointStart = null;
  if (runnerCfgDir && realCwd && fs.existsSync(realCwd)) {
    if (policyGuard && typeof policyGuard.capturePolicyBaseline === 'function') {
      await policyGuard.capturePolicyBaseline(runnerCfgDir, realCwd, { cfg: runnerCfg }).catch(() => {});
    }
    if (taskKind !== 'cross_check' && stepCheckpoint && typeof stepCheckpoint.captureBefore === 'function') {
      runnerCheckpointStart = await stepCheckpoint.captureBefore(runnerCfgDir, realCwd, {
        sessionId: validResumeId || '',
        envName: `runner:${agentId}`
      }).catch(() => null);
    }
  }

  const finalizeWithStage1ATelemetry = async (baseResult) => {
    if (!runnerCfgDir || !realCwd || !fs.existsSync(realCwd)) return baseResult;
    try {
      if (policyGuard && typeof policyGuard.verifyAndRestoreAtTurnEnd === 'function') {
        const gOut = await policyGuard.verifyAndRestoreAtTurnEnd(runnerCfgDir, realCwd, {
          cfg: runnerCfg,
          isRemote: true,
          platform: agentId
        });
        if (gOut && gOut.guardStatus) baseResult.guardStatus = gOut.guardStatus;
        if (gOut && Array.isArray(gOut.guardEvents) && gOut.guardEvents.length > 0) {
          baseResult.guardAlert = { restoredCount: gOut.guardEvents.length, events: gOut.guardEvents };
        }
        if (gOut && gOut.envDriftMeta) baseResult.envDriftMeta = gOut.envDriftMeta;
      }
      if (
        taskKind !== 'cross_check' &&
        runnerCheckpointStart &&
        runnerCheckpointStart.turnId &&
        stepCheckpoint &&
        typeof stepCheckpoint.sealTurn === 'function'
      ) {
        const sOut = await stepCheckpoint.sealTurn(runnerCfgDir, realCwd, {
          turnId: runnerCheckpointStart.turnId,
          checkpointId: runnerCheckpointStart.checkpointId,
          cfg: runnerCfg
        });
        if (sOut && sOut.status === 'ready') {
          baseResult.checkpointId = sOut.checkpointId;
          baseResult.diffMeta = sOut.diffMeta;
          if (runnerCfg && runnerCfg.pcToken && runnerCfg.e2eeKey && typeof stepCheckpoint.uploadStepBlobBestEffort === 'function') {
            await stepCheckpoint.uploadStepBlobBestEffort(runnerCfgDir, runnerCfg, runnerCfg.relayUrl, sOut).catch(() => {});
          }
        }
      }
      if (visualSnapshot && typeof visualSnapshot.probeWorkspaceDevPorts === 'function') {
        const dpOut = await visualSnapshot.probeWorkspaceDevPorts(runnerCfgDir, realCwd).catch(() => null);
        if (dpOut && Array.isArray(dpOut.publicPorts) && dpOut.publicPorts.length > 0) {
          baseResult.devPorts = dpOut.publicPorts;
        }
        if (dpOut && dpOut.wsHash) {
          baseResult.wsHash = dpOut.wsHash;
        }
      }
    } catch (_) {}
    return baseResult;
  };

  const executeRunnerBody = async () => {
  // 1. Local Ollama HTTP engine
  if (agentId === 'ollama') {
    let chosenModel = String(params.ollamaModel || '').trim();
    if (!chosenModel) {
      const probe = await probeOllamaTags({
        ollamaEndpoint: params.ollamaEndpoint,
        ollamaProbeFn: params.ollamaProbeFn,
        timeoutMs: 1500
      });
      if (!probe.reachable) {
        return finishResult(
          false,
          formatMissingAgentSummary(agentMeta, 'Ollama daemon is not running on 127.0.0.1:11434. Start Ollama on your PC first.'),
          'missing'
        );
      }
      if (!probe.ready) {
        return finishResult(
          false,
          formatMissingAgentSummary(agentMeta, 'Ollama is running but has 0 local models pulled. Run `ollama pull qwen2.5-coder:7b` on your PC.'),
          'missing'
        );
      }
      chosenModel = probe.selectedModel || DEFAULT_OLLAMA_MODEL;
    }
    const baseEndpoint = String(params.ollamaEndpoint || `${DEFAULT_OLLAMA_BASE}/v1/chat/completions`).trim();
    const ollamaPrompt = rollingContext ? formatRollingContextStdin(rollingContext, finalPrompt) : finalPrompt;
    const res = await callOpenAiCompatibleOnce({
      isOllama: true,
      endpointUrl: baseEndpoint,
      modelName: chosenModel,
      apiKey: '',
      prompt: ollamaPrompt,
      timeoutMs: Math.min(watchdogMs, 110000),
      httpRequest: params.httpRequest
    });
    if (!res.ok) {
      return finishResult(false, formatAuthErrorSummary(agentMeta, res.errorText, res.errorKind), res.errorKind || 'unknown');
    }
    return finishResult(true, res.text || 'Completed with no text output.');
  }

  // 2. Built-in 4 primary CLI engines (claude, codex, gemini, copilot)
  if (Object.prototype.hasOwnProperty.call(CLI_SPECS, agentId)) {
    const det = detectCliEngine(agentId, detectOpts);
    if (!det.found) {
      return finishResult(false, formatMissingAgentSummary(agentMeta), 'missing');
    }

    const supportsExactResume = !validResumeId
      ? false
      : (agentId === 'gemini'
          ? (params.geminiSupportsUuidResume === true || probeGeminiExactResumeSupport(det, envObj))
          : (agentId === 'copilot'
              ? (params.copilotSupportsExactResume === true || probeCopilotExactResumeSupport(det, envObj))
              : true));

    const runPrimaryAttempt = async (resumeIdToUse, useFallbackContext) => {
      const attemptStartedAt = Date.now();
      let args = [];
      let usageFile = null;
      const sessionUuid = resumeIdToUse || crypto.randomUUID();
      const basePromptForStdin = useFallbackContext
        ? formatRollingContextStdin(rollingContext, finalPrompt)
        : finalPrompt;
      let stdinPayload = basePromptForStdin;

      if (agentId === 'claude') {
        args = resumeIdToUse
          ? ['--resume', resumeIdToUse, '-p', '--output-format', 'stream-json', '--verbose']
          : ['-p', '--output-format', 'stream-json', '--verbose'];
        if (effectiveMode === 'read') {
          args.push('--permission-mode', 'plan', '--disallowedTools', 'Edit,Write,MultiEdit,NotebookEdit,Bash');
        } else {
          args.push('--permission-mode', 'acceptEdits', '--disallowedTools', 'Bash');
        }
      } else if (agentId === 'codex') {
        // Parent `codex exec` flags (-C, --sandbox, -c approval_policy, --json) MUST precede `resume <id> -`
        args = ['exec', '--json', '-C', realCwd, '--skip-git-repo-check'];
        if (effectiveMode === 'read') {
          args.push('-c', 'approval_policy="never"', '--sandbox', 'read-only');
        } else {
          args.push('-c', 'approval_policy="never"', '--sandbox', 'workspace-write');
          stdinPayload = `[POLICY: Read and edit files inside the current workspace folder only; do not run destructive shell commands]\n\n${basePromptForStdin}`;
        }
        if (resumeIdToUse) {
          args.push('resume', resumeIdToUse, '-');
        } else {
          args.push('-');
        }
      } else if (agentId === 'copilot') {
        usageFile = path.join(os.tmpdir(), `ar-cop-usage-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.json`);
        // Use `--resume=<id>` when continuing an existing session so expired/missing sessions fail fast
        // to rollingContext instead of `--session-id` silently creating an empty new session.
        const copilotSessionArgs = resumeIdToUse
          ? [`--resume=${resumeIdToUse}`]
          : ['--session-id', sessionUuid];
        args = [
          '-p', '',
          '--output-format', 'json',
          '--no-ask-user',
          '--no-eager-powershell-resolution',
          ...copilotSessionArgs,
          '--usage-output-file', usageFile
        ];
        if (effectiveMode === 'read') {
          args.push('--disable-builtin-mcps', '--deny-tool', 'write', '--deny-tool', 'shell');
        } else {
          args.push('--allow-tool', 'write', '--deny-tool', 'shell');
        }
      } else if (agentId === 'antigravity') {
        const agyMode = (taskKind === 'cross_check' || params.mode === 'read') ? 'plan' : 'auto';
        args = resumeIdToUse
          ? ['--resume', resumeIdToUse, '-p', '--output-format', 'json', '--mode', agyMode]
          : ['-p', '--output-format', 'json', '--mode', agyMode];
      } else if (agentId === 'gemini') {
        args = resumeIdToUse
          ? ['--resume', resumeIdToUse, '--skip-trust', '-p', '', '--output-format', 'stream-json', '--approval-mode', effectiveMode === 'read' ? 'plan' : 'auto_edit']
          : ['--skip-trust', '-p', '', '--output-format', 'stream-json', '--approval-mode', effectiveMode === 'read' ? 'plan' : 'auto_edit'];
      }

      const state = {
        sessionId: agentId === 'copilot' ? sessionUuid : null,
        sawToolOrFileActivity: false,
        stdoutLines: [],
        stderrLines: [],
        textChunks: [],
        emittedStructuredText: false,
        turnCompleted: false,
        fatalError: '',
        lastTransientError: ''
      };

      try {
        const proc = spawnStreamProcess({
          launchPlan: det.launchPlan,
          args,
          stdinText: stdinPayload,
          cwd: realCwd,
          env: envObj,
          configDir: params.configDir,
          watchdogMs,
          onStdoutLine: (line) => {
            state.stdoutLines.push(line);
            let evs = [];
            if (agentId === 'antigravity') evs = parseAntigravityLine(line, state);
            else if (agentId === 'claude') evs = parseClaudeLine(line, state);
            else if (agentId === 'codex') evs = parseCodexLine(line, state);
            else if (agentId === 'copilot') evs = parseCopilotLine(line, state);
            else if (agentId === 'gemini') evs = parseGeminiLine(line, state);
            for (const ev of evs) {
              if (ev.type === 'text' && ev.text) {
                state.emittedStructuredText = true;
                state.textChunks.push(ev.text);
              }
            }
          },
          onStderrLine: (line) => {
            state.stderrLines.push(stripAnsiCodes(line));
          }
        });

        const res = await proc.done;
        if (agentId === 'antigravity' && !state.emittedStructuredText && state.stdoutLines.length > 0) {
          const joinedJson = stripAnsiCodes(state.stdoutLines.join('\n')).trim();
          if (joinedJson.startsWith('{') && joinedJson.endsWith('}')) {
            try {
              const parsedRoot = JSON.parse(joinedJson);
              const rootEvs = extractAntigravityJsonFields(parsedRoot, state);
              for (const ev of rootEvs) {
                if (ev.type === 'text' && ev.text) {
                  state.emittedStructuredText = true;
                  state.textChunks.push(ev.text);
                }
              }
            } catch (_) {}
          }
        }
        if (usageFile && fs.existsSync(usageFile)) {
          try { fs.unlinkSync(usageFile); } catch (_) {}
        }
        return {
          okSpawn: true,
          res,
          state,
          elapsedMs: Date.now() - attemptStartedAt
        };
      } catch (err) {
        if (usageFile && fs.existsSync(usageFile)) {
          try { fs.unlinkSync(usageFile); } catch (_) {}
        }
        return {
          okSpawn: false,
          err,
          state,
          elapsedMs: Date.now() - attemptStartedAt
        };
      }
    };

    const canAttemptNativeResume = Boolean(validResumeId && supportsExactResume);
    let usedNativeResume = canAttemptNativeResume;
    let didFallbackRetry = false;
    let attempt = await runPrimaryAttempt(
      canAttemptNativeResume ? validResumeId : '',
      !canAttemptNativeResume && Boolean(rollingContext)
    );

    if (canAttemptNativeResume) {
      const codexFailedFirst = agentId === 'codex' && attempt.okSpawn && !attempt.state.turnCompleted && Boolean(attempt.state.lastTransientError);
      const firstFailed = !attempt.okSpawn ||
        (attempt.res && !attempt.res.timedOutByWatchdog && (attempt.res.exitCode !== 0 || Boolean(attempt.state.fatalError) || codexFailedFirst));
      if (firstFailed && !(attempt.res && attempt.res.timedOutByWatchdog)) {
        const errSrcFirst = !attempt.okSpawn
          ? (attempt.err && attempt.err.message ? attempt.err.message : '')
          : (attempt.state.fatalError || attempt.state.lastTransientError || attempt.state.stderrLines.join('\n') || attempt.state.stdoutLines.join('\n'));
        if (isEarlyResumeRetryable({
          elapsedMs: attempt.elapsedMs,
          sawToolOrFileActivity: attempt.state.sawToolOrFileActivity,
          emittedStructuredText: attempt.state.emittedStructuredText,
          errSource: errSrcFirst
        })) {
          usedNativeResume = false;
          didFallbackRetry = true;
          attempt = await runPrimaryAttempt('', Boolean(rollingContext));
        }
      }
    }

    if (!attempt.okSpawn) {
      return finishResult(false, formatAuthErrorSummary(agentMeta, attempt.err ? attempt.err.message : 'Spawn error', 'unknown'), 'unknown');
    }

    const { res, state } = attempt;
    if (res.timedOutByWatchdog) {
      return finishResult(false, formatAuthErrorSummary(agentMeta, '', 'timeout'), 'timeout');
    }

    const codexFailed = agentId === 'codex' && !state.turnCompleted && Boolean(state.lastTransientError);
    if (res.exitCode !== 0 || Boolean(state.fatalError) || codexFailed) {
      const errSource = state.fatalError || state.lastTransientError || state.stderrLines.join('\n') || state.stdoutLines.join('\n');
      const kind = classifyError({
        exitCode: res.exitCode,
        stderrText: state.stderrLines.join('\n'),
        stdoutText: errSource
      });
      return finishResult(false, formatAuthErrorSummary(agentMeta, errSource, kind), kind);
    }

    let outText = state.textChunks.join('\n\n').trim();
    if (!outText && state.stdoutLines.length > 0) {
      const plainLines = state.stdoutLines
        .map((l) => stripAnsiCodes(l).trim())
        .filter((l) => l && !(l.startsWith('{') && l.endsWith('}')));
      outText = plainLines.join('\n').trim();
    }
    return finishResult(true, outText || 'Completed.', '', {
      sessionId: state.sessionId || (usedNativeResume ? validResumeId : ''),
      usedResume: usedNativeResume,
      retriedWithFallback: didFallbackRetry
    });
  }

  // 3. Manifest CLI or OpenAI-compatible agent (opencode, dsh, kiro, deepseek, doubao, qwen, etc.)
  const manifestAgent = fullCatalog.find((a) => a && a.id === agentId) ||
    FALLBACK_MANIFEST_AGENTS.find((a) => a && a.id === agentId);

  if (!manifestAgent) {
    return finishResult(false, formatMissingAgentSummary(agentMeta, `Unknown agent "${agentId}".`), 'missing');
  }

  if (manifestAgent.type === 'cli') {
    const cliDetectOpts = detectOpts.env ? detectOpts : Object.assign({}, detectOpts, { env: envObj });
    const det = detectManifestCliAgent(manifestAgent, cliDetectOpts);
    if (!det.found) {
      return finishResult(false, formatMissingAgentSummary(agentMeta), 'missing');
    }
    const baseArgs = Array.isArray(manifestAgent.cliArgs) && manifestAgent.cliArgs.length > 0
      ? manifestAgent.cliArgs.slice()
      : ['chat', '--no-interactive'];

    const supportsManifestResume = manifestAgent.id === 'opencode';

    const runManifestAttempt = async (resumeIdToUse, useFallbackContext) => {
      const attemptStartedAt = Date.now();
      const bodyPrompt = useFallbackContext
        ? formatRollingContextStdin(rollingContext, finalPrompt)
        : finalPrompt;
      const promptPayload = effectiveMode === 'read'
        ? `[POLICY: READ-ONLY ADVICE MODE - inspect and advise only; do NOT modify files or run destructive shell commands]\n\n${bodyPrompt}`
        : `[POLICY: Read and edit files inside the current workspace folder only; do not run arbitrary shell commands]\n\n${bodyPrompt}`;

      const argsWithSession = resumeIdToUse ? [...baseArgs, '--session', resumeIdToUse] : baseArgs.slice();
      // Never pass rolling context via CLI argument (Windows .cmd 8191-char limit); use stdin whenever context is present
      const deliverAsArg = !useFallbackContext &&
        manifestAgent.promptDelivery === 'arg' &&
        det.launchPlan.runner !== 'cmd' &&
        promptPayload.length <= 7000;
      const finalArgs = deliverAsArg ? [...argsWithSession, promptPayload] : argsWithSession;
      const stdinText = deliverAsArg ? '' : promptPayload;

      const state = {
        sessionId: null,
        sawToolOrFileActivity: false,
        stdoutLines: [],
        stderrLines: [],
        textChunks: [],
        hasEmittedText: false,
        pendingBlankLine: false,
        fatalError: ''
      };

      const cliEnv = Object.assign({}, envObj);
      if (manifestAgent.id === 'opencode' && !cliEnv.OPENCODE_PERMISSION) {
        cliEnv.OPENCODE_PERMISSION = buildOpenCodePermissionJson(effectiveMode);
      }

      try {
        const proc = spawnStreamProcess({
          launchPlan: det.launchPlan,
          args: finalArgs,
          stdinText,
          cwd: realCwd,
          env: cliEnv,
          configDir: params.configDir,
          watchdogMs,
          onStdoutLine: (line) => {
            state.stdoutLines.push(line);
            const evs = parseManifestCliLine(line, state);
            for (const ev of evs) {
              if (ev.type === 'text' && ev.text) state.textChunks.push(ev.text);
            }
          },
          onStderrLine: (line) => {
            state.stderrLines.push(stripAnsiCodes(line));
          }
        });
        const res = await proc.done;
        return { okSpawn: true, res, state, elapsedMs: Date.now() - attemptStartedAt };
      } catch (err) {
        return { okSpawn: false, err, state, elapsedMs: Date.now() - attemptStartedAt };
      }
    };

    const canResumeManifest = Boolean(validResumeId && supportsManifestResume);
    let usedNativeResume = canResumeManifest;
    let didFallbackRetry = false;
    let attempt = await runManifestAttempt(
      canResumeManifest ? validResumeId : '',
      !canResumeManifest && Boolean(rollingContext)
    );

    if (canResumeManifest) {
      const firstFailed = !attempt.okSpawn ||
        (attempt.res && !attempt.res.timedOutByWatchdog && (Boolean(attempt.state.fatalError) || (attempt.res.exitCode !== 0 && attempt.state.textChunks.length === 0)));
      if (firstFailed && !(attempt.res && attempt.res.timedOutByWatchdog)) {
        const errSrcFirst = !attempt.okSpawn
          ? (attempt.err && attempt.err.message ? attempt.err.message : '')
          : (attempt.state.fatalError || attempt.state.stderrLines.join('\n') || attempt.state.stdoutLines.map(stripAnsiCodes).join('\n'));
        if (isEarlyResumeRetryable({
          elapsedMs: attempt.elapsedMs,
          sawToolOrFileActivity: attempt.state.sawToolOrFileActivity,
          emittedStructuredText: attempt.state.hasEmittedText,
          errSource: errSrcFirst
        })) {
          usedNativeResume = false;
          didFallbackRetry = true;
          attempt = await runManifestAttempt('', Boolean(rollingContext));
        }
      }
    }

    if (!attempt.okSpawn) {
      return finishResult(false, formatAuthErrorSummary(agentMeta, attempt.err ? attempt.err.message : 'Spawn error', 'unknown'), 'unknown');
    }

    const { res, state } = attempt;
    if (res.timedOutByWatchdog) {
      return finishResult(false, formatAuthErrorSummary(agentMeta, '', 'timeout'), 'timeout');
    }
    if (Boolean(state.fatalError) || (res.exitCode !== 0 && state.textChunks.length === 0)) {
      const errSource = state.fatalError || state.stderrLines.join('\n') || state.stdoutLines.map(stripAnsiCodes).join('\n');
      const kind = classifyError({
        exitCode: res.exitCode || 1,
        stderrText: state.stderrLines.join('\n'),
        stdoutText: errSource
      });
      return finishResult(false, formatAuthErrorSummary(agentMeta, errSource, kind), kind);
    }
    return finishResult(true, state.textChunks.join('\n').trim() || 'Completed.', '', {
      sessionId: state.sessionId || (usedNativeResume ? validResumeId : ''),
      usedResume: usedNativeResume,
      retriedWithFallback: didFallbackRetry
    });
  }

  // OpenAI-compatible manifest API agent
  const apiKey = manifestAgent.envKey && envObj[manifestAgent.envKey]
    ? String(envObj[manifestAgent.envKey]).trim()
    : '';
  if (manifestAgent.envKey && !apiKey) {
    return finishResult(
      false,
      `${agentMeta.label} requires environment variable ${manifestAgent.envKey} to be set on your PC.`,
      'auth'
    );
  }

  const apiPrompt = rollingContext ? formatRollingContextStdin(rollingContext, finalPrompt) : finalPrompt;
  const res = await callOpenAiCompatibleOnce({
    isOllama: false,
    endpointUrl: manifestAgent.endpoint,
    modelName: manifestAgent.defaultModel || (manifestAgent.models && manifestAgent.models[0]) || 'gpt-4o-mini',
    apiKey,
    prompt: apiPrompt,
    timeoutMs: Math.min(watchdogMs, 110000),
    httpRequest: params.httpRequest
  });
  if (!res.ok) {
    return finishResult(false, formatAuthErrorSummary(agentMeta, res.errorText, res.errorKind), res.errorKind || 'unknown');
  }
  return finishResult(true, res.text || 'Completed.');
  };

  const baseResult = await executeRunnerBody();
  return finalizeWithStage1ATelemetry(baseResult);
}

module.exports = {
  CN_CLOUD_AGENT_IDS,
  FALLBACK_MANIFEST_AGENTS,
  LOCAL_AGENT_META,
  DEFAULT_WATCHDOG_MS,
  DEFAULT_OLLAMA_MODEL,
  assertSafeArgs,
  classifyError,
  detectCliEngine,
  detectManifestCliAgent,
  normalizeManifestAgents,
  mergeWithFallbackManifestAgents,
  filterManifestAgentsForEdition,
  buildOpenCodePermissionJson,
  parseManifestCliLine,
  probeOllamaTags,
  parseOllamaTagsPayload,
  detectAllAgentsSnapshot,
  buildCrossCheckPrompt,
  validateResumeSessionId,
  formatRollingContextStdin,
  isEarlyResumeRetryable,
  hasActivePreToolWait,
  runAgentTask
};
