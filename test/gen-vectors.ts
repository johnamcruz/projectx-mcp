/**
 * Writes vectors/*.json: the scenarios below, replayed through today's code,
 * with each call's result stored as its `expect`. Run it only when a
 * deliberate change to the live computation is approved:
 *   npx tsx test/gen-vectors.ts
 * test/vectors.test.ts then checks the code still reproduces every file.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DOM_TYPE } from "../src/orderflow.js";
import { VECTOR_SCHEMA, runVector, type Vector, type VectorStep } from "./vectors.js";

const M = 60_000;
/** 2026-10-12 17:00 America/Chicago (CDT): a trading-day start. */
const S = Date.UTC(2026, 9, 12, 22, 0);
const NQ = "CON.F.US.ENQ.Z26";
const MNQ = "CON.F.US.MNQ.Z26";
const iso = (t: number) => new Date(t).toISOString();

/** Builds a scenario's steps on one receive clock. */
class Scenario {
  readonly steps: VectorStep[] = [];
  /** The quote feed's session volume, raised by every sided or sideless print pushed. */
  private vol = 1000;
  private last = 100;
  constructor(public t: number, private readonly id = NQ) {}

  call(tool: string, args: Record<string, unknown>) {
    this.steps.push({ at: this.t, call: { tool, args } });
    return this;
  }
  /** GatewayTrade items: [exchange time, price, size, type]. */
  trades(items: Array<[number, number, number, number | null]>, opts: { countVolume?: boolean } = {}) {
    const payload = items.map(([t, price, volume, type]) => ({ symbolId: "F.US.ENQ", price, volume, ...(type === null ? {} : { type }), timestamp: iso(t) }));
    if (opts.countVolume ?? true) for (const [, price, v] of items) {
      this.vol += v;
      this.last = price;
    }
    this.steps.push({ at: this.t, hub: "trade", contractId: this.id, payload });
    return this;
  }
  /** GatewayDepth items: [type, price, volume]; the exchange timestamp is the receive time. */
  depth(items: Array<[number, number, number]>) {
    this.steps.push({ at: this.t, hub: "depth", contractId: this.id, payload: items.map(([type, price, volume]) => ({ type, price, volume, currentVolume: volume, timestamp: iso(this.t) })) });
    return this;
  }
  quote(extra: Record<string, unknown> = {}) {
    this.steps.push({ at: this.t, hub: "quote", contractId: this.id, payload: { symbol: "F.US.ENQ", lastPrice: this.last, volume: this.vol, timestamp: iso(this.t), ...extra } });
    return this;
  }
  tick() {
    this.steps.push({ at: this.t, tick: true });
    return this;
  }
  down() {
    this.steps.push({ at: this.t, hub: "down" });
    return this;
  }
  resubscribe() {
    for (const kind of ["trades", "depth", "quotes"] as const) this.steps.push({ at: this.t, hub: "resubscribed", kind, contractId: this.id });
    return this;
  }
  /** Session volume the trade feed never delivers (a dead or lagging trade subscription). */
  unprinted(contracts: number) {
    this.vol += contracts;
    return this;
  }
  /** Bars History/retrieveBars returns from now on (open times). */
  restBars(times: number[]) {
    this.steps.push({ at: this.t, restBars: times.map((t) => ({ t: iso(t), o: 100, h: 100.5, l: 99.75, c: 100, v: 1 })) });
    return this;
  }
  at(t: number) {
    this.t = t;
    return this;
  }
  /** A live market: a quote every `step` ms and a maintenance pass, up to `until`. */
  pump(until: number, step = 2_000, quote = true) {
    while (this.t < until) {
      this.t = Math.min(until, this.t + step);
      if (quote) this.quote();
      this.tick();
    }
    return this;
  }
}

function vector(name: string, description: string, sc: Scenario, o: Partial<Pick<Vector, "env" | "tickSize">> = {}): Vector {
  return { schema: VECTOR_SCHEMA, name, description, env: o.env ?? {}, tickSize: o.tickSize ?? 0.25, steps: sc.steps };
}

/** Trade side from the exchange flag, and every per-minute trade field. */
function tradeFields(): Vector {
  const sc = new Scenario(S + 2 * M + 10_000);
  sc.call("get_order_flow", { contractId: NQ, minutes: 1 });
  sc.pump(S + 3 * M + 2_000);
  // type 0 = buy aggressor, 1 = sell aggressor; anything else (here 4, and a missing type) has no side.
  sc.trades([[S + 3 * M + 1_000, 100, 12, 0], [S + 3 * M + 1_500, 100.25, 3, 0], [S + 3 * M + 2_000, 99.75, 10, 1], [S + 3 * M + 2_000, 99.5, 1, 1]]);
  sc.pump(S + 4 * M + 2_000);
  sc.trades([[S + 4 * M + 1_000, 100, 2, 0], [S + 4 * M + 1_200, 100, 5, 4], [S + 4 * M + 1_300, 100.25, 1, null]]);
  sc.pump(S + 5 * M + 2_000);
  sc.trades([[S + 5 * M + 1_000, 99.75, 4, 1]]);
  sc.pump(S + 6 * M + 2_000);
  // A trade after the minute's end + 2 s settles it early.
  sc.trades([[S + 6 * M + 1_000, 100, 1, 0]]);
  sc.pump(S + 6 * M + 12_000);
  sc.call("get_order_flow", { contractId: NQ, minutes: 5 });
  sc.call("get_order_flow", { contractId: NQ, minutes: 5, largePrint: 3 });
  sc.call("get_trades", { contractId: NQ, limit: 20 });
  return vector(
    "trade-fields",
    "bv/sv from the GatewayTrade type flag (0 buy, 1 sell, else sideless), delta, volume, trades, vwap, high, low, maxPrint, large prints at two thresholds, ofiTrades; a sideless print makes its minute incomplete.",
    sc,
  );
}

/** Quote OFI and book imbalance from the L2 book, timed by receive time. */
function bookFields(): Vector {
  const sc = new Scenario(S + 2 * M + 10_000);
  sc.call("get_order_flow", { contractId: NQ, minutes: 1 });
  sc.pump(S + 3 * M);
  sc.depth([[DOM_TYPE.Reset, 0, 0], [DOM_TYPE.Bid, 99.75, 10], [DOM_TYPE.Bid, 99.5, 20], [DOM_TYPE.Ask, 100, 5], [DOM_TYPE.Ask, 100.25, 15]]);
  sc.pump(S + 3 * M + 15_000);
  sc.depth([[DOM_TYPE.Bid, 99.75, 14]]); // bid size up: +14 - 10
  sc.pump(S + 3 * M + 30_000);
  sc.depth([[DOM_TYPE.Ask, 100, 2]]); // ask size down: -2 + 5
  sc.pump(S + 3 * M + 45_000);
  sc.depth([[DOM_TYPE.NewBestBid, 100, 3], [DOM_TYPE.BestAsk, 100.25, 15]]); // bid up a tick; ask 100 removed, best ask 100.25
  sc.pump(S + 3 * M + 50_000);
  sc.depth([[DOM_TYPE.Trade, 100.25, 1], [DOM_TYPE.Fill, 100.25, 1], [DOM_TYPE.Low, 99, 0], [DOM_TYPE.High, 101, 0]]); // ignored by the book
  sc.pump(S + 3 * M + 55_000);
  sc.depth([[DOM_TYPE.Ask, 100.25, 0]]); // the only ask empties: the book stays valid (both sides were seen) with no asks
  sc.pump(S + 4 * M + 30_000);
  sc.depth([[DOM_TYPE.Ask, 100.5, 8]]);
  sc.pump(S + 5 * M + 12_000);
  sc.call("get_order_flow", { contractId: NQ, minutes: 3 });
  sc.call("get_market_depth", { contractId: NQ, levels: 5, imbalanceLevels: 2, history: 50 });
  sc.call("get_top_of_book", { contractId: NQ, history: 50 });
  return vector(
    "book-fields",
    "ofiQuote (Cont-Kukanov-Stoikov on the L2 book's best levels, per depth message) and bookImbalance (top-5 L2 levels, time-weighted over receive time while the book is valid), the L2 book rules (Reset, Best/NewBest clearing levels through the price, size 0 removing, Trade/Fill/Low/High ignored).",
    sc,
  );
}

/** Completeness: partial first minute, silence, trade-feed mismatch, disconnect, late print, bad timestamp. */
function completeness(): Vector {
  const sc = new Scenario(S + 2 * M + 10_000);
  sc.call("get_order_flow", { contractId: NQ, minutes: 1 });
  sc.pump(S + 4 * M + 12_000);
  // A silence over 10 s: no message from +12 s to +40 s.
  sc.at(S + 4 * M + 40_000).quote().tick();
  sc.pump(S + 6 * M);
  // The quote feed's session volume rises with no print: the trade feed missed it.
  sc.at(S + 6 * M + 5_000).unprinted(50).quote().tick();
  sc.pump(S + 7 * M + 12_000);
  // A print with an unusable timestamp (no offset): counted at the receive time and makes its minute incomplete.
  sc.steps.push({ at: sc.t, hub: "trade", contractId: NQ, payload: [{ price: 100, volume: 1, type: 0, timestamp: "2026-10-12T22:07:12" }] });
  sc.pump(S + 9 * M + 12_000);
  // A late print for a minute already final: counted, never applied.
  sc.trades([[S + 8 * M + 30_000, 100, 7, 0]], { countVolume: false });
  sc.pump(S + 10 * M);
  // A disconnect and resubscribe: the minutes it touches are incomplete; replayed prints from before the resubscribe are ignored.
  sc.at(S + 10 * M + 20_000).down().tick();
  sc.at(S + 11 * M + 10_000).resubscribe();
  sc.trades([[S + 10 * M + 15_000, 100, 9, 0]], { countVolume: false });
  sc.pump(S + 14 * M + 12_000);
  sc.call("get_order_flow", { contractId: NQ, minutes: 13 });
  return vector(
    "completeness",
    "complete=false for the first partial minute, a minute touched by a silence over 10 s, a minute whose quote volume rose with no print (tradeFeedMismatch), a minute with a bad-timestamp print, and minutes around a disconnect; late and replayed prints are counted, not applied.",
    sc,
  );
}

/** Bars, windows, footprint, book fields on bars, and the session cumulative delta. */
function barsAndSession(): Vector {
  const sc = new Scenario(S - 2 * M);
  sc.call("get_order_flow", { contractId: NQ, minutes: 1 });
  sc.pump(S + 10_000);
  // Depth messages in the middle of minutes: the book is defined for 30 s of the first minute, and its
  // imbalance changes mid-minute, so a bar's plain mean of minute means differs from a time-weighted mean.
  const depth: Array<[number, Array<[number, number, number]>]> = [
    [S + 30_000, [[DOM_TYPE.Reset, 0, 0], [DOM_TYPE.Bid, 99.75, 10], [DOM_TYPE.Ask, 100, 5]]],
    [S + M + 40_000, [[DOM_TYPE.Bid, 99.75, 20]]],
    [S + 3 * M + 10_000, [[DOM_TYPE.Ask, 100, 25]]],
  ];
  const prints: Array<[number, number, number, number]> = [
    [S + 5_000, 100, 4, 0],
    [S + M + 5_000, 100.25, 9, 0],
    [S + M + 6_000, 100, 2, 1],
    [S + 2 * M + 5_000, 100, 1, 0],
    [S + 3 * M + 5_000, 99.75, 6, 1],
    [S + 4 * M + 5_000, 99.75, 12, 1],
    [S + 5 * M + 5_000, 100, 3, 0],
    [S + 7 * M + 5_000, 100.5, 11, 0],
    [S + 8 * M + 5_000, 100.25, 2, 1],
  ];
  const events = [...depth.map(([t, d]) => ({ t, run: () => sc.depth(d) })), ...prints.map((p) => ({ t: p[0] + 1_000, run: () => sc.trades([p]) }))].sort((a, b) => a.t - b.t);
  for (const e of events) {
    sc.pump(e.t);
    e.run();
  }
  sc.pump(S + 10 * M + 12_000);
  sc.call("get_order_flow", { contractId: NQ, minutes: 12 });
  sc.call("get_footprint", { contractId: NQ, barMinutes: 5, bars: 3, imbalanceRatio: 3 });
  // 5-minute MNQ bars (NQ's flow); the last returned bar is complete, and the 3-bar window of each reaches before the first bar.
  sc.restBars([S - 5 * M, S, S + 5 * M]);
  sc.call("get_bars", { contractId: MNQ, unit: "minute", unitNumber: 5, limit: 3, includeOrderFlow: true, flowWindows: [2, 3] });
  // 1-minute bars: S+6m is quiet but complete (vwap and ofiTrade null); the 3-bar window of S+5m needs S+3m and S+4m, before the first returned bar.
  sc.restBars([S + 5 * M, S + 6 * M]);
  sc.call("get_bars", { contractId: NQ, unit: "minute", unitNumber: 1, limit: 2, includeOrderFlow: true, flowWindows: [1, 3] });
  // A quiet hour (quotes every 8 s), then hour bars: the 17:00 CT hour is complete.
  sc.pump(S + 62 * M + 12_000, 8_000);
  sc.restBars([S - 60 * M, S]);
  sc.call("get_bars", { contractId: MNQ, unit: "hour", unitNumber: 1, limit: 2, includeOrderFlow: true, flowWindows: [1, 2] });
  return vector(
    "bars-and-session",
    "get_footprint bars (volume at price, POC, imbalance flags with tick 0.25); get_bars includeOrderFlow: MNQ bars carry NQ's flow, 5-minute bars with 2- and 3-bar windows reaching before the first bar, ofiQuote and the plain mean of minute bookImbalance on bars, a quiet complete 1-minute bar, hour bars; and the session cumulative delta from the 17:00 CT trading-day start.",
    sc,
  );
}

/**
 * rthCvd and cvd on bars around the regular session anchors (08:30 and 15:00 America/Chicago), one trading day in CDT
 * and one in CST. Every minute carries a buy of 3 and a sell of 1 (delta +2). The feed starts after the 17:00 CT session
 * start, so cvd is null (the session is not fully known); rthCvd counts from 08:30.
 */
function rthReads(): Vector {
  // A quote and a maintenance pass every 10 s (the longest silence, and the longest gap between passes, a complete minute allows); one print pair a minute.
  const quiet = (sc: Scenario, from: number, to: number) => {
    sc.pump(from + 1_000, 10_000);
    for (let t = from; t < to; t += M) {
      sc.at(t + 1_000).trades([[t + 1_000, 100, 3, 0], [t + 1_000, 99.75, 1, 1]]);
      sc.pump(t + M + 1_000, 10_000);
    }
    sc.pump(to + 12_000, 10_000);
  };
  const cdtOpen = Date.UTC(2026, 9, 13, 13, 30); // Tue 2026-10-13 08:30 CDT
  const cstOpen = Date.UTC(2026, 11, 1, 14, 30); // Tue 2026-12-01 08:30 CST
  const cstClose = Date.UTC(2026, 11, 1, 21, 0); // 15:00 CST
  const sc = new Scenario(cdtOpen - 7 * M);
  sc.call("get_order_flow", { contractId: NQ, minutes: 1 });
  quiet(sc, cdtOpen - 5 * M, cdtOpen + 6 * M);
  sc.restBars([cdtOpen - 5 * M, cdtOpen]);
  sc.call("get_bars", { contractId: NQ, unit: "minute", unitNumber: 5, limit: 2, includeOrderFlow: true, flowWindows: [] });
  sc.at(cstOpen - 32 * M);
  sc.call("get_order_flow", { contractId: NQ, minutes: 1 });
  quiet(sc, cstOpen - 30 * M, cstClose + 8 * M);
  sc.restBars([cstOpen - 5 * M, cstOpen, cstClose - 5 * M, cstClose - 2 * M, cstClose]);
  sc.call("get_bars", { contractId: NQ, unit: "minute", unitNumber: 5, limit: 5, includeOrderFlow: true, flowWindows: [] });
  sc.restBars([cstClose - 60 * M]);
  sc.call("get_bars", { contractId: NQ, unit: "hour", unitNumber: 1, limit: 1, includeOrderFlow: true, flowWindows: [] });
  // Bars that straddle 08:30: the 08:00-09:00 hour and the 08:28-08:31 3-minute bar count from 08:30 only.
  sc.restBars([cstOpen - 30 * M]);
  sc.call("get_bars", { contractId: NQ, unit: "hour", unitNumber: 1, limit: 1, includeOrderFlow: true, flowWindows: [] });
  sc.restBars([cstOpen - 2 * M]);
  sc.call("get_bars", { contractId: NQ, unit: "minute", unitNumber: 3, limit: 1, includeOrderFlow: true, flowWindows: [] });
  return vector(
    "rth-reads",
    "get_bars flow rthCvd around 08:30 and 15:00 America/Chicago on a CDT (2026-10-13) and a CST (2026-12-01) trading day, the feed starting a few minutes before 08:30 (so cvd is null: the session start is not covered): a bar ending at 08:30 has no rthCvd, one from 08:30 counts from there, a bar straddling 08:30 (an hour from 08:00, a 3-minute bar from 08:28) counts from 08:30, a bar ending exactly at 15:00 has the full regular-session sum, a bar straddling or starting at 15:00 has none; poc and stacked fields at tick 0.25.",
    sc,
  );
}

/**
 * get_level_flow at a support (99.50) price approaches from above: a book of 10 levels a side, six quiet minutes for the
 * session baselines, then sellers hit 99.75 and 99.50, the bid at 99.50 is hit and refilled, size is pulled at 99.50
 * (a cancel) and added again, one print trades a tick through (99.25), a NewBestBid sweep removes 99.75, and buyers
 * lift the offer in the last 30 s. Calls: two prices (P and an off-grid one), the micro (its full-size contract's
 * tape), a window ending before now (the book at asOf rebuilt by undoing later changes), band 0, and a window starting
 * before the subscription (incomplete).
 */
function levelFlow(): Vector {
  const sc = new Scenario(S + 2 * M + 10_000);
  // The first get_level_flow call subscribes and starts the at-level history (incomplete: nothing kept before it).
  sc.call("get_level_flow", { contractId: NQ, prices: [100], since: iso(S + 2 * M) });
  sc.pump(S + 3 * M);
  const book: Array<[number, number, number]> = [[DOM_TYPE.Reset, 0, 0]];
  for (let k = 0; k < 10; k++) book.push([DOM_TYPE.Bid, 99.75 - 0.25 * k, 10 + 2 * k], [DOM_TYPE.Ask, 100 + 0.25 * k, 12 + k]);
  sc.depth(book);
  // Six minutes of quiet trading for the baselines: volumes 6, 8, 10, 12, 14, 16 (delta +2, -2 alternating).
  for (let m = 3; m < 9; m++) {
    sc.pump(S + m * M + 20_000);
    const half = 3 + (m - 3);
    const d = m % 2 ? 1 : -1;
    sc.trades([[S + m * M + 19_800, 100, half + d, 0], [S + m * M + 19_900, 99.75, half - d, 1]]);
  }
  sc.pump(S + 9 * M + 2_000);
  const T = S + 9 * M;
  const ev: Array<[number, () => void]> = [
    [T + 5_000, () => sc.trades([[T + 4_800, 99.75, 6, 1], [T + 4_900, 99.5, 4, 1]])],
    [T + 5_000, () => sc.depth([[DOM_TYPE.Bid, 99.5, 8]])], // 12 -> 8: hit for 4
    [T + 8_000, () => sc.depth([[DOM_TYPE.Bid, 99.5, 14]])], // refilled 4 of 4, added 2 more
    [T + 12_000, () => sc.trades([[T + 11_800, 99.5, 9, 1], [T + 11_900, 99.5, 3, 1]])],
    [T + 12_000, () => sc.depth([[DOM_TYPE.Bid, 99.5, 2]])], // hit for 12
    [T + 15_000, () => sc.depth([[DOM_TYPE.Bid, 99.5, 0]])], // pulled 2 (a cancel)
    [T + 18_000, () => sc.trades([[T + 17_800, 99.25, 2, 1]])], // one tick through
    [T + 20_000, () => sc.depth([[DOM_TYPE.Bid, 99.5, 11]])], // back: refilled 11 of 14 owed
    [T + 25_000, () => sc.depth([[DOM_TYPE.NewBestBid, 99.5, 11]])], // sweeps the bid at 99.75 (not P)
    [T + 40_000, () => sc.trades([[T + 39_800, 99.75, 5, 0], [T + 39_900, 99.5, 2, 0]])],
    [T + 45_000, () => sc.depth([[DOM_TYPE.Ask, 99.75, 7]])],
    [T + 50_000, () => sc.trades([[T + 49_800, 100, 8, 0], [T + 49_900, 99.75, 1, 1]])],
  ];
  for (const [t, run] of ev) {
    if (t > sc.t) sc.pump(t);
    run();
  }
  sc.pump(T + 55_000);
  sc.call("get_level_flow", { contractId: NQ, prices: [99.5, 99.8], since: iso(T) });
  sc.call("get_level_flow", { contractId: MNQ, prices: [99.5], since: iso(T), bandTicks: 0 });
  sc.call("get_level_flow", { contractId: NQ, prices: [99.5], since: iso(T), until: iso(T + 16_000) });
  sc.call("get_level_flow", { contractId: NQ, prices: [99.5], since: iso(S + 2 * M) });
  return vector(
    "level-flow",
    "get_level_flow at 99.50 approached from above: aggressive volume at and near the price, progress past it, resting size, size added, pulled and refilled, the largest print, 30 s and 60 s delta, the session baselines and the ratios; an off-grid price, the micro, a window ending before now (the book rebuilt at asOf), band 0, and a window before the subscription (incomplete).",
    sc,
  );
}

/**
 * The stacked runs' volume and its comparison with the session's normal volume per minute (the order flow book's rule:
 * the ratio and the volume together). Six minutes of 80 to 130 contracts from the 17:00 CT session start (the baseline; an even
 * count takes the mean of the two middle values) after a heavy minute of the previous session (never counted), then one minute each: a 10:1 on 10 contracts, a 3:1 two-level run on 300 a level, a 3:1 sell run on
 * 120, a minute with no run, and a minute with a sideless print (incomplete: every value null).
 */
function stackedRuns(): Vector {
  const sc = new Scenario(S - 2 * M);
  sc.call("get_order_flow", { contractId: NQ, minutes: 1 });
  // 16:59 CT, the previous session: 5000 contracts that no baseline of the new session may count.
  sc.pump(S - M + 6_000);
  sc.trades([[S - M + 5_000, 100, 3000, 0], [S - M + 5_000, 99.75, 2000, 1]]);
  sc.pump(S + 10_000);
  const minute: Array<Array<[number, number, number | null]>> = [
    // S to S+5m: 80, 90, 100, 110, 120, 130 contracts (60 % bought at 100, 40 % sold at 99.75: no run).
    ...Array.from({ length: 6 }, (_, k): Array<[number, number, number | null]> => [[100, 0.6 * (80 + 10 * k), 0], [99.75, 0.4 * (80 + 10 * k), 1]]),
    // S+6m: a 10:1 at 100.25 on 10 contracts (1 sold at 100).
    [[100, 1, 1], [100.25, 10, 0]],
    // S+7m: a 3:1 at 100.25 and 100.5 on 300 contracts each (100 sold one tick below each).
    [[100, 100, 1], [100.25, 100, 1], [100.25, 300, 0], [100.5, 300, 0]],
    // S+8m: a 3:1 sell run at 100.5 on 120 contracts (40 bought one tick above).
    [[100.5, 120, 1], [100.75, 40, 0]],
    // S+9m: two-sided at one price: no run.
    [[100, 50, 0], [100, 50, 1]],
    // S+10m: a sideless print: the minute is incomplete.
    [[100, 5, 0], [100, 2, null]],
  ];
  minute.forEach((items, m) => {
    const t = S + m * M + 5_000;
    sc.pump(t + 1_000);
    sc.trades(items.map(([price, size, type]): [number, number, number, number | null] => [t, price, size, type]));
  });
  sc.pump(S + 11 * M + 12_000);
  sc.call("get_footprint", { contractId: NQ, barMinutes: 1, bars: 6, imbalanceRatio: 3 });
  // 1-minute bars: S+2m (under 5 baseline minutes: no ratio), then each case.
  sc.restBars([S + 2 * M, S + 6 * M, S + 7 * M, S + 8 * M, S + 9 * M, S + 10 * M]);
  sc.call("get_bars", { contractId: NQ, unit: "minute", unitNumber: 1, limit: 6, includeOrderFlow: true, flowWindows: [] });
  // A 5-minute MNQ bar from S+5m (NQ's flow): the runs over the bar's whole footprint, per minute of the bar against the normal before S+5m.
  sc.restBars([S + 5 * M]);
  sc.call("get_bars", { contractId: MNQ, unit: "minute", unitNumber: 5, limit: 1, includeOrderFlow: true, flowWindows: [] });
  return vector(
    "stacked-runs",
    "get_bars flow stackedBuyVolume/stackedSellVolume (the aggressive side's contracts across the run's levels) and stackedBuyVsNormal/stackedSellVsNormal (that volume per bar minute over the session's median volume per minute before the bar, get_level_flow's volumePerMin): a 10:1 on 10 contracts, a 3:1 on 300 a level, a sell run, no run (0), a bar before 5 baseline minutes (ratio null), an incomplete bar (all null), and a 5-minute bar.",
    sc,
  );
}

/**
 * The stack zone (stackedBuyLow/High, stackedSellLow/High), the run's smallest ratio (stackedBuyMinRatio,
 * stackedSellMinRatio, rounded down) and the bar's volume against the 10 bars before it (volumeVsRecent).
 */
function stackZone(): Vector {
  const sc = new Scenario(S - 2 * M);
  sc.call("get_order_flow", { contractId: NQ, minutes: 1 });
  // 16:59 CT, the previous session: never one of a new-session bar's 10.
  sc.pump(S - M + 6_000);
  sc.trades([[S - M + 5_000, 100, 300, 0], [S - M + 5_000, 99.75, 200, 1]]);
  sc.pump(S + 10_000);
  const minute: Array<Array<[number, number, number | null]>> = [
    // S to S+9m: 20 contracts a minute (12 bought at 100, 8 sold at 99.75: no run).
    ...Array.from({ length: 10 }, (): Array<[number, number, number | null]> => [[100, 12, 0], [99.75, 8, 1]]),
    // S+10m: a buy run at 100.25-100.75: 16/4 = 4, 25/5 = 5, 999/250 = 3.996 (3.99 rounded down); 1299 contracts.
    [[100, 4, 1], [100.25, 5, 1], [100.5, 250, 1], [100.25, 16, 0], [100.5, 25, 0], [100.75, 999, 0]],
    // S+11m: a sell run at 100.25-100.5: 30/6 = 5, 40/10 = 4; 86 contracts.
    [[100.25, 30, 1], [100.5, 40, 1], [100.5, 6, 0], [100.75, 10, 0]],
    // S+12m: a sideless print: the minute is incomplete.
    [[100, 5, 0], [100, 2, null]],
  ];
  minute.forEach((items, m) => {
    const t = S + m * M + 5_000;
    sc.pump(t + 1_000);
    sc.trades(items.map(([price, size, type]): [number, number, number, number | null] => [t, price, size, type]));
  });
  sc.pump(S + 13 * M + 12_000);
  // 1-minute bars: S+9m (its 10 reach into the previous session: null), the buy run, the sell run, the incomplete bar.
  sc.restBars([S + 9 * M, S + 10 * M, S + 11 * M, S + 12 * M]);
  sc.call("get_bars", { contractId: NQ, unit: "minute", unitNumber: 1, limit: 4, includeOrderFlow: true, flowWindows: [] });
  // The buy run's bar asked alone (its 10 are read though no bar of the request is among them), as MNQ (NQ's flow).
  sc.restBars([S + 10 * M]);
  sc.call("get_bars", { contractId: MNQ, unit: "minute", unitNumber: 1, limit: 1, includeOrderFlow: true, flowWindows: [] });
  return vector(
    "stack-zone",
    "get_bars flow stackedBuyLow/High and stackedSellLow/High (the run's price zone), stackedBuyMinRatio/stackedSellMinRatio (the smallest diagonal ratio across the run's levels, rounded down to 2 decimals: 3.996 is 3.99) and volumeVsRecent (the bar's flow volume over the mean of the 10 same-size bars before it, rounded down; null when one of those is in the previous session or incomplete): ten 20-contract minutes from 17:00 CT, a buy run on 1299 contracts, a sell run, an incomplete bar, and the buy run's bar asked alone as MNQ.",
    sc,
  );
}

/**
 * The opening auction print: the CME's opening print of a trading day is matched in the auction, not by an aggressor,
 * so the hub gives it no side. From a feed live before 17:00 CT, the trading day's first print and every sideless print
 * at its exchange time are opening auction prints: in volume and auctionVolume, in no side, and not a gap (the minute is
 * complete, cumDelta and cvd run from 17:00 CT, get_level_flow at the opening price is complete). A later sideless print
 * is a gap as before.
 */
function openingAuction(): Vector {
  const sc = new Scenario(S - 2 * M);
  sc.call("get_order_flow", { contractId: NQ, minutes: 1 });
  // The first get_level_flow call starts the at-level history (incomplete: nothing kept before it).
  sc.call("get_level_flow", { contractId: NQ, prices: [100], since: iso(S - 3 * M) });
  sc.pump(S - 6_000);
  sc.depth([[DOM_TYPE.Reset, 0, 0], [DOM_TYPE.Bid, 99.75, 10], [DOM_TYPE.Ask, 100, 12], [DOM_TYPE.Bid, 99.5, 15], [DOM_TYPE.Ask, 100.25, 9]]);
  sc.pump(S + 1_000);
  // The opening print, 70 ms after 17:00 CT, in two items with no type (no side), then the first sided prints.
  sc.trades([[S + 70, 100, 19, null], [S + 70, 100, 2, null], [S + 500, 100.25, 3, 0], [S + 600, 100, 1, 1]]);
  sc.pump(S + M + 6_000);
  sc.trades([[S + M + 5_000, 100, 4, 0], [S + M + 5_500, 99.75, 2, 1]]);
  sc.pump(S + 2 * M + 11_000);
  // A sideless print that is not the opening print: its minute is incomplete, cumDelta null from it.
  sc.trades([[S + 2 * M + 10_000, 100, 1, 4], [S + 2 * M + 10_500, 100, 2, 0]]);
  sc.pump(S + 3 * M + 6_000);
  sc.trades([[S + 3 * M + 5_000, 100.25, 5, 0]]);
  sc.pump(S + 4 * M + 12_000);
  sc.call("get_order_flow", { contractId: NQ, minutes: 6 });
  sc.restBars([S - M, S, S + M, S + 2 * M, S + 3 * M]);
  sc.call("get_bars", { contractId: NQ, unit: "minute", unitNumber: 1, limit: 5, includeOrderFlow: true, flowWindows: [2] });
  // The micro's bar carries NQ's flow.
  sc.restBars([S]);
  sc.call("get_bars", { contractId: MNQ, unit: "minute", unitNumber: 1, limit: 1, includeOrderFlow: true, flowWindows: [] });
  // At the opening price from 17:00 CT (the opening print is the window's largest print, with no side), and a window
  // after it whose 60 s delta reaches back over it.
  sc.call("get_level_flow", { contractId: NQ, prices: [100, 100.25], since: iso(S), until: iso(S + 50_000) });
  sc.call("get_level_flow", { contractId: NQ, prices: [100], since: iso(S + 1_000), until: iso(S + 50_000) });
  return vector(
    "opening-auction",
    "The opening auction print from a feed live before 17:00 CT: two sideless prints at the trading day's first print time count in volume and auctionVolume, not in bv/sv; the minute is complete, cumDelta and bar cvd run from 17:00 CT, get_level_flow at the opening price is complete; a later sideless print still makes its minute incomplete (cumDelta and cvd null from it).",
    sc,
  );
}

/**
 * A feed subscribed 1 s before 17:00 CT, within the 2 s a minute's subscription needs before it (FINALIZE_GRACE_MS),
 * can't show it saw the trading day's first print: its first sideless print stays a gap.
 */
function openingAuctionLate(): Vector {
  const sc = new Scenario(S - 1_000);
  sc.call("get_order_flow", { contractId: NQ, minutes: 1 });
  sc.pump(S + 1_000);
  sc.trades([[S + 70, 100, 19, null], [S + 500, 100.25, 3, 0]]);
  sc.pump(S + M + 6_000);
  sc.trades([[S + M + 5_000, 100, 4, 0]]);
  sc.pump(S + 2 * M + 12_000);
  sc.call("get_order_flow", { contractId: NQ, minutes: 3 });
  return vector(
    "opening-auction-late",
    "A feed subscribed 1 s before 17:00 CT (within the 2 s grace): its first print, sideless, is not called the opening print (sidelessVolume, the minute incomplete).",
    sc,
  );
}

/**
 * What keeps a sideless first print from counting as the opening print, one trading-day open each: a flagged first
 * print (the day has none: a sideless print at its time is a gap), a silence over 10 s that ends after 17:00 CT, and a
 * trade item skipped as malformed before the first print. Each minute with the sideless print is incomplete.
 */
function openingAuctionGuard(kind: "flagged" | "silence" | "skipped"): Vector {
  const sc = new Scenario(S - 2 * M);
  sc.call("get_order_flow", { contractId: NQ, minutes: 1 });
  if (kind === "silence") {
    sc.pump(S - 12_000);
    sc.pump(S + 1_000, 5_000, false); // maintenance passes only: no hub message from S - 12 s to S + 1 s, when the prints come
  } else sc.pump(S + 1_000);
  if (kind === "flagged") sc.trades([[S + 70, 100, 19, 0], [S + 70, 100, 2, null], [S + 500, 100.25, 3, 0]]);
  else {
    if (kind === "skipped") sc.trades([[S + 60, 100, 0, null]], { countVolume: false });
    sc.trades([[S + 70, 100, 19, null], [S + 500, 100.25, 3, 0]]);
  }
  sc.pump(S + M + 6_000);
  sc.trades([[S + M + 5_000, 100, 4, 0]]);
  sc.pump(S + 2 * M + 12_000);
  sc.call("get_order_flow", { contractId: NQ, minutes: 3 });
  const what = {
    flagged: "A flagged first print keeps its side and the day has no opening auction print: a sideless print at its exchange time is a gap (the minute incomplete).",
    silence: "No hub message from 12 s before 17:00 CT to the first print, 1 s after it (a silence over 10 s ending after the start): the first print, sideless, is not shown to be the first (the minute incomplete).",
    skipped: "A trade item skipped as malformed (volume 0) before the first print: the first print, sideless, is not shown to be the first (the minute incomplete).",
  }[kind];
  return vector(`opening-auction-${kind}`, what, sc);
}

/**
 * The quote feed shows 300 contracts traded in 17:00 CT's minute that the trade feed never delivered, then a sideless
 * first print: the minute is incomplete (a trade-feed mismatch), and the print does not stand as the opening print in
 * get_level_flow either (the day's real first print may be the missed volume).
 */
function openingAuctionMismatch(): Vector {
  const sc = new Scenario(S - 2 * M);
  sc.call("get_order_flow", { contractId: NQ, minutes: 1 });
  sc.call("get_level_flow", { contractId: NQ, prices: [100], since: iso(S - 3 * M) });
  sc.pump(S - 6_000);
  sc.depth([[DOM_TYPE.Reset, 0, 0], [DOM_TYPE.Bid, 99.75, 10], [DOM_TYPE.Ask, 100, 12]]);
  sc.pump(S);
  sc.unprinted(300);
  sc.pump(S + 30_000);
  sc.trades([[S + 29_900, 100, 5, null]]);
  sc.pump(S + M + 6_000);
  sc.trades([[S + M + 5_000, 100, 4, 0]]);
  sc.pump(S + 2 * M + 12_000);
  sc.call("get_order_flow", { contractId: NQ, minutes: 3 });
  sc.call("get_level_flow", { contractId: NQ, prices: [100], since: iso(S + 10_000), until: iso(S + 50_000) });
  return vector(
    "opening-auction-mismatch",
    "300 contracts on the quote feed in 17:00 CT's minute that the trade feed never delivered, then a sideless first print: the minute is incomplete (tradeFeedMismatch), cumDelta null, and get_level_flow over the print is incomplete (it does not stand as the opening print).",
    sc,
  );
}

async function main() {
  const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "vectors");
  mkdirSync(dir, { recursive: true });
  // `npx tsx test/gen-vectors.ts level-flow` writes only the named vectors (the others must stay byte-identical).
  const only = process.argv.slice(2);
  for (const v of [tradeFields(), bookFields(), completeness(), barsAndSession(), rthReads(), levelFlow(), stackedRuns(), stackZone(), openingAuction(), openingAuctionLate(), openingAuctionGuard("flagged"), openingAuctionGuard("silence"), openingAuctionGuard("skipped"), openingAuctionMismatch()].filter((x) => !only.length || only.includes(x.name))) {
    const results = await runVector(v);
    let i = 0;
    for (const s of v.steps) if ("call" in s) s.expect = results[i++];
    writeFileSync(join(dir, `${v.name}.json`), `${JSON.stringify(v, null, 1)}\n`);
    process.stderr.write(`wrote vectors/${v.name}.json (${v.steps.length} steps)\n`);
  }
}

void main();
