/**
 * Full-text reader: a modal overlay in the panel's frame and palette that shows one message
 * without shortening it and steps through the list it was opened from (the waiting mail or the
 * history). View only: reading never acknowledges mail.
 */
import type { OverlayOptions, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { age, recordBadge } from "./board.ts";
import { fg, oneLine, row, rule, titleRule, wrap, type Line, type Measure, type Tone } from "./palette.ts";
import type { MailRecord } from "./types.ts";

export const READER_WIDTH = 100;
const BODY_MAX = 40;
/** Rows of the frame around the body: title, four header rows at most, two rules, footer, bottom. */
const CHROME = 10;

/** The reader's width and body height for a terminal: as wide as text reads well, never the whole screen. */
export function readerSize(columns: number, rows: number): { width: number; body: number } {
  return { width: Math.max(40, Math.min(READER_WIDTH, columns - 4)), body: Math.max(4, Math.min(BODY_MAX, rows - CHROME - 4)) };
}
export function readerOptions(columns: number, rows: number): OverlayOptions {
  return { anchor: "center", width: readerSize(columns, rows).width };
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

export type ReaderKey = "escape" | "enter" | "up" | "down" | "left" | "right" | "pageUp" | "pageDown" | "home" | "end" | "space"
  | "q" | "j" | "k" | "h" | "l" | "n" | "p" | "g" | "shift+g" | "ctrl+c";

export class MailReader {
  private readonly items: MailRecord[];
  private index: number;
  private scroll = 0;
  private bodyHeight = 0;
  private total = 0;
  private readonly asked = new Set<string>();
  private readonly failed = new Map<string, string>();
  /** The last frame and what it was drawn from: pi draws overlays on every frame. */
  private cache?: { key: string; lines: string[] };
  /** The wrapped body of the shown message: scrolling slices it instead of wrapping the text again. */
  private wrapped?: { key: string; rows: [text: string, tone: Tone][] };

  constructor(private readonly options: {
    items: readonly MailRecord[];
    index: number;
    /** Where the list came from, shown in the title. */
    label: string;
    backend: "ham" | "local";
    /** Fetches the full message when the list only had a preview. */
    load?: (item: MailRecord) => Promise<MailRecord | undefined>;
    overlay: OverlayOptions;
    terminal: () => { columns: number; rows: number };
    measure: Measure;
    matches: (data: string, key: ReaderKey) => boolean;
    requestRender: () => void;
    close: () => void;
    now?: () => number;
  }) {
    this.items = options.items.map(item => ({ ...item }));
    this.index = Math.max(0, Math.min(this.items.length - 1, options.index));
    this.ensure();
  }

  invalidate(): void { this.cache = this.wrapped = undefined; }

  private get current(): MailRecord { return this.items[this.index]; }

  /** Ask for the full text once per message; the preview is shown until it arrives. */
  private ensure(): void {
    const item = this.current, load = this.options.load;
    if (!item || item.body !== undefined || this.asked.has(item.message_id)) return;
    this.asked.add(item.message_id);
    if (!load) { this.failed.set(item.message_id, "this session has no mailbox to read it from"); return; }
    load(item).then(full => {
      if (full) Object.assign(item, full, { subject: full.subject || item.subject, direction: item.direction,
        reply_to: full.reply_to ?? item.reply_to });
      else this.failed.set(item.message_id, "it is no longer in the mailbox");
    }, error => { this.failed.set(item.message_id, oneLine(String(error instanceof Error ? error.message : error)).slice(0, 160)); })
      .finally(() => { this.invalidate(); this.options.requestRender(); });
  }

  render(width: number): string[] {
    const { measure, overlay } = this.options;
    const { columns, rows } = this.options.terminal();
    const size = readerSize(columns, rows);
    // The overlay's width is read before this render; a resized terminal is picked up on the next frame.
    if (overlay.width !== size.width) { overlay.width = size.width; this.options.requestRender(); }
    const item = this.current, now = this.options.now?.() ?? Date.now();
    const failure = item ? this.failed.get(item.message_id) : undefined;
    const key = () => [width, size.body, this.index, this.scroll, item?.body === undefined ? 0 : 1, failure ?? "",
      item ? `${item.state}:${age(item.created_at, now)}` : ""].join("|");
    if (this.cache?.key === key()) return this.cache.lines;

    const inner = width - 4;
    const title = ` ${fg("title", "mail", true)} ${fg("label", this.items.length ? `${this.index + 1}/${this.items.length}` : "")} `;
    const note = ` ${fg("label", `${this.options.label} · ${this.options.backend === "ham" ? "HAM" : "local"}`)} `;
    const out = [titleRule(width, title, note, measure)];
    const bodyKey = [item?.message_id ?? "", inner, item?.body === undefined ? 0 : 1, failure ?? ""].join("|");
    const body: [text: string, tone: Tone][] = this.wrapped?.key === bodyKey ? this.wrapped.rows : [];
    const fresh = body !== this.wrapped?.rows;
    if (!item) { if (fresh) body.push(["No mail to read", "label"]); }
    else {
      const [mark, tone, word] = recordBadge(item);
      out.push(row({ left: [[mark, tone], [" "], [word, tone === "label" ? "name" : tone, true], ["  from ", "label"], [item.sender, "name", true]],
        right: [[item.message_id.slice(0, 8), "label"]] }, width, measure));
      out.push(row({ left: [["to ", "label"], [item.recipient || "this session", "name"], [`  ${item.direction === "out" ? "sent" : "received"}`, "label"],
        [` · ${item.state}${item.via ? ` via ${item.via}` : ""}`, "label"]] }, width, measure));
      out.push(row({ left: [[`${stamp(item.created_at)} · ${age(item.created_at, now)}`, "label"],
        [item.reply_to ? ` · ${item.urgency === "cancel" ? "cancels" : item.urgency === "amend" ? "adds to" : "replies to"} ${item.reply_to.slice(0, 8)}` : "", "label"],
        [item.thread_id && item.thread_id !== item.message_id ? ` · thread ${item.thread_id.slice(0, 8)}` : "", "label"]] }, width, measure));
      if (item.subject) out.push(row({ left: [[oneLine(item.subject), "title", true]] }, width, measure));
      if (fresh) {
        const shown = bodyRows(item.body ?? item.preview ?? "", inner, measure);
        for (const text of shown.length ? shown : item.body === undefined ? [] : ["(empty)"]) body.push([text, "name"]);
        if (item.body === undefined) {
          if (shown.length) body.push(["", "name"]);
          body.push(failure ? [`The full text could not be loaded: ${failure}`, "warn"] : ["Loading the full text…", "label"]);
        }
      }
    }
    if (fresh) this.wrapped = { key: bodyKey, rows: body };
    out.push(rule(width, ["├", "┤"]));
    this.bodyHeight = size.body;
    this.total = body.length;
    this.scroll = Math.max(0, Math.min(this.scroll, Math.max(0, body.length - size.body)));
    const view = body.slice(this.scroll, this.scroll + size.body);
    for (const [text, tone] of view) out.push(row({ left: [[text, tone]] }, width, measure));
    for (let index = view.length; index < size.body; index++) out.push(row({ left: [] }, width, measure));
    out.push(rule(width, ["├", "┤"]));
    const more = body.length > size.body;
    const hints: Line = {
      left: [[more ? "↑↓ scroll · " : "", "label"], [this.items.length > 1 ? "←→ other mail · " : "", "label"], ["esc close", "label"]],
      right: [[more ? `${this.scroll + 1}–${this.scroll + view.length} of ${body.length}` : "", "label"]],
    };
    out.push(row(hints, width, measure), rule(width, ["╰", "╯"]));
    // Keyed after the scroll position was clamped above, so the next unchanged frame matches.
    this.cache = { key: key(), lines: out };
    return out;
  }

  private move(lines: number): void { this.scroll = Math.max(0, Math.min(this.scroll + lines, Math.max(0, this.total - this.bodyHeight))); }
  private step(direction: number): void {
    const next = Math.max(0, Math.min(this.items.length - 1, this.index + direction));
    if (next === this.index) return;
    this.index = next; this.scroll = 0;
    this.ensure();
  }

  handleInput(data: string): void {
    const is = (...keys: ReaderKey[]) => keys.some(key => this.options.matches(data, key));
    const page = Math.max(1, this.bodyHeight - 1);
    if (is("escape", "q", "enter", "ctrl+c")) return this.options.close();
    if (is("up", "k")) this.move(-1);
    else if (is("down", "j")) this.move(1);
    else if (is("pageUp")) this.move(-page);
    else if (is("pageDown", "space")) this.move(page);
    else if (is("home", "g")) this.scroll = 0;
    else if (is("end", "shift+g")) this.move(this.total);
    else if (is("left", "h", "p")) this.step(-1);
    else if (is("right", "l", "n")) this.step(1);
    else return;
    this.options.requestRender();
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult {
    if (event.type === "wheel" && event.wheelDelta) { this.move(Math.sign(event.wheelDelta) * 3); return { handled: true, render: true }; }
    // Swallow the rest: a click on the reader never reaches the transcript underneath.
    return { handled: true, render: false };
  }
}
