import { describe, expect, it } from "vitest";
import { MINUTE_MS, addPrint, newBucket, recordOf, type MinuteRecord } from "../src/orderflow.js";
import { OK, fakeClock, setup } from "./helpers.js";

/**
 * Properties that tie cvd and rthCvd to the fields next to them (delta, get_order_flow's cumDelta), over a seeded random
 * feed: every session has its own random minute volumes and sides, and the scenarios cover the 17:00 CT session start
 * and both DST changes.
 */
const MIN = MINUTE_MS;
const HOUR = 60 * MIN;
const MNQ = "CON.F.US.MNQ.Z26";
const NQ = "CON.F.US.ENQ.Z26";
const iso = (t: number) => new Date(t).toISOString();

function seeded(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Mode = "mixed" | "buys" | "sells";
function minuteRecord(t: number, rand: () => number, mode: Mode): MinuteRecord {
  const b = newBucket(t);
  const buy = mode === "sells" ? 0 : 1 + Math.floor(rand() * 9);
  const sell = mode === "buys" ? 0 : mode === "sells" ? 1 + Math.floor(rand() * 9) : Math.floor(rand() * 10);
  if (buy) addPrint(b, { t, price: 100, size: buy, side: "buy" });
  if (sell) addPrint(b, { t, price: 99.75, size: sell, side: "sell" });
  return recordOf(b, true);
}

/**
 * The anchors are written out as UTC instants, per DST state, not computed with the code under test:
 * 17:00 CT is 22:00Z in CDT and 23:00Z in CST; 08:30 CT is 13:30Z / 14:30Z; 15:00 CT is 20:00Z / 21:00Z.
 */
interface Scenario {
  today: number; // the 17:00 CT start of the trading day the run ends in
  prev: number; // the 17:00 CT start of the trading day before it
  rth: Record<number, { open: number; close: number }>; // 08:30 and 15:00 CT of those two trading days
}
const U = (y: number, m: number, d: number, h: number, min = 0) => Date.UTC(y, m - 1, d, h, min);
const SCENARIOS: Array<[string, Scenario]> = [
  [
    "a CDT day",
    {
      today: U(2026, 10, 13, 22), // Tue 17:00 CDT, for Wed 2026-10-14
      prev: U(2026, 10, 12, 22),
      rth: { [U(2026, 10, 13, 22)]: { open: U(2026, 10, 14, 13, 30), close: U(2026, 10, 14, 20) }, [U(2026, 10, 12, 22)]: { open: U(2026, 10, 13, 13, 30), close: U(2026, 10, 13, 20) } },
    },
  ],
  [
    "a CST day",
    {
      today: U(2026, 12, 1, 23), // Tue 17:00 CST, for Wed 2026-12-02
      prev: U(2026, 11, 30, 23),
      rth: { [U(2026, 12, 1, 23)]: { open: U(2026, 12, 2, 14, 30), close: U(2026, 12, 2, 21) }, [U(2026, 11, 30, 23)]: { open: U(2026, 12, 1, 14, 30), close: U(2026, 12, 1, 21) } },
    },
  ],
  [
    "the fall-back Sunday (25 h session)",
    {
      today: U(2026, 10, 31, 22), // Sat 17:00 CDT, for Sun 2026-11-01 (clocks go back at 02:00)
      prev: U(2026, 10, 30, 22),
      rth: { [U(2026, 10, 31, 22)]: { open: U(2026, 11, 1, 14, 30), close: U(2026, 11, 1, 21) }, [U(2026, 10, 30, 22)]: { open: U(2026, 10, 31, 13, 30), close: U(2026, 10, 31, 20) } },
    },
  ],
  [
    "the spring-forward Sunday (23 h session)",
    {
      today: U(2027, 3, 13, 23), // Sat 17:00 CST, for Sun 2027-03-14 (clocks go forward at 02:00)
      prev: U(2027, 3, 12, 23),
      rth: { [U(2027, 3, 13, 23)]: { open: U(2027, 3, 14, 13, 30), close: U(2027, 3, 14, 20) }, [U(2027, 3, 12, 23)]: { open: U(2027, 3, 13, 14, 30), close: U(2027, 3, 13, 21) } },
    },
  ],
];

interface Run {
  today: number;
  prev: number;
  rth: Scenario["rth"];
  now: number;
  records: Map<number, MinuteRecord>;
  bars: (unit: "minute" | "hour", n: number) => Promise<Array<{ t: number; flow: any }>>;
  rows: () => Promise<Map<number, number | null>>;
}

async function feed(sc: Scenario, seed: number, mode: Mode): Promise<Run> {
  const { today, prev } = sc;
  const now = today + 22.5 * HOUR; // after the 15:00 CT close (14:30 CT on the fall-back day), before the next session start
  const rand = seeded(seed);
  const records = new Map<number, MinuteRecord>();
  for (let t = prev; t <= now; t += MIN) records.set(t, minuteRecord(t, rand, mode));
  const clock = fakeClock(now);
  let barTimes: number[] = [];
  const flow = {
    ensure: async () => {},
    records: (_id: string, from: number, to: number) => [...records.values()].filter((r) => r.t >= from && r.t <= to),
    coverage: () => ({ decidedThrough: null }),
    cachedTick: () => 0.25,
    warmTick: () => {},
    tickSize: async () => 0.25,
  };
  const s = await setup({
    clock,
    deps: { flow: flow as any },
    routes: { "/api/History/retrieveBars": () => ({ ...OK, bars: barTimes.map((t) => ({ t: iso(t), o: 1, h: 2, l: 0.5, c: 1.5, v: 10 })) }) },
  });
  return {
    today,
    prev,
    rth: sc.rth,
    now,
    records,
    bars: async (unit, n) => {
      const span = (unit === "hour" ? 60 : 1) * n * MIN;
      barTimes = [];
      for (let t = prev; t + span <= now; t += span) barTimes.push(t);
      const res = await s.call("get_bars", { contractId: MNQ, unit, unitNumber: n, limit: 5000, includeOrderFlow: true, flowWindows: [] });
      expect(res.isError).toBe(false);
      return res.data.bars.map((b: any) => ({ t: Date.parse(b.t), flow: b.flow }));
    },
    rows: async () => {
      const res = await s.call("get_order_flow", { contractId: NQ, minutes: 1440 });
      expect(res.isError).toBe(false);
      return new Map<number, number | null>(res.data.rows.map((r: any) => [Date.parse(r.t), r.cumDelta]));
    },
  };
}

const UNITS: Array<["minute" | "hour", number, string]> = [["minute", 1, "1-minute"], ["minute", 3, "3-minute"], ["hour", 1, "hour"]];
const sessionOf = (run: Run, t: number) => (t >= run.today ? run.today : run.prev);
const span = (unit: string, n: number) => (unit === "hour" ? 60 : 1) * n * MIN;
/** Independent sums straight from the generated minutes. */
function sum(run: Run, from: number, to: number) {
  let v = 0;
  for (let t = from; t <= to; t += MIN) v += run.records.get(t)!.bv - run.records.get(t)!.sv;
  return v;
}

describe.each(SCENARIOS)("cvd and rthCvd are tied to delta and cumDelta (%s)", (_name, sc) => {
  const cases = UNITS.map(([unit, n, label]) => ({ unit, n, label }));

  it.each(cases)("(1) $label bars: cvd(bar) - cvd(previous bar) === delta(bar), and cvd is the sum since the session start", async ({ unit, n }) => {
    const run = await feed(sc, 11 + n, "mixed");
    const bars = await run.bars(unit, n);
    expect(bars.length).toBeGreaterThan(20);
    let prev: (typeof bars)[number] | null = null;
    for (const b of bars) {
      const last = b.t + span(unit, n) - MIN;
      const s = sessionOf(run, b.t);
      expect(b.flow.complete, iso(b.t)).toBe(true);
      expect(b.flow.cvd, iso(b.t)).toBe(sum(run, s, last)); // the independent sum
      if (prev && sessionOf(run, prev.t) === s) expect(b.flow.cvd - prev.flow.cvd, iso(b.t)).toBe(b.flow.delta);
      else expect(b.flow.cvd, iso(b.t)).toBe(b.flow.delta); // the first bar of a session starts the sum
      prev = b;
    }
  });

  it.each(cases)("(2) $label bars: cvd === get_order_flow's cumDelta at the bar's last minute", async ({ unit, n }) => {
    const run = await feed(sc, 21 + n, "mixed");
    const rows = await run.rows();
    const bars = await run.bars(unit, n);
    let checked = 0;
    for (const b of bars) {
      const cum = rows.get(b.t + span(unit, n) - MIN);
      if (cum === undefined) continue; // outside get_order_flow's 24 h window
      checked++;
      expect(cum, iso(b.t)).not.toBeNull();
      expect(b.flow.cvd, iso(b.t)).toBe(cum);
    }
    expect(checked).toBeGreaterThan(10);
  });

  it.each(cases)("(3) $label bars: rthCvd(bar) - rthCvd(previous bar) === delta(bar) inside 08:30-15:00 CT, and null outside", async ({ unit, n }) => {
    const run = await feed(sc, 31 + n, "mixed");
    const bars = await run.bars(unit, n);
    let inside = 0;
    let prev: (typeof bars)[number] | null = null;
    for (const b of bars) {
      const end = b.t + span(unit, n);
      const s = sessionOf(run, b.t);
      const { open, close } = run.rth[s];
      if (end <= open || end > close) {
        expect(b.flow.rthCvd, iso(b.t)).toBeNull();
        prev = null;
        continue;
      }
      inside++;
      expect(b.flow.rthCvd, iso(b.t)).toBe(sum(run, open, end - MIN));
      if (prev) expect(b.flow.rthCvd - prev.flow.rthCvd, iso(b.t)).toBe(b.flow.delta);
      // A bar that starts at 08:30 (aligned 1- and 3-minute bars) has just its own delta.
      if (b.t === open) expect(b.flow.rthCvd).toBe(b.flow.delta);
      prev = b;
    }
    expect(inside).toBeGreaterThan(5);
    if (unit === "minute") expect(bars.some((b) => b.t === run.rth[run.today].open)).toBe(true);
  });
});

describe("(4) sign: the side that aggresses moves cvd and rthCvd", () => {
  const sc = SCENARIOS[0][1];
  it("only buy aggressors: cvd > 0 and rising, rthCvd > 0 and rising", async () => {
    const run = await feed(sc, 5, "buys");
    const bars = (await run.bars("minute", 3)).filter((b) => sessionOf(run, b.t) === run.today);
    let prev = 0;
    for (const b of bars) {
      expect(b.flow.cvd, iso(b.t)).toBeGreaterThan(prev);
      prev = b.flow.cvd;
    }
    const rth = bars.filter((b) => b.flow.rthCvd !== null);
    expect(rth.length).toBeGreaterThan(50);
    rth.forEach((b, i) => {
      expect(b.flow.rthCvd).toBeGreaterThan(0);
      if (i) expect(b.flow.rthCvd).toBeGreaterThan(rth[i - 1].flow.rthCvd);
    });
  });

  it("only sell aggressors: cvd < 0 and falling, rthCvd < 0 and falling", async () => {
    const run = await feed(sc, 6, "sells");
    const bars = (await run.bars("minute", 3)).filter((b) => sessionOf(run, b.t) === run.today);
    let prev = 0;
    for (const b of bars) {
      expect(b.flow.cvd, iso(b.t)).toBeLessThan(prev);
      prev = b.flow.cvd;
    }
    const rth = bars.filter((b) => b.flow.rthCvd !== null);
    expect(rth.length).toBeGreaterThan(50);
    rth.forEach((b, i) => {
      expect(b.flow.rthCvd).toBeLessThan(0);
      if (i) expect(b.flow.rthCvd).toBeLessThan(rth[i - 1].flow.rthCvd);
    });
  });
});
