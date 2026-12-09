# Coding from Phone — Agent Remote (by PrySky Labs) — Agent Context & Guidelines

Coding from Phone (Agent Remote) provides end-to-end encrypted (`AES-256-GCM`, Zero-Knowledge) mobile voice remote control, lock-screen sound alerts, and hands-free voice replies on the user's phone — even when the computer screen is password-locked (`Win+L` / `Ctrl+Cmd+Q`).

## Available MCP Tools
- `agent_remote_status`: Check whether a phone is paired and whether the workstation is in `PC` or `Phone` mode.
- `agent_remote_pair`: Start a 2-minute QR pairing session (opens a crisp local `127.0.0.1` QR & 1-click `[Approve Phone]` card on the desktop and configures local agent lifecycle hooks).
- `agent_remote_approve_phone`: Approve (or reject) a waiting phone after the user scans the QR code with their phone's standard Camera app.
- `agent_remote_set_mode`: Switch `mode` to `"mobile"` before the user steps away from the computer, or `"pc"` when working at the desk.
- `agent_remote_disconnect`: Disconnect all phones and rotate the local `AES-256-GCM` encryption key.

## User Guidance Rules
- Never instruct the user to type URLs manually on their phone — always tell them to scan the QR code using their phone's standard **Camera** app.
- Remind the user that locking the screen (`Win+L` / `Ctrl+Cmd+Q`) keeps the local agent running, whereas system **Sleep / Hibernate** suspends CPU and network.
