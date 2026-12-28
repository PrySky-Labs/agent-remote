#!/usr/bin/env node
'use strict';
/**
 * `agent-remote` CLI — Zero-Knowledge E2EE Mobile Remote Bridge by PrySky Labs
 *
 * Commands:
 *   agent-remote pair [--no-browser]   Show 15s QR code in terminal (+ local 127.0.0.1 card) & approve phone
 *   agent-remote status                Show paired phones, current mode (PC / Phone), and connected agents
 *   agent-remote mobile | away         Switch workstation to Phone (Mobile) Mode before locking screen (Win+L)
 *   agent-remote pc | desk             Switch workstation back to PC Mode
 *   agent-remote approve [phoneId]     Approve a waiting phone pairing request
 *   agent-remote disconnect            Revoke paired phones and rotate 256-bit AES-256-GCM key
 *   agent-remote setup                 Install/refresh local agent hooks without starting QR
 *   agent-remote uninstall             Cleanly remove local agent hooks
 *   agent-remote mcp                   Start stdio MCP server
 */

const readline = require('readline');
const core = require('../lib/client-core');

function printHelp() {
  const ver = require('../package.json').version;
  console.log([
    `Coding from Phone (Agent Remote) v${ver} — Zero-Knowledge E2EE Mobile Voice Remote Control (PrySky Labs)`,
    '',
    'Usage:',
    '  agent-remote pair [--print-url]  Show QR code to connect your phone (15s camera scan, no signup)',
    '  agent-remote status        Check paired phones and current PC / Phone mode',
    '  agent-remote mobile        Switch to Phone Mode before stepping away (works on Win+L)',
    '  agent-remote pc            Switch back to PC Mode',
    '  agent-remote approve       Approve a pending phone pairing request',
    '  agent-remote disconnect    Disconnect phones & rotate local AES-256-GCM encryption key',
    '  agent-remote watcher [on|off|status]  Manage Background Receiver when editor is closed',
    '  agent-remote setup         Configure local hooks for Claude Code, Gemini CLI, Cursor, Antigravity & Codex',
    '  agent-remote uninstall     Remove local hooks cleanly'
  ].join('\n'));
}

function askLine(promptText) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(promptText, ans => {
      rl.close();
      resolve(String(ans || '').trim());
    });
  });
}

async function cmdPair(args) {
  const noBrowser = args.includes('--no-browser');
  const printUrl = args.includes('--print-url');
  const noWait = args.includes('--no-wait');
  const daemonizeSec = args.includes('--hold-server') ? 120 : 0;

  const session = await core.initPairingSession();
  const localSrv = await core.startLocalPairingServer(session);

  if (daemonizeSec > 0) {
    // Background helper mode spawned by MCP server: keep 127.0.0.1 QR & Approve page alive for 2 min
    console.log(JSON.stringify({
      ok: true,
      localPairingUrl: localSrv.url,
      pcLabel: session.pcLabel,
      installedFor: session.installedFor,
      warnings: session.warnings
    }));
    if (!noBrowser) core.openDesktopUrl(localSrv.url);
    return;
  }

  console.log('\n=== Agent Remote (by PrySky Labs) — 15s Camera QR Setup ===');
  if (session.installedFor.length > 0) {
    console.log(`Connected local agents: ${session.installedFor.join(', ')}`);
  }
  for (const w of session.warnings) console.log(`Note: ${w}`);

  if (printUrl) {
    console.log('\n1. Scan the QR code below, OR copy the pairing link and open it in your phone browser:\n');
  } else {
    console.log('\n1. Open your phone\'s standard Camera app (never type URLs manually) and scan:\n');
  }
  console.log(core.renderUnicodeQr(session.qrUrl));
  if (printUrl) {
    console.log(`\nPairing link: ${session.qrUrl}`);
  }
  console.log(`\nLocal crisp QR & 1-click Approve card: ${localSrv.url}`);
  if (!noBrowser) core.openDesktopUrl(localSrv.url);

  if (noWait) {
    localSrv.close();
    return;
  }

  console.log('\nWaiting up to 2 minutes for your phone scan (press Ctrl+C to cancel)...');
  const deadline = Date.now() + 120000;
  let promptedPhoneId = '';

  while (Date.now() < deadline) {
    const st = await core.getPcState();
    if (st.reachable && st.pendingPair && st.pendingPair.phoneId && st.pendingPair.phoneId !== promptedPhoneId) {
      promptedPhoneId = st.pendingPair.phoneId;
      const label = st.pendingPair.userLabel || 'Mobile Device';
      if (process.stdin.isTTY) {
        const ans = await askLine(`\n-> New phone "${label}" wants to pair. Approve? [Y/n]: `);
        const approve = !/^n/i.test(ans);
        await core.decidePendingPhone(promptedPhoneId, approve);
        if (approve) {
          console.log('Phone approved! End-to-end encrypted link (AES-256-GCM) is active.');
          localSrv.close();
          return;
        }
        console.log('Phone rejected.');
      }
    } else if (st.reachable && st.paired && promptedPhoneId) {
      console.log('\nPhone approved via browser card! End-to-end encrypted link is active.');
      localSrv.close();
      return;
    }
    await new Promise(r => setTimeout(r, 1500));
  }

  localSrv.close();
  console.log('\nQR session expired after 2 minutes. Run `agent-remote pair` anytime to generate a fresh QR.');
}

(async () => {
  const args = process.argv.slice(2);
  const sub = String(args[0] || 'help').toLowerCase();

  try {
    if (sub === 'mcp') {
      require('../mcp/server');
      return;
    }
    if (sub === 'pair' || sub === 'qr' || sub === 'connect') {
      await cmdPair(args.slice(1));
      return;
    }
    if (sub === 'status') {
      const st = await core.getPcState();
      if (!st.reachable) {
        console.log(`Status: Offline (${st.error || 'Relay unreachable'})`);
        process.exit(1);
      }
      const wst = typeof core.getWatcherStatus === 'function' ? core.getWatcherStatus() : { enabled: false, running: false };
      console.log(`Status: ${st.paired ? 'Paired' : 'Not paired yet (run `agent-remote pair`)'}`);
      console.log(`Mode: ${st.awayMode ? 'Phone (Mobile Alerts Active)' : 'PC (At Desk)'}`);
      console.log(`Local Hooks: ${st.hooksEnabled ? 'Active' : 'Disabled'}`);
      console.log(`Background Receiver: ${wst.enabled ? (wst.running ? `On (PID ${wst.pid})` : 'On') : 'Off'}`);
      if (st.phones.length > 0) {
        console.log(`Paired Phones (${st.phones.length}): ${st.phones.map(p => p.label || p.userLabel || p.phoneId).join(', ')}`);
      }
      if (st.pendingPair && st.pendingPair.phoneId) {
        console.log(`Pending Approval: ${st.pendingPair.userLabel || st.pendingPair.phoneId} (run \`agent-remote approve\`)`);
      }
      return;
    }
    if (sub === 'mobile' || sub === 'phone' || sub === 'away' || sub === 'on') {
      core.installWorkstationHooks();
      const res = await core.setRemoteMode(true);
      if (!res.ok) throw new Error('Failed to switch to Phone Mode');
      console.log('Mode switched to: Phone (Mobile). You can lock your screen (Win+L / Ctrl+Cmd+Q) and step away.');
      return;
    }
    if (sub === 'pc' || sub === 'desk' || sub === 'off') {
      const res = await core.setRemoteMode(false);
      if (!res.ok) throw new Error('Failed to switch to PC Mode');
      console.log('Mode switched to: PC (At Desk).');
      return;
    }
    if (sub === 'approve') {
      let phoneId = args[1] || '';
      if (!phoneId) {
        const st = await core.getPcState();
        phoneId = st.pendingPair && st.pendingPair.phoneId ? st.pendingPair.phoneId : '';
      }
      if (!phoneId) {
        console.log('No pending phone pairing request found.');
        return;
      }
      const res = await core.decidePendingPhone(phoneId, true);
      if (!res.ok) throw new Error('Failed to approve phone');
      console.log('Phone approved! End-to-end encrypted link (AES-256-GCM) is active.');
      return;
    }
    if (sub === 'disconnect' || sub === 'revoke') {
      const res = await core.disconnectAllPhones();
      if (!res.ok) throw new Error('Failed to rotate key on relay');
      console.log('All phones disconnected and local 256-bit AES-256-GCM key rotated.');
      return;
    }
    if (sub === 'watcher' || sub === 'receiver') {
      const action = String(args[1] || 'status').toLowerCase();
      if (action === 'on' || action === 'enable' || action === 'start') {
        core.installWorkstationHooks();
        const st = await core.getPcState();
        const r = core.setWatcherEnabled(true, { paired: Boolean(st && st.paired) });
        if (!r.ok && r.reason === 'not_paired') {
          console.log('Background Receiver preference saved (On). Pair your phone first via `agent-remote pair` to start it.');
          return;
        }
        console.log(`Background Receiver: On${r.pid ? ` (PID ${r.pid})` : ''}`);
        return;
      }
      if (action === 'off' || action === 'disable' || action === 'stop') {
        core.setWatcherEnabled(false);
        await core.notifyWatcherDisabled();
        console.log('Background Receiver: Off (daemon stopped and autostart removed).');
        return;
      }
      const wst = core.getWatcherStatus();
      console.log(`Background Receiver: ${wst.enabled ? 'On' : 'Off'}`);
      console.log(`Daemon Running: ${wst.running ? `Yes (PID ${wst.pid}, ${wst.wsState})` : 'No'}`);
      console.log(`OS Autostart: ${wst.autostartRegistered ? 'Registered' : 'Off'}`);
      return;
    }
    if (sub === 'setup' || sub === 'install') {
      const r = core.installWorkstationHooks();
      console.log(`Local hooks configured (${r.installedFor.join(', ') || 'ready in ~/.agent-remote'}).`);
      for (const w of r.warnings) console.log(`Note: ${w}`);
      return;
    }
    if (sub === 'uninstall' || sub === 'remove') {
      core.removeWorkstationHooks();
      console.log('Agent Remote local hooks removed cleanly.');
      return;
    }
    printHelp();
  } catch (err) {
    console.error(`Error: ${err && err.message ? err.message : String(err)}`);
    process.exit(1);
  }
})();
