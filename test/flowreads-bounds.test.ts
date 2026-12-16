import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { FlowFeed } from "../src/flowfeed.js";
import { FlowWriter, flowFiles } from "../src/flowstore.js";
import { barsWithFlow, type FlowToolDeps } from "../src/flowtools.js";
import { MINUTE_MS, RECENT_BARS, addPrint, barReads, newBucket, recordOf, type MinuteRecord } from "../src/orderflow.js";
import { fakeClock, fakeFlowHub } from "./helpers.js";

const MIN = MINUTE_MS;
const S = Date.UTC(2026, 9, 12, 22, 0); // 17:00 CDT, the session start of trading day 2026-10-13
const NQ = "CON.F.US.ENQ.Z26";
const iso = (t: number) => new Date(t).toISOString();
const cfg = (dir?: string) => loadConfig({ PROJECTX_USERNAME: "u", PROJECTX_API_KEY: "k", ...(dir ? { PROJECTX_FLOW_DIR: dir } : {}) });
const rec = (t: number, bv: number, sv: number, complete = true): MinuteRecord => {
  const b = newBucket(t);
  if (bv) addPrint(b, { t, price: 100, size: bv, side: "buy" });
  if (sv) addPrint(b, { t, price: 99.75, size: sv, side: "sell" });
  return recordOf(b, complete);
};
const tmp = () => mkdtempSync(join(tmpdir(), "pxrb-"));

describe("H1: live history older than 24 h is unknown, not an empty complete minute", () => {
  const BAR = S + 21 * 60 * MIN; // 14:00 CDT on 2026-10-13, 20 h before the end of the run
  async function run(withRecorder: boolean) {
    const hub = fakeFlowHub();
    const clock = fakeClock(S + 2 * MIN + 10_000);
    const flow = new FlowFeed({ hub, now: clock.now, warn: () => {}, timers: { every: () => 1, cancel: () => {} } });
    const dir = tmp();
    const config = cfg(withRecorder ? dir : undefined);
    const deps: FlowToolDeps = { config, flow, now: clock.now, warn: () => {} };
    let volume = 1000;
    const pump = async (until: number) => {
      while (clock.t < until) {
        clock.t = Math.min(until, clock.t + 5_000);
        hub.quote(NQ, { lastPrice: 100, volume });
        await flow.tick();
      }
    };
    await flow.ensure(NQ);
    if (withRecorder) {
      const w = new FlowWriter(dir, 10, () => {});
      for (let t = S; t < S + 41 * 60 * MIN; t += MIN) w.write(NQ, rec(t, 3, 0));
    }
    // 41 hours of one buy of 3 per minute (+3 delta per minute), live.
    for (let m = 3; m < 41 * 60; m++) {
      await pump(S + m * MIN + 2_000);
      volume += 3;
      hub.trade(NQ, [{ price: 100, volume: 3, type: 0, timestamp: iso(S + m * MIN + 1_000) }]);
    }
    await pump(S + 41 * 60 * MIN + 12_000);
    const res = await barsWithFlow(deps, "CON.F.US.MNQ.Z26", [{ t: iso(BAR) }], "minute", 5, []);
    return res.bars[0].flow;
  }

  it("with the recorder: cvd and rthCvd equal the recorded truth", async () => {
    // Minutes since the 17:00 CT start through 14:04 CDT: 1265 x 3; since 08:30 CDT: 335 x 3.
    expect(await run(true)).toMatchObject({ complete: true, cvd: 3795, rthCvd: 1005 });
  }, 120_000);

  it("without the recorder: null, never a sum over minutes the feed no longer holds", async () => {
    expect(await run(false)).toMatchObject({ complete: true, cvd: null, rthCvd: null });
  }, 120_000);
});

describe("H2: the session sums are bounded by the trading day, not by the age or number of bars", () => {
  const NOW = Date.UTC(2026, 9, 13, 20, 30); // 15:30 CDT Tue 2026-10-13 (trading day starts S)
  const live = Array.from({ length: 600 }, (_, k) => rec(NOW - (600 - k) * MIN, 3, 1));
  const deps = (records: MinuteRecord[], warn: (l: string) => void = () => {}, now = NOW): FlowToolDeps => ({
    config: cfg(),
    flow: { ensure: async () => {}, records: (_i: string, from: number, to: number) => records.filter((r) => r.t >= from && r.t <= to), cachedTick: () => 0.25, warmTick: () => {} } as any,
    now: () => now,
    warn,
  });

  it("answers 20,000 hour bars and a bar ten years older well inside the budget, older bars null with a note", async () => {
    const hours = 3600_000;
    const times = Array.from({ length: 20_000 }, (_, k) => NOW - (20_000 - k) * hours);
    times.unshift(NOW - 10 * 365 * 24 * hours);
    const t0 = performance.now();
    const res = await barsWithFlow(deps(live), NQ, times.map((t) => ({ t: iso(Math.floor(t / hours) * hours) })), "hour", 1, []);
    expect(performance.now() - t0).toBeLessThan(500);
    expect(res.bars).toHaveLength(20_001);
    expect(res.bars[0].flow).toMatchObject({ complete: false, cvd: null, rthCvd: null });
    expect(res.orderFlow.sessionNote).toMatch(/last 4 calendar days' sessions/);
  });

  it("serves cvd and rthCvd for bars of today and of the previous trading day, and not for older ones", async () => {
    const day = (t: number) => Array.from({ length: 60 }, (_, k) => rec(t + k * MIN, 3, 1));
    const old = Date.UTC(2026, 9, 5, 16, 0); // Monday a week earlier, before the 4-day floor
    const prev = Date.UTC(2026, 9, 12, 14, 0); // Monday 09:00 CDT, the previous trading day
    // Complete minutes from the start of the previous session (Sun 17:00 CDT = Sun 22:00Z) through now.
    const prevStart = Date.UTC(2026, 9, 11, 22, 0);
    const all = Array.from({ length: Math.floor((NOW - prevStart) / MIN) }, (_, k) => rec(prevStart + k * MIN, 3, 1));
    const res = await barsWithFlow(deps([...day(old), ...all]), NQ, [old, prev, NOW - 60 * MIN].map((t) => ({ t: iso(t) })), "hour", 1, []);
    const [a, b, c] = res.bars.map((x) => x.flow);
    expect(a.cvd).toBeNull();
    expect(b.cvd).toBe(2 * (prev + 60 * MIN - prevStart) / MIN);
    expect(c.cvd).not.toBeNull();
    expect(c.rthCvd).toBeNull(); // the hour 14:30-15:30 CDT straddles 15:00
  });

  // Monday 2026-10-12 10:00 CDT. Its trading day started Sunday 17:00 CDT; the floor is the session containing that minus 4 days
  // (+2 h): the one that started Wednesday 2026-10-07 17:00 CDT.
  const MON = Date.UTC(2026, 9, 12, 15, 0);
  const FLOOR = Date.UTC(2026, 9, 7, 22, 0);
  const every = (from: number, to: number) => Array.from({ length: Math.floor((to - from) / MIN) }, (_, k) => rec(from + k * MIN, 3, 1));

  it("N1: on a Monday, Friday's bars keep cvd and rthCvd (the recorder holds every minute)", async () => {
    const all = every(FLOOR - 10 * MIN, MON);
    const fri = Date.UTC(2026, 9, 9, 18, 0); // Friday 13:00 CDT; its session started Thursday 17:00 CDT
    const res = await barsWithFlow(deps(all, () => {}, MON), NQ, [{ t: iso(fri) }], "minute", 5, []);
    // 17:00 Thursday to 13:05 Friday: 1205 minutes; 08:30 to 13:05: 275 minutes; delta 2 each.
    expect(res.bars[0].flow).toMatchObject({ complete: true, cvd: 2 * 1205, rthCvd: 2 * 275 });
    expect(res.orderFlow.sessionNote).toBeUndefined();
    expect(res.orderFlow.tickNote).toBeUndefined();
  });

  it("N1: the floor is exact: a bar whose last minute is the floor has cvd, the bar before it has none, with a note", async () => {
    const all = every(FLOOR - 10 * MIN, MON);
    const res = await barsWithFlow(deps(all, () => {}, MON), NQ, [FLOOR - 5 * MIN, FLOOR - 4 * MIN].map((t) => ({ t: iso(t) })), "minute", 5, []);
    const [before, at] = res.bars.map((b) => b.flow);
    expect(before).toMatchObject({ complete: true, cvd: null, rthCvd: null });
    expect(at).toMatchObject({ complete: true, cvd: 2 }); // the floor session's first minute
    expect(res.orderFlow.sessionNote).toContain(`from ${iso(FLOOR)}`);
  });

  it.each([
    ["the week after the spring-forward Sunday", Date.UTC(2027, 2, 18, 15, 0), Date.UTC(2027, 2, 13, 23, 0)], // now Thu 10:00 CDT; floor Sat 17:00 CST
    ["the week after the fall-back Sunday", Date.UTC(2026, 10, 5, 16, 0), Date.UTC(2026, 9, 31, 22, 0)], // now Thu 10:00 CST; floor Sat 17:00 CDT
  ])("the 4-day floor is the documented session across a DST change (%s)", async (_name, now, floor) => {
    // Without the 2 h of slack the spring-forward floor lands on 16:00 CST, one session (a day) too early.
    const all = every(floor - 26 * 3600_000, now);
    const res = await barsWithFlow(deps(all, () => {}, now), NQ, [floor - 5 * MIN, floor - 4 * MIN].map((t) => ({ t: iso(t) })), "minute", 5, []);
    const [before, at] = res.bars.map((b) => b.flow);
    expect(before).toMatchObject({ complete: true, cvd: null });
    expect(at).toMatchObject({ complete: true, cvd: 2 });
    expect(res.orderFlow.sessionNote).toContain(`from ${iso(floor)}`);
  });

  it("the reach ends at the second trading day ahead: the last minute before it is served, the bar ending on it is not", async () => {
    const todayStart = Date.UTC(2026, 9, 12, 22, 0);
    const ceil = todayStart + 2 * 24 * 3600_000;
    const all = every(Date.UTC(2026, 9, 8, 22, 0), ceil + 10 * MIN);
    const res = await barsWithFlow(deps(all, () => {}, NOW), NQ, [ceil - 5 * MIN, ceil - 4 * MIN].map((t) => ({ t: iso(t) })), "minute", 5, []);
    const [inside, on] = res.bars.map((b) => b.flow);
    expect(inside).toMatchObject({ complete: true, cvd: 2 * 1440 });
    expect(on).toMatchObject({ complete: true, cvd: null, rthCvd: null });
  });

  it("a bar crossing the 17:00 CT session start takes cvd from the new session, and no rthCvd", () => {
    const start = Date.UTC(2026, 9, 13, 21, 58); // 16:58 CDT
    const m = new Map([0, 1, 2, 3, 4].map((k) => [start + k * MIN, rec(start + k * MIN, 3, 1)]));
    const cvd = new Map([[start + 4 * MIN, 6]]); // minutes 17:00 to 17:02 of the new session
    const rthCvd = new Map<number, number | null>([[start + 4 * MIN, 99]]);
    expect(barReads(m, start, 5, 100, 0.25, cvd, rthCvd, { open: 1, close: 2 })).toMatchObject({ cvd: 6, rthCvd: null });
  });
});

describe("M1: a slow tick lookup never blanks the flow", () => {
  it("uses no waiting: the old fields are present, stacked fields null, and the lookup warms in the background", async () => {
    const T = Date.UTC(2026, 9, 13, 14, 0);
    let warmed = 0;
    let looked = 0;
    const flow = {
      ensure: () => new Promise<void>((r) => setTimeout(r, 150)),
      records: () => Array.from({ length: 5 }, (_, k) => rec(T + k * MIN, 3, 1)),
      cachedTick: () => null,
      warmTick: () => void warmed++,
      tickSize: () => new Promise<number>((r) => setTimeout(() => r(0.25), (looked++, 400))),
    };
    const d: FlowToolDeps = { config: cfg(), flow: flow as any, now: () => T + 3600_000, warn: () => {} };
    const res = await barsWithFlow(d, NQ, [{ t: iso(T) }], "minute", 5, [], 500);
    expect(res.bars[0].flow).toMatchObject({ complete: true, bv: 15, delta: 10, poc: 100, stackedBuy: null, stackedSell: null });
    expect(warmed).toBe(1);
    expect(looked).toBe(0);
    expect(res.orderFlow.tickNote).toMatch(/tick size is not known yet/);
    expect(res.orderFlow.sessionNote).toBeUndefined();
  });

  it("FlowFeed caches the tick, warms it at subscribe, and survives a lookup that throws synchronously", async () => {
    const hub = fakeFlowHub();
    const ok = new FlowFeed({ hub, now: fakeClock(S).now, warn: () => {}, ticks: { get: async () => 0.25 }, timers: { every: () => 1, cancel: () => {} } });
    expect(ok.cachedTick(NQ)).toBeNull();
    await ok.ensure(NQ);
    await new Promise((r) => setTimeout(r, 0));
    expect(ok.cachedTick(NQ)).toBe(0.25);
    const bad = new FlowFeed({ hub: fakeFlowHub(), now: fakeClock(S).now, warn: () => {}, ticks: { get: () => { throw new Error("boom"); } }, timers: { every: () => 1, cancel: () => {} } });
    await bad.ensure(NQ);
    bad.warmTick(NQ);
    await new Promise((r) => setTimeout(r, 0));
    expect(bad.cachedTick(NQ)).toBeNull();
  });
});

describe("M2 and M4: the recorder's CSV for the session sums", () => {
  const T = Date.UTC(2026, 9, 13, 14, 0); // 09:00 CDT
  const NOW = T + 3600_000;
  const csv = (from: number, to: number) => {
    const w = new FlowWriter(csvDir, 10, () => {});
    for (let t = from; t < to; t += MIN) w.write(NQ, rec(t, 3, 1));
  };
  let csvDir = "";
  const mk = (dir: string, warn: (l: string) => void, records: (from: number, to: number) => MinuteRecord[]): FlowToolDeps => ({
    config: cfg(dir),
    flow: { ensure: async () => {}, records: (_i: string, f: number, t: number) => records(f, t), cachedTick: () => 0.25, warmTick: () => {} } as any,
    now: () => NOW,
    warn,
  });
  const barMinutes = (f: number, t: number) => Array.from({ length: 5 }, (_, k) => rec(T + k * MIN, 3, 1)).filter((r) => r.t >= f && r.t <= t);

  it("reads the session's earlier minutes from the CSV (the path really runs)", async () => {
    csvDir = tmp();
    csv(S, T);
    const res = await barsWithFlow(mk(csvDir, () => {}, barMinutes), NQ, [{ t: iso(T) }], "minute", 5, []);
    // 960 minutes since the session start + 5, delta 2 each; rthCvd 30 + 5 minutes from 08:30.
    expect(res.bars[0].flow).toMatchObject({ complete: true, cvd: 2 * (960 + 5), rthCvd: 2 * 35 });
    // A run of 1 at 100 (15 bought vs 5 sold at 99.75); the session's normal volume per minute (4) is known from the CSV: 15 / 5 / 4.
    expect(res.bars[0].flow).toMatchObject({ stackedBuy: 1, stackedBuyVolume: 15, stackedBuyVsNormal: 0.75, stackedSell: 0, stackedSellVolume: 0, stackedSellVsNormal: 0 });
    expect(res.orderFlow.recorded).toMatchObject({ truncated: false, error: null });
  });

  it("an unreadable CSV warns once, says so, and leaves the other fields", async () => {
    csvDir = tmp();
    mkdirSync(flowFiles(csvDir, NQ).csv, { recursive: true }); // a directory where the file should be
    const warns: string[] = [];
    const res = await barsWithFlow(mk(csvDir, (l) => warns.push(l), barMinutes), NQ, [{ t: iso(T) }], "minute", 5, []);
    expect(res.bars[0].flow).toMatchObject({ complete: true, delta: 10, poc: 100, cvd: null });
    expect(res.orderFlow.sessionNote).toMatch(/CSV could not be read/);
    expect(res.orderFlow.recorded).toMatchObject({ error: expect.any(String) });
    expect(warns.filter((l) => /session minutes/.test(l))).toHaveLength(1);
  });

  it("a CSV read cut at its size bound warns, says so, and reflects it in recorded.truncated", async () => {
    csvDir = tmp();
    const line = "2099-01-01T00:00:00.000Z,1,1\n";
    writeFileSync(flowFiles(csvDir, NQ).csv, line.repeat(Math.ceil((8 * 1024 * 1024 + 4096) / line.length)));
    const warns: string[] = [];
    const res = await barsWithFlow(mk(csvDir, (l) => warns.push(l), barMinutes), NQ, [{ t: iso(T) }], "minute", 5, []);
    expect(res.bars[0].flow).toMatchObject({ complete: true, delta: 10, cvd: null });
    expect(res.orderFlow.sessionNote).toMatch(/size bound/);
    expect(res.orderFlow.recorded).toMatchObject({ truncated: true });
    expect(warns.some((l) => /session minutes/.test(l))).toBe(true);
  });

  it("a session read that throws leaves cvd and rthCvd null and the bars their flow", async () => {
    csvDir = tmp();
    const warns: string[] = [];
    const throwing = (f: number, t: number) => {
      // Only the session read starts before the bars' own window (which reaches RECENT_BARS spans back, volumeVsRecent).
      if (f < T - RECENT_BARS * 5 * MIN) throw new Error("feed gone");
      return barMinutes(f, t);
    };
    const res = await barsWithFlow(mk(csvDir, (l) => warns.push(l), throwing), NQ, [{ t: iso(T) }], "minute", 5, []);
    expect(res.bars[0].flow).toMatchObject({ complete: true, delta: 10, cvd: null, rthCvd: null });
    expect(res.orderFlow.sessionNote).toMatch(/reading the session minutes failed/);
    expect(warns.some((l) => /feed gone/.test(l))).toBe(true);
  });

  it("M4: a truncated JSONL tail does not null cvd when the CSV has the minutes", async () => {
    csvDir = tmp();
    csv(S, T + 30 * MIN);
    // The JSONL ends in a long run of newer lines, so its tail read is cut before it reaches the window.
    const junk = `{"t":"2099-01-01T00:00:00.000Z","bv":1,"sv":1,"complete":true}\n`;
    writeFileSync(flowFiles(csvDir, NQ).jsonl, junk.repeat(Math.ceil((8 * 1024 * 1024 + 4096) / junk.length)));
    // Live has the first and the last bar's minutes only; the 24 minutes between were lost.
    const live = (f: number, t: number) => [...barMinutes(f, t), ...Array.from({ length: 5 }, (_, k) => rec(T + 30 * MIN - 5 * MIN + k * MIN, 3, 1))].filter((r) => r.t >= f && r.t <= t);
    const starts = [T, T + 25 * MIN];
    const res = await barsWithFlow(mk(csvDir, () => {}, live), NQ, starts.map((t) => ({ t: iso(t) })), "minute", 5, []);
    expect(res.orderFlow.recorded).toMatchObject({ truncated: true });
    expect(res.bars[1].flow).toMatchObject({ complete: true, cvd: 2 * (960 + 30), rthCvd: 2 * 60 });
    // Not truncated: the in-window gap stays unknown.
    csvDir = tmp();
    csv(S, T + 30 * MIN);
    writeFileSync(flowFiles(csvDir, NQ).jsonl, ""); // the CSV only
    const res2 = await barsWithFlow(mk(csvDir, () => {}, live), NQ, starts.map((t) => ({ t: iso(t) })), "minute", 5, []);
    expect(res2.bars[1].flow).toMatchObject({ complete: true, cvd: null });
  });
});

describe("the stacked runs' VsNormal after a failed session read", () => {
  const T = Date.UTC(2026, 9, 13, 14, 0); // 09:00 CDT
  const NOW = T + 3600_000;
  // Live has every minute since the session start (3 bought at 100, 1 sold at 99.75 each).
  const live = (f: number, t: number) => {
    const out: MinuteRecord[] = [];
    for (let m = S; m < T + 5 * MIN; m += MIN) out.push(rec(m, 3, 1));
    return out.filter((r) => r.t >= f && r.t <= t);
  };
  const mk = (dir: string): FlowToolDeps => ({
    config: cfg(dir),
    flow: { ensure: async () => {}, records: (_i: string, f: number, t: number) => live(f, t), cachedTick: () => 0.25, warmTick: () => {} } as any,
    now: () => NOW,
    warn: () => {},
  });

  it("is known from live minutes when the CSV reads, and null when the CSV could not be read", async () => {
    const ok = await barsWithFlow(mk(tmp()), NQ, [{ t: iso(T) }], "minute", 5, []);
    // 15 bought in the run at 100 over a 5-minute bar, normal 4 a minute: 15 / 5 / 4 = 0.75.
    expect(ok.bars[0].flow).toMatchObject({ complete: true, stackedBuy: 1, stackedBuyVolume: 15, stackedBuyVsNormal: 0.75 });
    const dir = tmp();
    mkdirSync(flowFiles(dir, NQ).csv, { recursive: true });
    const bad = await barsWithFlow(mk(dir), NQ, [{ t: iso(T) }], "minute", 5, []);
    expect(bad.orderFlow.sessionNote).toMatch(/CSV could not be read/);
    expect(bad.bars[0].flow).toMatchObject({ complete: true, stackedBuyVolume: 15, stackedBuyVsNormal: null, normalMinutes: null });
  });

  it("is null when the CSV read is cut at its size bound, and when the session read throws", async () => {
    const cut = tmp();
    const line = "2099-01-01T00:00:00.000Z,1,1\n";
    writeFileSync(flowFiles(cut, NQ).csv, line.repeat(Math.ceil((8 * 1024 * 1024 + 4096) / line.length)));
    const res = await barsWithFlow(mk(cut), NQ, [{ t: iso(T) }], "minute", 5, []);
    expect(res.orderFlow.sessionNote).toMatch(/size bound/);
    expect(res.bars[0].flow).toMatchObject({ complete: true, stackedBuyVolume: 15, stackedBuyVsNormal: null, normalMinutes: null });
    const throwing: FlowToolDeps = { ...mk(tmp()), flow: { ensure: async () => {}, records: (_i: string, f: number, t: number) => { if (f < T - RECENT_BARS * 5 * MIN) throw new Error("feed gone"); return live(f, t); }, cachedTick: () => 0.25, warmTick: () => {} } as any };
    const thrown = await barsWithFlow(throwing, NQ, [{ t: iso(T) }], "minute", 5, []);
    expect(thrown.orderFlow.sessionNote).toMatch(/reading the session minutes failed/);
    expect(thrown.bars[0].flow).toMatchObject({ complete: true, stackedBuyVolume: 15, stackedBuyVsNormal: null, normalMinutes: null });
  });

  it("uses the minutes live has when it started mid-session (no recorder), and says how many", async () => {
    const late = (f: number, t: number) => live(f, t).filter((r) => r.t >= T - 10 * MIN);
    const res = await barsWithFlow({ ...mk(tmp()), config: cfg(), flow: { ensure: async () => {}, records: (_i: string, f: number, t: number) => late(f, t), cachedTick: () => 0.25, warmTick: () => {} } as any }, NQ, [{ t: iso(T) }], "minute", 5, []);
    // Ten minutes of 4 contracts before the bar: 15 / 5 / 4. cvd stays null (the session start is unknown).
    expect(res.bars[0].flow).toMatchObject({ complete: true, cvd: null, stackedBuyVolume: 15, stackedBuyVsNormal: 0.75, normalMinutes: 10 });
  });
});
