'use strict';
/**
 * Core Thin-Client Library for `PrySky-Labs/agent-remote` (Open-Source MIT Client)
 *
 * Zero dependencies. Uses `~/.agent-remote/config.json` by default, and transparently
 * picks up an existing IDE extension config if already paired in Cursor / Antigravity IDE / VS Code.
 *
 * Security invariants:
 * - Relay origin is strictly pinned to `https://remote.prysky.com` (or localhost for local tests).
 * - 256-bit `AES-256-GCM` key is generated locally via `crypto.randomBytes(32)` and NEVER sent to the server.
 * - Local QR preview binds strictly to `127.0.0.1` on an ephemeral port with a 128-bit session path
 *   and auto-closes immediately upon approval or 120s timeout.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');

const e2ee = require('./e2ee');
const qr = require('./qrcode');
const sj = require('./safe-json');
let reactivationLedger = null;
try {
  reactivationLedger = require('../hooks/reactivation-ledger');
} catch (_) {}
let visualSnapshot = null;
try {
  visualSnapshot = require('../hooks/visual-snapshot');
} catch (_) {}
let policyGuard = null;
try {
  policyGuard = require('../hooks/policy-guard');
} catch (_) {}

function purgeLocalClientSecurityAndRpcState(cfgDir) {
  if (!cfgDir) return;
  if (policyGuard && typeof policyGuard.clearPolicyBaseline === 'function') {
    try { policyGuard.clearPolicyBaseline(cfgDir); } catch (_) {}
  } else {
    try { fs.rmSync(path.join(cfgDir, 'policy-baseline'), { recursive: true, force: true }); } catch (_) {}
    try { fs.unlinkSync(path.join(cfgDir, 'away-state.json')); } catch (_) {}
    try { fs.unlinkSync(path.join(cfgDir, 'remote-turns.json')); } catch (_) {}
  }
  const files = [
    path.join(cfgDir, 'replay-in.json'),
    path.join(cfgDir, 'runner-replay-in.json'),
    path.join(cfgDir, 'seq-out.json'),
    path.join(cfgDir, 'seq-out-watcher.json'),
    path.join(cfgDir, 'seq-out-seal.json'),
    path.join(cfgDir, 'seq-out-rpc.json'),
    path.join(cfgDir, 'seq-out-vsnap.json'),
    path.join(cfgDir, 'pending-acks.json'),
    path.join(cfgDir, 'ws-acked-ids.json'),
    path.join(cfgDir, 'checkpoints', 'rpc-replay.json'),
    path.join(cfgDir, 'checkpoints', 'rpc-dedup.json')
  ];
  for (const f of files) {
    try { fs.unlinkSync(f); } catch (_) {}
  }
  if (visualSnapshot && typeof visualSnapshot.purgeVisualSnapshotLocalState === 'function') {
    try { visualSnapshot.purgeVisualSnapshotLocalState(cfgDir); } catch (_) {}
  }
}

const DEFAULT_RELAY_URL = 'https://remote.prysky.com';
const QR_TTL_MS = 120 * 1000;

function getConfigDir(homeOverride) {
  if (process.env.ART_CONFIG_DIR) return process.env.ART_CONFIG_DIR;
  const home = homeOverride || os.homedir();
  const existingIdeDir = path.join(home, '.agent-remote-telegram');
  if (fs.existsSync(path.join(existingIdeDir, 'config.json'))) {
    return existingIdeDir;
  }
  const existingPubDir = path.join(home, '.agent-remote');
  if (fs.existsSync(path.join(existingPubDir, 'config.json'))) {
    return existingPubDir;
  }
  return existingPubDir;
}

function getConfigFile(homeOverride) {
  return path.join(getConfigDir(homeOverride), 'config.json');
}

function isAllowedRelayOrigin(raw) {
  const clean = String(raw || '').trim().replace(/\/+$/, '');
  if (clean === DEFAULT_RELAY_URL) return true;
  if (/^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(clean)) return true;
  return false;
}

function getRelayUrl() {
  const envOverride = String(process.env.ART_RELAY_URL || '').trim().replace(/\/+$/, '');
  if (envOverride && isAllowedRelayOrigin(envOverride)) return envOverride;
  const cfg = readDeviceConfig();
  if (cfg.relayUrl && isAllowedRelayOrigin(cfg.relayUrl)) {
    return String(cfg.relayUrl).trim().replace(/\/+$/, '');
  }
  return DEFAULT_RELAY_URL;
}

function readDeviceConfig(homeOverride) {
  try {
    const f = getConfigFile(homeOverride);
    if (fs.existsSync(f)) {
      return JSON.parse(fs.readFileSync(f, 'utf8'));
    }
  } catch (_) {}
  return {};
}

function writeDeviceConfig(patch, homeOverride) {
  const dir = getConfigDir(homeOverride);
  fs.mkdirSync(dir, { recursive: true });
  const prev = readDeviceConfig(homeOverride);
  const next = Object.assign({ autoReturnAtDesk: true }, prev, patch);
  if (next.autoReturnAtDesk === false) {
    if (!next.autoReturnDisabledAt) next.autoReturnDisabledAt = Date.now();
  } else {
    next.autoReturnDisabledAt = 0;
  }
  const f = getConfigFile(homeOverride);
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, f);
  return next;
}

function ensurePcCredentials(homeOverride) {
  let cfg = readDeviceConfig(homeOverride);
  let deviceId = cfg.deviceId || '';
  let pcToken = cfg.pcToken || '';
  let e2eeKey = cfg.e2eeKey || '';
  let changed = false;

  if (!deviceId || !pcToken) {
    deviceId = `pc_${e2ee.generateIdBase64Url(12)}`;
    const pcSecret = e2ee.generateIdBase64Url(32);
    pcToken = `${deviceId}.${pcSecret}`;
    changed = true;
  }
  if (!e2eeKey) {
    e2eeKey = e2ee.generateKeyBase64Url();
    changed = true;
  }
  const relayUrl = getRelayUrl();
  if (changed || cfg.relayUrl !== relayUrl) {
    cfg = writeDeviceConfig({ deviceId, pcToken, e2eeKey, relayUrl }, homeOverride);
  }
  return { deviceId, pcToken, e2eeKey, relayUrl };
}

async function relayRequest(urlPath, opts = {}, timeoutMs = 6000) {
  const creds = ensurePcCredentials();
  const headers = Object.assign(
    { Authorization: `Bearer ${creds.pcToken}` },
    opts.headers || {}
  );
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${creds.relayUrl}${urlPath}`, Object.assign({}, opts, { headers, signal: ctrl.signal }));
    const data = await res.json().catch(() => null);
    return { ok: res.ok && Boolean(data && data.ok !== false), status: res.status, data };
  } catch (err) {
    return { ok: false, status: 0, error: err && err.message ? err.message : 'Network error', data: null };
  } finally {
    clearTimeout(timer);
  }
}

function renderUnicodeQr(text, margin = 2) {
  const { size, mod } = qr.buildMatrix(text);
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

function getPackageRoot() {
  return path.resolve(__dirname, '..');
}

function hasNativeAntigravityPlugin(homeDir) {
  const p = path.join(homeDir, '.gemini', 'config', 'plugins', 'agent-remote', 'hooks.json');
  return fs.existsSync(p);
}

function installWorkstationHooks(opts = {}) {
  const homeDir = opts.homeDir || os.homedir();
  const cfgDir = getConfigDir(homeDir);
  fs.mkdirSync(cfgDir, { recursive: true });

  const pkgRoot = getPackageRoot();
  let pkgVersion = '2.1.1';
  try {
    pkgVersion = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8')).version || pkgVersion;
  } catch (_) {}
  const srcHook = path.join(pkgRoot, 'hooks', 'stop-hook.js');
  const srcPhoneInbox = path.join(pkgRoot, 'hooks', 'phone-inbox.js');
  const srcRecentWs = path.join(pkgRoot, 'hooks', 'recent-workspaces.js');
  const srcReactLedger = path.join(pkgRoot, 'hooks', 'reactivation-ledger.js');
  const srcE2ee = path.join(pkgRoot, 'hooks', 'e2ee.js');
  const srcChimePs = path.join(pkgRoot, 'hooks', 'desk-chime.ps1');
  const srcKiroTel = path.join(pkgRoot, 'hooks', 'kiro-telemetry.js');
  const srcHookI18n = path.join(pkgRoot, 'hooks', 'hook-i18n.json');
  const srcAwayWatcher = path.join(pkgRoot, 'hooks', 'away-watcher.js');
  const srcAutostart = path.join(pkgRoot, 'hooks', 'autostart-manager.js');
  const srcMultiRunner = path.join(pkgRoot, 'hooks', 'multi-agent-runner.js');
  const srcMultiCoord = path.join(pkgRoot, 'hooks', 'multi-window-coord.js');
  const srcKeepAwake = path.join(pkgRoot, 'hooks', 'keep-awake.js');
  const dstHook = path.join(cfgDir, 'stop-hook.js');
  const dstPhoneInbox = path.join(cfgDir, 'phone-inbox.js');
  const dstE2ee = path.join(cfgDir, 'e2ee.js');
  const dstChimePs = path.join(cfgDir, 'desk-chime.ps1');
  const autoMgr = loadAutostartManager();

  const copyAuxIfChangedAtomic = (srcFile, dstFile) => {
    if (!fs.existsSync(srcFile)) return;
    const srcBuf = fs.readFileSync(srcFile);
    if (fs.existsSync(dstFile)) {
      try {
        if (srcBuf.equals(fs.readFileSync(dstFile))) return;
      } catch (_) {}
    }
    const tmp = `${dstFile}.${process.pid}.${Math.random().toString(36).slice(2, 7)}.tmp`;
    fs.writeFileSync(tmp, srcBuf, { mode: 0o600 });
    fs.renameSync(tmp, dstFile);
  };

  if (autoMgr && typeof autoMgr.ensureWatcherRuntimeFiles === 'function') {
    const rtRes = autoMgr.ensureWatcherRuntimeFiles(cfgDir, path.join(pkgRoot, 'hooks'));
    if (!rtRes.skippedDowngrade && !rtRes.skippedReadError && !rtRes.skippedLockBusy && !rtRes.skippedSameBuild) {
      copyAuxIfChangedAtomic(srcHook, dstHook);
      copyAuxIfChangedAtomic(srcChimePs, dstChimePs);
    } else if (rtRes.skippedSameBuild) {
      if (!fs.existsSync(dstHook)) copyAuxIfChangedAtomic(srcHook, dstHook);
      if (!fs.existsSync(dstChimePs)) copyAuxIfChangedAtomic(srcChimePs, dstChimePs);
    }
  } else {
    copyAuxIfChangedAtomic(srcHook, dstHook);
    copyAuxIfChangedAtomic(srcPhoneInbox, dstPhoneInbox);
    copyAuxIfChangedAtomic(srcRecentWs, path.join(cfgDir, 'recent-workspaces.js'));
    copyAuxIfChangedAtomic(srcReactLedger, path.join(cfgDir, 'reactivation-ledger.js'));
    copyAuxIfChangedAtomic(srcE2ee, dstE2ee);
    copyAuxIfChangedAtomic(srcChimePs, dstChimePs);
    copyAuxIfChangedAtomic(srcKiroTel, path.join(cfgDir, 'kiro-telemetry.js'));
    copyAuxIfChangedAtomic(srcHookI18n, path.join(cfgDir, 'hook-i18n.json'));
    copyAuxIfChangedAtomic(srcAwayWatcher, path.join(cfgDir, 'away-watcher.js'));
    copyAuxIfChangedAtomic(srcAutostart, path.join(cfgDir, 'autostart-manager.js'));
    copyAuxIfChangedAtomic(srcMultiRunner, path.join(cfgDir, 'multi-agent-runner.js'));
    copyAuxIfChangedAtomic(srcMultiCoord, path.join(cfgDir, 'multi-window-coord.js'));
    copyAuxIfChangedAtomic(srcKeepAwake, path.join(cfgDir, 'keep-awake.js'));
  }

  const normalizedHookPath = dstHook.replace(/\\/g, '/');
  const cmd = `node "${normalizedHookPath}"`;
  const installedFor = [];
  const warnings = [];

  // 1. Antigravity 2.0 & Antigravity IDE (strictly single hooks.json across plugins/ai-agent-remote-control and plugins/agent-remote)
  const geminiConfigDir = path.join(homeDir, '.gemini', 'config');
  const ideAgyPluginDir = path.join(geminiConfigDir, 'plugins', 'ai-agent-remote-control');
  const ideAgyHooksFile = path.join(ideAgyPluginDir, 'hooks.json');
  const mktAgyPluginDir = path.join(geminiConfigDir, 'plugins', 'agent-remote');
  const mktAgyHooksFile = path.join(mktAgyPluginDir, 'hooks.json');

  const writeAgyPluginDir = (targetDir, pluginName) => {
    fs.mkdirSync(targetDir, { recursive: true });
    const staleAgyHooksSub = path.join(targetDir, 'hooks');
    if (fs.existsSync(staleAgyHooksSub)) {
      try { fs.rmSync(staleAgyHooksSub, { recursive: true, force: true }); } catch (_) {}
    }
    fs.writeFileSync(
      path.join(targetDir, 'plugin.json'),
      JSON.stringify({
        name: pluginName,
        displayName: 'Agent Remote',
        description: 'End-to-end encrypted mobile remote control, push alerts, and voice input for AI agents.',
        version: pkgVersion
      }, null, 2) + '\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(targetDir, 'hooks.json'),
      JSON.stringify({
        [pluginName]: {
          PreInvocation: [{ type: 'command', command: `${cmd} pc-start`, timeout: 5 }],
          Stop: [{ type: 'command', command: cmd, timeout: 259200 }]
        }
      }, null, 2) + '\n',
      'utf8'
    );
  };

  if (fs.existsSync(ideAgyHooksFile)) {
    writeAgyPluginDir(ideAgyPluginDir, 'ai-agent-remote-control');
    if (fs.existsSync(mktAgyHooksFile)) {
      try { fs.unlinkSync(mktAgyHooksFile); } catch (_) {}
    }
    installedFor.push('Antigravity 2.0 / IDE');
  } else if (hasNativeAntigravityPlugin(homeDir)) {
    if (fs.existsSync(ideAgyPluginDir)) {
      try { fs.rmSync(ideAgyPluginDir, { recursive: true, force: true }); } catch (_) {}
    }
    installedFor.push('Antigravity 2.0 (Marketplace plugin)');
  } else if (fs.existsSync(geminiConfigDir) || opts.forceAntigravity) {
    writeAgyPluginDir(ideAgyPluginDir, 'ai-agent-remote-control');
    if (fs.existsSync(mktAgyHooksFile)) {
      try { fs.unlinkSync(mktAgyHooksFile); } catch (_) {}
    }
    installedFor.push('Antigravity 2.0 / IDE');
  }

  // 2. Claude Code (~/.claude/settings.json)
  const claudeDir = path.join(homeDir, '.claude');
  if (fs.existsSync(claudeDir) || opts.forceClaude) {
    fs.mkdirSync(claudeDir, { recursive: true });
    const r = sj.addClaudeHook(path.join(claudeDir, 'settings.json'), cmd);
    if (r.skippedParseError) warnings.push('~/.claude/settings.json contains comments/invalid JSON; skipped.');
    else installedFor.push('Claude Code');
  }

  // 3. Cursor & Grok Build (~/.cursor/hooks.json + ~/.grok/hooks/agent-remote.json)
  const grokDetected = sj.hasGrokBuildPaths(homeDir) || Boolean(opts.forceGrok);
  const cursorDir = path.join(homeDir, '.cursor');
  if (fs.existsSync(cursorDir) || opts.forceCursor || grokDetected) {
    fs.mkdirSync(cursorDir, { recursive: true });
    const r = sj.addCursorHook(path.join(cursorDir, 'hooks.json'), cmd);
    if (r.skippedParseError) warnings.push('~/.cursor/hooks.json contains comments/invalid JSON; skipped.');
    else installedFor.push(grokDetected && !fs.existsSync(path.join(homeDir, '.cursor')) ? 'Grok Build (Desktop)' : 'Cursor');
  }

  if (grokDetected) {
    const grokHookFile = path.join(homeDir, '.grok', 'hooks', 'agent-remote.json');
    const rGrok = sj.addGrokHook(grokHookFile, cmd);
    if (rGrok.skippedParseError) warnings.push('~/.grok/hooks/agent-remote.json contains invalid JSON; skipped.');
    else installedFor.push('Grok Build');
  }

  // 3b. Kiro & Kiro for VS Code (~/.kiro/hooks/agent-remote.json)
  if (sj.hasKiroPaths(homeDir) || opts.forceKiro) {
    const kiroHookFile = path.join(homeDir, '.kiro', 'hooks', 'agent-remote.json');
    const rKiro = sj.addKiroHook(kiroHookFile, cmd);
    if (rKiro.skippedParseError) warnings.push('~/.kiro/hooks/agent-remote.json contains invalid JSON; skipped.');
    else installedFor.push('Kiro');
  }

  // 4. OpenAI Codex CLI (~/.codex/hooks.json + config.toml)
  const codexDir = path.join(homeDir, '.codex');
  if (fs.existsSync(codexDir) || opts.forceCodex) {
    fs.mkdirSync(codexDir, { recursive: true });
    const r = sj.addCodexHook(path.join(codexDir, 'hooks.json'), cmd);
    if (r.skippedParseError) warnings.push('~/.codex/hooks.json contains comments/invalid JSON; skipped.');
    else {
      const rf = sj.ensureCodexFeatureFlag(path.join(codexDir, 'config.toml'));
      if (rf.needsManualFlag) {
        warnings.push('Codex CLI: set `hooks = true` under `[features]` in ~/.codex/config.toml.');
      }
      installedFor.push('OpenAI Codex CLI');
    }
  }

  // 5. Google Gemini CLI (~/.gemini/settings.json)
  const geminiSettings = path.join(homeDir, '.gemini', 'settings.json');
  if (fs.existsSync(path.join(homeDir, '.gemini')) || opts.forceGeminiCli) {
    fs.mkdirSync(path.dirname(geminiSettings), { recursive: true });
    const r = sj.addGeminiCliHook(geminiSettings, cmd);
    if (r.skippedParseError) warnings.push('~/.gemini/settings.json contains comments/invalid JSON; skipped.');
    else installedFor.push('Gemini CLI');
  }

  writeDeviceConfig({ enabled: true, hooksConsentGranted: true, relayUrl: getRelayUrl() }, homeDir);
  return { dstHook, installedFor, warnings };
}

function loadAutostartManager() {
  for (const rel of ['../hooks/autostart-manager', './autostart-manager']) {
    try {
      return require(path.join(__dirname, rel));
    } catch (_) {}
  }
  return null;
}

function removeWorkstationHooks(opts = {}) {
  const homeDir = opts.homeDir || os.homedir();
  const cfgDir = getConfigDir(homeDir);
  writeDeviceConfig({ enabled: false, awayWatcherEnabled: false }, homeDir);
  const autoMgr = loadAutostartManager();
  if (autoMgr) {
    try {
      autoMgr.disableAutostart({ configDir: cfgDir, homeDir, skipConfigPatch: true });
    } catch (_) {}
  }

  const agyDir = path.join(homeDir, '.gemini', 'config', 'plugins', 'ai-agent-remote-control');
  if (fs.existsSync(agyDir)) {
    try { fs.rmSync(agyDir, { recursive: true, force: true }); } catch (_) {}
  }
  sj.removeClaudeHook(path.join(homeDir, '.claude', 'settings.json'));
  sj.removeCursorHook(path.join(homeDir, '.cursor', 'hooks.json'));
  sj.removeGrokHook(path.join(homeDir, '.grok', 'hooks', 'agent-remote.json'));
  sj.removeKiroHook(path.join(homeDir, '.kiro', 'hooks', 'agent-remote.json'));
  sj.removeCodexHook(path.join(homeDir, '.codex', 'hooks.json'));
  sj.removeGeminiCliHook(path.join(homeDir, '.gemini', 'settings.json'));
}

async function initPairingSession(opts = {}) {
  const homeDir = opts.homeDir || os.homedir();
  let creds = ensurePcCredentials(homeDir);
  if (opts.rotateKey) {
    const newE2eeKey = e2ee.generateKeyBase64Url();
    writeDeviceConfig({ e2eeKey: newE2eeKey }, homeDir);
    purgeLocalClientSecurityAndRpcState(getConfigDir(homeDir));
    creds = ensurePcCredentials(homeDir);
  }

  const hookResult = installWorkstationHooks(opts);
  const pairSecret = e2ee.generatePairSecretBase64Url();
  const pairSecretHash = crypto.createHash('sha256').update(pairSecret).digest('hex');
  const rawMachine = `${os.hostname()}|${os.platform()}|${os.arch()}|${os.userInfo().username}`;
  const machineHash = crypto.createHash('sha256').update(rawMachine).digest('hex');
  const savedCfg = readDeviceConfig(homeDir);
  const customLabel = String(opts.pcLabel || (savedCfg && savedCfg.pcLabel) || '').trim();
  const pcLabel = (customLabel || `Workstation-${machineHash.slice(0, 4)}`).slice(0, 64);

  const res = await relayRequest('/v2/pc/pair-init', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      pairSecretHash,
      machineHash,
      pcLabel,
      rotateKey: Boolean(opts.rotateKey)
    })
  });

  if (!res.ok) {
    throw new Error((res.data && res.data.error) || res.error || `Relay HTTP ${res.status}`);
  }

  const qrUrl = e2ee.buildPairUrl(creds.relayUrl, {
    deviceId: creds.deviceId,
    pairSecret,
    keyBase64Url: creds.e2eeKey
  });

  return {
    deviceId: creds.deviceId,
    pcLabel,
    qrUrl,
    expiresAt: Date.now() + QR_TTL_MS,
    installedFor: hookResult.installedFor,
    warnings: hookResult.warnings
  };
}

async function getPcState() {
  const res = await relayRequest('/v2/pc/state', { method: 'GET' });
  if (!res.ok || !res.data) {
    return { reachable: false, error: res.error || `HTTP ${res.status}` };
  }
  const cfg = readDeviceConfig();
  return {
    reachable: true,
    paired: Boolean(res.data.paired),
    phones: Array.isArray(res.data.phones) ? res.data.phones : [],
    awayMode: Boolean(res.data.awayMode),
    awaySince: res.data.awaySince || null,
    pendingPair: res.data.pendingPair || null,
    hooksEnabled: cfg.enabled !== false && Boolean(cfg.hooksConsentGranted)
  };
}

async function decidePendingPhone(phoneId, approve = true, opts = {}) {
  const res = await relayRequest('/v2/pc/phone-decision', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      phoneId: String(phoneId || ''),
      decision: approve ? 'approve' : 'reject'
    })
  });
  if (approve && res.ok) {
    try {
      const prevCfg = readDeviceConfig();
      const bgEnabled = opts.bgWatcher !== undefined
        ? Boolean(opts.bgWatcher)
        : (prevCfg.awayWatcherEnabled === true);
      writeDeviceConfig({
        pairedKnown: true,
        awayWatcherEnabled: bgEnabled,
        awayWatcherConsentPrompted: true
      });
      if (reactivationLedger && typeof reactivationLedger.ensurePairedSince === 'function') {
        reactivationLedger.ensurePairedSince(getConfigDir(), true);
      }
      const autoMgr = loadAutostartManager();
      if (autoMgr) {
        if (bgEnabled) {
          autoMgr.enableAutostart({ configDir: getConfigDir(), paired: true, enabled: true });
          autoMgr.ensureWatcherRunning({ configDir: getConfigDir(), paired: true, enabled: true });
        } else {
          autoMgr.disableAutostart({ configDir: getConfigDir() });
        }
      }
    } catch (_) {}
  }
  return res;
}

function setWatcherEnabled(enabled, opts = {}) {
  const homeDir = opts.homeDir || os.homedir();
  const cfgDir = opts.configDir || getConfigDir(homeDir);
  const autoMgr = loadAutostartManager();
  if (!autoMgr) return { ok: false, reason: 'autostart_module_missing' };
  if (enabled) {
    const cfg = readDeviceConfig(homeDir);
    const isPaired = Boolean(opts.paired !== undefined ? opts.paired : (cfg && cfg.pairedKnown === true));
    if (!isPaired) {
      writeDeviceConfig({ awayWatcherEnabled: true }, homeDir);
      return { ok: false, enabled: true, registered: false, reason: 'not_paired' };
    }
    const enRes = autoMgr.enableAutostart(Object.assign({}, opts, { configDir: cfgDir, homeDir, paired: true, enabled: true }));
    const runRes = autoMgr.ensureWatcherRunning(Object.assign({}, opts, { configDir: cfgDir, homeDir, paired: true, enabled: true }));
    return { ok: true, enabled: true, registered: Boolean(enRes && enRes.registered), running: Boolean(runRes && runRes.running), pid: (runRes && runRes.pid) || 0 };
  }
  const disRes = autoMgr.disableAutostart(Object.assign({}, opts, { configDir: cfgDir, homeDir }));
  return Object.assign({ ok: true, enabled: false, running: false }, disRes);
}

function notifyWatcherDisabled(opts = {}) {
  const pcOffline = Boolean(opts && opts.pcOffline === true);
  return relayRequest('/v2/pc/watcher-unregister', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pcOffline })
  }, 1200).catch(() => ({ ok: false }));
}

function getWatcherStatus(opts = {}) {
  const homeDir = opts.homeDir || os.homedir();
  const cfgDir = opts.configDir || getConfigDir(homeDir);
  const autoMgr = loadAutostartManager();
  if (!autoMgr) return { enabled: false, running: false, paired: false };
  return autoMgr.getWatcherStatus(Object.assign({}, opts, { configDir: cfgDir, homeDir }));
}

async function setRemoteMode(awayMode) {
  return relayRequest('/v2/pc/mode', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(awayMode ? { awayMode: true } : { desktopActive: true })
  });
}

async function disconnectAllPhones() {
  const newE2eeKey = e2ee.generateKeyBase64Url();
  writeDeviceConfig({ e2eeKey: newE2eeKey, pairedKnown: false });
  const autoMgr = loadAutostartManager();
  if (autoMgr) {
    try {
      autoMgr.stopWatcherDaemon({ configDir: getConfigDir() });
      autoMgr.removeOsAutostart({ configDir: getConfigDir() });
    } catch (_) {}
  }
  purgeLocalClientSecurityAndRpcState(getConfigDir());
  await notifyWatcherDisabled({ pcOffline: true });
  return relayRequest('/v2/pc/pair-init', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rotateKey: true })
  });
}

function openDesktopUrl(targetUrl) {
  if (process.env.ART_NO_BROWSER === '1') return;
  try {
    if (process.platform === 'win32') {
      spawn('cmd.exe', ['/c', 'start', '', targetUrl], { detached: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [targetUrl], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [targetUrl], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch (_) {}
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function startLocalPairingServer(session) {
  const pathNonce = crypto.randomBytes(16).toString('hex');
  const routePrefix = `/pair/${pathNonce}`;
  const svgMarkup = qr.toSvg(session.qrUrl, { scale: 6, margin: 3, dark: '#0f172a', light: '#ffffff' });

  return new Promise((resolve, reject) => {
    let closeTimer = null;
    const shutdown = () => {
      if (closeTimer) clearTimeout(closeTimer);
      try { srv.close(); } catch (_) {}
    };

    const srv = http.createServer(async (req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      if (u.pathname === `${routePrefix}/state` && req.method === 'GET') {
        const st = await getPcState();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(st));
        return;
      }
      if (u.pathname === `${routePrefix}/decide` && req.method === 'POST') {
        let raw = '';
        req.on('data', ch => { if (raw.length < 4096) raw += ch.toString('utf8'); });
        req.on('end', async () => {
          let body = {};
          try { body = JSON.parse(raw || '{}'); } catch (_) {}
          const approve = body.decision !== 'reject';
          const bgWatcher = body.bgWatcher !== undefined ? Boolean(body.bgWatcher) : true;
          const dRes = await decidePendingPhone(body.phoneId, approve, { bgWatcher });
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: dRes.ok }));
          if (approve && dRes.ok) {
            setTimeout(shutdown, 1500);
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
<title>Agent Remote — Pair Phone (QR)</title>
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
  .btn-copy { background:#232d45; color:#f1f5f9; border:1px solid #3b4b6e; border-radius:9px; padding:9px 16px; font-size:13px; font-weight:600; transition:background .15s,border-color .15s; }
  .btn-copy:hover { background:#2c3854; border-color:#D4A853; }
  .pending { background:#232d45; border:1px solid #D4A853; border-radius:12px; padding:14px; margin-top:10px; display:none; }
  .btns { display:flex; gap:10px; justify-content:center; margin-top:10px; }
  button { cursor:pointer; border:0; border-radius:9px; padding:10px 18px; font-size:14px; font-weight:600; }
  .btn-ok { background:#34d399; color:#0f172a; }
  .btn-no { background:#334155; color:#e2e8f0; }
  .done { color:#34d399; font-weight:600; font-size:15px; display:none; margin-top:12px; }
  .foot { margin-top:14px; font-size:12px; color:#94a3b8; }
</style>
</head>
<body>
  <div class="card">
    <div class="brand">PrySky Labs · Zero-Knowledge E2EE</div>
    <h1>Connect Phone (15s QR)</h1>
    <p>Open your phone's standard <b>Camera</b> app and point it at this QR code for workstation <b>${escapeHtml(session.pcLabel)}</b>.</p>
    <div class="qr-box" id="qr-wrap">${svgMarkup}</div>
    <div class="copy-row" id="copy-wrap">
      <button class="btn-copy" id="btn-copy-pair-link" type="button">Copy Pairing Link</button>
    </div>
    <label class="bg-consent" for="chk-bg-watcher">
      <input type="checkbox" id="chk-bg-watcher" checked>
      <span>Receive phone commands in the background when the editor is closed (keeps PC awake on AC power)</span>
    </label>
    <div class="pending" id="pending-box">
      <div id="pending-label" style="font-size:14px;font-weight:600;"></div>
      <div class="btns">
        <button class="btn-ok" id="btn-approve">Approve Phone</button>
        <button class="btn-no" id="btn-reject">Reject</button>
      </div>
    </div>
    <div class="done" id="done-box">Phone approved and end-to-end encrypted! You can close this tab.</div>
    <div class="foot">AES-256-GCM key stays strictly on your devices · Auto-closes in 2 min</div>
  </div>
<script>
  let currentPhoneId = '';
  const base = ${JSON.stringify(routePrefix)};
  const pairLink = ${JSON.stringify(String(session.qrUrl || ''))};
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
        document.getElementById('pending-label').textContent = 'New phone request: ' + (st.pendingPair.userLabel || 'Mobile Device');
        document.getElementById('pending-box').style.display = 'block';
      } else if (st.paired && currentPhoneId) {
        document.getElementById('pending-box').style.display = 'none';
        document.getElementById('qr-wrap').style.display = 'none';
        document.getElementById('done-box').style.display = 'block';
        return;
      }
    } catch (_) {}
    setTimeout(poll, 1500);
  }
  async function decide(d) {
    if (!currentPhoneId) return;
    const chkEl = document.getElementById('chk-bg-watcher');
    const bgWatcher = chkEl ? Boolean(chkEl.checked) : true;
    await fetch(base + '/decide', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneId: currentPhoneId, decision: d, bgWatcher })
    });
    if (d === 'approve') {
      document.getElementById('pending-box').style.display = 'none';
      document.getElementById('qr-wrap').style.display = 'none';
      document.getElementById('done-box').style.display = 'block';
    } else {
      currentPhoneId = '';
      document.getElementById('pending-box').style.display = 'none';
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
    });

    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      closeTimer = setTimeout(shutdown, QR_TTL_MS);
      if (closeTimer.unref) closeTimer.unref();
      resolve({
        url: `http://127.0.0.1:${port}${routePrefix}`,
        port,
        close: shutdown
      });
    });
  });
}

module.exports = {
  DEFAULT_RELAY_URL,
  getConfigDir,
  getConfigFile,
  readDeviceConfig,
  writeDeviceConfig,
  ensurePcCredentials,
  renderUnicodeQr,
  installWorkstationHooks,
  removeWorkstationHooks,
  initPairingSession,
  getPcState,
  decidePendingPhone,
  setWatcherEnabled,
  notifyWatcherDisabled,
  getWatcherStatus,
  setRemoteMode,
  disconnectAllPhones,
  openDesktopUrl,
  startLocalPairingServer
};
