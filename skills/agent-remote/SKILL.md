---
name: agent-remote
description: Pair the user's mobile phone via 15s Zero-Knowledge E2EE QR, check Coding from Phone (Agent Remote) status, or switch between Phone Mode (lock-screen alerts & voice replies behind Win+L) and PC Mode. Use whenever the user mentions Coding from Phone, Agent Remote, mobile remote control, phone alerts, stepping away from their desk, or pairing their phone.
---

# Coding from Phone — Agent Remote (by PrySky Labs)

Use the `agent-remote` MCP server tools to manage end-to-end encrypted (`AES-256-GCM`) mobile remote control for this workstation:

1. **Pair a phone (`agent_remote_pair` + `agent_remote_approve_phone`):**
   - Call `agent_remote_pair` to open the local `127.0.0.1` QR card on the computer screen and configure local agent hooks.
   - Instruct the user on two clear visual planes:
     - **🖥 On your computer:** Keep the QR card visible on your monitor.
     - **📱 On your phone:** Open your phone's standard **Camera** app *(never type links manually)*, scan the QR code, and tap the link banner *(on iPhone: Add to Home Screen in Safari, then open the new Agent Remote icon)*.
     - **🖥 On your computer:** Click **`Approve Phone`** on the local card *(or tell the agent "approve my phone" to run `agent_remote_approve_phone`)*.
2. **Step away from the desk (`agent_remote_set_mode` with `mode: "mobile"`):**
   - Call `agent_remote_set_mode` (`{"mode": "mobile"}`) so completed steps and clarifying questions ring on the user's locked phone screen.
   - Remind the user to lock their screen (`Win+L` on Windows / `Ctrl+Cmd+Q` on Mac) rather than putting the computer to Sleep.
3. **Return to desk (`agent_remote_set_mode` with `mode: "pc"`):**
   - Desktop mouse/keyboard activity returns to PC Mode automatically, or call `agent_remote_set_mode` (`{"mode": "pc"}`) on request.
4. **Check status or revoke access:**
   - Call `agent_remote_status` to inspect paired phones and active mode, or `agent_remote_disconnect` to revoke phones and rotate the local `AES-256-GCM` key.
