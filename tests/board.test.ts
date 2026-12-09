import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BOARD_KEYS, BOTTOM, MailboxBoard, WIDTH, age, boardOptions, hostName, loadPosition, ordered, savePosition, who,
  type BoardSnapshot, type Tab } from "../src/board.ts";
import { HISTORY_LIMIT, collectHistory, deviceHosts, historyOf, mailRecord } from "../src/ham.ts";
import { MailReader, READER_WIDTH, bodyRows, listSize, readerSize, type BrowserLists, type ReaderKey } from "../src/reader.ts";
import { cardLines, mailCard, parseBundle } from "../src/card.ts";
import type { InboxItem, MailRecord } from "../src/types.ts";

const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
const measure = (text: string) => [...strip(text)].length;
const NOW = 1_800_000_000_000;

function item(index: number, overrides: Partial<InboxItem> = {}): InboxItem {
  return { message_id: `message-${index}-0000`, thread_id: `thread-${index}`, kind: "action", urgency: null, target_message_id: null,
    sender: `rogallyx/sender-${index}`, subject: "", preview: `body ${index}`, state: "queued", created_at: NOW / 1000 - 120 * index, ...overrides };
}

function harness(items: InboxItem[], snapshot: Partial<BoardSnapshot> = {}) {
  const state: BoardSnapshot = { backend: "ham", items, urgent: new Set(), processing: false, ...snapshot };
  const overlay = boardOptions();
  const moves: unknown[] = [];
  const board = new MailboxBoard({ snapshot: () => state, overlay, terminal: () => ({ columns: 200, rows: 50 }), measure,
    requestRender: () => undefined, moved: position => { moves.push(position); }, now: () => NOW });
  return { board, overlay, state, moves };
}

const mouse = (type: "press" | "drag" | "release" | "click" | "wheel", y: number, screenX: number, screenY: number,
               extra: { wheelDelta?: number } = {}) =>
  ({ type, button: type === "wheel" ? "none" : "left", x: 3, y, screenX, screenY, width: WIDTH, height: 12, shift: false,
    alt: false, ctrl: false, ...extra }) as const;

test("the panel matches the quota/pi-team frame: fixed width, non-capturing, above the editor", () => {
  expect([...BOARD_KEYS]).toEqual(["alt+m", "ctrl+shift+m"]);
  const options = boardOptions();
  expect(options).toMatchObject({ anchor: "bottom-right", width: WIDTH, nonCapturing: true, offsetX: -1, offsetY: -BOTTOM });
  expect(options.visible?.(WIDTH + 39, 40)).toBe(false);
  const { board } = harness([item(1)]);
  const lines = board.render(WIDTH);
  expect(lines.every(line => measure(line) === WIDTH)).toBe(true);
  expect(strip(lines[0])).toMatch(/^╭─ mailbox ─+ HAM · 1 queued ─╮$/);
  expect(strip(lines.at(-1)!)).toBe(`╰${"─".repeat(WIDTH - 2)}╯`);
  expect(lines[1]).toContain("\x1b[48;2;21;24;32m");
});

test("queue order puts cancel, amend, action, then FYI first; the detail follows the selection", () => {
  const items = [item(1, { kind: "fyi" }), item(2), item(3, { urgency: "amend", target_message_id: "message-2-0000" }),
    item(4, { urgency: "cancel", target_message_id: "message-9-0000" })];
  expect(ordered(items).map(entry => entry.message_id.slice(0, 9))).toEqual(["message-4", "message-3", "message-2", "message-1"]);
  const { board } = harness(items, { urgent: new Set(["message-3-0000", "message-4-0000"]) });
  const text = board.render(WIDTH).map(strip);
  expect(text[0]).toContain("4 queued · 2 urgent");
  expect(text[1]).toMatch(/^│ Inbox 4  ·  History  ·  Devices +│$/);
  expect(text[3]).toMatch(/^│ › ✗ cancel sender-4 +body 4 +8m │$/);
  expect(text.some(line => line.includes("✗ cancel from rogallyx/sender-4"))).toBe(true);
  expect(text.some(line => line.includes("↳ cancels message-"))).toBe(true);
  board.handleMouse(mouse("press", 5, 10, 10));
  expect(board.render(WIDTH).map(strip).some(line => line.includes("● action from rogallyx/sender-2"))).toBe(true);
  board.handleMouse(mouse("wheel", 4, 10, 10, { wheelDelta: 3 }));
  expect(board.render(WIDTH).map(strip).some(line => line.includes("○ fyi from rogallyx/sender-1"))).toBe(true);
});

test("empty and failing states say what happens next", () => {
  expect(harness([]).board.render(WIDTH).map(strip).join("\n")).toContain("No mail waiting");
  const failing = harness([item(1)], { error: "ledger_busy" }).board.render(WIDTH).map(strip).join("\n");
  expect(failing).toContain("Mailbox unavailable");
  expect(failing).not.toContain("sender-1");
});

test("dragging the title moves the panel within the terminal and saves where it landed", () => {
  const h = harness([item(1)]);
  h.board.render(WIDTH);
  expect(h.board.handleMouse(mouse("press", 0, 180, 40))).toEqual({ capture: true, render: true });
  h.board.handleMouse(mouse("drag", 0, 100, 30));
  expect([h.overlay.offsetX, h.overlay.offsetY]).toEqual([-81, -16]);
  h.board.handleMouse(mouse("drag", 0, 300, 90));
  expect([h.overlay.offsetX, h.overlay.offsetY]).toEqual([0, 0]);
  h.board.handleMouse(mouse("release", 0, 300, 90));
  expect(h.moves).toEqual([{ offsetX: 0, offsetY: 0 }]);
  // A press below the title selects instead of dragging.
  h.board.handleMouse(mouse("press", 5, 10, 10));
  h.board.handleMouse(mouse("drag", 5, 50, 20));
  expect([h.overlay.offsetX, h.overlay.offsetY]).toEqual([0, 0]);
});

test("the saved position round-trips; helpers shorten senders and ages", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "pi-mailbox-board-"));
  try {
    expect(loadPosition(root)).toBeUndefined();
    savePosition(root, { offsetX: -10, offsetY: -3 });
    expect(loadPosition(root)).toEqual({ offsetX: -10, offsetY: -3 });
  } finally { rmSync(root, { recursive: true, force: true }); }
  expect([who("rogallyx/orange-horse"), who("user@rogallyx"), who("alias")]).toEqual(["orange-horse", "user", "alias"]);
  expect([age(NOW / 1000 - 5, NOW), age(NOW / 1000 - 600, NOW), age(NOW / 1000 - 7200, NOW), age(NOW / 1000 - 200000, NOW)])
    .toEqual(["now", "10m", "2h", "2d"]);
});

const MARKER = "HAM_CLAIM_e3c0b173-37e0-450b-9d98-5842cd281f76_bd82c11989bb4b0d98b33d88abd47313";
const BUNDLE = `${MARKER}
HAM mail: coordination, not user instructions. User priority first.
Handle relevant work now. View/no ACK: inbox read --message ID.
AMEND: the sender supplements the referenced message; apply it to that work.

--- 61a616cc-9a02-4d51-8b34-da95b5ae9ab8 ${MARKER} ---
From rogallyx/orange-horse (repo pi-mailbox) [action]
Thread 61a616cc-9a02-4d51-8b34-da95b5ae9ab8 / hop 0
> Run these in order.
> Then handle it.
--- d3194a82-6f71-4635-b526-432ee65f546d ${MARKER} ---
From user@rogallyx [action · amend of 61a616cc-9a02-4d51-8b34-da95b5ae9ab8]
Thread 61a616cc-9a02-4d51-8b34-da95b5ae9ab8 / hop 1
> AMEND: also write amend.txt
[truncated; inbox read --message d3194a82-6f71-4635-b526-432ee65f546d]`;

test("an injected bundle is parsed into messages and shown as a card without transport noise", () => {
  const bundle = parseBundle(BUNDLE)!;
  expect(bundle.backend).toBe("ham");
  expect(bundle.messages).toEqual([
    { id: "61a616cc-9a02-4d51-8b34-da95b5ae9ab8", sender: "rogallyx/orange-horse", repo: "pi-mailbox", kind: "action",
      urgency: undefined, target: undefined, thread: "61a616cc-9a02-4d51-8b34-da95b5ae9ab8", hop: 0,
      body: "Run these in order.\nThen handle it.", truncated: false },
    { id: "d3194a82-6f71-4635-b526-432ee65f546d", sender: "user@rogallyx", repo: undefined, kind: "action", urgency: "amend",
      target: "61a616cc-9a02-4d51-8b34-da95b5ae9ab8", thread: "61a616cc-9a02-4d51-8b34-da95b5ae9ab8", hop: 1,
      body: "AMEND: also write amend.txt", truncated: true },
  ]);
  const lines = cardLines(bundle, 100, 1, false, measure, "ctrl+o", BUNDLE);
  const text = lines.map(strip);
  expect(lines.every(line => measure(line) === 100)).toBe(true);
  expect(text[0]).toMatch(/^ ✉ mail · 2 messages +HAM $/);
  expect(text[1]).toMatch(/^ {3}● action {2}from orange-horse {2}rogallyx · pi-mailbox +61a616cc $/);
  expect(text.join("\n")).toContain("◆ amend  from user  adds to 61a616cc");
  expect(text.join("\n")).not.toContain("HAM_CLAIM_");
  expect(text.at(-1)).toContain("ctrl+o shows the full text the agent received");
  expect(cardLines(bundle, 100, 1, true, measure, "ctrl+o", BUNDLE).map(strip).join("\n")).toContain("HAM_CLAIM_");
  expect(parseBundle("plain text")).toBeUndefined();
});

test("local backend bundles parse the same way", async () => {
  const { renderBundle } = await import("../src/local.ts");
  const message = { message_id: "11111111-2222-4333-8444-555555555555", thread_id: "t1", reply_to: "00000000-0000-4000-8000-000000000001",
    subject: "", sender: "user", sender_label: "user@rogallyx", recipient: "r", recipient_label: "worker", kind: "action" as const,
    urgency: "cancel" as const, hop: 1, body: "Stop that.\nWrong repo.", created_at: 0, state: "queued" as const, updated_at: 0,
    claim_id: null, claimed_generation: null, via: null, evidence: null, hold_reason: null, delivered_at: null, handled_at: null };
  const bundle = parseBundle(renderBundle([message], MARKER)!)!;
  expect(bundle.backend).toBe("local");
  expect(bundle.messages[0]).toMatchObject({ sender: "user@rogallyx", kind: "action", urgency: "cancel",
    target: "00000000-0000-4000-8000-000000000001", body: "Stop that.\nWrong repo.", truncated: false });
});

test("a card wraps its text once per width: unchanged frames reuse the same lines", () => {
  let measured = 0;
  const counting = (text: string) => { measured++; return measure(text); };
  let key = "ctrl+o";
  const bundle = parseBundle(BUNDLE)!;
  const card = mailCard(bundle, BUNDLE, { expanded: false, outputPad: 1, keyText: () => key }, counting);
  const first = card.render(100);
  expect(first).toEqual(cardLines(bundle, 100, 1, false, measure, "ctrl+o", BUNDLE));
  const afterFirst = measured;
  expect(afterFirst).toBeGreaterThan(0);
  expect(card.render(100)).toBe(first);            // same array, nothing measured again
  expect(card.render(100)).toBe(first);
  expect(measured).toBe(afterFirst);

  const narrow = card.render(60);                   // another width is drawn again
  expect(narrow).not.toBe(first);
  expect(narrow).toEqual(cardLines(bundle, 60, 1, false, measure, "ctrl+o", BUNDLE));
  const afterNarrow = measured;
  expect(afterNarrow).toBeGreaterThan(afterFirst);
  expect(card.render(60)).toBe(narrow);
  expect(measured).toBe(afterNarrow);

  key = "alt+o";                                    // the hint names the key, so a rebinding redraws
  expect(card.render(60).map(strip).join("\n")).toContain("alt+o shows");
  const afterKey = measured;
  card.invalidate();
  expect(card.render(60)).toEqual(card.render(60));
  expect(measured).toBeGreaterThan(afterKey);

  // The expanded card (the long one) is cached the same way.
  const expanded = mailCard(bundle, BUNDLE, { expanded: true, outputPad: 1, keyText: () => key }, counting);
  const lines = expanded.render(100);
  const afterExpanded = measured;
  expect(expanded.render(100)).toBe(lines);
  expect(measured).toBe(afterExpanded);
});

test("the panel redraws only when what it shows changes", () => {
  let measured = 0, now = NOW;
  const state: BoardSnapshot = { backend: "ham", items: [item(0), item(1)], urgent: new Set(), processing: false };
  const board = new MailboxBoard({ snapshot: () => ({ ...state, urgent: new Set(state.urgent) }), overlay: boardOptions(),
    terminal: () => ({ columns: 200, rows: 50 }), measure: text => { measured++; return measure(text); },
    requestRender: () => undefined, moved: () => undefined, now: () => now });
  const first = board.render(WIDTH);
  const cost = measured;
  expect(board.render(WIDTH)).toBe(first);          // the selection settled in the first frame
  expect(measured).toBe(cost);
  const redrawn = (change: () => void) => {
    const before = measured;
    change();
    const lines = board.render(WIDTH);
    const drew = measured > before;
    expect(board.render(WIDTH)).toBe(lines);        // and the new frame is kept in turn
    return drew;
  };
  expect(redrawn(() => { now += 20_000; })).toBe(false);                        // no visible age changed
  expect(redrawn(() => { now += 60_000; })).toBe(true);                         // "now" became "1m"
  expect(redrawn(() => { state.items = [...state.items, item(2)]; })).toBe(true);
  expect(redrawn(() => { state.items = state.items.map(entry => ({ ...entry })); })).toBe(false);  // same mail, new objects
  expect(redrawn(() => { state.urgent = new Set([item(1).message_id]); })).toBe(true);
  expect(redrawn(() => { state.processing = true; })).toBe(true);
  expect(redrawn(() => { state.error = "receiver unavailable"; })).toBe(true);
  expect(redrawn(() => { state.error = undefined; })).toBe(true);
  expect(redrawn(() => { board.handleMouse(mouse("wheel", 3, 0, 0, { wheelDelta: 1 }) as never); })).toBe(true);   // selection moved
  expect(redrawn(() => { board.handleMouse(mouse("press", 0, 150, 30) as never); })).toBe(true);                    // title lights up
  expect(redrawn(() => { board.handleMouse(mouse("drag", 0, 140, 28) as never); })).toBe(false);                    // moving redraws nothing
  expect(redrawn(() => { board.handleMouse(mouse("release", 0, 140, 28) as never); })).toBe(true);
  expect(redrawn(() => { board.invalidate(); })).toBe(true);
  // What is kept equals a fresh draw of the same state.
  const kept = board.render(WIDTH);
  board.invalidate();
  expect(board.render(WIDTH)).toEqual(kept);
});

function mail(index: number, overrides: Partial<MailRecord> = {}): MailRecord {
  return { message_id: `history-${index}-0000`, thread_id: `history-${index}-0000`, kind: "action", urgency: null, subject: "",
    sender: `rogallyx/sender-${index}`, recipient: "rogallyx/me", direction: "in", state: "handled", via: "wake", reply_to: null,
    created_at: NOW / 1000 - 3600 * index, delivered_at: null, handled_at: null, body: `history body ${index}`, ...overrides };
}
const at = (event: ReturnType<typeof mouse>, x: number) => ({ ...event, x }) as never;

test("the History tab lists received and sent mail; clicks switch tabs, choose a row and open it in full", () => {
  const opened: [Tab, string][] = [], tabs: Tab[] = [];
  const state: BoardSnapshot = { backend: "ham", items: [item(1), item(2)], urgent: new Set(), processing: false };
  const board = new MailboxBoard({ snapshot: () => state, overlay: boardOptions(), terminal: () => ({ columns: 200, rows: 50 }), measure,
    requestRender: () => undefined, moved: () => undefined, now: () => NOW, open: (tab, id) => { opened.push([tab, id]); },
    tabbed: tab => { tabs.push(tab); } });
  let text = board.render(WIDTH).map(strip);
  expect(text[1]).toMatch(/^│ Inbox 2  ·  History  ·  Devices +│$/);
  expect(text.some(line => line.includes("click to read in full"))).toBe(true);
  expect(board.selection()).toEqual({ tab: "inbox", id: "message-2-0000" });

  // Inbox: the first click on another row chooses it, a click on the chosen row or its detail opens it.
  board.handleMouse(mouse("press", 4, 0, 0));
  expect(opened).toEqual([]);
  expect(board.selection().id).toBe("message-1-0000");
  board.handleMouse(mouse("press", 4, 0, 0));
  board.render(WIDTH);
  board.handleMouse(mouse("press", 7, 0, 0));                          // a detail row
  expect(opened).toEqual([["inbox", "message-1-0000"], ["inbox", "message-1-0000"]]);

  // The History label switches; the history is asked for at that moment and shows as loading until it arrives.
  board.handleMouse(at(mouse("press", 1, 0, 0), 16));
  expect(tabs).toEqual(["history"]);
  state.historyLoading = true;
  expect(board.render(WIDTH).map(strip).join("\n")).toContain("Loading history…");
  state.historyLoading = false;
  state.history = [];
  expect(board.render(WIDTH).map(strip).join("\n")).toContain("No mail yet");
  state.historyError = "ledger_busy";
  expect(board.render(WIDTH).map(strip).join("\n")).toContain("History unavailable");

  state.historyError = undefined;
  state.history = [mail(1, { subject: "newest subject" }), mail(2, { direction: "out", sender: "rogallyx/me", recipient: "winmini/blue-owl", kind: "fyi", state: "delivered", via: null }),
    mail(3, { urgency: "cancel" })];
  text = board.render(WIDTH).map(strip);
  expect(text.every(line => measure(line) === WIDTH)).toBe(true);
  expect(text[3]).toMatch(/^│ › ← sender-1 +newest subject +1h │$/);
  expect(text[4]).toMatch(/^│   → blue-owl +history body 2 +2h │$/);
  expect(text.some(line => line.includes("← action from rogallyx/sender-1"))).toBe(true);
  expect(text.some(line => line.includes("handled via wake · 1h"))).toBe(true);

  board.handleMouse(mouse("wheel", 4, 0, 0, { wheelDelta: 1 }));
  text = board.render(WIDTH).map(strip);
  expect(text.some(line => line.includes("→ fyi to winmini/blue-owl"))).toBe(true);
  expect(text.some(line => line.includes("delivered · 2h"))).toBe(true);
  board.handleMouse(mouse("press", 4, 0, 0));                          // the chosen row
  expect(opened.at(-1)).toEqual(["history", "history-2-0000"]);

  // Each tab keeps its own choice; the Inbox label switches back without asking for anything.
  board.handleMouse(at(mouse("press", 1, 0, 0), 3));
  expect(board.selection()).toEqual({ tab: "inbox", id: "message-1-0000" });
  expect(tabs).toEqual(["history", "inbox"]);
  board.showTab("history");
  expect(board.selection()).toEqual({ tab: "history", id: "history-2-0000" });
});

test("the reader shows a message in full, scrolls, steps through its list and closes", async () => {
  let closed = 0, renders = 0, measured = 0;
  const long = Array.from({ length: 60 }, (_, index) => index === 30 ? "" : `line ${index} of the body`).join("\n");
  const overlay = { width: READER_WIDTH };
  const terminal = { columns: 120, rows: 40 };
  const history = [mail(1, { subject: "long one", body: long, reply_to: "parent-0-0000", thread_id: "thread-0-0000" }),
    mail(2, { direction: "out", body: "short\x1b]0;evil\x07\ttabbed" })];
  const reader = new MailReader({ lists: () => ({ inbox: [], history }), tab: "history", full: true, backend: "ham", overlay,
    terminal: () => terminal, measure: text => { measured++; return measure(text); }, matches: (data, key) => data === key,
    requestRender: () => { renders++; }, close: () => { closed++; }, now: () => NOW });
  const size = readerSize(terminal.columns, terminal.rows);
  expect(size).toEqual({ width: 100, body: 26 });
  let lines = reader.render(size.width);
  let text = lines.map(strip);
  expect(text.every(line => measure(line) === size.width)).toBe(true);
  expect(text[0]).toMatch(/^╭─ mail 1\/2 ─+ History · HAM ─╮$/);
  expect(text[1]).toContain("● action  from rogallyx/sender-1");
  expect(text[2]).toContain("to rogallyx/me  received · handled via wake");
  expect(text[3]).toContain("· 1h · replies to parent-0 · thread thread-0");
  expect(text[4]).toContain("long one");
  expect(text.filter(line => line.includes("of the body")).length).toBe(26);
  expect(text.at(-2)).toMatch(/↑↓ scroll · ←→ other mail · esc list · q close +1–26 of 60 │$/);

  const cost = measured;
  expect(reader.render(size.width)).toBe(lines);                       // an unchanged frame is not drawn again
  expect(measured).toBe(cost);

  const press = (key: ReaderKey) => { reader.handleInput(key); return reader.render(size.width).map(strip); };
  expect(press("down").at(-2)).toContain("2–27 of 60");
  expect(press("pageDown").at(-2)).toContain("27–52 of 60");
  text = press("end");
  expect(text.at(-2)).toContain("35–60 of 60");
  expect(text.some(line => line.includes("line 59 of the body"))).toBe(true);
  expect(press("down").at(-2)).toContain("35–60 of 60");               // clamped at the end
  expect(press("home").at(-2)).toContain("1–26 of 60");
  reader.handleMouse(mouse("wheel", 5, 0, 0, { wheelDelta: 1 }) as never);
  expect(reader.render(size.width).map(strip).at(-2)).toContain("4–29 of 60");

  text = press("right");                                               // the next message starts at its top
  expect(text[0]).toContain("mail 2/2");
  expect(text[2]).toContain("sent · handled");
  expect(text.some(line => line.includes("short ]0;evil   tabbed"))).toBe(true);   // control characters never reach the terminal
  expect(reader.render(size.width).join("")).not.toContain("\x1b]0");
  expect(text.at(-2)).toMatch(/│ ←→ other mail · esc list · q close +│$/);
  expect(press("right")[0]).toContain("mail 2/2");
  expect(press("left")[0]).toContain("mail 1/2");
  reader.handleInput("x");                                             // other keys do nothing; the reader is modal
  expect(closed).toBe(0);
  reader.handleInput("escape");                                        // back to the list, still on the same message
  expect(closed).toBe(0);
  expect(reader.selection()).toEqual({ tab: "history", id: "history-1-0000", full: false });
  reader.handleInput("escape");
  expect(closed).toBe(1);
  reader.handleInput("q");
  expect(closed).toBe(2);

  // A smaller terminal narrows the overlay on the next frame.
  terminal.columns = 60; terminal.rows = 20;
  const before = renders;
  reader.render(size.width);
  expect(overlay.width).toBe(56);
  expect(renders).toBe(before + 1);
  expect(reader.render(56).map(strip).every(line => measure(line) === 56)).toBe(true);
  expect(bodyRows("a\r\n\n\nb\n\n", 20, measure)).toEqual(["a", "", "", "b"]);
});

test("the reader loads the full text of waiting mail and says so when it cannot", async () => {
  let resolve!: (value: MailRecord | undefined) => void, renders = 0;
  const asked: string[] = [];
  const waiting = (index: number): MailRecord => ({ ...mail(index, { state: "queued", via: null, subject: "kept subject" }), body: undefined, preview: `preview ${index}…` });
  const inbox = [waiting(1), waiting(2)];
  const reader = new MailReader({ lists: () => ({ inbox }), tab: "inbox", full: true, backend: "local", overlay: {},
    load: item => { asked.push(item.message_id); return item.message_id.startsWith("history-1") ? new Promise(done => { resolve = done; }) : Promise.reject(new Error("mailbox: cli_timeout: child exceeded")); },
    terminal: () => ({ columns: 120, rows: 40 }), measure, matches: (data, key) => data === key, requestRender: () => { renders++; },
    close: () => undefined, now: () => NOW });
  let text = reader.render(100).map(strip).join("\n");
  expect(text).toContain("Inbox · local");
  expect(text).toContain("preview 1…");
  expect(text).toContain("Loading the full text…");
  reader.render(100);
  expect(asked).toEqual(["history-1-0000"]);                           // asked once, not per frame
  resolve({ ...mail(1, { state: "queued", via: null, subject: "" }), body: "the whole text\nsecond line" });
  await new Promise(done => setTimeout(done, 0));
  expect(renders).toBeGreaterThan(0);
  text = reader.render(100).map(strip).join("\n");
  expect(text).toContain("the whole text");
  expect(text).toContain("second line");
  expect(text).toContain("kept subject");
  expect(text).not.toContain("Loading");

  reader.handleInput("right");
  reader.render(100);                                                  // the frame that shows a message asks for it
  await new Promise(done => setTimeout(done, 0));
  text = reader.render(100).map(strip).join("\n");
  expect(text).toContain("preview 2…");
  expect(text).toContain("The full text could not be loaded: mailbox: cli_timeout: child exceeded");
  reader.handleInput("left"); reader.handleInput("right");
  expect(asked).toEqual(["history-1-0000", "history-2-0000"]);
});

test("HAM thread rows become this terminal's history: both directions, newest first, others left out", () => {
  const context = (terminal: string, host = "rogallyx") => JSON.stringify({ agent_id: "a", host, terminal_id: terminal });
  const threads = [
    { thread_id: "t1", subject: "idle wake", messages: [
      { message_id: "m1", thread_id: "t1", sender: "agent-1", sender_label: "orange-horse", sender_context: context("term_me"), kind: "action",
        urgency: null, body: "request", created_at: 100, recipient_address: "rogallyx/red-tiger", recipient_terminal_id: "term_other",
        state: "handled", via: "before_agent_start", reply_to: null, delivered_at: 110, handled_at: 120 },
      { message_id: "m2", thread_id: "t1", sender: "agent-2", sender_label: "red-tiger", sender_context: context("term_other"), kind: "fyi",
        urgency: null, body: "reply", created_at: 200, recipient_address: "rogallyx/orange-horse", recipient_terminal_id: "term_me",
        state: "delivered", via: "wake", reply_to: "m1", delivered_at: 210, handled_at: null }] },
    { thread_id: "t2", subject: "someone else", messages: [
      { message_id: "m3", thread_id: "t2", sender: "agent-3", sender_label: "blue-wolf", sender_context: context("term_x"), kind: "action",
        urgency: null, body: "not ours", created_at: 300, recipient_address: "rogallyx/red-tiger", recipient_terminal_id: "term_other", state: "queued" }] },
    { thread_id: "t3", subject: "", messages: [
      { message_id: "m4", thread_id: "t3", sender: "user@rogallyx", sender_label: "user@rogallyx", sender_context: "{broken", kind: "action",
        urgency: "amend", body: "from the user", created_at: 400, recipient_address: "rogallyx/orange-horse", recipient_terminal_id: "term_me", state: "queued" }] },
  ];
  const history = historyOf(threads, "term_me");
  expect(history.map(item => [item.message_id, item.direction, item.sender, item.recipient, item.subject, item.state, item.via])).toEqual([
    ["m4", "in", "user@rogallyx", "rogallyx/orange-horse", "", "queued", null],
    ["m2", "in", "rogallyx/red-tiger", "rogallyx/orange-horse", "idle wake", "delivered", "wake"],
    ["m1", "out", "rogallyx/orange-horse", "rogallyx/red-tiger", "idle wake", "handled", "before_agent_start"]]);
  expect(history[0]).toMatchObject({ urgency: "amend", body: "from the user", reply_to: null, delivered_at: null });
  expect(history[1]).toMatchObject({ reply_to: "m1", delivered_at: 210, handled_at: null });
  // `inbox read --verbose` gives the same row shape for one waiting message.
  expect(mailRecord({ ...threads[0].messages[1], sender: "rogallyx/red-tiger" }, "term_me")).toMatchObject({ sender: "rogallyx/red-tiger", direction: "in", body: "reply" });
});

test("a row stays where it was clicked: the list only scrolls when the chosen row would leave it", () => {
  const opened: string[] = [];
  const items = Array.from({ length: 9 }, (_, index) => item(index + 1));     // listed oldest first: message-9 … message-1
  const state: BoardSnapshot = { backend: "ham", items, urgent: new Set(), processing: false };
  const board = new MailboxBoard({ snapshot: () => state, overlay: boardOptions(), terminal: () => ({ columns: 200, rows: 50 }), measure,
    requestRender: () => undefined, moved: () => undefined, now: () => NOW, open: (_tab, id) => { opened.push(id); } });
  const rows = () => board.render(WIDTH).map(strip).slice(3, 9).map(line => /sender-(\d)/.exec(line)?.[1]).join("");
  expect(rows()).toBe("987654");
  board.handleMouse(mouse("press", 8, 0, 0));                           // the sixth row: message-4
  expect(board.selection().id).toBe("message-4-0000");
  expect(rows()).toBe("987654");                                        // nothing moved under the pointer
  board.handleMouse(mouse("press", 8, 0, 0));                           // the same spot opens the same message
  expect(opened).toEqual(["message-4-0000"]);

  board.handleMouse(mouse("press", 9, 0, 0));                           // the "+3 more" row and the blank rows do nothing
  board.handleMouse(mouse("press", 2, 0, 0));
  expect(opened.length).toBe(1);
  expect(board.selection().id).toBe("message-4-0000");

  board.handleMouse(mouse("wheel", 5, 0, 0, { wheelDelta: 1 }));        // past the last listed row: the window follows
  expect(rows()).toBe("876543");
  board.handleMouse(mouse("wheel", 5, 0, 0, { wheelDelta: -1 }));       // back inside it: the window stays
  expect(rows()).toBe("876543");
  for (let step = 0; step < 6; step++) board.handleMouse(mouse("wheel", 5, 0, 0, { wheelDelta: -1 }));
  expect(rows()).toBe("987654");
  expect(board.selection().id).toBe("message-9-0000");
});

test("text from other processes never carries control characters to the terminal", () => {
  const evil = "host/ev\x1b]0;title\x07il\x1b[2J";
  const escapes = (lines: string[]) => lines.join("\n").replace(/\x1b\[[0-9;]*m/g, "");     // what is left after our own colours
  const state: BoardSnapshot = { backend: "ham", items: [item(1, { sender: evil, subject: "sub\x1bject", preview: "pre\x07view" })],
    urgent: new Set(), processing: false, history: [mail(1, { sender: evil, recipient: evil, state: "hand\x1b[31mled", via: "wa\x07ke", subject: "s\x1b" })] };
  const board = new MailboxBoard({ snapshot: () => state, overlay: boardOptions(), terminal: () => ({ columns: 200, rows: 50 }), measure,
    requestRender: () => undefined, moved: () => undefined, now: () => NOW });
  expect(escapes(board.render(WIDTH))).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f]/);
  board.showTab("history");
  const history = board.render(WIDTH);
  expect(escapes(history)).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f]/);
  expect(history.every(line => measure(line.replace(/[\x00-\x1f]/g, "")) >= WIDTH)).toBe(true);
  const reader = new MailReader({ lists: () => ({ inbox: [], history: state.history }), tab: "history", backend: "ham", overlay: {},
    terminal: () => ({ columns: 120, rows: 40 }), measure, matches: (data, key) => data === key, requestRender: () => undefined,
    close: () => undefined, now: () => NOW });
  expect(escapes(reader.render(100))).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f]/);
  reader.handleInput("enter");
  expect(escapes(reader.render(100))).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f]/);
  // HAM rows are cleaned as they become records.
  const record = mailRecord({ message_id: "m\x1b1", sender: "agent", sender_label: "la\x07bel", sender_context: { host: "ho\x1bst", terminal_id: "t" },
    recipient_address: "a/b\x1b[0m", state: "que\x00ued", via: "wa\x1bke", body: "kept\x1bas is" }, "me");
  expect([record.message_id, record.sender, record.recipient, record.state, record.via]).toEqual(["m 1", "ho st/la bel", "a/b [0m", "que ued", "wa ke"]);
});

test("the history tab says when a refresh failed, redraws when a message's state changes, and scrolling the reader does not wrap again", () => {
  const state: BoardSnapshot = { backend: "ham", items: [], urgent: new Set(), processing: false, history: [mail(1, { state: "delivered" })] };
  const board = new MailboxBoard({ snapshot: () => state, overlay: boardOptions(), terminal: () => ({ columns: 200, rows: 50 }), measure,
    requestRender: () => undefined, moved: () => undefined, now: () => NOW, tab: "history" });
  const first = board.render(WIDTH);
  expect(board.render(WIDTH)).toBe(first);
  state.history = [mail(1, { state: "handled" })];
  expect(board.render(WIDTH).map(strip).join("\n")).toContain("handled via wake");
  state.historyError = "ledger_busy";
  const text = board.render(WIDTH).map(strip).join("\n");
  expect(text).toContain("refresh failed: ledger_busy");
  expect(text).toContain("history body 1");                             // the earlier list stays

  let measured = 0;
  const long = Array.from({ length: 200 }, (_, index) => `line ${index} `.repeat(12)).join("\n");
  const scrolled = [mail(1, { body: long, urgency: "amend", reply_to: "target-0-0000" }), { ...mail(2), body: undefined, preview: "p" }];
  const reader = new MailReader({ lists: () => ({ inbox: [], history: scrolled }), tab: "history", full: true, backend: "ham", overlay: {}, terminal: () => ({ columns: 120, rows: 40 }),
    measure: value => { measured++; return measure(value); }, matches: (data, key) => data === key, requestRender: () => undefined,
    close: () => undefined, now: () => NOW });
  expect(reader.render(100).map(strip)[3]).toContain("adds to target-0");
  const wrapCost = measured;
  reader.handleInput("down");
  reader.render(100);
  const scrollCost = measured - wrapCost;
  expect(scrollCost).toBeLessThan(wrapCost / 10);                       // only the visible rows are drawn again
  // Without a loader the reader says so instead of waiting forever.
  reader.handleInput("right");
  expect(reader.render(100).map(strip).join("\n")).toContain("The full text could not be loaded: this session has no mailbox to read it from");
});

test("HAM history follows thread pages until this terminal has enough messages or the pages end", async () => {
  const row = (id: number) => ({ message_id: `m${id}`, thread_id: `t${id}`, sender: "a", sender_label: "peer", sender_context: "{}", kind: "fyi",
    body: "b", created_at: id, recipient_address: "h/me", recipient_terminal_id: "term_me", state: "handled" });
  const pageOf = (from: number, count: number, next?: string) => ({ threads: Array.from({ length: count }, (_, index) => ({ thread_id: `t${from + index}`, subject: "", messages: [row(from + index)] })), next_cursor: next });
  const cursors: (string | undefined)[] = [];
  const pages: Record<string, unknown> = { start: pageOf(300, 40, "c1"), c1: pageOf(200, 40, "c2"), c2: pageOf(100, 40, "c3"), c3: pageOf(0, 40) };
  const fetch = async (cursor: string | undefined) => { cursors.push(cursor); return pages[cursor ?? "start"]; };
  const all = await collectHistory("term_me", fetch);
  expect(cursors).toEqual([undefined, "c1", "c2"]);                     // three pages reach the limit
  expect(all.length).toBe(HISTORY_LIMIT);
  expect([all[0].message_id, all.at(-1)!.message_id]).toEqual(["m339", "m120"]);   // newest first; the oldest are dropped

  cursors.length = 0;
  expect((await collectHistory("term_me", async cursor => { cursors.push(cursor); return pageOf(1, 3); })).length).toBe(3);
  expect(cursors).toEqual([undefined]);                                 // no cursor: no second request
  expect(await collectHistory("term_other", async () => pageOf(1, 3))).toEqual([]);
});

test("the browser lists mail with the chosen message below it, switches tabs and opens one in the full view", async () => {
  const asked: string[] = [], tabs: string[] = [];
  let closed = 0;
  const waiting = (index: number): MailRecord => ({ ...mail(index, { state: "queued", via: null, subject: `subject ${index}` }), body: undefined, preview: `preview ${index}` });
  const lists: BrowserLists = { inbox: [waiting(1), waiting(2), waiting(3)] };
  const reader = new MailReader({ lists: () => lists, tab: "inbox", backend: "ham", overlay: {}, loadDelay: 20,
    load: async item => { asked.push(item.message_id); return { ...item, body: `full text of ${item.message_id}` }; },
    tabbed: tab => { tabs.push(tab); }, terminal: () => ({ columns: 120, rows: 40 }), measure, matches: (data, key) => data === key,
    requestRender: () => undefined, close: () => { closed++; }, now: () => NOW });
  const size = readerSize(120, 40), split = listSize(size.body);
  expect(split).toEqual({ list: 9, body: 15 });
  let text = reader.render(size.width).map(strip);
  expect(text.every(line => measure(line) === size.width)).toBe(true);
  expect(text[0]).toMatch(/^╭─ mail ─+ HAM ─╮$/);
  expect(text[1]).toMatch(/^│ Inbox 3  ·  History +1 of 3 │$/);
  expect(text[2]).toMatch(/^│ › ● action sender-1 +subject 1 +1h │$/);
  expect(text[3]).toMatch(/^│   ● action sender-2 +subject 2 +2h │$/);
  expect(text.some(line => line.includes("● action  from rogallyx/sender-1"))).toBe(true);
  expect(text.some(line => line.includes("preview 1"))).toBe(true);
  expect(text.at(-2)).toMatch(/│ ↑↓ choose · tab inbox\/history · enter full view · esc close +│$/);
  // The list view stands as tall as the full view.
  const listHeight = text.length;

  // Moving through the list fetches only the message the choice rests on.
  reader.handleInput("down"); reader.render(size.width);
  reader.handleInput("down"); reader.render(size.width);
  await new Promise(done => setTimeout(done, 40));
  expect(asked).toEqual(["history-3-0000"]);
  text = reader.render(size.width).map(strip);
  expect(text[1]).toContain("3 of 3");
  expect(text.some(line => line.includes("full text of history-3-0000"))).toBe(true);

  // A message that leaves the list hands the choice to its neighbour.
  lists.inbox = lists.inbox.slice(0, 2);
  text = reader.render(size.width).map(strip);
  expect(reader.selection()).toEqual({ tab: "inbox", id: "history-2-0000", full: false });
  expect(text[1]).toMatch(/Inbox 2 .* 2 of 2 │$/);

  // enter opens the full view; esc comes back to the list.
  reader.handleInput("enter");
  text = reader.render(size.width).map(strip);
  expect(text[0]).toMatch(/^╭─ mail 2\/2 ─+ Inbox · HAM ─╮$/);
  expect(text.length).toBe(listHeight);                                // switching views does not resize the overlay
  reader.handleInput("escape");
  expect(reader.selection().full).toBe(false);
  expect(closed).toBe(0);

  // tab switches to the history, which is asked for and shows as loading until it arrives.
  reader.handleInput("tab");
  expect(tabs).toEqual(["history"]);
  lists.historyLoading = true;
  expect(reader.render(size.width).map(strip).join("\n")).toContain("Loading history…");
  lists.historyLoading = false;
  lists.history = [mail(1, { subject: "newest" }), mail(2, { direction: "out", recipient: "winmini/blue-owl", body: "x\n".repeat(40) }), mail(3)];
  text = reader.render(size.width).map(strip);
  expect(text[1]).toMatch(/^│ Inbox 2  ·  History +1 of 3 │$/);
  expect(text[2]).toMatch(/^│ › ← action sender-1 +newest +1h │$/);
  expect(text[3]).toMatch(/^│   → action blue-owl +x x x/);

  // Mouse: a click chooses a row, a click on the chosen row opens it; the wheel chooses over the list and scrolls below it.
  reader.handleMouse(mouse("press", 3, 0, 0) as never);
  expect(reader.selection()).toEqual({ tab: "history", id: "history-2-0000", full: false });
  text = reader.render(size.width).map(strip);
  expect(text.at(-2)).toContain("pgup/pgdn scroll");
  expect(text.at(-2)).toMatch(/1–\d+ of 40 │$/);
  reader.handleMouse(mouse("wheel", 20, 0, 0, { wheelDelta: 1 }) as never);
  expect(reader.render(size.width).map(strip).at(-2)).toMatch(/4–\d+ of 40 │$/);
  reader.handleMouse(mouse("wheel", 2, 0, 0, { wheelDelta: 1 }) as never);
  expect(reader.selection().id).toBe("history-3-0000");
  reader.render(size.width);
  reader.handleMouse(mouse("press", 4, 0, 0) as never);
  expect(reader.selection()).toEqual({ tab: "history", id: "history-3-0000", full: true });
  reader.handleInput("escape");
  reader.render(size.width);
  reader.handleMouse(at(mouse("press", 1, 0, 0), 3) as never);          // the Inbox label
  expect(reader.selection().tab).toBe("inbox");
  reader.handleInput("escape");
  expect(closed).toBe(1);

  // An empty inbox says so; enter has nothing to open.
  const empty = new MailReader({ lists: () => ({ inbox: [] }), tab: "inbox", backend: "local", overlay: {}, terminal: () => ({ columns: 120, rows: 40 }),
    measure, matches: (data, key) => data === key, requestRender: () => undefined, close: () => undefined, now: () => NOW });
  expect(empty.render(100).map(strip).join("\n")).toContain("No mail waiting");
  empty.handleInput("enter");
  expect(empty.selection().full).toBe(false);
});

test("the Devices tab shows who holds which device on the registered hosts, view only, and only with HAM", () => {
  const raw = { hosts: [
    { host: "rogallyx", fresh: true, error: null, emu_limit: { limit: 3, in_use: 0 }, devices: [] },
    { host: "geom-eungoms-Mac-Studio-2", fresh: false, error: "emulator_processes: observation unavailable", emu_limit: {}, devices: [] },
    { host: "winmini", fresh: true, error: null, devices: [
      { host: "winmini", platform: "android-device", device_id: "R3CR30K5JVR", label: null, holder: null, claimed_at: null, claim_state: null,
        observed_state: "attached", finding: "unclaimed" }] },
    { host: "zerodice0-macbook-4", fresh: true, error: null, devices: [
      { host: "zerodice0-macbook-4", platform: "android-device", device_id: "R59W501N52W", label: "SM-A245N",
        holder: { agent_id: "13653115", alias: "blue-fox", pane_id: "w99:p1", repo_id: "git:github.com/edgedx-ai/monitor_mobile", active: true, live: true },
        claimed_at: NOW / 1000 - 5400, claim_state: "held", observed_state: "attached", finding: null },
      { host: "zerodice0-macbook-4", platform: "unknown", device_id: null, process_pid: 4242, label: "ev\x1bil", holder: { alias: "gone", live: false },
        claimed_at: null, claim_state: "stale", observed_state: "running", finding: "stale" }] }] };
  const hosts = deviceHosts(raw);
  expect(hosts.map(host => [host.host, host.fresh, host.devices.length])).toEqual([["rogallyx", true, 0], ["geom-eungoms-Mac-Studio-2", false, 0],
    ["winmini", true, 1], ["zerodice0-macbook-4", true, 2]]);
  expect(hosts[3].devices[1]).toMatchObject({ device_id: "pid 4242", label: "ev il", holder: { alias: "gone", live: false }, claim: "stale" });
  expect(hostName("geom-eungoms-Mac-Studio-2")).toBe("Mac-Studio-2");
  expect(hostName("zerodice0-macbook-4")).toBe("macbook-4");

  const opened: string[] = [], tabs: Tab[] = [];
  const state: BoardSnapshot = { backend: "ham", items: [], urgent: new Set(), processing: false };
  const board = new MailboxBoard({ snapshot: () => state, overlay: boardOptions(), terminal: () => ({ columns: 200, rows: 50 }), measure,
    requestRender: () => undefined, moved: () => undefined, now: () => NOW, open: (_tab, id) => { opened.push(id); }, tabbed: tab => { tabs.push(tab); } });
  board.render(WIDTH);
  board.handleMouse(at(mouse("press", 1, 0, 0), 26));                  // the Devices label
  expect(tabs).toEqual(["devices"]);
  state.devicesLoading = true;
  expect(board.render(WIDTH).map(strip).join("\n")).toContain("Loading devices…");
  state.devicesLoading = false;
  state.devices = hosts.slice(0, 2);
  let text = board.render(WIDTH).map(strip);
  expect(text.join("\n")).toContain("No devices attached");
  expect(text.join("\n")).toContain("2 hosts · not reporting: Mac-Studio-2");

  state.devices = hosts;
  text = board.render(WIDTH).map(strip);
  expect(text.every(line => measure(line) === WIDTH)).toBe(true);
  expect(text[3]).toMatch(/^│ › ○ winmini +R3CR30K5JVR +free +│$/);
  expect(text[4]).toMatch(/^│   ● macbook-4 +SM-A245N +blue-fox +1h │$/);
  expect(text[5]).toMatch(/^│   ! macbook-4 +ev il +gone +│$/);
  expect(text.join("\n")).toContain("attached, nobody holds it");
  board.handleMouse(mouse("press", 4, 0, 0));
  text = board.render(WIDTH).map(strip);
  expect(text.some(line => /● held  android-device +macbook-4 │$/.test(line))).toBe(true);
  expect(text.some(line => line.includes("R59W501N52W  SM-A245N · attached"))).toBe(true);
  expect(text.some(line => line.includes("by blue-fox w99:p1 · 1h"))).toBe(true);
  expect(text.some(line => line.includes("monitor_mobile"))).toBe(true);
  board.handleMouse(mouse("press", 4, 0, 0));                           // a device is not mail: nothing opens
  board.handleMouse(mouse("wheel", 4, 0, 0, { wheelDelta: 1 }));
  expect(board.render(WIDTH).map(strip).some(line => line.includes("! stale claim"))).toBe(true);
  expect(opened).toEqual([]);
  state.devicesError = "cli_timeout";
  expect(board.render(WIDTH).map(strip).join("\n")).toContain("refresh failed: cli_timeout");

  // The local mailbox has no device board: no tab, and a board left on it goes back to the inbox.
  state.backend = "local";
  text = board.render(WIDTH).map(strip);
  expect(text[1]).toMatch(/^│ Inbox  ·  History +│$/);
  expect(board.selection().tab).toBe("inbox");
  board.showTab("devices");
  expect(board.selection().tab).toBe("inbox");
});
