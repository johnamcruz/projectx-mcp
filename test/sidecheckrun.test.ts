import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { SIDE_CHECK_REPORT_MS, SideCheckError, exitCodeOf, sideCheckArgs, sideCheckMain, startSideCheck, summaryLine } from "../src/sidecheckrun.js";
import type { SideReport } from "../src/sidecheck.js";
import { OK, fakeApi, fakeClock, fakeFlowHub } from "./helpers.js";

const NQ = "CON.F.US.ENQ.Z26";
const config = (env: Record<string, string> = {}) => loadConfig({ PROJECTX_USERNAME: "u", PROJECTX_API_KEY: "k", ...env });
const contracts = () => fakeApi({ "/api/Contract/search": () => ({ ...OK, contracts: [{ id: "CON.F.US.ENQ.U26", activeContract: false }, { id: NQ, activeContract: true }] }) });

function harness(env: Record<string, string> = {}, opts: { minutes?: number | null; symbol?: string } = {}) {
  const hub = fakeFlowHub();
  const api = contracts();
  const clock = fakeClock(1_000_000);
  // The wall clock is separate from the monotonic arrival clock.
  const wall = fakeClock(Date.UTC(2026, 10, 30, 15, 0));
  const lines: string[] = [];
  const timers: Array<{ ms: number; fn: () => void; cancelled: boolean }> = [];
  const done: unknown[] = [];
  const run = () =>
    startSideCheck({
      config: config(env),
      client: api,
      hub,
      now: clock.now,
      wallNow: () => wall.t,
      warn: (l) => void lines.push(l),
      timers: {
        every: (ms, fn) => {
          const h = { ms, fn, cancelled: false };
          timers.push(h);
          return h;
        },
        cancel: (h) => void ((h as { cancelled: boolean }).cancelled = true),
      },
      symbol: opts.symbol ?? "ENQ",
      minutes: opts.minutes ?? null,
      onDone: (r) => void done.push(r),
    });
  return { hub, api, clock, wall, lines, timers, done, run };
}

describe("side check run", () => {
  it("refuses to run with trading enabled, before any connection", async () => {
    const h = harness({ PROJECTX_TRADING_ENABLED: "true" });
    await expect(h.run()).rejects.toThrow(SideCheckError);
    await expect(h.run()).rejects.toThrow(/trading off.*PROJECTX_TRADING_ENABLED/);
    expect(h.hub.calls).toEqual([]);
    expect(h.api.calls).toEqual([]);
  });

  it("resolves the active contract and subscribes its quotes and trades only (no depth, no orders)", async () => {
    const h = harness();
    const run = await h.run();
    expect(run.contractId).toBe(NQ);
    expect(h.hub.subscribes()).toEqual([`quotes:${NQ}`, `trades:${NQ}`]);
    expect(h.api.calls.map((c) => c.path)).toEqual(["/api/Contract/search"]);
    run.stop();
  });

  it("fails clearly when the symbol has no active contract", async () => {
    const h = harness({}, { symbol: "ZZZ" });
    await expect(h.run()).rejects.toThrow(/no active contract for ZZZ/);
    expect(h.hub.calls).toEqual([]);
  });

  it("a failed subscribe stops the run and says why", async () => {
    const h = harness();
    h.hub.fail = (kind) => (kind === "trades" ? new Error("hub refused") : null);
    await expect(h.run()).rejects.toThrow(/hub refused/);
    expect(h.timers[0].cancelled).toBe(true);
    expect(h.hub.listeners.size).toBe(0);
  });

  it("scores this contract's pushes on the injected arrival clock, ignores other contracts, logs the quote keys once", async () => {
    const h = harness();
    const run = await h.run();
    h.hub.quote(NQ, { bestBid: 100, bestAsk: 100.25 });
    h.hub.quote("CON.F.US.MES.Z26", { bestBid: 1, bestAsk: 2 });
    h.clock.t += 300;
    h.hub.trade(NQ, [{ price: 100.25, volume: 3, type: 0 }]);
    h.hub.trade("CON.F.US.MES.Z26", [{ price: 2, volume: 9, type: 0 }]);
    h.clock.t += 300;
    const r = run.stop();
    expect(r.quotes).toBe(1);
    expect(r.stable.buy).toMatchObject({ prints: 1, volume: 3, agreePrints: 1 });
    expect(h.lines.filter((l) => l.includes("quote payload keys"))).toEqual(["side check: quote payload keys: bestAsk, bestBid"]);
    expect(h.hub.calls.filter(([op]) => op === "unsubscribe").map(([, k]) => k)).toEqual(["quotes", "trades"]);
    // After stop nothing is scored.
    h.hub.trade(NQ, [{ price: 100.25, volume: 3, type: 0 }]);
    expect(run.check.report().prints).toBe(1);
  });

  it("a dropped connection forgets the quote", async () => {
    const h = harness();
    const run = await h.run();
    h.hub.quote(NQ, { bestBid: 100, bestAsk: 100.25 });
    h.hub.down();
    h.clock.t += 300;
    h.hub.trade(NQ, [{ price: 100, volume: 1, type: 1 }]);
    expect(run.stop().skipped.noQuote).toBe(1);
  });

  it("after a dropped connection it says so and resubscribes on its timer until both feeds are back", async () => {
    const h = harness();
    const run = await h.run();
    h.hub.down();
    expect(h.lines.at(-1)).toMatch(/connection dropped/);
    h.hub.fail = () => new Error("reconnecting");
    h.timers[0].fn();
    expect(h.hub.subscribes()).toHaveLength(4);
    await Promise.resolve();
    await Promise.resolve();
    expect(h.lines.some((l) => /quotes resubscribe failed: reconnecting/.test(l))).toBe(true);
    h.hub.fail = () => null;
    h.timers[0].fn();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.hub.subscribes()).toHaveLength(6);
    // Both confirmed: the timer no longer resubscribes.
    h.timers[0].fn();
    expect(h.hub.subscribes()).toHaveLength(6);
    // The hub restoring them itself (a reconnect) also counts.
    h.hub.down();
    h.hub.resubscribed("quotes", NQ);
    h.hub.resubscribed("trades", NQ);
    h.timers[0].fn();
    expect(h.hub.subscribes()).toHaveLength(6);
    run.stop();
  });

  it("logs a summary on its timer and stops itself after the minutes asked", async () => {
    const h = harness({}, { minutes: 2 });
    const run = await h.run();
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0].ms).toBe(SIDE_CHECK_REPORT_MS);
    h.clock.t += 60_000;
    h.timers[0].fn();
    expect(h.lines.at(-1)).toMatch(/^side check CON\.F\.US\.ENQ\.Z26: NOT_CLEAN/);
    expect(h.done).toEqual([]);
    h.clock.t += 60_000;
    h.timers[0].fn();
    expect(h.done).toHaveLength(1);
    expect(h.timers[0].cancelled).toBe(true);
    // stop() after it finished on its own returns the same final result and does nothing twice.
    expect(run.stop()).toEqual(h.done[0]);
    expect(h.hub.calls.filter(([op]) => op === "unsubscribe")).toHaveLength(2);
  });

  it("by default arrival times come from the monotonic performance.now, not Date.now", async () => {
    const h = harness();
    let mono = 5_000;
    const perf = vi.spyOn(performance, "now").mockImplementation(() => mono);
    try {
      const run = await startSideCheck({ config: config(), client: contracts(), hub: h.hub, warn: () => {}, timers: { every: () => 1, cancel: () => {} }, symbol: "ENQ", minutes: null });
      h.hub.quote(NQ, { bestBid: 100, bestAsk: 100.25 });
      mono += 300;
      h.hub.trade(NQ, [{ price: 100.25, volume: 1, type: 0 }]);
      mono += 300;
      expect(run.stop().stable.buy.prints).toBe(1);
    } finally {
      perf.mockRestore();
    }
  });

  it("orders on the monotonic clock and checks staleness on the wall clock", async () => {
    const h = harness();
    const run = await h.run();
    h.hub.quote(NQ, { bestBid: 100, bestAsk: 100.25 });
    h.clock.t += 300;
    h.hub.trade(NQ, [{ price: 100.25, volume: 1, type: 0, timestamp: new Date(h.wall.t - 100).toISOString() }]);
    h.hub.trade(NQ, [{ price: 100.25, volume: 1, type: 0, timestamp: new Date(h.wall.t - 60_000).toISOString() }]);
    h.clock.t += 300;
    const r = run.stop();
    expect(r.stable.buy.prints).toBe(1);
    expect(r.skipped.stalePrint).toBe(1);
  });

  it("the summary line carries the reasons, the tick-test note and the lag", () => {
    const r = {
      verdict: "NOT_CLEAN", reasons: ["the quote rule reads PASS but the tick test reads reversed: x"], notes: ["the tick test reads reversed (buy 1.0%, sell 2.0% agree) against a PASS on quotes: check", "the all-prints figure is not a verdict"],
      stable: { buy: { prints: 1, volume: 1, agreePrints: 1, agreeVolume: 1, agreeShare: 1 }, sell: { prints: 0, volume: 0, agreePrints: 0, agreeVolume: 0, agreeShare: null } },
      all: { buy: { prints: 1, volume: 1, agreePrints: 1, agreeVolume: 1, agreeShare: 1 }, sell: { prints: 0, volume: 0, agreePrints: 0, agreeVolume: 0, agreeShare: null } },
      tickTest: { buy: { prints: 0, volume: 0, agreePrints: 0, agreeVolume: 0, agreeShare: null }, sell: { prints: 0, volume: 0, agreePrints: 0, agreeVolume: 0, agreeShare: null }, direction: "reversed" },
      skipped: { noQuote: 0, lockedOrCrossed: 0, insideSpread: 0, badItems: 0, stalePrint: 4, staleQuote: 5 },
      lag: { disagreeing: 9, measured: 7, p50Ms: 30, p90Ms: 300, over250: 0.2, lookbackMs: 2000 },
      otherType: { prints: 0, volume: 0, types: {} }, quoteKeys: { first: null, seen: [] }, quotes: 0, prints: 1, settings: {},
    } as unknown as SideReport;
    const line = summaryLine(NQ, r);
    expect(line).toMatch(/reason: the quote rule reads PASS but the tick test reads reversed/);
    expect(line).toMatch(/note: the tick test reads reversed/);
    expect(line).not.toMatch(/all-prints figure/);
    expect(line).toMatch(/lag of disagreeing prints behind the clearing quote p50 30 ms, p90 300 ms, 20\.0% over 250 ms \(7 of 9 disagreeing prints\)/);
    expect(line).toMatch(/stale prints 4, stale quote 5/);
  });

  it("a summary line says the verdict and the per-side figures", async () => {
    const h = harness();
    const run = await h.run();
    const line = summaryLine(NQ, run.check.report());
    expect(line).toContain("NOT_CLEAN");
    expect(line).toMatch(/stable buy 0 prints n\/a agree, sell 0 prints n\/a agree/);
    expect(line).toMatch(/all buy 0 prints/);
    expect(line).toMatch(/tick test unclear/);
    expect(line).toMatch(/other types 0 prints/);
    expect(line).toMatch(/lag of disagreeing prints behind the clearing quote n\/a \(0 of 0 disagreeing prints\)/);
    run.stop();
  });
});

describe("sideCheckArgs", () => {
  it("reads --symbol and --minutes, ENQ (the full-size NQ a micro's flow reads) and no limit by default", () => {
    expect(sideCheckArgs(["--check-sides"])).toEqual({ symbol: "ENQ", minutes: null });
    expect(sideCheckArgs(["--check-sides", "--symbol", "ep", "--minutes", "390"])).toEqual({ symbol: "EP", minutes: 390 });
  });

  it("refuses a bad value", () => {
    expect(() => sideCheckArgs(["--check-sides", "--minutes", "0"])).toThrow(SideCheckError);
    expect(() => sideCheckArgs(["--check-sides", "--minutes", "x"])).toThrow(/--minutes/);
    expect(() => sideCheckArgs(["--check-sides", "--symbol"])).toThrow(/--symbol/);
    expect(() => sideCheckArgs(["--check-sides", "--symbol", "--minutes"])).toThrow(/--symbol/);
    expect(() => sideCheckArgs(["--check-sides", "--minutes="])).toThrow(/--minutes/);
  });

  it("accepts the --name=value form", () => {
    expect(sideCheckArgs(["--check-sides", "--minutes=5", "--symbol=ep"])).toEqual({ symbol: "EP", minutes: 5 });
  });

  it("refuses unknown or misformed arguments and other modes", () => {
    expect(() => sideCheckArgs(["--check-sides", "--minute", "5"])).toThrow(/unknown argument "--minute"/);
    expect(() => sideCheckArgs(["--check-sides", "5"])).toThrow(/unknown argument "5"/);
    expect(() => sideCheckArgs(["--check-sides", "--check-sides=1"])).toThrow(/unknown argument/);
    expect(() => sideCheckArgs(["--check-sides", "--record-flow"])).toThrow(/--check-sides cannot run with --record-flow/);
    expect(() => sideCheckArgs(["--record-flow", "--check-sides"])).toThrow(/--check-sides cannot run with --record-flow/);
    expect(() => sideCheckArgs(["--check-sides", "--http"])).toThrow(/--check-sides cannot run with --http/);
    expect(() => sideCheckArgs(["--check-sides", "--minutes", "5", "--minutes", "6"])).toThrow(/once/);
  });
});

describe("exitCodeOf", () => {
  it("PASS 0, NOT_CLEAN 2, REVERSED 3 (1 is an error or refusal)", () => {
    expect(exitCodeOf("PASS")).toBe(0);
    expect(exitCodeOf("NOT_CLEAN")).toBe(2);
    expect(exitCodeOf("REVERSED")).toBe(3);
  });
});

describe("sideCheckMain", () => {
  function main(argv: string[], env: Record<string, string> = {}, o: { gate?: Promise<void> } = {}) {
    const hub = Object.assign(fakeFlowHub(), { closed: 0, close: async () => void hub.closed++ });
    if (o.gate) hub.gate = o.gate;
    const lines: string[] = [];
    const exits: number[] = [];
    const signals: Array<() => void> = [];
    const order: string[] = [];
    const timers: Array<() => void> = [];
    const clock = fakeClock(0);
    const done = sideCheckMain({
      argv,
      loadConfig: () => config(env),
      connect: () => {
        order.push("connect");
        return { client: contracts(), hub };
      },
      timers: { every: (_ms, fn) => (timers.push(fn), fn), cancel: () => {} },
      warn: (l) => void lines.push(l),
      onSignal: (fn) => {
        order.push("signal");
        signals.push(fn);
      },
      exit: (c) => void exits.push(c),
      now: clock.now,
      wallNow: () => 0,
    });
    return { hub, lines, exits, signals, order, timers, clock, done };
  }
  const flush = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };

  it("registers the signal handlers before it logs in", async () => {
    const m = main(["--check-sides"]);
    await m.done;
    expect(m.order).toEqual(["signal", "connect"]);
  });

  it("a signal mid-run logs the report and exits by its verdict", async () => {
    const m = main(["--check-sides"]);
    await m.done;
    m.signals[0]();
    await flush();
    expect(m.lines.some((l) => l.startsWith("side check report: {"))).toBe(true);
    expect(m.exits).toEqual([2]);
    expect(m.hub.closed).toBe(1);
    // A second signal does nothing more.
    m.signals[0]();
    await flush();
    expect(m.exits).toEqual([2]);
  });

  it("a signal while it is still starting ends cleanly with no verdict, and the late start is stopped", async () => {
    let open!: () => void;
    const m = main(["--check-sides"], {}, { gate: new Promise<void>((r) => (open = r)) });
    await flush();
    m.signals[0]();
    await flush();
    expect(m.exits).toEqual([2]);
    expect(m.lines).toContain("side check: stopped before it started; no result");
    open();
    await m.done;
    expect(m.hub.listeners.size).toBe(0);
    expect(m.exits).toEqual([2]);
  });

  it("stops itself after --minutes with the verdict's exit code", async () => {
    const m = main(["--check-sides", "--minutes=1"]);
    await m.done;
    m.timers[0]();
    await flush();
    expect(m.exits).toEqual([]);
    m.clock.t += 60_000;
    m.timers[0]();
    await flush();
    expect(m.exits).toEqual([2]);
  });

  it("a refusal or a bad argument exits 1 with the reason, before any login", async () => {
    const t = main(["--check-sides"], { PROJECTX_TRADING_ENABLED: "true" });
    await t.done;
    expect(t.exits).toEqual([1]);
    expect(t.lines.at(-1)).toMatch(/trading off/);
    expect(t.hub.calls).toEqual([]);
    const a = main(["--check-sides", "--minutes=x"]);
    await a.done;
    expect(a.exits).toEqual([1]);
    expect(a.order).toEqual([]);
  });
});
