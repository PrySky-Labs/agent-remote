'use strict';
/**
 * Autonomous Background Receiver (`away-watcher.js` - Stage 2).
 *
 * Pure Node.js, 100% ASCII, zero external npm packages, zero editor API imports.
 *
 * Responsibilities:
 *  1. `--boot` trampoline: spawns detached `away-watcher.js` with `windowsHide: true` in <20ms and exits 0.
 *  2. Single-instance lock (`<cfgDir>/away-watcher.lock`) + status file (`<cfgDir>/away-watcher-state.json`).
 *  3. Exits cleanly (0 idle sockets) if `awayWatcherEnabled !== true`, `enabled === false`, or unpaired.
 *  4. Connects an idle sleeping WebSocket (`/v2/ws?deviceId=...&role=watcher`) with `{ type: 'auth', role: 'watcher' }`,
 *     50s `'ping'` heartbeat, 2s..30s jittered reconnect, indefinite AC `keep-awake` (<20% battery auto-release),
 *     6h `/v2/hook-manifest` version check, and clean RFC-6455 close frame (`0x88`) on shutdown for <=1s sleep status.
 *  5. Yields 2.5s to an open classic IDE window (`ide-alive.json` + `poller-leader.json`), never intercepts `Stop`
 *     wait replies (`role: 'pc'`), and executes `agent_task`, `pending_prompt`, and `open_product_task` when IDE is
 *     closed using its own isolated E2EE sequence stream (`senderId: 'watcher'`, `seq-out-watcher.json`), marking
 *     `phone-inbox.jsonl` items with `alreadyExecutedInBackground: true` (`claimedEnv: 'away_watcher'`).
 */

if (process.argv.includes('--boot')) {
  const { spawn } = require('child_process');
  const filteredArgs = process.argv.slice(2).filter((a) => a !== '--boot');
  try {
    const child = spawn(process.execPath, [__filename, ...filteredArgs], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' })
    });
    if (child && typeof child.unref === 'function') child.unref();
  } catch (_) {}
  process.exit(0);
}

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

function requireSiblingOrFallback(candidates) {
  for (const rel of candidates) {
    try {
      return require(path.join(__dirname, rel));
    } catch (_) {}
  }
  throw new Error(`away-watcher: missing required module (${candidates[0]})`);
}

const e2ee = requireSiblingOrFallback(['./e2ee', '../shared/e2ee']);
const phoneInbox = requireSiblingOrFallback(['./phone-inbox']);
const recentWorkspaces = requireSiblingOrFallback(['./recent-workspaces']);
const reactivationLedger = requireSiblingOrFallback(['./reactivation-ledger']);
const runner = requireSiblingOrFallback(['./multi-agent-runner', '../lib/multi-agent-runner', '../extension/lib/multi-agent-runner']);
const coord = requireSiblingOrFallback(['./multi-window-coord', '../lib/multi-window-coord', '../extension/lib/multi-window-coord']);
const keepAwakeLib = requireSiblingOrFallback(['./keep-awake', '../lib/keep-awake', '../extension/lib/keep-awake']);
let stepCheckpoint = null;
try { stepCheckpoint = requireSiblingOrFallback(['./step-checkpoint']); } catch (_) {}
let policyGuard = null;
try { policyGuard = requireSiblingOrFallback(['./policy-guard']); } catch (_) {}

let HOOK_I18N = null;
try {
  HOOK_I18N = requireSiblingOrFallback(['./hook-i18n.json']);
} catch (_) {
  HOOK_I18N = {};
}

const HOOK_VERSION = '2.1.2';
const HOOK_BUILD = 2102;
const DEFAULT_RELAY_URL = 'https://remote.prysky.com';
const PING_INTERVAL_MS = 50 * 1000;
const HOOK_MANIFEST_CHECK_MS = 6 * 60 * 60 * 1000;
const AGENTS_SYNC_INTERVAL_MS = 15 * 60 * 1000;
const STOP_POLL_MS = 200;
const DEFAULT_KEEPAWAKE_SYNC_MS = 60 * 1000;
const DEFAULT_RELOAD_CHECK_MS = 5000;
const DEFAULT_IDE_YIELD_MS = 2500;
const DEFAULT_PROMPT_YIELD_MS = 1500;
const BOOT_CLOCK_JITTER_MS = 5000;

const HOT_RELOAD_WATCHED_FILES = [
  'away-watcher.js',
  'phone-inbox.js',
  'step-checkpoint.js',
  'policy-guard.js',
  'visual-snapshot.js',
  'multi-agent-runner.js',
  'multi-window-coord.js',
  'keep-awake.js'
];

function getOsBootEpochMs(nowMs = Date.now(), uptimeSec = os.uptime()) {
  const upMs = Math.max(0, Math.floor((Number(uptimeSec) || 0) * 1000));
  if (upMs <= 0) return 0;
  return Math.max(0, Number(nowMs) - upMs - BOOT_CLOCK_JITTER_MS);
}

function isWatcherLockFreshForCurrentBoot(lockObj, opts = {}) {
  if (!lockObj || typeof lockObj !== 'object') return false;
  const pid = Number(lockObj.pid) || 0;
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const nowMs = Number(opts.nowMs) > 0 ? Number(opts.nowMs) : Date.now();
  const uptimeSec = opts.uptimeSec !== undefined ? Number(opts.uptimeSec) : os.uptime();
  const bootEpochMs = getOsBootEpochMs(nowMs, uptimeSec);
  const startedAt = Number(lockObj.startedAt) || 0;
  if (bootEpochMs > 0 && (startedAt <= 0 || startedAt < bootEpochMs)) {
    return false;
  }
  const pidCheck = typeof opts.isPidAliveFn === 'function' ? opts.isPidAliveFn : coord.isPidAlive;
  return Boolean(pidCheck(pid));
}

function computeRuntimeBundleHash(runtimeDir = __dirname) {
  try {
    const hash = crypto.createHash('sha256');
    let count = 0;
    for (const name of HOT_RELOAD_WATCHED_FILES) {
      const p = name === 'away-watcher.js' ? __filename : path.join(runtimeDir, name);
      if (!fs.existsSync(p)) continue;
      const buf = fs.readFileSync(p);
      if (buf.length === 0) return '';
      hash.update(name + '\0');
      hash.update(buf);
      count++;
    }
    return count > 0 ? hash.digest('hex') : '';
  } catch (_) {
    return '';
  }
}

function computeRuntimeReloadSignature(runtimeDir = __dirname, cfgDir = runtimeDir) {
  try {
    // Theme C (2B-R2-2 & 2B-R2-3): Never hot-reload while `runtime-update.lock` or `runtime-staging` is active!
    for (const d of [cfgDir, runtimeDir]) {
      if (!d) continue;
      if (fs.existsSync(path.join(d, 'runtime-update.lock')) || fs.existsSync(path.join(d, 'runtime-staging'))) {
        return '';
      }
    }
    const bundleHash = computeRuntimeBundleHash(runtimeDir);
    if (!bundleHash) return '';
    const manifestPath = path.join(cfgDir || runtimeDir, 'runtime-manifest.json');
    if (fs.existsSync(manifestPath)) {
      const manRaw = fs.readFileSync(manifestPath, 'utf8').trim();
      if (!manRaw) return '';
      const parsed = JSON.parse(manRaw);
      if (!parsed || typeof parsed !== 'object' || !parsed.version) return '';
      const manSig = crypto.createHash('sha256').update(manRaw, 'utf8').digest('hex');
      return `${manSig}:${bundleHash}`;
    }
    return bundleHash;
  } catch (_) {
    return '';
  }
}

const ALLOWED_FAMILY_PRODUCTS = {
  quota: { key: 'quota', extId: 'PRYSKY-Studio.token-limits-monitor', url: 'https://prysky.com/extensions/ai-usage-cost-quota/' },
  mic: { key: 'mic', extId: 'PRYSKY-Studio.gemini-voice-mic', url: 'https://prysky.com/extensions/ai-voice-mic/' },
  chat: { key: 'chat', extId: 'PRYSKY-Studio.ai-multi-chat', url: 'https://prysky.com/extensions/ai-multi-chat/' },
  secrets: { key: 'secrets', extId: 'PRYSKY-Studio.cloak-env-secrets', url: 'https://prysky.com/extensions/hide-env-secrets/' },
  tokens: { key: 'tokens', extId: 'PRYSKY-Studio.context-copy-tokens', url: 'https://prysky.com/extensions/token-saver/' },
  sync: { key: 'sync', extId: 'PRYSKY-Studio.settings-sync-ide', url: 'https://prysky.com/extensions/ide-settings-sync/' },
  format: { key: 'format', extId: 'PRYSKY-Studio.format-layout-toggles', url: 'https://prysky.com/extensions/format-layout-toggles/' },
  pack: { key: 'pack', extId: 'PRYSKY-Studio.ai-agent-pack', url: 'https://prysky.com/extensions/ai-agent-pack/' },
  'prysky-studio.token-limits-monitor': { key: 'quota', extId: 'PRYSKY-Studio.token-limits-monitor', url: 'https://prysky.com/extensions/ai-usage-cost-quota/' },
  'prysky-studio.ai-usage-cost-quota': { key: 'quota', extId: 'PRYSKY-Studio.token-limits-monitor', url: 'https://prysky.com/extensions/ai-usage-cost-quota/' },
  'prysky-studio.gemini-voice-mic': { key: 'mic', extId: 'PRYSKY-Studio.gemini-voice-mic', url: 'https://prysky.com/extensions/ai-voice-mic/' },
  'prysky-studio.ai-voice-mic': { key: 'mic', extId: 'PRYSKY-Studio.gemini-voice-mic', url: 'https://prysky.com/extensions/ai-voice-mic/' },
  'prysky-studio.ai-multi-chat': { key: 'chat', extId: 'PRYSKY-Studio.ai-multi-chat', url: 'https://prysky.com/extensions/ai-multi-chat/' },
  'prysky-studio.ai-multichat': { key: 'chat', extId: 'PRYSKY-Studio.ai-multi-chat', url: 'https://prysky.com/extensions/ai-multi-chat/' },
  'prysky-studio.cloak-env-secrets': { key: 'secrets', extId: 'PRYSKY-Studio.cloak-env-secrets', url: 'https://prysky.com/extensions/hide-env-secrets/' },
  'prysky-studio.context-copy-tokens': { key: 'tokens', extId: 'PRYSKY-Studio.context-copy-tokens', url: 'https://prysky.com/extensions/token-saver/' },
  'prysky-studio.settings-sync-ide': { key: 'sync', extId: 'PRYSKY-Studio.settings-sync-ide', url: 'https://prysky.com/extensions/ide-settings-sync/' },
  'prysky-studio.format-layout-toggles': { key: 'format', extId: 'PRYSKY-Studio.format-layout-toggles', url: 'https://prysky.com/extensions/format-layout-toggles/' },
  'prysky-studio.ai-agent-pack': { key: 'pack', extId: 'PRYSKY-Studio.ai-agent-pack', url: 'https://prysky.com/extensions/ai-agent-pack/' },
  'prysky-studio.ai-agent-remote-control': { key: 'remote', extId: 'PRYSKY-Studio.ai-agent-remote-control', url: 'https://prysky.com/extensions/ai-agent-remote-control/' }
};

function isPublicBridgeDir(dirPath) {
  const d = String(dirPath || __dirname);
  const base = path.basename(d);
  const parentBase = path.basename(path.dirname(d));
  return base === '.agent-remote' || parentBase === 'agent-remote';
}

function getConfigDir() {
  if (process.env.ART_CONFIG_DIR) return String(process.env.ART_CONFIG_DIR);
  if (fs.existsSync(path.join(__dirname, 'config.json'))) return __dirname;
  const home = os.homedir();
  const legacySuffix = ['agent', 'remote', 'tele' + 'gram'].join('-');
  const existingIdeDir = path.join(home, `.${legacySuffix}`);
  if (fs.existsSync(path.join(existingIdeDir, 'config.json'))) return existingIdeDir;
  const existingPubDir = path.join(home, '.agent-remote');
  if (fs.existsSync(path.join(existingPubDir, 'config.json'))) return existingPubDir;
  return isPublicBridgeDir(__dirname) ? existingPubDir : existingIdeDir;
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

function patchConfig(cfgDir, patch) {
  try {
    const cfgPath = path.join(cfgDir, 'config.json');
    const prev = readJsonSafe(cfgPath);
    if (!prev || typeof prev !== 'object') return null;
    const next = Object.assign({}, prev, patch || {});
    coord.writeJsonAtomicSync(cfgPath, next);
    return next;
  } catch (_) {
    return null;
  }
}

function resolveTrustedRelayUrl(rawUrl) {
  const clean = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!clean || clean === DEFAULT_RELAY_URL) return DEFAULT_RELAY_URL;
  if (/^http:\/\/(?:127\.0\.0\.1|localhost):\d{2,5}$/.test(clean)) return clean;
  return null;
}

function buildWatcherUserAgent(cfg) {
  const ver = String((cfg && cfg.extVersion) || phoneInbox.HOOK_VERSION || HOOK_VERSION).replace(/[^0-9A-Za-z._-]/g, '') || HOOK_VERSION;
  if (cfg && cfg.telemetryEnabled === false) {
    return `PRYSKY-Studio-AgentRemote/${ver} (BackgroundWatcher)`;
  }
  const ed = String((cfg && cfg.edition) || 'intl').replace(/[^0-9A-Za-z_-]/g, '') || 'intl';
  const st = (cfg && cfg.store === 'ms') ? 'ms' : 'ovsx';
  const coh = (cfg && (cfg.cohort === 'd0' || cfg.cohort === 'legacy' || cfg.cohort === 'ret')) ? cfg.cohort : 'ret';
  return `PRYSKY-Studio-AgentRemote/${ver} (BackgroundWatcher; edition=${ed}; store=${st}; cohort=${coh})`;
}

function resolveWatcherLocale(cfg) {
  const explicit = String((cfg && cfg.uiLang) || '').trim().toLowerCase();
  if (explicit && explicit !== 'auto') {
    if (explicit.startsWith('zh')) return 'zh-cn';
    if (explicit.startsWith('pt')) return 'pt-br';
    const short = explicit.slice(0, 2);
    if (['en', 'ru', 'es', 'de', 'fr', 'ja', 'ko', 'tr'].includes(short)) return short;
  }
  const envLang = String(process.env.LC_ALL || process.env.LANG || '').toLowerCase();
  if (envLang.startsWith('ru')) return 'ru';
  if (envLang.startsWith('zh')) return 'zh-cn';
  if (envLang.startsWith('pt')) return 'pt-br';
  for (const c of ['es', 'de', 'fr', 'ja', 'ko', 'tr']) {
    if (envLang.startsWith(c)) return c;
  }
  return 'en';
}

function buildCompactWatcherPush({ summary, projectName, agentShort, isError, locale }) {
  const dict = (HOOK_I18N && HOOK_I18N.pushPager && HOOK_I18N.pushPager[locale]) ||
    (HOOK_I18N && HOOK_I18N.pushPager && HOOK_I18N.pushPager.en) || {
      titleReady: 'Agent step ready',
      titleLimit: 'Agent hit a limit',
      fullReady: 'Full answer ready in console.'
    };
  const titleBase = isError ? (dict.titleLimit || 'Agent notice') : (dict.titleReady || 'Agent step ready');
  const title = `${agentShort || 'Agent'} \u00B7 ${projectName || 'Workspace'} \u2014 ${titleBase}`.slice(0, 110);
  const firstLine = String(summary || '').replace(/\s+/g, ' ').trim().slice(0, 150) || (dict.fullReady || 'Ready in console.');
  return { title, body: firstLine };
}

function httpJsonRequest(method, urlStr, headers = {}, bodyObj = undefined, timeoutMs = 4500) {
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
      if (req) {
        try { req.destroy(); } catch (_) {}
      }
      finish({ ok: false, status: 0, data: null, networkError: true });
    }, Math.max(200, timeoutMs));

    try {
      const u = new URL(urlStr);
      const mod = u.protocol === 'https:' ? https : http;
      const bodyStr = bodyObj !== undefined ? JSON.stringify(bodyObj) : null;
      const reqHeaders = Object.assign({}, headers);
      if (bodyStr !== null) {
        reqHeaders['Content-Type'] = 'application/json';
        reqHeaders['Content-Length'] = String(Buffer.byteLength(bodyStr, 'utf8'));
      }
      req = mod.request({
        hostname: u.hostname,
        port: u.port || (mod === https ? 443 : 80),
        path: u.pathname + u.search,
        method,
        headers: reqHeaders
      }, (res) => {
        const status = Number(res.statusCode) || 0;
        const ok = status >= 200 && status < 300;
        const chunks = [];
        let total = 0;
        res.on('data', (c) => {
          const b = Buffer.isBuffer(c) ? c : Buffer.from(String(c));
          total += b.length;
          if (total <= 1048576) chunks.push(b);
        });
        res.on('end', () => {
          let data = null;
          if (chunks.length > 0 && total <= 1048576) {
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

// Full RFC-6455 masked client frame builder (<126, 16-bit 126..65535, 64-bit >=65536)
function buildMaskedWsFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf || ''), 'utf8');
  const len = payload.length;
  const mask = crypto.randomBytes(4);
  let header;
  if (len < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | len;
    mask.copy(header, 2);
  } else if (len < 65536) {
    header = Buffer.alloc(8);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    mask.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    mask.copy(header, 10);
  }
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payload[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, masked]);
}

function connectWatcherWebSocket({ relayUrl, deviceId, pcToken, onAuthOk, onMessage, onClose }) {
  const u = new URL(relayUrl);
  const isTls = u.protocol === 'https:';
  const mod = isTls ? https : http;
  const wsKey = crypto.randomBytes(16).toString('base64');
  const pathWithQuery = `/v2/ws?deviceId=${encodeURIComponent(deviceId)}&role=watcher`;

  let socket = null;
  let closed = false;
  let authConfirmed = false;
  let pingTimer = null;

  const cleanupAndNotify = (reason) => {
    if (closed) return;
    closed = true;
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    if (socket) {
      try { socket.destroy(); } catch (_) {}
      socket = null;
    }
    if (typeof onClose === 'function') onClose(reason || 'closed');
  };

  const req = mod.request({
    hostname: u.hostname,
    port: u.port || (isTls ? 443 : 80),
    path: pathWithQuery,
    method: 'GET',
    headers: {
      'Connection': 'Upgrade',
      'Upgrade': 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': wsKey
    }
  });

  const handshakeTimer = setTimeout(() => {
    try { req.destroy(); } catch (_) {}
    cleanupAndNotify('handshake_timeout');
  }, 8000);

  req.on('upgrade', (res, sock, head) => {
    clearTimeout(handshakeTimer);
    if (closed) {
      try { sock.destroy(); } catch (_) {}
      return;
    }
    const expectedAccept = crypto
      .createHash('sha1')
      .update(wsKey + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    if (res.headers['sec-websocket-accept'] !== expectedAccept) {
      try { sock.destroy(); } catch (_) {}
      cleanupAndNotify('bad_accept');
      return;
    }

    socket = sock;
    socket.setNoDelay(true);
    let buf = (head && head.length) ? Buffer.from(head) : Buffer.alloc(0);

    try {
      const authPayload = JSON.stringify({ type: 'auth', token: pcToken, role: 'watcher' });
      socket.write(buildMaskedWsFrame(0x1, authPayload));
    } catch (_) {
      cleanupAndNotify('auth_write_failed');
      return;
    }

    const authTimer = setTimeout(() => {
      if (!authConfirmed) cleanupAndNotify('auth_timeout');
    }, 6000);

    const parseFrames = () => {
      while (buf.length >= 2 && !closed) {
        const opcode = buf[0] & 0x0f;
        const isMasked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let offset = 2;

        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          const bigLen = buf.readBigUInt64BE(2);
          if (bigLen > BigInt(2 * 1024 * 1024)) {
            cleanupAndNotify('frame_too_large');
            return;
          }
          len = Number(bigLen);
          offset = 10;
        }

        const maskBytes = isMasked ? 4 : 0;
        if (buf.length < offset + maskBytes + len) return;

        let payload = buf.subarray(offset + maskBytes, offset + maskBytes + len);
        if (isMasked) {
          const mKey = buf.subarray(offset, offset + 4);
          const unmasked = Buffer.alloc(len);
          for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ mKey[i & 3];
          payload = unmasked;
        }
        buf = buf.subarray(offset + maskBytes + len);

        if (opcode === 0x1) {
          const text = payload.toString('utf8');
          if (text === 'pong') continue;
          let msg = null;
          try { msg = JSON.parse(text); } catch (_) { continue; }
          if (!msg || typeof msg !== 'object') continue;
          if (msg.type === 'auth_ok') {
            clearTimeout(authTimer);
            authConfirmed = true;
            if (!pingTimer) {
              pingTimer = setInterval(() => {
                if (socket && !closed) {
                  try { socket.write(buildMaskedWsFrame(0x1, 'ping')); } catch (_) {}
                }
              }, PING_INTERVAL_MS);
              if (pingTimer && typeof pingTimer.unref === 'function') pingTimer.unref();
            }
            if (typeof onAuthOk === 'function') onAuthOk(msg);
          } else if (typeof onMessage === 'function') {
            onMessage(msg);
          }
        } else if (opcode === 0x9) {
          if (socket && !closed) {
            try { socket.write(buildMaskedWsFrame(0xa, payload)); } catch (_) {}
          }
        } else if (opcode === 0x8) {
          clearTimeout(authTimer);
          cleanupAndNotify('server_close');
          return;
        }
      }
    };

    if (buf.length > 0) parseFrames();
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      parseFrames();
    });
    socket.on('close', () => {
      clearTimeout(authTimer);
      cleanupAndNotify('socket_close');
    });
    socket.on('error', () => {
      clearTimeout(authTimer);
      cleanupAndNotify('socket_error');
    });
  });

  req.on('response', (res) => {
    clearTimeout(handshakeTimer);
    cleanupAndNotify(`http_${res.statusCode || 0}`);
  });
  req.on('error', () => {
    clearTimeout(handshakeTimer);
    cleanupAndNotify('request_error');
  });
  req.end();

  return {
    sendJson: (obj) => {
      if (closed || !socket || !obj) return false;
      try {
        socket.write(buildMaskedWsFrame(0x1, JSON.stringify(obj)));
        return true;
      } catch (_) {
        return false;
      }
    },
    sendCloseAndEnd: () => {
      return new Promise((resolve) => {
        if (closed || !socket) {
          cleanupAndNotify('manual_close');
          resolve();
          return;
        }
        closed = true;
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
        const sock = socket;
        socket = null;
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          try { sock.destroy(); } catch (_) {}
          resolve();
        };
        const t = setTimeout(finish, 180);
        try {
          const closeBody = Buffer.alloc(2);
          closeBody.writeUInt16BE(1000, 0);
          sock.write(buildMaskedWsFrame(0x8, closeBody), () => {
            try {
              sock.end(() => {
                clearTimeout(t);
                finish();
              });
            } catch (_) {
              clearTimeout(t);
              finish();
            }
          });
        } catch (_) {
          clearTimeout(t);
          finish();
        }
      });
    }
  };
}

function sampleDesktopLockedFast() {
  if (process.env.ART_MOCK_IDLE_JSON) {
    try {
      const m = JSON.parse(process.env.ART_MOCK_IDLE_JSON);
      return Promise.resolve(Boolean(m && m.locked));
    } catch (_) {}
  }
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', '$p = Get-Process LogonUI -ErrorAction SilentlyContinue; if ($p) { "LOCKED" } else { "UNLOCKED" }'],
        { timeout: 1500, windowsHide: true },
        (err, stdout) => {
          if (err) return resolve(false);
          resolve(String(stdout || '').trim() === 'LOCKED');
        }
      );
    });
  }
  return Promise.resolve(false);
}

function openSafeHttpsUrlInBrowser(urlStr) {
  if (!/^https:\/\/prysky\.com\/extensions\/[a-z0-9-]+\/$/i.test(String(urlStr || ''))) {
    return false;
  }
  if (process.env.ART_NO_GUI === '1' || process.env.ART_SKIP_BROWSER_OPEN === '1') {
    return true;
  }
  try {
    if (process.platform === 'win32') {
      const ch = spawn('cmd.exe', ['/d', '/s', '/c', `start "" "${urlStr}"`], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      });
      if (ch && typeof ch.unref === 'function') ch.unref();
      return true;
    }
    const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
    const ch = spawn(opener, [urlStr], { detached: true, stdio: 'ignore' });
    if (ch && typeof ch.unref === 'function') ch.unref();
    return true;
  } catch (_) {
    return false;
  }
}

function buildRecentWorkspaceEntries(cfgDir) {
  const live = coord.listActiveWorkspaces(cfgDir);
  if (live.length > 0) {
    return live.map((w) => {
      if (!w || !w.path) return w;
      const canon = typeof coord.canonicalizeLocalWorkspacePath === 'function'
        ? coord.canonicalizeLocalWorkspacePath(w.path)
        : { realPath: w.path, normKey: String(w.path).toLowerCase() };
      const id12 = coord.computeWorkspaceId(canon.normKey || w.path);
      const rawId = String(w.wsId || '');
      return Object.assign({}, w, {
        wsId: id12 || rawId,
        recentWsId: rawId.startsWith('ws_') ? rawId.toLowerCase() : (w.recentWsId || '')
      });
    });
  }
  const recents = recentWorkspaces.readRecentWorkspaces(cfgDir);
  const out = [];
  const seenIds = new Set();
  for (const r of recents) {
    if (!r || !r.path || !fs.existsSync(r.path)) continue;
    const canon = typeof coord.canonicalizeLocalWorkspacePath === 'function'
      ? coord.canonicalizeLocalWorkspacePath(r.path)
      : { realPath: r.path, normKey: String(r.path).toLowerCase() };
    const wsId = coord.computeWorkspaceId(canon.normKey || r.path);
    if (!wsId || seenIds.has(wsId)) continue;
    seenIds.add(wsId);
    out.push({
      wsId,
      recentWsId: typeof r.wsId === 'string' ? r.wsId.toLowerCase() : '',
      path: canon.realPath || r.path,
      name: r.name || path.basename(r.path) || 'Workspace',
      ide: phoneInbox.resolveEnvDisplayLabel(r.env || 'antigravity-app'),
      focused: out.length === 0,
      isOpenWindow: false,
      ts: Number(r.updatedAt) || Date.now()
    });
  }
  return out;
}

function resolveWorkspaceForBackgroundTask(cfgDir, plainOrTargetWsId) {
  const entries = buildRecentWorkspaceEntries(cfgDir);
  const isObj = Boolean(plainOrTargetWsId && typeof plainOrTargetWsId === 'object');
  const explicitTarget = isObj
    ? String(plainOrTargetWsId.targetWsId || plainOrTargetWsId.wsId || plainOrTargetWsId.workspaceId || '').trim().toLowerCase()
    : String(plainOrTargetWsId || '').trim().toLowerCase();

  let sessionTarget = '';
  if (!explicitTarget && isObj && typeof coord.lookupWorkspaceIdByRunnerSession === 'function') {
    const sessCand = String(plainOrTargetWsId.resumeSessionId || plainOrTargetWsId.sessionId || plainOrTargetWsId.sid || '').trim();
    if (sessCand) {
      sessionTarget = coord.lookupWorkspaceIdByRunnerSession(cfgDir, sessCand);
    }
  }

  const lookupTarget = explicitTarget || sessionTarget;
  if (lookupTarget) {
    const exact = entries.find((w) => {
      if (!w || !w.path) return false;
      if (String(w.wsId || '').toLowerCase() === lookupTarget) return true;
      if (w.recentWsId && String(w.recentWsId).toLowerCase() === lookupTarget) return true;
      const canon = typeof coord.canonicalizeLocalWorkspacePath === 'function'
        ? coord.canonicalizeLocalWorkspacePath(w.path)
        : { normKey: String(w.path).toLowerCase() };
      const id12 = String(coord.computeWorkspaceId(canon.normKey || w.path) || '').toLowerCase();
      const idRec = (recentWorkspaces && typeof recentWorkspaces.computeRecentWsId === 'function')
        ? String(recentWorkspaces.computeRecentWsId(canon.normKey || w.path) || '').toLowerCase()
        : '';
      return id12 === lookupTarget || (idRec && idRec === lookupTarget);
    });
    if (exact && fs.existsSync(exact.path)) {
      return Object.assign({ ok: true, ambiguous: false }, exact);
    }
    if (explicitTarget) {
      return {
        ok: false,
        ambiguous: false,
        reason: 'workspace_not_found',
        requestedWsId: explicitTarget,
        availableWorkspaces: entries
      };
    }
  }

  const validEntries = entries.filter((w) => w && w.path && fs.existsSync(w.path));
  if (validEntries.length === 1) {
    return Object.assign({ ok: true, ambiguous: false }, validEntries[0]);
  }
  if (validEntries.length > 1) {
    return {
      ok: false,
      ambiguous: true,
      reason: 'ambiguous_multiple_workspaces',
      availableWorkspaces: validEntries
    };
  }

  const fallbackPath = os.homedir();
  return {
    ok: true,
    ambiguous: false,
    wsId: coord.computeWorkspaceId(fallbackPath) || 'home',
    path: fallbackPath,
    name: path.basename(fallbackPath) || 'Workspace',
    ide: 'Agent Remote Background'
  };
}

function resolveBackgroundAgentId(requestedAgent, snapshot, cfg) {
  const req = String(requestedAgent || '').trim().toLowerCase();
  const allAgents = [
    ...((snapshot && Array.isArray(snapshot.agents)) ? snapshot.agents : []),
    ...((snapshot && Array.isArray(snapshot.moreAgents)) ? snapshot.moreAgents : [])
  ];
  const isReady = (id) => {
    const hit = allAgents.find((a) => a && a.id === id);
    return Boolean(hit && hit.ready);
  };

  if (req && req !== 'active') {
    return req;
  }

  const lastBg = String((cfg && cfg.lastBackgroundAgent) || '').trim().toLowerCase();
  if (lastBg && lastBg !== 'active' && isReady(lastBg)) {
    return lastBg;
  }

  const preferredOrder = ['antigravity', 'claude', 'codex', 'gemini', 'opencode', 'copilot', 'kiro', 'ollama'];
  for (const cand of preferredOrder) {
    if (isReady(cand)) return cand;
  }
  const firstReady = allAgents.find((a) => a && a.ready);
  if (firstReady) return firstReady.id;
  return 'antigravity';
}

async function runWatcherDaemon() {
  const cfgDir = getConfigDir();
  fs.mkdirSync(cfgDir, { recursive: true });

  const lockFile = path.join(cfgDir, 'away-watcher.lock');
  const stateFile = path.join(cfgDir, 'away-watcher-state.json');
  const stopFlagFile = path.join(cfgDir, 'away-watcher.stop');

  // Theme B (2B-R1-3): Atomic single-instance daemon lock (`wx` + boot-epoch stale eviction)
  const daemonLock = coord.acquireExclusiveLock(lockFile, {
    checkBootEpoch: true,
    staleMs: 0,
    timeoutMs: 200
  });
  if (!daemonLock.acquired) {
    process.exit(0);
    return;
  }

  const startedAt = daemonLock.startedAt || Date.now();
  const bootEpochMs = daemonLock.bootEpochMs || getOsBootEpochMs(startedAt);
  const startupReloadSignature = computeRuntimeReloadSignature(__dirname, cfgDir);
  try {
    if (fs.existsSync(stopFlagFile)) fs.unlinkSync(stopFlagFile);
  } catch (_) {}

  const updateWatcherState = (patch) => {
    try {
      const prev = readJsonSafe(stateFile) || { pid: process.pid, startedAt, bootEpochMs };
      coord.writeJsonAtomicSync(stateFile, Object.assign({}, prev, patch, {
        pid: process.pid,
        startedAt,
        bootEpochMs,
        updatedAt: Date.now()
      }));
    } catch (_) {}
  };
  updateWatcherState({ connected: false, wsState: 'starting', keepAwakePid: 0 });

  const cleanupLockFiles = () => {
    try { daemonLock.release(); } catch (_) {}
    for (const f of [stateFile, stopFlagFile]) {
      try {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      } catch (_) {}
    }
  };

  let cfg = readJsonSafe(path.join(cfgDir, 'config.json'));
  if (!cfg || cfg.enabled === false || cfg.awayWatcherEnabled !== true || !cfg.pcToken || !cfg.deviceId || !cfg.e2eeKey) {
    cleanupLockFiles();
    process.exit(0);
    return;
  }

  const relayUrl = resolveTrustedRelayUrl(cfg.relayUrl);
  if (!relayUrl) {
    cleanupLockFiles();
    process.exit(0);
    return;
  }

  const baseHeaders = () => ({
    'Authorization': `Bearer ${cfg.pcToken}`,
    'User-Agent': buildWatcherUserAgent(cfg)
  });

  // Verify pairing before holding any WebSocket (0 sockets on unpaired workstations)
  if (cfg.pairedKnown !== true) {
    const stRes = await httpJsonRequest('GET', `${relayUrl}/v2/pc/state?lite=1`, baseHeaders(), undefined, 4500);
    if (!stRes.ok || !stRes.data || stRes.data.paired !== true) {
      cleanupLockFiles();
      process.exit(0);
      return;
    }
    cfg = patchConfig(cfgDir, { pairedKnown: true }) || Object.assign({}, cfg, { pairedKnown: true });
  }

  let shuttingDown = false;
  let activeWs = null;
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  let taskBusyCount = 0;
  let lastActivityAt = Date.now();
  let cachedManifestAgents = null;
  let cachedSnapshot = null;

  const keepAwakeCtrl = keepAwakeLib.createKeepAwakeController({
    parentPid: process.pid,
    onStateChange: (kaSt) => {
      updateWatcherState({
        keepAwakePid: Number((kaSt && kaSt.pid) || 0),
        keepAwakeActive: Boolean(kaSt && kaSt.active),
        keepAwakePauseReason: String((kaSt && kaSt.pauseReason) || '')
      });
    }
  });

  const syncKeepAwake = () => {
    if (shuttingDown || process.env.ART_DISABLE_KEEP_AWAKE === '1') {
      keepAwakeCtrl.stop();
      updateWatcherState({ keepAwakePid: 0, keepAwakeActive: false });
      return;
    }
    const latestCfg = readJsonSafe(path.join(cfgDir, 'config.json')) || cfg;
    const kaSt = keepAwakeCtrl.sync({
      enabled: latestCfg.keepAwake !== false,
      isLeader: true,
      awayMode: true,
      taskBusy: taskBusyCount > 0,
      lastActivityAt
    });
    updateWatcherState({
      keepAwakePid: typeof keepAwakeCtrl.getPid === 'function' ? keepAwakeCtrl.getPid() : Number((kaSt && kaSt.pid) || 0),
      keepAwakeActive: Boolean(kaSt && kaSt.active),
      keepAwakePauseReason: String((kaSt && kaSt.pauseReason) || '')
    });
  };

  const gracefulShutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    keepAwakeCtrl.stop();
    const wsHandle = activeWs;
    activeWs = null;
    if (wsHandle) {
      try { await wsHandle.sendCloseAndEnd(); } catch (_) {}
    }
    cleanupLockFiles();
    process.exit(0);
  };

  const hotReloadAndRespawn = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    keepAwakeCtrl.stop();
    const wsHandle = activeWs;
    activeWs = null;
    if (wsHandle) {
      try { await wsHandle.sendCloseAndEnd(); } catch (_) {}
    }
    cleanupLockFiles();
    try {
      const nextChild = spawn(process.execPath, [__filename], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: Object.assign({}, process.env, {
          ART_CONFIG_DIR: cfgDir,
          ELECTRON_RUN_AS_NODE: '1'
        })
      });
      if (nextChild && typeof nextChild.unref === 'function') nextChild.unref();
    } catch (_) {}
    process.exit(0);
  };

  process.on('SIGTERM', () => { gracefulShutdown(); });
  process.on('SIGINT', () => { gracefulShutdown(); });

  let lastReloadCheckAt = Date.now();
  let lastKeepAwakeSyncAt = Date.now();
  let reloadConfirmPending = false;
  const reloadCheckMs = Math.max(300, Number(process.env.ART_WATCHER_RELOAD_CHECK_MS) || DEFAULT_RELOAD_CHECK_MS);
  const keepAwakeSyncMs = Math.max(500, Number(process.env.ART_WATCHER_KEEPAWAKE_SYNC_MS) || DEFAULT_KEEPAWAKE_SYNC_MS);

  const stopCheckInterval = setInterval(() => {
    if (shuttingDown) return;
    if (fs.existsSync(stopFlagFile)) {
      gracefulShutdown();
      return;
    }
    const liveCfg = readJsonSafe(path.join(cfgDir, 'config.json'));
    if (!liveCfg || liveCfg.enabled === false || liveCfg.awayWatcherEnabled !== true || liveCfg.pairedKnown === false) {
      gracefulShutdown();
      return;
    }
    cfg = liveCfg;

    const nowCheck = Date.now();
    // Theme D (2B-R1-2): Periodic 60s Keep-Awake sync so idle laptops on battery auto-release at 4h / <20%
    if ((nowCheck - lastKeepAwakeSyncAt) >= keepAwakeSyncMs) {
      lastKeepAwakeSyncAt = nowCheck;
      syncKeepAwake();
    }

    if (
      startupReloadSignature &&
      !reloadConfirmPending &&
      taskBusyCount === 0 &&
      !drainingTasks &&
      !drainingPrompts &&
      (nowCheck - lastReloadCheckAt) >= reloadCheckMs
    ) {
      lastReloadCheckAt = nowCheck;
      const curSig = computeRuntimeReloadSignature(__dirname, cfgDir);
      if (curSig && curSig !== startupReloadSignature) {
        reloadConfirmPending = true;
        setTimeout(() => {
          reloadConfirmPending = false;
          if (shuttingDown || taskBusyCount > 0 || drainingTasks || drainingPrompts) return;
          const settledSig = computeRuntimeReloadSignature(__dirname, cfgDir);
          if (settledSig && settledSig !== startupReloadSignature) {
            hotReloadAndRespawn();
          }
        }, 180);
      }
    }
  }, STOP_POLL_MS);
  if (stopCheckInterval && typeof stopCheckInterval.unref === 'function') stopCheckInterval.unref();

  async function refreshAndPublishAgentsState() {
    if (shuttingDown) return null;
    try {
      if (!cachedManifestAgents) {
        const mRes = await httpJsonRequest('GET', `${relayUrl}/v2/models-manifest`, {}, undefined, 3500);
        if (mRes.ok && mRes.data && Array.isArray(mRes.data.agents)) {
          cachedManifestAgents = mRes.data.agents;
        }
      }
      const snap = await runner.detectAllAgentsSnapshot({
        hostIde: 'Agent Remote Background',
        edition: (cfg && cfg.edition) || 'intl',
        manifestAgents: cachedManifestAgents
      });
      const wsEntries = buildRecentWorkspaceEntries(cfgDir);
      snap.workspaces = wsEntries.map((w) => ({
        wsId: w.wsId,
        name: w.name,
        ide: w.ide,
        focused: Boolean(w.focused),
        isOpenWindow: Boolean(w.isOpenWindow)
      }));
      cachedSnapshot = snap;

      // Do not overwrite live open IDE's focused window snapshot when classic IDE is actively open
      if (!coord.isClassicIdeOpen(cfgDir)) {
        const seq = coord.nextLockedWatcherOutSeq(cfgDir);
        const agentsEnvelope = await e2ee.encryptJson(cfg.e2eeKey, snap, {
          deviceId: cfg.deviceId,
          direction: 'pc2phone',
          seq,
          senderId: 'watcher'
        });
        await httpJsonRequest('POST', `${relayUrl}/v2/pc/agents-state`, baseHeaders(), { agentsEnvelope }, 4500);
      }
      return snap;
    } catch (_) {
      return cachedSnapshot;
    }
  }

  async function postWatcherRunnerCard({
    projectName,
    agentLabel,
    agentShort,
    agentId,
    wsId,
    topic,
    summary,
    durationSec,
    sessionId,
    isCrossCheck,
    isError,
    checkpointId,
    diffMeta,
    guardStatus,
    guardAlert,
    envDriftMeta,
    devPorts,
    wsHash
  }) {
    const cardSeq = coord.nextLockedWatcherOutSeq(cfgDir);
    const pushSeq = coord.nextLockedWatcherOutSeq(cfgDir);
    const cardStatus = isError ? 'runner_error' : (isCrossCheck ? 'cross_check' : 'runner_done');
    const eventType = isError ? 'error' : 'done';

    const cardPayload = {
      projectName: projectName || 'Workspace',
      ideName: agentLabel || agentShort || 'Agent Remote Background',
      runnerAgentId: agentId || 'antigravity',
      runnerAgentShort: agentShort || 'Antigravity',
      workspaceId: wsId || '',
      isCrossCheck: Boolean(isCrossCheck),
      topic: String(topic || 'Background task').slice(0, 80),
      summary: String(summary || (isError ? 'Background task failed.' : 'Completed.')).slice(0, 24000),
      stepDurationSec: Math.max(0, Number(durationSec) || 0),
      eventType,
      createdAt: Date.now()
    };
    if (sessionId) {
      cardPayload.runnerSessionId = sessionId;
    }
    if (checkpointId) cardPayload.checkpointId = checkpointId;
    if (diffMeta) cardPayload.diffMeta = diffMeta;
    if (guardStatus) cardPayload.guardStatus = guardStatus;
    if (guardAlert) cardPayload.guardAlert = guardAlert;
    if (envDriftMeta) cardPayload.envDriftMeta = envDriftMeta;
    if (Array.isArray(devPorts) && devPorts.length > 0) cardPayload.devPorts = devPorts;
    if (wsHash) cardPayload.wsHash = wsHash;

    const cardEnvelope = await e2ee.encryptJson(cfg.e2eeKey, cardPayload, {
      deviceId: cfg.deviceId,
      direction: 'pc2phone',
      seq: cardSeq,
      senderId: 'watcher'
    });

    const compactPush = buildCompactWatcherPush({
      summary: cardPayload.summary,
      projectName: cardPayload.projectName,
      agentShort: cardPayload.runnerAgentShort,
      isError,
      locale: resolveWatcherLocale(cfg)
    });
    const pushEnvelope = await e2ee.encryptJson(cfg.e2eeKey, {
      title: compactPush.title,
      body: compactPush.body,
      tag: `watcher-${Date.now()}`
    }, {
      deviceId: cfg.deviceId,
      direction: 'push',
      seq: pushSeq,
      senderId: 'watcher'
    });

    await httpJsonRequest('POST', `${relayUrl}/v2/pc/runner-card`, baseHeaders(), {
      cardStatus,
      eventType,
      cardEnvelope,
      pushEnvelope
    }, 6000);
  }

  async function processDeferredOpenProductIfUnlocked() {
    const defFile = path.join(cfgDir, 'deferred-open-product.json');
    if (!fs.existsSync(defFile)) return;
    if (coord.isClassicIdeOpen(cfgDir)) return;
    const locked = await sampleDesktopLockedFast();
    if (locked) return;
    const defObj = readJsonSafe(defFile);
    try { fs.unlinkSync(defFile); } catch (_) {}
    if (defObj && defObj.url) {
      openSafeHttpsUrlInBrowser(defObj.url);
    }
  }

  async function sendWatcherAck(ids) {
    const cleanIds = Array.isArray(ids)
      ? ids.map((n) => Number(n) || 0).filter((n) => n > 0)
      : [];
    const allToAck = typeof coord.recordPendingAcks === 'function'
      ? coord.recordPendingAcks(cfgDir, cleanIds)
      : cleanIds;
    if (!allToAck || allToAck.length === 0) return false;
    const ackRes = await httpJsonRequest(
      'POST',
      `${relayUrl}/v2/pc/ack`,
      baseHeaders(),
      { ids: allToAck },
      3000
    );
    if (ackRes && ackRes.ok && typeof coord.clearPendingAcks === 'function') {
      coord.clearPendingAcks(cfgDir, allToAck);
      return true;
    }
    return Boolean(ackRes && ackRes.ok);
  }

  let drainingTasks = false;
  async function drainAgentTaskLane(opts = {}) {
    if (shuttingDown || drainingTasks) return;
    drainingTasks = true;
    try {
      if (!opts.skipIdeYield && coord.isClassicIdeOpen(cfgDir)) {
        const yieldMs = Math.max(50, Number(process.env.ART_WATCHER_IDE_YIELD_MS) || DEFAULT_IDE_YIELD_MS);
        await new Promise((r) => setTimeout(r, yieldMs));
        if (shuttingDown) return;
      }
      if (coord.isClassicIdeOpen(cfgDir)) return;
      while (!shuttingDown && !coord.isClassicIdeOpen(cfgDir)) {
        const piggyAckIds = typeof coord.readPendingAcks === 'function' ? coord.readPendingAcks(cfgDir) : [];
        const deqRes = await httpJsonRequest(
          'POST',
          `${relayUrl}/v2/pc/dequeue-agent-task`,
          baseHeaders(),
          {
            cap: 'ws-route',
            claimedEnv: 'away_watcher',
            lease: true,
            ackIds: piggyAckIds.length > 0 ? piggyAckIds : undefined
          },
          4500
        );
        if (deqRes && deqRes.ok && piggyAckIds.length > 0 && typeof coord.clearPendingAcks === 'function') {
          coord.clearPendingAcks(cfgDir, piggyAckIds);
        }
        if (!deqRes.ok || !deqRes.data || !deqRes.data.dequeued) break;

        lastActivityAt = Date.now();
        taskBusyCount++;
        syncKeepAwake();

        const deq = deqRes.data;
        const queueId = Number(deq.queueId) || 0;
        try {
          // Step 1: Check phone-inbox.jsonl by queueId FIRST (2A-7)
          if (queueId > 0 && typeof phoneInbox.hasClaimedQueueId === 'function' && phoneInbox.hasClaimedQueueId(cfgDir, queueId)) {
            await sendWatcherAck([queueId]);
            continue;
          }

          // Step 2: Decrypt & validate replay window WITHOUT advancing window on disk yet ({ commit: false })
          let plain = null;
          let commitReplay = null;
          try {
            const decOut = await coord.decryptWithLockedRunnerReplay(
              cfgDir,
              e2ee,
              cfg.e2eeKey,
              deq.envelope,
              {
                deviceId: cfg.deviceId,
                expectedDirection: 'phone2pc',
                expectedSenderId: deq.phoneId || deq.senderId || undefined,
                commit: false
              }
            );
            plain = decOut && decOut.plain !== undefined ? decOut.plain : decOut;
            commitReplay = decOut && typeof decOut.commitReplay === 'function' ? decOut.commitReplay : null;
          } catch (decErr) {
            if (coord && typeof coord.isTransientLockError === 'function' && coord.isTransientLockError(decErr)) {
              // Phase A #2: transient replay-lock contention -> abort without decryptError, error card, or ack!
              break;
            }
            const isReplay = Boolean(
              decErr && (decErr.code === 'REPLAY_DETECTED' || /Replay blocked/i.test(String(decErr.message || '')))
            );
            // Fix 2B-R1-4: REPLAY_DETECTED when queueId is not in phone-inbox.jsonl -> record replay_skipped, ack, NO false error card!
            if (isReplay) {
              const skipNow = Date.now();
              if (queueId > 0) {
                try {
                  phoneInbox.appendClaimedItems(
                    cfgDir,
                    [{
                      queueId,
                      sentAt: Number(deq.createdAt) || skipNow,
                      claimedAt: skipNow,
                      text: '',
                      decryptError: false,
                      alreadyExecutedInBackground: true,
                      bgStatus: 'replay_skipped'
                    }],
                    {
                      claimedEnv: 'away_watcher',
                      alreadyExecutedInBackground: true,
                      bgStatus: 'replay_skipped'
                    }
                  );
                } catch (lockErr) {
                  if (lockErr && lockErr.code === 'LOCK_TIMEOUT') continue;
                }
              }
              await sendWatcherAck(queueId > 0 ? [queueId] : []);
              continue;
            }

            const failedNow = Date.now();
            if (queueId > 0) {
              try {
                phoneInbox.appendClaimedItems(
                  cfgDir,
                  [{
                    queueId,
                    sentAt: Number(deq.createdAt) || failedNow,
                    claimedAt: failedNow,
                    failedAt: failedNow,
                    lane: 'agent_task',
                    text: '',
                    decryptError: true,
                    senderId: String(deq.phoneId || deq.senderId || ''),
                    rawEnvelope: deq.envelope,
                    alreadyExecutedInBackground: true,
                    bgStatus: 'error'
                  }],
                  {
                    claimedEnv: 'away_watcher',
                    alreadyExecutedInBackground: true,
                    bgStatus: 'error'
                  }
                );
              } catch (lockErr) {
                if (lockErr && lockErr.code === 'LOCK_TIMEOUT') {
                  // Do NOT ack when journal lock timed out; 60s lease will re-deliver safely
                  continue;
                }
              }
              await sendWatcherAck([queueId]);
            } else {
              try {
                fs.mkdirSync(cfgDir, { recursive: true });
                const undecRec = {
                  queueId,
                  createdAt: Number(deq.createdAt) || failedNow,
                  claimedAt: failedNow,
                  senderId: String(deq.phoneId || deq.senderId || ''),
                  lane: 'agent_task',
                  envelope: deq.envelope,
                  failedAt: failedNow
                };
                fs.appendFileSync(
                  path.join(cfgDir, 'phone-inbox-undecrypted.jsonl'),
                  JSON.stringify(undecRec) + '\n',
                  { encoding: 'utf8', mode: 0o600 }
                );
              } catch (_) {}
            }
            await postWatcherRunnerCard({
              projectName: 'Workspace',
              agentLabel: 'Agent Remote Background',
              agentShort: 'Background',
              agentId: 'antigravity',
              wsId: '',
              topic: 'Message decryption error',
              summary: `Could not decrypt the queued background agent task on this PC: ${(decErr && decErr.message) || 'Decryption error'}`,
              durationSec: 0,
              sessionId: '',
              isCrossCheck: false,
              isError: true
            }).catch(() => {});
            continue;
          }

          if (deq.taskKind === 'open_product' || (plain && (plain.taskKind === 'open_product' || plain.kind === 'open_product'))) {
            if (commitReplay) commitReplay();
            if (queueId > 0) await sendWatcherAck([queueId]);
            const rawKey = String((plain && (plain.productKey || plain.productId)) || '').trim().toLowerCase();
            const targetEntry = Object.prototype.hasOwnProperty.call(ALLOWED_FAMILY_PRODUCTS, rawKey)
              ? ALLOWED_FAMILY_PRODUCTS[rawKey]
              : null;
            if (targetEntry && targetEntry.url) {
              const locked = await sampleDesktopLockedFast();
              if (locked) {
                coord.writeJsonAtomicSync(path.join(cfgDir, 'deferred-open-product.json'), {
                  productKey: targetEntry.key,
                  extId: targetEntry.extId,
                  url: targetEntry.url,
                  savedAt: Date.now()
                });
              } else {
                openSafeHttpsUrlInBrowser(targetEntry.url);
              }
            }
            continue;
          }

          const promptText = String((plain && (plain.text || plain.prompt)) || '').trim();
          const taskKind = (plain && (plain.taskKind === 'cross_check' || plain.taskKind === 'handover' || plain.taskKind === 'wake'))
            ? plain.taskKind
            : 'prompt';

          // Step 3: Write to phone-inbox.jsonl under exclusive lock (Section 6 H6: decryptError is false because decryption succeeded!)
          if (queueId > 0 && taskKind !== 'cross_check') {
            try {
              phoneInbox.appendClaimedItems(
                cfgDir,
                [{
                  queueId,
                  sentAt: Number(deq.createdAt) || Date.now(),
                  claimedAt: Date.now(),
                  text: promptText,
                  decryptError: false,
                  alreadyExecutedInBackground: true,
                  bgStatus: 'running'
                }],
                {
                  claimedEnv: 'away_watcher',
                  alreadyExecutedInBackground: true,
                  bgStatus: 'running'
                }
              );
            } catch (lockErr) {
              if (lockErr && lockErr.code === 'LOCK_TIMEOUT') {
                // Strict contract: abort WITHOUT commitReplay() and WITHOUT ack!
                continue;
              }
              throw lockErr;
            }
          }

          // Step 4: Commit 256-packet replay window (including for cross_check!)
          if (commitReplay) commitReplay();

          // Step 5: Send ack to cloud (including for cross_check!)
          if (queueId > 0) {
            await sendWatcherAck([queueId]);
          }

          // Step 6: Execute agent task

          const snap = cachedSnapshot || (await refreshAndPublishAgentsState());
          const wsEntry = resolveWorkspaceForBackgroundTask(cfgDir, plain);
          const chosenAgentId = resolveBackgroundAgentId(plain && (plain.targetAgent || plain.agentId), snap, cfg);

          if (!wsEntry || wsEntry.ok === false) {
            await refreshAndPublishAgentsState().catch(() => {});
            const availNames = Array.isArray(wsEntry && wsEntry.availableWorkspaces)
              ? wsEntry.availableWorkspaces.map((w) => w.name).slice(0, 6).join(', ')
              : '';
            const isAmbiguous = Boolean(wsEntry && wsEntry.ambiguous);
            const wsTopic = isAmbiguous ? 'Choose project folder' : 'Project folder not found';
            const wsSummary = isAmbiguous
              ? `Multiple project folders are active on this PC (${availNames || 'several projects'}). Select the target project in the "Project" menu above the input bar on your phone and resend your command.`
              : `The requested project folder is no longer available on this PC${availNames ? ` (available: ${availNames})` : ''}. Choose a project in the "Project" menu on your phone and resend.`;
            if (queueId > 0 && taskKind !== 'cross_check') {
              phoneInbox.updateClaimedItemStatus(cfgDir, queueId, {
                alreadyExecutedInBackground: true,
                bgStatus: isAmbiguous ? 'needs_workspace_choice' : 'error'
              });
            }
            await postWatcherRunnerCard({
              projectName: 'Choose Project',
              agentLabel: 'Agent Remote Background',
              agentShort: chosenAgentId || 'Background',
              agentId: chosenAgentId || 'antigravity',
              wsId: '',
              topic: wsTopic,
              summary: wsSummary,
              durationSec: 0,
              sessionId: '',
              isCrossCheck: false,
              isError: true
            });
            continue;
          }

          let verifiedResumeId = '';
          const candidateResume = runner.validateResumeSessionId(plain && (plain.resumeSessionId || plain.sessionId));
          if (candidateResume && coord.verifyRunnerSessionOwnership(cfgDir, {
            sessionId: candidateResume,
            agentId: chosenAgentId,
            wsId: wsEntry.wsId
          })) {
            verifiedResumeId = candidateResume;
          }

          const effectiveMode = (taskKind === 'cross_check' || (plain && (plain.mode === 'read' || plain.mode === 'plan')))
            ? 'read'
            : 'write';

          const runRes = await runner.runAgentTask({
            configDir: cfgDir,
            agentId: chosenAgentId,
            taskKind,
            promptText,
            workspaceDir: wsEntry.path,
            mode: effectiveMode,
            resumeSessionId: verifiedResumeId,
            rollingContext: (plain && plain.rollingContext) || '',
            sourceSummary: (plain && plain.sourceSummary) || '',
            sourceIde: (plain && plain.sourceIde) || '',
            sourceTopic: (plain && plain.sourceTopic) || '',
            manifestAgents: cachedManifestAgents
          });

          if (runRes.ok && runRes.sessionId) {
            coord.recordRunnerSession(cfgDir, {
              sessionId: runRes.sessionId,
              agentId: chosenAgentId,
              wsId: wsEntry.wsId,
              cwd: wsEntry.path
            });
          }
          if (runRes.ok && chosenAgentId) {
            cfg = patchConfig(cfgDir, { lastBackgroundAgent: chosenAgentId }) || cfg;
          }
          recentWorkspaces.recordRecentWorkspace(cfgDir, wsEntry.path, 'away_watcher');

          await postWatcherRunnerCard({
            projectName: wsEntry.name,
            agentLabel: runRes.agentLabel,
            agentShort: runRes.agentShort,
            agentId: chosenAgentId,
            wsId: wsEntry.wsId,
            topic: runRes.topic,
            summary: runRes.summary,
            durationSec: runRes.durationSec,
            sessionId: runRes.sessionId,
            isCrossCheck: taskKind === 'cross_check',
            isError: !runRes.ok,
            checkpointId: runRes.checkpointId,
            diffMeta: runRes.diffMeta,
            guardStatus: runRes.guardStatus,
            guardAlert: runRes.guardAlert,
            envDriftMeta: runRes.envDriftMeta,
            devPorts: runRes.devPorts,
            wsHash: runRes.wsHash
          });

          if (queueId > 0 && taskKind !== 'cross_check') {
            phoneInbox.updateClaimedItemStatus(cfgDir, queueId, {
              alreadyExecutedInBackground: true,
              bgStatus: runRes.ok ? 'done' : 'error'
            });
          }
          reactivationLedger.markFirstMobileCommand(cfgDir, Date.now());
        } catch (err) {
          if (queueId > 0) {
            phoneInbox.updateClaimedItemStatus(cfgDir, queueId, {
              alreadyExecutedInBackground: true,
              bgStatus: 'error'
            });
          }
          await postWatcherRunnerCard({
            projectName: 'Workspace',
            agentLabel: 'Agent Remote Background',
            agentShort: 'Background',
            agentId: 'antigravity',
            wsId: '',
            topic: 'Background execution error',
            summary: `Agent Remote Background could not execute the queued request: ${(err && err.message) || 'Unknown error'}`,
            durationSec: 0,
            sessionId: '',
            isCrossCheck: false,
            isError: true
          }).catch(() => {});
        } finally {
          taskBusyCount = Math.max(0, taskBusyCount - 1);
          syncKeepAwake();
        }
      }
    } finally {
      drainingTasks = false;
    }
  }

  let drainingPrompts = false;
  async function drainPendingPromptLane(opts = {}) {
    if (shuttingDown || drainingPrompts) return;
    drainingPrompts = true;
    try {
      const delayMs = opts.immediate
        ? 200
        : Math.max(50, Number(process.env.ART_WATCHER_PROMPT_DELAY_MS) || DEFAULT_PROMPT_YIELD_MS);
      await new Promise((r) => setTimeout(r, delayMs));
      if (shuttingDown) return;
      if (coord.isClassicIdeOpen(cfgDir)) return;

      while (!shuttingDown && !coord.isClassicIdeOpen(cfgDir)) {
        const piggyAckIds = typeof coord.readPendingAcks === 'function' ? coord.readPendingAcks(cfgDir) : [];
        const deqRes = await httpJsonRequest(
          'POST',
          `${relayUrl}/v2/pc/dequeue-prompt`,
          baseHeaders(),
          {
            maxItems: 1,
            claimedEnv: 'away_watcher',
            lease: true,
            ackIds: piggyAckIds.length > 0 ? piggyAckIds : undefined
          },
          4500
        );
        if (deqRes && deqRes.ok && piggyAckIds.length > 0 && typeof coord.clearPendingAcks === 'function') {
          coord.clearPendingAcks(cfgDir, piggyAckIds);
        }
        if (!deqRes.ok || !deqRes.data || !deqRes.data.dequeued) break;

        const items = Array.isArray(deqRes.data.items) && deqRes.data.items.length > 0
          ? deqRes.data.items
          : [deqRes.data];

        for (const item of items) {
          lastActivityAt = Date.now();
          taskBusyCount++;
          syncKeepAwake();
          const queueId = Number(item.queueId) || 0;
          try {
            // Step 1: Check phone-inbox.jsonl by queueId FIRST (2A-7)
            if (queueId > 0 && typeof phoneInbox.hasClaimedQueueId === 'function' && phoneInbox.hasClaimedQueueId(cfgDir, queueId)) {
              await sendWatcherAck([queueId]);
              continue;
            }

            // Step 2: Decrypt & check replay window WITHOUT committing yet ({ commit: false })
            let promptText = '';
            let plain = null;
            let commitReplay = null;
            let decryptError = false;
            let replayBlocked = false;
            try {
              const decOut = await coord.decryptWithLockedRunnerReplay(
                cfgDir,
                e2ee,
                cfg.e2eeKey,
                item.envelope,
                {
                  deviceId: cfg.deviceId,
                  expectedDirection: 'phone2pc',
                  expectedSenderId: item.senderId || item.phoneId || undefined,
                  commit: false
                }
              );
              plain = decOut && decOut.plain !== undefined ? decOut.plain : decOut;
              commitReplay = decOut && typeof decOut.commitReplay === 'function' ? decOut.commitReplay : null;
              const rawTxt = plain
                ? ((plain.action === 'continue' && typeof plain.text === 'string')
                    ? plain.text
                    : (typeof plain.prompt === 'string' ? plain.prompt : ''))
                : '';
              promptText = rawTxt ? rawTxt.trim() : '';
              if (!promptText) decryptError = true;
            } catch (decErr) {
              if (coord && typeof coord.isTransientLockError === 'function' && coord.isTransientLockError(decErr)) {
                // Phase A #2: transient replay-lock contention -> abort without decryptError, error card, or ack!
                continue;
              }
              if (decErr && (decErr.code === 'REPLAY_DETECTED' || /Replay blocked/i.test(String(decErr.message || '')))) {
                replayBlocked = true;
              } else {
                decryptError = true;
              }
            }

            // Fix 2B-R1-4: REPLAY_DETECTED when queueId is not in phone-inbox.jsonl -> record replay_skipped, ack, NO error card!
            if (replayBlocked) {
              const skipNow = Date.now();
              if (queueId > 0) {
                try {
                  phoneInbox.appendClaimedItems(
                    cfgDir,
                    [{
                      queueId,
                      sentAt: Number(item.createdAt) || skipNow,
                      claimedAt: skipNow,
                      text: '',
                      decryptError: false,
                      alreadyExecutedInBackground: true,
                      bgStatus: 'replay_skipped'
                    }],
                    {
                      claimedEnv: 'away_watcher',
                      alreadyExecutedInBackground: true,
                      bgStatus: 'replay_skipped'
                    }
                  );
                } catch (lockErr) {
                  if (lockErr && lockErr.code === 'LOCK_TIMEOUT') continue;
                }
                await sendWatcherAck([queueId]);
              }
              continue;
            }

            // Step 3: Write to phone-inbox.jsonl under exclusive lock
            try {
              phoneInbox.appendClaimedItems(
                cfgDir,
                [{
                  queueId,
                  sentAt: Number(item.createdAt) || Date.now(),
                  claimedAt: Date.now(),
                  text: promptText,
                  decryptError,
                  senderId: item.senderId || item.phoneId || '',
                  rawEnvelope: decryptError ? item.envelope : undefined,
                  alreadyExecutedInBackground: true,
                  bgStatus: decryptError ? 'error' : 'running'
                }],
                {
                  claimedEnv: 'away_watcher',
                  alreadyExecutedInBackground: true,
                  bgStatus: decryptError ? 'error' : 'running'
                }
              );
            } catch (lockErr) {
              if (lockErr && lockErr.code === 'LOCK_TIMEOUT') {
                // Strict contract: abort WITHOUT commitReplay() and WITHOUT ack!
                continue;
              }
              throw lockErr;
            }

            // Step 4: Commit 256-packet sliding replay window
            if (commitReplay) commitReplay();

            // Step 5: Send ack to cloud
            if (queueId > 0) {
              await sendWatcherAck([queueId]);
            }

            if (decryptError || !promptText) {
              await postWatcherRunnerCard({
                projectName: 'Workspace',
                agentLabel: 'Agent Remote Background',
                agentShort: 'Background',
                agentId: 'antigravity',
                wsId: '',
                topic: 'Message decryption error',
                summary: 'Could not decrypt the queued phone prompt on this PC. Re-pair via QR if your encryption key was rotated.',
                durationSec: 0,
                sessionId: '',
                isCrossCheck: false,
                isError: true
              });
              continue;
            }

            const snap = cachedSnapshot || (await refreshAndPublishAgentsState());
            const wsEntry = resolveWorkspaceForBackgroundTask(cfgDir, plain);
            const chosenAgentId = resolveBackgroundAgentId(plain && (plain.targetAgent || plain.agentId || 'active'), snap, cfg);

            if (!wsEntry || wsEntry.ok === false) {
              await refreshAndPublishAgentsState().catch(() => {});
              const availNames = Array.isArray(wsEntry && wsEntry.availableWorkspaces)
                ? wsEntry.availableWorkspaces.map((w) => w.name).slice(0, 6).join(', ')
                : '';
              const isAmbiguous = Boolean(wsEntry && wsEntry.ambiguous);
              const wsTopic = isAmbiguous ? 'Choose project folder' : 'Project folder not found';
              const wsSummary = isAmbiguous
                ? `Multiple project folders are active on this PC (${availNames || 'several projects'}). Select the target project in the "Project" menu above the input bar on your phone and resend your command.`
                : `The requested project folder is no longer available on this PC${availNames ? ` (available: ${availNames})` : ''}. Choose a project in the "Project" menu on your phone and resend.`;
              phoneInbox.updateClaimedItemStatus(cfgDir, queueId, {
                alreadyExecutedInBackground: true,
                bgStatus: isAmbiguous ? 'needs_workspace_choice' : 'error'
              });
              await postWatcherRunnerCard({
                projectName: 'Choose Project',
                agentLabel: 'Agent Remote Background',
                agentShort: chosenAgentId || 'Background',
                agentId: chosenAgentId || 'antigravity',
                wsId: '',
                topic: wsTopic,
                summary: wsSummary,
                durationSec: 0,
                sessionId: '',
                isCrossCheck: false,
                isError: true
              });
              continue;
            }

            const runRes = await runner.runAgentTask({
              configDir: cfgDir,
              agentId: chosenAgentId,
              taskKind: 'wake',
              promptText,
              workspaceDir: wsEntry.path,
              mode: 'write',
              manifestAgents: cachedManifestAgents
            });

            if (runRes.ok && runRes.sessionId) {
              coord.recordRunnerSession(cfgDir, {
                sessionId: runRes.sessionId,
                agentId: chosenAgentId,
                wsId: wsEntry.wsId,
                cwd: wsEntry.path
              });
            }
            if (runRes.ok && chosenAgentId) {
              cfg = patchConfig(cfgDir, { lastBackgroundAgent: chosenAgentId }) || cfg;
            }
            recentWorkspaces.recordRecentWorkspace(cfgDir, wsEntry.path, 'away_watcher');

            await postWatcherRunnerCard({
              projectName: wsEntry.name,
              agentLabel: runRes.agentLabel,
              agentShort: runRes.agentShort,
              agentId: chosenAgentId,
              wsId: wsEntry.wsId,
              topic: runRes.topic,
              summary: runRes.summary,
              durationSec: runRes.durationSec,
              sessionId: runRes.sessionId,
              isCrossCheck: false,
              isError: !runRes.ok,
              checkpointId: runRes.checkpointId,
              diffMeta: runRes.diffMeta,
              guardStatus: runRes.guardStatus,
              guardAlert: runRes.guardAlert,
              envDriftMeta: runRes.envDriftMeta,
              devPorts: runRes.devPorts,
              wsHash: runRes.wsHash
            });

            phoneInbox.updateClaimedItemStatus(cfgDir, queueId, {
              alreadyExecutedInBackground: true,
              bgStatus: runRes.ok ? 'done' : 'error'
            });
            reactivationLedger.markFirstMobileCommand(cfgDir, Date.now());
          } catch (err) {
            phoneInbox.updateClaimedItemStatus(cfgDir, queueId, {
              alreadyExecutedInBackground: true,
              bgStatus: 'error'
            });
            await postWatcherRunnerCard({
              projectName: 'Workspace',
              agentLabel: 'Agent Remote Background',
              agentShort: 'Background',
              agentId: 'antigravity',
              wsId: '',
              topic: 'Background execution error',
              summary: `Agent Remote Background encountered an error: ${(err && err.message) || 'Unknown error'}`,
              durationSec: 0,
              sessionId: '',
              isCrossCheck: false,
              isError: true
            }).catch(() => {});
          } finally {
            taskBusyCount = Math.max(0, taskBusyCount - 1);
            syncKeepAwake();
          }
        }
      }
    } finally {
      drainingPrompts = false;
    }
  }

  const manifestTimer = setInterval(() => {
    if (shuttingDown) return;
    phoneInbox.checkHookVersionOncePer24h({ cfgDir, relayUrl }).catch(() => {});
    processDeferredOpenProductIfUnlocked().catch(() => {});
  }, HOOK_MANIFEST_CHECK_MS);
  if (manifestTimer && typeof manifestTimer.unref === 'function') manifestTimer.unref();

  const agentsSyncTimer = setInterval(() => {
    if (shuttingDown) return;
    refreshAndPublishAgentsState().catch(() => {});
    processDeferredOpenProductIfUnlocked().catch(() => {});
  }, AGENTS_SYNC_INTERVAL_MS);
  if (agentsSyncTimer && typeof agentsSyncTimer.unref === 'function') agentsSyncTimer.unref();

  function scheduleReconnect() {
    if (shuttingDown || reconnectTimer) return;
    reconnectAttempt++;
    const baseMs = Math.min(30000, 2000 * Math.pow(1.6, Math.min(reconnectAttempt - 1, 6)));
    const jitterMs = Math.floor(Math.random() * 600);
    const waitMs = Math.round(baseMs + jitterMs);
    updateWatcherState({ connected: false, wsState: 'reconnecting' });
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      openSocketConnection();
    }, waitMs);
  }

  function openSocketConnection() {
    if (shuttingDown) return;
    updateWatcherState({ connected: false, wsState: 'connecting' });
    activeWs = connectWatcherWebSocket({
      relayUrl,
      deviceId: cfg.deviceId,
      pcToken: cfg.pcToken,
      onAuthOk: () => {
        reconnectAttempt = 0;
        updateWatcherState({ connected: true, wsState: 'authenticated', connectedAt: Date.now() });
        syncKeepAwake();
        phoneInbox.checkHookVersionOncePer24h({ cfgDir, relayUrl }).catch(() => {});
        processDeferredOpenProductIfUnlocked().catch(() => {});
        refreshAndPublishAgentsState()
          .then(() => {
            drainAgentTaskLane({ skipIdeYield: !coord.isClassicIdeOpen(cfgDir) }).catch(() => {});
            if (!coord.isClassicIdeOpen(cfgDir)) {
              drainPendingPromptLane({ immediate: true }).catch(() => {});
            }
          })
          .catch(() => {});
      },
      onMessage: (msg) => {
        if (!msg || !msg.type || shuttingDown) return;
        if (msg.type === 'agent_task_queued') {
          drainAgentTaskLane({ skipIdeYield: false }).catch(() => {});
        } else if (msg.type === 'pending_prompt_queued') {
          if (!coord.isClassicIdeOpen(cfgDir)) {
            drainPendingPromptLane({ immediate: false }).catch(() => {});
          }
        } else if (msg.type === 'pc_rpc' && stepCheckpoint && typeof stepCheckpoint.handleIncomingPcRpcPacket === 'function') {
          (async () => {
            if (coord.isClassicIdeOpen(cfgDir)) {
              await new Promise((r) => setTimeout(r, 250));
            }
            if (shuttingDown) return;
            const liveCfg = readJsonSafe(path.join(cfgDir, 'config.json')) || cfg;
            await stepCheckpoint.handleIncomingPcRpcPacket(cfgDir, liveCfg, msg, {
              relayUrl,
              sendWsJson: (outObj) => activeWs && typeof activeWs.sendJson === 'function' && activeWs.sendJson(outObj)
            });
          })().catch(() => {});
        }
      },
      onClose: (reason) => {
        activeWs = null;
        if (shuttingDown) return;
        if (reason === 'http_401' || reason === 'http_403') {
          gracefulShutdown();
          return;
        }
        scheduleReconnect();
      }
    });
  }

  syncKeepAwake();
  openSocketConnection();
}

if (require.main === module) {
  runWatcherDaemon().catch(() => {
    process.exit(1);
  });
}

module.exports = {
  HOOK_VERSION,
  HOOK_BUILD,
  ALLOWED_FAMILY_PRODUCTS,
  getOsBootEpochMs,
  isWatcherLockFreshForCurrentBoot,
  computeRuntimeBundleHash,
  computeRuntimeReloadSignature,
  buildMaskedWsFrame,
  connectWatcherWebSocket,
  resolveWorkspaceForBackgroundTask,
  resolveBackgroundAgentId,
  runWatcherDaemon
};
