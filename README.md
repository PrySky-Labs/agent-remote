**Coding from Phone** (**Agent Remote**) — lock your PC, step away, and steer Claude, Codex, Copilot, Grok Build, Cursor & Antigravity from your phone by voice or text.

[![15s Camera QR · No App or Signup](https://img.shields.io/badge/Setup-15s_Camera_QR_·_No_App_%2F_No_Signup-34D399?style=flat-square&labelColor=141926)](https://remote.prysky.com)
[![Zero-Knowledge E2EE](https://img.shields.io/badge/Zero--Knowledge_E2EE-AES--256--GCM_(Key_Never_Leaves_Your_Devices)-D6AE62?style=flat-square&labelColor=141926)](https://remote.prysky.com/privacy)
[![Free Forever + Launch Pro $0](https://img.shields.io/badge/Plans-Free_Forever_%2B_Launch_Pro_%240_(No_Card)-38BDF8?style=flat-square&labelColor=141926)](https://remote.prysky.com/pricing)
[![By PrySky Labs](https://img.shields.io/badge/By-PrySky_Labs-E5C687?style=flat-square&labelColor=141926)](https://prysky.com)
[![License MIT](https://img.shields.io/badge/License-MIT-94A3B8?style=flat-square&labelColor=141926)](./LICENSE)

Open-source (`MIT`, zero-dependency) local bridge and MCP plugin for **[Coding from Phone (Agent Remote)](https://remote.prysky.com)** by **[PrySky Labs](https://prysky.com)** — end-to-end encrypted mobile **Human-in-the-Loop (HITL)** voice remote control for **Claude Code**, **Antigravity 2.0**, **Antigravity IDE**, **Google Gemini CLI**, **Cursor**, **Grok Build**, **Kiro**, **OpenAI Codex CLI**, **GitHub Copilot CLI**, and **VS Code**.

Scan a QR code once with your phone's standard camera to receive lock-screen sound alerts, read decrypted agent summaries, and steer your agent by **hands-free voice** or text — even while your computer screen is password-locked (`Win+L` / `Ctrl+Cmd+Q`).

![Agent Remote — Mobile Web Console & Workstation Demo](https://remote.prysky.com/demo-gh.gif)

---

## Why Developers Choose Agent Remote

* **No Messenger App, No Account Signup:** Opens directly as an isolated mobile console — zero chat bots, phone numbers, or accounts required.
* **Mathematically Blind Relay (`Zero-Knowledge AES-256-GCM`):** Your 256-bit encryption key is generated locally on your computer (`crypto.randomBytes(32)`) and paired directly to your phone. Relay servers never receive your key and **cannot read your code summaries or forge commands**.
* **Zero-Dependency Open-Source Bridge:** Inspectable pure Node.js (`>= 18`) client with `0` third-party `npm` packages.
* **`$0` Launch Promo (No Card) + Free Forever:** Full **Pro** (Hands-free Voice Mic, 50-task queue, up to 5 PCs) is unlocked for **`$0` with no credit card**, and **Free Forever (`$0`)** stays free permanently.

---

## 15-Second Install Across Agent Platforms

### 1. Claude Code (`/plugin`)
Inside `claude` (`v2.1.337+`), install directly in one command:
```text
/plugin install PrySky-Labs/agent-remote
```
*For Claude Code versions older than `v2.1.337`, first run `/plugin marketplace add PrySky-Labs/agent-remote`, then `/plugin install agent-remote@prysky-labs`.*

Then ask Claude: **`Pair my phone with Agent Remote`** *(or run `agent-remote pair` in your terminal)*.

### 2. GitHub Copilot CLI (`copilot`)
Add the plugin marketplace from your terminal, then run `/plugin install` inside `copilot`:
```bash
copilot plugin marketplace add PrySky-Labs/agent-remote
```

### 3. Google Antigravity 2.0
Install **Agent Remote** from **Customizations → Marketplace** inside Antigravity 2.0 *(or via CLI: `agy plugin install https://github.com/PrySky-Labs/agent-remote`)*, then click the starter prompt **`Pair my phone with Agent Remote via QR code`**.

### 4. Google Gemini CLI (`geminicli.com/extensions`)
```bash
gemini extensions install https://github.com/PrySky-Labs/agent-remote
```
Then inside `gemini`, ask: **`Pair my phone with Agent Remote`**.

### 5. Standalone CLI (`Codex CLI`, `Grok Build`, `Kiro`, Terminal, or Any Workstation)
Install once globally (`0` dependencies, instant local startup with zero network delay):
```bash
npm install -g github:PrySky-Labs/agent-remote
agent-remote pair
```
1. **🖥 On your computer:** A QR code appears in your terminal *(and in a crisp local `127.0.0.1` card)*, automatically configuring official lifecycle hooks for installed agents (`Claude Code`, `Gemini CLI`, `Antigravity 2.0`, `Cursor`, `Grok Build`, `Kiro`, `Codex CLI`).
2. **📱 On your phone:** Open your phone's standard **Camera** app *(never type URLs manually)* and scan the QR code → tap the link banner *(on iPhone: tap **Share `[↑]`** in Safari → **`Add to Home Screen`** → **`Add`**, then open the **Agent Remote** icon)*.
3. **🖥 On your computer:** Press **`Enter`** in your terminal *(or click **`Approve Phone`** on the local card)* → your phone and workstation establish an `AES-256-GCM` encrypted link.
4. **📱 On your phone:** Tap **`Enable Sound`** and choose **`Allow`** so your phone chimes even when locked.

### 6. Inside Code Editors (`Cursor`, `Grok Build`, `Antigravity IDE`, `Kiro`, `VS Code` Status Bar UI)
Prefer a built-in Status Bar toggle, desktop alert controls, and side panel inside your editor? Visit **[remote.prysky.com](https://remote.prysky.com)** or **[prysky.com](https://prysky.com)** for full workstation setup options.

---

## CLI & Manual MCP Configuration

### Fast Local CLI Commands (after `npm install -g github:PrySky-Labs/agent-remote`)
```bash
agent-remote pair         # Show 15s QR & approve phone
agent-remote mobile       # Switch to Phone Mode before locking screen (Win+L)
agent-remote pc           # Switch back to PC Mode
agent-remote status       # Inspect paired phones & active mode
agent-remote disconnect   # Revoke phones & rotate AES-256-GCM key
agent-remote uninstall    # Cleanly remove local hooks
```

### Cursor / Grok Build / Any MCP Client (`mcp.json`)
First install globally once (`npm install -g github:PrySky-Labs/agent-remote`), then add to your MCP config:

**macOS & Linux:**
```json
{
  "mcpServers": {
    "agent-remote": {
      "command": "agent-remote",
      "args": ["mcp"]
    }
  }
}
```

**Windows** *(uses `cmd /c` so desktop hosts never fail with `spawn ENOENT`)*:
```json
{
  "mcpServers": {
    "agent-remote": {
      "command": "cmd",
      "args": ["/c", "agent-remote", "mcp"]
    }
  }
}
```
Exposes 5 tools: `agent_remote_status`, `agent_remote_pair`, `agent_remote_approve_phone`, `agent_remote_set_mode`, and `agent_remote_disconnect`.

---

## Computer Power States (By Design)

| Computer State When You Step Away | Works? | Why |
|---|---|---|
| Terminal or editor open, minimized, or behind windows | **Yes** | Signals pass directly to the local agent session without simulated screen clicks. |
| **Screen locked with password (`Win+L` / `Ctrl+Cmd+Q`) or monitor off** | **Yes** | Your OS and coding agent continue running behind the lock screen (up to **72 hours** standby per step). |
| **System Sleep, Hibernate, or powered-off PC** | **No** | System sleep suspends CPU and network — lock your screen (`Win+L`) instead of putting the PC to sleep. |

---

## Security & Links

* **True End-to-End Encryption (`AES-256-GCM`):** Every agent report, push preview, and reply is authenticated and encrypted end-to-end. Anything failing GCM tag verification is rejected (`fail-closed`).
* **MCP Directory & Inspector:** Browse tools and inspect the server schema on [Glama MCP Directory](https://glama.ai/mcp/servers/PrySky-Labs/agent-remote) *(including online testing via [MCP Inspector](https://glama.ai/mcp/inspector))*.
* **Pricing & Legal:** [Pricing (`$0` Launch Promo + Free Forever)](https://remote.prysky.com/pricing) · [Privacy Policy](https://remote.prysky.com/privacy) · [Terms](https://remote.prysky.com/terms) · [Refund Policy](https://remote.prysky.com/refunds)
* **Built by [PrySky Labs](https://prysky.com)** — MIT License. Independent developer tool; not affiliated with Google, Anthropic, Cursor, OpenAI, or Microsoft.
