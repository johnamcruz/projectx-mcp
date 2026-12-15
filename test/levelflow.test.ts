import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { levelFields, loadConfig, publicConfig } from "../src/config.js";
import { FlowFeed } from "../src/flowfeed.js";
import { ChangeTape, LEVEL_FLOW, PrintTape, levelEntry, levelFlow, levelMedian, levelNormal, onGrid, type LevelFlowInput, type LevelPrint } from "../src/levelflow.js";
import { DOM_TYPE } from "../src/orderflow.js";
import { OK, fakeClock, fakeFlowHub, setup } from "./helpers.js";

const T = Date.UTC(2026, 9, 12, 22, 9);
const base = (o: Partial<LevelFlowInput> = {}): LevelFlowInput => ({
  prices: [100],
  tick: 0.25,
  bandTicks: 2,
  since: T,
  asOf: T + 60_000,
  prints: [],
  before: null,
  changes: [],
  resting: () => 0,
  topSizes: null,
  minutes: [],
  ...o,
});
const pr = (t: number, price: number, size: number, side: LevelPrint["side"]): LevelPrint => ({ t, price, size, side });
const one = (o: Partial<LevelFlowInput>) => levelFlow(base(o)).levels[0];

describe("levelflow: the pure values", () => {
  it("median, the grid, and ratios rounded to 2 decimals or null", () => {
    expect([levelMedian([]), levelMedian([3, 1, 2]), levelMedian([4, 1, 2, 3])]).toEqual([null, 2, 2.5]);
    expect([onGrid(99.8, 0.25), onGrid(99.87, 0.25), onGrid(0.3, 0.1)]).toEqual([99.75, 99.75, 0.3]);
    const n = levelNormal({ minutes: [1, 2, 3, 4, 5].map((k) => ({ t: T - k * 60_000, bv: k, sv: 0, volume: k, trades: 1, complete: true })), topSizes: [3] });
    expect(n).toEqual({ basis: "session", from: new Date(T - 5 * 60_000).toISOString(), minutes: 5, volumePerMin: 3, absDeltaPerMin: 3, meanPrint: 3, restingPerLevel: 3 });
    const e = one({ prints: [pr(T + 40_000, 100, 10, "buy")], minutes: [1, 2, 3, 4, 5].map((k) => ({ t: T - k * 60_000, bv: 3, sv: 0, volume: 3, trades: 1, complete: true })), topSizes: [7] });
    // 10 contracts in a 1-minute window over a normal of 3 per minute; delta 10 over half of 3.
    expect([e.nearVolumeVsNormal, e.delta30sVsNormal, e.delta60sVsNormal, e.largestPrintVsNormal, e.restingBidVsNormal]).toEqual([3.33, 6.67, 3.33, 3.33, 0]);
  });

  it("baselines need 5 complete minutes with trading; incomplete and empty minutes are skipped", () => {
    const m = (k: number, o = {}) => ({ t: T - k * 60_000, bv: 1, sv: 0, volume: 1, trades: 1, complete: true, ...o });
    const four = levelNormal({ minutes: [m(1), m(2), m(3), m(4), m(5, { complete: false }), m(6, { volume: 0, trades: 0, bv: 0 })], topSizes: null });
    expect([four.minutes, four.volumePerMin, four.absDeltaPerMin, four.meanPrint, four.restingPerLevel]).toEqual([4, null, null, null, null]);
    const e = one({ prints: [pr(T + 1, 100, 1, "buy")], minutes: [m(1), m(2), m(3), m(4)] });
    expect([e.nearVolumeVsNormal, e.delta30sVsNormal, e.largestPrintVsNormal]).toEqual([null, null, null]);
    // The opening auction print is left out of the baselines (a recorded CSV minute has no record of it): the same
    // minute read live (volume 7, auction 5) or from the CSV (volume bv + sv = 2) gives the same normal; a minute of
    // the auction print alone is no trading.
    const live = levelNormal({ minutes: [m(1, { volume: 7, auctionVolume: 5, bv: 2, trades: 2 }), m(2), m(3), m(4), m(5), m(6, { volume: 5, auctionVolume: 5, bv: 0 })], topSizes: null });
    const csv = levelNormal({ minutes: [m(1, { volume: 2, bv: 2, trades: 2 }), m(2), m(3), m(4), m(5)], topSizes: null });
    expect([live.minutes, live.volumePerMin, live.meanPrint]).toEqual([5, 1, 1]);
    expect([csv.minutes, csv.volumePerMin, csv.meanPrint]).toEqual([5, 1, 1]);
  });

  it("volume at and near the price by side, high and low, the largest print (the first of equal ones), outside the window ignored", () => {
    const prints = [pr(T - 1, 100, 50, "sell"), pr(T, 100, 3, "sell"), pr(T + 1, 100.5, 4, "buy"), pr(T + 2, 100.75, 9, "buy"), pr(T + 3, 99.75, 4, "sell"), pr(T + 60_001, 100, 70, "buy")];
    const e = one({ prints });
    expect([e.atBuy, e.atSell, e.nearBuy, e.nearSell, e.highTicks, e.lowTicks, e.largestPrint, e.largestPrintPrice, e.largestPrintSide]).toEqual([0, 3, 4, 7, 3, -1, 4, 100.5, "buy"]);
    const none = one({});
    expect([none.highTicks, none.lowTicks, none.progressTicks, none.largestPrint, none.largestPrintSide]).toEqual([null, null, null, null, null]);
  });

  it("approach and progress: from above, below and at; null without an earlier print", () => {
    const prints = [pr(T + 1, 99.5, 1, "sell"), pr(T + 2, 100.5, 1, "buy")];
    expect(one({ prints, before: pr(T - 9, 100.25, 1, "buy") })).toMatchObject({ approach: "above", progressTicks: 2 });
    expect(one({ prints, before: pr(T - 9, 99.75, 1, "buy") })).toMatchObject({ approach: "below", progressTicks: 2 });
    expect(one({ prints: [pr(T + 1, 99.25, 1, "sell"), pr(T + 2, 100.25, 1, "buy")], before: pr(T, 100, 1, "buy") })).toMatchObject({ approach: "at", progressTicks: 3 });
    expect(one({ prints: [pr(T + 1, 100.5, 1, "buy")], before: pr(T, 101, 1, "buy") })).toMatchObject({ approach: "above", progressTicks: 0 });
    expect(one({ prints })).toMatchObject({ approach: null, progressTicks: null });
  });

  it("added, pulled (decreases less the volume traded against, not below 0) and refilled (after a decrease, at most the volume traded against)", () => {
    const c = (t: number, side: "bid" | "ask", size: number, prevSize: number, price = 100) => ({ t, side, price, size, prevSize });
    const changes = [c(T + 1, "bid", 6, 10), c(T + 2, "bid", 9, 6), c(T + 3, "bid", 0, 9), c(T + 4, "bid", 20, 0), c(T + 5, "bid", 1, 0, 99.75), c(T + 6, "ask", 5, 0), { ...c(T + 7, "bid", 0, 0), reset: true }];
    // Sold into the bid at 100: 5. Decreases 4 + 9 = 13; pulled 13 - 5 = 8; refill raw 3 + 10 = 13, capped at 5.
    const e = one({ changes, prints: [pr(T + 1, 100, 5, "sell")] });
    expect([e.bidAdded, e.bidPulled, e.bidRefilled, e.askAdded, e.askPulled, e.askRefilled]).toEqual([23, 8, 5, 5, 0, 0]);
    // Everything traded: nothing pulled; a change outside the window is not counted.
    const all = one({ changes: [c(T - 1, "bid", 0, 50), c(T + 1, "bid", 6, 10)], prints: [pr(T + 1, 100, 40, "sell")] });
    expect([all.bidPulled, all.bidAdded]).toEqual([0, 0]);
  });

  it("delta over the last 30 s and 60 s before asOf, in the band, not limited to the window; a sideless print in a band is flagged", () => {
    const asOf = T + 60_000;
    const prints = [pr(asOf - 59_000, 100, 7, "sell"), pr(asOf - 30_000, 100, 2, "sell"), pr(asOf - 29_999, 100.5, 4, "buy"), pr(asOf - 1, 101, 100, "buy")];
    const e = one({ prints, since: asOf - 10_000, asOf });
    expect([e.delta30s, e.delta60s, e.atSell]).toEqual([4, -5, 0]);
    expect(levelFlow(base({ prints: [pr(T + 1, 100.25, 1, null)] })).sideless).toBe(true);
    expect(levelFlow(base({ prints: [pr(T + 1, 102, 1, null)] })).sideless).toBe(false);
    expect(levelEntry(base({ prints: [pr(T + 1, 100.25, 1, null)] }), 100, levelNormal(base())).entry.nearBuy).toBe(0);
    // An opening auction print has no side and is not a gap.
    expect(levelFlow(base({ prints: [{ ...pr(T + 1, 100.25, 1, null), auction: true }] })).sideless).toBe(false);
    expect(levelFlow(base({ prints: [{ ...pr(T + 1, 100.25, 1, null), auction: true }, pr(T + 2, 100, 1, null)] })).sideless).toBe(true);
  });

  it("the tapes keep the newest `cap` and the time of the newest one dropped", () => {
    const p = new PrintTape(3);
    for (let k = 1; k <= 5; k++) p.push(pr(k, 100, k, k % 2 ? "buy" : "sell"));
    expect([p.length, p.droppedThrough, p.between(0, 9).map((x) => x.t), p.lastAtOrBefore(4)?.size, p.lastAtOrBefore(2)]).toEqual([3, 2, [3, 4, 5], 4, null]);
    expect(p.between(4, 4)).toEqual([pr(4, 100, 4, "sell")]);
    p.push({ ...pr(6, 100, 6, null), auction: true });
    p.push(pr(7, 100, 7, null));
    expect(p.between(6, 7)).toEqual([{ ...pr(6, 100, 6, null), auction: true }, pr(7, 100, 7, null)]);
    const c = new ChangeTape(2);
    expect(c.newest()).toBe(null);
    c.push({ t: 1, side: "bid", price: 1, size: 1, prevSize: 0 });
    c.push({ t: 2, side: "ask", price: 2, size: 0, prevSize: 3 });
    c.push({ t: 3, side: "bid", price: 0, size: 0, prevSize: 0, reset: true });
    expect([c.droppedThrough, c.newest(), c.between(0, 9)]).toEqual([1, 3, [{ t: 2, side: "ask", price: 2, size: 0, prevSize: 3 }, { t: 3, side: "bid", price: 0, size: 0, prevSize: 0, reset: true }]]);
    expect(LEVEL_FLOW.prints * 25 + LEVEL_FLOW.changes * 33).toBeLessThan(25 * 1024 * 1024); // bytes per contract
  });
});

describe("the feed's completeness", () => {
  const NQ = "CON.F.US.ENQ.Z26";
  async function feed(start = T - 5 * 60_000) {
    const hub = fakeFlowHub();
    const clock = fakeClock(start);
    const flow = new FlowFeed({ hub, now: clock.now, warn: () => {}, levelTape: true, timers: { every: () => 1, cancel: () => {} } });
    await flow.ensure(NQ);
    // The first call starts the at-level history (incomplete: nothing kept before it).
    expect(flow.levelFlow(NQ, { prices: [100], since: clock.t, asOf: clock.t, tick: 0.25, bandTicks: 2, minutes: [] }).reasons.join()).toMatch(/starts at this server's first get_level_flow call/);
    const at = (t: number) => (clock.t = t);
    const depth = (items: Array<[number, number, number]>) => hub.depth(NQ, items.map(([type, price, volume]) => ({ type, price, volume, timestamp: new Date(clock.t).toISOString() })));
    const trade = (price: number, volume: number, type: number | null) => hub.trade(NQ, [{ price, volume, ...(type === null ? {} : { type }), timestamp: new Date(clock.t).toISOString() }]);
    return { hub, clock, flow, at, depth, trade };
  }
  const args = { prices: [100], since: T, asOf: T + 30_000, tick: 0.25, bandTicks: 2, minutes: [] };

  it("complete with a valid book and the trade feed live through the window", async () => {
    const f = await feed();
    f.at(T - 60_000);
    f.depth([[DOM_TYPE.Bid, 100, 5], [DOM_TYPE.Ask, 100.25, 6]]);
    for (let t = T - 50_000; t < T + 10_000; t += 8_000) {
      f.at(t);
      f.hub.quote(NQ, { lastPrice: 100, timestamp: new Date(t).toISOString() });
    }
    f.at(T + 10_000);
    f.trade(100, 2, 1);
    f.at(T + 18_000);
    f.hub.quote(NQ, { lastPrice: 100 });
    f.at(T + 26_000);
    f.hub.quote(NQ, { lastPrice: 100 });
    f.at(T + 30_000);
    const r = f.flow.levelFlow(NQ, args);
    expect([r.complete, r.reasons, r.levels[0].restingBid, r.levels[0].atSell]).toEqual([true, [], 5, 2]);
  });

  it("incomplete: a sideless print, a book never valid, a disconnect, a window before the subscription", async () => {
    const f = await feed();
    f.at(T + 10_000);
    f.trade(100, 2, null);
    f.at(T + 30_000);
    const r = f.flow.levelFlow(NQ, args);
    expect(r.complete).toBe(false);
    expect(r.reasons.join("; ")).toMatch(/not valid.*no known aggressor side/);
    expect(r.levels[0].restingBid).toBe(null);
    const g = await feed();
    g.at(T - 60_000);
    g.depth([[DOM_TYPE.Bid, 100, 5], [DOM_TYPE.Ask, 100.25, 6]]);
    g.at(T + 10_000);
    g.hub.down();
    g.at(T + 30_000);
    expect(g.flow.levelFlow(NQ, args).reasons.join("; ")).toMatch(/not live through the whole window.*reset or the feed disconnected/);
    const h = await feed();
    h.at(T + 30_000);
    expect(h.flow.levelFlow(NQ, { ...args, since: T - 10 * 60_000 }).reasons.join("; ")).toMatch(/not live through the whole window/);
  });

  it("the opening auction print in a band leaves the result complete; a later sideless print does not", async () => {
    const S = Date.UTC(2026, 9, 12, 22, 0); // 17:00 CT, a trading-day start
    const f = await feed(S - 60_000);
    f.at(S + 70);
    f.trade(100, 19, null); // the trading day's first print, no side: the opening print
    f.at(S + 100);
    f.depth([[DOM_TYPE.Bid, 100, 5], [DOM_TYPE.Ask, 100.25, 6]]);
    for (let t = S + 8_000; t <= S + 40_000; t += 8_000) {
      f.at(t);
      f.hub.quote(NQ, { lastPrice: 100 });
    }
    f.at(S + 40_000);
    f.trade(100, 2, 1);
    const w = { ...args, since: S + 1_000, asOf: S + 40_000 };
    const r = f.flow.levelFlow(NQ, w);
    expect([r.complete, r.reasons, r.levels[0].atSell, r.levels[0].atBuy, r.levels[0].delta60s, r.levels[0].largestPrint]).toEqual([true, [], 2, 0, -2, 2]);
    f.trade(100, 1, null);
    expect(f.flow.levelFlow(NQ, w).reasons.join()).toMatch(/no known aggressor side/);
  });

  it("the opening print stands in get_level_flow only when every minute since 17:00 CT is complete (a trade-feed mismatch)", async () => {
    const S = Date.UTC(2026, 9, 12, 22, 0);
    const f = await feed(S - 60_000);
    f.at(S - 50_000);
    f.depth([[DOM_TYPE.Bid, 100, 5], [DOM_TYPE.Ask, 100.25, 6]]);
    for (let t = S - 48_000; t <= S + 20_000; t += 4_000) {
      f.at(t);
      f.hub.quote(NQ, { lastPrice: 100, volume: 1000 });
      await f.flow.tick();
    }
    // The quote feed shows 250 contracts traded that the trade feed never delivered: minute S is a mismatch.
    for (let t = S + 24_000; t <= S + 124_000; t += 4_000) {
      f.at(t);
      f.hub.quote(NQ, { lastPrice: 100, volume: 1250 });
      await f.flow.tick();
    }
    f.at(S + 124_500);
    f.trade(100, 5, null);
    for (let t = S + 128_000; t <= S + 152_000; t += 4_000) {
      f.at(t);
      f.hub.quote(NQ, { lastPrice: 100, volume: 1255 });
      await f.flow.tick();
    }
    const r = f.flow.levelFlow(NQ, { ...args, since: S + 100_000, asOf: S + 150_000 });
    expect([r.complete, r.reasons.join()]).toEqual([false, "a print in a band had no known aggressor side"]);
  });

  it("the opening print in 17:00 CT's own minute does not stand in get_level_flow when that minute's quote volume contradicts it", async () => {
    const S = Date.UTC(2026, 9, 12, 22, 0);
    const f = await feed(S - 60_000);
    f.at(S - 50_000);
    f.depth([[DOM_TYPE.Bid, 100, 5], [DOM_TYPE.Ask, 100.25, 6]]);
    for (let t = S - 48_000; t < S; t += 4_000) {
      f.at(t);
      f.hub.quote(NQ, { lastPrice: 100, volume: 1000 });
      await f.flow.tick();
    }
    // 300 contracts traded by the quote feed from S to S + 8 s with no trade message, then a sideless print of 5.
    for (let t = S + 2_000; t <= S + 28_000; t += 4_000) {
      f.at(t);
      f.hub.quote(NQ, { lastPrice: 100, volume: 1300 });
      await f.flow.tick();
    }
    f.at(S + 30_000);
    f.trade(100, 5, null);
    for (let t = S + 32_000; t <= S + 52_000; t += 4_000) {
      f.at(t);
      f.hub.quote(NQ, { lastPrice: 100, volume: 1305 });
      await f.flow.tick();
    }
    const w = { ...args, since: S + 10_000, asOf: S + 50_000 };
    expect(f.flow.levelFlow(NQ, w).reasons.join()).toMatch(/no known aggressor side/);
    // After the minute is decided (incomplete: a mismatch), the same.
    for (let t = S + 56_000; t <= S + 200_000; t += 4_000) {
      f.at(t);
      f.hub.quote(NQ, { lastPrice: 100, volume: 1305 });
      await f.flow.tick();
    }
    expect(f.flow.levelFlow(NQ, w).reasons.join()).toMatch(/no known aggressor side/);
  });

  it("a window ending before now rebuilds the book at asOf by undoing later changes; a reset after asOf leaves it unknown", async () => {
    const f = await feed();
    f.at(T - 60_000);
    f.depth([[DOM_TYPE.Bid, 100, 5], [DOM_TYPE.Ask, 100.25, 6]]);
    for (let t = T - 52_000; t < T + 40_000; t += 8_000) {
      f.at(t);
      f.hub.quote(NQ, { lastPrice: 100 });
    }
    f.at(T + 40_000);
    f.depth([[DOM_TYPE.Bid, 100, 9]]);
    f.at(T + 50_000);
    const r = f.flow.levelFlow(NQ, args);
    expect([r.complete, r.levels[0].restingBid, r.levels[0].bidAdded, r.normal.restingPerLevel]).toEqual([true, 5, 0, null]);
    f.depth([[DOM_TYPE.Reset, 0, 0]]);
    const u = f.flow.levelFlow(NQ, args);
    expect([u.complete, u.levels[0].restingBid]).toEqual([false, null]);
  });

  it("without levelTape (the recorder) the feed keeps no tick history and refuses", async () => {
    const hub = fakeFlowHub();
    const flow = new FlowFeed({ hub, now: () => T, warn: () => {}, timers: { every: () => 1, cancel: () => {} } });
    await flow.ensure(NQ);
    expect(() => flow.levelFlow(NQ, args)).toThrow(/not kept/);
  });
});

describe("get_level_flow (the tool) and levelFields (the words)", () => {
  it("every level key has words: one line, at most 250 characters; the words are the vector's", () => {
    const words = levelFields();
    for (const [k, e] of Object.entries(words)) {
      expect(e.meaning.length, k).toBeLessThanOrEqual(250);
      expect(/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(e.meaning), k).toBe(false);
    }
    const v = JSON.parse(readFileSync(join(import.meta.dirname, "..", "vectors", "level-flow.json"), "utf8"));
    const keys = new Set<string>();
    for (const s of v.steps) if (s.call?.tool === "get_level_flow") for (const l of s.expect.levels) for (const k of Object.keys(l)) keys.add(k);
    keys.delete("price");
    keys.delete("levelPrice");
    expect([...keys].sort()).toEqual(Object.keys(words).sort());
    expect(publicConfig(loadConfig({ PROJECTX_USERNAME: "u", PROJECTX_API_KEY: "k" })).levelFields).toEqual(words);
    const pinned = JSON.parse(readFileSync(join(import.meta.dirname, "..", "vectors", "config", "level-fields.json"), "utf8"));
    expect(pinned).toEqual({ schema: "projectx-level-fields-vector/1", levelFields: words });
  });

  it("refuses a since after the window's end, a window over 240 minutes, more than 8 prices, a band over 8; an unknown tick is an error", async () => {
    const hub = fakeFlowHub();
    const clock = fakeClock(T);
    const flow = new FlowFeed({ hub, now: clock.now, ticks: { get: async () => 0.25 }, warn: () => {}, levelTape: true, timers: { every: () => 1, cancel: () => {} } });
    const s = await setup({ clock, deps: { flow } });
    const call = (a: Record<string, unknown>) => s.call("get_level_flow", { contractId: "CON.F.US.ENQ.Z26", prices: [100], since: new Date(T - 60_000).toISOString(), ...a });
    expect((await call({ since: new Date(T + 1).toISOString() })).text).toMatch(/after the window's end/);
    expect((await call({ since: new Date(T + 60_000).toISOString(), until: new Date(T + 120_000).toISOString() })).text).toMatch(/after the window's end/);
    expect((await call({ since: new Date(T - 241 * 60_000).toISOString() })).text).toMatch(/longer than 240 minutes/);
    expect((await call({ prices: [1, 2, 3, 4, 5, 6, 7, 8, 9] })).isError).toBe(true);
    expect((await call({ bandTicks: 9 })).isError).toBe(true);
    const ok = await call({});
    expect(ok.isError ?? false).toBe(false);
    expect((ok.data as any).complete).toBe(false);
    const noTick = new FlowFeed({ hub: fakeFlowHub(), now: clock.now, ticks: { get: async () => null }, warn: () => {}, levelTape: true, timers: { every: () => 1, cancel: () => {} } });
    const t = await setup({ clock, deps: { flow: noTick } });
    expect((await t.call("get_level_flow", { contractId: "CON.F.US.ENQ.Z26", prices: [100], since: new Date(T - 60_000).toISOString() })).text).toMatch(/tick size .* unknown/);
    void OK;
  });
});

describe("review fixes: silence, the approach across a gap, pruned levels, the contract cap", () => {
  const NQ = "CON.F.US.ENQ.Z26";
  const args = { prices: [100], since: T, asOf: T + 30_000, tick: 0.25, bandTicks: 2, minutes: [] };
  async function live(start = T - 5 * 60_000) {
    const hub = fakeFlowHub();
    const clock = fakeClock(start);
    const flow = new FlowFeed({ hub, now: clock.now, warn: () => {}, levelTape: true, timers: { every: () => 1, cancel: () => {} } });
    await flow.ensure(NQ);
    flow.levelFlow(NQ, { ...args, since: clock.t, asOf: clock.t });
    const ts = () => new Date(clock.t).toISOString();
    return {
      hub, clock, flow,
      depth: (items: Array<[number, number, number]>) => hub.depth(NQ, items.map(([type, price, volume]) => ({ type, price, volume, timestamp: ts() }))),
      trade: (price: number, volume: number, type: number) => hub.trade(NQ, [{ price, volume, type, timestamp: ts() }]),
    };
  }

  it("a feed silent for over 10 s inside the window is incomplete (a frozen feed never reads as complete zeros)", async () => {
    const f = await live();
    f.clock.t = T - 60_000;
    f.depth([[DOM_TYPE.Bid, 100, 5], [DOM_TYPE.Ask, 100.25, 6]]);
    f.clock.t = T + 30_000;
    expect(f.flow.levelFlow(NQ, args).reasons.join("; ")).toMatch(/silent for over 10 s/);
  });

  it("a recorded silence over 10 s touching the window is incomplete, though messages came since; late prints are incomplete", async () => {
    const f = await live();
    f.clock.t = T - 60_000;
    f.depth([[DOM_TYPE.Bid, 100, 5], [DOM_TYPE.Ask, 100.25, 6]]);
    for (let t = T - 52_000; t <= T - 20_000; t += 8_000) {
      f.clock.t = t;
      f.hub.quote(NQ, { lastPrice: 100 });
    }
    // Silent from T - 20 s to T + 5 s (25 s, inside the window's 60 s delta span), then messages every 8 s.
    for (let t = T + 5_000; t <= T + 29_000; t += 8_000) {
      f.clock.t = t;
      f.hub.quote(NQ, { lastPrice: 100 });
    }
    f.clock.t = T + 30_000;
    expect(f.flow.levelFlow(NQ, args).reasons.join("; ")).toMatch(/silent for over 10 s/);
    const g = await live();
    g.clock.t = T - 60_000;
    g.depth([[DOM_TYPE.Bid, 100, 5], [DOM_TYPE.Ask, 100.25, 6]]);
    for (let t = T - 55_000; t <= T + 29_000; t += 5_000) {
      g.clock.t = t;
      // Every print stamped 5 s before it arrives: the median delay is over the 2 s settle.
      g.hub.trade(NQ, [{ price: 100, volume: 1, type: 0, timestamp: new Date(t - 5_000).toISOString() }]);
    }
    g.clock.t = T + 30_000;
    const r = g.flow.levelFlow(NQ, args).reasons.join("; ");
    expect(r).toMatch(/arrive more than 2 s after their time/);
    expect(r).not.toMatch(/silent/);
  });

  it("the approach is never read from a print before a disconnect gap", async () => {
    const f = await live();
    f.clock.t = T - 4 * 60_000;
    f.trade(101, 1, 0);
    f.clock.t = T - 3 * 60_000;
    f.hub.down();
    f.clock.t = T - 2 * 60_000;
    for (const k of ["trades", "depth", "quotes"] as const) f.hub.resubscribed(k, NQ);
    f.depth([[DOM_TYPE.Bid, 100, 5], [DOM_TYPE.Ask, 100.25, 6]]);
    f.clock.t = T + 30_000;
    expect(f.flow.levelFlow(NQ, args).levels[0].approach).toBe(null);
  });

  it("a level pruned past MAX_BOOK_LEVELS is recorded as a change (counted, and undone at a past asOf)", async () => {
    const f = await live();
    f.clock.t = T - 60_000;
    f.depth([[DOM_TYPE.Ask, 200, 1], ...Array.from({ length: 1000 }, (_, k) => [DOM_TYPE.Bid, 100 + 0.25 * k, k === 0 ? 5 : 1] as [number, number, number])]);
    f.clock.t = T + 10_000;
    f.depth([[DOM_TYPE.Bid, 400, 1]]); // prunes the farthest bid: 100
    f.clock.t = T + 30_000;
    const now = f.flow.levelFlow(NQ, args).levels[0];
    expect([now.restingBid, now.bidPulled]).toEqual([0, 5]);
    expect(f.flow.levelFlow(NQ, { ...args, asOf: T + 5_000 }).levels[0].restingBid).toBe(5);
  });

  it("the at-level history is kept for at most LEVEL_FLOW.maxContracts contracts, the least recently asked giving its slot up", async () => {
    const hub = fakeFlowHub();
    const clock = fakeClock(T);
    const flow = new FlowFeed({ hub, now: clock.now, warn: () => {}, levelTape: true, timers: { every: () => 1, cancel: () => {} } });
    const ids = ["CON.F.US.ENQ.Z26", "CON.F.US.EP.Z26", "CON.F.US.MGC.Z26"];
    for (const id of ids) await flow.ensure(id);
    flow.levelFlow(ids[1], args);
    clock.t = T + 1_000;
    flow.levelFlow(ids[0], args);
    clock.t = T + 600_000;
    // A third contract takes the slot of the one asked least recently (ids[1]); that one starts over when asked again.
    flow.levelFlow(ids[2], args);
    const later = { ...args, since: T + 120_000, asOf: T + 180_000 };
    expect(flow.levelFlow(ids[0], later).reasons.join()).not.toMatch(/first get_level_flow call/);
    expect(flow.levelFlow(ids[1], later).reasons.join()).toMatch(/first get_level_flow call/);
  });
});
