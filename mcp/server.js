#!/usr/bin/env node
'use strict';
/**
 * Zero-dependency MCP Server (`stdio`) for Agent Remote (PrySky Labs)
 *
 * Compatible with both newline-delimited JSON-RPC 2.0 (MCP 2024-11-05 / 2025-06-18 stdio spec)
 * and Content-Length framed JSON-RPC. Never writes non-JSON output to stdout.
 */

const path = require('path');
const { spawn } = require('child_process');
const core = require('../lib/client-core');

const SERVER_INFO = {
  name: 'agent-remote',
  version: require('../package.json').version
};

const TOOLS = [
  {
    name: 'agent_remote_status',
    description: 'Check Agent Remote pairing status, connected mobile phones, and current mode (PC vs Phone lock-screen alerts).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: 'agent_remote_pair',
    description: 'Start a 2-minute Zero-Knowledge E2EE QR pairing session to connect the user\'s iPhone or Android phone (opens a local 127.0.0.1 QR + Approve card and returns terminal QR).',
    inputSchema: {
      type: 'object',
      properties: {
        openBrowserCard: {
          type: 'boolean',
          description: 'Open the crisp local 127.0.0.1 QR & 1-click Approve card in the desktop browser (default: true).'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'agent_remote_approve_phone',
    description: 'Approve or reject a pending mobile phone pairing request after the user scans the QR code.',
    inputSchema: {
      type: 'object',
      properties: {
        approve: {
          type: 'boolean',
          description: 'Set true to approve the waiting phone, or false to reject it (default: true).'
        },
        phoneId: {
          type: 'string',
          description: 'Optional phoneId. If omitted, approves the current waiting phone.'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'agent_remote_set_mode',
    description: 'Switch workstation between "mobile" (Phone Mode: lock-screen push alerts & voice replies active, ready for Win+L) and "pc" (At-Desk Mode).',
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['mobile', 'pc'],
          description: '"mobile" before stepping away from the computer, or "pc" when working at the desk.'
        }
      },
      required: ['mode'],
      additionalProperties: false
    }
  },
  {
    name: 'agent_remote_disconnect',
    description: 'Disconnect all paired phones and immediately rotate the local 256-bit AES-256-GCM encryption key.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    }
  }
];

function spawnDetachedPairCard(openBrowserCard) {
  return new Promise((resolve, reject) => {
    const cliPath = path.resolve(__dirname, '..', 'bin', 'agent-remote.js');
    const args = [cliPath, 'pair', '--hold-server'];
    if (openBrowserCard === false) args.push('--no-browser');

    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let out = '';
    let errOut = '';
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      try { child.stdout.destroy(); } catch (_) {}
      try { child.stderr.destroy(); } catch (_) {}
      child.unref();
      if (err) reject(err);
      else resolve(val);
    };

    const timer = setTimeout(() => finish(new Error('Timed out starting local QR pairing helper')), 8000);
    child.stdout.on('data', chunk => {
      out += chunk.toString('utf8');
      const nl = out.indexOf('\n');
      if (nl !== -1) {
        clearTimeout(timer);
        try {
          finish(null, JSON.parse(out.slice(0, nl).trim()));
        } catch (e) {
          finish(e);
        }
      }
    });
    child.stderr.on('data', chunk => { errOut += chunk.toString('utf8'); });
    child.on('error', err => { clearTimeout(timer); finish(err); });
    child.on('exit', code => {
      if (!settled) {
        clearTimeout(timer);
        finish(new Error(errOut.trim() || `Helper exited with code ${code}`));
      }
    });
  });
}

async function callTool(name, args = {}) {
  if (name === 'agent_remote_status') {
    const st = await core.getPcState();
    if (!st.reachable) {
      return `Agent Remote relay is currently unreachable (${st.error || 'offline'}). Check internet connection.`;
    }
    const lines = [
      `Pairing Status: ${st.paired ? 'Paired (AES-256-GCM E2EE active)' : 'Not paired yet'}`,
      `Current Mode: ${st.awayMode ? 'Phone Mode (lock-screen alerts & voice replies active)' : 'PC Mode (at desk)'}`,
      `Local Hooks: ${st.hooksEnabled ? 'Installed & active' : 'Not configured (run agent_remote_pair to enable)'}`
    ];
    if (st.phones.length > 0) {
      lines.push(`Paired Phones (${st.phones.length}): ${st.phones.map(p => p.label || p.userLabel || p.phoneId).join(', ')}`);
    }
    if (st.pendingPair && st.pendingPair.phoneId) {
      lines.push(`Pending Approval: "${st.pendingPair.userLabel || 'Mobile Device'}" (phoneId: ${st.pendingPair.phoneId}) — call agent_remote_approve_phone to approve.`);
    }
    return lines.join('\n');
  }

  if (name === 'agent_remote_pair') {
    const openCard = args.openBrowserCard !== false;
    const info = await spawnDetachedPairCard(openCard);
    return [
      'Agent Remote 2-minute QR pairing session is live!',
      `1. On your computer: A crisp QR & 1-click [Approve Phone] card is open at ${info.localPairingUrl}`,
      '2. On your phone: Open your standard Camera app (do not type URLs manually) and scan the QR code.',
      '3. On your computer: Click [Approve Phone] on the local card (or ask me to "approve my phone").',
      info.installedFor && info.installedFor.length
        ? `Connected local agents: ${info.installedFor.join(', ')}`
        : ''
    ].filter(Boolean).join('\n');
  }

  if (name === 'agent_remote_approve_phone') {
    const approve = args.approve !== false;
    let phoneId = String(args.phoneId || '').trim();
    if (!phoneId) {
      const st = await core.getPcState();
      phoneId = st.pendingPair && st.pendingPair.phoneId ? st.pendingPair.phoneId : '';
    }
    if (!phoneId) {
      return 'No pending phone pairing request found right now. Scan the QR code with your phone camera first.';
    }
    const res = await core.decidePendingPhone(phoneId, approve);
    if (!res.ok) throw new Error('Relay rejected phone decision');
    return approve
      ? 'Phone approved! End-to-end encrypted link (AES-256-GCM) is now active.'
      : 'Phone pairing request rejected.';
  }

  if (name === 'agent_remote_set_mode') {
    const away = String(args.mode || '').toLowerCase() === 'mobile';
    if (away) core.installWorkstationHooks();
    const res = await core.setRemoteMode(away);
    if (!res.ok) throw new Error('Failed to update mode on relay');
    return away
      ? 'Switched to Phone Mode. You can lock your screen (Win+L / Ctrl+Cmd+Q) and step away — lock-screen sound alerts and voice replies are active.'
      : 'Switched back to PC Mode.';
  }

  if (name === 'agent_remote_disconnect') {
    const res = await core.disconnectAllPhones();
    if (!res.ok) throw new Error('Failed to rotate key on relay');
    return 'All paired phones have been disconnected and your local 256-bit AES-256-GCM key has been rotated.';
  }

  throw new Error(`Unknown tool: ${name}`);
}

let useContentLengthFraming = false;

function sendJsonRpc(msg) {
  const json = JSON.stringify(msg);
  if (useContentLengthFraming) {
    const byteLen = Buffer.byteLength(json, 'utf8');
    process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

async function handleRequest(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  // Notifications have no `id` and expect no response
  if (id === undefined || id === null) return;

  try {
    if (method === 'initialize') {
      const clientProto = (params && params.protocolVersion) || '2024-11-05';
      const supported = ['2025-06-18', '2025-03-26', '2024-11-05'];
      const protocolVersion = supported.includes(clientProto) ? clientProto : '2024-11-05';
      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO
        }
      });
      return;
    }

    if (method === 'ping') {
      sendJsonRpc({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      sendJsonRpc({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }

    if (method === 'tools/call') {
      const toolName = params && params.name;
      const toolArgs = (params && params.arguments) || {};
      try {
        const text = await callTool(toolName, toolArgs);
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text }],
            isError: false
          }
        });
      } catch (toolErr) {
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `Error: ${toolErr.message || String(toolErr)}` }],
            isError: true
          }
        });
      }
      return;
    }

    sendJsonRpc({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` }
    });
  } catch (err) {
    sendJsonRpc({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err && err.message ? err.message : 'Internal error' }
    });
  }
}

let rxBuf = Buffer.alloc(0);

function drainBuffer() {
  while (rxBuf.length > 0) {
    const headAscii = rxBuf.slice(0, Math.min(rxBuf.length, 32)).toString('ascii');
    if (/^Content-Length:/i.test(headAscii)) {
      useContentLengthFraming = true;
      const sepIdx = rxBuf.indexOf('\r\n\r\n');
      if (sepIdx === -1) return;
      const headerStr = rxBuf.slice(0, sepIdx).toString('ascii');
      const m = headerStr.match(/Content-Length:\s*(\d+)/i);
      if (!m) {
        rxBuf = rxBuf.slice(sepIdx + 4);
        continue;
      }
      const len = Number(m[1]);
      const totalNeeded = sepIdx + 4 + len;
      if (rxBuf.length < totalNeeded) return;
      const bodyStr = rxBuf.slice(sepIdx + 4, totalNeeded).toString('utf8');
      rxBuf = rxBuf.slice(totalNeeded);
      try { handleRequest(JSON.parse(bodyStr)); } catch (_) {}
    } else {
      const nlIdx = rxBuf.indexOf(0x0a);
      if (nlIdx === -1) return;
      const lineStr = rxBuf.slice(0, nlIdx).toString('utf8').trim();
      rxBuf = rxBuf.slice(nlIdx + 1);
      if (!lineStr) continue;
      try { handleRequest(JSON.parse(lineStr)); } catch (_) {}
    }
  }
}

process.stdin.on('data', chunk => {
  rxBuf = Buffer.concat([rxBuf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
  drainBuffer();
});
