---
name: check-harness-parity
description: Check the other harness whenever changing Codex or OpenCode configuration, including skills, MCP servers, command approvals, and hooks.
---

# Check harness parity

1. Check the equivalent global or project settings in the other harness. Decide whether the requested behavior applies there and whether it is already in place.
2. Keep shared skills under `~/.agents/skills`. Use each harness's native settings for MCP servers, command approvals, and hooks. Match the approval scope and decision, the hook event and timing, and the MCP access the task requires.
3. Apply and verify an equivalent change when the request covers both harnesses. Otherwise, state the specific update to consider or why the change applies to one harness.
