import { afterEach, expect, mock, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PiMailbox, DRAFT_RECHECK_MS, STALE_TURN_MS, TRACE_HEARTBEAT_MS, TRACE_INPUT_MS, acceptedEntry, isTyping, statusText, type Timers } from "../src/core.ts";
import { TRACE_LIMIT, Trace, inputKind } from "../src/trace.ts";
import { parseReply } from "../src/ham.ts";
import type { MailReader } from "../src/reader.ts";

// pi provides pi-tui at run time; overlays only need these two here.
mock.module("@earendil-works/pi-tui", () => ({ matchesKey: (data: string, key: string) => data === key,
  visibleWidth: (text: string) => [...text.replace(/\x1b\[[0-9;]*m/g, "")].length }));
import type { Call, ClaimBundle, Inspection, NativeMessage, UrgentItem } from "../src/types.ts";

const SESSION = "/tmp/pi-session.jsonl";
const AGENT = { terminal_id: "term-b", agent_id: "agent-b", generation: 3, session_ref: SESSION, alias: "blue-owl" };
const THREAD_A = "00000000-0000-4000-8000-00000000000a";
const THREAD_B = "00000000-0000-4000-8000-00000000000b";
const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

function inspection(overrides: Partial<Inspection> = {}): Inspection {
  return { thresholds: { idle_minutes: 0, coalesce_seconds: 0, wakes_per_hour: 20, max_hop: 10 }, role: "worker",
    turn_state: "idle", wake_count: 0, pending_claims: [], has_action: false, coalesce_until: 0, urgent: [], inbox: [],
    queued_total: 0, ...overrides };
}

let claimSerial = 0;
function bundle(threads: string[], urgencies: (null | "amend" | "cancel")[] = threads.map(() => null), via = "wake"): ClaimBundle {
  const claim_id = `claim-${++claimSerial}`, marker = `HAM_CLAIM_${claim_id}_marker`;
  const content = marker + "\nHAM mail bundle " + claim_id;
  const message: NativeMessage = { customType: "ham_mailbox", content, display: true,
    details: { protocol: 1, claim_id, agent_id: AGENT.agent_id, generation: AGENT.generation, session_ref: SESSION, marker } };
  return { claim_id, agent_id: AGENT.agent_id, generation: AGENT.generation, session_ref: SESSION, marker,
    content_sha256: new Bun.CryptoHasher("sha256").update(content).digest("hex"), message, via,
    messages: threads.map((thread_id, index) => ({ message_id: `${claim_id}-m${index}`, thread_id, kind: "action",
      urgency: urgencies[index] })) };
}

class Harness {
  directory = mkdtempSync(path.join(os.tmpdir(), "ham-pi-mailbox-"));
  editor = "";
  idle = true;
  queuedInPi = false;
  mode = "tui";
  entries: { type: string; id: string; customType: string; content: string; details: unknown }[] = [];
  sent: { message: NativeMessage; options: unknown }[] = [];
  aborts = 0;
  notes: string[] = [];
  statuses: (string | undefined)[] = [];
  calls: { operation: string; data: Record<string, unknown> }[] = [];
  state = inspection();
  claims: ClaimBundle[] = [];
  environment: Record<string, string | undefined> = { HERDR_ENV: "1", HERDR_SOCKET_PATH: "/tmp/herdr.sock", HERDR_PANE_ID: "w1:p2",
    PI_MAILBOX_DIR: this.directory };
  /** Delays of every setTimeout the receiver asked for, and the terminal input listener it installed. */
  timeouts: number[] = [];
  type: (data: string) => void = () => undefined;
  clock = 1_000_000;
  timers: Timers = { setTimeout: (_callback, delay) => { this.timeouts.push(delay); return {}; }, clearTimeout: () => undefined,
    setInterval: () => ({}), clearInterval: () => undefined,
    now: () => this.clock };
  context: ExtensionContext;
  mailbox: PiMailbox;
  handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  overlays: unknown[] = [];

  constructor() {
    directories.push(this.directory);
    const owner = this;
    this.context = {
      get mode() { return owner.mode; }, hasUI: true, cwd: this.directory,
      sessionManager: { getSessionFile: () => SESSION, getBranch: () => [...this.entries], getEntries: () => [...this.entries] },
      isIdle: () => this.idle, hasPendingMessages: () => this.queuedInPi,
      abort: () => { this.aborts++; },
      ui: { setStatus: (_key: string, text: string | undefined) => { this.statuses.push(text); },
        notify: (message: string) => { this.notes.push(message); }, getEditorText: () => this.editor,
        onTerminalInput: (listener: (data: string) => void) => { this.type = listener; return () => undefined; },
        // Overlays are built at once and kept, so a test can look at what was opened.
        custom: async (factory: (tui: unknown, theme: unknown, keys: unknown, done: () => void) => unknown) => {
          let close!: () => void;
          const closed = new Promise<void>(done => { close = done; });
          this.overlays.push(await factory({ terminal: { columns: 120, rows: 40 }, requestRender: () => undefined }, {}, {}, () => close()));
          return closed;
        } },
    } as unknown as ExtensionContext;
    const pi = {
      sendMessage: (message: NativeMessage, options: unknown) => { this.sent.push({ message, options }); },
      on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => { this.handlers.set(name, handler); },
      registerCommand: () => undefined, registerShortcut: () => undefined,
    } as unknown as ExtensionAPI;
    const call: Call = async (operation, data) => {
      this.calls.push({ operation, data });
      if (operation === "register") return { ...this.state, agent: AGENT, bell_directory: this.directory, bell_name: "term-b" } as never;
      if (operation === "inspect") return this.state as never;
      if (operation === "claim") return (this.claims.shift() ?? { claim_id: null, reason: "empty" }) as never;
      if (operation === "applied") return { receipts: [] } as never;
      return { released: 1, uncertain: 0 } as never;
    };
    this.mailbox = new PiMailbox(pi, { name: "ham", client: "pi", call,
      eligible: env => env.HERDR_ENV === "1" && !!env.HERDR_SOCKET_PATH && !!env.HERDR_PANE_ID }, this.environment, this.timers);
  }
  operations() { return this.calls.map(call => call.operation); }
  claimCalls() { return this.calls.filter(call => call.operation === "claim").map(call => call.data); }
  journal(message: NativeMessage, id = "entry-" + this.entries.length) {
    this.entries.push({ type: "custom_message", id, customType: message.customType, content: message.content, details: message.details });
  }
  async start() { await this.mailbox.start(this.context); }
  /** The harness never runs timers; this marks the pending one as fired so the next schedule is visible. */
  fired() { Object.assign(this.mailbox, { timer: undefined, timerAt: Infinity }); this.timeouts.length = 0; }
  trace() {
    return readFileSync(path.join(this.directory, "trace", "pi-session.jsonl"), "utf8").trimEnd().split("\n")
      .map(line => JSON.parse(line) as Record<string, unknown>);
  }
  async kick() { await this.mailbox.kick(this.context); }
  /** Deliver an ordinary bundle on thread A and let the agent start working on it. */
  async workingOn(thread = THREAD_A) {
    this.state = inspection({ has_action: true, queued_total: 1 });
    this.claims.push(bundle([thread]));
    await this.kick();
    expect(this.sent.length).toBe(1);
    this.journal(this.sent[0].message);
    this.idle = false;
    this.mailbox.agentStart(this.context);
    this.state = inspection();
  }
}

function urgent(kind: "amend" | "cancel", thread = THREAD_A): UrgentItem {
  return { message_id: `${kind}-${thread}`, urgency: kind, target_message_id: "original-" + thread, thread_id: thread };
}

test("only the interactive root pi in Herdr registers; subagents and headless modes stay passive", async () => {
  for (const change of [(h: Harness) => { h.environment.PI_SUBAGENT_CHILD = "1"; }, (h: Harness) => { h.mode = "json"; },
    (h: Harness) => { delete h.environment.HERDR_ENV; }]) {
    const harness = new Harness();
    change(harness);
    await harness.start();
    await harness.kick();
    expect(harness.calls).toEqual([]);
  }
  const harness = new Harness();
  await harness.start();
  expect(harness.calls[0]).toEqual({ operation: "register", data: { session_ref: SESSION, client: "pi" } });
});

test("ordinary mail is processed at idle with an empty editor, then acknowledged from the journal", async () => {
  const harness = new Harness();
  await harness.start();
  harness.state = inspection({ has_action: true, queued_total: 2 });
  harness.editor = "half typed";
  await harness.kick();
  expect(harness.claimCalls()).toEqual([]);
  harness.editor = "";
  harness.claims.push(bundle([THREAD_A]));
  await harness.kick();
  expect(harness.claimCalls()).toEqual([{ terminal_id: "term-b", agent_id: "agent-b", generation: 3, wake: true }]);
  expect(harness.sent).toHaveLength(1);
  expect(harness.sent[0].options).toEqual({ deliverAs: "followUp", triggerTurn: true });
  expect(harness.mailbox.activeThreads.has(THREAD_A)).toBe(true);
  harness.journal(harness.sent[0].message, "accepted-1");
  await harness.mailbox.confirm(harness.context);
  const applied = harness.calls.find(call => call.operation === "applied");
  expect(applied?.data.entry_id).toBe("accepted-1");
  expect(harness.mailbox.pending.size).toBe(0);
});

test("ordinary mail waits while pi is busy, for HAM role/turn gates and never claims without has_action", async () => {
  const harness = new Harness();
  await harness.start();
  harness.state = inspection({ has_action: false, queued_total: 1 });
  await harness.kick();
  harness.state = inspection({ has_action: true, role: null });
  await harness.kick();
  harness.state = inspection({ has_action: true, turn_state: "working" });
  await harness.kick();
  harness.state = inspection({ has_action: true });
  harness.idle = false;
  await harness.kick();
  expect(harness.claimCalls()).toEqual([]);
});

test("a running turn hears about each queued action once; at idle the mail is delivered as before", async () => {
  const harness = new Harness();
  await harness.start();
  const item = (message_id: string, overrides = {}) => ({ message_id, thread_id: THREAD_A, kind: "action", urgency: null,
    target_message_id: null, sender: "alpha/fox", subject: "build broke", preview: "secret body", state: "queued", created_at: 1, hop: 0, ...overrides });
  const inbox = [item("m1"), item("f1", { kind: "fyi" }), item("u1", { urgency: "amend" }), item("h1", { hop: 11 }), item("d1", { state: "delivering" })];
  harness.state = inspection({ has_action: true, queued_total: 4, inbox });
  harness.idle = false;
  await harness.kick();
  expect(harness.sent).toEqual([]);  // Busy without a running turn, e.g. compaction.
  harness.mailbox.agentStart(harness.context);
  harness.mailbox.prompt(true, harness.context, "select");
  await harness.kick();
  expect(harness.sent).toEqual([]);
  harness.mailbox.prompt(false, harness.context, "select");
  await harness.kick(); await harness.kick();
  expect(harness.sent).toHaveLength(1);
  expect(harness.sent[0].options).toEqual({ deliverAs: "steer" });
  expect(harness.sent[0].message.customType as string).toBe("ham_notice");
  expect(harness.sent[0].message.content.split("\n").slice(1)).toEqual(['- m1 from alpha/fox: "build broke"']);
  expect(harness.sent[0].message.content).not.toContain("secret body");
  expect(harness.claimCalls()).toEqual([]);
  harness.idle = true; harness.mailbox.settled(harness.context);
  harness.claims.push(bundle([THREAD_A]));
  await harness.kick();
  expect(harness.sent).toHaveLength(2);
  expect(harness.sent[1].message.customType).toBe("ham_mailbox");
});

test("cancel aborts only the run working on the cancelled thread, even over a draft, then reports at idle", async () => {
  const harness = new Harness();
  await harness.start();
  await harness.workingOn(THREAD_A);
  harness.editor = "user draft";
  harness.state = inspection({ urgent: [urgent("cancel", THREAD_A)], queued_total: 1, has_action: true });
  await harness.kick();
  await harness.kick();
  expect(harness.aborts).toBe(1);
  expect(harness.notes.some(note => note.includes("cancelled"))).toBe(true);
  expect(harness.claimCalls()).toHaveLength(1);  // only the original wake claim
  // pi settles after the abort; the cancel is claimed and starts a reporting turn despite the draft.
  harness.idle = true;
  harness.mailbox.settled(harness.context);
  harness.claims.push(bundle([THREAD_A], ["cancel"], "urgent"));
  await harness.kick();
  expect(harness.claimCalls().at(-1)).toEqual({ terminal_id: "term-b", agent_id: "agent-b", generation: 3, urgent: ["cancel"] });
  expect(harness.sent).toHaveLength(2);
  expect(harness.sent[1].options).toEqual({ deliverAs: "followUp", triggerTurn: true });
  expect(harness.editor).toBe("user draft");
});

test("cancel for other work never interrupts the current run; it goes first at idle", async () => {
  const harness = new Harness();
  await harness.start();
  await harness.workingOn(THREAD_A);
  harness.state = inspection({ urgent: [urgent("cancel", THREAD_B)], queued_total: 2, has_action: true });
  await harness.kick();
  expect(harness.aborts).toBe(0);
  expect(harness.claimCalls()).toHaveLength(1);
  harness.idle = true;
  harness.mailbox.settled(harness.context);
  harness.claims.push(bundle([THREAD_B], ["cancel"], "urgent"));
  await harness.kick();
  expect(harness.claimCalls().at(-1)?.urgent).toEqual(["cancel"]);
});

test("amend steers into the run on the same thread, but never over a draft", async () => {
  const harness = new Harness();
  await harness.start();
  await harness.workingOn(THREAD_A);
  harness.state = inspection({ urgent: [urgent("amend", THREAD_A), urgent("amend", THREAD_B)], queued_total: 2 });
  harness.editor = "typing";
  await harness.kick();
  expect(harness.claimCalls()).toHaveLength(1);
  harness.editor = "";
  harness.claims.push(bundle([THREAD_A], ["amend"], "urgent"));
  await harness.kick();
  expect(harness.claimCalls().at(-1)).toEqual({ terminal_id: "term-b", agent_id: "agent-b", generation: 3,
    urgent: ["amend"], message_ids: [`amend-${THREAD_A}`] });
  expect(harness.sent.at(-1)?.options).toEqual({ deliverAs: "steer", triggerTurn: true });
  expect(harness.aborts).toBe(0);
});

test("amend for other work and amend at idle wait for an empty editor, then start a turn", async () => {
  const harness = new Harness();
  await harness.start();
  harness.state = inspection({ urgent: [urgent("amend", THREAD_B)], queued_total: 1, has_action: true });
  harness.editor = "draft";
  await harness.kick();
  expect(harness.claimCalls()).toEqual([]);
  harness.editor = "";
  harness.claims.push(bundle([THREAD_B], ["amend"], "urgent"));
  await harness.kick();
  expect(harness.claimCalls()).toEqual([{ terminal_id: "term-b", agent_id: "agent-b", generation: 3, urgent: ["amend"] }]);
  expect(harness.sent.at(-1)?.options).toEqual({ deliverAs: "followUp", triggerTurn: true });
});

test("a claim whose final gate changed is released not_applied instead of being injected", async () => {
  const harness = new Harness();
  await harness.start();
  harness.state = inspection({ urgent: [urgent("amend", THREAD_B)], queued_total: 1 });
  harness.claims.push(bundle([THREAD_B], ["amend"], "urgent"));
  const original = harness.calls.push.bind(harness.calls);
  harness.calls.push = (...items) => {
    const result = original(...items);
    if (items[0].operation === "claim") harness.editor = "typed during claim";
    return result;
  };
  await harness.kick();
  expect(harness.sent).toEqual([]);
  const release = harness.calls.find(call => call.operation === "release");
  expect(release?.data.disposition).toBe("not_applied");
});

test("a sent message that never reached the journal is released not_applied after the start grace", async () => {
  const harness = new Harness();
  await harness.start();
  harness.state = inspection({ has_action: true });
  harness.claims.push(bundle([THREAD_A]));
  await harness.kick();
  const pending = [...harness.mailbox.pending.values()][0];
  pending.sentAt = Date.now() - 10000;
  harness.state = inspection();
  await harness.kick();
  const release = harness.calls.find(call => call.operation === "release");
  expect(release?.data).toMatchObject({ claim_id: pending.claim_id, disposition: "not_applied" });
});

test("natural receipt attaches queued mail to a user prompt but not to its own custom runs", async () => {
  const harness = new Harness();
  await harness.start();
  harness.claims.push(bundle([THREAD_A]));
  expect(await harness.mailbox.natural({ messageType: "custom" }, harness.context)).toBeUndefined();
  const result = await harness.mailbox.natural({ messageType: "user", prompt: "hello" }, harness.context);
  expect(result?.message.customType).toBe("ham_mailbox");
  expect(harness.claimCalls().at(-1)?.wake).toBe(false);
  expect(harness.mailbox.activeThreads.has(THREAD_A)).toBe(true);
});

test("status text, journal matching and reply parsing", () => {
  expect(statusText(undefined, 0)).toBeUndefined();
  expect(statusText({ queued_total: 0, urgent: [] }, 0)).toBeUndefined();
  expect(statusText({ queued_total: 3, urgent: [urgent("cancel")] }, 1, "HAM")).toBe("HAM ✉ 3 !1 …");
  const claim = bundle([THREAD_A]);
  const entry = { type: "custom_message", id: "e1", customType: "ham_mailbox", content: claim.message.content, details: claim.message.details };
  expect(acceptedEntry([entry], claim)).toBe("e1");
  expect(acceptedEntry([{ ...entry, content: claim.message.content + "x" }], claim)).toBeUndefined();
  const parsed = parseReply("inspect", { ...inspection(), urgent: [urgent("amend")], inbox: undefined, queued_total: undefined });
  expect(parsed.urgent[0].urgency).toBe("amend");
  expect(parsed.inbox).toEqual([]);
  expect(() => parseReply("inspect", { ...inspection(), urgent: [{ ...urgent("amend"), urgency: "steer" }] })).toThrow();
  expect(parsed.capabilities).toBeUndefined();
  expect(parseReply("inspect", { ...inspection(), capabilities: ["pi_observed_idle"] }).capabilities).toEqual(["pi_observed_idle"]);
  expect(() => parseReply("inspect", { ...inspection(), capabilities: [1] })).toThrow();
});

test("/mail why explains each blocked wake gate, including a turn flag that never settled", async () => {
  const harness = new Harness();
  await harness.start();
  harness.state = inspection({ has_action: true, queued_total: 1, turn_state: "working",
    inbox: [{ message_id: "m1", thread_id: THREAD_A, kind: "action", urgency: null, target_message_id: null, sender: "h/a",
      subject: "", preview: "do it", state: "queued", created_at: 0 }] });
  let text = await harness.mailbox.explain(harness.context);
  expect(text).toContain("Queue: 1 queued (1 action, 0 urgent) · turn state working");
  expect(text).toContain("Now: waiting — HAM reports turn state 'working'");

  harness.state = { ...harness.state, turn_state: "idle" };
  harness.editor = "draft";
  text = await harness.mailbox.explain(harness.context);
  expect(text).toContain("waiting — the editor has a draft");
  harness.editor = "";

  // pi went idle but agent_settled never reached the receiver.
  harness.mailbox.agentStart(harness.context);
  text = await harness.mailbox.explain(harness.context);
  expect(text).toContain("receiver still thinks a turn is running");
  await harness.kick();
  expect(harness.claimCalls()).toEqual([]);
  expect(await harness.mailbox.explain(harness.context)).toMatch(/Last skipped: pi is idle, but the receiver still thinks a turn is running \(agent_settled never arrived\); it is dropped after 60s \(for \d+s\)/);

  harness.mailbox.settled(harness.context);
  expect(await harness.mailbox.explain(harness.context)).toContain("Now: ready; the next check claims and delivers the mail.");
});

test("/mail why reports an empty queue and a declined claim", async () => {
  const harness = new Harness();
  await harness.start();
  expect(await harness.mailbox.explain(harness.context)).toContain("Now: nothing is waiting.");
  harness.state = inspection({ has_action: true, queued_total: 1 });
  await harness.kick();  // no claim bundle queued in the harness: the backend declines
  expect(await harness.mailbox.explain(harness.context)).toContain("Last skipped: HAM declined the wake claim: empty");
});

test("persistent custom panels are not dialogs; a real dialog blocks until it closes or the editor submits", async () => {
  const harness = new Harness();
  await harness.start();
  harness.state = inspection({ has_action: true, queued_total: 1 });
  harness.mailbox.prompt(true, harness.context, "custom");   // quota / pi-team / mailbox board overlay
  harness.claims.push(bundle([THREAD_A]));
  await harness.kick();
  expect(harness.sent.length).toBe(1);

  const blocked = new Harness();
  await blocked.start();
  blocked.state = inspection({ has_action: true, queued_total: 1 });
  blocked.mailbox.prompt(true, blocked.context, "select");
  await blocked.kick();
  expect(blocked.claimCalls()).toEqual([]);
  expect(await blocked.mailbox.explain(blocked.context)).toContain("an extension dialog is open (1)");
  blocked.mailbox.input(blocked.context);                     // ui_prompt_end was lost, the editor submitted
  const text = await blocked.mailbox.explain(blocked.context);
  expect(text).toContain("dialogs 0");
  expect(text).toMatch(/Recovered: dropped a stuck dialog count \(the editor submitted a prompt\) 0s ago/);
});

test("a turn flag that outlives the turn is dropped after pi stays idle for STALE_TURN_MS", async () => {
  const harness = new Harness();
  await harness.start();
  harness.state = inspection({ has_action: true, queued_total: 1 });
  harness.mailbox.agentStart(harness.context);   // agent_settled never arrives; pi is idle
  harness.claims.push(bundle([THREAD_A]));
  await harness.kick();
  expect(harness.sent.length).toBe(0);
  harness.clock += STALE_TURN_MS - 1;
  await harness.kick();
  expect(harness.sent.length).toBe(0);
  harness.clock += 1;
  await harness.kick();   // drops the flag
  await harness.kick();
  expect(harness.sent.length).toBe(1);
  expect(await harness.mailbox.explain(harness.context)).toContain("Recovered: dropped a stuck turn running flag");

  // Not while pi itself is busy or still has queued messages.
  const busy = new Harness();
  await busy.start();
  busy.state = inspection({ has_action: true, queued_total: 1 });
  busy.mailbox.agentStart(busy.context);
  busy.queuedInPi = true;
  await busy.kick();
  busy.clock += STALE_TURN_MS * 5;
  await busy.kick();
  expect(await busy.mailbox.explain(busy.context)).toContain("turn running yes");
});

test("only typing and paste count as input; mouse, focus and terminal replies do not", () => {
  for (const data of ["a", "한", "\r", "\x1b[A", "\x1b[109;6u", "\x1b[200~paste\x1b[201~", "\x1b",
    "\x1b[97;1:1u", "\x1b[97;1:2u", "\x1b[97;5u", "\x1b[1;5A", "\x1b[3~"]) expect(isTyping(data)).toBe(true);
  // A key release follows a press that was already counted where it was typed. One that arrives
  // alone belongs to a shortcut another program handled (switching to this pane, for instance).
  for (const data of ["\x1b[97;1:3u", "\x1b[97:65;2:3u", "\x1b[13;1:3u", "\x1b[97;1:3;97u", "\x1b[1;1:3A", "\x1b[3;1:3~",
    "\x1b[57441;2:3u"]) expect(isTyping(data)).toBe(false);
  for (const data of ["\x1b[I", "\x1b[O", "\x1b[<0;10;5M", "\x1b[<32;11;5M\x1b[<0;11;5m", "\x1b[<64;3;3M", "\x1b[M !!",
    "\x1b[12;40R", "\x1b[?62;22c", "\x1b[>1;10;0c", "\x1b[?1u", "\x1b]11;rgb:0000/0000/0000\x07", "\x1bP>|kitty\x1b\\", ""])
    expect(isTyping(data)).toBe(false);
});

test("with pi_observed_idle the wake claim carries pi's idle observation and ignores Herdr's turn state", async () => {
  const harness = new Harness();
  await harness.start();
  harness.state = inspection({ has_action: true, queued_total: 1, turn_state: "working", capabilities: ["pi_observed_idle"] });
  harness.claims.push({ ...bundle([THREAD_A]), idle_source: "pi_observed_idle" });
  await harness.kick();
  expect(harness.claimCalls()).toEqual([{ ...harness.claimCalls()[0], wake: true, observed_idle: true, observed_at: harness.clock / 1000 }]);
  expect(harness.sent.length).toBe(1);
  expect(await harness.mailbox.explain(harness.context)).toContain("last wake admitted by pi_observed_idle");

  // Without the capability (older HAM, local backend) nothing extra is sent and turn_state still gates.
  const old = new Harness();
  await old.start();
  old.state = inspection({ has_action: true, queued_total: 1, turn_state: "working" });
  await old.kick();
  expect(old.claimCalls()).toEqual([]);
  old.state = { ...old.state, turn_state: "idle" };
  await old.kick();
  expect(old.claimCalls()[0]).not.toHaveProperty("observed_idle");
});

test("a stale observation is retried instead of falling back", async () => {
  const harness = new Harness();
  await harness.start();
  harness.state = inspection({ has_action: true, queued_total: 1, capabilities: ["pi_observed_idle"] });
  harness.claims.push({ claim_id: null, reason: "observed_stale" } as never);
  await harness.kick();
  expect(harness.sent.length).toBe(0);
  expect(await harness.mailbox.explain(harness.context)).toContain("Last skipped: HAM declined the wake claim: observed_stale");
});

test("the trace records why mail waited, how long, and how it was finally delivered", async () => {
  const harness = new Harness();
  await harness.start();
  await harness.kick();                                   // nothing queued: nothing worth recording
  expect(harness.trace().map(line => line.event)).toEqual(["start", "registered"]);

  harness.state = inspection({ has_action: true, queued_total: 1 });
  harness.editor = "half-written prompt";
  await harness.kick();
  await harness.kick();                                   // same reason: not repeated
  let lines = harness.trace();
  expect(lines.at(-1)).toMatchObject({ event: "wait", key: "draft", queued: 1, editor: 19, pi_idle: true });
  expect(lines.filter(line => line.event === "wait").length).toBe(1);
  expect(JSON.stringify(lines)).not.toContain("half-written");

  harness.type("x"); harness.type("\x1b[A");
  harness.clock += TRACE_HEARTBEAT_MS;
  await harness.kick();                                   // still waiting ten minutes later
  expect(harness.trace().at(-1)).toMatchObject({ event: "still", key: "draft", inputs: 2, last_input: "\\u001b[A" });

  // The user finally submits a prompt and the mail rides along.
  harness.claims.push({ ...bundle([THREAD_A]), via: "before_agent_start" });
  harness.mailbox.input(harness.context);
  const natural = await harness.mailbox.natural({ prompt: "go" }, harness.context);
  expect(natural?.message.customType).toBe("ham_mailbox");
  harness.journal(natural!.message);
  harness.editor = "";
  harness.state = inspection();
  await harness.kick();
  lines = harness.trace();
  expect(lines.slice(-4).map(line => [line.event, line.as ?? line.via ?? ""])).toEqual(
    [["claimed", "before_agent_start"], ["sent", "prompt"], ["applied", ""], ["empty", ""]]);
  const text = await harness.mailbox.explain(harness.context);
  expect(text).toContain("Trace: " + path.join(harness.directory, "trace", "pi-session.jsonl"));
  expect(text).toMatch(/\d\d:\d\d:\d\d wait draft/);
});

test("the trace records wake deliveries, declined claims and self-recoveries", async () => {
  const harness = new Harness();
  await harness.start();
  harness.state = inspection({ has_action: true, queued_total: 1 });
  await harness.kick();                                   // backend declines: no claim bundle queued
  await harness.kick();
  expect(harness.trace().filter(line => line.key === "declined:empty").length).toBe(1);
  harness.claims.push({ ...bundle([THREAD_A]), via: "wake" });
  await harness.kick();
  expect(harness.trace().slice(-2)).toMatchObject([{ event: "claimed", via: "wake", messages: 1 }, { event: "sent", as: "turn" }]);

  harness.mailbox.prompt(true, harness.context, "select");
  harness.mailbox.input(harness.context);
  expect(harness.trace().at(-1)).toMatchObject({ event: "recovered", what: "dialog count (the editor submitted a prompt)" });
});

test("typing does not probe the backend unless urgent mail is waiting behind the editor", async () => {
  const harness = new Harness();
  await harness.start();
  await harness.kick();
  harness.fired();
  const calls = harness.calls.length;
  for (const key of "hello") harness.type(key);
  expect(harness.timeouts).toEqual([]);                   // no timer, so no inspect per keystroke
  expect(harness.calls.length).toBe(calls);

  // Ordinary mail arrives while the user types: the bell-driven check sets one timer for the quiet deadline.
  harness.state = inspection({ has_action: true, queued_total: 1, thresholds: { ...harness.state.thresholds, idle_minutes: 3 } });
  await harness.kick();
  expect(harness.timeouts.length).toBe(1);
  expect(harness.timeouts[0]).toBeGreaterThan(170000);
  harness.fired();
  harness.type("a");
  expect(harness.timeouts).toEqual([]);

  // An amend held behind a draft is rechecked as the editor changes.
  harness.state = { ...harness.state, urgent: [urgent("amend")] };
  await harness.kick();
  harness.fired();
  harness.type("\x7f");
  expect(harness.timeouts).toEqual([1000]);
});

test("trace files stay bounded and never keep what was typed", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "pi-mailbox-trace-"));
  directories.push(directory);
  const trace = new Trace(directory, "/s/one.jsonl", () => 0);
  for (let index = 0; index < 4000; index++) trace.write("wait", { key: "draft", text: "x".repeat(80), index });
  const text = readFileSync(trace.file, "utf8");
  expect(text.length).toBeLessThanOrEqual(TRACE_LIMIT);
  expect(text.length).toBeGreaterThan(TRACE_LIMIT / 2 - 200);
  expect(trace.tail(2).map(line => line.index)).toEqual([3998, 3999]);
  expect(JSON.parse(text.slice(0, text.indexOf("\n"))).event).toBe("wait");   // cut at a line boundary

  // Old sessions' files are removed when a receiver starts.
  writeFileSync(path.join(directory, "trace", "old.jsonl"), "{}\n");
  new Trace(directory, "/s/two.jsonl", () => Date.now() + 15 * 86400000);
  expect(() => readFileSync(path.join(directory, "trace", "old.jsonl"))).toThrow();

  expect([inputKind("a"), inputKind("한"), inputKind("\r"), inputKind("pasted text"), inputKind("\x1b[200~secret\x1b[201~"),
    inputKind("\x1b[97;5u"), inputKind("\x1b[3~"), inputKind("\x1b[A"), inputKind("\x1b[?2026;2$y"), inputKind("\x1bx")])
    .toEqual(["text", "text", "control", "text", "paste", "csi-u", "csi-~", "\\u001b[A", "\\u001b[?2026;2$y", "escape(2)"]);
});

test("a pi process that has seen no input is woken at once; after /reload or typing the quiet time applies", async () => {
  const waiting = () => inspection({ has_action: true, queued_total: 1, thresholds: { idle_minutes: 3, coalesce_seconds: 0, wakes_per_hour: 20, max_hop: 10 } });
  // Started a moment ago, nobody typed: the mail that was waiting starts a turn right away.
  const fresh = new Harness();
  await fresh.mailbox.start(fresh.context, "startup");
  fresh.state = waiting();
  fresh.claims.push(bundle([THREAD_A]));
  await fresh.kick();
  expect(fresh.sent.length).toBe(1);
  expect(fresh.claimCalls()[0]).toMatchObject({ wake: true });
  const claimed = fresh.trace().find(line => line.event === "claimed")!;
  expect(claimed).toMatchObject({ via: "wake", inputs: 0 });
  expect(claimed.quiet_s).toBeUndefined();                // "no input yet", not "typed long ago"
  expect(fresh.trace()[0]).toMatchObject({ event: "start", reason: "startup" });

  // The same process once the user typed: the usual quiet time.
  const typed = new Harness();
  await typed.mailbox.start(typed.context, "startup");
  typed.fired();
  typed.type("h");
  typed.state = waiting();
  await typed.kick();
  expect(typed.sent).toEqual([]);
  expect(typed.timeouts[0]).toBeGreaterThan(170000);
  expect(typed.trace().at(-1)).toMatchObject({ event: "wait", key: "input-quiet", inputs: 1, last_input: "text" });

  // /reload, /new, /resume and /fork were just typed by the user.
  for (const reason of ["reload", "new", "resume", "fork"]) {
    const harness = new Harness();
    await harness.mailbox.start(harness.context, reason);
    harness.fired();
    harness.state = waiting();
    await harness.kick();
    expect(harness.sent).toEqual([]);
    expect(harness.timeouts[0]).toBeGreaterThan(170000);
  }
});

test("the trace shows the typing that moved a wake further away, and what was typed before a delivery", async () => {
  const harness = new Harness();
  await harness.start();
  harness.state = inspection({ has_action: true, queued_total: 1, thresholds: { idle_minutes: 3, coalesce_seconds: 0, wakes_per_hour: 20, max_hop: 10 } });
  await harness.kick();
  expect(harness.trace().at(-1)).toMatchObject({ event: "wait", key: "input-quiet", inputs: 0 });
  const lines = harness.trace().length;

  harness.clock += TRACE_INPUT_MS;
  await harness.kick();                                   // the deadline came with nothing typed: nothing new to say
  expect(harness.trace().length).toBe(lines);

  harness.type("\x1b");                                   // Esc leaves no draft but restarts the quiet time
  harness.type("\x1b[97;1:3u");                           // a stray key release does not
  await harness.kick();
  expect(harness.trace().at(-1)).toMatchObject({ event: "still", key: "input-quiet", inputs: 1, last_input: "escape(1)" });
  harness.type("\r");
  await harness.kick();                                   // not once per recheck while the user keeps typing
  expect(harness.trace().length).toBe(lines + 1);

  harness.claims.push({ ...bundle([THREAD_A]), via: "before_agent_start" });
  harness.mailbox.input(harness.context);
  await harness.mailbox.natural({ prompt: "." } as never, harness.context);
  expect(harness.trace().find(line => line.event === "claimed")).toMatchObject({ via: "before_agent_start", inputs: 1, last_input: "control" });
});

test("mail behind a draft nobody touches is rechecked slowly, not every second", async () => {
  const harness = new Harness();
  await harness.start();
  harness.fired();
  harness.state = inspection({ has_action: true, queued_total: 1 });     // idle_minutes 0: the quiet time has passed
  harness.editor = "draft";
  await harness.kick();
  expect(harness.timeouts).toEqual([DRAFT_RECHECK_MS]);
});

test("the history is fetched for this session on request, shown through the snapshot, and its failure is said", async () => {
  const harness = new Harness();
  await harness.start();
  const record = (id: string) => ({ message_id: id, thread_id: id, kind: "action", urgency: null, subject: "", sender: "host/a", recipient: "host/b",
    direction: "in" as const, state: "handled", via: "wake", reply_to: null, created_at: 1, delivered_at: 2, handled_at: 3, body: "text" });
  const asked: unknown[] = [];
  let fail = false;
  Object.assign(Reflect.get(harness.mailbox, "backend"), {
    history: async (agent: unknown, cwd: string) => { asked.push([agent, cwd]); if (fail) throw new Error("mailbox: cli_timeout: late\x07"); return [record("m-2"), record("m-1")]; } });
  expect(harness.mailbox.snapshot().history).toBeUndefined();
  const calls = harness.operations().length;
  await harness.mailbox.loadHistory(harness.context);
  expect(asked).toEqual([[AGENT, harness.directory]]);
  expect(harness.mailbox.snapshot()).toMatchObject({ history: [{ message_id: "m-2" }, { message_id: "m-1" }], historyLoading: false });
  // Viewing never claims, acknowledges or releases anything.
  expect(harness.operations().slice(calls).filter(operation => operation !== "register")).toEqual([]);

  fail = true;
  await harness.mailbox.loadHistory(harness.context);
  const failed = harness.mailbox.snapshot();
  expect(failed.historyError).toBe("mailbox: cli_timeout: late ");
  expect(failed.history?.length).toBe(2);                 // what was shown stays until a fetch succeeds

  // /mail read with an ID nobody has: the history is consulted, then the user is told.
  fail = false;
  harness.notes.length = 0;
  await harness.mailbox.read(harness.context, "zzzz");
  expect(harness.notes).toEqual(["No mail in this session's mailbox matches zzzz."]);
  harness.mode = "json";
  await harness.mailbox.read(harness.context, "m-1");
  expect(harness.notes.at(-1)).toBe("The mail browser needs interactive mode.");
});

test("/mail read opens the browser: by ID in the full view, else on the waiting mail, else on the history", async () => {
  const harness = new Harness();
  await harness.start();
  const record = (id: string) => ({ message_id: id, thread_id: id, kind: "action", urgency: null, subject: "", sender: "host/a", recipient: "host/b",
    direction: "in" as const, state: "handled", via: "wake", reply_to: null, created_at: 1, delivered_at: 2, handled_at: 3, body: "text" });
  let fetches = 0, release: () => void = () => undefined, hold = false;
  Object.assign(Reflect.get(harness.mailbox, "backend"), { history: async () => {
    fetches++;
    if (hold) await new Promise<void>(done => { release = done; });
    return [record("hist-2"), record("hist-1")];
  } });
  const waiting = (id: string, urgency: "amend" | null = null) => ({ message_id: id, thread_id: id, kind: "action", urgency,
    target_message_id: urgency ? "target-1" : null, sender: "host/a", subject: "s", preview: "p", state: "queued", created_at: urgency ? 5 : 9 });
  Object.assign(harness.mailbox, { state: inspection({ queued_total: 2, has_action: true, inbox: [waiting("wait-1"), waiting("wait-2", "amend")] }) });
  const where = (reference: string) => harness.mailbox.locate(harness.context, reference);
  expect(await where("wait-1")).toEqual({ tab: "inbox", id: "wait-1" });
  expect(fetches).toBe(0);                                              // waiting mail needs no history
  expect(await where("hist-1")).toEqual({ tab: "history", id: "hist-1" });
  expect(await where("nope")).toBeUndefined();

  const opened = async (reference?: string) => {
    const before = harness.overlays.length, notes = harness.notes.length;
    await harness.mailbox.read(harness.context, reference);
    for (let tries = 0; tries < 50 && harness.overlays.length === before; tries++) await new Promise(done => setTimeout(done, 1));
    const reader = harness.overlays.at(-1) as MailReader;
    expect(harness.notes.slice(notes)).toEqual([]);
    reader.render(100);                                                 // the choice settles on the first frame
    return reader.selection();
  };
  expect(await opened()).toEqual({ tab: "inbox", id: "wait-2", full: false });         // the panel's order: the amend first
  expect(await opened("inbox")).toEqual({ tab: "inbox", id: "wait-2", full: false });
  expect(await opened("wait-1")).toEqual({ tab: "inbox", id: "wait-1", full: true });
  expect(await opened("hist-1")).toEqual({ tab: "history", id: "hist-1", full: true });
  expect(await opened("history")).toEqual({ tab: "history", id: "hist-2", full: false });
  expect((harness.overlays.at(-2) as MailReader).render(100).join("\n")).toContain("hist-1");

  // Nothing waiting: the history, newest first.
  Object.assign(harness.mailbox, { state: inspection() });
  expect(await opened()).toEqual({ tab: "history", id: "hist-2", full: false });

  // A load that is already running is joined instead of searching a list that is not there yet.
  Object.assign(harness.mailbox, { history: undefined, historyAt: 0 });
  hold = true; fetches = 0;
  const running = harness.mailbox.loadHistory(harness.context);
  const asked = where("hist-1");
  await new Promise(done => setTimeout(done, 0));
  expect(harness.mailbox.snapshot().historyLoading).toBe(true);
  release();
  await running;
  expect(await asked).toEqual({ tab: "history", id: "hist-1" });
  expect(fetches).toBe(1);

  // A load that finishes after the session stopped leaves nothing behind.
  hold = true;
  Object.assign(harness.mailbox, { historyAt: 0 });
  const late = harness.mailbox.loadHistory(harness.context);
  await new Promise(done => setTimeout(done, 0));
  await harness.mailbox.shutdown(harness.context);
  release();
  await late;
  expect(harness.mailbox.snapshot().history).toBeUndefined();
});
