import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { barsWithFlow, type FlowToolDeps } from "../src/flowtools.js";
import { levelNormal } from "../src/levelflow.js";
import {
  EMPTY_BAR_READS,
  FOOTPRINT_IMBALANCE_RATIO,
  MINUTE_MS,
  addPrint,
  barReads,
  newBucket,
  pointOfControl,
  recordOf,
  rthCumulativeDeltas,
  rthWindow,
  sessionVolumeNormal,
  sessionVolumeNormals,
  type MinuteRecord,
} from "../src/orderflow.js";

const iso = (t: number) => new Date(t).toISOString();
const MIN = MINUTE_MS;
// Trading day Tue 2026-10-13 (CDT): session start Mon 17:00 CDT = 22:00Z, 08:30 CDT = 13:30Z, 15:00 CDT = 20:00Z.
const CDT = { start: Date.UTC(2026, 9, 12, 22, 0), open: Date.UTC(2026, 9, 13, 13, 30), close: Date.UTC(2026, 9, 13, 20, 0) };
// Trading day Tue 2026-12-01 (CST): session start Mon 17:00 CST = 23:00Z, 08:30 CST = 14:30Z, 15:00 CST = 21:00Z.
const CST = { start: Date.UTC(2026, 10, 30, 23, 0), open: Date.UTC(2026, 11, 1, 14, 30), close: Date.UTC(2026, 11, 1, 21, 0) };

function rec(t: number, prints: Array<[number, number, "buy" | "sell"]>, complete = true): MinuteRecord {
  const b = newBucket(t);
  for (const [price, size, side] of prints) addPrint(b, { t, price, size, side });
  return recordOf(b, complete);
}
/** Before the 08:30 CT open every minute is bv 2, sv 1 (delta 1); from the open on bv 3, sv 1 (delta 2). */
const flat = (t: number, open: number, complete = true) =>
  rec(t, t < open ? [[100, 2, "buy"], [100, 1, "sell"]] : [[100, 3, "buy"], [100, 1, "sell"]], complete);

/** Minutes from the session start through `through` (inclusive), minus those in `skip`; `bad` are incomplete. */
function session(day: typeof CDT, through: number, o: { skip?: number[]; bad?: number[] } = {}): MinuteRecord[] {
  const out: MinuteRecord[] = [];
  for (let t = day.start; t <= through; t += MIN) {
    if (o.skip?.includes(t)) continue;
    out.push(flat(t, day.open, !o.bad?.includes(t)));
  }
  return out;
}

const config = loadConfig({ PROJECTX_USERNAME: "u", PROJECTX_API_KEY: "k" });
/** A flow feed that serves the given records and tick size; enough for barsWithFlow. */
function deps(records: MinuteRecord[], tick: number | null, now: number): FlowToolDeps {
  const flow = {
    ensure: async () => {},
    records: (_id: string, from: number, to: number) => records.filter((r) => r.t >= from && r.t <= to),
    cachedTick: () => tick,
    warmTick: () => {},
  };
  return { config, flow: flow as any, now: () => now, warn: () => {} };
}
async function bars(records: MinuteRecord[], starts: number[], minutes: number, tick: number | null = 0.25, now = Math.max(...starts) + 3600_000) {
  const res = await barsWithFlow(deps(records, tick, now), "CON.F.US.ENQ.Z26", starts.map((t) => ({ t: iso(t) })), "minute", minutes, []);
  return res.bars.map((b) => b.flow);
}

describe.each([
  ["CDT", CDT],
  ["CST", CST],
])("cvd and rthCvd across the session start and the 08:30 CT open (%s)", (_name, day) => {
  const OPEN_IDX = (day.open - day.start) / MIN; // 930 minutes after the 17:00 CT start
  it("knows the session and regular-session anchors in exchange time", () => {
    expect(OPEN_IDX).toBe(930);
    expect(rthWindow(day.start)).toEqual({ open: day.open, close: day.close });
  });

  it("sums from the session start, and from 08:30 CT, through the bar's last minute", async () => {
    const through = day.close + 10 * MIN;
    const all = session(day, through);
    const [first, endsAtOpen, atOpen, hour, lastBefore15, after15] = await bars(
      all,
      [day.start, day.open - 5 * MIN, day.open, day.open - 30 * MIN, day.close - 5 * MIN, day.close - 5 * MIN],
      5,
    ).then(async (five) => [
      five[0],
      five[1],
      five[2],
      (await bars(all, [day.open - 30 * MIN], 60))[0],
      five[4],
      (await bars(all, [day.close], 5))[0],
    ]);
    // First bar: minutes 0-4, delta 1 each.
    expect(first).toMatchObject({ complete: true, cvd: 5, rthCvd: null });
    // 08:25-08:30 ends at the open: cvd 930, no rthCvd.
    expect(endsAtOpen).toMatchObject({ cvd: 930, rthCvd: null });
    // 08:30-08:35: cvd 930 + 5 x 2, rthCvd 5 x 2.
    expect(atOpen).toMatchObject({ cvd: 940, rthCvd: 10 });
    // A 08:00-09:00 hour bar straddles the open: rthCvd counts 08:30-08:59 only (30 x 2), cvd 930 + 60.
    expect(hour).toMatchObject({ cvd: 990, rthCvd: 60 });
    // 14:55-15:00 still has rthCvd: 930 + 2 x 390 (08:30 to 14:59) for cvd, 2 x 390 for rthCvd.
    expect(lastBefore15).toMatchObject({ cvd: 930 + 780, rthCvd: 780 });
    // A bar that straddles 15:00 CT (14:58-15:03) or starts at it has no rthCvd; its cvd continues.
    const straddle = (await bars(all, [day.close - 2 * MIN], 5))[0];
    expect(straddle).toMatchObject({ complete: true, cvd: 930 + 2 * (390 + 3), rthCvd: null });
    expect((await bars(all, [day.close - 60 * MIN], 60))[0]).toMatchObject({ rthCvd: 2 * 330 + 2 * 60 });
    expect((await bars(all, [day.close - 50 * MIN], 60))[0]).toMatchObject({ complete: true, rthCvd: null });
    expect(after15).toMatchObject({ cvd: 930 + 2 * (390 + 5), rthCvd: null });
  });

  it("is null when a minute since the start is missing or incomplete, before or inside the bar", async () => {
    const through = day.open + 20 * MIN;
    const bar = day.open + 10 * MIN; // 08:40-08:45
    const ok = (await bars(session(day, through), [bar], 5))[0];
    expect(ok).toMatchObject({ complete: true, cvd: 930 + 2 * 15, rthCvd: 2 * 15 });
    // Missing and incomplete minutes before the session's open: cvd unknown, rthCvd (from 08:30) still known.
    for (const o of [{ skip: [day.start + 100 * MIN] }, { bad: [day.start + 100 * MIN] }, { skip: [day.start] }]) {
      expect((await bars(session(day, through, o), [bar], 5))[0]).toMatchObject({ complete: true, cvd: null, rthCvd: 2 * 15 });
    }
    // Missing and incomplete minutes between 08:30 and the bar: both unknown.
    for (const o of [{ skip: [day.open + 3 * MIN] }, { bad: [day.open + 3 * MIN] }]) {
      expect((await bars(session(day, through, o), [bar], 5))[0]).toMatchObject({ complete: true, cvd: null, rthCvd: null });
    }
    // Inside the bar: the bar is incomplete, so every value (new ones too) is null.
    for (const o of [{ skip: [bar + 2 * MIN] }, { bad: [bar + 2 * MIN] }]) {
      expect((await bars(session(day, through, o), [bar], 5))[0]).toMatchObject({ complete: false, delta: null, ...EMPTY_BAR_READS });
    }
  });

  it("completeness is not bypassed: an incomplete minute that carries per-price data still nulls every new field", async () => {
    const through = day.open + 20 * MIN;
    const bar = day.open + 10 * MIN;
    const bad = session(day, through, { bad: [bar + MIN] });
    // The bad minute has full per-price data and a full session behind it.
    expect(bad.find((r) => r.t === bar + MIN)!.vap.length).toBeGreaterThan(0);
    const f = (await bars(bad, [bar], 5))[0];
    expect(f).toEqual({ ...f, complete: false, ...EMPTY_BAR_READS });
    for (const k of Object.keys(EMPTY_BAR_READS)) expect((f as any)[k], k).toBeNull();
    // A later complete bar after the bad minute has no cvd and no rthCvd (the minute still counts as unknown).
    const later = (await bars(bad, [day.open + 15 * MIN], 5))[0];
    expect(later).toMatchObject({ complete: true, cvd: null, rthCvd: null });
  });
});

describe("rthWindow and rthCumulativeDeltas", () => {
  it("follow Chicago's clock through the DST changes", () => {
    // Fall back Sun 2026-11-01 02:00 CDT: Mon's session starts 17:00 CST.
    expect(rthWindow(Date.UTC(2026, 10, 1, 23, 0))).toEqual({ open: Date.UTC(2026, 10, 2, 14, 30), close: Date.UTC(2026, 10, 2, 21, 0) });
    // The session before it still starts 17:00 CDT (Fri 10-30 for Mon... Thu 10-29 17:00 -> Fri 10-30).
    expect(rthWindow(Date.UTC(2026, 9, 29, 22, 0))).toEqual({ open: Date.UTC(2026, 9, 30, 13, 30), close: Date.UTC(2026, 9, 30, 20, 0) });
    // Spring forward Sun 2027-03-14 02:00 CST: Mon's session starts 17:00 CDT.
    expect(rthWindow(Date.UTC(2027, 2, 14, 22, 0))).toEqual({ open: Date.UTC(2027, 2, 15, 13, 30), close: Date.UTC(2027, 2, 15, 20, 0) });
    // The Friday session before the change starts 17:00 CST and trades across no change.
    expect(rthWindow(Date.UTC(2027, 2, 11, 23, 0))).toEqual({ open: Date.UTC(2027, 2, 12, 14, 30), close: Date.UTC(2027, 2, 12, 21, 0) });
  });

  it("is null before the open, and not started mid-way: a read that begins after 08:30 knows nothing", () => {
    const m = new Map(session(CDT, CDT.open + 3 * MIN).map((r) => [r.t, r]));
    const full = rthCumulativeDeltas(m, CDT.start, CDT.open + 3 * MIN);
    expect(full.get(CDT.open - MIN)).toBeNull();
    expect(full.get(CDT.open)).toBe(2);
    expect(full.get(CDT.open + 3 * MIN)).toBe(8);
    expect(rthCumulativeDeltas(m, CDT.open + MIN, CDT.open + 3 * MIN).get(CDT.open + 3 * MIN)).toBeNull();
  });
});

describe("poc", () => {
  const lv = (price: number, v: number) => ({ price, bidVolume: v, askVolume: 0 });
  it("takes the most volume; a tie goes to the price nearest the bar's vwap, then the lower price", () => {
    expect(pointOfControl([lv(100, 5), lv(101, 5)], 100.9)).toBe(101);
    expect(pointOfControl([lv(100, 5), lv(101, 5)], 100.4)).toBe(100);
    expect(pointOfControl([lv(101, 5), lv(100, 5)], 100.5)).toBe(100);
    expect(pointOfControl([lv(100, 5), lv(101, 7)], 100)).toBe(101);
    expect(pointOfControl([], 100)).toBeNull();
  });

  it("uses the bar's flow vwap for the tie-break and aggregates the minutes' per-price records", () => {
    const m = new Map([rec(CDT.start, [[100, 5, "buy"]]), rec(CDT.start + MIN, [[101, 3, "sell"], [101, 2, "buy"]])].map((r) => [r.t, r]));
    const none = new Map<number, number | null>();
    expect(barReads(m, CDT.start, 2, 100.9, 0.25, none, none, null).poc).toBe(101);
    expect(barReads(m, CDT.start, 2, 100.2, 0.25, none, none, null).poc).toBe(100);
    // Without a tick size the poc is still known.
    expect(barReads(m, CDT.start, 2, 100.9, null, none, none, null)).toMatchObject({ poc: 101, stackedBuy: null, stackedSell: null });
  });
});

describe("stacked imbalances", () => {
  const T = CDT.start;
  const read = (prints: Array<[number, number, "buy" | "sell"]>, tick: number | null = 0.25) => {
    const m = new Map([rec(T, prints)].map((r) => [r.t, r]));
    const none = new Map<number, number | null>();
    return barReads(m, T, 1, 100, tick, none, none, null);
  };
  const buyLadder: Array<[number, number, "buy" | "sell"]> = [
    [100.0, 1, "sell"], [100.25, 1, "sell"], [100.5, 1, "sell"],
    [100.25, 3, "buy"], [100.5, 3, "buy"], [100.75, 3, "buy"],
  ];

  it("uses the footprint's own default ratio", () => {
    expect(FOOTPRINT_IMBALANCE_RATIO).toBe(3);
  });

  it("is 0 with null prices when there is none", () => {
    expect(read([[100, 4, "buy"], [100.25, 1, "sell"]])).toMatchObject({ stackedBuy: 0, stackedBuyLow: null, stackedBuyHigh: null, stackedSell: 0, stackedSellLow: null, stackedSellHigh: null });
  });

  it("finds a run of 3 consecutive buy-imbalance levels", () => {
    // ask(P) >= 3 x bid(P - 1 tick) at 100.25, 100.5 and 100.75.
    expect(read(buyLadder)).toMatchObject({ stackedBuy: 3, stackedBuyLow: 100.25, stackedBuyHigh: 100.75, stackedSell: 0, stackedSellLow: null });
  });

  it("takes the higher run on a tie between runs of equal length", () => {
    const two = (base: number): Array<[number, number, "buy" | "sell"]> => [
      [base, 1, "sell"], [base + 0.25, 1, "sell"], [base + 0.25, 3, "buy"], [base + 0.5, 3, "buy"],
    ];
    expect(read([...two(100), ...two(101)])).toMatchObject({ stackedBuy: 2, stackedBuyLow: 101.25, stackedBuyHigh: 101.5 });
    // A longer lower run wins over a shorter higher one.
    expect(read([...buyLadder, ...two(103)])).toMatchObject({ stackedBuy: 3, stackedBuyLow: 100.25, stackedBuyHigh: 100.75 });
  });

  it("reports a buy run and a sell run in one bar, and a gap breaks a run", () => {
    // bid(P) >= 3 x ask(P + 1 tick) at 102.0 and 102.25.
    const sells: Array<[number, number, "buy" | "sell"]> = [[102.0, 3, "sell"], [102.25, 3, "sell"], [102.25, 1, "buy"], [102.5, 1, "buy"]];
    expect(read([...buyLadder, ...sells])).toMatchObject({ stackedBuy: 3, stackedBuyLow: 100.25, stackedBuyHigh: 100.75, stackedSell: 2, stackedSellLow: 102, stackedSellHigh: 102.25 });
    // Two buy levels two ticks apart are two runs of 1.
    expect(read([[100.0, 1, "sell"], [100.25, 3, "buy"], [100.5, 1, "sell"], [100.75, 3, "buy"]])).toMatchObject({ stackedBuy: 1, stackedBuyLow: 100.75, stackedBuyHigh: 100.75 });
  });

  it("builds the footprint across the bar's minutes", () => {
    const m = new Map([rec(T, [[100.0, 1, "sell"]]), rec(T + MIN, [[100.25, 3, "buy"]])].map((r) => [r.t, r]));
    const none = new Map<number, number | null>();
    expect(barReads(m, T, 2, 100, 0.25, none, none, null)).toMatchObject({ stackedBuy: 1, stackedBuyLow: 100.25, stackedBuyHigh: 100.25 });
  });

  it("is null without a tick size, and every footprint field is null when a minute's per-price data is unavailable", async () => {
    expect(read(buyLadder, null)).toMatchObject({ poc: 100.25, stackedBuy: null, stackedBuyLow: null, stackedSell: null });
    const all = session(CDT, CDT.start + 5 * MIN);
    all[2] = { ...all[2], vap: [] }; // sided volume with no per-price records
    expect((await bars(all, [CDT.start], 5))[0]).toMatchObject({ complete: true, cvd: 5, poc: null, stackedBuy: null, stackedBuyLow: null, stackedBuyHigh: null, stackedSell: null, stackedSellLow: null, stackedSellHigh: null });
    // A recorded minute whose per-price records are partial is unavailable too.
    all[2] = { ...flat(all[2].t, CDT.open), vap: [[100, 1, 0]] };
    expect((await bars(all, [CDT.start], 5))[0]).toMatchObject({ poc: null, stackedBuy: null });
  });
});

describe("get_bars wiring", () => {
  it("serves the session reads from the CSV-backed session minutes and keeps the old fields", async () => {
    const all = session(CDT, CDT.start + 7 * MIN);
    const [f] = await bars(all, [CDT.start + 5 * MIN], 2);
    expect(f).toMatchObject({ bv: 4, sv: 2, delta: 2, trades: 4, volume: 6, complete: true, cvd: 7, rthCvd: null, poc: 100 });
    expect(Object.keys(f)).toEqual(expect.arrayContaining(["bv", "sv", "delta", "trades", "volume", "vwap", "ofiTrade", "ofiQuote", "imbalance", "largeBuy", "largeSell", "complete", "windows", ...Object.keys(EMPTY_BAR_READS)]));
  });
});

describe("stacked run volume and its comparison with the session's normal", () => {
  const T = CDT.start + 10 * MIN;
  const none = new Map<number, number | null>();
  /** A baseline of `perMin` a minute over `minutes` minutes (null: no baseline). */
  const base = (perMin: number | null, minutes = 6) => (perMin === null ? null : { volumePerMin: perMin, minutes });
  const read = (prints: Array<[number, number, "buy" | "sell"]>, normal: number | null, tick: number | null = 0.25) =>
    barReads(new Map([rec(T, prints)].map((r) => [r.t, r])), T, 1, 100, tick, none, none, null, base(normal));
  // ask(P) >= 3 x bid(P - 1 tick) at 100.25, 100.5 and 100.75: 3 contracts bought at each.
  const buyLadder: Array<[number, number, "buy" | "sell"]> = [
    [100.0, 1, "sell"], [100.25, 1, "sell"], [100.5, 1, "sell"],
    [100.25, 3, "buy"], [100.5, 3, "buy"], [100.75, 3, "buy"],
  ];

  it("sums the aggressive side's volume over the run's levels only", () => {
    // 3 + 3 + 3 bought in the run; the sells at the run's prices are the passive side's and are not counted.
    expect(read(buyLadder, null)).toMatchObject({ stackedBuy: 3, stackedBuyVolume: 9, stackedSell: 0, stackedSellVolume: 0 });
    // bid(P) >= 3 x ask(P + 1 tick) at 102.0 and 102.25: 12 + 30 sold; the 40 sold at 101 is outside any run.
    const sells: Array<[number, number, "buy" | "sell"]> = [[102.0, 12, "sell"], [102.25, 30, "sell"], [102.25, 4, "buy"], [102.5, 10, "buy"], [101, 40, "sell"]];
    expect(read(sells, null)).toMatchObject({ stackedSell: 2, stackedSellLow: 102, stackedSellHigh: 102.25, stackedSellVolume: 42 });
  });

  it("counts only the chosen run when two runs tie on length", () => {
    // Two runs of 2: 100.25-100.5 (3 + 3) and the higher 101.25-101.5 (30 + 30): the higher one is taken.
    const two = (b: number, n: number): Array<[number, number, "buy" | "sell"]> => [
      [b, 1, "sell"], [b + 0.25, 1, "sell"], [b + 0.25, n, "buy"], [b + 0.5, n, "buy"],
    ];
    expect(read([...two(100, 3), ...two(101, 30)], null)).toMatchObject({ stackedBuy: 2, stackedBuyLow: 101.25, stackedBuyVolume: 60 });
  });

  it("tells a 10:1 on 10 contracts from a 3:1 on 300 by volume and against the normal", () => {
    expect(read([[100, 1, "sell"], [100.25, 10, "buy"]], 200)).toMatchObject({ stackedBuy: 1, stackedBuyVolume: 10, stackedBuyVsNormal: 0.05 });
    const big: Array<[number, number, "buy" | "sell"]> = [[100, 100, "sell"], [100.25, 100, "sell"], [100.25, 300, "buy"], [100.5, 300, "buy"]];
    expect(read(big, 200)).toMatchObject({ stackedBuy: 2, stackedBuyVolume: 600, stackedBuyVsNormal: 3 });
  });

  it("is 0 for no run; the ratio needs a baseline above 0; normalMinutes is the baseline's count", () => {
    expect(read([[100, 4, "buy"], [100.25, 1, "sell"]], 10)).toMatchObject({ stackedBuyVolume: 0, stackedBuyVsNormal: 0, stackedSellVolume: 0, stackedSellVsNormal: 0, normalMinutes: 6 });
    expect(read(buyLadder, null)).toMatchObject({ stackedBuyVolume: 9, stackedBuyVsNormal: null, stackedSellVsNormal: null, normalMinutes: null });
    expect(read(buyLadder, 0)).toMatchObject({ stackedBuyVolume: 9, stackedBuyVsNormal: null });
    // Under 5 minutes the baseline has a count but no value.
    expect(barReads(new Map([[T, rec(T, buyLadder)]]), T, 1, 100, 0.25, none, none, null, { volumePerMin: null, minutes: 3 })).toMatchObject({ stackedBuyVsNormal: null, normalMinutes: 3 });
    // 9 / 7 = 1.2857...: two decimals.
    expect(read(buyLadder, 7)).toMatchObject({ stackedBuyVsNormal: 1.29 });
  });

  it("divides by the bar's minutes: the run's volume per minute against the normal volume per minute", () => {
    const m = new Map([rec(T, [[100.0, 1, "sell"]]), rec(T + MIN, [[100.25, 3, "buy"]])].map((r) => [r.t, r]));
    // 3 contracts over a 2-minute bar = 1.5 a minute; normal 2 a minute: 0.75.
    expect(barReads(m, T, 2, 100, 0.25, none, none, null, base(2))).toMatchObject({ stackedBuy: 1, stackedBuyVolume: 3, stackedBuyVsNormal: 0.75 });
  });

  it("is null when the stacked fields are (no tick size, per-price data unavailable, the bar incomplete)", () => {
    expect(read(buyLadder, 5, null)).toMatchObject({ stackedBuy: null, stackedBuyVolume: null, stackedBuyVsNormal: null, stackedSellVolume: null, stackedSellVsNormal: null, normalMinutes: 6 });
    const bad = { ...rec(T, buyLadder), vap: [] as Array<[number, number, number]> };
    expect(barReads(new Map([[T, bad]]), T, 1, 100, 0.25, none, none, null, base(5))).toMatchObject({ stackedBuyVolume: null, stackedBuyVsNormal: null });
    expect(EMPTY_BAR_READS).toMatchObject({ stackedBuyVolume: null, stackedBuyVsNormal: null, stackedSellVolume: null, stackedSellVsNormal: null, normalMinutes: null });
  });
});

describe("sessionVolumeNormal (get_level_flow's normal, before the bar)", () => {
  const vol = (t: number, v: number, complete = true) => rec(t, [[100, v, "buy"]], complete);
  const map = (rs: MinuteRecord[]) => new Map(rs.map((r) => [r.t, r]));
  const S = CDT.start;
  const six = [vol(S, 2), vol(S + MIN, 9), vol(S + 2 * MIN, 4), vol(S + 3 * MIN, 6), vol(S + 4 * MIN, 8), vol(S + 5 * MIN, 1000)];

  it("is the median volume of the session's complete minutes with trades before the bar's start, and their count", () => {
    // Before S + 5m: 2, 9, 4, 6, 8 -> median 6; the minute at S + 5m is not before the bar.
    expect(sessionVolumeNormal(map(six), S + 5 * MIN)).toEqual({ volumePerMin: 6, minutes: 5 });
    // An even count takes the mean of the two middle values: 2, 9, 4, 6, 8, 1000 -> (6 + 8) / 2.
    expect(sessionVolumeNormal(map(six), S + 6 * MIN)).toEqual({ volumePerMin: 7, minutes: 6 });
  });

  it("leaves out missing minutes as levelNormal does, and says how many it used", () => {
    // S + 2m missing: 2, 9, 6, 8, 1000 -> 8 over 5 minutes.
    expect(sessionVolumeNormal(map(six.filter((r) => r.t !== S + 2 * MIN)), S + 6 * MIN)).toEqual({ volumePerMin: 8, minutes: 5 });
    // A feed that started an hour into the session: its six minutes are the sample.
    expect(sessionVolumeNormal(map(six.map((r) => ({ ...r, t: r.t + 60 * MIN }))), S + 66 * MIN)).toEqual({ volumePerMin: 7, minutes: 6 });
  });

  it("leaves the opening auction print out, as levelNormal does (live and recorded CSV minutes agree)", () => {
    // S: 2 sided + 400 in the opening auction print; read from the recorder's CSV it has volume bv + sv = 2.
    const live = map([{ ...vol(S, 2), volume: 402, auctionVolume: 400 }, ...six.slice(1)]);
    const csv = map([vol(S, 2), ...six.slice(1)]);
    expect(sessionVolumeNormal(live, S + 5 * MIN)).toEqual({ volumePerMin: 6, minutes: 5 });
    expect(sessionVolumeNormal(csv, S + 5 * MIN)).toEqual(sessionVolumeNormal(live, S + 5 * MIN));
    // The auction print alone is no trading: the minute is left out.
    expect(sessionVolumeNormal(map([{ ...vol(S, 0), volume: 400, auctionVolume: 400 }, ...six.slice(1)]), S + 5 * MIN)).toEqual({ volumePerMin: null, minutes: 4 });
  });

  it("is null for a bar that spans the 17:00 CT session start (its last minute's session has nothing before it)", () => {
    const m = map([...Array.from({ length: 30 }, (_, k) => vol(S - 30 * MIN + k * MIN, 10)), ...Array.from({ length: 30 }, (_, k) => vol(S + k * MIN, 10))]);
    // A 30-minute bar from 16:45 CT: its last minute is in the new session.
    expect(sessionVolumeNormals(m, [S - 15 * MIN], 30).get(S - 15 * MIN)).toBeNull();
    // A 5-minute bar from 17:10 CT: the new session's ten minutes before it.
    expect(sessionVolumeNormals(m, [S + 10 * MIN], 5).get(S + 10 * MIN)).toEqual({ volumePerMin: 10, minutes: 10 });
  });

  it("orders the starts with a NaN among them (never reads ahead)", () => {
    const rs = Array.from({ length: 12 }, (_, k) => vol(S + k * MIN, k < 6 ? 10 : 1000));
    const got = sessionVolumeNormals(map(rs), [S + 11 * MIN, NaN, S + 6 * MIN]);
    expect(got.get(S + 6 * MIN)).toEqual({ volumePerMin: 10, minutes: 6 });
    expect(got.get(NaN)).toBeNull();
  });

  it("needs 5 such minutes; incomplete, empty and the previous session's minutes do not count", () => {
    const rs = [vol(S - MIN, 50), vol(S, 2), vol(S + MIN, 9), vol(S + 2 * MIN, 4, false), rec(S + 3 * MIN, []), vol(S + 4 * MIN, 8)];
    expect(sessionVolumeNormal(map(rs), S + 5 * MIN)).toEqual({ volumePerMin: null, minutes: 3 });
    expect(sessionVolumeNormal(map([...rs, vol(S + 5 * MIN, 3), vol(S + 6 * MIN, 5)]), S + 7 * MIN)).toEqual({ volumePerMin: 5, minutes: 5 });
    expect(sessionVolumeNormal(map([]), S + 7 * MIN)).toEqual({ volumePerMin: null, minutes: 0 });
  });
});

describe("get_bars wiring of the stacked run volume", () => {
  const ladderAt = (t: number) => rec(t, [[100.0, 1, "sell"], [100.25, 1, "sell"], [100.5, 1, "sell"], [100.25, 3, "buy"], [100.5, 3, "buy"], [100.75, 3, "buy"]]);

  it("compares with the bar's session before it (session minutes of volume 3 here)", async () => {
    const all = [...session(CDT, CDT.start + 7 * MIN), ladderAt(CDT.start + 8 * MIN)];
    const [f] = await bars(all, [CDT.start + 8 * MIN], 1);
    // 9 bought in the run, 1-minute bar, normal 3 a minute over 8 minutes: 3.
    expect(f).toMatchObject({ complete: true, stackedBuy: 3, stackedBuyVolume: 9, stackedBuyVsNormal: 3, stackedSellVolume: 0, stackedSellVsNormal: 0, normalMinutes: 8 });
  });

  it("has no ratio early in the session (under 5 minutes) or for a bar outside the session reach", async () => {
    const early = [...session(CDT, CDT.start + 2 * MIN), ladderAt(CDT.start + 3 * MIN)];
    expect((await bars(early, [CDT.start + 3 * MIN], 1))[0]).toMatchObject({ stackedBuyVolume: 9, stackedBuyVsNormal: null, normalMinutes: 3 });
    const all = [...session(CDT, CDT.start + 7 * MIN), ladderAt(CDT.start + 8 * MIN)];
    const late = CDT.start + 8 * MIN + 10 * 24 * 3600_000;
    expect((await bars(all, [CDT.start + 8 * MIN], 1, 0.25, late))[0]).toMatchObject({ stackedBuyVolume: 9, stackedBuyVsNormal: null, normalMinutes: null, cvd: null });
  });

  it("gives no baseline to a bar that spans the 17:00 CT session start (the bar's length reaches sessionVolumeNormals)", async () => {
    // The previous session's last 30 minutes and the new one's first 30, each with a buy run at 100.
    const prev = Array.from({ length: 30 }, (_, k) => flat(CDT.start - 30 * MIN + k * MIN, CDT.open));
    const all = [...prev, ...session(CDT, CDT.start + 29 * MIN)];
    // A 30-minute bar from 16:45 CT spans 17:00 CT: no baseline. The same start as a 10-minute bar ends at 16:55: a baseline of its session.
    expect((await bars(all, [CDT.start - 15 * MIN], 30))[0]).toMatchObject({ complete: true, stackedBuyVsNormal: null, normalMinutes: null });
    expect((await bars(all, [CDT.start - 15 * MIN], 10))[0]).toMatchObject({ complete: true, normalMinutes: 15 });
  });
});

describe("sessionVolumeNormals (one pass) equals levelNormal over each bar's session minutes", () => {
  it("agrees on seeded random sessions, across a session start, for unordered and repeated starts", () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const rs: MinuteRecord[] = [];
    for (let t = CDT.start - 90 * MIN; t < CDT.start + 300 * MIN; t += MIN) {
      if (rnd() < 0.1) continue; // missing minute
      const v = Math.floor(rnd() * 4) === 0 ? 0 : 1 + Math.floor(rnd() * 50);
      rs.push(rec(t, v ? [[100, v, "buy"]] : [], rnd() > 0.1));
    }
    const m = new Map(rs.map((r) => [r.t, r]));
    const starts: number[] = [];
    for (let k = 0; k < 120; k++) starts.push(CDT.start - 90 * MIN + Math.floor(rnd() * 390) * MIN);
    starts.push(starts[3], NaN);
    const got = sessionVolumeNormals(m, starts);
    for (const s of starts) {
      if (!Number.isFinite(s)) {
        expect(got.get(s)).toBeNull();
        continue;
      }
      const session = s >= CDT.start ? CDT.start : CDT.start - 24 * 3600_000;
      const want = levelNormal({ minutes: rs.filter((r) => r.t >= session && r.t < s), topSizes: null });
      expect(got.get(s), new Date(s).toISOString()).toEqual({ volumePerMin: want.volumePerMin, minutes: want.minutes });
      expect(sessionVolumeNormal(m, s)).toEqual({ volumePerMin: want.volumePerMin, minutes: want.minutes });
    }
  });
});

describe("sessionVolumeNormals reads the session start once per UTC hour", () => {
  it("serves 20,000 one-minute bars across the DST change in well under a second, with the values of one start at a time", () => {
    // 2026-10-26 to 2026-11-09: the 2026-11-01 change from CDT to CST falls inside; the session start (17:00 CT) is on a whole UTC hour either side.
    const from = Date.UTC(2026, 9, 26, 22, 0);
    const recs = new Map<number, MinuteRecord>();
    for (let k = 0; k < 20_000; k++) if (k % 7) recs.set(from + k * MIN, rec(from + k * MIN, [[100, 1 + (k % 13), "buy"]]));
    const starts = Array.from({ length: 20_000 }, (_, k) => from + k * MIN);
    const t0 = performance.now();
    const got = sessionVolumeNormals(recs, starts, 60);
    const ms = performance.now() - t0;
    // One Intl lookup per start took about 1.8 s here; once per hour takes a few tens of ms.
    expect(ms).toBeLessThan(600);
    for (let k = 0; k < 20_000; k += 997) expect(got.get(starts[k]), new Date(starts[k]).toISOString()).toEqual(sessionVolumeNormal(recs, starts[k], 60));
    // Both sides of the change: the session start moved from 22:00Z to 23:00Z.
    const before = Date.UTC(2026, 9, 30, 23, 30);
    const after = Date.UTC(2026, 10, 3, 23, 30);
    expect(got.get(before)?.minutes).toBeGreaterThan(0);
    expect(got.get(after)?.minutes).toBeGreaterThan(0);
  });
});
