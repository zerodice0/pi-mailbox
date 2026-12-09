/**
 * Mail browser: a modal overlay in the panel's frame and palette. It has two views:
 *
 * - the list view shows the waiting mail or the history as a list, with the chosen message's
 *   header and text below it (`/mail read`, `/mail read history`);
 * - the full view shows one message alone, taller, and steps through the same list
 *   (`/mail read <id>`, a click in the panel, enter in the list view).
 *
 * Both read the live lists on every frame. View only: reading never acknowledges mail.
 */
import type { OverlayOptions, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { age, fit, recordBadge, who, windowStart, type MailTab } from "./board.ts";
import { fg, oneLine, row, rule, titleRule, wrap, type Line, type Measure, type Segment, type Tone } from "./palette.ts";
import type { MailRecord } from "./types.ts";

export const READER_WIDTH = 100;
const BODY_MAX = 40;
/** Rows of the frame around the body: title, four header rows at most, two rules, footer, bottom. */
const CHROME = 10;
/** Header rows the list view always keeps, so its body does not jump between messages. */
const HEADER = 4;
/** A message chosen in the list view is fetched once it has stayed chosen this long: scrolling past it costs nothing. */
const LOAD_DELAY_MS = 250;

/** The reader's width and body height for a terminal: as wide as text reads well, never the whole screen. */
export function readerSize(columns: number, rows: number): { width: number; body: number } {
  return { width: Math.max(40, Math.min(READER_WIDTH, columns - 4)), body: Math.max(4, Math.min(BODY_MAX, rows - CHROME - 4)) };
}
export function readerOptions(columns: number, rows: number): OverlayOptions {
  return { anchor: "center", width: readerSize(columns, rows).width };
}
/** Rows of the list and of the body in the list view, so it stands as tall as the full view. */
export function listSize(body: number): { list: number; body: number } {
  const list = Math.max(3, Math.min(10, Math.round(body * 0.35)));
  return { list, body: Math.max(3, body - list - 2) };
}

/** Local date and time, to the minute. */
export function stamp(seconds: number): string {
  const date = new Date(seconds * 1000), two = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** Wrap a message body for reading: every line is kept, blank lines included; control characters never reach the terminal. */
export function bodyRows(body: string, width: number, measure: Measure): string[] {
  const out: string[] = [];
  for (const raw of body.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.replace(/\t/g, "  ").replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, " ").trimEnd();
    if (line.trim()) out.push(...wrap(line, width, Number.MAX_SAFE_INTEGER, measure));
    else out.push("");
  }
  while (out.length && !out.at(-1)) out.pop();
  return out;
}

/** What the browser lists, read on every frame. */
export interface BrowserLists {
  /** The waiting mail in queue order; it only carries previews. */
  inbox: readonly MailRecord[];
  /** This session's mail in both directions, newest first; undefined until first loaded. */
  history?: readonly MailRecord[];
  historyLoading?: boolean;
  historyError?: string;
}

export type ReaderKey = "escape" | "enter" | "up" | "down" | "left" | "right" | "pageUp" | "pageDown" | "home" | "end" | "space"
  | "tab" | "shift+tab" | "q" | "j" | "k" | "h" | "l" | "n" | "p" | "g" | "shift+g" | "ctrl+c";

const TAB_LABEL: Record<MailTab, string> = { inbox: "Inbox", history: "History" };
const SENDER = 18;

export class MailReader {
  private tab: MailTab;
  private full: boolean;
  private readonly selected: Record<MailTab, string | undefined> = { inbox: undefined, history: undefined };
  /** Where the choice was, so a message that leaves the list hands the choice to its neighbour. */
  private readonly index: Record<MailTab, number> = { inbox: 0, history: 0 };
  private readonly from: Record<MailTab, number> = { inbox: 0, history: 0 };
  private scroll = 0;
  private bodyHeight = 0;
  private total = 0;
  /** Full texts fetched for messages that were listed with a preview only. */
  private readonly loaded = new Map<string, MailRecord>();
  private readonly asked = new Set<string>();
  private readonly failed = new Map<string, string>();
  private pending?: { id: string; timer: ReturnType<typeof setTimeout> };
  private closed = false;
  /** Rows of the list view's list ([from, to)) and the IDs drawn there. */
  private listRows: [number, number] = [0, 0];
  private listed: string[] = [];
  private tabEnds: [MailTab, number][] = [];
  /** The last frame and what it was drawn from: pi draws overlays on every frame. */
  private cache?: { key: string; lines: string[] };
  /** The wrapped body of the shown message: scrolling slices it instead of wrapping the text again. */
  private wrapped?: { key: string; rows: [text: string, tone: Tone][] };

  constructor(private readonly options: {
    lists: () => BrowserLists;
    tab: MailTab;
    /** The message to choose first; the first listed one without it. */
    id?: string;
    /** Start in the full view of that message. */
    full?: boolean;
    backend: "ham" | "local";
    /** Fetches the full message when the list only had a preview. */
    load?: (item: MailRecord) => Promise<MailRecord | undefined>;
    /** The shown tab changed (the history is fetched when it is first shown). */
    tabbed?: (tab: MailTab) => void;
    overlay: OverlayOptions;
    terminal: () => { columns: number; rows: number };
    measure: Measure;
    matches: (data: string, key: ReaderKey) => boolean;
    requestRender: () => void;
    close: () => void;
    now?: () => number;
    loadDelay?: number;
  }) {
    this.tab = options.tab;
    this.full = options.full ?? false;
    this.selected[this.tab] = options.id;
  }

  invalidate(): void { this.cache = this.wrapped = undefined; }
  dispose(): void { this.closed = true; if (this.pending) clearTimeout(this.pending.timer); this.pending = undefined; }

  /** Which view, tab and message are shown. */
  selection(): { tab: MailTab; id?: string; full: boolean } { return { tab: this.tab, id: this.selected[this.tab], full: this.full }; }

  private list(tab = this.tab): readonly MailRecord[] {
    const lists = this.options.lists();
    return tab === "history" ? lists.history ?? [] : lists.inbox;
  }
  /** The chosen message of the shown list with its full text once known; settles the choice. */
  private current(items: readonly MailRecord[]): { item?: MailRecord; index: number } {
    if (!items.length) return { index: -1 };
    let index = items.findIndex(item => item.message_id === this.selected[this.tab]);
    if (index < 0) index = Math.min(this.index[this.tab], items.length - 1);
    const listed = items[index];
    if (this.selected[this.tab] !== listed.message_id) this.scroll = 0;
    this.selected[this.tab] = listed.message_id;
    this.index[this.tab] = index;
    const full = this.loaded.get(listed.message_id);
    const item = full ? { ...listed, ...full, subject: full.subject || listed.subject, direction: listed.direction,
      reply_to: full.reply_to ?? listed.reply_to } : listed;
    return { item, index };
  }

  /** Ask for the full text once per message; the preview is shown until it arrives. */
  private ensure(item: MailRecord | undefined): void {
    if (!item || item.body !== undefined || this.asked.has(item.message_id)) return;
    const load = this.options.load;
    if (!load) { this.asked.add(item.message_id); this.failed.set(item.message_id, "this session has no mailbox to read it from"); return; }
    if (this.pending?.id === item.message_id) return;
    if (this.pending) clearTimeout(this.pending.timer);
    const id = item.message_id;
    const start = () => {
      this.pending = undefined;
      if (this.closed || this.asked.has(id) || this.selected[this.tab] !== id) return;
      this.asked.add(id);
      load(item).then(full => {
        if (full) this.loaded.set(id, full);
        else this.failed.set(id, "it is no longer in the mailbox");
      }, error => { this.failed.set(id, oneLine(String(error instanceof Error ? error.message : error)).slice(0, 160)); })
        .finally(() => { if (!this.closed) { this.invalidate(); this.options.requestRender(); } });
    };
    const delay = this.full ? 0 : this.options.loadDelay ?? LOAD_DELAY_MS;
    if (delay <= 0) start();
    else this.pending = { id, timer: setTimeout(start, delay) };
  }

  private signature(width: number, body: number, items: readonly MailRecord[], item: MailRecord | undefined, now: number): string {
    const lists = this.options.lists();
    return [width, body, this.tab, this.full ? 1 : 0, this.scroll, this.from[this.tab], item?.message_id ?? "", item?.body === undefined ? 0 : 1,
      item ? this.failed.get(item.message_id) ?? "" : "", lists.inbox.length, lists.historyLoading ? 1 : 0, lists.historyError ?? "",
      lists.history ? 1 : 0, ...(this.full ? [] : items.map(entry => [entry.message_id, entry.state, entry.subject, age(entry.created_at, now)].join(":"))),
      item ? `${item.state}:${age(item.created_at, now)}` : ""].join("|");
  }

  render(width: number): string[] {
    const { measure, overlay } = this.options;
    const { columns, rows } = this.options.terminal();
    const size = readerSize(columns, rows);
    // The overlay's width is read before this render; a resized terminal is picked up on the next frame.
    if (overlay.width !== size.width) { overlay.width = size.width; this.options.requestRender(); }
    const items = this.list(), now = this.options.now?.() ?? Date.now();
    const { item, index } = this.current(items);
    if (!item && this.full) this.full = false;                // the message left; the list says what is there now
    this.ensure(item);
    const key = this.signature(width, size.body, items, item, now);
    if (this.cache?.key === key) return this.cache.lines;

    const inner = width - 4;
    const backend = this.options.backend === "ham" ? "HAM" : "local";
    const out: string[] = [];
    const header = item ? this.header(item, width, now) : [];
    let bodyHeight = size.body;
    if (this.full) {
      out.push(titleRule(width, ` ${fg("title", "mail", true)} ${fg("label", `${index + 1}/${items.length}`)} `,
        ` ${fg("label", `${TAB_LABEL[this.tab]} · ${backend}`)} `, measure), ...header);
      this.listRows = [0, 0]; this.listed = []; this.tabEnds = [];
    } else {
      const split = listSize(size.body);
      bodyHeight = split.body + HEADER - header.length;
      out.push(titleRule(width, ` ${fg("title", "mail", true)} `, ` ${fg("label", backend)} `, measure));
      out.push(row(this.tabs(items, index), width, measure));
      const top = out.length;
      out.push(...this.listLines(items, index, split.list, inner, now).map(line => row(line, width, measure)));
      this.listRows = [top, top + split.list];
      out.push(rule(width, ["├", "┤"]), ...header);
    }

    const failure = item ? this.failed.get(item.message_id) : undefined;
    const bodyKey = [item?.message_id ?? "", inner, item?.body === undefined ? 0 : 1, failure ?? ""].join("|");
    const body: [text: string, tone: Tone][] = this.wrapped?.key === bodyKey ? this.wrapped.rows : [];
    if (body !== this.wrapped?.rows && item) {
      const shown = bodyRows(item.body ?? item.preview ?? "", inner, measure);
      for (const text of shown.length ? shown : item.body === undefined ? [] : ["(empty)"]) body.push([text, "name"]);
      if (item.body === undefined) {
        if (shown.length) body.push(["", "name"]);
        body.push(failure ? [`The full text could not be loaded: ${failure}`, "warn"] : ["Loading the full text…", "label"]);
      }
    }
    this.wrapped = { key: bodyKey, rows: body };
    out.push(rule(width, ["├", "┤"]));
    this.bodyHeight = bodyHeight;
    this.total = body.length;
    this.scroll = Math.max(0, Math.min(this.scroll, Math.max(0, body.length - bodyHeight)));
    const view = body.slice(this.scroll, this.scroll + bodyHeight);
    for (const [text, tone] of view) out.push(row({ left: [[text, tone]] }, width, measure));
    for (let line = view.length; line < bodyHeight; line++) out.push(row({ left: [] }, width, measure));
    out.push(rule(width, ["├", "┤"]));
    const more = body.length > bodyHeight;
    const hints: Segment[] = this.full
      ? [[more ? "↑↓ scroll · " : "", "label"], [items.length > 1 ? "←→ other mail · " : "", "label"], ["esc list · q close", "label"]]
      : [["↑↓ choose · tab inbox/history · ", "label"], [more ? "pgup/pgdn scroll · " : "", "label"], [item ? "enter full view · " : "", "label"], ["esc close", "label"]];
    out.push(row({ left: hints, right: [[more ? `${this.scroll + 1}–${this.scroll + view.length} of ${body.length}` : "", "label"]] }, width, measure),
      rule(width, ["╰", "╯"]));
    // Keyed after the choice and the scroll position settled above, so the next unchanged frame matches.
    this.cache = { key: this.signature(width, size.body, items, item, now), lines: out };
    return out;
  }

  private header(item: MailRecord, width: number, now: number): string[] {
    const { measure } = this.options;
    const [mark, tone, word] = recordBadge(item);
    const out = [
      row({ left: [[mark, tone], [" "], [word, tone === "label" ? "name" : tone, true], ["  from ", "label"], [item.sender, "name", true]],
        right: [[item.message_id.slice(0, 8), "label"]] }, width, measure),
      row({ left: [["to ", "label"], [item.recipient || "this session", "name"], [`  ${item.direction === "out" ? "sent" : "received"}`, "label"],
        [` · ${item.state}${item.via ? ` via ${item.via}` : ""}`, "label"]] }, width, measure),
      row({ left: [[`${stamp(item.created_at)} · ${age(item.created_at, now)}`, "label"],
        [item.reply_to ? ` · ${item.urgency === "cancel" ? "cancels" : item.urgency === "amend" ? "adds to" : "replies to"} ${item.reply_to.slice(0, 8)}` : "", "label"],
        [item.thread_id && item.thread_id !== item.message_id ? ` · thread ${item.thread_id.slice(0, 8)}` : "", "label"]] }, width, measure),
    ];
    if (item.subject) out.push(row({ left: [[oneLine(item.subject), "title", true]] }, width, measure));
    return out;
  }

  private tabs(items: readonly MailRecord[], index: number): Line {
    const { measure } = this.options;
    const on = (tab: MailTab): [Tone, boolean] => this.tab === tab ? ["title", true] : ["label", false];
    const waiting = this.options.lists().inbox.length, count = waiting ? ` ${waiting}` : "";
    const inboxEnd = 2 + measure(`Inbox${count}`) + 2;
    this.tabEnds = [["inbox", inboxEnd], ["history", inboxEnd + 3 + measure("History") + 2]];
    return { left: [["Inbox", ...on("inbox")], [count, this.tab === "inbox" ? "name" : "label"], ["  ·  ", "dim"], ["History", ...on("history")]],
      right: [[items.length ? `${index + 1} of ${items.length}` : "", "label"]] };
  }

  private listLines(items: readonly MailRecord[], index: number, height: number, inner: number, now: number): Line[] {
    const { measure } = this.options;
    const lists = this.options.lists();
    const lines: Line[] = [];
    if (!items.length) {
      this.listed = [];
      if (this.tab === "inbox") lines.push({ left: [["No mail waiting", "name", true]] }, { left: [["Mail is handled when this session is idle", "label"]] });
      else if (lists.historyError) lines.push({ left: [["History unavailable", "crit", true]] }, { left: [[oneLine(lists.historyError), "label"]] });
      else if (!lists.history || lists.historyLoading) lines.push({ left: [["Loading history…", "label"]] });
      else lines.push({ left: [["No mail yet", "name", true]] }, { left: [["Mail this session receives or sends is listed here", "label"]] });
    } else {
      const start = windowStart(index, items.length, this.from[this.tab], height);
      this.from[this.tab] = start;
      const shown = items.slice(start, start + height);
      this.listed = shown.map(item => item.message_id);
      for (const item of shown) {
        const chosen = item.message_id === this.selected[this.tab];
        const [mark, tone, word] = recordBadge(item);
        const urgent = item.urgency !== null;
        const party = item.direction === "out" ? item.recipient : item.sender;
        lines.push({
          left: [[chosen ? "›" : " ", "ok"], [" "], [this.tab === "history" ? (item.direction === "out" ? "→" : "←") : mark, tone], [" "],
            [word.padEnd(6), urgent ? tone : "label"], [" "], [fit(who(party), SENDER, measure), "name", chosen], [" "],
            [oneLine(item.subject || item.body || item.preview || ""), chosen ? "name" : "label"]],
          right: [[age(item.created_at, now), "label"]],
        });
      }
      if (lists.historyError && this.tab === "history" && lines.length < height) lines.push({ left: [["  "], [`refresh failed: ${oneLine(lists.historyError)}`, "warn"]] });
    }
    while (lines.length < height) lines.push({ left: [] });
    return lines.slice(0, Math.max(height, 0)).map(line => ({ ...line, left: line.left.map(([text, ...rest]): Segment => [clipTo(text, inner), ...rest]) }));
  }

  private showTab(tab: MailTab): void {
    if (tab === this.tab) return;
    this.tab = tab; this.scroll = 0;
    this.options.tabbed?.(tab);
  }
  private move(lines: number): void { this.scroll = Math.max(0, Math.min(this.scroll + lines, Math.max(0, this.total - this.bodyHeight))); }
  private step(direction: number): void {
    const items = this.list();
    const index = items.findIndex(item => item.message_id === this.selected[this.tab]);
    const next = items[Math.max(0, Math.min(items.length - 1, index + direction))];
    if (!next || next.message_id === this.selected[this.tab]) return;
    this.selected[this.tab] = next.message_id; this.scroll = 0;
  }

  handleInput(data: string): void {
    const is = (...keys: ReaderKey[]) => keys.some(key => this.options.matches(data, key));
    const page = Math.max(1, this.bodyHeight - 1);
    if (is("ctrl+c", "q")) return this.options.close();
    if (this.full) {
      if (is("escape", "enter")) { this.full = false; this.scroll = 0; }
      else if (is("up", "k")) this.move(-1);
      else if (is("down", "j")) this.move(1);
      else if (is("left", "h", "p")) this.step(-1);
      else if (is("right", "l", "n")) this.step(1);
      else if (!this.scrollKeys(is, page)) return;
    } else {
      if (is("escape")) return this.options.close();
      if (is("enter")) { if (this.selected[this.tab] && this.list().length) { this.full = true; this.scroll = 0; } }
      else if (is("up", "k")) this.step(-1);
      else if (is("down", "j")) this.step(1);
      else if (is("tab", "shift+tab", "left", "right", "h", "l")) this.showTab(this.tab === "inbox" ? "history" : "inbox");
      else if (!this.scrollKeys(is, page)) return;
    }
    this.options.requestRender();
  }
  private scrollKeys(is: (...keys: ReaderKey[]) => boolean, page: number): boolean {
    if (is("pageUp")) this.move(-page);
    else if (is("pageDown", "space")) this.move(page);
    else if (is("home", "g")) this.scroll = 0;
    else if (is("end", "shift+g")) this.move(this.total);
    else return false;
    return true;
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult {
    const inList = !this.full && event.y >= this.listRows[0] && event.y < this.listRows[1];
    if (event.type === "wheel" && event.wheelDelta) {
      if (inList) this.step(Math.sign(event.wheelDelta));
      else this.move(Math.sign(event.wheelDelta) * 3);
      return { handled: true, render: true };
    }
    if (!this.full && event.type === "press" && event.button === "left") {
      if (event.y === 1) {
        const hit = this.tabEnds.find(([, end]) => event.x < end);
        if (hit) this.showTab(hit[0]);
        return { handled: true, render: true };
      }
      const id = inList ? this.listed[event.y - this.listRows[0]] : undefined;
      // As in the panel: the first click chooses a row, a click on the chosen row opens it in the full view.
      if (id && id !== this.selected[this.tab]) { this.selected[this.tab] = id; this.scroll = 0; }
      else if (id) { this.full = true; this.scroll = 0; }
      return { handled: true, render: true };
    }
    // Swallow the rest: a click on the reader never reaches the transcript underneath.
    return { handled: true, render: false };
  }
}

/** Segments are clipped by `row`; this only keeps absurdly long untrusted text from being measured whole. */
const clipTo = (text: string, inner: number) => text.length > inner * 4 ? text.slice(0, inner * 4) : text;
