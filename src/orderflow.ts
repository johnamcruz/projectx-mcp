/**
 * Order flow from the ProjectX market hub: pure parsing, the L2 book, per-minute
 * aggregation, quote OFI, footprints and cumulative delta. No I/O, no clock:
 * every time is passed in, so all of it is unit-tested with plain values.
 */
import { tradingDayStart } from "./risk.js";
import { snapToTick } from "./ticks.js";
import { LEVEL_FLOW } from "./levelflow.js";

export const MINUTE_MS = 60_000;

/**
 * GatewayTrade `type` → aggressor side, per the ProjectX TradeLogType docs:
 * 0 = Buy (the aggressor lifted the ask), 1 = Sell (the aggressor hit the bid).
 * UNVERIFIED against the live hub. Any other type has no side: it counts in
 * volume, trades and VWAP but not in buy/sell volume or the footprint.
 */
export const TRADE_SIDE_BY_TYPE: Readonly<Record<number, Side>> = Object.freeze({ 0: "buy", 1: "sell" });

/** GatewayDepth `type` (ProjectX DomType). UNVERIFIED against the live hub. */
export const DOM_TYPE = Object.freeze({
  Unknown: 0,
  Ask: 1,
  Bid: 2,
  BestAsk: 3,
  BestBid: 4,
  Trade: 5,
  Reset: 6,
  Low: 7,
  High: 8,
  NewBestBid: 9,
  NewBestAsk: 10,
  Fill: 11,
});

const ASK_TYPES: ReadonlySet<number> = new Set([DOM_TYPE.Ask, DOM_TYPE.BestAsk, DOM_TYPE.NewBestAsk]);
const BID_TYPES: ReadonlySet<number> = new Set([DOM_TYPE.Bid, DOM_TYPE.BestBid, DOM_TYPE.NewBestBid]);
const BEST_TYPES: ReadonlySet<number> = new Set([DOM_TYPE.BestAsk, DOM_TYPE.NewBestAsk, DOM_TYPE.BestBid, DOM_TYPE.NewBestBid]);

export type Side = "buy" | "sell";

export interface Print {
  /** Exchange time (ms); the receive time when the timestamp was unusable. */
  t: number;
  price: number;
  size: number;
  /** Aggressor side; null for a trade type with no known side. */
  side: Side | null;
  /** The exchange timestamp was unusable and `t` is the receive time. */
  badTimestamp?: boolean;
  /** An opening auction print (`openingAuction`): no side, matched in the auction; set by the feed. */
  auction?: boolean;
}

export interface DepthEntry {
  t: number;
  type: number;
  price: number;
  volume: number;
  badTimestamp?: boolean;
}

/** A timestamp more than this far from the receive time is treated as unusable. */
export const MAX_CLOCK_SKEW_MS = 60_000;

/** An ISO time must say its offset (`Z` or `+hh:mm`); a local time without one is ambiguous. */
const HAS_OFFSET = /(?:Z|[+-]\d{2}(?::?\d{2})?)$/i;

/**
 * A hub timestamp in ms: an ISO string with an explicit offset, or epoch ms.
 * Anything else, or a time more than MAX_CLOCK_SKEW_MS from the receive time,
 * is bad: the receive time is used instead and the caller counts it.
 */
export function parseTimestamp(value: unknown, receivedAt: number): { t: number; bad: boolean } {
  const t = typeof value === "number" ? value : typeof value === "string" && HAS_OFFSET.test(value.trim()) ? Date.parse(value) : NaN;
  if (!Number.isFinite(t) || Math.abs(t - receivedAt) > MAX_CLOCK_SKEW_MS) return { t: receivedAt, bad: true };
  return { t, bad: false };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const asList = (payload: unknown): unknown[] => (Array.isArray(payload) ? payload : [payload]);

export interface Parsed<T> {
  items: T[];
  /** Items that were not usable (wrong shape, non-numeric price or size). */
  skipped: number;
  badTimestamps: number;
}

/** GatewayTrade payload (an array or one item of {symbolId, price, timestamp, type, volume}). Never throws. */
export function parseTrades(payload: unknown, receivedAt: number): Parsed<Print> {
  const out: Parsed<Print> = { items: [], skipped: 0, badTimestamps: 0 };
  for (const raw of asList(payload)) {
    if (!isObj(raw) || !finite(raw.price) || !finite(raw.volume) || raw.volume <= 0 || raw.price <= 0) {
      out.skipped++;
      continue;
    }
    const ts = parseTimestamp(raw.timestamp, receivedAt);
    if (ts.bad) out.badTimestamps++;
    const side = typeof raw.type === "number" ? (TRADE_SIDE_BY_TYPE[raw.type] ?? null) : null;
    out.items.push({ t: ts.t, price: raw.price, size: raw.volume, side, ...(ts.bad ? { badTimestamp: true } : {}) });
  }
  return out;
}

/** GatewayDepth payload (an array or one item of {timestamp, type, price, volume, currentVolume}). Never throws. */
export function parseDepth(payload: unknown, receivedAt: number): Parsed<DepthEntry> {
  const out: Parsed<DepthEntry> = { items: [], skipped: 0, badTimestamps: 0 };
  for (const raw of asList(payload)) {
    if (!isObj(raw) || !finite(raw.type)) {
      out.skipped++;
      continue;
    }
    const reset = raw.type === DOM_TYPE.Reset;
    if (!reset && (!finite(raw.price) || !finite(raw.volume) || raw.volume < 0)) {
      out.skipped++;
      continue;
    }
    const ts = parseTimestamp(raw.timestamp, receivedAt);
    if (ts.bad) out.badTimestamps++;
    if (reset) {
      out.items.push({ t: ts.t, type: raw.type, price: 0, volume: 0, ...(ts.bad ? { badTimestamp: true } : {}) });
      continue;
    }
    out.items.push({ t: ts.t, type: raw.type, price: raw.price as number, volume: raw.volume as number, ...(ts.bad ? { badTimestamp: true } : {}) });
  }
  return out;
}

/** Fixed-capacity ring buffer: pushing past the cap drops the oldest item. */
export class Ring<T> {
  private readonly buf: T[] = [];
  private start = 0;

  constructor(readonly cap: number) {}

  get length(): number {
    return this.buf.length;
  }

  push(item: T): void {
    if (this.buf.length < this.cap) this.buf.push(item);
    else {
      this.buf[this.start] = item;
      this.start = (this.start + 1) % this.cap;
    }
  }

  /** Oldest → newest. */
  toArray(): T[] {
    return [...this.buf.slice(this.start), ...this.buf.slice(0, this.start)];
  }

  /** The newest `n` items, oldest → newest. */
  last(n: number): T[] {
    if (n <= 0) return [];
    const all = this.toArray();
    return all.slice(Math.max(0, all.length - n));
  }

  latest(): T | undefined {
    if (!this.buf.length) return undefined;
    return this.buf[(this.start + this.buf.length - 1) % this.buf.length];
  }

  clear(): void {
    this.buf.length = 0;
    this.start = 0;
  }
}

export interface Level {
  price: number;
  size: number;
}

export interface LevelChange {
  t: number;
  side: "bid" | "ask" | null;
  price: number | null;
  size: number;
  prevSize: number;
  type: number;
}

/** Most price levels kept per side; the farthest from the best is dropped beyond it. */
export const MAX_BOOK_LEVELS = 1000;

/**
 * Per-contract L2 book: price → size per side, from GatewayDepth. Reset clears
 * it; a level with size 0 is removed; Trade, Fill, Low, High and Unknown don't
 * touch it. A BestBid/NewBestBid at P removes bids above P (and BestAsk /
 * NewBestAsk at P removes asks below P), since those levels are no longer there.
 * Sizes come from `volume` (UNVERIFIED: `currentVolume` is not used).
 *
 * The book is `valid` only once a level with size on each side arrived since
 * the last reset or reconnect; with one side only it is `partial`.
 */
export class Book {
  readonly bids = new Map<number, number>();
  readonly asks = new Map<number, number>();
  private seenBid = false;
  private seenAsk = false;
  private afterReset = false;
  /** True once the book became valid right after a Reset (a Reset-led snapshot). */
  snapshot = false;
  /** Receive time of the last depth entry applied (any type). */
  lastUpdate: number | null = null;

  /** Both sides seen since the last reset or reconnect. */
  get valid(): boolean {
    return this.seenBid && this.seenAsk;
  }

  /** Levels arrived since the last reset, but only on one side. */
  get partial(): boolean {
    return !this.valid && (this.seenBid || this.seenAsk);
  }

  clear(): void {
    this.bids.clear();
    this.asks.clear();
    this.seenBid = this.seenAsk = false;
    this.afterReset = false;
    this.snapshot = false;
  }

  apply(e: DepthEntry, at: number): LevelChange[] {
    this.lastUpdate = at;
    if (e.type === DOM_TYPE.Reset) {
      this.clear();
      this.afterReset = true;
      return [{ t: at, side: null, price: null, size: 0, prevSize: 0, type: e.type }];
    }
    const isAsk = ASK_TYPES.has(e.type);
    if (!isAsk && !BID_TYPES.has(e.type)) return [];
    const side = isAsk ? this.asks : this.bids;
    const name = isAsk ? "ask" : "bid";
    const changes: LevelChange[] = [];
    const set = (price: number, size: number, type: number) => {
      const prev = side.get(price) ?? 0;
      if (size === 0) side.delete(price);
      else side.set(price, size);
      if (prev !== size) changes.push({ t: at, side: name, price, size, prevSize: prev, type });
    };
    if (BEST_TYPES.has(e.type) && e.volume > 0) {
      for (const p of [...side.keys()]) if (isAsk ? p < e.price : p > e.price) set(p, 0, e.type);
    }
    set(e.price, e.volume, e.type);
    if (e.volume > 0) {
      const wasValid = this.valid;
      if (isAsk) this.seenAsk = true;
      else this.seenBid = true;
      if (!wasValid && this.valid && this.afterReset) this.snapshot = true;
    }
    if (side.size > MAX_BOOK_LEVELS) {
      const far = [...side.keys()].sort((a, b) => (isAsk ? b - a : a - b));
      // A pruned level leaves the book like any other removal: its change is recorded (get_level_flow counts it).
      for (const p of far.slice(0, side.size - MAX_BOOK_LEVELS)) set(p, 0, e.type);
    }
    return changes;
  }

  /** Top `n` levels of a side, best first (bids high→low, asks low→high). */
  levels(which: "bid" | "ask", n = Infinity): Level[] {
    const side = which === "bid" ? this.bids : this.asks;
    return [...side.entries()]
      .sort((a, b) => (which === "bid" ? b[0] - a[0] : a[0] - b[0]))
      .slice(0, n)
      .map(([price, size]) => ({ price, size }));
  }

  best(which: "bid" | "ask"): Level | null {
    const side = which === "bid" ? this.bids : this.asks;
    let best: Level | null = null;
    for (const [price, size] of side) {
      if (!best || (which === "bid" ? price > best.price : price < best.price)) best = { price, size };
    }
    return best;
  }

  /** (bidSize - askSize) / (bidSize + askSize) over the top n levels; null without a valid book or size. */
  imbalance(n: number): number | null {
    if (!this.valid) return null;
    const b = this.levels("bid", n).reduce((s, l) => s + l.size, 0);
    const a = this.levels("ask", n).reduce((s, l) => s + l.size, 0);
    return b + a > 0 ? (b - a) / (b + a) : null;
  }
}

/** One L1 (top of book) state; sizes are null when only the quote feed had it. */
export interface L1Event {
  t: number;
  bid: number | null;
  bidSize: number | null;
  ask: number | null;
  askSize: number | null;
  source: "depth" | "quote";
}

/**
 * One event's order-flow imbalance (Cont, Kukanov & Stoikov 2014, "The Price
 * Impact of Order Book Events", eq. 2):
 *   e_n = 1{Pb_n >= Pb_n-1} qb_n - 1{Pb_n <= Pb_n-1} qb_n-1
 *       - 1{Pa_n <= Pa_n-1} qa_n + 1{Pa_n >= Pa_n-1} qa_n-1
 * Null when either state lacks a price or a size.
 */
export function ofiEvent(prev: L1Event, cur: L1Event): number | null {
  const v = [prev.bid, prev.bidSize, prev.ask, prev.askSize, cur.bid, cur.bidSize, cur.ask, cur.askSize];
  if (v.some((x) => x === null)) return null;
  const [pb, qb0, pa, qa0, b, qb, a, qa] = v as number[];
  return (b >= pb ? qb : 0) - (b <= pb ? qb0 : 0) - (a <= pa ? qa : 0) + (a >= pa ? qa0 : 0);
}

/** OFI summed over consecutive events (the per-minute quote OFI). */
export function quoteOfi(events: L1Event[]): number {
  let sum = 0;
  for (let i = 1; i < events.length; i++) sum += ofiEvent(events[i - 1], events[i]) ?? 0;
  return sum;
}

/** Mutable per-minute accumulator. */
export interface MinuteBucket {
  t: number;
  bv: number;
  sv: number;
  volume: number;
  trades: number;
  pv: number;
  high: number | null;
  low: number | null;
  maxPrint: number | null;
  /** print size → [buy volume, sell volume], so any large-print threshold can be applied later. */
  sizes: Map<number, [number, number]>;
  /** price → [bid-side volume (sell aggressor), ask-side volume (buy aggressor)]. */
  vap: Map<number, [number, number]>;
  ofiQuote: number;
  ofiEvents: number;
  /** ∫ book imbalance dt and the ms the book was valid during the minute. */
  imbArea: number;
  imbMs: number;
  /** Prints or depth entries in this minute whose exchange timestamp was unusable. */
  badTimestamps: number;
  /** Volume of prints with no known aggressor side (opening auction prints excepted). */
  sidelessVolume: number;
  /** Volume of opening auction prints: no side, counted in volume only, and not a gap in the minute. */
  auctionVolume: number;
  /** GatewayQuote session volume: samples received in this minute, the value before the first one, and the last one. */
  qvSamples: number;
  qvOpen: number | null;
  qvClose: number | null;
  /** Last quote volume received within the lag window after the minute's start (null: none, so it equals qvOpen). */
  qvWin: number | null;
  /** The quote's lastPrice changed during the minute (in a way the prints don't explain). */
  lastPriceChanged: boolean;
  /** Exchange time and price of the minute's latest print. */
  lastPrintT: number | null;
  lastPrintPrice: number | null;
}

export const minuteOf = (t: number) => Math.floor(t / MINUTE_MS) * MINUTE_MS;

export function newBucket(t: number): MinuteBucket {
  return { t: minuteOf(t), bv: 0, sv: 0, volume: 0, trades: 0, pv: 0, high: null, low: null, maxPrint: null, sizes: new Map(), vap: new Map(), ofiQuote: 0, ofiEvents: 0, imbArea: 0, imbMs: 0, badTimestamps: 0, sidelessVolume: 0, auctionVolume: 0, qvSamples: 0, qvOpen: null, qvClose: null, qvWin: null, lastPriceChanged: false, lastPrintT: null, lastPrintPrice: null };
}

const key = (price: number) => Number(price.toFixed(10));

export function addPrint(b: MinuteBucket, p: Print): void {
  b.volume += p.size;
  b.trades += 1;
  b.pv += p.price * p.size;
  b.high = b.high === null ? p.price : Math.max(b.high, p.price);
  b.low = b.low === null ? p.price : Math.min(b.low, p.price);
  b.maxPrint = b.maxPrint === null ? p.size : Math.max(b.maxPrint, p.size);
  if (b.lastPrintT === null || p.t >= b.lastPrintT) {
    b.lastPrintT = p.t;
    b.lastPrintPrice = p.price;
  }
  if (p.badTimestamp) b.badTimestamps += 1;
  if (!p.side) {
    if (p.auction) b.auctionVolume += p.size;
    else b.sidelessVolume += p.size;
    return;
  }
  if (p.side === "buy") b.bv += p.size;
  else b.sv += p.size;
  const s = b.sizes.get(p.size) ?? [0, 0];
  s[p.side === "buy" ? 0 : 1] += p.size;
  b.sizes.set(p.size, s);
  const k = key(p.price);
  const v = b.vap.get(k) ?? [0, 0];
  v[p.side === "buy" ? 1 : 0] += p.size;
  b.vap.set(k, v);
}

/** The shortest time from one trading-day start to the next (a 24 h day shortened by a DST change). */
const TRADING_DAY_MIN_MS = 23 * 3_600_000;

/** The trading day's first print as one feed saw it. */
export interface SessionOpen {
  /** The trading-day start (17:00 America/Chicago, `tradingDayStart`), ms. */
  session: number;
  /**
   * Exchange time of the trading day's first print; null when it is not an opening auction print or the feed can't
   * know it is the first: the first print had a side or an unusable timestamp, or the feed was not live from the
   * trading-day start on.
   */
  t: number | null;
}

/**
 * Whether `p` is an opening auction print, and the feed's open state after it. The CME opens every trading day with
 * an auction: the opening print is matched in the auction (the uncross), not by an aggressor, so it is neither a
 * buy nor a sell. An opening auction print is a print with no side (no flag) and a usable timestamp whose exchange
 * time is that of the trading day's first print (the first print received at or after 17:00 CT), when that first print
 * had no side and a usable timestamp too and the feed can show it saw everything since the trading-day start
 * (`liveFrom(session, first print)`). Prints at that same exchange time are all of it. Any other sideless print is
 * not. A print with a side keeps it: the rule never overrides a flag, and a flagged first print means the day has no
 * opening auction print. A print of an earlier trading day than the state's changes nothing (the 23 h shortcut maps
 * it to the state's day, where its time is not the first print's).
 */
export function openingAuction(open: SessionOpen | null, p: Print, liveFrom: (session: number, first: Print) => boolean): { open: SessionOpen | null; auction: boolean } {
  // The next trading day starts at least 23 h after this one (a DST change): no calendar lookup on every print.
  const same = open !== null && p.t < open.session + TRADING_DAY_MIN_MS;
  const session = same ? open.session : tradingDayStart(new Date(p.t)).getTime();
  const o = open && open.session === session ? open : { session, t: p.side === null && !p.badTimestamp && liveFrom(session, p) ? p.t : null };
  return { open: o, auction: p.side === null && !p.badTimestamp && o.t !== null && p.t === o.t };
}

/** A finished (or in-progress) minute in plain, serializable form: what live and recorded data share. */
export interface MinuteRecord {
  t: number;
  bv: number;
  sv: number;
  volume: number;
  trades: number;
  vwap: number | null;
  high: number | null;
  low: number | null;
  maxPrint: number | null;
  /** [size, buy volume, sell volume] */
  sizes: Array<[number, number, number]>;
  /** [price, bid-side volume, ask-side volume] */
  vap: Array<[number, number, number]>;
  ofiQuote: number | null;
  bookImbalance: number | null;
  badTimestamps: number;
  sidelessVolume: number;
  /** Volume of opening auction prints (in `volume`, not in `bv`/`sv`). */
  auctionVolume: number;
  complete: boolean;
  source: "live" | "recorded";
}

/**
 * The record of a minute. `covered` is the feed's verdict (minuteComplete); the
 * minute is complete only if, in addition, no timestamp in it was unusable and
 * every print had a known side or was an opening auction print.
 */
export function recordOf(b: MinuteBucket, covered: boolean): MinuteRecord {
  return {
    t: b.t,
    bv: b.bv,
    sv: b.sv,
    volume: b.volume,
    trades: b.trades,
    vwap: b.volume > 0 ? Number((b.pv / b.volume).toFixed(10)) : null,
    high: b.high,
    low: b.low,
    maxPrint: b.maxPrint,
    sizes: [...b.sizes].map(([s, [buy, sell]]) => [s, buy, sell]),
    vap: [...b.vap].map(([p, [bid, ask]]) => [p, bid, ask]),
    // No book seen during the minute: OFI and imbalance are unknown, not zero.
    ofiQuote: b.imbMs > 0 || b.ofiEvents > 0 ? b.ofiQuote : null,
    bookImbalance: b.imbMs > 0 ? b.imbArea / b.imbMs : null,
    badTimestamps: b.badTimestamps,
    sidelessVolume: b.sidelessVolume,
    auctionVolume: b.auctionVolume,
    complete: covered && b.badTimestamps === 0 && b.sidelessVolume === 0,
    source: "live",
  };
}

const num = (v: unknown): number | null => (finite(v) ? v : null);
const triples = (v: unknown): Array<[number, number, number]> =>
  Array.isArray(v) ? (v.filter((x) => Array.isArray(x) && x.length === 3 && x.every(finite)) as Array<[number, number, number]>) : [];

/** A recorded JSONL line back into a record; null when it is not one. */
export function parseRecordLine(line: string): MinuteRecord | null {
  let o: unknown;
  try {
    o = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isObj(o)) return null;
  const t = typeof o.t === "string" ? Date.parse(o.t) : NaN;
  if (!Number.isFinite(t) || !finite(o.bv) || !finite(o.sv) || o.complete !== true) return null;
  return {
    t,
    bv: o.bv,
    sv: o.sv,
    volume: num(o.volume) ?? o.bv + o.sv,
    trades: num(o.trades) ?? 0,
    vwap: num(o.vwap),
    high: num(o.high),
    low: num(o.low),
    maxPrint: num(o.maxPrint),
    sizes: triples(o.sizes),
    vap: triples(o.vap),
    ofiQuote: num(o.ofiQuote),
    bookImbalance: num(o.bookImbalance),
    badTimestamps: num(o.badTimestamps) ?? 0,
    sidelessVolume: num(o.sidelessVolume) ?? 0,
    auctionVolume: num(o.auctionVolume) ?? 0,
    complete: true,
    source: "recorded",
  };
}

export interface MinuteRow {
  t: string;
  bv: number;
  sv: number;
  delta: number;
  volume: number;
  trades: number;
  vwap: number | null;
  high: number | null;
  low: number | null;
  maxPrint: number | null;
  largeBuyVolume: number;
  largeSellVolume: number;
  ofiTrades: number | null;
  ofiQuote: number | null;
  bookImbalance: number | null;
  badTimestamps: number;
  sidelessVolume: number;
  /** Volume of opening auction prints; present only when above 0. */
  auctionVolume?: number;
  complete: boolean;
  /** Session cumulative delta through this minute; null when any minute since the session start is unknown. */
  cumDelta: number | null;
  source: "live" | "recorded";
}

/** The row a tool returns for a record, with large prints at `largePrint` contracts or more. */
export function rowOf(r: MinuteRecord, largePrint: number, cumDelta: number | null): MinuteRow {
  let largeBuyVolume = 0;
  let largeSellVolume = 0;
  for (const [size, buy, sell] of r.sizes) {
    if (size >= largePrint) {
      largeBuyVolume += buy;
      largeSellVolume += sell;
    }
  }
  return {
    t: new Date(r.t).toISOString(),
    bv: r.bv,
    sv: r.sv,
    delta: r.bv - r.sv,
    volume: r.volume,
    trades: r.trades,
    vwap: r.vwap,
    high: r.high,
    low: r.low,
    maxPrint: r.maxPrint,
    largeBuyVolume,
    largeSellVolume,
    ofiTrades: r.bv + r.sv > 0 ? (r.bv - r.sv) / (r.bv + r.sv) : null,
    ofiQuote: r.ofiQuote,
    bookImbalance: r.bookImbalance,
    badTimestamps: r.badTimestamps,
    sidelessVolume: r.sidelessVolume,
    ...(r.auctionVolume > 0 ? { auctionVolume: r.auctionVolume } : {}),
    complete: r.complete,
    cumDelta,
    source: r.source,
  };
}

/** The JSONL line the recorder writes for a complete minute. */
export function recordLine(r: MinuteRecord, largePrint: number): string {
  const { cumDelta: _c, source: _s, ...row } = rowOf(r, largePrint, null);
  return JSON.stringify({ ...row, sizes: r.sizes, vap: r.vap });
}

/** The CSV line a consumer reads: `ISO-time,buy_volume,sell_volume`. */
export const csvLine = (r: MinuteRecord) => `${new Date(r.t).toISOString()},${r.bv},${r.sv}`;

/** A live trade-subscription interval; `to` is null while it is still up. */
export interface LiveInterval {
  from: number;
  to: number | null;
}

/** Short grace: a minute can settle this long after its end once a trade message arrived after that point (plus the measured delay). */
export const FINALIZE_GRACE_MS = 2_000;
/** Settle grace without a later trade message: a minute settles only this long after its end (plus the positive median delay, capped). */
export const RECORDER_GRACE_MS = 10_000;
export const MAX_RECORDER_GRACE_MS = 20_000;
/** Longest lag window after a boundary in which a quote may still catch up with the previous minute's prints. */
export const MAX_LAG_WINDOW_MS = 5_000;

/** The lag window: max(1 s, median delay), capped at the smaller of MAX_SKEW_GRACE_MS and MAX_LAG_WINDOW_MS. */
export function lagWindowMs(medianDelayMs: number): number {
  return Math.min(MAX_SKEW_GRACE_MS, MAX_LAG_WINDOW_MS, Math.max(1_000, medianDelayMs));
}

/** Below this median (receive - exchange) the local clock is behind the exchange; warned once. */
export const CLOCK_BEHIND_WARN_MS = -500;
/** Most the measured exchange-to-receive delay adds to the grace. */
export const MAX_SKEW_GRACE_MS = 10_000;
/**
 * Longest silence between two hub messages for a contract (quotes, depth or
 * trades) that still counts as connected. MNQ and MES quotes and depth update
 * many times a second while the market is open, so a longer silence means a
 * dead socket, a stalled process, or a closed market: the minutes it touches
 * are not complete.
 */
export const SILENCE_LIMIT_MS = 10_000;

/** What the feed knows about a contract's coverage. */
export interface FeedCoverage {
  intervals: readonly LiveInterval[];
  /** Receive time of the last hub message for the contract (any kind). */
  lastMsg: number | null;
  /** Gaps between consecutive messages longer than SILENCE_LIMIT_MS. */
  silences: ReadonlyArray<{ from: number; to: number }>;
  /** FINALIZE_GRACE_MS plus the measured skew (capped). */
  graceMs: number;
  /** Receive time of the last trade message for the contract. */
  lastTrade: number | null;
  /** RECORDER_GRACE_MS plus the positive median delay, capped at MAX_RECORDER_GRACE_MS. */
  settleMs: number;
  /** Median (receive - exchange) of recent prints, not clamped: negative when the local clock is behind. */
  skewMs: number;
}

/**
 * When a minute settles: end + graceMs once a trade message arrived after that
 * point (trades arrive in order, so the minute's prints are in), else end + settleMs.
 */
export function settlePoint(t: number, cov: FeedCoverage): number {
  const end = t + MINUTE_MS;
  return cov.lastTrade !== null && cov.lastTrade >= end + cov.graceMs ? end + cov.graceMs : end + cov.settleMs;
}

/**
 * A minute [t, t+60 s) is covered only when, with P its settle point:
 * - the trade subscription was confirmed before it started, in exchange time
 *   (the start corrected by a negative median skew, plus FINALIZE_GRACE_MS), and stayed connected through its end,
 * - a hub message for the contract arrived at or after P (the feed was alive after it), and
 * - no gap between consecutive messages longer than SILENCE_LIMIT_MS touches [t, P].
 */
export function minuteComplete(t: number, cov: FeedCoverage, now: number): boolean {
  const end = t + MINUTE_MS;
  const p = settlePoint(t, cov);
  if (now < p || cov.lastMsg === null || cov.lastMsg < p) return false;
  if (cov.silences.some((s) => s.from < p && s.to > t)) return false;
  const behind = Math.min(0, cov.skewMs);
  return cov.intervals.some((iv) => iv.from - behind + FINALIZE_GRACE_MS <= t && (iv.to === null || iv.to >= end));
}

/** Whether a minute's completeness can no longer change: it settled and a message after that arrived, or the silence since exceeds the limit. */
export function minuteDecided(t: number, cov: FeedCoverage, now: number): boolean {
  const p = settlePoint(t, cov);
  return now >= p && ((cov.lastMsg !== null && cov.lastMsg >= p) || now >= p + SILENCE_LIMIT_MS);
}

export type TradeFeedCheck = "ok" | "unknown" | "mismatch";

/**
 * The quote's session-volume change over a minute (quotes bucketed by receive
 * time): null when unknown, or when it went down (e.g. a session reset).
 * `carried`: a quote volume was known before the minute (for a minute with no quote sample).
 */
export function quoteVolumeDelta(b: MinuteBucket, carried: boolean): number | null {
  let delta: number | null;
  if (b.qvSamples > 0) delta = b.qvOpen === null || b.qvClose === null ? null : b.qvClose - b.qvOpen;
  else delta = carried ? 0 : null;
  return delta !== null && delta < 0 ? null : delta;
}

/**
 * Prints a minute had beyond its quote-volume change: volume whose quote
 * update arrived after the boundary (prints go by exchange time, quotes by
 * receive time). It is allowed into the next minute, so a forward shift nets to zero.
 */
export function quoteShortfall(b: MinuteBucket, carried: boolean): number {
  const delta = quoteVolumeDelta(b, carried);
  return delta === null ? 0 : Math.max(0, b.volume - delta);
}

/**
 * Cross-check a minute's prints against the quote feed, so a dead trade
 * subscription with live quotes never passes as quiet minutes. `carryIn` is the
 * previous minute's shortfall (only across one continuous live interval); it can
 * explain only quote volume received within the lag window after the boundary:
 * - mismatch: the quote's session volume rose by more than the prints plus
 *   min(carryIn, the rise within the window) plus max(2 contracts, 2 %); or, with no print,
 *   the rise within the window exceeds carryIn, the volume rose after the window,
 *   or the lastPrice changed in a way the prints don't explain;
 * - unknown: no print and the quote volume is not known at both ends (or went down);
 * - ok otherwise.
 */
export function tradeFeedCheck(b: MinuteBucket, carried: boolean, carryIn = 0): TradeFeedCheck {
  if (b.trades === 0 && b.lastPriceChanged) return "mismatch";
  const delta = quoteVolumeDelta(b, carried);
  if (delta === null) return b.trades === 0 ? "unknown" : "ok";
  const atWin = b.qvSamples > 0 ? (b.qvWin ?? b.qvOpen) : null;
  const early = atWin === null || b.qvOpen === null ? 0 : Math.max(0, atWin - b.qvOpen);
  const allowed = Math.min(carryIn, early);
  if (b.trades === 0) return delta === 0 || (early <= carryIn && delta - early === 0) ? "ok" : "mismatch";
  return delta > b.volume + allowed + Math.max(2, 0.02 * b.volume) ? "mismatch" : "ok";
}

/** Median of the values (0 for none). */
export function median(values: readonly number[]): number {
  if (!values.length) return 0;
  const v = [...values].sort((a, b) => a - b);
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

/**
 * Session cumulative delta per minute for records keyed by minute start. The
 * session resets at the trading-day start (17:00 America/Chicago). The value is
 * null from the first missing or incomplete minute of a session onwards, since
 * an unknown gap makes the running sum unknown.
 */
export function cumulativeDeltas(byMinute: ReadonlyMap<number, MinuteRecord>, from: number, to: number): Map<number, number | null> {
  const out = new Map<number, number | null>();
  let session = NaN;
  let sum: number | null = null;
  let s = NaN;
  let nextHour = -Infinity;
  for (let t = minuteOf(from); t <= to; t += MINUTE_MS) {
    // The session starts on a whole UTC hour (17:00 CT), so it can only change at an hour boundary.
    if (t >= nextHour) {
      s = tradingDayStart(new Date(t)).getTime();
      nextHour = Math.floor(t / 3600_000) * 3600_000 + 3600_000;
    }
    if (s !== session) {
      session = s;
      // The running sum is known only when it starts at the session's first minute.
      sum = t === s ? 0 : null;
    }
    const r = byMinute.get(t);
    sum = sum !== null && r?.complete ? sum + r.bv - r.sv : null;
    out.set(t, sum);
  }
  return out;
}

export interface FootprintLevel {
  price: number;
  /** Sell-aggressor volume (traded at the bid). */
  bidVolume: number;
  /** Buy-aggressor volume (traded at the ask). */
  askVolume: number;
  /** askVolume(P) >= ratio x bidVolume(P - 1 tick), with a non-zero denominator; null without a tick size. */
  buyImbalance: boolean | null;
  /** bidVolume(P) >= ratio x askVolume(P + 1 tick), with a non-zero denominator; null without a tick size. */
  sellImbalance: boolean | null;
}

export interface FootprintBar {
  t: string;
  complete: boolean;
  minutes: number;
  volume: number;
  delta: number;
  poc: number | null;
  levels: FootprintLevel[];
  sources: Array<"live" | "recorded">;
}

/** Footprint imbalance ratio get_footprint defaults to; the bar's stacked-imbalance fields use it too. */
export const FOOTPRINT_IMBALANCE_RATIO = 3;

/**
 * Point of control: the price with the most volume; a tie goes to the price nearest `vwap`, then to the lower price.
 * Null with no levels.
 */
export function pointOfControl(levels: ReadonlyArray<{ price: number; bidVolume: number; askVolume: number }>, vwap: number): number | null {
  let poc: number | null = null;
  let pocVol = -1;
  for (const l of levels) {
    const v = l.bidVolume + l.askVolume;
    const better =
      v > pocVol ||
      (v === pocVol && poc !== null && (Math.abs(l.price - vwap) < Math.abs(poc - vwap) - 1e-9 || (Math.abs(Math.abs(l.price - vwap) - Math.abs(poc - vwap)) <= 1e-9 && l.price < poc)));
    if (better) {
      pocVol = v;
      poc = l.price;
    }
  }
  return poc;
}

/** One footprint bar from its minutes' records (a missing minute makes it incomplete). */
export function footprintBar(start: number, barMinutes: number, records: Array<MinuteRecord | undefined>, tick: number | null, ratio: number): FootprintBar {
  const vap = new Map<number, [number, number]>();
  let complete = records.length === barMinutes;
  const sources = new Set<"live" | "recorded">();
  for (const r of records) {
    if (!r?.complete) complete = false;
    if (!r) continue;
    sources.add(r.source);
    for (const [p, bid, ask] of r.vap) {
      const v = vap.get(p) ?? [0, 0];
      v[0] += bid;
      v[1] += ask;
      vap.set(p, v);
    }
  }
  const at = (p: number) => vap.get(key(p));
  const levels: FootprintLevel[] = [...vap.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([price, [bidVolume, askVolume]]) => {
      let buyImbalance: boolean | null = null;
      let sellImbalance: boolean | null = null;
      if (tick) {
        const below = at(snapToTick(price - tick, tick, "nearest"))?.[0] ?? 0;
        const above = at(snapToTick(price + tick, tick, "nearest"))?.[1] ?? 0;
        buyImbalance = below > 0 && askVolume >= ratio * below;
        sellImbalance = above > 0 && bidVolume >= ratio * above;
      }
      return { price, bidVolume, askVolume, buyImbalance, sellImbalance };
    });
  let volume = 0;
  let delta = 0;
  let pv = 0;
  for (const l of levels) {
    const v = l.bidVolume + l.askVolume;
    volume += v;
    pv += v * l.price;
    delta += l.askVolume - l.bidVolume;
  }
  const vwap = volume > 0 ? pv / volume : 0;
  const poc = pointOfControl(levels, vwap);
  return { t: new Date(start).toISOString(), complete, minutes: barMinutes, volume, delta, poc, levels, sources: [...sources] };
}

/**
 * Merge live and recorded records for the same minutes: a complete recorded
 * minute replaces a live one that is not complete; a complete live minute is
 * kept; a minute only one side has is taken from it.
 */
export function mergeRecords(live: MinuteRecord[], recorded: MinuteRecord[]): Map<number, MinuteRecord> {
  const out = new Map<number, MinuteRecord>();
  for (const r of live) out.set(r.t, r);
  for (const r of recorded) {
    const cur = out.get(r.t);
    if (!cur || (!cur.complete && r.complete)) out.set(r.t, r);
  }
  return out;
}

/** Runs of minutes in [from, to] that are missing or incomplete, as {from, to} ISO intervals (to exclusive). */
export function gapsOf(byMinute: ReadonlyMap<number, MinuteRecord>, from: number, to: number): Array<{ from: string; to: string; minutes: number }> {
  const gaps: Array<{ from: string; to: string; minutes: number }> = [];
  let start: number | null = null;
  const close = (end: number) => {
    if (start !== null) gaps.push({ from: new Date(start).toISOString(), to: new Date(end).toISOString(), minutes: (end - start) / MINUTE_MS });
    start = null;
  };
  for (let t = minuteOf(from); t <= to; t += MINUTE_MS) {
    if (byMinute.get(t)?.complete) close(t);
    else start ??= t;
  }
  close(minuteOf(to) + MINUTE_MS);
  return gaps;
}

/** Order flow over one bar span, built from the per-minute rows (`rowOf`) exactly as get_order_flow reports them. */
export interface BarFlow {
  bv: number | null;
  sv: number | null;
  delta: number | null;
  trades: number | null;
  volume: number | null;
  /** Volume-weighted mean of the minutes' vwap; null with no volume. */
  vwap: number | null;
  /** (bv - sv) / (bv + sv); null with no sided volume. */
  ofiTrade: number | null;
  /** Sum of the minutes' ofiQuote; null when any minute's is null. */
  ofiQuote: number | null;
  /** Mean of the minutes' non-null bookImbalance; null when none has one. */
  imbalance: number | null;
  largeBuy: number | null;
  largeSell: number | null;
  /** Every minute of the span is present and complete. Otherwise every other field is null. */
  complete: boolean;
}

export const EMPTY_BAR_FLOW: Readonly<BarFlow> = Object.freeze({
  bv: null, sv: null, delta: null, trades: null, volume: null, vwap: null, ofiTrade: null, ofiQuote: null, imbalance: null, largeBuy: null, largeSell: null, complete: false,
});

/**
 * Bar flow for the span [start, start + minutes): the sum of its minute rows.
 * Only a span whose minutes are all present and complete has values; any other
 * span is EMPTY_BAR_FLOW (complete false, every field null).
 */
export function barFlow(byMinute: ReadonlyMap<number, MinuteRecord>, start: number, minutes: number, largePrint: number): BarFlow {
  const rows: MinuteRow[] = [];
  for (let k = 0; k < minutes; k++) {
    const r = byMinute.get(start + k * MINUTE_MS);
    if (!r?.complete) return { ...EMPTY_BAR_FLOW };
    rows.push(rowOf(r, largePrint, null));
  }
  let bv = 0, sv = 0, trades = 0, volume = 0, pv = 0, largeBuy = 0, largeSell = 0, ofiQuote: number | null = 0, imbSum = 0, imbN = 0;
  for (const r of rows) {
    bv += r.bv;
    sv += r.sv;
    trades += r.trades;
    volume += r.volume;
    if (r.vwap !== null) pv += r.vwap * r.volume;
    largeBuy += r.largeBuyVolume;
    largeSell += r.largeSellVolume;
    ofiQuote = ofiQuote === null || r.ofiQuote === null ? null : ofiQuote + r.ofiQuote;
    if (r.bookImbalance !== null) {
      imbSum += r.bookImbalance;
      imbN++;
    }
  }
  return {
    bv,
    sv,
    delta: bv - sv,
    trades,
    volume,
    vwap: volume > 0 ? Number((pv / volume).toFixed(10)) : null,
    ofiTrade: bv + sv > 0 ? (bv - sv) / (bv + sv) : null,
    ofiQuote,
    imbalance: imbN > 0 ? imbSum / imbN : null,
    largeBuy,
    largeSell,
    complete: true,
  };
}

/**
 * Trade OFI and delta over the n bar spans ending with the one at `start`
 * (spans of `spanMs`, going back in time, whether or not a bar exists there).
 * `spanFlow` gives a span's flow (callers memoize barFlow). Null unless every
 * one of those spans is complete.
 */
export function flowWindow(spanFlow: (start: number) => BarFlow, start: number, spanMs: number, n: number): { ofiTrade: number | null; delta: number | null } {
  let bv = 0;
  let sv = 0;
  for (let k = 0; k < n; k++) {
    const f = spanFlow(start - k * spanMs);
    if (!f.complete) return { ofiTrade: null, delta: null };
    bv += f.bv!;
    sv += f.sv!;
  }
  return { ofiTrade: bv + sv > 0 ? (bv - sv) / (bv + sv) : null, delta: bv - sv };
}

/** The regular session of the trading day that starts at `sessionStart` (17:00 CT): 08:30 and 15:00 America/Chicago, in exchange time. */
const rthCache = new Map<number, { open: number; close: number }>();
export function rthWindow(sessionStart: number): { open: number; close: number } {
  let w = rthCache.get(sessionStart);
  if (w) return w;
  // 12 h after a 17:00 CT start is 05:00 CT of the trading day's calendar date, clear of any DST change.
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(new Date(sessionStart + 12 * 3600_000))
      .map((x) => [x.type, x.value]),
  );
  const at = (h: number, min: number) => {
    const naive = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), h, min);
    const offsetAt = (t: number) => new Date(new Date(t).toLocaleString("en-US", { timeZone: "America/Chicago" })).getTime() - new Date(new Date(t).toLocaleString("en-US", { timeZone: "UTC" })).getTime();
    const first = naive - offsetAt(naive);
    return naive - offsetAt(first);
  };
  w = { open: at(8, 30), close: at(15, 0) };
  if (rthCache.size > 512) rthCache.clear();
  rthCache.set(sessionStart, w);
  return w;
}

/**
 * Cumulative delta from the regular session open (08:30 America/Chicago) of each minute's trading day, through that
 * minute. Null before the open and from the first missing or incomplete minute at or after it. Not reset at 15:00.
 */
export function rthCumulativeDeltas(byMinute: ReadonlyMap<number, MinuteRecord>, from: number, to: number): Map<number, number | null> {
  const out = new Map<number, number | null>();
  let session = NaN;
  let sum: number | null = null;
  let s = NaN;
  let nextHour = -Infinity;
  for (let t = minuteOf(from); t <= to; t += MINUTE_MS) {
    if (t >= nextHour) {
      s = tradingDayStart(new Date(t)).getTime();
      nextHour = Math.floor(t / 3600_000) * 3600_000 + 3600_000;
    }
    if (s !== session) {
      session = s;
      sum = null;
    }
    const { open } = rthWindow(s);
    if (t < open) {
      out.set(t, null);
      continue;
    }
    if (t === open) sum = 0;
    const r = byMinute.get(t);
    sum = sum !== null && r?.complete ? sum + r.bv - r.sv : null;
    out.set(t, sum);
  }
  return out;
}

/** The bar's session reads: cumulative delta, point of control and stacked imbalances (all null unless the bar is complete). */
export interface BarReads {
  /** Session cumulative delta (from 17:00 CT) through the bar's last minute. */
  cvd: number | null;
  /** Cumulative delta from 08:30 CT through the bar's last minute; null for a bar ending at or before 08:30 or ending after 15:00 CT (the regular session close). */
  rthCvd: number | null;
  poc: number | null;
  stackedBuy: number | null;
  stackedBuyLow: number | null;
  stackedBuyHigh: number | null;
  stackedSell: number | null;
  stackedSellLow: number | null;
  stackedSellHigh: number | null;
  /** Aggressive buy volume (askVolume) summed over the stackedBuy run's levels; 0 when there is no run. */
  stackedBuyVolume: number | null;
  /** stackedBuyVolume per minute of the bar over the session's normal volume per minute (sessionVolumeNormal), 2 decimals. */
  stackedBuyVsNormal: number | null;
  /** Aggressive sell volume (bidVolume) summed over the stackedSell run's levels; 0 when there is no run. */
  stackedSellVolume: number | null;
  /** stackedSellVolume per minute of the bar over the session's normal volume per minute, 2 decimals. */
  stackedSellVsNormal: number | null;
  /** How many minutes the VsNormal baseline is the median of (SessionNormal.minutes); null when there is no baseline. */
  normalMinutes: number | null;
  /** The smallest askVolume(P) / bidVolume(P - 1 tick) over the stackedBuy run's levels, rounded down to 2 decimals; null with no run. */
  stackedBuyMinRatio: number | null;
  /** The smallest bidVolume(P) / askVolume(P + 1 tick) over the stackedSell run's levels, rounded down to 2 decimals; null with no run. */
  stackedSellMinRatio: number | null;
  /** The bar's volume over the mean volume of the RECENT_BARS spans just before it (recentVolumeSums), rounded down to 2 decimals. */
  volumeVsRecent: number | null;
}

export const EMPTY_BAR_READS: Readonly<BarReads> = Object.freeze({
  cvd: null, rthCvd: null, poc: null, stackedBuy: null, stackedBuyLow: null, stackedBuyHigh: null, stackedSell: null, stackedSellLow: null, stackedSellHigh: null,
  stackedBuyVolume: null, stackedBuyVsNormal: null, stackedSellVolume: null, stackedSellVsNormal: null, normalMinutes: null,
  stackedBuyMinRatio: null, stackedSellMinRatio: null, volumeVsRecent: null,
});

/** The longest run of consecutive ticks among the flagged levels (the higher run on a tie): {length, low, high}. */
function longestRun(flagged: Array<{ idx: number; price: number }>): { length: number; low: number | null; high: number | null } {
  const sorted = [...flagged].sort((a, b) => a.idx - b.idx);
  let best = { length: 0, low: null as number | null, high: null as number | null };
  let i = 0;
  while (i < sorted.length) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1].idx === sorted[j].idx + 1) j++;
    const length = j - i + 1;
    if (length >= best.length) best = { length, low: sorted[i].price, high: sorted[j].price };
    i = j + 1;
  }
  return best;
}

/** The session's normal volume per minute before a bar, and how many minutes it is the median of. */
export interface SessionNormal {
  volumePerMin: number | null;
  minutes: number;
}

/**
 * The session's normal volume per minute before a bar: get_level_flow's `normal` (levelflow.ts#levelNormal):
 * `volumePerMin` is the median volume of the complete minutes with trades, null under LEVEL_FLOW.normalMinMinutes of
 * them, and `minutes` their count, over the minutes of the bar's trading day (from the 17:00 CT start of its last
 * minute's session) before the bar's first minute. A missing or incomplete minute is left out, as levelNormal leaves it
 * out. Null for a bar that spans the 17:00 CT start (no minute of its session comes before it) and a start that is not
 * finite.
 */
export function sessionVolumeNormal(byMinute: ReadonlyMap<number, MinuteRecord>, start: number, barMinutes = 1): SessionNormal | null {
  return sessionVolumeNormals(byMinute, [start], barMinutes).get(start) ?? null;
}

/**
 * sessionVolumeNormal for many bar starts of `barMinutes` in one pass: the starts in time order, each
 * session's qualifying volumes kept sorted as the minutes are walked, so the work is one walk of the minutes plus a
 * sorted insert per qualifying minute (not a walk and a sort per bar). The same values as levelNormal: the median of the
 * same volumes (the mean of the two middle ones for an even count).
 */
export function sessionVolumeNormals(byMinute: ReadonlyMap<number, MinuteRecord>, starts: readonly number[], barMinutes = 1): Map<number, SessionNormal | null> {
  const out = new Map<number, SessionNormal | null>();
  const sorted: number[] = [];
  let session = NaN;
  let cursor = NaN;
  // The session starts on a whole UTC hour (17:00 CT), so a minute's session is the same for its whole UTC hour: one
  // tradingDayStart (an Intl lookup) per hour, not per bar (as cumulativeDeltas does).
  const sessionByHour = new Map<number, number>();
  const sessionOf = (t: number) => {
    const h = Math.floor(t / 3600_000);
    let x = sessionByHour.get(h);
    if (x === undefined) sessionByHour.set(h, (x = tradingDayStart(new Date(t)).getTime()));
    return x;
  };
  for (const start of new Set(starts)) if (!Number.isFinite(start)) out.set(start, null);
  for (const start of [...new Set(starts)].filter(Number.isFinite).sort((x, y) => x - y)) {
    const s = sessionOf(start + (barMinutes - 1) * MINUTE_MS);
    if (s > start) {
      // The bar spans its last minute's session start: no minute of that session comes before it.
      out.set(start, null);
      continue;
    }
    if (s !== session) {
      session = s;
      cursor = s;
      sorted.length = 0;
    }
    for (; cursor < start; cursor += MINUTE_MS) {
      const r = byMinute.get(cursor);
      // levelNormal's volume: the opening auction print left out (a recorded CSV minute has none to give).
      const v = r ? r.volume - (r.auctionVolume ?? 0) : 0;
      if (!r?.complete || !(v > 0)) continue;
      let lo = 0;
      let hi = sorted.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (sorted[mid] <= v) lo = mid + 1;
        else hi = mid;
      }
      sorted.splice(lo, 0, v);
    }
    const n = sorted.length;
    out.set(start, { volumePerMin: n < LEVEL_FLOW.normalMinMinutes ? null : n % 2 ? sorted[n >> 1] : (sorted[(n >> 1) - 1] + sorted[n >> 1]) / 2, minutes: n });
  }
  return out;
}

/** A ratio rounded to 2 decimals; null when the base is missing or not above 0 (levelflow.ts's `ratio`). */
const ratio2 = (value: number | null, base: number | null) => (value === null || base === null || !(base > 0) ? null : Math.round((value / base) * 100) / 100);

/**
 * num / den rounded down to 2 decimals (null when den is not above 0), so a threshold read on it is never passed by
 * rounding up: 3.996 is 3.99. Computed as floor(100 * num / den) / 100: whole-contract volumes divide exactly.
 */
const floorRatio2 = (num: number, den: number) => (den > 0 ? Math.floor((100 * num) / den) / 100 : null);

/** Bars of the same size before a bar that flow.volumeVsRecent compares it with (the order-flow book's last 10 candles). */
export const RECENT_BARS = 10;

/** The longest session from one 17:00 CT start to the next: 25 h, the day the clocks fall back. */
const LONGEST_SESSION_MS = 25 * 3600_000;

/**
 * How many spans of `barMinutes` before the first bar get_bars reads for volumeVsRecent: RECENT_BARS, or 0 when that
 * many spans and the bar itself are longer than any session, so no bar of that size can have them all in its session
 * (bars over 136 minutes: volumeVsRecent is always null for them, and reading them would be pure cost).
 */
export function recentSpansRead(barMinutes: number, n = RECENT_BARS): number {
  return (n + 1) * barMinutes * MINUTE_MS <= LONGEST_SESSION_MS ? n : 0;
}

/**
 * For each bar start, the summed volume of the `n` spans of `barMinutes` just before it (start - k * span for k = 1..n,
 * whether or not a bar exists there; flowWindow's spans), for flow.volumeVsRecent. Null unless every one of those spans
 * is complete (`spanFlow`, which callers memoize from barFlow) and starts at or after the 17:00 CT start of the session of
 * the bar's last minute: no span of the previous session counts, so a bar has a value from its session's n-th bar on.
 * Null for a start that is not finite, and for every start when n spans are longer than any session (recentSpansRead).
 * The session start is looked up once per session: every UTC hour of a session found is kept (17:00 CT is always on a
 * UTC hour), so many bars cost about one lookup a day, not one each, in any order.
 */
export function recentVolumeSums(spanFlow: (start: number) => BarFlow, starts: readonly number[], barMinutes: number, n = RECENT_BARS): Map<number, number | null> {
  const out = new Map<number, number | null>();
  const span = barMinutes * MINUTE_MS;
  // The last session found, [from, to): tradingDayStart is the latest 17:00 CT, so every t inside has that start.
  let from = NaN;
  let to = NaN;
  const byHour = new Map<number, number>();
  const sessionOf = (t: number) => {
    if (t >= from && t < to) return from;
    const h = Math.floor(t / 3600_000);
    const known = byHour.get(h);
    if (known !== undefined) return known;
    from = tradingDayStart(new Date(t)).getTime();
    to = tradingDayStart(new Date(from + 30 * 3600_000)).getTime();
    for (let x = from; x < to; x += 3600_000) byHour.set(Math.floor(x / 3600_000), from);
    return from;
  };
  const possible = recentSpansRead(barMinutes, n) > 0;
  for (const start of starts) {
    if (out.has(start)) continue;
    if (!possible || !Number.isFinite(start)) {
      out.set(start, null);
      continue;
    }
    let sum: number | null = 0;
    for (let k = 1; k <= n && sum !== null; k++) {
      const f = spanFlow(start - k * span);
      sum = f.complete && f.volume !== null ? sum + f.volume : null;
    }
    // The session check last: it is the costly part (a time-zone lookup), and most starts are settled before it.
    out.set(start, sum !== null && start - n * span >= sessionOf(start + span - MINUTE_MS) ? sum : null);
  }
  return out;
}

/**
 * The reads for the complete bar [start, start + minutes): cvd and rthCvd from the session maps, poc and the stacked
 * imbalances from the minutes' per-price records (the footprint's levels at FOOTPRINT_IMBALANCE_RATIO). Footprint
 * fields are null when any minute's per-price volume does not add up to its sided volume (data unavailable), and the
 * stacked ones also without a tick size. `vwap` is the bar's flow vwap. The stacked runs' volume is the aggressive
 * side's (askVolume for a buy run, bidVolume for a sell run) over the run's levels; its VsNormal divides it by the
 * bar's minutes and by `normal.volumePerMin` (null when that is unknown); `normalMinutes` is `normal.minutes`.
 */
export function barReads(
  byMinute: ReadonlyMap<number, MinuteRecord>,
  start: number,
  minutes: number,
  vwap: number | null,
  tick: number | null,
  cvd: ReadonlyMap<number, number | null>,
  rthCvd: ReadonlyMap<number, number | null>,
  /** The regular session (08:30 to 15:00 CT) of the trading day of the bar's last minute; null when that session is not covered. */
  rth: { open: number; close: number } | null,
  /** The session's normal before the bar (sessionVolumeNormal); null when there is none. */
  normal: SessionNormal | null = null,
  /** The summed volume of the RECENT_BARS spans before the bar (recentVolumeSums); null when it is unknown. */
  recentSum: number | null = null,
): BarReads {
  const last = start + (minutes - 1) * MINUTE_MS;
  const end = start + minutes * MINUTE_MS;
  const records = Array.from({ length: minutes }, (_, k) => byMinute.get(start + k * MINUTE_MS));
  // The bar's volume (barFlow's): it needs no footprint, so it is set before the per-price checks below.
  const volume = records.every((r) => r?.complete) ? records.reduce((v, r) => v + r!.volume, 0) : null;
  const reads: BarReads = {
    ...EMPTY_BAR_READS,
    cvd: cvd.get(last) ?? null,
    rthCvd: !rth || end <= rth.open || end > rth.close ? null : (rthCvd.get(last) ?? null),
    normalMinutes: normal ? normal.minutes : null,
    // volume / (recentSum / RECENT_BARS), as RECENT_BARS * volume / recentSum.
    volumeVsRecent: volume === null || recentSum === null ? null : floorRatio2(RECENT_BARS * volume, recentSum),
  };
  const available = records.every((r) => {
    if (!r) return false;
    let sided = 0;
    for (const [, bid, ask] of r.vap) sided += bid + ask;
    return Math.abs(sided - (r.bv + r.sv)) < 1e-9;
  });
  if (!available) return reads;
  const fp = footprintBar(start, minutes, records, tick, FOOTPRINT_IMBALANCE_RATIO);
  reads.poc = pointOfControl(fp.levels, vwap ?? 0);
  if (!tick) return reads;
  const flagged = (f: "buyImbalance" | "sellImbalance") => fp.levels.filter((l) => l[f]).map((l) => ({ idx: Math.round(l.price / tick), price: l.price }));
  const buy = longestRun(flagged("buyImbalance"));
  const sell = longestRun(flagged("sellImbalance"));
  // The aggressive side's volume over the run's levels (every level of a run is flagged, so each is in fp.levels).
  const runVolume = (run: { low: number | null; high: number | null }, side: "askVolume" | "bidVolume") => {
    if (run.low === null || run.high === null) return 0;
    const lo = Math.round(run.low / tick);
    const hi = Math.round(run.high / tick);
    let v = 0;
    for (const l of fp.levels) {
      const idx = Math.round(l.price / tick);
      if (idx >= lo && idx <= hi) v += l[side];
    }
    return v;
  };
  const buyVolume = runVolume(buy, "askVolume");
  const sellVolume = runVolume(sell, "bidVolume");
  // The run's smallest ratio, by the flag's own diagonal comparison: a buy level's askVolume over the bidVolume one tick
  // below, a sell level's bidVolume over the askVolume one tick above. Every level of a run is flagged, so each
  // denominator is above 0 (a level with none is never flagged); null all the same if one is not.
  const byIdx = new Map(fp.levels.map((l) => [Math.round(l.price / tick), l]));
  const runMinRatio = (run: { low: number | null; high: number | null }, side: "buy" | "sell") => {
    if (run.low === null || run.high === null) return null;
    let min: number | null = null;
    for (let idx = Math.round(run.low / tick); idx <= Math.round(run.high / tick); idx++) {
      const num = side === "buy" ? byIdx.get(idx)?.askVolume : byIdx.get(idx)?.bidVolume;
      const den = side === "buy" ? byIdx.get(idx - 1)?.bidVolume : byIdx.get(idx + 1)?.askVolume;
      const r = num === undefined || den === undefined ? null : floorRatio2(num, den);
      if (r === null) return null;
      if (min === null || r < min) min = r;
    }
    return min;
  };
  return {
    ...reads,
    stackedBuy: buy.length,
    stackedBuyLow: buy.low,
    stackedBuyHigh: buy.high,
    stackedSell: sell.length,
    stackedSellLow: sell.low,
    stackedSellHigh: sell.high,
    stackedBuyVolume: buyVolume,
    stackedBuyVsNormal: ratio2(buyVolume / minutes, normal?.volumePerMin ?? null),
    stackedSellVolume: sellVolume,
    stackedSellVsNormal: ratio2(sellVolume / minutes, normal?.volumePerMin ?? null),
    stackedBuyMinRatio: runMinRatio(buy, "buy"),
    stackedSellMinRatio: runMinRatio(sell, "sell"),
  };
}
