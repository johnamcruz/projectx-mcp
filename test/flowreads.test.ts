import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { barsWithFlow, type FlowToolDeps } from "../src/flowtools.js";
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
