# Agent attention workflow

This tmux feature tracks Codex and OpenCode panes that require attention. The
status pill shows the number of waiting panes across all tmux sessions. It
also lets you jump to a waiting pane or choose an active agent.

## Dependencies

The configuration uses these Homebrew executables:

```sh
brew install tmux gum fzf
```

- `tmux` stores agent states, renders the pill and navigates to a selected pane.
- `gum` provides the searchable waiting-pane picker.
- `fzf` provides the active-pane picker, including mouse selection.
- macOS `lockf` serializes changes to the queue and count.

The Codex and OpenCode CLIs have separate installations. The OpenCode
integration uses a local CLI plugin and the existing tmux helper.

## Flow

1. Codex reports attention with its terminal bell or turn-completion notification.
   The OpenCode plugin reports completed or failed turns and permission or question
   requests for its own client.
2. The helper validates the pane, records the alert and refreshes the shared count.
3. The tmux and SketchyBar pills show that same count. Each waiting pane counts once,
   even if it has several OpenCode tabs waiting for input.
4. Visiting a pane acknowledges the alerts captured when the pane was selected.
   A later alert remains eligible for attention. Acknowledged OpenCode requests
   stay acknowledged until resolved, including across plugin reloads.

## Ways to react

| Action | Result |
| --- | --- |
| Click the agent pill | Jump to the first waiting agent pane. Other status clicks keep their normal behavior. |
| `Ctrl+Shift+N` | Jump to the next waiting pane and acknowledge its current alerts. |
| `Ctrl+Shift+K` | Open a searchable Gum popup listing waiting panes by `session:window.pane`. Use the arrow keys and `Enter` to select. |
| `Ctrl+Shift+S` | Open an fzf popup listing active Codex and OpenCode panes. A working pane has a working marker. Select with `Enter` or a left-click. |

## Implementation map

| Live path | Responsibility |
| --- | --- |
| `~/.config/kitty/kitty.conf` | Pass the picker shortcuts through to tmux. |
| `~/.config/tmux/tmux.conf` | Hooks, keyboard and mouse bindings, status placement, and count refresh. |
| `~/.config/tmux/scripts/codex-next-waiting.sh` | Shared agent queue, acknowledgement, count and navigation. |
| `~/.config/tmux/status/codex_waiting.conf` | Pill icon, colors, count text and rounded styling. |
| `~/.config/sketchybar/helpers/codex.sh` | Read the shared count and focus the next waiting pane from the menu bar. |
| `~/.config/opencode/plugins/tmux-attention/tui.ts` | Report the local OpenCode client's status and alerts. |
| `~/.config/tmux/tests/` | Regression tests for the queue, selection, locking and pickers. |
| `~/.config/opencode/tests/tmux-attention.test.ts` | Regression tests for OpenCode event handling. |

These live configuration files are persisted in chezmoi. Resolve managed
source paths with `chezmoi source-path <live-path>`.

## Operational notes

- Reload tmux after changing `tmux.conf` with `Prefix`, then `R`.
- The helper is executed from its live path on each action. Script changes take
  effect on the next action.
- OpenCode watches its plugin configuration. Check `/plugins` for the active
  plugin, and use `/reload` if required.
- The empty waiting and active pickers contain inert rows.
