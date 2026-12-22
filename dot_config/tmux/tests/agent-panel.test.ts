import { describe, expect, test } from "bun:test"
import { buildRows, indicator, titleLabel, directoryLabel, type PanelSession } from "../scripts/agent-panel"

const now = 1_800_000_000_000
const day = 86_400_000
const home = "/Users/example"
const session = (key: string, patch: Partial<PanelSession> = {}): PanelSession => ({
  key, pane: "%1", harness: "codex", title: "", directory: `${home}/projects/current`,
  firstSeenMs: now, latestActivityMs: now, working: false, inputs: [], acknowledged: [], ...patch,
})
const ids = (rows: string[]) => rows.map((row) => row.split("\t")[0])

describe("agent panel", () => {
  test("renders all states in priority order", () => {
    const stale = now - 3 * day
    const terminal = { id: "turn", outcome: "failure" as const }
    expect(indicator(session("1", { terminal, inputs: ["input"], working: true, latestActivityMs: stale }), now)).toBe("\x1b[33m●\x1b[0m")
    expect(indicator(session("2", { inputs: ["input"], acknowledged: ["input"], working: true, latestActivityMs: stale }), now)).toBe("?")
    expect(indicator(session("3", { working: true, latestActivityMs: stale }), now)).toBe("\x1b[34m●\x1b[0m")
    expect(indicator(session("4", { latestActivityMs: stale, terminal: { id: "done", outcome: "completion" } }), now)).toBe("\x1b[31m●\x1b[0m")
    expect(indicator(session("5", { latestActivityMs: stale + 1 }), now)).toBe(" ")
    expect(indicator(session("6", { terminal: { id: "done", outcome: "completion" } }), now)).toBe("\x1b[32m●\x1b[0m")
    expect(indicator(session("7", { terminal: { id: "stop", outcome: "interrupted" } }), now)).toBe("\x1b[33m●\x1b[0m")
    expect(indicator(session("8", { terminal, acknowledged: ["turn"] }), now)).toBe(" ")
    expect(indicator(session("9", { terminal: { id: "done", outcome: "completion" }, acknowledged: ["done"], working: true }), now)).toBe("\x1b[34m●\x1b[0m")
    expect(indicator(session("10", { terminal: { id: "done", outcome: "completion" }, acknowledged: ["done"] }), now)).toBe(" ")
  })

  test("truncates titles and paths with the agreed limits", () => {
    expect(titleLabel("a".repeat(35))).toBe("a".repeat(35))
    expect(titleLabel("a".repeat(36))).toBe("a".repeat(35) + "...")
    expect(titleLabel("👩‍💻".repeat(36))).toBe("👩‍💻".repeat(35) + "...")
    expect(directoryLabel(`${home}/projects/current`, home)).toBe("~/projects/current")
    expect(directoryLabel(`${home}/long-directory/project-with-long-name`, home)).toBe("...project-with-long-name")
    expect(directoryLabel("/Users/example-other/a", home)).toBe("/Users/example-other/a")
  })

  test("keeps duplicate rows and blanks, sorted by latest activity", () => {
    const rows = buildRows([
      session("old", { title: "duplicate", latestActivityMs: now - 1 }),
      session("new", { title: "duplicate" }), session("blank", { latestActivityMs: now - 2 }),
      session("tab", { harness: "opencode", title: "other tab", latestActivityMs: now - 3 }),
    ], "", now, home)
    expect(ids(rows)).toEqual(["new", "old", "blank", "tab"])
    expect(rows[0].split("\t")[1]).toBe(rows[1].split("\t")[1])
    expect(rows[2].split("\t")[1]).toContain("codex")
  })

  test("fuzzy matches the complete title only, case insensitive, ranking before recency", () => {
    const records = [
      session("weak", { title: "gxxixxt" }),
      session("exact-old", { title: "git", latestActivityMs: now - 2 }),
      session("exact-new", { title: "Git", latestActivityMs: now - 1 }),
      session("hidden", { title: `${"a".repeat(36)} magnetic`, latestActivityMs: now - 3 }),
      session("directory", { title: "other", directory: "/git/magnetic", tmuxName: "git" }),
      session("blank", { harness: "opencode", directory: "/git/magnetic" }),
    ]
    expect(ids(buildRows(records, "GIT", now, home))).toEqual(["exact-new", "exact-old", "weak"])
    expect(ids(buildRows(records, "magnetic", now, home))).toEqual(["hidden"])
    expect(buildRows(records, "opencode", now, home)).toEqual([])
  })

  test("lists visible indicators first, then activity or fuzzy relevance within each group", () => {
    const records = [
      session("idle-recent", { title: "git", latestActivityMs: now }),
      session("working-new", { title: "gxxixxt", working: true, latestActivityMs: now - 1 }),
      session("question-old", { title: "git", inputs: ["question"], latestActivityMs: now - 3 }),
      session("idle-old", { title: "gxxixxt", latestActivityMs: now - 2 }),
    ]
    expect(ids(buildRows(records, "", now, home))).toEqual(["working-new", "question-old", "idle-recent", "idle-old"])
    expect(ids(buildRows(records, "git", now, home))).toEqual(["question-old", "working-new", "idle-recent", "idle-old"])
  })

  test("uses one display cell for status followed by one space", () => {
    const rows = buildRows([session("question", { inputs: ["input"] }), session("idle")], "", now, home)
    expect(Bun.stripANSI(rows[0].split("\t")[1])).toStartWith("? codex")
    expect(Bun.stripANSI(rows[1].split("\t")[1])).toStartWith("  codex")
  })

  test("renders the tmux name between harness and title with a fixed maximum width", () => {
    const rows = buildRows([
      session("1", { tmuxName: "Config", title: "Agent title" }),
      session("2", { tmuxName: "a".repeat(30), title: "Other title" }),
      session("3", { tmuxName: "表".repeat(20), title: "Wide title" }),
    ], "", now, home).map(row => row.split("\t")[1])
    expect(rows[0]).toMatch(/codex +Config +Agent title/)
    expect(rows[1]).toContain("a".repeat(19) + "...")
    expect(rows[2]).toContain("表".repeat(9) + "...")
    expect(Bun.stringWidth(rows[0].split("Agent title")[0])).toBe(Bun.stringWidth(rows[2].split("Wide title")[0]))
  })

  test("aligns columns and removes untrusted terminal control codes", () => {
    const records = [session("1", { title: "\x1b]0;injected\x07wide表\t\nname", directory: "/safe\x1b[31m/path" }), session("2", { title: "short", directory: "/safe" })]
    const lines = buildRows(records, "", now, home).map(row => row.split("\t")[1])
    expect(lines[0]).not.toContain("injected")
    expect(lines[0]).not.toContain("\x1b")
    expect(lines[0]).not.toContain("\n")
    expect(Bun.stringWidth(lines[0].split("/safe")[0])).toBe(Bun.stringWidth(lines[1].split("/safe")[0]))
  })
})
