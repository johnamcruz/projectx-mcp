import { describe, expect, it } from "vitest";
import { barFields, loadConfig } from "../src/config.js";
import { barsWithFlow, type FlowToolDeps } from "../src/flowtools.js";
import {
  EMPTY_BAR_READS,
  FOOTPRINT_IMBALANCE_RATIO,
  MINUTE_MS,
  RECENT_BARS,
  addPrint,
  recentSpansRead,
  barFlow,
  barReads,
  footprintBar,
  newBucket,
  recentVolumeSums,
  recordOf,
  type MinuteRecord,
} from "../src/orderflow.js";

/**
 * The stack zone's prices, the run's smallest ratio (stackedBuyMinRatio / stackedSellMinRatio) and the bar's volume
 * against the bars just before it (volumeVsRecent): the order-flow book's stacked-imbalance and 150 % volume tests.
 */

const iso = (t: number) => new Date(t).toISOString();
const MIN = MINUTE_MS;
// Trading day Tue 2026-10-13 (CDT): session start Mon 17:00 CDT = 22:00Z.
const START = Date.UTC(2026, 9, 12, 22, 0);
type Print = [number, number, "buy" | "sell"];

function rec(t: number, prints: Print[], complete = true): MinuteRecord {
  const b = newBucket(t);
  for (const [price, size, side] of prints) addPrint(b, { t, price, size, side });
  return recordOf(b, complete);
}
const none = new Map<number, number | null>();
const T = START + 30 * MIN;
const read = (prints: Print[], tick: number | null = 0.25) => barReads(new Map([[T, rec(T, prints)]]), T, 1, 100, tick, none, none, null);

describe("stackedBuyMinRatio / stackedSellMinRatio: the run's smallest ratio", () => {
  // A buy run at 100.25, 100.5 and 100.75: ask(P) over bid(P - 1 tick) = 12/3 = 4, 10/2 = 5, 9/3 = 3.
  const ladder: Print[] = [
    [100.0, 3, "sell"], [100.25, 2, "sell"], [100.5, 3, "sell"],
    [100.25, 12, "buy"], [100.5, 10, "buy"], [100.75, 9, "buy"],
  ];

  it("is the smallest of the run's diagonal ratios (the flag's own comparison)", () => {
    expect(read(ladder)).toMatchObject({ stackedBuy: 3, stackedBuyLow: 100.25, stackedBuyHigh: 100.75, stackedBuyMinRatio: 3, stackedSellMinRatio: null });
    // Raise the weakest level to 6:1: the smallest is now 100.25's 4:1.
    const strong = ladder.map((p): Print => (p[0] === 100.75 && p[2] === "buy" ? [100.75, 18, "buy"] : p));
    expect(read(strong)).toMatchObject({ stackedBuy: 3, stackedBuyMinRatio: 4 });
  });

  it("is rounded down to 2 decimals, so 4.00 means every level is at least 4:1", () => {
    // 999 / 250 = 3.996: rounding to the nearest would say 4.
    expect(read([[100, 250, "sell"], [100.25, 999, "buy"]])).toMatchObject({ stackedBuy: 1, stackedBuyMinRatio: 3.99 });
    // 41 / 10 = 4.1 exactly (no binary-float shortfall to 4.09).
    expect(read([[100, 10, "sell"], [100.25, 41, "buy"]])).toMatchObject({ stackedBuyMinRatio: 4.1 });
    // 3 / 1 = 3, the flag's own floor.
    expect(read([[100, 1, "sell"], [100.25, 3, "buy"]])).toMatchObject({ stackedBuyMinRatio: 3 });
  });

  it("reads a sell run against the buy volume one tick above", () => {
    // bid(P) over ask(P + 1 tick): 102.0 = 20/4 = 5, 102.25 = 30/6 = 5.
    const sells: Print[] = [[102.0, 20, "sell"], [102.25, 30, "sell"], [102.25, 4, "buy"], [102.5, 6, "buy"]];
    expect(read(sells)).toMatchObject({ stackedSell: 2, stackedSellLow: 102, stackedSellHigh: 102.25, stackedSellMinRatio: 5, stackedBuyMinRatio: null });
  });

  it("covers only the chosen run when two runs tie on length (the higher one)", () => {
    // The lower run is 10:1 at both levels, the higher one 3:1: the higher run is the one served, so 3.
    const two = (b: number, n: number): Print[] => [[b, 1, "sell"], [b + 0.25, 1, "sell"], [b + 0.25, n, "buy"], [b + 0.5, n, "buy"]];
    expect(read([...two(100, 10), ...two(101, 3)])).toMatchObject({ stackedBuy: 2, stackedBuyLow: 101.25, stackedBuyMinRatio: 3 });
  });

  it("never sees a zero opposite side: such a level is not flagged, so it ends the run instead", () => {
    // 100.5 has 50 bought and nothing sold at 100.25: not an imbalance, so 100.25 and 100.75 are runs of 1.
    const gap: Print[] = [[100, 1, "sell"], [100.25, 5, "buy"], [100.5, 50, "buy"], [100.5, 1, "sell"], [100.75, 4, "buy"]];
    expect(read(gap)).toMatchObject({ stackedBuy: 1, stackedBuyLow: 100.75, stackedBuyMinRatio: 4 });
  });

  it("is null with no run, without a tick size, and when per-price data is unavailable", () => {
    expect(read([[100, 4, "buy"], [100.25, 1, "sell"]])).toMatchObject({ stackedBuy: 0, stackedBuyMinRatio: null, stackedSell: 0, stackedSellMinRatio: null });
    expect(read(ladder, null)).toMatchObject({ stackedBuy: null, stackedBuyMinRatio: null, stackedSellMinRatio: null });
    const bad = { ...rec(T, ladder), vap: [] as Array<[number, number, number]> };
    expect(barReads(new Map([[T, bad]]), T, 1, 100, 0.25, none, none, null)).toMatchObject({ stackedBuyMinRatio: null });
    expect(EMPTY_BAR_READS).toMatchObject({ stackedBuyMinRatio: null, stackedSellMinRatio: null, volumeVsRecent: null });
  });

  it("matches a brute-force minimum over the run on seeded random bars, and is never under the flag's ratio", () => {
    let seed = 7;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
    let runs = 0;
    for (let i = 0; i < 400; i++) {
      const prints: Print[] = [];
      for (let k = 0; k < 10; k++) {
        const p = 100 + 0.25 * k;
        if (rnd(3)) prints.push([p, 1 + rnd(40), "buy"]);
        if (rnd(3)) prints.push([p, 1 + rnd(40), "sell"]);
      }
      if (!prints.length) continue;
      const r = read(prints);
      const fp = footprintBar(T, 1, [rec(T, prints)], 0.25, FOOTPRINT_IMBALANCE_RATIO);
      const at = (p: number) => fp.levels.find((l) => Math.abs(l.price - p) < 1e-9);
      for (const side of ["buy", "sell"] as const) {
        const len = side === "buy" ? r.stackedBuy : r.stackedSell;
        const low = side === "buy" ? r.stackedBuyLow : r.stackedSellLow;
        const min = side === "buy" ? r.stackedBuyMinRatio : r.stackedSellMinRatio;
        if (!len) {
          expect(min).toBeNull();
          continue;
        }
        runs++;
        let m = Infinity;
        for (let k = 0; k < len; k++) {
          const p = low! + 0.25 * k;
          const num = side === "buy" ? at(p)!.askVolume : at(p)!.bidVolume;
          const den = side === "buy" ? at(p - 0.25)!.bidVolume : at(p + 0.25)!.askVolume;
          m = Math.min(m, num / den);
        }
        expect(min).toBe(Math.floor(Math.round(m * 1e6) / 1e4) / 100);
        expect(min!).toBeGreaterThanOrEqual(FOOTPRINT_IMBALANCE_RATIO);
      }
    }
    expect(runs).toBeGreaterThan(100);
  });
});

describe("recentVolumeSums: the volume of the RECENT_BARS spans just before a bar", () => {
  /** One complete minute of `v` contracts (bought at 100) at each of `times`. */
  const minutes = (times: number[], v: (t: number) => number = () => 10, bad: number[] = []) =>
    new Map(times.map((t) => [t, rec(t, [[100, v(t), "buy"]], !bad.includes(t))]));
  const range = (from: number, n: number, step = MIN) => Array.from({ length: n }, (_, k) => from + k * step);
  const sums = (m: Map<number, MinuteRecord>, starts: number[], barMinutes: number) =>
    recentVolumeSums((s) => barFlow(m, s, barMinutes, 10), starts, barMinutes);

  it("is the book's last 10 candles", () => {
    expect(RECENT_BARS).toBe(10);
  });

  it("sums the 10 spans just before each start, their count included", () => {
    // 1-minute bars: the minutes 17:00 to 17:09 CT trade 1..10 contracts; the bar at 17:10 sees 55 over 10.
    const m = minutes(range(START, 12), (t) => (t - START) / MIN + 1);
    expect(sums(m, [START + 10 * MIN, START + 11 * MIN], 1)).toEqual(new Map([[START + 10 * MIN, 55], [START + 11 * MIN, 65]]));
    // 5-minute bars: 10 spans of 5 minutes before the bar (50 minutes of 10 contracts).
    const five = minutes(range(START, 60));
    expect(sums(five, [START + 50 * MIN], 5).get(START + 50 * MIN)).toBe(500);
  });

  it("is null when any of the 10 spans is missing or incomplete", () => {
    const times = range(START, 11);
    expect(sums(minutes(times, () => 10, [START + 3 * MIN]), [START + 10 * MIN], 1).get(START + 10 * MIN)).toBeNull();
    expect(sums(minutes(times.filter((t) => t !== START + 9 * MIN)), [START + 10 * MIN], 1).get(START + 10 * MIN)).toBeNull();
  });

  it("never reaches into the previous session: a bar needs 10 spans after 17:00 CT", () => {
    // Complete minutes on both sides of 17:00 CT (no halt here): the bar at 17:09 has only 9 spans of its session.
    // From 16:00 CT, so the bar spanning 17:00 CT below has every minute of its 10 spans: it is null by the session rule alone.
    const m = minutes(range(START - 60 * MIN, 90));
    const r = sums(m, [START + 9 * MIN, START + 10 * MIN, START - 5 * MIN], 1);
    expect(r.get(START + 9 * MIN)).toBeNull();
    expect(r.get(START + 10 * MIN)).toBe(100);
    // 16:55 CT: the previous session's own 10 minutes count.
    expect(r.get(START - 5 * MIN)).toBe(100);
    // A bar spanning 17:00 CT (16:58 to 17:03) belongs to the new session, which starts inside it: null.
    expect(sums(m, [START - 2 * MIN], 5).get(START - 2 * MIN)).toBeNull();
    // The same start as a 2-minute bar ends at 16:59 CT: its own session's 10 spans (20 minutes of 10) count.
    expect(sums(m, [START - 2 * MIN], 2).get(START - 2 * MIN)).toBe(200);
  });

  it("is null for a start that is not finite", () => {
    expect(sums(minutes(range(START, 20)), [NaN], 1).get(NaN)).toBeNull();
  });
});

describe("volumeVsRecent in barReads", () => {
  const m = new Map([[T, rec(T, [[100, 1, "sell"], [100.25, 14, "buy"]])]]);
  it("is the bar's volume over the mean of the recent spans, rounded down to 2 decimals", () => {
    // 15 contracts against 10 spans summing 100 (a mean of 10): 1.5.
    expect(barReads(m, T, 1, 100, 0.25, none, none, null, null, 100)).toMatchObject({ volumeVsRecent: 1.5 });
    // Against a sum of 101: 150 / 101 = 1.4851...: 1.48 (to the nearest would be 1.49).
    expect(barReads(m, T, 1, 100, 0.25, none, none, null, null, 101)).toMatchObject({ volumeVsRecent: 1.48 });
  });

  it("is null without recent spans or when they traded nothing", () => {
    expect(barReads(m, T, 1, 100, 0.25, none, none, null, null, null)).toMatchObject({ volumeVsRecent: null });
    expect(barReads(m, T, 1, 100, 0.25, none, none, null, null, 0)).toMatchObject({ volumeVsRecent: null });
  });

  it("does not need a tick size or per-price data (it is the bar's volume, not its footprint)", () => {
    expect(barReads(m, T, 1, 100, null, none, none, null, null, 100)).toMatchObject({ stackedBuy: null, volumeVsRecent: 1.5 });
    const bad = new Map([[T, { ...rec(T, [[100, 15, "buy"]]), vap: [] as Array<[number, number, number]> }]]);
    expect(barReads(bad, T, 1, 100, 0.25, none, none, null, null, 100)).toMatchObject({ poc: null, volumeVsRecent: 1.5 });
  });
});

const config = loadConfig({ PROJECTX_USERNAME: "u", PROJECTX_API_KEY: "k" });
function deps(records: MinuteRecord[], now: number): FlowToolDeps {
  const flow = {
    ensure: async () => {},
    records: (_id: string, from: number, to: number) => records.filter((r) => r.t >= from && r.t <= to),
    cachedTick: () => 0.25,
    warmTick: () => {},
  };
  return { config, flow: flow as any, now: () => now, warn: () => {} };
}
async function bars(records: MinuteRecord[], starts: number[], minutes: number, o: { contract?: string; now?: number; windows?: number[]; v?: number } = {}) {
  const now = o.now ?? Math.max(...starts) + 3600_000;
  const res = await barsWithFlow(deps(records, now), o.contract ?? "CON.F.US.ENQ.Z26", starts.map((t) => ({ t: iso(t), v: o.v ?? 1 })), "minute", minutes, o.windows ?? []);
  return res.bars.map((b) => b.flow);
}

describe("get_bars wiring of volumeVsRecent", () => {
  /** 10 contracts a minute from 17:00 CT, then 30 in the minute at `spike`. */
  const day = (n: number, spike: number) => Array.from({ length: n }, (_, k) => START + k * MIN).map((t) => rec(t, [[100, t === spike ? 30 : 10, "buy"]]));

  it("reads the spans before the first bar of the request too (the minute read reaches back RECENT_BARS spans)", async () => {
    const all = day(40, START + 20 * MIN);
    // Asked alone: its 10 previous minutes are not among the bars, yet they are read.
    expect((await bars(all, [START + 20 * MIN], 1))[0]).toMatchObject({ complete: true, volume: 30, volumeVsRecent: 3 });
    // The same value inside a longer request, and the next bar sees the spike among its 10.
    const f = await bars(all, [START + 20 * MIN, START + 21 * MIN], 1);
    expect(f.map((x) => x.volumeVsRecent)).toEqual([3, 0.83]);
  });

  it("is null for the session's first 10 bars, and for an incomplete bar", async () => {
    const all = day(40, -1);
    const f = await bars(all, [START, START + 9 * MIN, START + 10 * MIN], 1);
    expect(f.map((x) => x.volumeVsRecent)).toEqual([null, null, 1]);
    const holed = all.map((r) => (r.t === START + 15 * MIN ? { ...r, complete: false } : r));
    expect((await bars(holed, [START + 15 * MIN, START + 20 * MIN, START + 26 * MIN], 1)).map((x) => x.volumeVsRecent)).toEqual([null, null, 1]);
  });

  it("uses the flow's volume (a micro's bar counts its full-size contract's), not the bar's own v", async () => {
    const all = day(70, -1).map((r) => (r.t >= START + 60 * MIN ? rec(r.t, [[100, 20, "buy"]]) : r));
    // A 5-minute MNQ bar at 18:00 CT: 100 contracts of the full-size flow against 10 spans of 50.
    expect((await bars(all, [START + 60 * MIN], 5, { contract: "CON.F.US.MNQ.Z26", v: 7 }))[0]).toMatchObject({ volume: 100, volumeVsRecent: 2 });
  });

  it("is given past the session reads' 4-day reach (it needs only the bars' own minutes)", async () => {
    const all = day(40, START + 20 * MIN);
    const late = START + 20 * MIN + 10 * 24 * 3600_000;
    expect((await bars(all, [START + 20 * MIN], 1, { now: late }))[0]).toMatchObject({ cvd: null, volumeVsRecent: 3 });
  });
});

describe("barFields words", () => {
  const f = barFields(10);
  const added = [
    "flow.stackedBuyLow", "flow.stackedBuyHigh", "flow.stackedSellLow", "flow.stackedSellHigh",
    "flow.stackedBuyMinRatio", "flow.stackedSellMinRatio", "flow.volumeVsRecent",
  ];
  it("appends the seven new entries after the existing sixteen, so no described field moves", () => {
    const keys = Object.keys(f);
    expect(keys.slice(0, 16)).toEqual([
      "flow.delta", "flow.cvd", "flow.rthCvd", "flow.stackedBuy", "flow.stackedSell", "flow.poc", "flow.ofiTrade", "flow.ofiQuote", "flow.largeBuy", "flow.largeSell", "flow.complete",
      "flow.stackedBuyVolume", "flow.stackedBuyVsNormal", "flow.stackedSellVolume", "flow.stackedSellVsNormal", "flow.normalMinutes",
    ]);
    expect(keys.slice(16)).toEqual(added);
  });
  it("keeps each new meaning one line of at most 250 characters, with no per or digits", () => {
    for (const k of added) {
      expect(f[k].meaning.length).toBeLessThanOrEqual(250);
      expect(f[k].meaning).not.toMatch(new RegExp("[\\u0000-\\u001f\\u007f\\u2028\\u2029]"));
      expect(f[k].per).toBeUndefined();
    }
  });
  it("states the null rules, the ratio's rounding and the 10 bars", () => {
    expect(f["flow.stackedBuyLow"].meaning).toMatch(/Null when stackedBuy is 0 or null/);
    expect(f["flow.stackedBuyMinRatio"].meaning).toMatch(/rounded down/);
    expect(f["flow.stackedBuyMinRatio"].meaning).toMatch(/no sell/i);
    expect(f["flow.volumeVsRecent"].meaning).toMatch(/10/);
    expect(f["flow.volumeVsRecent"].meaning).toMatch(/17:00 CT/);
    expect(f["flow.volumeVsRecent"].meaning).toMatch(/full-size/);
  });
});

describe("bars too long for 10 spans in one session", () => {
  it("read no extra spans and have no volumeVsRecent (over 136 minutes: the bar and its 10 spans exceed the 25 h fall-back session)", () => {
    expect([recentSpansRead(1), recentSpansRead(60), recentSpansRead(120), recentSpansRead(136), recentSpansRead(137), recentSpansRead(180), recentSpansRead(240)]).toEqual([10, 10, 10, 10, 0, 0, 0]);
    const flow = (_s: number) => ({ ...barFlow(new Map(), 0, 1, 10), complete: true, volume: 1 });
    const starts = Array.from({ length: 200 }, (_, k) => START + k * 3 * 3600_000);
    expect([...recentVolumeSums(flow, starts, 180).values()].every((v) => v === null)).toBe(true);
    // 2-hour bars still can: the bar from 15:00 CT has its 10 spans from 19:00 CT the evening before, in its session.
    expect(recentVolumeSums(flow, [START + 22 * 3600_000], 120).get(START + 22 * 3600_000)).toBe(10);
  });
});

describe("recentVolumeSums looks the session start up once per session", () => {
  it("serves 20,000 complete hour bars across the DST change quickly, with the values of one start at a time", () => {
    const H = 3600_000;
    // Every span complete with 1 contract: the value is n unless the 10 hours reach before the bar's 17:00 CT start.
    const flow = (_s: number) => ({ ...barFlow(new Map(), 0, 1, 10), complete: true, volume: 1 });
    const first = Date.UTC(2026, 9, 1, 0, 0);
    const starts = Array.from({ length: 20_000 }, (_, k) => first + k * H);
    const t0 = performance.now();
    const all = recentVolumeSums(flow, starts, 60);
    // About 400 ms unloaded; the bound only catches a lookup per bar (several seconds).
    expect(performance.now() - t0).toBeLessThan(3000);
    // In any order: a seeded shuffle reuses the sessions found (kept by every UTC hour they cover).
    let seed = 11;
    const shuffled = [...starts];
    for (let i = shuffled.length - 1; i > 0; i--) {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      const j = seed % (i + 1);
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    const t1 = performance.now();
    const again = recentVolumeSums(flow, shuffled, 60);
    // About 11 s with a lookup per bar (the cache removed).
    expect(performance.now() - t1).toBeLessThan(3000);
    for (const t of starts) expect(again.get(t)).toBe(all.get(t));
    for (let k = 0; k < starts.length; k += 97) expect(all.get(starts[k])).toBe(recentVolumeSums(flow, [starts[k]], 60).get(starts[k]));
    // Around the 2026-11-01 change: 17:00 CDT is 22:00Z, 17:00 CST is 23:00Z. A bar at 08:00Z has 10 hours from 22:00Z
    // (CDT, Oct 31) and none from 23:00Z (CST, Nov 2).
    expect(all.get(Date.UTC(2026, 10, 1, 8))).toBe(10);
    expect(all.get(Date.UTC(2026, 10, 3, 8))).toBe(null);
    expect(all.get(Date.UTC(2026, 10, 3, 9))).toBe(10);
  });
});
