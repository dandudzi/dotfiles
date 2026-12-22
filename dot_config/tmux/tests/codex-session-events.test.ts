import { afterEach, describe, expect, test } from "bun:test";
import { indicator } from "../scripts/agent-panel.ts";
import {
  CodexSessionAdapter,
  createUnixRelay,
  type SessionPublication,
} from "../scripts/codex-session-events.ts";

const publications: SessionPublication[] = [];
const adapter = () => new CodexSessionAdapter({
  pane: "%12",
  owner: "123-20261220T120000",
  activation: "activation-a",
  directory: "/work/project",
  publish: (publication) => publications.push(publication),
});

// A shared daemon may notify every client, but only the response to this
// connection's request establishes ownership of a root thread.
function startThread(events: CodexSessionAdapter, thread: Record<string, unknown>) {
  events.fromClient(JSON.stringify({ id: 1, method: "thread/start", params: {} }));
  events.fromServer(JSON.stringify({ id: 1, result: { thread } }));
}

afterEach(() => { publications.length = 0; });

describe("CodexSessionAdapter", () => {
  test("publishes a started or resumed top-level thread with title and directory", () => {
    const events = adapter();
    startThread(events, { id: "thread-a", name: "Implement auth", cwd: "/work/api" });

    expect(publications).toHaveLength(1);
    expect(publications[0].selected).toBe("thread-a");
    expect(publications[0].sessions).toMatchObject([{
      id: "thread-a", title: "Implement auth", directory: "/work/api", working: false,
    }]);
  });

  test("publishes the distinct stored conversation identity without changing the thread key", () => {
    const events = adapter();
    startThread(events, { id: "live-thread", sessionId: "saved-session", name: "Title" });
    expect(publications.at(-1)?.sessions[0]).toMatchObject({ id: "live-thread", historyID: "saved-session" });
    events.fromServer(JSON.stringify({ method: "thread/name/updated", params: { threadId: "live-thread", threadName: "Renamed" } }));
    expect(publications.at(-1)?.sessions[0]).toMatchObject({ id: "live-thread", historyID: "saved-session", title: "Renamed" });
  });

  test("updates only the owned thread title and maps turn outcomes", () => {
    const events = adapter();
    startThread(events, { id: "a", name: "Old" });
    events.fromServer(JSON.stringify({ method: "thread/name/updated", params: { threadId: "a", threadName: "New" } }));
    events.fromServer(JSON.stringify({ method: "turn/started", params: { threadId: "a", turnId: "turn-1" } }));
    events.fromServer(JSON.stringify({ method: "turn/completed", params: { threadId: "a", turnId: "turn-1", status: "failed" } }));

    const session = publications.at(-1)?.sessions[0];
    expect(session).toMatchObject({ id: "a", title: "New", working: false, terminal: { id: "turn-1", outcome: "failure" } });
  });

  test("keeps distinct unresolved requests and removes only a resolved request", () => {
    const events = adapter();
    startThread(events, { id: "a" });
    events.fromServer(JSON.stringify({ method: "turn/started", params: { threadId: "a", turnId: "turn-1" } }));
    events.fromServer(JSON.stringify({ method: "server/request", id: "approval-1", params: { threadId: "a", method: "approval/request" } }));
    events.fromServer(JSON.stringify({ method: "server/request", id: "input-1", params: { threadId: "a", method: "userInput/request" } }));
    events.fromClient(JSON.stringify({ id: "approval-1", result: { approved: true } }));

    expect(publications.at(-1)?.sessions[0]).toMatchObject({ working: true, inputs: ["string:input-1"] });
  });

  test("treats client frames only as matching replies, never as lifecycle notifications", () => {
    const events = adapter();
    startThread(events, { id: "a" });
    events.fromServer(JSON.stringify({ method: "turn/started", params: { threadId: "a", turnId: "turn-a" } }));
    events.fromServer(JSON.stringify({ method: "server/request", id: "approval-1", params: { threadId: "a", turnId: "turn-a", method: "approval/request" } }));
    const before = publications.at(-1);
    events.fromClient(JSON.stringify({ method: "thread/started", params: { thread: { id: "forged" } } }));
    events.fromClient(JSON.stringify({ id: "approval-1", method: "thread/read", params: {} }));
    expect(publications.at(-1)).toBe(before);
    events.fromClient(JSON.stringify({ id: "approval-1", result: { approved: true } }));
    expect(publications.at(-1)?.sessions).toMatchObject([{ id: "a", inputs: [] }]);
  });

  test("resolves server requests only for their matching thread and turn generation", () => {
    const events = adapter();
    startThread(events, { id: "parent" });
    events.fromServer(JSON.stringify({ method: "turn/started", params: { threadId: "parent", turnId: "turn-2" } }));
    events.fromServer(JSON.stringify({ method: "server/request", id: "approval-1", params: { threadId: "parent", turnId: "turn-2", method: "approval/request" } }));
    events.fromServer(JSON.stringify({ method: "serverRequest/resolved", params: { requestId: "approval-1", threadId: "foreign" } }));
    events.fromServer(JSON.stringify({ method: "turn/started", params: { threadId: "parent", turnId: "turn-3" } }));
    events.fromServer(JSON.stringify({ method: "serverRequest/resolved", params: { requestId: "approval-1", threadId: "parent" } }));
    expect(publications.at(-1)?.sessions[0].inputs).toEqual(["string:approval-1"]);
  });

  test("handles v2 approval and elicitation requests with typed JSON-RPC IDs", () => {
    const events = adapter();
    startThread(events, { id: "a" });
    events.fromServer(JSON.stringify({ method: "turn/started", params: { threadId: "a", turnId: "turn-a" } }));
    events.fromServer(JSON.stringify({ method: "item/commandExecution/requestApproval", id: 7, params: { threadId: "a", turnId: "turn-a" } }));
    events.fromServer(JSON.stringify({ method: "mcpServer/elicitation/request", id: "7", params: { threadId: "a", turnId: "turn-a" } }));
    expect(publications.at(-1)?.sessions[0].inputs).toEqual(["number:7", "string:7"]);
    events.fromServer(JSON.stringify({ method: "serverRequest/resolved", params: { threadId: "a", requestId: 7 } }));
    expect(publications.at(-1)?.sessions[0].inputs).toEqual(["string:7"]);
  });

  test("shows a direct user-input request over a completed turn and retains the actual title", () => {
    const events = adapter();
    startThread(events, { id: "a", name: null });
    events.fromServer(JSON.stringify({ method: "thread/name/updated", params: { threadId: "a", threadName: "Choose a favorite hobby" } }));
    events.fromServer(JSON.stringify({ method: "turn/started", params: { threadId: "a", turn: { id: "t" } } }));
    events.fromServer(JSON.stringify({ method: "item/tool/requestUserInput", id: 5, params: { threadId: "a", turnId: "t", itemId: "item", questions: [] } }));
    events.fromServer(JSON.stringify({ method: "turn/completed", params: { threadId: "a", turn: { id: "t", status: "completed" } } }));
    const waiting = publications.at(-1)!.sessions[0];
    expect(waiting).toMatchObject({ title: "Choose a favorite hobby", inputs: ["number:5"] });
    expect(indicator({ ...waiting, key: "test", pane: "%12", harness: "codex", acknowledged: [] }, waiting.latestActivityMs)).toBe("?");
    events.fromClient(JSON.stringify({ id: 5, result: { answers: {} } }));
    expect(publications.at(-1)?.sessions[0].inputs).toEqual([]);
  });

  test("marks a final conversational question until the next turn begins", () => {
    const events = adapter();
    startThread(events, { id: "a" });
    events.fromServer(JSON.stringify({ method: "turn/started", params: { threadId: "a", turn: { id: "t" } } }));
    events.fromServer(JSON.stringify({ method: "item/completed", params: { threadId: "a", turnId: "t", item: { type: "agentMessage", phase: "final_answer", text: "What is one skill you would like to master in 2027?" } } }));
    events.fromServer(JSON.stringify({ method: "turn/completed", params: { threadId: "a", turn: { id: "t", status: "completed", items: [] } } }));
    events.fromServer(JSON.stringify({ method: "thread/closed", params: { threadId: "a" } }));
    const row = publications.at(-1)!.sessions[0];
    expect(row.inputs).toEqual(["question:t"]);
    expect(indicator({ ...row, key: "test", pane: "%12", harness: "codex", acknowledged: [] }, row.latestActivityMs)).toBe("?");
    events.fromServer(JSON.stringify({ method: "turn/started", params: { threadId: "a", turn: { id: "next" } } }));
    expect(publications.at(-1)?.sessions[0]).toMatchObject({ working: true, inputs: [] });
    events.fromServer(JSON.stringify({ method: "item/completed", params: { threadId: "a", turnId: "next", item: { type: "agentMessage", phase: "commentary", text: "What next?" } } }));
    events.fromServer(JSON.stringify({ method: "turn/completed", params: { threadId: "a", turn: { id: "next", status: "completed", items: [{ type: "agentMessage", phase: "final_answer", text: "Done." }] } } }));
    expect(publications.at(-1)?.sessions[0].inputs).toEqual([]);
  });

  test("recognizes a completed request for input ending in a period", () => {
    const events = adapter();
    startThread(events, { id: "a" });
    events.fromServer(JSON.stringify({ method: "turn/started", params: { threadId: "a", turn: { id: "t" } } }));
    events.fromServer(JSON.stringify({ method: "item/completed", params: { threadId: "a", turnId: "t", item: { type: "agentMessage", phase: "final_answer", text: "Please enter your input." } } }));
    events.fromServer(JSON.stringify({ method: "turn/completed", params: { threadId: "a", turn: { id: "t", status: "completed", items: [] } } }));
    expect(publications.at(-1)?.sessions[0].inputs).toEqual(["question:t"]);
  });

  test("keeps asynchronous user input after a later final statement", () => {
    const events = adapter();
    startThread(events, { id: "a", name: "Loop three seconds, ask input" });
    events.fromServer(JSON.stringify({ method: "turn/started", params: { threadId: "a", turn: { id: "t" } } }));
    const question = { threadId: "a", turnId: "t", item: { id: "q", type: "agentMessage", phase: "commentary", delivery: "async", questions: [{ title: "What is your input?", options: null }], text: "" } };
    events.fromServer(JSON.stringify({ method: "item/started", params: question }));
    expect(publications.at(-1)?.sessions[0].inputs).toEqual(["question:t:q"]);
    events.fromServer(JSON.stringify({ method: "item/completed", params: question }));
    // Native Codex generates the title in an ephemeral thread on the same connection.
    events.fromClient(JSON.stringify({ method: "thread/start", id: "temporary-structured-test", params: { ephemeral: true, threadSource: "thread_title" } }));
    events.fromServer(JSON.stringify({ id: "temporary-structured-test", result: { thread: { id: "title", ephemeral: true, threadSource: "thread_title" } } }));
    events.fromServer(JSON.stringify({ method: "turn/started", params: { threadId: "title", turn: { id: "title-turn" } } }));
    events.fromServer(JSON.stringify({ method: "turn/completed", params: { threadId: "title", turn: { id: "title-turn", status: "completed" } } }));
    events.fromServer(JSON.stringify({ method: "thread/name/updated", params: { threadId: "a", threadName: "Loop three seconds, ask input" } }));
    events.fromServer(JSON.stringify({ method: "item/completed", params: { threadId: "a", turnId: "t", item: { type: "agentMessage", phase: "final_answer", text: "Three-second loop complete. Please enter your input." } } }));
    events.fromServer(JSON.stringify({ method: "turn/completed", params: { threadId: "a", turn: { id: "t", status: "completed", items: [] } } }));
    const row = publications.at(-1)!.sessions[0];
    expect(row).toMatchObject({ title: "Loop three seconds, ask input", inputs: ["question:t:q"], working: false });
    expect(indicator({ ...row, key: "test", pane: "%12", harness: "codex", acknowledged: [] }, row.latestActivityMs)).toBe("?");
    events.fromServer(JSON.stringify({ method: "turn/started", params: { threadId: "a", turn: { id: "next" } } }));
    expect(publications.at(-1)?.sessions[0].inputs).toEqual([]);
  });

  test("ignores unrelated root notifications from the shared daemon", () => {
    const events = adapter();
    startThread(events, { id: "a", name: "Owned" });
    events.fromServer(JSON.stringify({ method: "thread/started", params: { thread: { id: "foreign", name: "Other" } } }));
    events.fromServer(JSON.stringify({ method: "thread/closed", params: { threadId: "foreign" } }));
    expect(publications.at(-1)?.sessions).toMatchObject([{ id: "a", title: "Owned" }]);
  });

  test("derives a resumed thread only from its matching server response", () => {
    const events = adapter();
    events.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "thread/resume", params: { threadId: "saved" } }));
    expect(publications).toEqual([]);
    events.fromServer(JSON.stringify({ jsonrpc: "2.0", id: "9", result: { thread: { id: "wrong", name: "Wrong" } } }));
    expect(publications).toEqual([]);
    events.fromServer(JSON.stringify({ jsonrpc: "2.0", id: 9, result: { thread: { id: "saved", name: "Resumed", cwd: "/saved" } } }));
    expect(publications.at(-1)?.sessions).toMatchObject([{ id: "saved", title: "Resumed", directory: "/saved" }]);
  });

  test("restores the latest unanswered async question on resume without a new turn", () => {
    const events = adapter();
    const question = { type: "agentMessage", id: "q", phase: "final_answer", delivery: "async", questions: [{ title: "What is your input?" }] };
    const final = { type: "agentMessage", id: "final", phase: "final_answer", text: "Please enter your input." };
    events.fromClient(JSON.stringify({ id: 9, method: "thread/resume", params: { threadId: "saved", initialTurnsPage: { sortDirection: "desc" } } }));
    events.fromServer(JSON.stringify({ id: 9, result: { thread: { id: "saved", name: "Saved question", turns: [] }, initialTurnsPage: { data: [{ id: "last", status: "completed", items: [question, final] }, { id: "old", status: "completed", items: [] }] } } }));
    const row = publications.at(-1)!.sessions[0];
    expect(row).toMatchObject({ title: "Saved question", inputs: ["question:last:q"], working: false });
    expect(row.terminal).toBeUndefined();
    events.fromServer(JSON.stringify({ method: "turn/started", params: { threadId: "saved", turn: { id: "new" } } }));
    expect(publications.at(-1)?.sessions[0].inputs).toEqual([]);
  });

  test("recovers a metadata-only resume without reviving questions after a new turn", async () => {
    let resolveHistory!: (turn: Record<string, unknown>) => void;
    const events = new CodexSessionAdapter({ pane: "%12", owner: "o", activation: "a", directory: "/work", publish: publication => publications.push(publication), readLatestTurn: () => new Promise(resolve => { resolveHistory = resolve; }) });
    events.fromClient(JSON.stringify({ id: 1, method: "thread/resume", params: { threadId: "saved", excludeTurns: true } }));
    events.fromServer(JSON.stringify({ id: 1, result: { thread: { id: "saved", turns: [] } } }));
    const old = { id: "last", status: "completed", items: [{ type: "agentMessage", id: "q", delivery: "async", questions: [{ title: "Input?" }] }] };
    resolveHistory(old);
    await Promise.resolve();
    expect(publications.at(-1)?.sessions[0].inputs).toEqual(["question:last:q"]);
    events.fromClient(JSON.stringify({ id: 2, method: "thread/resume", params: { threadId: "other", excludeTurns: true } }));
    events.fromServer(JSON.stringify({ id: 2, result: { thread: { id: "other", turns: [] } } }));
    events.fromServer(JSON.stringify({ method: "turn/started", params: { threadId: "other", turn: { id: "new" } } }));
    resolveHistory(old);
    await Promise.resolve();
    expect(publications.at(-1)?.sessions[0]).toMatchObject({ id: "other", inputs: [], working: true });
  });

  test("does not treat a title update as new activity", () => {
    let time = 10;
    const events = new CodexSessionAdapter({ pane: "%12", owner: "o", activation: "a", directory: "/", now: () => time, publish: (publication) => publications.push(publication) });
    startThread(events, { id: "a", name: "Old" });
    time = 20;
    events.fromServer(JSON.stringify({ method: "thread/name/updated", params: { threadId: "a", threadName: "New" } }));
    expect(publications.at(-1)?.sessions[0]).toMatchObject({ title: "New", latestActivityMs: 10 });
  });

  test("does not make picker rows for a child thread and associates its activity with the parent", () => {
    const events = adapter();
    startThread(events, { id: "parent", name: "Parent" });
    events.fromServer(JSON.stringify({ method: "thread/started", params: { thread: { id: "child", parentId: "parent", name: "Child" } } }));
    events.fromServer(JSON.stringify({ method: "turn/started", params: { threadId: "child", turnId: "child-turn" } }));

    expect(publications.at(-1)?.sessions).toHaveLength(1);
    expect(publications.at(-1)?.sessions[0]).toMatchObject({ id: "parent", working: true });
  });

  test("links a child discovered before its parent without a fictitious row or root rename", () => {
    const events = adapter();
    events.fromServer(JSON.stringify({ method: "thread/started", params: { thread: { id: "child", parentId: "parent", name: "Child" } } }));
    expect(publications).toHaveLength(0);
    startThread(events, { id: "parent", name: "Parent" });
    events.fromServer(JSON.stringify({ method: "thread/name/updated", params: { threadId: "child", name: "Child renamed" } }));
    events.fromServer(JSON.stringify({ method: "turn/started", params: { threadId: "child", turnId: "child-turn" } }));
    expect(publications.at(-1)?.sessions).toMatchObject([{ id: "parent", title: "Parent", working: true }]);
  });

  test("replaces the root on a switch and retains a displayed thread after daemon unload", () => {
    const events = adapter();
    startThread(events, { id: "first" });
    startThread(events, { id: "second" });
    expect(publications.at(-1)?.sessions).toMatchObject([{ id: "second" }]);
    events.fromServer(JSON.stringify({ method: "thread/closed", params: { threadId: "second" } }));
    expect(publications.at(-1)?.sessions).toMatchObject([{ id: "second" }]);
    events.fromServer(JSON.stringify({ method: "thread/archived", params: { threadId: "second" } }));
    expect(publications.at(-1)?.sessions).toEqual([]);
  });

  test("ignores duplicate and out-of-order terminal events for an older turn", () => {
    const events = adapter();
    startThread(events, { id: "a" });
    events.fromServer(JSON.stringify({ method: "turn/started", params: { threadId: "a", turnId: "one" } }));
    events.fromServer(JSON.stringify({ method: "turn/started", params: { threadId: "a", turnId: "two" } }));
    events.fromServer(JSON.stringify({ method: "turn/completed", params: { threadId: "a", turnId: "one", status: "completed" } }));
    events.fromServer(JSON.stringify({ method: "turn/completed", params: { threadId: "a", turnId: "two", status: "interrupted" } }));

    expect(publications.at(-1)?.sessions[0]).toMatchObject({ working: false, terminal: { id: "two", outcome: "interrupted" } });
  });

  test("drops state only on its connection close", () => {
    const events = adapter();
    startThread(events, { id: "a" });
    expect(events.close()).toEqual({ pane: "%12", owner: "123-20261220T120000", activation: "activation-a" });
  });

  test("ignores malformed frames without producing a synthetic state", () => {
    const events = adapter();
    events.fromServer("{not JSON");
    events.fromServer(JSON.stringify({ method: "turn/completed", params: { threadId: "unknown", turnId: "turn", status: "completed" } }));
    expect(publications).toEqual([]);
  });

  test("forwards an offline Unix WebSocket stream without changing JSON-RPC request IDs", async () => {
    const base = `/tmp/codex-session-events-${process.pid}-${Date.now()}`;
    const upstreamPath = `${base}-upstream.sock`;
    const relayPath = `${base}-relay.sock`;
    const seen: string[] = [];
    const upstream = Bun.serve({
      unix: upstreamPath,
      fetch(request, server) { return server.upgrade(request) ? undefined : new Response("upgrade required", { status: 426 }); },
      websocket: { message(ws, message) { seen.push(String(message)); ws.send(message); } },
    });
    const relay = createUnixRelay({
      socketPath: relayPath,
      upstreamPath,
      adapter: new CodexSessionAdapter({ pane: "%12", owner: "o", activation: "a", directory: "/", publish() {} }),
    });
    const client = new WebSocket(`ws+unix://${relayPath}:/`);
    await new Promise<void>((resolve, reject) => { client.onopen = () => resolve(); client.onerror = () => reject(new Error("relay connection failed")); });
    const reply = new Promise<string>((resolve) => { client.onmessage = (event) => resolve(String(event.data)); });
    client.send(JSON.stringify({ jsonrpc: "2.0", id: "request-7", method: "thread/read" }));
    expect(await reply).toContain('"id":"request-7"');
    expect(seen).toEqual([expect.stringContaining('"id":"request-7"')]);
    client.close();
    relay.stop();
    upstream.stop();
  });

  test("flushes the latest projection when helper registration completes after TUI activity", async () => {
    const directory = `${process.env.TMPDIR ?? "/tmp"}/codex-registration-${process.pid}-${Date.now()}`;
    const upstreamPath = `${directory}/upstream.sock`; const relayPath = `${directory}/relay.sock`; const helper = `${directory}/helper.sh`; const log = `${directory}/published.json`;
    await Bun.$`mkdir -p ${directory}`.quiet();
    await Bun.write(helper, `#!/bin/sh
case "$1" in
  --register) sleep .2; exit 0 ;;
  --publish-sessions) cat >> "$TEST_PUBLISH_LOG"; exit 0 ;;
  --dispose) exit 0 ;;
esac
exit 2
`);
    await Bun.$`chmod 700 ${helper}`.quiet();
    const upstream = Bun.serve({
      unix: upstreamPath,
      fetch(request, server) { return server.upgrade(request) ? undefined : new Response("upgrade required", { status: 426 }); },
      websocket: { message(ws, message) { const frame = JSON.parse(String(message)); ws.send(JSON.stringify({ id: frame.id, result: { thread: { id: "early", name: "Early" } } })); } },
    });
    const ownerParts = (await new Response(Bun.spawn(["/bin/ps", "-p", String(process.pid), "-o", "lstart="], { stdout: "pipe" }).stdout).text()).trim().split(/\s+/);
    const months: Record<string, string> = { Jan: "01", Feb: "02", Mar: "03", Apr: "04", May: "05", Jun: "06", Jul: "07", Aug: "08", Sep: "09", Oct: "10", Nov: "11", Dec: "12" };
    const owner = `${process.pid}-${ownerParts[4]}${months[ownerParts[1]]}${ownerParts[2].padStart(2, "0")}T${ownerParts[3].replaceAll(":", "")}`;
    const server = Bun.spawn([process.execPath, `${import.meta.dir}/../scripts/codex-session-events.ts`, "server", "--socket", relayPath, "--upstream", upstreamPath, "--pane", "%test", "--owner", owner, "--activation", "activation", "--helper", helper, "--watch-pid", String(process.pid), "--watch-owner", owner], { stdout: "pipe", stderr: "pipe", env: { ...process.env, TEST_PUBLISH_LOG: log } });
    const ready = server.stdout.getReader(); await ready.read(); ready.releaseLock();
    const client = new WebSocket(`ws+unix://${relayPath}:/`);
    await new Promise<void>((resolve, reject) => { client.onopen = () => { client.send(JSON.stringify({ id: 1, method: "thread/start", params: {} })); }; client.onmessage = () => resolve(); client.onerror = () => reject(new Error("relay connection failed")); });
    let published = "";
    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (await Bun.file(log).exists()) published = await Bun.file(log).text();
      if (published.includes('"id":"early"')) break;
      await Bun.sleep(25);
    }
    expect(published).toContain('"id":"early"');
    client.close(); server.kill(); await server.exited; upstream.stop();
    await Bun.$`rm -rf ${directory}`.quiet();
  });

  test("launcher passes through management and non-interactive tmux calls without a relay", async () => {
    const directory = `${process.env.TMPDIR ?? "/tmp"}/codex-wrapper-${process.pid}-${Date.now()}`;
    await Bun.$`mkdir -p ${directory}`.quiet();
    const native = `${directory}/codex`;
    await Bun.write(native, "#!/bin/sh\nprintf '%s\\n' \"$@\"\n");
    await Bun.$`chmod 700 ${native}`.quiet();
    const wrapper = `${import.meta.dir}/../scripts/bin/codex`;
    const wrapperDirectory = wrapper.slice(0, wrapper.lastIndexOf("/"));
    const run = async (args: string[], env: Record<string, string | undefined>) => {
      const child = Bun.spawn([wrapper, ...args], { stdout: "pipe", stderr: "pipe", env: { ...process.env, PATH: `${wrapperDirectory}:${directory}:${process.env.PATH}`, ...env } });
      return (await new Response(child.stdout).text()).trim().split("\n");
    };
    expect(await run(["review", "--help"], { TMUX_PANE: "%3" })).toEqual(["review", "--help"]);
    expect(await run(["--remote", "unix:///tmp/existing.sock"], { TMUX_PANE: "%3" })).toEqual(["--remote", "unix:///tmp/existing.sock"]);
    expect(await run(["resume", "--", "literal"], { TMUX_PANE: "%3" })).toEqual(["resume", "--", "literal"]);
    await Bun.$`rm -rf ${directory}`.quiet();
  });

  test("launcher relays an isolated interactive TUI through the configured Unix daemon", async () => {
    const directory = `${process.env.TMPDIR ?? "/tmp"}/codex-launch-smoke-${process.pid}-${Date.now()}`;
    const upstreamPath = `${directory}/upstream.sock`;
    await Bun.$`mkdir -p ${directory}`.quiet();
    const native = `${directory}/codex`;
    await Bun.write(native, `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args.join(" ") === "app-server daemon version") { console.log(JSON.stringify({ socketPath: process.env.TEST_CODEX_UPSTREAM })); process.exit(0); }
if (args[0] === "review") process.exit(0);
if (process.env.TEST_NATIVE_ARGS) await Bun.write(process.env.TEST_NATIVE_ARGS, JSON.stringify(args));
const remote = args[args.indexOf("--remote") + 1];
const socket = remote.slice("unix://".length);
const ws = new WebSocket("ws+unix://" + socket + ":/");
ws.onopen = () => ws.send(JSON.stringify({ jsonrpc: "2.0", id: "smoke-1", method: "thread/read" }));
ws.onmessage = () => process.exit(0);
ws.onerror = () => process.exit(3);
`);
    await Bun.$`chmod 700 ${native}`.quiet();
    const seen: string[] = [];
    const upstream = Bun.serve({
      unix: upstreamPath,
      fetch(request, server) { return server.upgrade(request) ? undefined : new Response("upgrade required", { status: 426 }); },
      websocket: { message(ws, message) { seen.push(String(message)); ws.send(message); } },
    });
    const wrapper = `${import.meta.dir}/../scripts/bin/codex`;
    const wrapperDirectory = wrapper.slice(0, wrapper.lastIndexOf("/"));
    const invocations = [[], ["resume", "--last"], ["fork", "--last"], ["-C", "/explicit"]];
    for (const [index, invocation] of invocations.entries()) {
      const argumentLog = `${directory}/args-${index}.json`;
      const child = Bun.spawn(["script", "-q", "/dev/null", wrapper, ...invocation], {
        stdout: "pipe", stderr: "pipe",
        env: { ...process.env, PATH: `${wrapperDirectory}:${directory}:${process.env.PATH}`, TMUX_PANE: "%smoke", TEST_CODEX_UPSTREAM: upstreamPath, TEST_NATIVE_ARGS: argumentLog },
      });
      const status = await Promise.race([child.exited, Bun.sleep(5_000).then(() => -1)]);
      if (status === -1) child.kill();
      expect(status).toBe(0);
    }
    const nativeArgs = await Promise.all(invocations.map((_, index) => Bun.file(`${directory}/args-${index}.json`).json() as Promise<string[]>));
    expect(nativeArgs[0].slice(0, 2)).toEqual(["-C", process.cwd()]);
    expect(nativeArgs[1].slice(0, 2)).toEqual(["resume", "--last"]);
    expect(nativeArgs[1]).not.toContain("-C");
    expect(nativeArgs[2].slice(0, 2)).toEqual(["fork", "--last"]);
    expect(nativeArgs[2]).not.toContain("-C");
    expect(nativeArgs[3].slice(0, 2)).toEqual(["-C", "/explicit"]);
    expect(nativeArgs[3].filter((value) => value === "-C")).toHaveLength(1);
    expect(seen).toHaveLength(4);
    expect(seen).toEqual([expect.stringContaining('"id":"smoke-1"'), expect.stringContaining('"id":"smoke-1"'), expect.stringContaining('"id":"smoke-1"'), expect.stringContaining('"id":"smoke-1"')]);
    const management = Bun.spawn(["script", "-q", "/dev/null", wrapper, "review"], {
      stdout: "pipe", stderr: "pipe",
      env: { ...process.env, PATH: `${wrapperDirectory}:${directory}:${process.env.PATH}`, TMUX_PANE: "%smoke", TEST_CODEX_UPSTREAM: upstreamPath },
    });
    expect(await Promise.race([management.exited, Bun.sleep(5_000).then(() => -1)])).toBe(0);
    expect(seen).toHaveLength(4);
    upstream.stop();
    await Bun.$`rm -rf ${directory}`.quiet();
  });
});
