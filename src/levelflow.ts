/**
 * The tape and the book at given prices (get_level_flow): pure computation over
 * normalized inputs, no I/O and no clock, so the replay server (backtester-mcp)
 * ports it verbatim and reproduces the golden vectors bit for bit. The feed
 * (flowfeed.ts) keeps the bounded history it reads (PrintTape, ChangeTape) and
 * decides completeness; this module only computes the values.
 *
 * Definitions (docs/ORDER-FLOW-DESIGN.md "At-level values", and the trading
 * harness's docs/BROKER-MCP-INTERFACE.md get_level_flow): P is the price on the
 * tick grid; the window is [since, asOf]; the band is the prices within
 * bandTicks ticks of P. Prints are timed by the exchange, book changes by when
 * the server applied them; each is filtered by its own time.
 */
import type { Side } from "./orderflow.js";

export const LEVEL_FLOW = Object.freeze({
  maxPrices: 8,
  maxBandTicks: 8,
  defaultBandTicks: 2,
  /** The longest window (asOf - since). */
  maxWindowMs: 240 * 60_000,
  shortDeltaMs: 30_000,
  longDeltaMs: 60_000,
  /** Session baselines need at least this many complete minutes with trading. */
  normalMinMinutes: 5,
  /** Levels per side whose sizes give the normal resting size. */
  restingLevels: 10,
  /** The window ends this long before now: a print stamped before it has had this long to arrive (live's finalize grace). */
  settleMs: 2_000,
  /** Contracts that keep the at-level history at once (allocated on a contract's first get_level_flow call). */
  maxContracts: 2,
  /** Bounded history per contract (columnar rings). */
  prints: 250_000,
  changes: 500_000,
});

export interface LevelPrint {
  t: number;
  price: number;
  size: number;
  side: Side | null;
  /** An opening auction print (orderflow.ts#openingAuction): no side, and not a gap. */
  auction?: boolean;
}

/** One change of the visible size at a price; `reset` marks a book reset or a disconnect (side and price unused). */
export interface LevelChange {
  t: number;
  side: "bid" | "ask";
  price: number;
  size: number;
  prevSize: number;
  reset?: boolean;
}

/** What a minute contributes to the session baselines. */
export interface NormalMinute {
  t: number;
  bv: number;
  sv: number;
  volume: number;
  trades: number;
  /** Volume of the minute's opening auction prints: left out of the baselines (recorded CSV minutes have none to give). */
  auctionVolume?: number;
  complete: boolean;
}

export interface LevelFlowInput {
  prices: number[];
  tick: number;
  bandTicks: number;
  since: number;
  asOf: number;
  /** Prints with t in [asOf - longDeltaMs, asOf] or [since, asOf], in arrival order. */
  prints: LevelPrint[];
  /** The last print at or before `since` (the approach), or null when none is kept. */
  before: LevelPrint | null;
  /** Book changes with t in [since, asOf], in the order applied. */
  changes: LevelChange[];
  /** Visible size at a price at asOf; null when the book is not known there. */
  resting: (side: "bid" | "ask", price: number) => number | null;
  /** Sizes of up to restingLevels best levels of each side at asOf; null when the book is not known. */
  topSizes: number[] | null;
  /** The session's minutes before since's minute (any order; incomplete ones are skipped). */
  minutes: NormalMinute[];
}

export interface LevelNormal {
  basis: "session";
  from: string | null;
  minutes: number;
  volumePerMin: number | null;
  absDeltaPerMin: number | null;
  meanPrint: number | null;
  restingPerLevel: number | null;
}

export type LevelEntry = Record<string, number | string | null>;

/** Median (mean of the two middle values for an even count); null for none. */
export function levelMedian(values: readonly number[]): number | null {
  if (!values.length) return null;
  const v = [...values].sort((a, b) => a - b);
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

/** A price on the tick grid (nearest tick), without float noise. */
export const onGrid = (price: number, tick: number) => Number((Math.round(price / tick) * tick).toFixed(10));
/** Whole ticks from `p` to `price`. */
const ticksFrom = (price: number, p: number, tick: number) => Math.round((price - p) / tick);
/** A ratio rounded to 2 decimals; null when the base is missing or not above 0. */
const ratio = (value: number | null, base: number | null) => (value === null || base === null || !(base > 0) ? null : Math.round((value / base) * 100) / 100);

/** The session baselines (`normal` of the result). */
export function levelNormal(input: Pick<LevelFlowInput, "minutes" | "topSizes">): LevelNormal {
  // The traded volume without the opening auction print (in a recorded CSV minute it is not there to count).
  const vol = (m: NormalMinute) => m.volume - (m.auctionVolume ?? 0);
  const used = input.minutes.filter((m) => m.complete && vol(m) > 0).sort((a, b) => a.t - b.t);
  const enough = used.length >= LEVEL_FLOW.normalMinMinutes;
  const trades = used.reduce((s, m) => s + m.trades, 0);
  const volume = used.reduce((s, m) => s + vol(m), 0);
  return {
    basis: "session",
    from: used.length ? new Date(used[0].t).toISOString() : null,
    minutes: used.length,
    volumePerMin: enough ? levelMedian(used.map(vol)) : null,
    absDeltaPerMin: enough ? levelMedian(used.map((m) => Math.abs(m.bv - m.sv))) : null,
    meanPrint: enough && trades > 0 ? Math.round((volume / trades) * 100) / 100 : null,
    restingPerLevel: input.topSizes && input.topSizes.length ? levelMedian(input.topSizes) : null,
  };
}

/** One price's values. */
export function levelEntry(input: LevelFlowInput, price: number, normal: LevelNormal): { entry: LevelEntry; sideless: boolean } {
  const { tick, bandTicks, since, asOf } = input;
  const p = onGrid(price, tick);
  let atBuy = 0;
  let atSell = 0;
  let nearBuy = 0;
  let nearSell = 0;
  let high: number | null = null;
  let low: number | null = null;
  let largest: LevelPrint | null = null;
  let d30 = 0;
  let d60 = 0;
  let sideless = false;
  for (const pr of input.prints) {
    const k = ticksFrom(pr.price, p, tick);
    const inBand = Math.abs(k) <= bandTicks;
    const signed = pr.side === "buy" ? pr.size : pr.side === "sell" ? -pr.size : 0;
    if (inBand && pr.t <= asOf) {
      if (pr.side === null && !pr.auction && (pr.t >= since || pr.t > asOf - LEVEL_FLOW.longDeltaMs)) sideless = true;
      if (pr.t > asOf - LEVEL_FLOW.longDeltaMs) d60 += signed;
      if (pr.t > asOf - LEVEL_FLOW.shortDeltaMs) d30 += signed;
    }
    if (pr.t < since || pr.t > asOf) continue;
    high = high === null ? k : Math.max(high, k);
    low = low === null ? k : Math.min(low, k);
    if (!inBand) continue;
    if (pr.side === "buy") nearBuy += pr.size;
    else if (pr.side === "sell") nearSell += pr.size;
    if (k === 0) {
      if (pr.side === "buy") atBuy += pr.size;
      else if (pr.side === "sell") atSell += pr.size;
    }
    if (!largest || pr.size > largest.size) largest = pr;
  }
  const approachK = input.before ? ticksFrom(input.before.price, p, tick) : null;
  const approach = approachK === null ? null : approachK > 0 ? "above" : approachK < 0 ? "below" : "at";
  const progress =
    approach === null || high === null || low === null
      ? null
      : approach === "above"
        ? Math.max(0, -low)
        : approach === "below"
          ? Math.max(0, high)
          : Math.max(0, high, -low);
  // The book at P: every change at P on each side, in the order applied.
  const book = { bid: { added: 0, decreased: 0, owed: 0, refill: 0 }, ask: { added: 0, decreased: 0, owed: 0, refill: 0 } };
  for (const c of input.changes) {
    if (c.reset || c.t < since || c.t > asOf || ticksFrom(c.price, p, tick) !== 0) continue;
    const s = book[c.side];
    const d = c.size - c.prevSize;
    if (d > 0) {
      s.added += d;
      const back = Math.min(d, s.owed);
      s.refill += back;
      s.owed -= back;
    } else if (d < 0) {
      s.decreased -= d;
      s.owed -= d;
    }
  }
  // Traded against a side at P: sellers hit the bid, buyers lift the ask.
  const pulled = (decreased: number, traded: number) => Math.max(0, decreased - traded);
  const bidPulled = pulled(book.bid.decreased, atSell);
  const askPulled = pulled(book.ask.decreased, atBuy);
  const bidRefilled = Math.min(book.bid.refill, atSell);
  const askRefilled = Math.min(book.ask.refill, atBuy);
  const restingBid = input.resting("bid", p);
  const restingAsk = input.resting("ask", p);
  const windowMin = (asOf - since) / 60_000;
  const nearPerMin = windowMin > 0 ? (nearBuy + nearSell) / windowMin : null;
  const n = normal;
  return {
    sideless,
    entry: {
      price,
      levelPrice: p,
      approach,
      atBuy,
      atSell,
      nearBuy,
      nearSell,
      highTicks: high,
      lowTicks: low,
      progressTicks: progress,
      restingBid,
      restingAsk,
      bidAdded: book.bid.added,
      askAdded: book.ask.added,
      bidPulled,
      askPulled,
      bidRefilled,
      askRefilled,
      largestPrint: largest ? largest.size : null,
      largestPrintPrice: largest ? largest.price : null,
      largestPrintSide: largest ? largest.side : null,
      delta30s: d30,
      delta60s: d60,
      nearVolumeVsNormal: ratio(nearPerMin, n.volumePerMin),
      delta30sVsNormal: ratio(d30, n.absDeltaPerMin === null ? null : n.absDeltaPerMin / 2),
      delta60sVsNormal: ratio(d60, n.absDeltaPerMin),
      largestPrintVsNormal: ratio(largest ? largest.size : null, n.meanPrint),
      restingBidVsNormal: ratio(restingBid, n.restingPerLevel),
      restingAskVsNormal: ratio(restingAsk, n.restingPerLevel),
      bidRefilledVsNormal: ratio(bidRefilled, n.restingPerLevel),
      askRefilledVsNormal: ratio(askRefilled, n.restingPerLevel),
      bidPulledVsNormal: ratio(bidPulled, n.restingPerLevel),
      askPulledVsNormal: ratio(askPulled, n.restingPerLevel),
    },
  };
}

/** Every price's values and the baselines; `sideless` when a print in a band had no side and was not an opening auction print (the result is incomplete). */
export function levelFlow(input: LevelFlowInput): { normal: LevelNormal; levels: LevelEntry[]; sideless: boolean } {
  const normal = levelNormal(input);
  const out = input.prices.map((price) => levelEntry(input, price, normal));
  return { normal, levels: out.map((o) => o.entry), sideless: out.some((o) => o.sideless) };
}

/** Columnar ring of prints (bounded memory): the newest `cap`, and the time of the newest one dropped. */
export class PrintTape {
  private readonly t: Float64Array;
  private readonly price: Float64Array;
  private readonly size: Float64Array;
  private readonly side: Int8Array;
  private start = 0;
  length = 0;
  /** The largest t among dropped prints (-Infinity: none dropped). */
  droppedThrough = -Infinity;

  constructor(readonly cap: number = LEVEL_FLOW.prints) {
    this.t = new Float64Array(cap);
    this.price = new Float64Array(cap);
    this.size = new Float64Array(cap);
    this.side = new Int8Array(cap);
  }

  push(p: LevelPrint): void {
    let i: number;
    if (this.length < this.cap) i = (this.start + this.length++) % this.cap;
    else {
      i = this.start;
      this.droppedThrough = Math.max(this.droppedThrough, this.t[i]);
      this.start = (this.start + 1) % this.cap;
    }
    this.t[i] = p.t;
    this.price[i] = p.price;
    this.size[i] = p.size;
    this.side[i] = p.side === "buy" ? 1 : p.side === "sell" ? -1 : p.auction ? 2 : 0;
  }

  private at(k: number): LevelPrint {
    const i = (this.start + k) % this.cap;
    const s = this.side[i];
    if (s === 2) return { t: this.t[i], price: this.price[i], size: this.size[i], side: null, auction: true };
    return { t: this.t[i], price: this.price[i], size: this.size[i], side: s === 1 ? "buy" : s === -1 ? "sell" : null };
  }

  /** Prints with from <= t <= to, in arrival order. */
  between(from: number, to: number): LevelPrint[] {
    const out: LevelPrint[] = [];
    for (let k = 0; k < this.length; k++) {
      const i = (this.start + k) % this.cap;
      if (this.t[i] >= from && this.t[i] <= to) out.push(this.at(k));
    }
    return out;
  }

  /** The last print (in arrival order) with t <= `t`, or null. */
  lastAtOrBefore(t: number): LevelPrint | null {
    for (let k = this.length - 1; k >= 0; k--) if (this.t[(this.start + k) % this.cap] <= t) return this.at(k);
    return null;
  }
}

/** Columnar ring of book changes (bounded memory), with resets, and the time of the newest one dropped. */
export class ChangeTape {
  private readonly t: Float64Array;
  private readonly price: Float64Array;
  private readonly size: Float64Array;
  private readonly prev: Float64Array;
  /** 1 bid, -1 ask, 0 a reset. */
  private readonly side: Int8Array;
  private start = 0;
  length = 0;
  droppedThrough = -Infinity;

  constructor(readonly cap: number = LEVEL_FLOW.changes) {
    this.t = new Float64Array(cap);
    this.price = new Float64Array(cap);
    this.size = new Float64Array(cap);
    this.prev = new Float64Array(cap);
    this.side = new Int8Array(cap);
  }

  push(c: LevelChange): void {
    let i: number;
    if (this.length < this.cap) i = (this.start + this.length++) % this.cap;
    else {
      i = this.start;
      this.droppedThrough = Math.max(this.droppedThrough, this.t[i]);
      this.start = (this.start + 1) % this.cap;
    }
    this.t[i] = c.t;
    this.price[i] = c.reset ? 0 : c.price;
    this.size[i] = c.reset ? 0 : c.size;
    this.prev[i] = c.reset ? 0 : c.prevSize;
    this.side[i] = c.reset ? 0 : c.side === "bid" ? 1 : -1;
  }

  /** Changes with from <= t <= to, in the order applied (resets included). */
  between(from: number, to: number): LevelChange[] {
    const out: LevelChange[] = [];
    for (let k = 0; k < this.length; k++) {
      const i = (this.start + k) % this.cap;
      if (this.t[i] < from || this.t[i] > to) continue;
      const s = this.side[i];
      out.push(s === 0 ? { t: this.t[i], side: "bid", price: 0, size: 0, prevSize: 0, reset: true } : { t: this.t[i], side: s === 1 ? "bid" : "ask", price: this.price[i], size: this.size[i], prevSize: this.prev[i] });
    }
    return out;
  }

  /** The time of the newest change kept (null when none). */
  newest(): number | null {
    return this.length ? this.t[(this.start + this.length - 1) % this.cap] : null;
  }
}
