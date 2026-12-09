/**
 * Mailbox side panel: a non-capturing overlay in the quota/pi-team frame and palette, so the
 * user keeps typing while it is open. It reads the live mailbox state on every render and is
 * view-only: opening it, selecting or scrolling never acknowledges mail.
 *
 * It has two tabs: the mail waiting for this session, and the history of what the session
 * received and sent. A click on the chosen row or on the detail opens that message in full.
 *
 * It sits at the bottom right, above the editor, and grows upward. In fullscreen mode the
 * title row is a drag handle; clicks and the wheel choose which message the detail shows.
 * The position is an offset from that anchor, so it survives terminal resizes and restarts.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { OverlayOptions, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { clip, fg, oneLine, row, rule, titleRule, wrap, type Line, type Measure, type Segment, type Tone } from "./palette.ts";
import type { InboxItem, MailRecord } from "./types.ts";

export const BOARD_KEYS = ["alt+m", "ctrl+shift+m"] as const;
/** Gives the keyboard to the panel (opening it first) and back to the editor. */
export const FOCUS_KEY = "alt+shift+m";
/** Move the panel's choice while the editor keeps the keyboard. alt+up/down are pi's own (queued messages, model order). */
export const MOVE_KEYS = { "alt+shift+up": -1, "alt+shift+down": 1 } as const;
export type BoardKey = "up" | "down" | "left" | "right" | "tab" | "shift+tab" | "enter" | "escape" | "j" | "k" | "h" | "l" | typeof FOCUS_KEY;
export const WIDTH = 50;
/** Rows kept free at the bottom for the editor and footer. */
export const BOTTOM = 6;
const RIGHT = 1;
const LIST_ROWS = 6;
const BODY_ROWS = 3;

export type Tab = "inbox" | "history";
export interface BoardSnapshot {
  backend: "ham" | "local";
  /** History tab: this session's mail in both directions, newest first; undefined until first loaded. */
  history?: readonly MailRecord[];
  historyLoading?: boolean;
  historyError?: string;
  items: InboxItem[];
  urgent: ReadonlySet<string>;
  /** A claimed bundle is on its way into this session. */
  processing: boolean;
  /** The receiver is failing; the board says so instead of showing stale mail as current. */
  error?: string;
}
export interface Position { offsetX: number; offsetY: number }

export function boardOptions(saved?: Position): OverlayOptions {
  return {
    anchor: "bottom-right", width: WIDTH, nonCapturing: true,
    offsetX: saved?.offsetX ?? -RIGHT, offsetY: saved?.offsetY ?? -BOTTOM,
    visible: (columns, rows) => columns >= WIDTH + 40 && rows >= BOTTOM + 10,
  };
}

const positionFile = (root: string) => path.join(root, "board.json");
export function loadPosition(root: string): Position | undefined {
  try {
    const value = JSON.parse(readFileSync(positionFile(root), "utf8")) as Partial<Position>;
    return Number.isInteger(value.offsetX) && Number.isInteger(value.offsetY) ? value as Position : undefined;
  } catch { return undefined; }
}
export function savePosition(root: string, position: Position): void {
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const temporary = `${positionFile(root)}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(position), { mode: 0o600 });
    renameSync(temporary, positionFile(root));
  } catch { /* the position is a convenience */ }
}

const rank = (item: InboxItem) => item.urgency === "cancel" ? 0 : item.urgency === "amend" ? 1 : item.kind === "action" ? 2 : 3;
/** Queue order as the session will meet it: cancel, amend, action, then FYI; oldest first within each. */
export const ordered = (items: readonly InboxItem[]) => [...items].sort((a, b) => rank(a) - rank(b) || a.created_at - b.created_at);

function badge(item: InboxItem): [mark: string, tone: Tone, word: string] {
  if (item.state === "delivering") return ["◌", "label", "sending"];
  if (item.urgency === "cancel") return ["✗", "crit", "cancel"];
  if (item.urgency === "amend") return ["◆", "warn", "amend"];
  return item.kind === "action" ? ["●", "ok", "action"] : ["○", "label", item.kind];
}
/** Mark, tone and word for a message's kind, shared by the history tab and the reader. */
export function recordBadge(record: Pick<MailRecord, "kind" | "urgency">): [mark: string, tone: Tone, word: string] {
  if (record.urgency === "cancel") return ["✗", "crit", "cancel"];
  if (record.urgency === "amend") return ["◆", "warn", "amend"];
  return record.kind === "action" ? ["●", "ok", "action"] : ["○", "label", record.kind];
}
/** `host/label` and `user@host` read as the label or `user`; the full address stays in the detail. */
export const who = (sender: string) => {
  const label = sender.split("/").pop() || sender;
  return label.startsWith("user@") ? "user" : label;
};
export function age(seconds: number, now: number): string {
  const elapsed = Math.max(0, now / 1000 - seconds);
  if (elapsed < 60) return "now";
  if (elapsed < 3600) return `${Math.floor(elapsed / 60)}m`;
  if (elapsed < 86400) return `${Math.floor(elapsed / 3600)}h`;
  return `${Math.floor(elapsed / 86400)}d`;
}

const SENDER = 13;
/**
 * First row of the list window. It only moves when the chosen row would leave it, so a row stays
 * where it was clicked and the second click (which opens it) lands on the same message.
 */
const windowStart = (index: number, count: number, from: number) =>
  Math.max(0, Math.min(Math.max(index - LIST_ROWS + 1, Math.min(from, index)), count - LIST_ROWS));
const fit = (text: string, width: number, measure: Measure) => {
  const part = clip(text, width, measure);
  return part + " ".repeat(Math.max(0, width - measure(part)));
};
/** What a tab draws: its rows, the message IDs of the list rows, and the row where the detail starts (-1 without one). */
export interface TabView { lines: (Line | "rule")[]; list: string[]; listStart: number; selected?: string; detail: number }
const READ_HINT: Line = { left: [["click to read in full · /mail read", "dim"]] };

export function boardLines(snapshot: BoardSnapshot, selectedId: string | undefined, inner: number, measure: Measure,
                           now = Date.now(), from = 0): TabView {
  if (snapshot.error) return { lines: [{ left: [["Mailbox unavailable", "crit", true]] }, { left: [[oneLine(snapshot.error), "label"]] }],
    list: [], listStart: 0, detail: -1 };
  const items = ordered(snapshot.items);
  if (!items.length) return {
    lines: [
      { left: [["No mail waiting", "name", true]] },
      { left: [["Mail is handled when this session is idle", "label"]] },
      { left: [["Drag this title to move · alt+m to hide", "label"]] },
    ], list: [], listStart: 0, detail: -1,
  };
  const index = Math.max(0, items.findIndex(item => item.message_id === selectedId));
  const current = items[index];
  const start = windowStart(index, items.length, from);
  const shown = items.slice(start, start + LIST_ROWS);
  const lines: (Line | "rule")[] = shown.map(item => {
    const [mark, tone, word] = badge(item);
    const chosen = item === current;
    const urgent = item.urgency !== null || snapshot.urgent.has(item.message_id);
    return {
      left: [[chosen ? "›" : " ", "ok"], [" "], [mark, tone], [" "], [word.padEnd(6), urgent ? tone : "label"], [" "],
        [fit(who(item.sender), SENDER, measure), "name", chosen], [" "], [oneLine(item.subject || item.preview), "label"]],
      right: [[age(item.created_at, now), "label"]],
    } satisfies Line;
  });
  const hidden = items.length - shown.length;
  if (hidden) lines.push({ left: [["  "], [`+${hidden} more · scroll to see`, "label"]] });
  const [mark, tone, word] = badge(current);
  lines.push("rule");
  const detail = lines.length;
  const header: Segment[] = [[mark, tone], [" "], [word, tone === "label" ? "name" : tone, true], [" from ", "label"], [current.sender, "name"]];
  lines.push({ left: header, right: [[current.message_id.slice(0, 8), "label"]] });
  if (current.target_message_id) {
    const verb = current.urgency === "cancel" ? "cancels" : current.urgency === "amend" ? "adds to" : "replies to";
    lines.push({ left: [["↳ ", "label"], [`${verb} ${current.target_message_id.slice(0, 8)}`, "label"]] });
  }
  if (current.subject) lines.push({ left: [[oneLine(current.subject), "name", true]] });
  for (const text of wrap(oneLine(current.preview) || "(empty)", inner, BODY_ROWS, measure)) lines.push({ left: [[text, "name"]] });
  lines.push(READ_HINT);
  return { lines, list: shown.map(item => item.message_id), listStart: start, selected: current.message_id, detail };
}

/** The other party of a message, seen from this session. */
export const party = (record: MailRecord) => record.direction === "out" ? record.recipient : record.sender;

/** The history tab: what this session received (←) and sent (→), newest first. */
export function historyLines(snapshot: BoardSnapshot, selectedId: string | undefined, inner: number, measure: Measure,
                             now = Date.now(), from = 0): TabView {
  const none = (lines: Line[]): TabView => ({ lines, list: [], listStart: 0, detail: -1 });
  const items = snapshot.history;
  if (!items?.length) {
    if (snapshot.historyError) return none([{ left: [["History unavailable", "crit", true]] }, { left: [[oneLine(snapshot.historyError), "label"]] }]);
    if (!items || snapshot.historyLoading) return none([{ left: [["Loading history…", "label"]] }]);
    return none([{ left: [["No mail yet", "name", true]] }, { left: [["Mail this session receives or sends", "label"]] },
      { left: [["is listed here, newest first", "label"]] }]);
  }
  const index = Math.max(0, items.findIndex(item => item.message_id === selectedId));
  const current = items[index];
  const start = windowStart(index, items.length, from);
  const shown = items.slice(start, start + LIST_ROWS);
  const arrow = (item: MailRecord) => item.direction === "out" ? "→" : "←";
  const lines: (Line | "rule")[] = shown.map(item => {
    const chosen = item === current;
    return {
      left: [[chosen ? "›" : " ", "ok"], [" "], [arrow(item), recordBadge(item)[1]], [" "],
        [fit(who(party(item)), SENDER, measure), "name", chosen], [" "], [oneLine(item.subject || item.body || item.preview || ""), "label"]],
      right: [[age(item.created_at, now), "label"]],
    } satisfies Line;
  });
  const hidden = items.length - shown.length;
  if (hidden) lines.push({ left: [["  "], [`${index + 1} of ${items.length} · scroll to see`, "label"]] });
  // The list below is the last one that could be read.
  if (snapshot.historyError) lines.push({ left: [["  "], [`refresh failed: ${oneLine(snapshot.historyError)}`, "warn"]] });
  lines.push("rule");
  const detail = lines.length;
  const [, tone, word] = recordBadge(current);
  lines.push({ left: [[arrow(current), tone], [" "], [word, tone === "label" ? "name" : tone, true],
    [current.direction === "out" ? " to " : " from ", "label"], [party(current), "name"]], right: [[current.message_id.slice(0, 8), "label"]] });
  lines.push({ left: [[`${current.state}${current.via ? ` via ${current.via}` : ""} · ${age(current.created_at, now)}`, "label"]] });
  if (current.subject) lines.push({ left: [[oneLine(current.subject), "name", true]] });
  for (const text of wrap(oneLine(current.body ?? current.preview ?? "") || "(empty)", inner, BODY_ROWS, measure)) lines.push({ left: [[text, "name"]] });
  lines.push(READ_HINT);
  return { lines, list: shown.map(item => item.message_id), listStart: start, selected: current.message_id, detail };
}

/** Rows above a tab's content: the title, the tab row and one blank row. */
const TOP = 3;

export class MailboxBoard {
  private tab: Tab;
  private readonly selected: Record<Tab, string | undefined> = { inbox: undefined, history: undefined };
  private list: string[] = [];
  /** Index of the first listed message per tab; see `windowStart`. */
  private readonly from: Record<Tab, number> = { inbox: 0, history: 0 };
  /** Row of the first list item inside the rendered board. */
  private listTop = TOP;
  /** Rows of the detail block ([from, to)); a click there opens the chosen message. */
  private detailRows: [number, number] = [0, 0];
  /** First column right of the Inbox tab; History starts there. */
  private tabSplit = 0;
  private height = 0;
  private drag?: { x: number; y: number; ox: number; oy: number };

  constructor(private readonly options: {
    snapshot: () => BoardSnapshot;
    overlay: OverlayOptions;
    terminal: () => { columns: number; rows: number };
    measure: Measure;
    requestRender: () => void;
    moved: (position: Position) => void;
    /** Open a message in the full-text reader. */
    open?: (tab: Tab, id: string) => void;
    /** The shown tab changed (the history is loaded when it is first shown). */
    tabbed?: (tab: Tab) => void;
    /** Whether the panel holds the keyboard right now (asked on every frame: focus can leave by a click elsewhere). */
    focused?: () => boolean;
    /** Give the keyboard back to the editor. */
    blur?: () => void;
    matches?: (data: string, key: BoardKey) => boolean;
    tab?: Tab;
    now?: () => number;
  }) { this.tab = options.tab ?? "inbox"; }

  /** Which tab is shown and which message is chosen there. */
  selection(): { tab: Tab; id?: string } { return { tab: this.tab, id: this.selected[this.tab] }; }
  showTab(tab: Tab): void {
    if (tab === this.tab) return;
    this.tab = tab;
    this.options.tabbed?.(tab);
    this.options.requestRender();
  }

  /** The last frame and what it was drawn from; see `signature`. */
  private cache?: { key: string; lines: string[] };

  invalidate(): void { this.cache = undefined; }

  /**
   * Everything a frame depends on, as one cheap string: pi draws overlays on every frame, and
   * drawing measures text character by character. Ages are part of it as shown ("now", "3m"), so a
   * frame is redrawn exactly when a visible age changes.
   */
  private signature(snapshot: BoardSnapshot, width: number, now: number): string {
    const history = this.tab !== "history" ? [] : [snapshot.historyLoading ? 1 : 0, snapshot.historyError ?? "", snapshot.history ? 1 : 0,
      ...(snapshot.history ?? []).map(item => [item.message_id, item.state, item.via ?? "", item.subject, age(item.created_at, now)].join(":"))];
    return [width, this.tab, this.selected[this.tab] ?? "", this.from[this.tab], this.drag ? 1 : 0, this.options.focused?.() ? 1 : 0, snapshot.backend, snapshot.processing ? 1 : 0, snapshot.error ?? "",
      ...snapshot.items.map(item => [item.message_id, item.state, item.kind, item.urgency ?? "",
        snapshot.urgent.has(item.message_id) ? 1 : 0, age(item.created_at, now)].join(":")), "/", ...history].join("|");
  }

  render(width: number): string[] {
    const { measure } = this.options;
    const snapshot = this.options.snapshot();
    const now = this.options.now?.() ?? Date.now();
    if (this.cache?.key === this.signature(snapshot, width, now)) return this.cache.lines;
    const inner = width - 4;
    const { lines, list, selected, detail, listStart } = (this.tab === "history" ? historyLines : boardLines)(
      snapshot, this.selected[this.tab], inner, measure, now, this.from[this.tab]);
    this.list = list;
    this.from[this.tab] = listStart;
    this.selected[this.tab] = selected;
    const queued = snapshot.items.length, urgent = snapshot.items.filter(item => item.urgency || snapshot.urgent.has(item.message_id)).length;
    const facts = [snapshot.backend === "ham" ? "HAM" : "local", queued ? `${queued} queued` : "empty",
      urgent && `${urgent} urgent`, snapshot.processing && "delivering"].filter(Boolean).join(" · ");
    const focused = this.options.focused?.() ?? false;
    const title = ` ${fg(this.drag || focused ? "ok" : "title", "mailbox", true)} `;
    const note = ` ${fg(urgent ? "warn" : "label", facts)} `;
    const on = (tab: Tab): [Tone, boolean] => this.tab === tab ? ["title", true] : ["label", false];
    const count = queued ? ` ${queued}` : "";
    this.tabSplit = 2 + measure(`Inbox${count}`) + 2;
    const tabs: Line = { left: [["Inbox", ...on("inbox")], [count, this.tab === "inbox" ? "name" : "label"], ["  ·  ", "dim"], ["History", ...on("history")]] };
    const out = [
      titleRule(width, title, note, measure),
      row(tabs, width, measure),
      row({ left: [] }, width, measure),
      ...lines.map(line => line === "rule" ? rule(width, ["├", "┤"]) : row(line, width, measure)),
      // The keys only work while the panel holds the keyboard, so they are only named then.
      row({ left: focused ? [["↑↓ choose · tab switch · enter read · esc back", "ok"]] : [] }, width, measure),
      rule(width, ["╰", "╯"]),
    ];
    this.listTop = TOP;
    this.detailRows = detail < 0 ? [0, 0] : [TOP + detail, TOP + lines.length];
    this.height = out.length;
    // Keyed after the selection settled above, so the next unchanged frame matches.
    this.cache = { key: this.signature(snapshot, width, now), lines: out };
    return out;
  }

  /** Fullscreen mode routes mouse input to overlays, including non-capturing ones. */
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const { overlay } = this.options;
    if (this.drag) {
      if (event.type === "drag" || event.type === "move") {
        const { columns, rows } = this.options.terminal();
        overlay.offsetX = Math.min(0, Math.max(-(columns - WIDTH), this.drag.ox + event.screenX - this.drag.x));
        overlay.offsetY = Math.min(0, Math.max(-(rows - this.height), this.drag.oy + event.screenY - this.drag.y));
        return { handled: true, capture: true, render: true };
      }
      if (event.type === "release" || event.type === "click") {
        this.drag = undefined;
        this.options.moved({ offsetX: overlay.offsetX ?? 0, offsetY: overlay.offsetY ?? 0 });
        return { handled: true, render: true };
      }
      return { handled: true, capture: true };
    }
    if (event.type === "press" && event.button === "left" && event.y === 0) {
      this.drag = { x: event.screenX, y: event.screenY, ox: overlay.offsetX ?? 0, oy: overlay.offsetY ?? 0 };
      return { capture: true, render: true };
    }
    if (event.type === "wheel" && event.wheelDelta) return this.step(Math.sign(event.wheelDelta));
    if (event.type === "press" && event.button === "left") {
      if (event.y === 1) {
        if (event.x < this.tabSplit) this.showTab("inbox");
        else if (event.x < this.tabSplit + 3 + 7 + 2) this.showTab("history");
        return { handled: true, render: true };
      }
      const id = this.list[event.y - this.listTop], chosen = this.selected[this.tab];
      // The first click chooses a row; a click on the chosen row, or on its detail, opens it in full.
      if (id && id !== chosen) { this.selected[this.tab] = id; return { handled: true, render: true }; }
      if (chosen && (id || (event.y >= this.detailRows[0] && event.y < this.detailRows[1]))) {
        this.options.open?.(this.tab, chosen);
        return { handled: true, render: true };
      }
    }
    // Swallow the rest so a click on the panel never starts a transcript selection underneath.
    return { handled: true };
  }

  /** Keys while the panel holds the keyboard. Everything is swallowed: nothing typed here reaches the editor. */
  handleInput(data: string): void {
    const is = (...keys: BoardKey[]) => keys.some(key => this.options.matches?.(data, key));
    if (is("escape", FOCUS_KEY)) return this.options.blur?.();
    if (is("up", "k")) this.move(-1);
    else if (is("down", "j")) this.move(1);
    else if (is("tab", "shift+tab", "left", "right", "h", "l")) this.showTab(this.tab === "inbox" ? "history" : "inbox");
    else if (is("enter")) {
      // The choice settles when a frame is drawn; mail that left since then is not opened.
      const chosen = this.selected[this.tab];
      if (chosen && this.items().some(item => item.message_id === chosen)) this.options.open?.(this.tab, chosen);
    }
    else return;
    this.options.requestRender();
  }
  /** Move the choice by one message in the shown tab. */
  move(direction: number): void { this.step(direction); }

  /** The shown tab's messages in listed order. */
  private items(): readonly { message_id: string }[] {
    const snapshot = this.options.snapshot();
    return this.tab === "history" ? snapshot.history ?? [] : ordered(snapshot.items);
  }
  private step(direction: number): TuiMouseEventResult {
    const items = this.items();
    const index = items.findIndex(item => item.message_id === this.selected[this.tab]);
    const next = items[Math.max(0, Math.min(items.length - 1, index + direction))];
    if (next) this.selected[this.tab] = next.message_id;
    return { handled: true, render: true };
  }
}
