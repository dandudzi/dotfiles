/**
 * A per-TUI Codex app-server relay.  It only derives the small, permitted
 * session projection; JSON-RPC frames always travel unchanged to their peer.
 */

import { asksForInput } from "./agent-question";

export type TerminalOutcome = "completion" | "failure" | "interrupted";

export type PublishedSession = {
  id: string;
  historyID?: string;
  incarnation: string;
  title: string;
  directory: string;
  firstSeenMs: number;
  latestActivityMs: number;
  working: boolean;
  inputs: string[];
  terminal?: { id: string; outcome: TerminalOutcome };
};

export type SessionPublication = { selected: string | null; sessions: PublishedSession[] };

type AdapterOptions = {
  pane: string;
  owner: string;
  activation: string;
  directory: string;
  publish: (publication: SessionPublication) => void;
  readLatestTurn?: (threadId: string) => Promise<Record<string, unknown> | undefined>;
  now?: () => number;
};

type TrackedSession = PublishedSession & { currentTurn?: string; questionCandidate?: boolean; questionTurn?: string; asyncQuestions?: string[] };
type PendingRequest = { threadId: string; turnId?: string };

const text = (value: unknown, maximum = 65_536): string | undefined =>
  typeof value === "string" && value.length <= maximum ? value : undefined;
const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const paramsOf = (value: Record<string, unknown>) => object(value.params);
const rpcKey = (value: unknown): string | undefined => {
  if (typeof value === "string" && value.length <= 4096) return `string:${value}`;
  if (typeof value === "number" && Number.isSafeInteger(value)) return `number:${value}`;
  return;
};
const interactionMethods = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  "item/tool/requestUserInput",
  "mcpServer/elicitation/request",
  // Older compatible server shapes retain these names until all daemons move.
  "approval/request",
  "userInput/request",
  "form/request",
]);

/** Public event boundary for one normal Codex TUI connection. */
export class CodexSessionAdapter {
  private readonly sessions = new Map<string, TrackedSession>();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly threadOperations = new Map<string, { method: string; oldestFirst: boolean }>();
  private readonly rootByThread = new Map<string, string>();
  private readonly parentByThread = new Map<string, string>();
  private readonly deferredChildren = new Map<string, Set<string>>();
  private selected: string | null = null;
  private readonly now: () => number;

  constructor(private readonly options: AdapterOptions) { this.now = options.now ?? Date.now; }

  fromServer(frame: string): void { this.consume(frame, "server"); }
  fromClient(frame: string): void { this.consume(frame, "client"); }

  close(): { pane: string; owner: string; activation: string } {
    return { pane: this.options.pane, owner: this.options.owner, activation: this.options.activation };
  }

  private consume(frame: string, direction: "server" | "client"): void {
    let message: Record<string, unknown>;
    try { message = object(JSON.parse(frame)); } catch { return; }
    const method = text(message.method, 256);
    const params = paramsOf(message);
    if (direction === "client") {
      // Client notifications and requests are application input, never an
      // authority for lifecycle state. Only a JSON-RPC response can resolve
      // the server request that owns the same ID.
      const id = rpcKey(message.id);
      if (method !== undefined) {
        if (id && (method === "thread/start" || method === "thread/resume" || method === "thread/fork")) {
          this.threadOperations.set(id, { method, oldestFirst: object(params.initialTurnsPage).sortDirection === "asc" });
        }
        return;
      }
      if (!id || (message.result === undefined && message.error === undefined)) return;
      const pending = this.pending.get(id);
      if (pending && this.pending.delete(id)) {
        const session = this.topLevel(pending.threadId);
        if (session) this.refreshInputs(session);
        this.emit();
      }
      return;
    }
    if (!method) {
      const id = rpcKey(message.id);
      const operation = id ? this.threadOperations.get(id) : undefined;
      if (!id || !operation) return;
      this.threadOperations.delete(id);
      if (message.error !== undefined) return;
      const result = object(message.result); const thread = object(result.thread);
      const history = operation.method === "thread/resume" ? this.resumeTurn(thread, result, operation.oldestFirst) : undefined;
      if (text(thread.id)) this.threadStarted({ thread }, true, history, operation.method === "thread/resume");
      return;
    }
    if (method === "thread/started" || method === "thread/resumed" || method === "thread/loaded") {
      this.threadStarted(params);
    } else if (method === "thread/name/updated") {
      const id = text(params.threadId) ?? text(object(params.thread).id);
      const title = text(params.threadName) ?? text(params.name) ?? text(params.title) ?? "";
      // A child name must never rename its open parent session.
      const session = id && this.sessions.get(id);
      if (session && title !== undefined && session.title !== title) { session.title = title; this.emit(); }
    } else if (method === "turn/started" || method === "turn/created") {
      this.turnStarted(params);
    } else if (method === "item/started" || method === "item/completed") {
      this.itemChanged(params, method === "item/completed");
    } else if (method === "turn/completed") {
      this.turnCompleted(params);
    } else if (method === "thread/closed" || method === "thread/archived") {
      this.threadClosed(params, method === "thread/archived");
    } else if (interactionMethods.has(method) || method === "server/request" || method === "serverRequest") {
      this.serverRequest(message, params, interactionMethods.has(method) ? method : undefined);
    } else if (method === "server/request/resolved" || method === "serverRequest/resolved") {
      const id = rpcKey(params.requestId ?? params.id ?? object(params.request).id ?? message.id);
      const pending = id && this.pending.get(id);
      const threadId = text(params.threadId) ?? text(object(params.thread).id);
      if (id && pending && threadId === pending.threadId && this.topLevel(threadId)?.currentTurn === pending.turnId && this.pending.delete(id)) {
        const session = this.topLevel(pending.threadId);
        if (session) this.refreshInputs(session);
        this.emit();
      }
    }
  }

  private threadStarted(params: Record<string, unknown>, owned = false, history?: Record<string, unknown>, resumed = false): void {
    const thread = object(params.thread);
    const id = text(thread.id) ?? text(params.threadId) ?? text(params.id);
    if (!id) return;
    const parentId = text(thread.parentId) ?? text(thread.parentThreadId) ?? text(params.parentThreadId);
    const title = text(thread.name) ?? text(thread.title) ?? text(params.name) ?? "";
    const directory = text(thread.cwd) ?? text(thread.directory) ?? text(params.cwd) ?? this.options.directory;
    if (parentId) {
      this.parentByThread.set(id, parentId);
      const root = this.rootByThread.get(parentId);
      if (root) this.linkChildren(id, root);
      else {
        const children = this.deferredChildren.get(parentId) ?? new Set<string>();
        children.add(id); this.deferredChildren.set(parentId, children);
      }
      return;
    }
    // The TUI starts an ephemeral thread on this same connection to generate
    // a title. Its response is correlated, but it does not replace the visible
    // user thread or own its attention state.
    if (thread.threadSource === "thread_title" || (thread.ephemeral === true && thread.threadSource !== "user")) return;
    const known = this.sessions.get(id);
    if (known) {
      let changed = false;
      const historyID = text(thread.sessionId);
      if (historyID && known.historyID !== historyID) { known.historyID = historyID; changed = true; }
      if (title && known.title !== title) { known.title = title; changed = true; }
      if (directory && known.directory !== directory) { known.directory = directory; changed = true; }
      if (changed) this.emit();
      this.selected ??= this.rootId(id);
      return;
    }
    // The shared daemon also broadcasts other clients' thread notifications.
    // Only a response to this connection's start/resume/fork can establish ownership.
    if (!owned) return;
    // A normal TUI has one current top-level thread. Switching threads retires
    // the previous row, while child mappings are rebuilt for the new root.
    this.sessions.clear(); this.rootByThread.clear(); this.pending.clear();
    const now = this.now();
    const historyID = text(thread.sessionId);
    const session: TrackedSession = { id, ...(historyID ? { historyID } : {}), incarnation: this.options.activation, title, directory, firstSeenMs: now, latestActivityMs: now, working: false, inputs: [] };
    this.sessions.set(id, session);
    this.rootByThread.set(id, id);
    this.linkChildren(id, id);
    this.selected = id;
    if (history) this.restoreQuestion(session, history);
    this.emit();
    // The TUI can resume with only metadata or a partial history page. Read
    // only the newest turn and discard the result after a newer execution.
    if (resumed && history?.itemsView !== "full" && this.options.readLatestTurn) {
      void this.options.readLatestTurn(text(thread.sessionId) ?? id).then(latest => {
        if (!latest || this.sessions.get(id) !== session || session.currentTurn || session.working) return;
        delete session.questionCandidate;
        delete session.questionTurn;
        delete session.asyncQuestions;
        this.restoreQuestion(session, latest);
        this.refreshInputs(session);
        this.emit();
      }).catch(() => undefined);
    }
  }

  private resumeTurn(thread: Record<string, unknown>, result: Record<string, unknown>, oldestFirst: boolean): Record<string, unknown> | undefined {
    const turns = thread.turns;
    if (Array.isArray(turns) && turns.length) return object(turns.at(-1));
    const page = object(result.initialTurnsPage).data;
    if (Array.isArray(page) && page.length) return object(oldestFirst ? page.at(-1) : page[0]);
    return;
  }

  private restoreQuestion(session: TrackedSession, history: Record<string, unknown>): void {
    const turn = text(history.id);
    if (!turn || history.status !== "completed" || !Array.isArray(history.items)) return;
    for (const raw of history.items) {
      const item = object(raw);
      this.recordAsyncQuestion(session, turn, item);
      const candidate = this.questionIn(item);
      if (candidate !== undefined) session.questionCandidate = candidate;
    }
    if (session.questionCandidate && !session.asyncQuestions?.length) session.questionTurn = turn;
    this.refreshInputs(session);
  }

  private turnStarted(params: Record<string, unknown>): void {
    const id = text(params.threadId) ?? text(object(params.thread).id);
    const turn = text(params.turnId) ?? text(object(params.turn).id);
    const session = id && this.topLevel(id);
    if (!session || !turn || session.currentTurn === turn) return;
    session.currentTurn = turn;
    session.working = true;
    delete session.terminal;
    if (id === session.id) {
      delete session.questionCandidate;
      delete session.questionTurn;
      delete session.asyncQuestions;
      this.refreshInputs(session);
    }
    this.touch(session);
    this.emit();
  }

  // Ordinary final assistant questions do not generate server requests. Keep
  // only a Boolean derived from the completed answer, never its text.
  private questionIn(item: Record<string, unknown>): boolean | undefined {
    if (item.type !== "agentMessage" || item.phase === "commentary" || item.phase === "partial_answer" || item.delivery === "async") return;
    return asksForInput(item.text);
  }
  private recordAsyncQuestion(session: TrackedSession, turn: string, item: Record<string, unknown>): boolean {
    if (item.type !== "agentMessage" || !Array.isArray(item.questions) || !item.questions.length) return false;
    const itemId = text(item.id);
    if (!itemId) return false;
    const key = `question:${turn}:${itemId}`;
    if (session.asyncQuestions?.includes(key)) return false;
    session.asyncQuestions = [...(session.asyncQuestions ?? []), key];
    delete session.questionTurn;
    return true;
  }
  private itemChanged(params: Record<string, unknown>, completed: boolean): void {
    const id = text(params.threadId);
    const session = id && this.sessions.get(id);
    const turn = text(params.turnId);
    if (!session || !turn || session.currentTurn !== turn) return;
    const item = object(params.item);
    if (this.recordAsyncQuestion(session, turn, item)) {
      this.refreshInputs(session);
      this.touch(session);
      this.emit();
    }
    if (!completed) return;
    const candidate = this.questionIn(item);
    if (candidate === undefined) return;
    session.questionCandidate = candidate;
    if (session.terminal?.id === turn && session.terminal.outcome === "completion") {
      session.questionTurn = candidate && !session.asyncQuestions?.length ? turn : undefined;
      this.refreshInputs(session);
      this.emit();
    }
  }
  private turnCompleted(params: Record<string, unknown>): void {
    const id = text(params.threadId) ?? text(object(params.thread).id);
    const turn = text(params.turnId) ?? text(object(params.turn).id);
    const status = text(params.status) ?? text(object(params.turn).status);
    const session = id && this.topLevel(id);
    if (!session || !turn || session.currentTurn !== turn) return;
    const outcome: TerminalOutcome | undefined = status === "completed" || status === "success" ? "completion" : status === "failed" || status === "failure" ? "failure" : status === "interrupted" || status === "cancelled" ? "interrupted" : undefined;
    if (!outcome) return;
    session.working = false;
    session.terminal = { id: turn, outcome };
    if (id === session.id) {
      const items = object(params.turn).items;
      if (Array.isArray(items)) {
        for (const raw of items) {
          const item = object(raw);
          this.recordAsyncQuestion(session, turn, item);
          const candidate = this.questionIn(item);
          if (candidate !== undefined) session.questionCandidate = candidate;
        }
      }
      session.questionTurn = outcome === "completion" && session.questionCandidate && !session.asyncQuestions?.length ? turn : undefined;
      this.refreshInputs(session);
    }
    this.touch(session);
    this.emit();
  }

  private serverRequest(message: Record<string, unknown>, params: Record<string, unknown>, method?: string): void {
    const request = object(params.request);
    const id = rpcKey(params.requestId ?? params.id ?? request.id ?? message.id);
    const requestMethod = method ?? text(params.method) ?? text(request.method) ?? "";
    const threadId = text(params.threadId) ?? text(request.threadId) ?? text(object(params.thread).id);
    if (!id || !threadId || !interactionMethods.has(requestMethod) || this.pending.has(id)) return;
    const session = this.topLevel(threadId);
    if (!session) return;
    const turnId = text(params.turnId) ?? text(request.turnId) ?? session.currentTurn;
    this.pending.set(id, { threadId, turnId });
    this.refreshInputs(session);
    this.touch(session);
    this.emit();
  }

  private threadClosed(params: Record<string, unknown>, archived: boolean): void {
    const id = text(params.threadId) ?? text(object(params.thread).id);
    if (!id) return;
    const root = this.rootByThread.get(id);
    if (!root) { this.parentByThread.delete(id); return; }
    if (root !== id) { this.rootByThread.delete(id); this.parentByThread.delete(id); return; }
    // A daemon thread can unload while the TUI continues to display it.
    // Its row belongs to the open TUI until an archive, switch, or disconnect.
    if (!archived) return;
    for (const [requestId, request] of this.pending) if (this.rootByThread.get(request.threadId) === id) this.pending.delete(requestId);
    this.sessions.delete(id); this.selected = this.selected === id ? null : this.selected;
    for (const [thread, candidate] of this.rootByThread) if (candidate === id) this.rootByThread.delete(thread);
    this.emit();
  }
  private linkChildren(parent: string, root: string): void {
    this.rootByThread.set(parent, root);
    const children = this.deferredChildren.get(parent);
    if (!children) return;
    this.deferredChildren.delete(parent);
    for (const child of children) this.linkChildren(child, root);
  }
  private rootId(id: string): string { return this.rootByThread.get(id) ?? id; }
  private topLevel(id: string): TrackedSession | undefined { return this.sessions.get(this.rootId(id)); }
  private refreshInputs(session: TrackedSession): void {
    session.inputs = [...this.pending.entries()].filter(([, request]) => this.topLevel(request.threadId) === session).map(([requestId]) => requestId);
    if (session.questionTurn) session.inputs.push(`question:${session.questionTurn}`);
    session.inputs.push(...(session.asyncQuestions ?? []));
    session.inputs.sort();
  }
  private touch(session: TrackedSession): void { session.latestActivityMs = Math.max(session.latestActivityMs, this.now()); }
  private emit(): void {
    const sessions = [...this.sessions.values()].map(({ currentTurn: _turn, questionCandidate: _candidate, questionTurn: _question, asyncQuestions: _asyncQuestions, ...session }) => ({ ...session, inputs: [...session.inputs] }));
    this.options.publish({ selected: this.selected, sessions });
  }
}

type RelayOptions = { socketPath: string; upstreamPath: string; adapter: CodexSessionAdapter; onClose?: () => void };
type RelayConnection = { downstream: ServerWebSocket<unknown>; upstream?: WebSocket; queued: (string | ArrayBuffer | Uint8Array)[] };

/** Creates one transparent Unix WebSocket hop; it never replays client frames. */
export function createUnixRelay(options: RelayOptions): { stop(): void } {
  const connections = new Map<ServerWebSocket<unknown>, RelayConnection>();
  const server = Bun.serve({
    unix: options.socketPath,
    fetch(request, relay) { return relay.upgrade(request) ? undefined : new Response("WebSocket required", { status: 426 }); },
    websocket: {
      open(downstream) {
        const connection: RelayConnection = { downstream, queued: [] };
        connections.set(downstream, connection);
        const upstream = new WebSocket(`ws+unix://${options.upstreamPath}:/`);
        connection.upstream = upstream;
        upstream.onopen = () => { for (const frame of connection.queued.splice(0)) upstream.send(frame); };
        upstream.onmessage = (event) => {
          if (typeof event.data === "string") options.adapter.fromServer(event.data);
          downstream.send(event.data);
        };
        upstream.onerror = () => downstream.close(1011, "upstream error");
        upstream.onclose = () => { if (downstream.readyState === WebSocket.OPEN) downstream.close(); };
      },
      message(downstream, message) {
        const connection = connections.get(downstream);
        if (!connection) return;
        if (typeof message === "string") options.adapter.fromClient(message);
        if (connection.upstream?.readyState === WebSocket.OPEN) connection.upstream.send(message);
        else connection.queued.push(message);
      },
      close(downstream) {
        const connection = connections.get(downstream);
        connections.delete(downstream);
        connection?.upstream?.close();
        options.onClose?.();
      },
    },
  });
  return { stop() { for (const connection of connections.values()) connection.upstream?.close(); server.stop(true); } };
}

async function probeMain(binary: string | undefined): Promise<void> {
  if (!binary) { process.exitCode = 2; return; }
  const child = Bun.spawn([binary, "app-server", "daemon", "version"], { stdout: "pipe", stderr: "ignore" });
  if ((await child.exited) !== 0) { process.exitCode = 1; return; }
  const output = await new Response(child.stdout).text();
  try {
    const parsed = object(JSON.parse(output)); const socketPath = text(parsed.socketPath) ?? text(object(parsed.daemon).socketPath);
    if (!socketPath) throw new Error("no socket path");
    process.stdout.write(socketPath);
  } catch { process.exitCode = 1; }
}

// A separate local app-server connection provides a read-only, bounded
// recovery lookup without changing or injecting frames into the native TUI.
function readLatestThreadTurn(socketPath: string, threadId: string): Promise<Record<string, unknown> | undefined> {
  return new Promise(resolve => {
    const socket = new WebSocket(`ws+unix://${socketPath}:/`);
    let done = false;
    const finish = (turn?: Record<string, unknown>) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.close();
      resolve(turn);
    };
    const timer = setTimeout(() => finish(), 3000);
    socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: "initialize", params: { clientInfo: { name: "tmux-agent-panel", title: null, version: "1" }, capabilities: null } }));
    socket.onmessage = event => {
      try {
        const frame = JSON.parse(String(event.data));
        if (frame.id === 1) {
          if (frame.error) { finish(); return; }
          socket.send(JSON.stringify({ method: "initialized" }));
          socket.send(JSON.stringify({ id: 2, method: "thread/turns/list", params: { threadId, limit: 1, sortDirection: "desc", itemsView: "full" } }));
        } else if (frame.id === 2) {
          const turn = frame.result?.data?.[0];
          finish(!frame.error && turn?.itemsView === "full" ? object(turn) : undefined);
        }
      } catch { finish(); }
    };
    socket.onerror = () => finish();
    socket.onclose = () => finish();
  });
}

async function ownerForPid(pid: number): Promise<string | undefined> {
  const child = Bun.spawn(["/bin/ps", "-p", String(pid), "-o", "lstart="], { stdout: "pipe", stderr: "ignore", env: { ...process.env, LC_ALL: "C" } });
  const fields = (await new Response(child.stdout).text()).trim().split(/\s+/);
  await child.exited;
  if (fields.length !== 5) return;
  const months: Record<string, string> = { Jan: "01", Feb: "02", Mar: "03", Apr: "04", May: "05", Jun: "06", Jul: "07", Aug: "08", Sep: "09", Oct: "10", Nov: "11", Dec: "12" };
  return months[fields[1]] ? `${pid}-${fields[4]}${months[fields[1]]}${fields[2].padStart(2, "0")}T${fields[3].replaceAll(":", "")}` : undefined;
}

/** Runs only the relay. The wrapper execs the native TUI separately, so its
 * PID/start identity remains the foreground process identity in the pane. */
async function serverMain(args: string[]): Promise<void> {
  const value = (flag: string) => args[args.indexOf(flag) + 1];
  const socketPath = value("--socket"); const upstreamPath = value("--upstream"); const pane = value("--pane"); const owner = value("--owner"); const activation = value("--activation"); const helper = value("--helper");
  const runtime = value("--runtime");
  const watchPid = Number(value("--watch-pid")); const watchOwner = value("--watch-owner");
  if (!socketPath || !upstreamPath || !pane || !owner || !activation || !helper || !watchOwner || !Number.isSafeInteger(watchPid) || watchOwner !== owner) { process.exitCode = 2; return; }
  let revision = 0; let closed = false; let registered = false; let latest: SessionPublication | undefined; let publicationChain = Promise.resolve();
  const dispose = () => {
    if (closed) return;
    closed = true;
    if (registered) Bun.spawn(["/bin/sh", helper, "--dispose", pane, owner, activation], { stdout: "ignore", stderr: "ignore" });
  };
  const submit = (publication: SessionPublication) => {
    const publicationRevision = ++revision;
    publicationChain = publicationChain.then(async () => {
      if (!registered || closed) return;
      const child = Bun.spawn(["/bin/sh", helper, "--publish-sessions", pane, owner, activation, String(publicationRevision)], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
      child.stdin.write(JSON.stringify(publication)); child.stdin.end();
      await child.exited;
    });
  };
  const adapter = new CodexSessionAdapter({
    pane, owner, activation, directory: process.cwd(),
    readLatestTurn: threadId => readLatestThreadTurn(upstreamPath, threadId),
    publish(publication) {
      latest = publication;
      if (registered && !closed) submit(publication);
    },
  });
  const relay = createUnixRelay({ socketPath, upstreamPath, adapter, onClose: dispose });
  void (async () => {
    // The wrapper's PID becomes the native TUI PID after exec. Registration
    // waits for that transition instead of claiming the shell as a Codex TUI.
    for (let attempt = 0; attempt < 60 && !closed; attempt += 1) {
      const child = Bun.spawn(["/bin/sh", helper, "--register", pane, owner, activation, "codex"], { stdout: "ignore", stderr: "ignore" });
      if ((await child.exited) === 0) { registered = true; if (latest) submit(latest); return; }
      await Bun.sleep(50);
    }
  })();
  process.stdout.write("ready\n");
  let checkingOwner = false;
  const watcher = setInterval(() => {
    if (checkingOwner || closed) return;
    checkingOwner = true;
    void (async () => {
      const currentOwner = await ownerForPid(watchPid);
      checkingOwner = false;
      if (currentOwner === watchOwner) return;
      clearInterval(watcher); relay.stop(); dispose();
      if (runtime) await Bun.$`rm -rf ${runtime}`.quiet();
      process.exit(0);
    })();
  }, 250);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args[0] === "server") await serverMain(args.slice(1));
  else if (args[0] === "probe") await probeMain(args[1]);
  else process.exitCode = 2;
}
