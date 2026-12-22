/** Render the shared attention snapshot and rank by the complete session title. */
export type PanelSession = {
  key: string
  pane: string
  tmuxName?: string
  harness: "codex" | "opencode"
  title: string
  directory: string
  firstSeenMs: number
  latestActivityMs: number
  working: boolean
  inputs: string[]
  terminal?: { id: string; outcome: "completion" | "failure" | "interrupted" }
  acknowledged: string[]
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" })
const characters = (value: string) => Array.from(segmenter.segment(value), ({ segment }) => segment)
const clean = (value: string) => Bun.stripANSI(value).replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
const circle = (color: number) => `\x1b[${color}m●\x1b[0m`
const tmuxNameWidth = 22
const staleMs = 3 * 24 * 60 * 60 * 1000

export function indicator(session: PanelSession, now: number): string {
  const terminal = session.terminal && !session.acknowledged.includes(session.terminal.id) ? session.terminal : undefined
  if (terminal && terminal.outcome !== "completion") return circle(33)
  if (session.inputs.length) return "?"
  if (session.working) return circle(34)
  if (now - session.latestActivityMs >= staleMs) return circle(31)
  if (terminal) return circle(32)
  return " "
}

export function titleLabel(title: string): string {
  const chars = characters(clean(title))
  return chars.length > 35 ? chars.slice(0, 35).join("") + "..." : chars.join("")
}

export function directoryLabel(directory: string, home: string): string {
  const normalized = directory === home ? "~" : directory.startsWith(`${home}/`) ? `~${directory.slice(home.length)}` : directory
  const chars = characters(clean(normalized))
  return chars.length > 25 ? "..." + chars.slice(-22).join("") : chars.join("")
}

// Keep the new column compact, including for wide Unicode characters.
function tmuxLabel(name: string): string {
  const value = clean(name)
  if (Bun.stringWidth(value) <= tmuxNameWidth) return value
  let label = ""
  for (const char of characters(value)) {
    if (Bun.stringWidth(label + char) > tmuxNameWidth - 3) break
    label += char
  }
  return label + "..."
}

function pad(value: string, width: number): string {
  return value + " ".repeat(Math.max(0, width - Bun.stringWidth(value)))
}

export function buildRows(sessions: PanelSession[], query: string, now = Date.now(), home = process.env.HOME ?? ""): string[] {
  const indicators = new Map(sessions.map(session => [session.key, indicator(session, now)]))
  const hasStatus = (session: PanelSession) => indicators.get(session.key) !== " "
  const sorted = [...sessions].sort((a, b) => Number(hasStatus(b)) - Number(hasStatus(a)) || b.latestActivityMs - a.latestActivityMs || a.key.localeCompare(b.key))
  const labels = new Map(sorted.map((s) => [s.key, { title: titleLabel(s.title), directory: directoryLabel(s.directory, home) }]))
  let ranked = sorted
  if (query !== "" && sorted.length) {
    // Search only the untruncated title; use input order to break equal scores.
    const result = Bun.spawnSync(["fzf", "--filter", query, "--ignore-case", "--no-extended", "--delimiter", "\\t", "--nth", "1", "--tiebreak", "index"], {
      stdin: Buffer.from(sorted.map(s => `${clean(s.title)}\t${s.key}`).join("\n") + "\n"),
      stdout: "pipe", stderr: "ignore",
      env: { ...process.env, FZF_DEFAULT_OPTS: "", FZF_DEFAULT_OPTS_FILE: "" },
    })
    if (result.exitCode !== 0) return []
    const byKey = new Map(sorted.map(s => [s.key, s]))
    ranked = result.stdout.toString().trimEnd().split("\n").flatMap(row => {
      const found = byKey.get(row.slice(row.lastIndexOf("\t") + 1))
      return found ? [found] : []
    })
    // Stable grouping preserves fuzzy relevance within each status group.
    ranked = [...ranked.filter(hasStatus), ...ranked.filter(session => !hasStatus(session))]
  }
  const titleWidth = Math.max(38, ...Array.from(labels.values(), entry => Bun.stringWidth(entry.title)))
  return ranked.map(session => {
    const label = labels.get(session.key)!
    const text = `${indicators.get(session.key)} ${pad(session.harness, 8)}  ${pad(tmuxLabel(session.tmuxName ?? ""), tmuxNameWidth)}  ${pad(label.title, titleWidth)}  ${label.directory}`
    return `${session.key}\t${text}`
  })
}

const helper = `${import.meta.dir}/codex-next-waiting.sh`
const shellQuote = (value: string) => `'${value.replace(/'/g, `'"'"'`)}'`

function snapshot(): PanelSession[] {
  const result = Bun.spawnSync(["/bin/sh", helper, "--active-snapshot"], { stdout: "pipe", stderr: "ignore" })
  if (result.exitCode !== 0) return []
  let sessions: PanelSession[]
  try { sessions = JSON.parse(result.stdout.toString()) as PanelSession[] } catch { return [] }
  // Read every pane's tmux session name together. Pane titles belong to the
  // harness, and a tmux session can be renamed while the agent is running.
  const inventory = Bun.spawnSync(["tmux", "list-panes", "-a", "-F", "#{pane_id}\t#{session_name}"], { stdout: "pipe", stderr: "ignore" })
  if (inventory.exitCode !== 0) return sessions
  const names = new Map<string, string>()
  for (const line of inventory.stdout.toString().split("\n")) {
    const separator = line.indexOf("\t")
    if (separator < 0) continue
    const pane = line.slice(0, separator)
    if (!names.has(pane)) names.set(pane, line.slice(separator + 1))
  }
  return sessions.map(session => ({ ...session, tmuxName: names.get(session.pane) ?? "" }))
}

async function choose(client: string) {
  const rows = buildRows(snapshot(), "")
  const reload = `/bin/sh ${shellQuote(helper)} --active-rows {q}`
  // Use a sticky footer so help stays visible without becoming a selectable row.
  const legend = `${circle(32)} Finished  ${circle(34)} Working  ? Input required  ${circle(33)} Failed/interrupted  ${circle(31)} Stale (3d)  Blank = idle\nCtrl+F  Find in history (coming soon)`
  const picker = Bun.spawn(["fzf", "--height=100%", "--layout=reverse", "--gap=0", "--no-wrap", "--no-info", "--ansi", "--disabled", "--no-sort", "--track", "--id-nth=1", "--delimiter=\\t", "--with-nth=2", "--accept-nth=1", `--header=  ${pad("Harness", 8)}  ${pad("Pane name", tmuxNameWidth)}  ${pad("Session title", 38)}  Directory`, "--footer-border=line", `--footer=${legend}`, "--ghost=Filter session titles", "--prompt=⚡ ", "--bind", "left-click:accept", "--bind", `change:reload(${reload})`], {
    stdin: Buffer.from(rows.join("\n") + (rows.length ? "\n" : "")), stdout: "pipe", stderr: "inherit",
    env: { ...process.env, FZF_DEFAULT_OPTS: "", FZF_DEFAULT_OPTS_FILE: "" },
  })
  const selected = (await new Response(picker.stdout).text()).trim()
  if (await picker.exited !== 0 || !selected || !/^[A-Za-z0-9._%:-]+$/.test(selected)) return
  await Bun.spawn(["/bin/sh", helper, "--focus-session", selected, client], { stdout: "ignore", stderr: "inherit" }).exited
}

if (import.meta.main) {
  const [action, argument = ""] = process.argv.slice(2)
  if (action === "rows") {
    const rows = buildRows(snapshot(), argument)
    if (rows.length) console.log(rows.join("\n"))
  } else if (action === "choose") await choose(argument)
  else process.exitCode = 2
}
