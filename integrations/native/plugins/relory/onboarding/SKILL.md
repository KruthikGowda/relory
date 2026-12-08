---
name: relory-setup
description: One-time secure Relory connection setup. Only run when the user requests plugin setup.
---

Run `node "<this plugin root>/scripts/setup.mjs"` using the actual installed plugin path. This opens a short-lived local browser form for the approved MCP URL and named teammate token. Never ask for the token in chat, pass it as an argument, read it back, or print it. Wait for setup to finish, then ask the user to restart Codex and review the four new native hooks in Settings → Hooks or `/hooks`. Do not approve hooks, bypass trust, create extra memory instructions, or modify repository instructions. Remove a legacy Relory integration only after showing the exact duplicate configuration and preserving unrelated settings. Ordinary coding sessions require no onboarding skill.
