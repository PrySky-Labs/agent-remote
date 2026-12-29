'use strict';
/**
 * Localhost Visual Snapshot & Scrubbed Browser Error Collector (Stage 2A).
 *
 * Pure Node.js, 100% ASCII, zero external dependencies.
 *
 * Guarantees:
 *  - Zero latency added to synchronous Stop hooks: dev-server probing runs only
 *    inside background workers (`capture`, `seal-bg`, `multi-agent-runner`),
 *    writing `<cfgDir>/checkpoints/dev-ports-<wsHash>.json` (TTL 10 min).
 *  - Dual IPv4 (`127.0.0.1`) + IPv6 (`[::1]`) probing (250 ms timeout) so Vite
 *    and Next.js dev servers are detected on Node 18+.
 *  - Hard port blacklist (`< 1024`, `>= 49152` ephemeral IDE/OS range, debuggers
 *    `9222/9229/9230`, databases, Windows HTTP.sys `3387/5985/5986/47001`, Ollama).
 *  - Detached single-flight capture worker (`vsnap.lock` with `checkBootEpoch: true`,
 *    4s cooldown, 9s hard watchdog, `windowsHide: true`, off-screen headless flags).
 *  - Dual-layer SSRF defense:
 *      (1) In-process `<-loopback>` HTTP/CONNECT/Upgrade socket proxy that enforces
 *          target loopback port ONLY, blocks all private/link-local/metadata IPs
 *          (including `169.254.169.254`, IPv4-mapped IPv6, decimal/hex IPs, WebSockets
 *          `ws://127.0.0.1:9222`, and DNS-rebinding via verified `dns.lookup` IP pinning),
 *          while allowing public CDN fonts/CSS/icons;
 *      (2) CDP `Fetch.requestPaused` + `Target.setAutoAttach` blocking `file:` and
 *          non-HTTP schemes across frames and workers.
 *  - Zero double-base64 encryption via `e2ee.encryptBlobBytes` (`purpose: 'visual_snap'`,
 *    target WebP `<= 180 KB`) + `e2ee.encryptBlob` (`purpose: 'visual_meta'`).
 */

const fs = require('fs');
const os = require('os');
const net = require('net');
const dns = require('dns');
const tls = require('tls');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');

const HOOK_VERSION = '2.1.2';
const HOOK_BUILD = 2102;

const DEFAULT_RELAY_URL = 'https://remote.prysky.com';
const DEV_PORTS_TTL_MS = 10 * 60 * 1000;
const PROBE_TIMEOUT_MS = 250;
const MAX_DEV_PORTS_PER_CARD = 3;
const VSNAP_COOLDOWN_MS = 4000;
const VSNAP_WATCHDOG_MS = 9000;
const VSNAP_NAV_QUIET_MS = 500;
const VSNAP_NAV_MAX_WAIT_MS = 4000;
const VSNAP_MAX_WEBP_BYTES = 180 * 1024;
const VSNAP_MAX_ERRORS = 10;
const VSNAP_MAX_ERROR_CHARS = 300;
const VSNAP_STALE_TMP_MS = 10 * 60 * 1000;
const VSNAP_TMP_PREFIX = 'art-vsnap-';

const DEFAULT_DEV_PORTS = [
  3000, 3001, 3002, 3003, 3004, 3005,
  4173, 4200, 4321,
  5000,
  5173, 5174, 5175,
  8000, 8080, 8787, 8888
];
const DEFAULT_DEV_PORTS_SET = new Set(DEFAULT_DEV_PORTS);

const BLACKLISTED_EXACT_PORTS = new Set([
  3306,  // MySQL
  3387,  // Windows HTTP.sys / RDP gateway
  3389,  // RDP
  5432,  // PostgreSQL
  5985,  // WinRM HTTP
  5986,  // WinRM HTTPS
  6379,  // Redis
  9222,  // Chrome DevTools Protocol
  9229,  // Node.js Inspector
  9230,  // Node.js Inspector secondary
  11434, // Ollama API
  27017, // MongoDB
  47001  // Windows WinRM local HTTP.sys
]);

const ROUTE_PATH_RE = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%?\/#-]{0,200}$/;
const SNAP_ID_RE = /^vs_[A-Za-z0-9_-]{8,40}$/;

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

let stepCheckpointCached = undefined;
function loadStepCheckpointLazy() {
  if (stepCheckpointCached !== undefined) return stepCheckpointCached;
  for (const cand of ['./step-checkpoint', '../hooks/step-checkpoint']) {
    try {
      stepCheckpointCached = require(cand);
      return stepCheckpointCached;
    } catch (_) {}
  }
  stepCheckpointCached = null;
  return null;
}

function sha256StringHex(str) {
  return crypto.createHash('sha256').update(String(str || ''), 'utf8').digest('hex');
}

function sleepSyncMs(ms) {
  const waitMs = Math.max(1, Math.min(80, Number(ms) || 15));
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
  } catch (_) {
    const end = Date.now() + waitMs;
    while (Date.now() < end) { /* short fallback spin */ }
  }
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

function readJsonSafe(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    return raw ? JSON.parse(raw) : null;
  } catch (_) {
    return null;
  }
}

function writeJsonAtomicSync(filePath, obj) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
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
  if (lastErr) throw lastErr;
}

function acquireLockCompat(lockPath, opts = {}) {
  const checkBootEpoch = opts.checkBootEpoch === true;
  const timeoutMs = opts.timeoutMs !== undefined ? Number(opts.timeoutMs) : 1200;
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
      if (!err || err.code !== 'EEXIST') return { acquired: false, error: err, release: () => false };
      const existing = readJsonSafe(lockPath);
      const deadOwner = existing && existing.pid && !isPidAliveLocal(Number(existing.pid));
      const expiredStale = staleMs > 0 && existing && (now - Number(existing.ts || existing.startedAt || 0)) > staleMs;
      if (deadOwner || expiredStale) {
        try { fs.unlinkSync(lockPath); } catch (_) {}
        continue;
      }
      if (Date.now() >= deadline) return { acquired: false, release: () => false };
      sleepSyncMs(25);
    }
  }
}

const canonWsMemo = new Map();
function resolveCanonicalWorkspaceLocal(wsPath) {
  const key = String(wsPath || '').trim();
  if (key && canonWsMemo.has(key)) return canonWsMemo.get(key);
  const remember = (val) => {
    if (key && val) {
      if (canonWsMemo.size >= 32) canonWsMemo.clear();
      canonWsMemo.set(key, val);
    }
    return val;
  };
  const sc = loadStepCheckpointLazy();
  if (sc && typeof sc.resolveCanonicalWorkspace === 'function') {
    return remember(sc.resolveCanonicalWorkspace(wsPath));
  }
  const raw = String(wsPath || '').trim();
  if (!raw || /^\\\\/.test(raw) || /^\/\//.test(raw) || /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    return null;
  }
  try {
    if (!fs.existsSync(raw)) return null;
    const st = fs.statSync(raw);
    if (!st || !st.isDirectory()) return null;
    const realPath = fs.realpathSync.native ? fs.realpathSync.native(raw) : fs.realpathSync(raw);
    if (process.platform === 'win32') {
      let winPath = realPath.replace(/\//g, '\\');
      if (winPath.length > 3 && winPath.endsWith('\\')) winPath = winPath.replace(/\\+$/, '');
      if (/^[a-z]:\\?$/i.test(winPath)) return null;
      const lowerKey = winPath.toLowerCase();
      return { realPath: winPath, lowerKey, wsHash: sha256StringHex(lowerKey).slice(0, 16) };
    }
    let posixPath = realPath;
    if (posixPath.length > 1 && posixPath.endsWith('/')) posixPath = posixPath.replace(/\/+$/, '');
    if (posixPath === '/') return null;
    const lowerKey = posixPath.toLowerCase();
    return { realPath: posixPath, lowerKey, wsHash: sha256StringHex(lowerKey).slice(0, 16) };
  } catch (_) {
    return null;
  }
}

function scrubTextLocal(raw) {
  const text = String(raw || '');
  const sc = loadStepCheckpointLazy();
  if (sc && typeof sc.scrubSecretTokens === 'function') {
    return sc.scrubSecretTokens(text);
  }
  return text
    .replace(/\b(sk-[A-Za-z0-9_-]{16,})\b/g, '[REDACTED_SECRET]')
    .replace(/\b(Bearer\s+[A-Za-z0-9._~+/=-]{16,})\b/gi, 'Bearer [REDACTED_SECRET]');
}

// ---------------------------------------------------------------------------
// 1. Port Policy, Workspace Config Discovery & Dual-Stack Background Detector
// ---------------------------------------------------------------------------
function isPortBlacklisted(port) {
  const n = Number(port);
  if (!Number.isInteger(n) || n < 1024 || n >= 49152) return true;
  if (BLACKLISTED_EXACT_PORTS.has(n)) return true;
  if (n >= 6463 && n <= 6472) return true; // Discord local IPC range
  return false;
}

function generateSnapId() {
  const ts = Date.now().toString(36).toLowerCase();
  const rnd = crypto.randomBytes(7).toString('hex').toLowerCase();
  return `vs_${ts}_${rnd}`.slice(0, 36);
}

function validateRoutePath(rawPath) {
  if (rawPath === undefined || rawPath === null || rawPath === '') {
    return { ok: true, path: '/' };
  }
  if (typeof rawPath !== 'string') {
    return { ok: false, code: 'INVALID_ROUTE_PATH' };
  }
  const trimmed = rawPath.trim();
  if (!trimmed || !ROUTE_PATH_RE.test(trimmed)) {
    return { ok: false, code: 'INVALID_ROUTE_PATH' };
  }
  if (
    trimmed.includes('//') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    /%2f%2f/i.test(trimmed) ||
    /%5c/i.test(trimmed) ||
    /%2e%2e/i.test(trimmed) ||
    /%00/i.test(trimmed)
  ) {
    return { ok: false, code: 'INVALID_ROUTE_PATH' };
  }
  return { ok: true, path: trimmed };
}

function readBoundedTextFile(filePath, maxBytes = 131072) {
  try {
    if (!fs.existsSync(filePath)) return '';
    const st = fs.statSync(filePath);
    if (!st || !st.isFile() || st.size <= 0 || st.size > maxBytes) return '';
    return fs.readFileSync(filePath, 'utf8');
  } catch (_) {
    return '';
  }
}

function extractConfiguredWorkspacePorts(wsRealPath) {
  const ports = [];
  let hintsHttps = false;
  if (!wsRealPath) return { ports, hintsHttps };

  const addCandidate = (val) => {
    const p = Number(val);
    if (!isPortBlacklisted(p) && !ports.includes(p) && ports.length < 8) {
      ports.push(p);
    }
  };

  const configFiles = [
    'package.json',
    'vite.config.ts',
    'vite.config.js',
    'vite.config.mts',
    'vite.config.mjs',
    'vite.config.cjs',
    'next.config.ts',
    'next.config.mjs',
    'next.config.js',
    'next.config.cjs',
    'angular.json',
    'astro.config.mjs',
    'astro.config.ts',
    'astro.config.js',
    'wrangler.toml'
  ];

  const regexes = [
    /--port(?:=|\s+)(\d{4,5})\b/gi,
    /(?:^|\s)-p(?:=|\s+)(\d{4,5})\b/gi,
    /\bPORT\s*=\s*(\d{4,5})\b/g,
    /["']?port["']?\s*[:=]\s*(\d{4,5})\b/gi,
    /\b(?:localhost|127\.0\.0\.1)\s*:\s*(\d{4,5})\b/gi
  ];

  for (const rel of configFiles) {
    const txt = readBoundedTextFile(path.join(wsRealPath, rel));
    if (!txt) continue;
    if (/--https\b|https\s*:\s*true\b|basicSsl\s*\(/i.test(txt)) {
      hintsHttps = true;
    }
    for (const re of regexes) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(txt)) !== null) {
        addCandidate(m[1]);
      }
    }
  }

  return { ports, hintsHttps };
}

function probeSingleHostPort(host, port, scheme = 'http', timeoutMs = PROBE_TIMEOUT_MS) {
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
      finish(null);
    }, Math.max(80, Math.min(2000, Number(timeoutMs) || PROBE_TIMEOUT_MS)));
    if (timer && typeof timer.unref === 'function') timer.unref();

    try {
      const mod = scheme === 'https' ? https : http;
      const reqOpts = {
        hostname: host,
        port,
        path: '/',
        method: 'GET',
        headers: {
          'Accept': 'text/html,application/xhtml+xml',
          'Host': `localhost:${port}`,
          'Connection': 'close'
        }
      };
      if (scheme === 'https') {
        reqOpts.rejectUnauthorized = false;
      }
      req = mod.request(reqOpts, (res) => {
        const status = Number(res.statusCode) || 0;
        const ct = String(res.headers['content-type'] || '');
        const serverHdr = String(res.headers['server'] || '');
        const hasAuthChallenge = Boolean(res.headers['www-authenticate']);
        res.resume();
        if (hasAuthChallenge || /Microsoft-HTTPAPI|AirTunes/i.test(serverHdr)) {
          finish(null);
          return;
        }
        const validStatus = (status >= 200 && status < 400) || status === 500;
        const isHtml = /text\/html|application\/xhtml\+xml/i.test(ct);
        if (validStatus && isHtml) {
          finish({ port, scheme, host, status });
        } else {
          finish(null);
        }
      });
      req.on('error', () => finish(null));
      req.end();
    } catch (_) {
      finish(null);
    }
  });
}

async function probeCandidateLoopbackPort(port, opts = {}) {
  if (isPortBlacklisted(port)) return null;
  const timeoutMs = Number(opts.timeoutMs) || PROBE_TIMEOUT_MS;
  const schemes = opts.tryHttps ? ['http', 'https'] : ['http'];

  for (const scheme of schemes) {
    const [v4, v6] = await Promise.all([
      probeSingleHostPort('127.0.0.1', port, scheme, timeoutMs),
      probeSingleHostPort('::1', port, scheme, timeoutMs)
    ]);
    if (v4) return v4;
    if (v6) return v6;
  }
  return null;
}

function getDevPortsCachePath(cfgDir, wsHash) {
  const clean = String(wsHash || '').trim().toLowerCase().replace(/[^0-9a-f]/g, '');
  if (clean.length !== 16) return '';
  return path.join(cfgDir, 'checkpoints', `dev-ports-${clean}.json`);
}

async function probeWorkspaceDevPorts(cfgDir, wsPath, opts = {}) {
  const canon = resolveCanonicalWorkspaceLocal(wsPath);
  if (!cfgDir || !canon) {
    return { ok: false, wsHash: '', ports: [], publicPorts: [] };
  }
  const extracted = extractConfiguredWorkspacePorts(canon.realPath);
  const orderedCandidates = [];
  for (const p of extracted.ports) {
    if (!isPortBlacklisted(p) && !orderedCandidates.includes(p)) orderedCandidates.push(p);
  }
  const extraDefaults = Array.isArray(opts.defaultPorts) ? opts.defaultPorts : DEFAULT_DEV_PORTS;
  for (const p of extraDefaults) {
    if (!isPortBlacklisted(p) && !orderedCandidates.includes(p)) orderedCandidates.push(p);
  }

  const probeResults = await Promise.all(
    orderedCandidates.map((port) =>
      probeCandidateLoopbackPort(port, {
        timeoutMs: opts.timeoutMs || PROBE_TIMEOUT_MS,
        tryHttps: Boolean(opts.tryHttps || extracted.hintsHttps)
      })
    )
  );

  const live = [];
  for (const hit of probeResults) {
    if (hit && !isPortBlacklisted(hit.port)) {
      live.push({ port: hit.port, scheme: hit.scheme, host: hit.host });
      if (live.length >= MAX_DEV_PORTS_PER_CARD) break;
    }
  }

  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const cachePath = getDevPortsCachePath(cfgDir, canon.wsHash);
  if (cachePath) {
    try {
      writeJsonAtomicSync(cachePath, {
        wsHash: canon.wsHash,
        ports: live,
        probedAt: now
      });
    } catch (_) {}
  }

  const publicPorts = live.map((it) => ({ port: it.port, scheme: it.scheme }));
  return { ok: true, wsHash: canon.wsHash, ports: live, publicPorts };
}

function readCachedDevPorts(cfgDir, wsPathOrHash, opts = {}) {
  if (!cfgDir || !wsPathOrHash) return { wsHash: '', devPorts: [], rawPorts: [] };
  let wsHash = '';
  const rawArg = String(wsPathOrHash).trim();
  if (/^[0-9a-f]{16}$/i.test(rawArg)) {
    wsHash = rawArg.toLowerCase();
  } else {
    const canon = resolveCanonicalWorkspaceLocal(rawArg);
    wsHash = canon ? canon.wsHash : '';
  }
  if (!wsHash) return { wsHash: '', devPorts: [], rawPorts: [] };

  const cachePath = getDevPortsCachePath(cfgDir, wsHash);
  if (!cachePath) return { wsHash, devPorts: [], rawPorts: [] };
  const doc = readJsonSafe(cachePath);
  if (!doc || !Array.isArray(doc.ports)) return { wsHash, devPorts: [], rawPorts: [] };

  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const ttlMs = Number(opts.ttlMs) > 0 ? Number(opts.ttlMs) : DEV_PORTS_TTL_MS;
  const probedAt = Number(doc.probedAt) || 0;
  if (probedAt <= 0 || (now - probedAt) > ttlMs) {
    return { wsHash, devPorts: [], rawPorts: [] };
  }

  const rawPorts = [];
  const devPorts = [];
  for (const item of doc.ports) {
    const p = Number(item && item.port);
    if (isPortBlacklisted(p)) continue;
    const scheme = item && item.scheme === 'https' ? 'https' : 'http';
    const host = item && item.host === '::1' ? '::1' : '127.0.0.1';
    rawPorts.push({ port: p, scheme, host });
    devPorts.push({ port: p, scheme });
    if (devPorts.length >= MAX_DEV_PORTS_PER_CARD) break;
  }
  return { wsHash, devPorts, rawPorts };
}

function findAllowedCachedPortRecord(cfgDir, port, wsHashHint = '', now = Date.now()) {
  const p = Number(port);
  if (isPortBlacklisted(p)) return { allowed: false, record: null };

  if (wsHashHint && /^[0-9a-f]{16}$/i.test(wsHashHint)) {
    const hit = readCachedDevPorts(cfgDir, wsHashHint, { now });
    const match = hit.rawPorts.find((r) => r.port === p);
    if (match) return { allowed: true, record: match };
  }

  const cpDir = cfgDir ? path.join(cfgDir, 'checkpoints') : '';
  if (cpDir && fs.existsSync(cpDir)) {
    try {
      for (const fname of fs.readdirSync(cpDir)) {
        const m = /^dev-ports-([0-9a-f]{16})\.json$/.exec(fname);
        if (!m) continue;
        const hit = readCachedDevPorts(cfgDir, m[1], { now });
        const match = hit.rawPorts.find((r) => r.port === p);
        if (match) return { allowed: true, record: match };
      }
    } catch (_) {}
  }

  if (DEFAULT_DEV_PORTS_SET.has(p)) {
    return { allowed: true, record: null };
  }
  return { allowed: false, record: null };
}

// ---------------------------------------------------------------------------
// 2. Canonical IP / SSRF Policy & In-Process `<-loopback>` Socket Proxy
// ---------------------------------------------------------------------------
function parseIpv4Octets(ipStr) {
  const parts = String(ipStr || '').trim().split('.');
  if (parts.length !== 4) return null;
  const out = [];
  for (const seg of parts) {
    if (!/^\d{1,3}$/.test(seg)) return null;
    const n = Number(seg);
    if (n < 0 || n > 255) return null;
    out.push(n);
  }
  return out;
}

function isBlockedIpv4Octets(oct) {
  if (!oct || oct.length !== 4) return true;
  const [a, b, c] = oct;
  if (a === 0) return true;                                  // 0.0.0.0/8
  if (a === 10) return true;                                 // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true;         // 100.64.0.0/10 (CGNAT / Tailscale)
  if (a === 127) return true;                                // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true;                   // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true;          // 172.16.0.0/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24, 192.0.2.0/24
  if (a === 192 && b === 168) return true;                   // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true;      // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true;       // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return true;        // 203.0.113.0/24
  if (a >= 224) return true;                                 // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved
  return false;
}

function expandIpv6ToWords(rawIpv6) {
  let s = String(rawIpv6 || '').trim().toLowerCase();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  const zoneIdx = s.indexOf('%');
  if (zoneIdx >= 0) s = s.slice(0, zoneIdx);
  if (!s) return null;

  // Embedded dotted IPv4 tail (e.g. ::ffff:169.254.169.254)
  const lastColon = s.lastIndexOf(':');
  if (lastColon >= 0 && s.slice(lastColon + 1).includes('.')) {
    const oct = parseIpv4Octets(s.slice(lastColon + 1));
    if (!oct) return null;
    const hi = ((oct[0] << 8) | oct[1]).toString(16);
    const lo = ((oct[2] << 8) | oct[3]).toString(16);
    s = `${s.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const dblParts = s.split('::');
  if (dblParts.length > 2) return null;
  const left = dblParts[0] ? dblParts[0].split(':') : [];
  const right = dblParts.length === 2 && dblParts[1] ? dblParts[1].split(':') : [];
  if (dblParts.length === 1 && left.length !== 8) return null;
  const fillCount = dblParts.length === 2 ? (8 - left.length - right.length) : 0;
  if (fillCount < 0) return null;

  const full = [...left, ...Array(fillCount).fill('0'), ...right];
  if (full.length !== 8) return null;
  const words = [];
  for (const part of full) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    words.push(parseInt(part, 16));
  }
  return words;
}

function isBlockedIpAddress(rawIp) {
  let clean = String(rawIp || '').trim();
  if (clean.startsWith('[') && clean.endsWith(']')) clean = clean.slice(1, -1);
  const zoneIdx = clean.indexOf('%');
  if (zoneIdx >= 0) return true; // Any IPv6 zone index is link-local

  const v4 = parseIpv4Octets(clean);
  if (v4) return isBlockedIpv4Octets(v4);

  const words = expandIpv6ToWords(clean);
  if (!words) return true;

  const allZeroTop80 = words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0 && words[4] === 0;
  // :: (unspecified) or ::1 (loopback) or IPv4-compatible ::a.b.c.d
  if (allZeroTop80 && words[5] === 0) {
    if (words[6] === 0 && (words[7] === 0 || words[7] === 1)) return true;
    const compatOct = [words[6] >> 8, words[6] & 0xff, words[7] >> 8, words[7] & 0xff];
    return isBlockedIpv4Octets(compatOct);
  }
  // ::ffff:a.b.c.d (IPv4-mapped IPv6) or ::ffff:0:a.b.c.d
  if (allZeroTop80 && words[5] === 0xffff) {
    const mappedOct = [words[6] >> 8, words[6] & 0xff, words[7] >> 8, words[7] & 0xff];
    return isBlockedIpv4Octets(mappedOct);
  }
  if (words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0 && words[4] === 0xffff && words[5] === 0) {
    const transOct = [words[6] >> 8, words[6] & 0xff, words[7] >> 8, words[7] & 0xff];
    return isBlockedIpv4Octets(transOct);
  }
  // NAT64: RFC 6052 64:ff9b::/96 (words[2..5] === 0) vs RFC 8215 Local-Use 64:ff9b:1::/48 (always private/internal)
  if (words[0] === 0x0064 && words[1] === 0xff9b) {
    if (words[2] !== 0 || words[3] !== 0 || words[4] !== 0 || words[5] !== 0) return true;
    const natOct = [words[6] >> 8, words[6] & 0xff, words[7] >> 8, words[7] & 0xff];
    return isBlockedIpv4Octets(natOct);
  }
  // 6to4 2002::/16 embeds IPv4 in words[1..2]
  if (words[0] === 0x2002) {
    const sixOct = [words[1] >> 8, words[1] & 0xff, words[2] >> 8, words[2] & 0xff];
    if (isBlockedIpv4Octets(sixOct)) return true;
  }
  if ((words[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 Unique Local (ULA)
  if ((words[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 Link-Local
  if ((words[0] & 0xff00) === 0xff00) return true; // ff00::/8 Multicast
  if (words[0] === 0x2001 && words[1] === 0x0db8) return true; // 2001:db8::/32 Documentation
  if (words[0] === 0x0100 && words[1] === 0 && words[2] === 0 && words[3] === 0) return true; // 100::/64 Discard
  return false;
}

function evaluateUrlRequestPolicy(rawUrl, targetPort) {
  let u;
  try {
    u = new URL(String(rawUrl || ''));
  } catch (_) {
    return { allow: false, reason: 'invalid_url' };
  }

  const proto = u.protocol.toLowerCase();
  if (proto === 'data:' || proto === 'blob:') {
    return { allow: true, isDataOrBlob: true, isTargetLoopback: false };
  }
  if (proto !== 'http:' && proto !== 'https:' && proto !== 'ws:' && proto !== 'wss:') {
    return { allow: false, reason: `blocked_scheme:${proto}` };
  }

  const defaultPort = (proto === 'https:' || proto === 'wss:') ? 443 : 80;
  const port = u.port ? Number(u.port) : defaultPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { allow: false, reason: 'invalid_port' };
  }

  const hostClean = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!hostClean) {
    return { allow: false, reason: 'empty_host' };
  }

  const isTargetLoopbackHost = (hostClean === 'localhost' || hostClean === '127.0.0.1' || hostClean === '::1');
  if (isTargetLoopbackHost && port === Number(targetPort)) {
    return { allow: true, isTargetLoopback: true, hostname: hostClean, port };
  }

  if (
    hostClean === 'localhost' ||
    hostClean.endsWith('.localhost') ||
    hostClean.endsWith('.internal') ||
    hostClean.endsWith('.local') ||
    hostClean.endsWith('.home.arpa') ||
    hostClean === 'metadata' ||
    hostClean === 'instance-data' ||
    hostClean === 'metadata.google.internal'
  ) {
    return { allow: false, reason: 'blocked_internal_hostname' };
  }

  // Note: WHATWG URL already normalizes decimal/hex/octal IPv4 (e.g. 2852039166 -> 169.254.169.254)
  if (net.isIP(hostClean) !== 0) {
    if (isBlockedIpAddress(hostClean)) {
      return { allow: false, reason: 'blocked_ip_literal' };
    }
    return { allow: true, isTargetLoopback: false, verifiedIp: hostClean, hostname: hostClean, port };
  }

  if (/^\d+$/.test(hostClean) || /^0x[0-9a-f]+$/i.test(hostClean)) {
    return { allow: false, reason: 'blocked_numeric_host' };
  }

  return { allow: true, isTargetLoopback: false, needsDnsCheck: true, hostname: hostClean, port };
}

async function resolveVerifiedPublicIp(hostname, lookupFn = dns.lookup) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => finish({ ok: false, reason: 'dns_timeout' }), 1500);
    if (timer && typeof timer.unref === 'function') timer.unref();

    try {
      lookupFn(hostname, { all: true, verbatim: true }, (err, addrs) => {
        if (err || !Array.isArray(addrs) || addrs.length === 0) {
          finish({ ok: false, reason: 'dns_lookup_failed' });
          return;
        }
        for (const entry of addrs) {
          const ip = entry && entry.address ? String(entry.address) : '';
          if (!ip || isBlockedIpAddress(ip)) {
            finish({ ok: false, reason: `dns_rebinding_blocked:${ip || 'invalid'}` });
            return;
          }
        }
        finish({ ok: true, ip: addrs[0].address, family: addrs[0].family || 0 });
      });
    } catch (_) {
      finish({ ok: false, reason: 'dns_exception' });
    }
  });
}

function startLocalSsrfGuardProxy(opts) {
  const targetPort = Number(opts.targetPort);
  const targetLoopbackHost = opts.targetLoopbackHost === '::1' ? '::1' : '127.0.0.1';
  const lookupFn = opts.lookupFn || dns.lookup;
  const blockedRequests = [];
  const activeSockets = new Set();

  const recordBlock = (label) => {
    if (blockedRequests.length < 50) blockedRequests.push(label);
  };

  const trackSocket = (sock) => {
    if (!sock) return;
    activeSockets.add(sock);
    sock.on('close', () => activeSockets.delete(sock));
  };

  const resolveOutboundTarget = async (rawUrl) => {
    const pol = evaluateUrlRequestPolicy(rawUrl, targetPort);
    if (!pol.allow) {
      recordBlock(`${pol.reason}:${String(rawUrl).slice(0, 120)}`);
      return null;
    }
    if (pol.isTargetLoopback) {
      return { host: targetLoopbackHost, port: targetPort, isTargetLoopback: true, servername: 'localhost' };
    }
    if (pol.verifiedIp) {
      return { host: pol.verifiedIp, port: pol.port, isTargetLoopback: false, servername: pol.hostname };
    }
    const dnsOut = await resolveVerifiedPublicIp(pol.hostname, lookupFn);
    if (!dnsOut.ok) {
      recordBlock(`${dnsOut.reason}:${pol.hostname}:${pol.port}`);
      return null;
    }
    return { host: dnsOut.ip, port: pol.port, isTargetLoopback: false, servername: pol.hostname };
  };

  const server = http.createServer(async (req, res) => {
    trackSocket(req.socket);
    try {
      const u = new URL(req.url);
      const dest = await resolveOutboundTarget(req.url);
      if (!dest) {
        res.writeHead(403, { 'Content-Type': 'text/plain', 'Connection': 'close' });
        res.end('Blocked by visual snapshot network policy');
        return;
      }
      const fwdHeaders = Object.assign({}, req.headers);
      delete fwdHeaders['proxy-connection'];
      delete fwdHeaders['proxy-authorization'];
      const upstreamReq = http.request({
        hostname: dest.host,
        port: dest.port,
        path: (u.pathname || '/') + (u.search || ''),
        method: req.method,
        headers: fwdHeaders,
        timeout: 4500
      }, (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      });
      upstreamReq.on('timeout', () => { upstreamReq.destroy(); });
      upstreamReq.on('error', () => {
        if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
        res.end('Upstream unreachable');
      });
      req.pipe(upstreamReq);
    } catch (_) {
      if (!res.headersSent) res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('Bad proxy request');
    }
  });

  server.on('connect', async (req, clientSocket, head) => {
    trackSocket(clientSocket);
    try {
      const rawAuth = String(req.url || '').trim();
      const synthUrl = rawAuth.includes('://') ? rawAuth : `https://${rawAuth}`;
      const dest = await resolveOutboundTarget(synthUrl);
      if (!dest) {
        try {
          clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        } catch (_) {}
        clientSocket.destroy();
        return;
      }
      const upstreamSocket = net.connect({ host: dest.host, port: dest.port }, () => {
        try {
          clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head && head.length > 0) upstreamSocket.write(head);
          upstreamSocket.pipe(clientSocket);
          clientSocket.pipe(upstreamSocket);
        } catch (_) {
          upstreamSocket.destroy();
          clientSocket.destroy();
        }
      });
      trackSocket(upstreamSocket);
      upstreamSocket.setTimeout(5500, () => upstreamSocket.destroy());
      upstreamSocket.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstreamSocket.destroy());
    } catch (_) {
      clientSocket.destroy();
    }
  });

  server.on('upgrade', async (req, clientSocket, head) => {
    trackSocket(clientSocket);
    try {
      const rawUrl = /^https?:\/\//i.test(req.url)
        ? req.url
        : `http://${req.headers.host || ''}${req.url || '/'}`;
      const u = new URL(rawUrl);
      const dest = await resolveOutboundTarget(rawUrl);
      if (!dest) {
        clientSocket.destroy();
        return;
      }
      const upstreamSocket = net.connect({ host: dest.host, port: dest.port }, () => {
        const reqLines = [`${req.method || 'GET'} ${(u.pathname || '/') + (u.search || '')} HTTP/1.1`];
        for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
          const k = req.rawHeaders[i];
          if (/^proxy-/i.test(k)) continue;
          reqLines.push(`${k}: ${req.rawHeaders[i + 1]}`);
        }
        reqLines.push('\r\n');
        upstreamSocket.write(reqLines.join('\r\n'));
        if (head && head.length > 0) upstreamSocket.write(head);
        upstreamSocket.pipe(clientSocket);
        clientSocket.pipe(upstreamSocket);
      });
      trackSocket(upstreamSocket);
      upstreamSocket.setTimeout(5500, () => upstreamSocket.destroy());
      upstreamSocket.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstreamSocket.destroy());
    } catch (_) {
      clientSocket.destroy();
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      resolve({
        port,
        blockedRequests,
        close: () => {
          for (const s of activeSockets) {
            try { s.destroy(); } catch (_) {}
          }
          activeSockets.clear();
          try { server.close(); } catch (_) {}
        }
      });
    });
  });
}

// ---------------------------------------------------------------------------
// 3. System Chromium Discovery & CDP Pipe / WebSocket Transport
// ---------------------------------------------------------------------------
function findPlaywrightChromiumBinary(homeDir) {
  const roots = [
    path.join(homeDir, '.cache', 'ms-playwright'),
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'ms-playwright') : '',
    path.join(homeDir, 'Library', 'Caches', 'ms-playwright')
  ].filter(Boolean);

  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    try {
      const dirs = fs.readdirSync(root)
        .filter((d) => d.startsWith('chromium-'))
        .sort()
        .reverse();
      for (const dir of dirs) {
        const subCandidates = [
          path.join(root, dir, 'chrome-win', 'chrome.exe'),
          path.join(root, dir, 'chrome-win64', 'chrome.exe'),
          path.join(root, dir, 'chrome-linux', 'chrome'),
          path.join(root, dir, 'chrome-linux64', 'chrome'),
          path.join(root, dir, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium')
        ];
        for (const c of subCandidates) {
          if (fs.existsSync(c)) return c;
        }
      }
    } catch (_) {}
  }
  return '';
}

function findBrowserBinary(opts = {}) {
  const explicit = String(opts.browserPath || process.env.AGENT_REMOTE_BROWSER || '').trim();
  if (explicit) {
    if (explicit === '__NONE__') return '';
    return fs.existsSync(explicit) ? explicit : '';
  }

  const platform = opts.platform || process.platform;
  const homeDir = opts.homeDir || os.homedir();
  const candidates = [];

  if (platform === 'win32') {
    const pf = process.env.PROGRAMFILES || 'C:\\Program Files';
    const pf86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    const localApp = process.env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
    candidates.push(
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(localApp, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Chromium', 'Application', 'chrome.exe'),
      path.join(localApp, 'Chromium', 'Application', 'chrome.exe'),
      path.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      path.join(pf86, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      path.join(localApp, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')
    );
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/microsoft-edge',
      '/usr/bin/microsoft-edge-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
      '/usr/bin/brave-browser'
    );
  }

  for (const c of candidates) {
    try {
      if (c && fs.existsSync(c)) return c;
    } catch (_) {}
  }

  return findPlaywrightChromiumBinary(homeDir);
}

function killProcessTreeByPid(rawPid) {
  const pid = Number(rawPid);
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 2500
      });
    } catch (_) {}
  } else {
    try { process.kill(-pid, 'SIGKILL'); } catch (_) {}
  }
  try { process.kill(pid, 'SIGKILL'); } catch (_) {}
}

function killBrowserProcessTree(child) {
  if (!child || !child.pid) return;
  killProcessTreeByPid(child.pid);
  try { child.kill('SIGKILL'); } catch (_) {}
}

function removeDirWithRetrySync(dirPath, attempts = 4) {
  if (!dirPath) return;
  for (let i = 0; i < attempts; i++) {
    try {
      if (!fs.existsSync(dirPath)) return;
      fs.rmSync(dirPath, { recursive: true, force: true });
      if (!fs.existsSync(dirPath)) return;
    } catch (_) {}
    if (i + 1 < attempts) sleepSyncMs(60 * (i + 1));
  }
}

function sweepStaleVsnapTempDirs(tmpRoot = os.tmpdir(), maxAgeMs = VSNAP_STALE_TMP_MS, now = Date.now()) {
  let removed = 0;
  if (!tmpRoot || !fs.existsSync(tmpRoot)) return removed;
  try {
    for (const entry of fs.readdirSync(tmpRoot)) {
      if (!entry.startsWith(VSNAP_TMP_PREFIX)) continue;
      const full = path.join(tmpRoot, entry);
      try {
        const st = fs.lstatSync(full);
        if (!st.isDirectory()) continue;
        if (maxAgeMs <= 0 || (now - st.mtimeMs) > maxAgeMs) {
          removeDirWithRetrySync(full, 2);
          removed++;
        }
      } catch (_) {}
    }
  } catch (_) {}
  return removed;
}

function buildMaskedWsTextFrame(str) {
  const payload = Buffer.from(str, 'utf8');
  const mask = crypto.randomBytes(4);
  let header;
  if (payload.length < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x81;
    header[1] = 0x80 | payload.length;
    mask.copy(header, 2);
  } else if (payload.length < 65536) {
    header = Buffer.alloc(8);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
    mask.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = 0x81;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
    mask.copy(header, 10);
  }
  const masked = Buffer.allocUnsafe(payload.length);
  for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([header, masked]);
}

function connectLocalCdpWebSocket(wsUrl, onRawMessage) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const u = new URL(wsUrl);
    const key = crypto.randomBytes(16).toString('base64');
    const req = http.request({
      hostname: u.hostname,
      port: Number(u.port),
      path: u.pathname + u.search,
      method: 'GET',
      headers: {
        'Connection': 'Upgrade',
        'Upgrade': 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13'
      }
    });
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { req.destroy(); } catch (_) {}
        reject(new Error('CDP WebSocket handshake timeout'));
      }
    }, 3000);
    if (timer && typeof timer.unref === 'function') timer.unref();

    req.on('upgrade', (_res, socket, head) => {
      clearTimeout(timer);
      if (settled) {
        socket.destroy();
        return;
      }
      settled = true;
      let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
      let fragChunks = [];

      const drainFrames = () => {
        while (buf.length >= 2) {
          const b0 = buf[0];
          const b1 = buf[1];
          const fin = (b0 & 0x80) !== 0;
          const opcode = b0 & 0x0f;
          const masked = (b1 & 0x80) !== 0;
          let len = b1 & 0x7f;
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
          const maskLen = masked ? 4 : 0;
          if (buf.length < offset + maskLen + len) return;
          let data = buf.subarray(offset + maskLen, offset + maskLen + len);
          if (masked) {
            const m = buf.subarray(offset, offset + 4);
            const unmasked = Buffer.allocUnsafe(len);
            for (let i = 0; i < len; i++) unmasked[i] = data[i] ^ m[i & 3];
            data = unmasked;
          }
          buf = buf.subarray(offset + maskLen + len);
          if (opcode === 0x1 || opcode === 0x0) {
            fragChunks.push(Buffer.from(data));
            if (fin) {
              const fullStr = Buffer.concat(fragChunks).toString('utf8');
              fragChunks = [];
              onRawMessage(fullStr);
            }
          } else if (opcode === 0x8) {
            socket.destroy();
            return;
          }
        }
      };

      if (buf.length > 0) drainFrames();
      socket.on('data', (chunk) => {
        buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
        drainFrames();
      });
      resolve({
        sendRaw: (jsonStr) => {
          if (!socket.destroyed) socket.write(buildMaskedWsTextFrame(jsonStr));
        },
        close: () => {
          try { socket.destroy(); } catch (_) {}
        }
      });
    });

    req.on('error', (err) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    req.end();
  });
}

function createCdpRpcSession(transportSendFn, registerReceiverFn) {
  let nextId = 1;
  const pending = new Map();
  const eventListeners = [];

  registerReceiverFn((rawStr) => {
    let msg;
    try {
      msg = JSON.parse(rawStr);
    } catch (_) {
      return;
    }
    if (msg && msg.id && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(msg.error.message || 'CDP error'));
      } else {
        entry.resolve(msg.result || {});
      }
      return;
    }
    if (msg && msg.method) {
      for (const fn of eventListeners) {
        try { fn(msg); } catch (_) {}
      }
    }
  });

  const send = (method, params = {}, sessionId = '', timeoutMs = 4500) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, timeoutMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
      pending.set(id, { resolve, reject, timer });
      const pkt = { id, method, params };
      if (sessionId) pkt.sessionId = sessionId;
      try {
        transportSendFn(JSON.stringify(pkt));
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });

  const onEvent = (fn) => {
    eventListeners.push(fn);
  };

  const closeAllPending = (reason = 'CDP closed') => {
    for (const [, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    pending.clear();
  };

  return { send, onEvent, closeAllPending };
}

function buildChromiumLaunchArgs({ userDataDir, proxyPort, isHttps }) {
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--no-startup-window',
    '--window-position=-32000,-32000',
    '--mute-audio',
    '--disable-background-networking',
    '--disable-extensions',
    '--disable-sync',
    '--disable-default-apps',
    '--disable-component-update',
    '--disable-breakpad',
    '--disable-crash-reporter',
    '--disable-file-system',
    '--disable-quic',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--host-resolver-rules=MAP metadata.google.internal ~NOTFOUND, MAP metadata ~NOTFOUND',
    `--proxy-server=http://127.0.0.1:${proxyPort}`,
    '--proxy-bypass-list=<-loopback>',
    `--user-data-dir=${userDataDir}`
  ];
  if (isHttps) {
    args.push('--ignore-certificate-errors');
  }
  return args;
}

async function launchBrowserWithCdp(browserBin, baseArgs, userDataDir, preferPortFallback = false, onChildSpawned = null) {
  if (!preferPortFallback) {
    const pipeArgs = [...baseArgs, '--remote-debugging-pipe', 'about:blank'];
    let child = null;
    try {
      child = spawn(browserBin, pipeArgs, {
        stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32'
      });
      if (typeof onChildSpawned === 'function') onChildSpawned(child);
      if (child && child.stdio && child.stdio[3] && child.stdio[4]) {
        let onMsg = () => {};
        let rxBuf = '';
        child.stdio[4].on('data', (chunk) => {
          rxBuf += chunk.toString('utf8');
          let idx;
          while ((idx = rxBuf.indexOf('\0')) >= 0) {
            const frame = rxBuf.slice(0, idx);
            rxBuf = rxBuf.slice(idx + 1);
            if (frame) onMsg(frame);
          }
        });
        child.stdio[3].on('error', () => {});
        child.stdio[4].on('error', () => {});
        const cdp = createCdpRpcSession(
          (jsonStr) => child.stdio[3].write(jsonStr + '\0'),
          (fn) => { onMsg = fn; }
        );
        child.once('exit', () => cdp.closeAllPending('Browser exited'));
        await cdp.send('Browser.getVersion', {}, '', 3200);
        return { child, cdp, closeTransport: () => cdp.closeAllPending('Done'), mode: 'pipe' };
      }
    } catch (_) {
      if (child) killBrowserProcessTree(child);
    }
  }

  // Fallback: --remote-debugging-port=0 (reads stderr or DevToolsActivePort)
  removeDirWithRetrySync(userDataDir, 2);
  fs.mkdirSync(userDataDir, { recursive: true });
  const portArgs = [...baseArgs, '--remote-debugging-port=0', 'about:blank'];
  const child = spawn(browserBin, portArgs, {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
    detached: process.platform !== 'win32'
  });
  if (typeof onChildSpawned === 'function') onChildSpawned(child);

  try {
    const wsUrl = await new Promise((resolve, reject) => {
      let settled = false;
      let stderr = '';
      const finish = (err, url) => {
        if (settled) return;
        settled = true;
        clearInterval(poller);
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(url);
      };
      child.stderr.on('data', (d) => {
        stderr += d.toString('utf8');
        const m = stderr.match(/DevTools listening on (ws:\/\/[^\r\n]+)/);
        if (m) finish(null, m[1].trim());
      });
      child.once('exit', (code) => finish(new Error(`Browser exited early (${code})`)));
      const activePortPath = path.join(userDataDir, 'DevToolsActivePort');
      const poller = setInterval(() => {
        try {
          if (fs.existsSync(activePortPath)) {
            const lines = fs.readFileSync(activePortPath, 'utf8').trim().split(/\r?\n/);
            const p = Number(lines[0]);
            const wsPath = (lines[1] || '/devtools/browser').trim();
            if (p > 0 && wsPath) {
              finish(null, `ws://127.0.0.1:${p}${wsPath}`);
            }
          }
        } catch (_) {}
      }, 60);
      const timer = setTimeout(() => finish(new Error('DevTools port discovery timeout')), 3800);
      if (timer && typeof timer.unref === 'function') timer.unref();
    });

    let onMsg = () => {};
    const wsConn = await connectLocalCdpWebSocket(wsUrl, (raw) => onMsg(raw));
    const cdp = createCdpRpcSession((s) => wsConn.sendRaw(s), (fn) => { onMsg = fn; });
    child.once('exit', () => cdp.closeAllPending('Browser exited'));
    return {
      child,
      cdp,
      closeTransport: () => {
        cdp.closeAllPending('Done');
        wsConn.close();
      },
      mode: 'port0'
    };
  } catch (err) {
    killBrowserProcessTree(child);
    throw err;
  }
}

function formatConsoleArg(arg) {
  if (!arg || typeof arg !== 'object') return '';
  if (arg.value !== undefined) {
    return typeof arg.value === 'string' ? arg.value : JSON.stringify(arg.value);
  }
  if (arg.description) return String(arg.description);
  if (arg.unserializableValue) return String(arg.unserializableValue);
  return String(arg.type || '');
}

async function captureLocalhostVisualCore(opts = {}) {
  const startedAt = Date.now();
  const port = Number(opts.port);
  if (isPortBlacklisted(port)) {
    return { ok: false, code: 'PORT_NOT_ALLOWED' };
  }
  const routeCheck = validateRoutePath(opts.routePath || '/');
  if (!routeCheck.ok) {
    return { ok: false, code: routeCheck.code };
  }
  const routePath = routeCheck.path;
  const viewportMode = opts.viewport === 'desktop' ? 'desktop' : 'mobile';
  const snapId = SNAP_ID_RE.test(String(opts.snapId || '')) ? String(opts.snapId) : generateSnapId();

  const browserBin = findBrowserBinary(opts);
  if (!browserBin) {
    return { ok: false, code: 'BROWSER_NOT_FOUND', snapId };
  }

  // Verify target loopback port is actually reachable right now & pick winning stack (127.0.0.1 vs ::1)
  const liveProbe = await probeCandidateLoopbackPort(port, {
    timeoutMs: opts.probeTimeoutMs || 600,
    tryHttps: opts.scheme === 'https' || opts.tryHttps === true
  });
  // Allow non-root or dynamic apps whose `/` might return non-HTML while routePath is HTML:
  // fall back to fast TCP connect probe if HTTP `/` probe didn't match HTML.
  let targetHost = liveProbe ? liveProbe.host : '';
  let targetScheme = liveProbe ? liveProbe.scheme : (opts.scheme === 'https' ? 'https' : 'http');
  if (!targetHost) {
    const tcpProbe = (host) => new Promise((res) => {
      const s = net.connect({ host, port }, () => { s.destroy(); res(host); });
      s.setTimeout(350, () => { s.destroy(); res(''); });
      s.on('error', () => res(''));
    });
    const [h4, h6] = await Promise.all([tcpProbe('127.0.0.1'), tcpProbe('::1')]);
    targetHost = h4 || h6;
  }
  if (!targetHost) {
    return { ok: false, code: 'TARGET_UNREACHABLE', snapId, port };
  }

  const watchdogMs = Math.max(1000, Math.min(20000, Number(opts.watchdogMs) || VSNAP_WATCHDOG_MS));
  const userDataDir = path.join(opts.tmpRoot || os.tmpdir(), `${VSNAP_TMP_PREFIX}${snapId}`);
  fs.mkdirSync(userDataDir, { recursive: true });

  let proxy = null;
  let launched = null;
  let activeBrowserChild = null;
  let timedOut = false;
  let triggerWatchdogAbort = () => {};
  const watchdogPromise = new Promise((resolve) => {
    triggerWatchdogAbort = () => resolve({ ok: false, code: 'CAPTURE_TIMEOUT', snapId, port });
  });

  const watchdogTimer = setTimeout(() => {
    timedOut = true;
    if (activeBrowserChild) killBrowserProcessTree(activeBrowserChild);
    if (launched && launched.child) killBrowserProcessTree(launched.child);
    if (launched && launched.closeTransport) launched.closeTransport();
    if (proxy) proxy.close();
    triggerWatchdogAbort();
  }, watchdogMs);
  if (watchdogTimer && typeof watchdogTimer.unref === 'function') watchdogTimer.unref();

  try {
    const executeCaptureFlow = async () => {
    proxy = await startLocalSsrfGuardProxy({
      targetPort: port,
      targetLoopbackHost: targetHost,
      lookupFn: opts.lookupFn
    });

    const baseArgs = buildChromiumLaunchArgs({
      userDataDir,
      proxyPort: proxy.port,
      isHttps: targetScheme === 'https'
    });

    launched = await launchBrowserWithCdp(
      browserBin,
      baseArgs,
      userDataDir,
      Boolean(opts.preferPortFallback),
      (spawnedChild) => {
        activeBrowserChild = spawnedChild;
        if (timedOut) killBrowserProcessTree(spawnedChild);
      }
    );
    const { cdp } = launched;

    const collectedErrors = [];
    const seenErrorSet = new Set();
    const pushErrorLine = (kind, rawMsg) => {
      if (collectedErrors.length >= VSNAP_MAX_ERRORS) return;
      const scrubbed = scrubTextLocal(String(rawMsg || '').replace(/\s+/g, ' ').trim())
        .slice(0, VSNAP_MAX_ERROR_CHARS);
      if (!scrubbed) return;
      const key = `${kind}|${scrubbed}`;
      if (seenErrorSet.has(key)) return;
      seenErrorSet.add(key);
      collectedErrors.push({ kind, text: scrubbed });
    };

    const inflightReqs = new Set();
    let lastNetChangeAt = Date.now();
    let loadFired = false;
    let mainSessionId = '';

    const enableFetchOnSession = async (sid) => {
      try {
        await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, sid, 2000);
      } catch (_) {}
    };

    cdp.onEvent((msg) => {
      const sid = msg.sessionId || '';
      const p = msg.params || {};

      if (msg.method === 'Target.attachedToTarget' && p.sessionId) {
        enableFetchOnSession(p.sessionId).then(() => {
          if (p.waitingForDebugger) {
            cdp.send('Runtime.runIfWaitingForDebugger', {}, p.sessionId, 1500).catch(() => {});
          }
        });
        return;
      }

      if (msg.method === 'Fetch.requestPaused' && p.requestId) {
        const reqUrl = (p.request && p.request.url) || '';
        const pol = evaluateUrlRequestPolicy(reqUrl, port);
        if (!pol.allow) {
          proxy.blockedRequests.push(`CDP:${pol.reason}:${reqUrl.slice(0, 100)}`);
          cdp.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'BlockedByClient' }, sid, 1500).catch(() => {});
        } else {
          cdp.send('Fetch.continueRequest', { requestId: p.requestId }, sid, 1500).catch(() => {});
        }
        return;
      }

      if (sid !== mainSessionId) return;

      if (msg.method === 'Page.loadEventFired') {
        loadFired = true;
        lastNetChangeAt = Date.now();
      } else if (msg.method === 'Network.requestWillBeSent' && p.requestId) {
        inflightReqs.add(p.requestId);
        lastNetChangeAt = Date.now();
      } else if ((msg.method === 'Network.loadingFinished' || msg.method === 'Network.loadingFailed') && p.requestId) {
        inflightReqs.delete(p.requestId);
        lastNetChangeAt = Date.now();
      } else if (msg.method === 'Network.responseReceived' && p.response) {
        const st = Number(p.response.status) || 0;
        if (st >= 500) {
          pushErrorLine('http', `HTTP ${st} ${p.response.url || ''}`);
        }
      } else if (msg.method === 'Runtime.consoleAPICalled' && p.type === 'error') {
        const joined = Array.isArray(p.args) ? p.args.map(formatConsoleArg).filter(Boolean).join(' ') : '';
        pushErrorLine('console', joined || 'console.error');
      } else if (msg.method === 'Runtime.exceptionThrown' && p.exceptionDetails) {
        const det = p.exceptionDetails;
        const desc = (det.exception && det.exception.description) || det.text || 'Uncaught exception';
        pushErrorLine('pageerror', desc);
      }
    });

    const created = await cdp.send('Target.createTarget', { url: 'about:blank' }, '', 2500);
    const attached = await cdp.send('Target.attachToTarget', { targetId: created.targetId, flatten: true }, '', 2500);
    mainSessionId = attached.sessionId;

    await Promise.all([
      cdp.send('Page.enable', {}, mainSessionId, 2000),
      cdp.send('Runtime.enable', {}, mainSessionId, 2000),
      cdp.send('Network.enable', {}, mainSessionId, 2000),
      enableFetchOnSession(mainSessionId),
      cdp.send('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true
      }, mainSessionId, 2000).catch(() => {})
    ]);

    const vpSpec = viewportMode === 'desktop'
      ? { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }
      : { width: 390, height: 844, deviceScaleFactor: 2, mobile: true };
    await cdp.send('Emulation.setDeviceMetricsOverride', vpSpec, mainSessionId, 2000);

    const displayUrl = `${targetScheme}://localhost:${port}${routePath}`;
    await cdp.send('Page.navigate', { url: displayUrl }, mainSessionId, 4000);

    // Wait for `load` + 500 ms network quiet, capped at 4000 ms
    const navStart = Date.now();
    const navDeadline = navStart + Math.min(VSNAP_NAV_MAX_WAIT_MS, Number(opts.navMaxWaitMs) || VSNAP_NAV_MAX_WAIT_MS);
    while (Date.now() < navDeadline && !timedOut) {
      if (loadFired && inflightReqs.size === 0 && (Date.now() - lastNetChangeAt) >= VSNAP_NAV_QUIET_MS) {
        break;
      }
      await new Promise((r) => setTimeout(r, 60));
    }

    if (opts.simulateHangMs && Number(opts.simulateHangMs) > 0) {
      await new Promise((r) => setTimeout(r, Number(opts.simulateHangMs)));
    }
    if (timedOut) {
      return { ok: false, code: 'CAPTURE_TIMEOUT', snapId, port };
    }

    let pageTitle = '';
    try {
      const evalRes = await cdp.send('Runtime.evaluate', {
        expression: 'String(document.title || "").slice(0, 120)',
        returnByValue: true
      }, mainSessionId, 1200);
      if (evalRes && evalRes.result && typeof evalRes.result.value === 'string') {
        pageTitle = scrubTextLocal(evalRes.result.value.trim()).slice(0, 120);
      }
    } catch (_) {}

    const maxBytes = Number(opts.maxWebpBytes) || VSNAP_MAX_WEBP_BYTES;
    let shot = await cdp.send('Page.captureScreenshot', { format: 'webp', quality: 72 }, mainSessionId, 3500);
    let webpBytes = new Uint8Array(Buffer.from(shot.data, 'base64'));

    if (webpBytes.byteLength > maxBytes) {
      shot = await cdp.send('Page.captureScreenshot', { format: 'webp', quality: 50 }, mainSessionId, 3500);
      webpBytes = new Uint8Array(Buffer.from(shot.data, 'base64'));
    }
    if (webpBytes.byteLength > maxBytes && vpSpec.deviceScaleFactor > 1) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: vpSpec.width,
        height: vpSpec.height,
        deviceScaleFactor: 1,
        mobile: vpSpec.mobile
      }, mainSessionId, 2000);
      shot = await cdp.send('Page.captureScreenshot', { format: 'webp', quality: 50 }, mainSessionId, 3500);
      webpBytes = new Uint8Array(Buffer.from(shot.data, 'base64'));
    }
    if (webpBytes.byteLength > maxBytes) {
      shot = await cdp.send('Page.captureScreenshot', { format: 'webp', quality: 32 }, mainSessionId, 3500);
      webpBytes = new Uint8Array(Buffer.from(shot.data, 'base64'));
    }
    const hardCloudRawCap = 220 * 1024; // Guarantees base64url AES-GCM ct <= 300,000 chars
    if (webpBytes.byteLength > hardCloudRawCap) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 960,
        height: 600,
        deviceScaleFactor: 1,
        mobile: vpSpec.mobile
      }, mainSessionId, 2000);
      shot = await cdp.send('Page.captureScreenshot', { format: 'webp', quality: 25 }, mainSessionId, 3500);
      webpBytes = new Uint8Array(Buffer.from(shot.data, 'base64'));
    }
    if (webpBytes.byteLength > hardCloudRawCap) {
      return {
        ok: false,
        code: 'CAPTURE_FAILED',
        snapId,
        port,
        reason: 'image_exceeds_cloud_budget'
      };
    }

    return {
      ok: true,
      snapId,
      webpBytes,
      meta: {
        url: displayUrl,
        port,
        routePath,
        viewport: viewportMode,
        capturedAt: Date.now(),
        elapsedMs: Date.now() - startedAt,
        title: pageTitle,
        errors: collectedErrors
      },
      blockedRequests: proxy ? proxy.blockedRequests.slice() : [],
      transportMode: launched.mode
    };
    };

    return await Promise.race([executeCaptureFlow(), watchdogPromise]);
  } catch (err) {
    if (timedOut) {
      return { ok: false, code: 'CAPTURE_TIMEOUT', snapId, port };
    }
    return {
      ok: false,
      code: 'CAPTURE_FAILED',
      snapId,
      port,
      reason: scrubTextLocal((err && err.message) || 'capture_error').slice(0, 140)
    };
  } finally {
    clearTimeout(watchdogTimer);
    if (launched && launched.closeTransport) {
      try { launched.closeTransport(); } catch (_) {}
    }
    if (activeBrowserChild) {
      killBrowserProcessTree(activeBrowserChild);
    }
    if (launched && launched.child) {
      killBrowserProcessTree(launched.child);
    }
    if (proxy) {
      try { proxy.close(); } catch (_) {}
    }
    removeDirWithRetrySync(userDataDir, 4);
  }
}

// ---------------------------------------------------------------------------
// 4. Isolated `vsnap` Sequence Stream, Detached Launcher & Cloud Upload
// ---------------------------------------------------------------------------
function getVsnapLockPath(cfgDir) {
  return path.join(cfgDir, 'checkpoints', 'vsnap.lock');
}

function getVsnapLaunchMutexPath(cfgDir) {
  return path.join(cfgDir, 'checkpoints', 'vsnap-launch.lock');
}

function getVsnapCooldownPath(cfgDir) {
  return path.join(cfgDir, 'checkpoints', 'vsnap-cooldown.json');
}

function nextVsnapStreamSeq(cfgDir, nowMs = Date.now()) {
  const seqFile = path.join(cfgDir, 'seq-out-vsnap.json');
  const lockFile = path.join(cfgDir, 'seq-out-vsnap.lock');
  const lock = acquireLockCompat(lockFile, { staleMs: 5000, timeoutMs: 1200 });
  if (!lock.acquired) {
    throw Object.assign(new Error('Lock timeout: seq-out-vsnap'), { code: 'LOCK_TIMEOUT' });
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

function postJsonNative(urlStr, pcToken, bodyObj, timeoutMs = 6500) {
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
    }, Math.max(300, timeoutMs));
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

async function encryptVisualSnapshotEnvelopes(cfg, snapId, webpBytes, metaObj) {
  if (!e2ee || typeof e2ee.encryptBlobBytes !== 'function' || typeof e2ee.encryptBlob !== 'function') {
    throw new Error('e2ee binary blob API is unavailable');
  }
  const [imgEnvelope, metaEnvelope] = await Promise.all([
    e2ee.encryptBlobBytes(cfg.e2eeKey, webpBytes, {
      deviceId: cfg.deviceId,
      blobId: snapId,
      purpose: 'visual_snap'
    }),
    e2ee.encryptBlob(cfg.e2eeKey, metaObj, {
      deviceId: cfg.deviceId,
      blobId: snapId,
      purpose: 'visual_meta'
    })
  ]);
  return { imgEnvelope, metaEnvelope };
}

function isVsnapCurrentlyLocked(cfgDir) {
  const lockObj = readJsonSafe(getVsnapLockPath(cfgDir));
  if (!lockObj || !lockObj.pid) return false;
  return isPidAliveLocal(Number(lockObj.pid));
}

function startDetachedVisualSnapshot(cfgDir, cfg, cmdObj, opts = {}) {
  if (!cfgDir || !cmdObj || typeof cmdObj !== 'object') {
    return { ok: false, code: 'INVALID_RPC' };
  }
  const port = Number(cmdObj.port);
  const routeCheck = validateRoutePath(cmdObj.path !== undefined ? cmdObj.path : cmdObj.routePath);
  if (!routeCheck.ok) {
    return { ok: false, code: routeCheck.code };
  }
  const viewport = cmdObj.viewport === 'desktop' ? 'desktop' : 'mobile';
  const rawSnapId = String(cmdObj.snapId || '').trim();
  if (rawSnapId && !SNAP_ID_RE.test(rawSnapId)) {
    return { ok: false, code: 'INVALID_SNAP_ID' };
  }
  const snapId = rawSnapId || generateSnapId();

  let wsHashHint = String(cmdObj.wsHash || '').trim().toLowerCase();
  if (!/^[0-9a-f]{16}$/.test(wsHashHint) && cmdObj.checkpointId) {
    const cleanCp = String(cmdObj.checkpointId).trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
    const cpDoc = readJsonSafe(path.join(cfgDir, 'checkpoints', `cp-${cleanCp}.json`));
    if (cpDoc && typeof cpDoc.wsHash === 'string' && /^[0-9a-f]{16}$/.test(cpDoc.wsHash)) {
      wsHashHint = cpDoc.wsHash;
    }
  }

  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const portAuth = findAllowedCachedPortRecord(cfgDir, port, wsHashHint, now);
  if (!portAuth.allowed) {
    return { ok: false, code: 'PORT_NOT_ALLOWED', port };
  }

  const browserBin = findBrowserBinary(opts);
  if (!browserBin) {
    return { ok: false, code: 'BROWSER_NOT_FOUND', snapId };
  }

  const mutex = acquireLockCompat(getVsnapLaunchMutexPath(cfgDir), { staleMs: 3000, timeoutMs: 800 });
  if (!mutex.acquired) {
    return { ok: false, code: 'VSNAP_BUSY' };
  }

  try {
    if (isVsnapCurrentlyLocked(cfgDir)) {
      return { ok: false, code: 'VSNAP_BUSY' };
    }
    const cooldownMs = opts.cooldownMs !== undefined ? Number(opts.cooldownMs) : VSNAP_COOLDOWN_MS;
    const cdDoc = readJsonSafe(getVsnapCooldownPath(cfgDir));
    if (cdDoc) {
      const lastStarted = Number(cdDoc.startedAt) || 0;
      const reservedPid = Number(cdDoc.launcherPid) || 0;
      if (cdDoc.inFlight && (now - lastStarted) < 10000 && reservedPid > 0 && isPidAliveLocal(reservedPid)) {
        return { ok: false, code: 'VSNAP_BUSY' };
      }
      if (cooldownMs > 0 && lastStarted > 0 && (now - lastStarted) < cooldownMs) {
        return { ok: false, code: 'VSNAP_BUSY', retryAfterMs: cooldownMs - (now - lastStarted) };
      }
    }
    writeJsonAtomicSync(getVsnapCooldownPath(cfgDir), {
      snapId,
      port,
      startedAt: now,
      inFlight: true,
      launcherPid: process.pid
    });
  } finally {
    mutex.release();
  }

  const scheme = (portAuth.record && portAuth.record.scheme === 'https') ? 'https' : 'http';
  const relayOverride = resolveTrustedRelayUrl(opts.relayUrl || (cfg && cfg.relayUrl)) || DEFAULT_RELAY_URL;
  const origRpcId = String(cmdObj.rpcId || '').trim();
  const sid = String(opts.sid || cmdObj.sid || '').trim();
  const keyFp = (cfg && cfg.e2eeKey) ? sha256StringHex(cfg.e2eeKey).slice(0, 16) : '';

  if (opts.inlineForTest === true) {
    return {
      ok: true,
      accepted: true,
      snapId,
      port,
      routePath: routeCheck.path,
      viewport,
      scheme,
      promise: runDetachedCaptureWorker({
        cfgDir,
        port,
        routePath: routeCheck.path,
        viewport,
        snapId,
        scheme,
        relayUrl: relayOverride,
        origRpcId,
        sid,
        expectedKeyFp: keyFp,
        browserPath: opts.browserPath,
        lookupFn: opts.lookupFn,
        watchdogMs: opts.watchdogMs
      })
    };
  }

  const args = [
    __filename,
    'capture',
    '--cfg', String(cfgDir),
    '--port', String(port),
    '--path', routeCheck.path,
    '--vp', viewport,
    '--snap', snapId,
    '--scheme', scheme,
    '--relay', relayOverride,
    '--rpc', origRpcId,
    '--sid', sid,
    '--kfp', keyFp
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
    return { ok: true, accepted: true, snapId, pid: child.pid || 0 };
  } catch (_) {
    try { fs.unlinkSync(getVsnapCooldownPath(cfgDir)); } catch (_) {}
    return { ok: false, code: 'CAPTURE_SPAWN_FAILED' };
  }
}

async function runDetachedCaptureWorker(params) {
  const cfgDir = String(params.cfgDir || '').trim();
  const snapId = String(params.snapId || '').trim();
  const port = Number(params.port);
  if (!cfgDir || !SNAP_ID_RE.test(snapId) || isPortBlacklisted(port)) {
    return { ok: false, code: 'INVALID_WORKER_ARGS' };
  }

  sweepStaleVsnapTempDirs();

  const workerLock = acquireLockCompat(getVsnapLockPath(cfgDir), {
    checkBootEpoch: true,
    timeoutMs: 1200
  });
  if (!workerLock.acquired) {
    return { ok: false, code: 'VSNAP_BUSY' };
  }

  try {
    const capRes = await captureLocalhostVisualCore({
      port,
      routePath: params.routePath || '/',
      viewport: params.viewport || 'mobile',
      snapId,
      scheme: params.scheme || 'http',
      browserPath: params.browserPath,
      lookupFn: params.lookupFn,
      watchdogMs: params.watchdogMs
    });

    // Re-read config right before upload to honor key rotation or disable during the 2-3s capture
    const freshCfg = readJsonSafe(path.join(cfgDir, 'config.json'));
    if (!freshCfg || freshCfg.enabled === false || !freshCfg.pcToken || !freshCfg.deviceId || !freshCfg.e2eeKey) {
      return { ok: false, code: 'CONFIG_REVOKED_DURING_CAPTURE' };
    }
    if (params.expectedKeyFp) {
      const curFp = sha256StringHex(freshCfg.e2eeKey).slice(0, 16);
      if (curFp !== params.expectedKeyFp) {
        return { ok: false, code: 'KEY_ROTATED_DURING_CAPTURE' };
      }
    }

    const relayUrl = resolveTrustedRelayUrl(params.relayUrl || freshCfg.relayUrl);
    if (!relayUrl) {
      return { ok: false, code: 'UNTRUSTED_RELAY' };
    }

    const webpBytes = capRes.ok ? capRes.webpBytes : new Uint8Array(0);
    const metaPayload = capRes.ok
      ? capRes.meta
      : {
          error: capRes.code || 'CAPTURE_FAILED',
          reason: capRes.reason || '',
          port,
          url: `${params.scheme === 'https' ? 'https' : 'http'}://localhost:${port}${params.routePath || '/'}`,
          viewport: params.viewport === 'desktop' ? 'desktop' : 'mobile',
          capturedAt: Date.now(),
          title: '',
          errors: []
        };

    const { imgEnvelope, metaEnvelope } = await encryptVisualSnapshotEnvelopes(
      freshCfg,
      snapId,
      webpBytes,
      metaPayload
    );

    const uploadRes = await postJsonNative(
      `${relayUrl}/v2/pc/visual-snap`,
      freshCfg.pcToken,
      { snapId, imgEnvelope, metaEnvelope },
      7500
    );

    const origRpcId = String(params.origRpcId || '').trim();
    const followUpRpcId = (origRpcId && origRpcId.length <= 42) ? `${origRpcId}_done` : '';
    if (followUpRpcId && e2ee && typeof e2ee.encryptJson === 'function') {
      try {
        const seq = nextVsnapStreamSeq(cfgDir);
        const resultEnvelope = await e2ee.encryptJson(
          freshCfg.e2eeKey,
          {
            ok: Boolean(capRes.ok && uploadRes.ok),
            action: 'capture_visual_snapshot_done',
            snapId,
            code: !capRes.ok ? (capRes.code || 'CAPTURE_FAILED') : (!uploadRes.ok ? 'UPLOAD_REJECTED' : undefined),
            errorsCount: capRes.ok && capRes.meta && Array.isArray(capRes.meta.errors)
              ? capRes.meta.errors.length
              : 0
          },
          {
            deviceId: freshCfg.deviceId,
            direction: 'pc2phone',
            seq,
            senderId: 'vsnap'
          }
        );
        await postJsonNative(
          `${relayUrl}/v2/pc/rpc-result`,
          freshCfg.pcToken,
          { rpcId: followUpRpcId, sid: params.sid || '', resultEnvelope },
          4000
        );
      } catch (_) {}
    }

    return Object.assign({}, capRes, { uploaded: Boolean(uploadRes.ok), uploadStatus: uploadRes.status });
  } finally {
    try {
      const cdPath = getVsnapCooldownPath(cfgDir);
      const cd = readJsonSafe(cdPath);
      if (cd && cd.snapId === snapId) {
        writeJsonAtomicSync(cdPath, Object.assign({}, cd, { inFlight: false, finishedAt: Date.now() }));
      }
    } catch (_) {}
    workerLock.release();
  }
}

function purgeVisualSnapshotLocalState(cfgDir, opts = {}) {
  if (!cfgDir) return;
  const lockDoc = readJsonSafe(getVsnapLockPath(cfgDir));
  if (lockDoc && Number(lockDoc.pid) > 0 && Number(lockDoc.pid) !== process.pid && isPidAliveLocal(Number(lockDoc.pid))) {
    killProcessTreeByPid(Number(lockDoc.pid));
    sleepSyncMs(60);
  }
  const files = [
    path.join(cfgDir, 'seq-out-vsnap.json'),
    path.join(cfgDir, 'seq-out-vsnap.lock'),
    getVsnapLockPath(cfgDir),
    getVsnapLaunchMutexPath(cfgDir),
    getVsnapCooldownPath(cfgDir)
  ];
  for (const f of files) {
    try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch (_) {}
  }
  const cpDir = path.join(cfgDir, 'checkpoints');
  if (fs.existsSync(cpDir)) {
    try {
      for (const name of fs.readdirSync(cpDir)) {
        if (/^dev-ports-[0-9a-f]{16}\.json$/.test(name)) {
          try { fs.unlinkSync(path.join(cpDir, name)); } catch (_) {}
        }
      }
    } catch (_) {}
  }
  if (opts.sweepTemp !== false) {
    sweepStaleVsnapTempDirs(opts.tmpRoot || os.tmpdir(), 0);
  }
}

function parseCliFlag(argv, flagName) {
  const idx = argv.indexOf(flagName);
  if (idx >= 0 && idx + 1 < argv.length) return argv[idx + 1];
  return '';
}

async function runCliMain() {
  const argv = process.argv.slice(2);
  if (argv[0] !== 'capture') return;
  await runDetachedCaptureWorker({
    cfgDir: parseCliFlag(argv, '--cfg') || process.env.ART_CONFIG_DIR || '',
    port: Number(parseCliFlag(argv, '--port')),
    routePath: parseCliFlag(argv, '--path') || '/',
    viewport: parseCliFlag(argv, '--vp') || 'mobile',
    snapId: parseCliFlag(argv, '--snap') || '',
    scheme: parseCliFlag(argv, '--scheme') || 'http',
    relayUrl: parseCliFlag(argv, '--relay') || '',
    origRpcId: parseCliFlag(argv, '--rpc') || '',
    sid: parseCliFlag(argv, '--sid') || '',
    expectedKeyFp: parseCliFlag(argv, '--kfp') || ''
  });
}

if (require.main === module) {
  runCliMain().then(() => process.exit(0)).catch(() => process.exit(0));
}

module.exports = {
  HOOK_VERSION,
  HOOK_BUILD,
  DEFAULT_DEV_PORTS,
  DEV_PORTS_TTL_MS,
  VSNAP_COOLDOWN_MS,
  VSNAP_WATCHDOG_MS,
  VSNAP_MAX_WEBP_BYTES,
  isPortBlacklisted,
  validateRoutePath,
  generateSnapId,
  extractConfiguredWorkspacePorts,
  probeCandidateLoopbackPort,
  probeWorkspaceDevPorts,
  readCachedDevPorts,
  findAllowedCachedPortRecord,
  isBlockedIpAddress,
  evaluateUrlRequestPolicy,
  resolveVerifiedPublicIp,
  startLocalSsrfGuardProxy,
  findBrowserBinary,
  sweepStaleVsnapTempDirs,
  captureLocalhostVisualCore,
  encryptVisualSnapshotEnvelopes,
  startDetachedVisualSnapshot,
  runDetachedCaptureWorker,
  purgeVisualSnapshotLocalState
};
