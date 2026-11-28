/**
 * The side check: does GatewayTrade's `type` really say the aggressor side (0 buy, 1 sell, TRADE_SIDE_BY_TYPE)?
 * Pure scoring, no I/O, no clock: the caller passes each hub message with its arrival time. Read-only by design: it
 * only reads quote and trade pushes.
 *
 * - Both streams are taken in arrival order on one clock (never a print's exchange timestamp against a quote's
 *   arrival). Partial quote pushes are merged onto the last full quote.
 * - Each print is compared with the bid/ask in force when it arrived: type 0 at or above the ask agrees, type 1 at or
 *   below the bid agrees, the other side of the quote disagrees. A print before both sides are known, on a locked or
 *   crossed quote, or inside the spread is skipped. The raw `type` is scored, never the mapping under test.
 * - Headline on stable-quote prints: no bid/ask change within STABLE_MS before or after the print's arrival (a buy
 *   that clears the offer moves the quote, and if that quote arrives first the print sits at the new bid: fast markets
 *   disagree by timing, not by mapping). The all-prints figure is reported beside it.
 * - A tick test from the trades alone (an uptick is a buy, a downtick a sell, a zero tick keeps the last direction)
 *   cross-checks the direction. It fails safe: a trade stream lagging the quotes by more than STABLE_MS puts every
 *   print on the far side of a stable quote and flips the quote rule both ways, so a PASS needs the tick test to read
 *   "matches" and a REVERSED needs it to read "reversed"; otherwise the verdict is NOT_CLEAN with the reason.
 * - Verdict on the stable subset only: PASS with at least MIN_PRINTS_PER_SIDE counted prints and at least PASS_SHARE
 *   of counted volume agreeing on each side; REVERSED below REVERSED_SHARE on each side (with the same minimum);
 *   anything else NOT_CLEAN, with the reason.
 * - The lag: for each print that disagrees with the quote in force, the delay since the latest quote change (within
 *   LAG_LOOKBACK_MS) that moved a side off its price: the change it would have caused if its trade arrived after its
 *   quote. It answers "do the disagreeing prints look like a lagging trade stream" (p50/p90 and the share over
 *   STABLE_MS). Agreeing prints are never measured: the bid and ask flicker off a price and back all the time, so
 *   any print would find an old change at its price.
 * - A print whose exchange time is more than STALE_PRINT_MS older than its wall-clock arrival (a replay after a
 *   resubscribe) is skipped. While no quote message has arrived for STALE_QUOTE_MS the quote rule is skipped (a dead
 *   quote feed) and the report says so. Arrival times for ordering and windows come from the caller's monotonic clock.
 *
 * Memory stays bounded: counters, plus the prints still inside their STABLE_MS after-window.
 */

export const SIDE_CHECK = Object.freeze({
  STABLE_MS: 250,
  MIN_PRINTS_PER_SIDE: 2000,
  PASS_SHARE: 0.95,
  REVERSED_SHARE: 0.05,
  /** A print whose exchange time is this much older than its arrival is skipped (replayed or stale). */
  STALE_PRINT_MS: 5_000,
  /** With no quote message for longer than this, the quote in force is not trusted. */
  STALE_QUOTE_MS: 10_000,
  /** How far back a print looks for the quote change that cleared its price; the lag histogram's range. */
  LAG_LOOKBACK_MS: 2_000,
  /** Lag histogram bucket width. */
  LAG_BUCKET_MS: 10,
  /** At most this many distinct quote keys and unknown trade types are kept. */
  MAX_KEYS: 50,
});

export type SideVerdict = "PASS" | "REVERSED" | "NOT_CLEAN";

export interface SideTally {
  prints: number;
  volume: number;
  agreePrints: number;
  agreeVolume: number;
  /** agreeVolume / volume; null with no volume. */
  agreeShare: number | null;
}

export interface SideReport {
  verdict: SideVerdict;
  /** Why the verdict is not PASS (empty on a pass). */
  reasons: string[];
  /** Cross-checks that disagree with the verdict, and how to read the all-prints figure. */
  notes: string[];
  /** The headline: prints on a quote with no bid/ask change within STABLE_MS either side. */
  stable: { buy: SideTally; sell: SideTally };
  /** Every counted print, whatever the quote did around it (fast markets disagree here by timing). */
  all: { buy: SideTally; sell: SideTally };
  tickTest: { buy: SideTally; sell: SideTally; direction: "matches" | "reversed" | "unclear" };
  skipped: { noQuote: number; lockedOrCrossed: number; insideSpread: number; badItems: number; stalePrint: number; staleQuote: number };
  /**
   * For the `disagreeing` prints (counted prints on the wrong side of the quote in force), how far `measured` of them
   * arrived behind the latest quote change that moved a side off their price (within lookbackMs): p50/p90 to the
   * bucket's upper edge, and the share over STABLE_MS. Many disagreeing prints measured, mostly over STABLE_MS, look
   * like a trade stream lagging the quotes; few measured, or short delays, do not.
   */
  lag: { disagreeing: number; measured: number; p50Ms: number | null; p90Ms: number | null; over250: number | null; lookbackMs: number };
  /** Prints whose type is neither 0 nor 1, by type ("none" when absent). */
  otherType: { prints: number; volume: number; types: Record<string, number> };
  quoteKeys: { first: string[] | null; seen: string[] };
  quotes: number;
  /** Usable trade items. */
  prints: number;
  settings: typeof SIDE_CHECK;
}

type Side = "buy" | "sell";
interface Pending {
  at: number;
  side: Side;
  volume: number;
  agree: boolean;
  /** No bid/ask change within STABLE_MS before it, and none seen after it so far. */
  stable: boolean;
}
interface Counts {
  prints: number;
  volume: number;
  agreePrints: number;
  agreeVolume: number;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const zero = (): Counts => ({ prints: 0, volume: 0, agreePrints: 0, agreeVolume: 0 });
const pair = () => ({ buy: zero(), sell: zero() });
const add = (c: Counts, volume: number, agree: boolean) => {
  c.prints++;
  c.volume += volume;
  if (agree) {
    c.agreePrints++;
    c.agreeVolume += volume;
  }
};
const tally = (c: Counts): SideTally => ({ ...c, agreeShare: c.volume > 0 ? c.agreeVolume / c.volume : null });
const pct = (x: number | null) => (x === null ? "n/a" : `${(x * 100).toFixed(1)}%`);
/** Quote changes kept for the lag measure. */
const MAX_CLEARED = 1000;
const HAS_OFFSET = /(?:Z|[+-]\d{2}(?::?\d{2})?)$/i;
/** A print's exchange time in ms (epoch ms, or ISO with an explicit offset); null when unreadable. */
function exchangeTime(v: unknown): number | null {
  const t = typeof v === "number" ? v : typeof v === "string" && HAS_OFFSET.test(v.trim()) ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : null;
}
const typeKey = (t: unknown) => (t === undefined ? "none" : typeof t === "number" ? String(t) : JSON.stringify(t).slice(0, 20));

export class SideCheck {
  private bid: number | null = null;
  private ask: number | null = null;
  private lastChangeAt: number | null = null;
  private pending: Pending[] = [];
  private lastAt = -Infinity;
  private readonly stable = pair();
  private readonly all = pair();
  private readonly tick = pair();
  private lastPrice: number | null = null;
  private direction: "up" | "down" | null = null;
  private readonly skipped = { noQuote: 0, lockedOrCrossed: 0, insideSpread: 0, badItems: 0, stalePrint: 0, staleQuote: 0 };
  private lastQuoteAt: number | null = null;
  /** Recent quote changes that moved a side off a price: [arrival, price]. Bounded by LAG_LOOKBACK_MS and MAX_CLEARED. */
  private cleared: Array<[number, number]> = [];
  private readonly lagBuckets = new Array<number>(Math.floor(SIDE_CHECK.LAG_LOOKBACK_MS / SIDE_CHECK.LAG_BUCKET_MS) + 1).fill(0);
  private lagMeasured = 0;
  private lagDisagreeing = 0;
  private lagOver = 0;
  private readonly other = { prints: 0, volume: 0, types: {} as Record<string, number> };
  private firstKeys: string[] | null = null;
  private readonly seenKeys = new Set<string>();
  private quotes = 0;
  private prints = 0;

  constructor(private readonly opts: { onQuoteKeys?: (keys: string[]) => void } = {}) {}

  /** A GatewayQuote push (partial or full) that arrived at `at`. Never throws. */
  quote(at: number, data: unknown): void {
    if (!isObj(data)) return;
    this.advance(at);
    this.quotes++;
    this.lastQuoteAt = at;
    const keys = Object.keys(data).sort();
    for (const k of keys) if (this.seenKeys.size < SIDE_CHECK.MAX_KEYS) this.seenKeys.add(k);
    if (this.firstKeys === null) {
      this.firstKeys = keys;
      try {
        this.opts.onQuoteKeys?.(keys);
      } catch {
        // A logging failure never stops the check.
      }
    }
    const bid = finite(data.bestBid) ? data.bestBid : this.bid;
    const ask = finite(data.bestAsk) ? data.bestAsk : this.ask;
    if (bid === this.bid && ask === this.ask) return;
    for (const old of [this.bid !== bid ? this.bid : null, this.ask !== ask ? this.ask : null]) if (old !== null) this.cleared.push([at, old]);
    while (this.cleared.length > MAX_CLEARED || (this.cleared.length && at - this.cleared[0][0] > SIDE_CHECK.LAG_LOOKBACK_MS)) this.cleared.shift();
    this.bid = bid;
    this.ask = ask;
    this.lastChangeAt = at;
    // Every print still waiting is within STABLE_MS of this change.
    for (const p of this.pending) p.stable = false;
  }

  /**
   * A GatewayTrade payload (an array or one item of {price, volume, type, timestamp, ...}) that arrived at `at` (the
   * monotonic arrival clock). `wallAt`, the wall-clock arrival, lets a print with a readable exchange time more than
   * STALE_PRINT_MS older be skipped. Never throws.
   */
  trade(at: number, payload: unknown, wallAt?: number): void {
    this.advance(at);
    for (const raw of Array.isArray(payload) ? payload : [payload]) {
      if (!isObj(raw) || !finite(raw.price) || !finite(raw.volume) || raw.price <= 0 || raw.volume <= 0) {
        this.skipped.badItems++;
        continue;
      }
      this.prints++;
      const ex = exchangeTime(raw.timestamp);
      if (wallAt !== undefined && ex !== null && wallAt - ex > SIDE_CHECK.STALE_PRINT_MS) {
        this.skipped.stalePrint++;
        continue;
      }
      this.print(at, raw.price, raw.volume, raw.type);
    }
  }

  /** The hub connection dropped: the quote is unknown until it is pushed again, and waiting prints can't be stable. */
  down(at: number): void {
    this.advance(at);
    for (const p of this.pending) this.settle({ ...p, stable: false });
    this.pending = [];
    this.bid = this.ask = this.lastChangeAt = this.lastQuoteAt = null;
    this.cleared = [];
    this.lastPrice = this.direction = null;
  }

  /** The result so far. `endAt` (default: the last message's arrival) closes the after-window of waiting prints. Changes nothing. */
  report(endAt = this.lastAt): SideReport {
    const stable = { buy: { ...this.stable.buy }, sell: { ...this.stable.sell } };
    const all = { buy: { ...this.all.buy }, sell: { ...this.all.sell } };
    for (const p of this.pending) {
      add(all[p.side], p.volume, p.agree);
      if (p.stable && endAt - p.at > SIDE_CHECK.STABLE_MS) add(stable[p.side], p.volume, p.agree);
    }
    const s = { buy: tally(stable.buy), sell: tally(stable.sell) };
    const tickTest = { buy: tally(this.tick.buy), sell: tally(this.tick.sell) };
    const quoteRule = verdictOf(s.buy, s.sell);
    const direction = directionOf(tickTest.buy, tickTest.sell);
    let { verdict, reasons } = quoteRule;
    const notes: string[] = [];
    if ((verdict === "PASS" && direction !== "matches") || (verdict === "REVERSED" && direction !== "reversed")) {
      notes.push(`the tick test reads ${direction} (buy ${pct(tickTest.buy.agreeShare)}, sell ${pct(tickTest.sell.agreeShare)} agree) against a ${verdict} on quotes: check before relying on sides`);
      reasons = [`the quote rule reads ${verdict} but the tick test reads ${direction}: the two checks disagree (a trade stream lagging the quotes flips the quote rule: see lag, how far the disagreeing prints arrived behind the quote change that moved off their price), so no verdict on the mapping`];
      verdict = "NOT_CLEAN";
    }
    if (this.skipped.staleQuote > 0) notes.push(`the quote feed was silent for over ${SIDE_CHECK.STALE_QUOTE_MS} ms while ${this.skipped.staleQuote} prints arrived; they were left out of the quote rule`);
    notes.push("the all-prints figure includes prints near a quote change, where a quote that arrives before its trade puts a correct print on the wrong side: it is not a verdict");
    return {
      verdict,
      reasons,
      notes,
      stable: s,
      all: { buy: tally(all.buy), sell: tally(all.sell) },
      tickTest: { ...tickTest, direction },
      skipped: { ...this.skipped },
      lag: this.lagReport(),
      otherType: { prints: this.other.prints, volume: this.other.volume, types: { ...this.other.types } },
      quoteKeys: { first: this.firstKeys, seen: [...this.seenKeys].sort() },
      quotes: this.quotes,
      prints: this.prints,
      settings: SIDE_CHECK,
    };
  }

  private lagReport(): SideReport["lag"] {
    const n = this.lagMeasured;
    const at = (q: number) => {
      const target = Math.ceil(q * n);
      let sum = 0;
      for (let i = 0; i < this.lagBuckets.length; i++) if ((sum += this.lagBuckets[i]) >= target) return i * SIDE_CHECK.LAG_BUCKET_MS;
      return SIDE_CHECK.LAG_LOOKBACK_MS;
    };
    return { disagreeing: this.lagDisagreeing, measured: n, p50Ms: n ? at(0.5) : null, p90Ms: n ? at(0.9) : null, over250: n ? this.lagOver / n : null, lookbackMs: SIDE_CHECK.LAG_LOOKBACK_MS };
  }

  /** Settle the prints whose after-window closed before `at`. */
  private advance(at: number): void {
    if (at > this.lastAt) this.lastAt = at;
    let i = 0;
    while (i < this.pending.length && at - this.pending[i].at > SIDE_CHECK.STABLE_MS) this.settle(this.pending[i++]);
    if (i) this.pending = this.pending.slice(i);
  }

  private settle(p: Pending): void {
    add(this.all[p.side], p.volume, p.agree);
    if (p.stable) add(this.stable[p.side], p.volume, p.agree);
  }

  private measureLag(at: number, price: number): void {
    for (let i = this.cleared.length - 1; i >= 0; i--) {
      const [t, p] = this.cleared[i];
      const d = at - t;
      if (d > SIDE_CHECK.LAG_LOOKBACK_MS) break;
      if (p !== price) continue;
      this.lagBuckets[Math.ceil(d / SIDE_CHECK.LAG_BUCKET_MS)]++;
      this.lagMeasured++;
      if (d > SIDE_CHECK.STABLE_MS) this.lagOver++;
      return;
    }
  }

  private print(at: number, price: number, volume: number, type: unknown): void {
    const side: Side | null = type === 0 ? "buy" : type === 1 ? "sell" : null;
    // The tick test reads every usable print's price, whatever its type.
    if (this.lastPrice !== null && price !== this.lastPrice) this.direction = price > this.lastPrice ? "up" : "down";
    this.lastPrice = price;
    if (side === null) {
      this.other.prints++;
      this.other.volume += volume;
      const key = typeKey(type);
      if (key in this.other.types || Object.keys(this.other.types).length < SIDE_CHECK.MAX_KEYS) this.other.types[key] = (this.other.types[key] ?? 0) + 1;
      return;
    }
    if (this.direction !== null) add(this.tick[side], volume, (side === "buy") === (this.direction === "up"));
    const { bid, ask } = this;
    if (bid === null || ask === null) return void this.skipped.noQuote++;
    if (this.lastQuoteAt !== null && at - this.lastQuoteAt > SIDE_CHECK.STALE_QUOTE_MS) return void this.skipped.staleQuote++;
    if (bid >= ask) return void this.skipped.lockedOrCrossed++;
    if (price > bid && price < ask) return void this.skipped.insideSpread++;
    const agree = side === "buy" ? price >= ask : price <= bid;
    if (!agree) {
      this.lagDisagreeing++;
      this.measureLag(at, price);
    }
    const stable = this.lastChangeAt === null || at - this.lastChangeAt > SIDE_CHECK.STABLE_MS;
    this.pending.push({ at, side, volume, agree, stable });
  }
}

function verdictOf(buy: SideTally, sell: SideTally): { verdict: SideVerdict; reasons: string[] } {
  const min = SIDE_CHECK.MIN_PRINTS_PER_SIDE;
  if (buy.prints < min || sell.prints < min) {
    return { verdict: "NOT_CLEAN", reasons: [`too few stable prints: buy ${buy.prints}, sell ${sell.prints} (need ${min} each); no verdict on the mapping yet`] };
  }
  const b = buy.agreeShare ?? 0;
  const s = sell.agreeShare ?? 0;
  if (b >= SIDE_CHECK.PASS_SHARE && s >= SIDE_CHECK.PASS_SHARE) return { verdict: "PASS", reasons: [] };
  const shares = `buy ${pct(buy.agreeShare)} and sell ${pct(sell.agreeShare)} of counted stable volume agree`;
  if (b < SIDE_CHECK.REVERSED_SHARE && s < SIDE_CHECK.REVERSED_SHARE) return { verdict: "REVERSED", reasons: [`${shares}: the type mapping is reversed; fix it before anything reads sides`] };
  return { verdict: "NOT_CLEAN", reasons: [`${shares}: type is not a clean side flag; no side read`] };
}

function directionOf(buy: SideTally, sell: SideTally): "matches" | "reversed" | "unclear" {
  if (buy.agreeShare === null || sell.agreeShare === null) return "unclear";
  if (buy.agreeShare > 0.5 && sell.agreeShare > 0.5) return "matches";
  if (buy.agreeShare < 0.5 && sell.agreeShare < 0.5) return "reversed";
  return "unclear";
}
