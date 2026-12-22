# Agent attention workflow

This tmux feature tracks open Codex and OpenCode sessions that require attention. The
status pill shows the number of waiting panes across all tmux sessions. It
also lets you jump to a waiting pane or choose an active agent.

## Dependencies

The configuration uses these Homebrew executables:

```sh
brew install tmux gum fzf
```

- `tmux` renders the pill, dispatches selection hooks and navigates to the selected pane.
- `gum` provides the searchable waiting-pane picker.
- `fzf` provides the active-session picker, fuzzy title and conversation ranking, and mouse selection.
- The installed mise-managed Bun runtime handles the structured session state, panel and Codex event relay.
- macOS `lockf` serializes changes to the queue and count.

The Codex and OpenCode CLIs have separate installations. OpenCode uses a local
TUI plugin. The managed `codex` launcher inside tmux forwards the native TUI
connection through a local Unix socket relay to the existing Codex app-server daemon.
Both publish session metadata and lifecycle events to the shared helper.

## Flow

1. Each adapter reports its own open sessions, execution state and pending input.
2. The helper validates process ownership, commits the session state in a private runtime file, and refreshes the shared count.
3. The tmux and SketchyBar pills count waiting panes once, even when several OpenCode tabs need attention.
4. A confirmed visit acknowledges the captured alert IDs for that session. Other tabs and later alerts remain eligible. The question mark stays until pending input is resolved.

## Ways to react

| Action | Result |
| --- | --- |
| Click the agent pill | Jump to the first waiting agent pane. Other status clicks keep their normal behavior. |
| `Ctrl+Shift+N` | Jump to the next waiting session and acknowledge its captured alerts after confirmation. |
| `Ctrl+Shift+K` | Open a searchable Gum popup listing waiting panes by `session:window.pane`. Use the arrow keys and `Enter` to select. |
| `Ctrl+Shift+S` | Open the five-column fzf session picker. Search by full session title. Select with `Enter` or a left-click. |

## Active session picker

Five columns display the state, harness, tmux session name, agent session title and working directory.
The tmux name is limited to 22 display cells, including any `...`.
Titles show up to 35 characters plus `...`; directory paths keep the last 22
characters with a leading `...` when longer than 25. Sessions with a visible status appear before idle sessions.
An empty query orders each group by latest activity. A nonempty query ranks
case-insensitive fuzzy title matches within each group, with latest activity
breaking ties. The list refreshes when opened
or when the search query changes.

| State | Indicator |
| --- | --- |
| Failed or interrupted | Yellow circle |
| Input required or final assistant reply asking for input | `?` |
| Working | Blue circle |
| Stale (no activity for 72 hours) | Red circle |
| Finished | Green circle |
| Idle | Blank |

The picker footer shows the status legend. Press `Ctrl+F` to switch between title
search and conversation history search. Each mode keeps its own query while the
panel is open. History search uses the full locally saved user and assistant
messages of the currently open sessions. Each session appears once, ranked by
its best fuzzy message match, with latest activity breaking equal scores. An
empty history query uses the normal status and activity order. The history popup
is six lines taller to show a five-line highlighted message excerpt and separator
above the legend. New saved messages become searchable as the panel refreshes.

Codex history comes from verified session JSONL files under `~/.codex/sessions`
and `~/.codex/archived_sessions`, with paths from `state_5.sqlite` where available.
OpenCode history comes from the read-only local `~/.local/share/opencode/opencode.db`
conversation tables. The controller reads only native IDs reported by live agents.
It keeps text in memory until the panel closes. Provisional panes without a verified
ID, missing transcripts and unavailable or partially readable history are reported
in the footer. Select a matching session to use the normal focus and alert handling.

## Implementation map

| Live path | Responsibility |
| --- | --- |
| `~/.config/kitty/kitty.conf` | Pass the picker shortcuts through to tmux. |
| `~/.config/tmux/tmux.conf` | Hooks, keyboard and mouse bindings, status placement, and count refresh. |
| `~/.config/tmux/scripts/codex-next-waiting.sh` | Shared agent queue, acknowledgement, count and navigation. |
| `~/.config/tmux/scripts/agent-session-state.ts` | Private session records and focus requests. |
| `~/.config/tmux/scripts/agent-panel.ts` | Five-column rendering, popup mode controller, title and history search UI. |
| `~/.config/tmux/scripts/agent-history.ts` | Read-only transcript decoding, incremental cache, fuzzy message ranking and preview. |
| `~/.config/tmux/scripts/codex-session-events.ts` | Codex event adapter and local protocol forwarding. |
| `~/.config/tmux/scripts/bin/codex` | Managed interactive launcher. |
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
- Existing Codex processes remain visible with limited metadata until launched or
  resumed using the managed launcher. The panel reads the native Codex terminal title,
  so locally generated and changing titles appear even for older processes.
  A resumed Codex session recovers unanswered questions from its latest saved turn.
  A new tmux shell has the launcher on PATH.
  Explicit remote, `--no-daemon`, command-center and non-interactive invocations
  pass through to the installed Codex binary.
- OpenCode 2.5.1 has no request-scoped fresh tab observation or atomic focus-only-if-open API.
  Rapid or unconfirmed manual visits can leave alerts outstanding. Select the session
  in the active picker for an explicit acknowledgement. A concurrently closed tab
  can reopen through the native focus API.
- An empty active picker has no selectable session rows.
