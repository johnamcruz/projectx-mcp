import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { SIDE_CHECK_REPORT_MS, SideCheckError, sideCheckArgs, startSideCheck, summaryLine } from "../src/sidecheckrun.js";
import { OK, fakeApi, fakeClock, fakeFlowHub } from "./helpers.js";

const NQ = "CON.F.US.ENQ.Z26";
const config = (env: Record<string, string> = {}) => loadConfig({ PROJECTX_USERNAME: "u", PROJECTX_API_KEY: "k", ...env });
const contracts = () => fakeApi({ "/api/Contract/search": () => ({ ...OK, contracts: [{ id: "CON.F.US.ENQ.U26", activeContract: false }, { id: NQ, activeContract: true }] }) });

function harness(env: Record<string, string> = {}, opts: { minutes?: number | null; symbol?: string } = {}) {
  const hub = fakeFlowHub();
  const api = contracts();
  const clock = fakeClock(1_000_000);
  const lines: string[] = [];
  const timers: Array<{ ms: number; fn: () => void; cancelled: boolean }> = [];
  const done: unknown[] = [];
  const run = () =>
    startSideCheck({
      config: config(env),
      client: api,
      hub,
      now: clock.now,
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
  return { hub, api, clock, lines, timers, done, run };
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

  it("a summary line says the verdict and the per-side figures", async () => {
    const h = harness();
    const run = await h.run();
    const line = summaryLine(NQ, run.check.report());
    expect(line).toContain("NOT_CLEAN");
    expect(line).toMatch(/stable buy 0 prints n\/a agree, sell 0 prints n\/a agree/);
    expect(line).toMatch(/all buy 0 prints/);
    expect(line).toMatch(/tick test unclear/);
    expect(line).toMatch(/other types 0 prints/);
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
  });
});
