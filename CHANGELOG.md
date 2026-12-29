# Changelog — Agent Remote (Coding from Phone)

All notable updates to the open-source **Agent Remote — Coding from Phone** client bridge by **[PrySky Labs](https://prysky.com)** are documented here.

## [2.1.2] — 2026-12-29
- Added **Built-In `--pair [--print-url]` Pairing** directly inside the local bridge script (10-minute local confirmation card by default, or interactive terminal confirmation with `--print-url`, with automatic browser card fallback in non-interactive agent shells).
- Improved **Calm 10-Minute QR Sessions** and bounded gentle pairing reminders across desktop and terminal coding environments.

## [2.1.1] — 2026-12-28
- Added **Encrypted Localhost Screen Preview**: tap the `localhost:<port>` chip on any active dev-server step card to capture and inspect an end-to-end encrypted mobile or desktop screen preview on your phone without opening public internet tunnels.
- Added **Browser Console & Network Error Capture + Voice Fix**: view live `console.error`, uncaught page exceptions, and `5xx` responses alongside the screen preview, zoom full-screen, and tap **Dictate fix for screen** to attach the exact route and error context to your voice reply.

## [2.1.0] — 2026-12-28
- Added **Encrypted Step File Summary & On-Demand Color Diff**: inspect modified file chips (`+added / -removed`) directly on each completed mobile step card and pull syntax-colored step changes on demand with automatic secret redaction.
- Added **Two-Tap Step Rollback (`Undo step` / `Redo step`)**: safely revert an unwanted agent step from your phone without modifying your project's own `.git` history, guarded against overwriting manual desktop edits, and dictate a fresh instruction immediately.
- Added **Policy Drift Guard**: protects local agent rule, permission, and hook configuration files against unauthorized agent changes during remote sessions, plus key-only `.env` change alerts with one-tap **Keep** or **Revert** controls.

## [2.0.40] — 2026-12-26
- Added **Autonomous Background Receiver** (optional consent checkbox during QR pairing, with one-click **Turn Off** anytime): receives and executes encrypted mobile coding tasks even when all code editor windows are closed (`Google Antigravity CLI`, `Claude Code`, `OpenAI Codex`, `Gemini CLI`, `OpenCode`, `GitHub Copilot CLI`, or local `Ollama`), preventing unintended double-execution when you return to your PC.
- Added **Instant Workstation Sleep & Power Status** in the mobile console with a 72-hour offline queue, a built-in **Remote Wake & Cold-Start Guide**, and indefinite AC-power sleep hold (`Keep-Awake` auto-releases on battery below `20%` or after `4 hours` of phone inactivity).
- Added **Copy Pairing Link** on the QR card and `agent-remote pair --print-url` for 20-second single-phone pairing over remote desktop or SSH, shared recent project folder discovery across all coding environments, and mobile `Approve / Reject` confirmation forwarding during background runs.

## [2.0.39] — 2026-12-26
- Added **Universal Cross-Environment Return Delivery**: messages sent from your paired phone while away now deliver automatically with exact timestamps into whichever coding environment you return to first (`Antigravity 2.0+`, classic code editors, `Claude Code`, `Cursor`, `Kiro`, `Codex CLI`, `Gemini CLI`, or `Grok Build`), even when your code editor was closed.
- Added **72-Hour Cross-Environment Full Copies**: opening another coding environment on the same workstation shows a full timestamped copy of phone messages already opened elsewhere with an explicit **Already opened — run again?** note.
- Unified local workstation integration onto a single shared bridge with a once-per-day update check hint.

## [2.0.37] — 2026-12-22
- Added hot-swap multi-edition coexistence on the same workstation so installing full **Agent Remote** alongside a lightweight browser edition hands over hooks and polling cleanly without restarting the editor.
- Added audible desktop alert (`desk-chime`) timestamp synchronization across hook sessions and expanded compatibility FAQ for mobile browser workflows across Europe, China, Asia, and `iOS 16.4+`.

## [2.0.35] — 2026-12-21
- Added **Wake Agent on Locked PC (`Win+L`)** with multi-turn background session continuity and an explicit mobile choice between waking a background CLI/API agent or saving your prompt for the desktop IDE chat.
- Added **Zero-Knowledge Open Project Folder Picker** on mobile and exclusive multi-window file lock protection (`seq-out.lock`) across concurrent editor windows.
- Added **Keep-Awake Standby Protection** for locked workstations (`Win+L`) with automatic release after 4 hours of phone inactivity or below 20% battery.

## [2.0.31] — 2026-12-21
- Added **Strict E2EE (OS keyboard mic)** voice mode in mobile Remote Settings (`/v2/stt` disabled so audio never touches PrySky servers; speech transcribed via your phone's OS keyboard with only `AES-256-GCM` ciphertext sent over the network).
- Published independent `SHA-256` client bundle checksums in `BUNDLE_SHA256SUMS.txt` (matching `X-Bundle-SHA256` headers and the mobile Remote Settings footer) plus a 60-second Zero-Knowledge verification checklist.
- Replaced default raw system hostname labels with anonymized `Workstation-xxxx` pseudonyms (customizable via `pcLabel`), separated hook and editor `senderId` sequence streams, and added automatic voice allowance refund on upstream speech service outages.

## [2.0.29] — 2026-12-17
- Shortened mobile push notification headers to `Agent Remote` (`<= 18` characters across localized UIs) so timestamps on iOS and Android lock screens never truncate the product name.
- Streamlined mobile push previews on long agent replies to surface the final question plus a direct prompt to read the full response inside the mobile console and reply from phone or desktop.
- Filtered unlinked or stale browser push registrations automatically so old devices without an active decryption key no longer trigger fallback notifications.

## [2.0.28] — 2026-12-16
- Fixed lock-screen (`Win+L`) mobile push alerts so completed agent steps ring on your paired phone automatically whenever your workstation is locked, even if Desktop Mode remained active from an earlier session.
- Eliminated background desktop turn-counter writes once a smartphone is paired for zero extra disk or hook overhead during daily coding.

## [2.0.26] — 2026-12-16
- Added mobile multi-agent switcher and one-tap **Cross-check** support when paired with the workstation extension, allowing you to steer or review work across local CLI agents (`Claude`, `Codex`, `Gemini`, `Copilot`) from your phone even while your PC is locked (`Win+L`).
- Added friend invite bonus support (`+3 months` of Pro for both you and each invited colleague) directly from the mobile console and workstation panel, with Launch Promo extended through **March 15, 2027**.
- Added native **Kiro** `AgentStop` & `PreToolUse` hook handling, live `.kiro/specs` task checklist progress, and atomic multi-window QR pairing safety.

## [2.0.19] — 2026-12-09
- Added native **Devin Desktop** host label recognition for mobile connection verification cards and expanded `GitHub Copilot CLI` terminal bridge setup instructions.

## [2.0.18] — 2026-12-09
- Added step-by-step setup walkthrough links, remote workflow comparison table (`15s QR` vs. `SSH / Tailscale` and `RDP`), and a Frequently Asked Questions (`FAQ`) section for locked-screen (`Win+L`) and voice-to-draft workflows.

## [2.0.17] — 2026-12-08
- Unified product title to **Coding from Phone** across editors, CLI extensions, and MCP manifests, with automated MCP Registry release publishing and dynamic CLI/MCP version reporting.

## [2.0.16] — 2026-12-08
- Added native workstation hook setup, foreground window detection, and model recognition for **Grok Build** (desktop & TUI) and **Kiro** (`Kiro` & `Kiro for VS Code`).
- Added streamlined one-command install guide for `Claude Code v2.1.337+` and `GitHub Copilot CLI`.

## [2.0.14] — 2026-12-06
- Improved Windows desktop chime reliability using a native headless console script, raised focused-window reading grace to 90 seconds, and muted duplicate desktop alerts in hosts that emit their own system notifications.

## [2.0.13] — 2026-12-06
- Desktop sound and notification alert when an agent finishes a step or waits for your reply while you are in another window — works out of the box with no phone or signup required.
- Unpaired workstations no longer hold terminal or editor hooks during desktop idle periods.

## [2.0.12] — 2026-12-05
- Automatic switch to Phone Mode upon approving a paired phone, with instant return to PC Mode upon unlocking the screen or continuing in desktop chat.
- Added non-intrusive desktop hold indicator with one-click `Answer here on PC` switch for terminal and standalone agent hosts.

## [2.0.11] — 2026-12-04
- Unified Status Bar indicator (`Agent Remote`) and streamlined workspace header controls.
- Synchronized release metadata across Antigravity 2.0, Claude Code, Cursor, Gemini CLI, and `.mcpb` bundles.

## [2.0.10] — 2026-12-03
- Added instant Activity Bar launcher, first-run QR pairing view, and zero-dependency `stdio` MCP server (`agent-remote.mcpb`).
