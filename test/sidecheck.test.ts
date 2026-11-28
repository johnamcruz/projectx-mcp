import { describe, expect, it } from "vitest";
import { SIDE_CHECK, SideCheck, type SideReport } from "../src/sidecheck.js";

/** A stream on one arrival clock: quotes (partial pushes) and GatewayTrade payloads in the hub's own form. */
function stream() {
  const keys: string[][] = [];
  const sc = new SideCheck({ onQuoteKeys: (k) => void keys.push(k) });
  let t = 1_000_000;
  const s = {
    sc,
    keys,
    get t() {
      return t;
    },
    wait(ms: number) {
      t += ms;
      return s;
    },
    quote(data: Record<string, unknown>) {
      sc.quote(t, data);
      return s;
    },
    trade(price: number, type: unknown, volume = 1, exchangeAgoMs = 0) {
      sc.trade(t, [{ symbolId: "F.US.ENQ", price, volume, type, timestamp: new Date(t - exchangeAgoMs).toISOString() }], t);
      return s;
    },
    /** The result at the stream's clock (the caller passes its own now, as the CLI does). */
    report: (endAt?: number) => sc.report(endAt ?? t),
  };
  return s;
}

/**
 * One quote at 100 / 100.25, then `n` prints per side, each 300 ms after the last event (so every print is on a
 * stable quote): buys (type 0) at the ask and sells (type 1) at the bid, except the `wrong` share of each side,
 * which prints on the other side of the quote. A last-price push before each print keeps the quote feed live
 * without changing the bid or ask.
 */
function steady(n: number, wrongBuy = 0, wrongSell = 0, volume = 1) {
  const s = stream().quote({ bestBid: 100, bestAsk: 100.25, lastPrice: 100 });
  for (let i = 0; i < n; i++) {
    s.wait(300).quote({ lastPrice: 100 }).trade(i < wrongBuy ? 100 : 100.25, 0, volume);
    s.wait(300).quote({ lastPrice: 100 }).trade(i < wrongSell ? 100.25 : 100, 1, volume);
  }
  return s.wait(300);
}

const verdict = (r: SideReport) => r.verdict;

describe("SideCheck: the quote rule", () => {
  it("a correct mapping on stable quotes passes", () => {
    const r = steady(SIDE_CHECK.MIN_PRINTS_PER_SIDE, 0, 0, 2).report();
    expect(r.verdict).toBe("PASS");
    expect(r.stable.buy).toEqual({ prints: 2000, volume: 4000, agreePrints: 2000, agreeVolume: 4000, agreeShare: 1 });
    expect(r.stable.sell).toEqual({ prints: 2000, volume: 4000, agreePrints: 2000, agreeVolume: 4000, agreeShare: 1 });
    expect(r.all.buy.prints).toBe(2000);
    expect(r.reasons).toEqual([]);
  });

  it("a reversed mapping is REVERSED", () => {
    const r = steady(2000, 2000, 2000).report();
    expect(r.verdict).toBe("REVERSED");
    expect(r.stable.buy.agreeShare).toBe(0);
    expect(r.stable.sell.agreeShare).toBe(0);
  });

  it("a noisy flag is NOT_CLEAN, and one side right with the other wrong is NOT_CLEAN", () => {
    expect(verdict(steady(2000, 600, 600).report())).toBe("NOT_CLEAN");
    const mixed = steady(2000, 0, 2000).report();
    expect(mixed.verdict).toBe("NOT_CLEAN");
    expect(mixed.reasons.join(" ")).toMatch(/buy 100\.0% .*sell 0\.0%/);
  });

  it("needs at least 2,000 counted stable prints on each side", () => {
    const few = steady(1999).report();
    expect(few.verdict).toBe("NOT_CLEAN");
    expect(few.reasons.join(" ")).toMatch(/too few stable prints: buy 1999, sell 1999 \(need 2000 each\)/);
    // Lots of buys do not make up for too few sells.
    const s = steady(1999);
    for (let i = 0; i < 5000; i++) s.wait(300).trade(100.25, 0);
    expect(s.wait(300).report().verdict).toBe("NOT_CLEAN");
    expect(steady(2000).report().verdict).toBe("PASS");
  });

  it("the 95% and 5% bounds, on counted volume", () => {
    // 100 of 2000 wrong = 95.0% agreeing: a pass.
    expect(verdict(steady(2000, 100, 100).report())).toBe("PASS");
    expect(verdict(steady(2000, 101, 0).report())).toBe("NOT_CLEAN");
    // 100 of 2000 right = 5.0%: not reversed; 99 right = 4.95%: reversed.
    expect(verdict(steady(2000, 1900, 1900).report())).toBe("NOT_CLEAN");
    expect(verdict(steady(2000, 1901, 1901).report())).toBe("REVERSED");
  });

  it("weighs by volume, not by print count", () => {
    const s = steady(2000);
    // 2,000 one-lots right and one 200-lot wrong on each side: 2000 / 2200 = 90.9% by volume.
    s.trade(100, 0, 200).wait(300).trade(100.25, 1, 200).wait(300);
    const r = s.report();
    expect(r.stable.buy.agreePrints / r.stable.buy.prints).toBeGreaterThan(0.99);
    expect(r.stable.buy.agreeShare).toBeCloseTo(2000 / 2200, 10);
    expect(r.verdict).toBe("NOT_CLEAN");
  });

  it("a buy beyond the ask and a sell beyond the bid agree; the other way they disagree", () => {
    const r = stream().quote({ bestBid: 100, bestAsk: 100.25 }).wait(300).trade(100.5, 0).wait(300).trade(99.75, 1).wait(300).trade(99.75, 0).wait(300).trade(100.5, 1).wait(300).report();
    expect(r.stable.buy).toMatchObject({ prints: 2, agreePrints: 1 });
    expect(r.stable.sell).toMatchObject({ prints: 2, agreePrints: 1 });
  });

  it("skips prints before both sides are known, on a locked or crossed quote, and inside the spread", () => {
    const s = stream().trade(100, 0).quote({ bestBid: 100 }).wait(300).trade(100, 1);
    s.quote({ bestAsk: 100 }).wait(300).trade(100, 0); // locked
    s.quote({ bestAsk: 99.75 }).wait(300).trade(100, 1); // crossed
    s.quote({ bestAsk: 100.5 }).wait(300).trade(100.25, 0); // inside 100 / 100.5
    const r = s.wait(300).report();
    expect(r.skipped).toMatchObject({ noQuote: 2, lockedOrCrossed: 2, insideSpread: 1 });
    expect(r.all.buy.prints + r.all.sell.prints).toBe(0);
  });

  it("counts prints whose type is neither 0 nor 1, by type, outside both sides", () => {
    const r = steady(3).trade(100.25, 2, 5).trade(100, undefined, 3).trade(100, "0", 1).wait(300).report();
    expect(r.otherType).toEqual({ prints: 3, volume: 9, types: { "2": 1, none: 1, '"0"': 1 } });
    expect(r.all.buy.prints).toBe(3);
    expect(r.all.sell.prints).toBe(3);
  });

  it("skips unusable items and reads an array or a single item", () => {
    const s = stream().quote({ bestBid: 100, bestAsk: 100.25 }).wait(300);
    s.sc.trade(s.t, [{ price: 100.25, volume: 1, type: 0 }, { price: "x", volume: 1, type: 0 }, { price: 100, volume: 0, type: 1 }, null, 7]);
    s.sc.trade(s.t, { price: 100, volume: 2, type: 1 });
    const r = s.wait(300).report();
    expect(r.skipped.badItems).toBe(4);
    expect(r.all.buy.prints).toBe(1);
    expect(r.all.sell).toMatchObject({ prints: 1, volume: 2 });
    expect(r.prints).toBe(2);
  });
});

describe("SideCheck: stable quotes and arrival order", () => {
  it("a fast market fails on all prints but passes on the stable subset", () => {
    // Every 3rd buy clears the offer and its quote arrives first: the print then sits at the new bid.
    const s = stream().quote({ bestBid: 100, bestAsk: 100.25 });
    let bid = 100;
    for (let i = 0; i < 3000; i++) {
      s.wait(300).trade(bid + 0.25, 0).wait(300).trade(bid, 1);
      if (i % 3 === 0) {
        bid += 0.25;
        s.wait(300).quote({ bestBid: bid, bestAsk: bid + 0.25 }).wait(5).trade(bid, 0).wait(5).quote({ bestBid: bid + 0.25, bestAsk: bid + 0.5 });
        bid += 0.25;
        s.wait(5).trade(bid, 1);
      }
    }
    const r = s.wait(300).report();
    expect(r.verdict).toBe("PASS");
    expect(r.stable.buy.agreeShare).toBe(1);
    expect(r.all.buy.agreeShare!).toBeLessThan(0.95);
    expect(r.all.buy.prints).toBeGreaterThan(r.stable.buy.prints);
  });

  it("a bid or ask change within 250 ms before or after a print takes it out of the stable subset", () => {
    const at = (before: number, after: number) => {
      const s = stream().quote({ bestBid: 100, bestAsk: 100.25 }).wait(before).trade(100.25, 0).wait(after).quote({ bestAsk: 100.5 }).wait(1000);
      return s.report().stable.buy.prints;
    };
    expect(at(251, 251)).toBe(1);
    expect(at(250, 251)).toBe(0);
    expect(at(251, 250)).toBe(0);
    expect(at(0, 251)).toBe(0);
    expect(at(251, 0)).toBe(0); // a change arriving right after, at the same ms
  });

  it("only a bid or ask change counts: last price, volume or a repeated value does not", () => {
    const s = stream().quote({ bestBid: 100, bestAsk: 100.25 }).wait(300).trade(100.25, 0);
    s.wait(10).quote({ lastPrice: 100.25, volume: 5000 }).wait(10).quote({ bestBid: 100 }).wait(10).quote({ bestBid: 100, bestAsk: 100.25 });
    expect(s.wait(1000).report().stable.buy.prints).toBe(1);
  });

  it("merges partial quote pushes onto the last full quote", () => {
    const s = stream().quote({ bestBid: 100, bestAsk: 100.25 }).wait(300).quote({ bestAsk: 100.5 }).wait(300).trade(100, 1).wait(300).quote({ lastPrice: 1 }).wait(300).trade(100.5, 0);
    const r = s.wait(300).report();
    expect(r.stable.sell).toMatchObject({ prints: 1, agreePrints: 1 });
    expect(r.stable.buy).toMatchObject({ prints: 1, agreePrints: 1 });
    expect(r.skipped.insideSpread).toBe(0);
  });

  it("a print still inside its 250 ms after-window at the end is not stable", () => {
    const s = stream().quote({ bestBid: 100, bestAsk: 100.25 }).wait(300).trade(100.25, 0);
    expect(s.report().stable.buy.prints).toBe(0);
    expect(s.report().all.buy.prints).toBe(1);
    expect(s.report(s.t + 250).stable.buy.prints).toBe(0);
    expect(s.report(s.t + 251).stable.buy.prints).toBe(1);
    // report() changes nothing: a later quote change still takes it out.
    s.wait(100).quote({ bestBid: 99.75 });
    expect(s.wait(1000).report().stable.buy.prints).toBe(0);
  });

  it("a dropped connection forgets the quote and leaves pending prints out of the stable subset", () => {
    const s = stream().quote({ bestBid: 100, bestAsk: 100.25 }).wait(300).trade(100.25, 0).wait(10);
    s.sc.down(s.t);
    s.wait(300).trade(100, 1);
    const r = s.wait(1000).report();
    expect(r.all.buy.prints).toBe(1);
    expect(r.stable.buy.prints).toBe(0);
    expect(r.skipped.noQuote).toBe(1);
  });
});

describe("SideCheck: the tick test and the quote keys", () => {
  it("reads sides from trades alone: an uptick is a buy, a downtick a sell, a zero tick keeps the last direction", () => {
    const s = stream().trade(100, 0).trade(100.25, 0).trade(100.25, 0).trade(100, 1).trade(100, 1).trade(100.25, 1).trade(100, 0);
    const r = s.report();
    expect(r.tickTest.buy).toMatchObject({ prints: 3, agreePrints: 2 });
    expect(r.tickTest.sell).toMatchObject({ prints: 3, agreePrints: 2 });
    expect(r.tickTest.direction).toBe("matches");
  });

  it("a reversed mapping reads reversed on the tick test too; a tick test against a PASS downgrades it to NOT_CLEAN", () => {
    const rev = stream();
    for (let i = 0; i < 50; i++) rev.trade(100.25, 1).trade(100, 0);
    expect(rev.report().tickTest.direction).toBe("reversed");
    // Quotes say PASS, ticks say reversed: the verdict stays the quote rule's, with a note.
    // The extra prints sit inside a wide spread: the quote rule skips them, the tick test reads them.
    const s = steady(2000).quote({ bestBid: 99, bestAsk: 101 });
    for (let i = 0; i < 20000; i++) s.trade(100 + (i % 2) * 0.25, i % 2);
    const r = s.wait(300).report();
    expect(r.tickTest.direction).toBe("reversed");
    expect(r.stable.buy.agreeShare).toBe(1);
    expect(r.verdict).toBe("NOT_CLEAN");
    expect(r.reasons.join(" ")).toMatch(/the quote rule reads PASS but the tick test reads reversed/);
    expect(r.notes.join(" ")).toMatch(/tick test reads reversed/);
  });

  it("quotes say REVERSED while ticks say the mapping matches: NOT_CLEAN too", () => {
    const s = steady(2000, 2000, 2000).quote({ bestBid: 99, bestAsk: 101 });
    for (let i = 0; i < 20000; i++) s.trade(100 + (i % 2) * 0.25, 1 - (i % 2));
    const r = s.wait(300).report();
    expect(r.verdict).toBe("NOT_CLEAN");
    expect(r.tickTest.direction).toBe("matches");
    expect(r.reasons.join(" ")).toMatch(/the quote rule reads REVERSED but the tick test reads matches/);
    expect(r.notes.join(" ")).toMatch(/tick test reads matches .* against a REVERSED on quotes/);
    // No contradiction, no note.
    expect(steady(2000).report().notes.join(" ")).not.toMatch(/tick test/);
  });

  it("an unclear tick test is unclear, and an unclear tick test also keeps a PASS from being reported", () => {
    const s = stream();
    for (let i = 0; i < 50; i++) s.trade(100.25, 0).trade(100, 0).trade(100.25, 1).trade(100, 1);
    expect(s.report().tickTest.direction).toBe("unclear");
    const p = steady(2000).quote({ bestBid: 99, bestAsk: 101 });
    // Upticks of another type, then downticks alternating buy and sell: buys read reversed, sells match.
    for (let i = 0; i < 20000; i++) p.trade(i % 2 === 0 ? 100.25 : 100, i % 2 === 0 ? 2 : Math.floor(i / 2) % 2);
    const r = p.wait(300).report();
    expect(r.tickTest.direction).toBe("unclear");
    expect(r.verdict).toBe("NOT_CLEAN");
    expect(r.reasons.join(" ")).toMatch(/the quote rule reads PASS but the tick test reads unclear/);
  });

  it("a down() resets the tick state: the first print after it has no direction", () => {
    const s = stream().trade(100, 0);
    s.sc.down(s.t);
    s.trade(100.25, 0);
    expect(s.report().tickTest.buy.prints).toBe(0);
  });

  it("the tick test reads the price of a print of any type", () => {
    const r = stream().trade(100, 2).trade(100.25, 0).report();
    expect(r.tickTest.buy).toMatchObject({ prints: 1, agreePrints: 1 });
  });

  it("logs the quote payload's keys once and reports every key seen", () => {
    const s = stream().quote({ bestBid: 1, bestAsk: 2, symbol: "x" }).quote({ bestBid: 1, bidSize: 3 }).quote({ lastPrice: 2 });
    expect(s.keys).toEqual([["bestAsk", "bestBid", "symbol"]]);
    expect(s.report().quoteKeys).toEqual({ first: ["bestAsk", "bestBid", "symbol"], seen: ["bestAsk", "bestBid", "bidSize", "lastPrice", "symbol"] });
    expect(s.report().quotes).toBe(3);
  });

  it("never throws on a bad quote or trade payload", () => {
    const s = stream();
    expect(() => {
      s.sc.quote(s.t, null);
      s.sc.quote(s.t, [1, 2]);
      s.sc.quote(s.t, { bestBid: "x", bestAsk: Infinity });
      s.sc.trade(s.t, undefined);
      s.sc.trade(s.t, "x");
    }).not.toThrow();
    expect(s.report().quotes).toBe(1);
    expect(s.report().skipped.badItems).toBe(2);
  });
});

/**
 * A trade stream that lags the quotes: each print clears its level, the moved quote arrives first and the trade
 * 300 ms later (past the 250 ms window), then the next quote 300 ms after that. An up leg of buys, then a down leg of
 * sells; with `reversed` the types are swapped.
 */
function lagged(n: number, reversed: boolean) {
  const s = stream().quote({ bestBid: 100, bestAsk: 100.25 });
  let bid = 100;
  for (let i = 0; i < n; i++) {
    const a = bid + 0.25;
    s.wait(300).quote({ bestBid: a, bestAsk: a + 0.25 }).wait(300).trade(a, reversed ? 1 : 0);
    bid = a;
  }
  for (let i = 0; i < n; i++) {
    const b = bid;
    s.wait(300).quote({ bestBid: b - 0.25, bestAsk: b }).wait(300).trade(b, reversed ? 0 : 1);
    bid = b - 0.25;
  }
  return s.wait(300);
}

describe("SideCheck: a trade stream lagging the quotes", () => {
  it("a lagged correct mapping is NOT_CLEAN, never REVERSED", () => {
    const r = lagged(2500, false).report();
    expect(r.stable.buy.agreeShare).toBe(0);
    expect(r.stable.sell.agreeShare).toBe(0);
    expect(r.tickTest.direction).toBe("matches");
    expect(r.verdict).toBe("NOT_CLEAN");
    expect(r.reasons.join(" ")).toMatch(/the quote rule reads REVERSED but the tick test reads matches/);
  });

  it("a lagged reversed mapping is NOT_CLEAN, never PASS", () => {
    const r = lagged(2500, true).report();
    expect(r.stable.buy.agreeShare).toBe(1);
    expect(r.tickTest.direction).toBe("reversed");
    expect(r.verdict).toBe("NOT_CLEAN");
    expect(r.reasons.join(" ")).toMatch(/the quote rule reads PASS but the tick test reads reversed/);
  });

  it("measures how far prints arrive behind the quote change that cleared their price", () => {
    const r = lagged(100, false).report();
    expect(r.lag.measured).toBe(200);
    expect(r.lag.p50Ms).toBe(300);
    expect(r.lag.p90Ms).toBe(300);
    expect(r.lag.over250).toBe(1);
    // Prints that arrive before their quote change (or clear nothing) have no preceding change at their price.
    const clean = steady(100).report();
    expect(clean.lag).toEqual({ disagreeing: 0, measured: 0, p50Ms: null, p90Ms: null, over250: null, lookbackMs: 2000 });
  });

  it("a stream with no lag and a flickering quote measures no lag: only disagreeing prints are measured", () => {
    // Every trade arrives before the quote change it causes; the bid and ask flicker a tick away and back.
    const s = stream().quote({ bestBid: 100, bestAsk: 100.25 });
    for (let i = 0; i < 3000; i++) {
      // The change follows its trade (here past the 250 ms window, so the print also counts as stable).
      s.wait(300).trade(100.25, 0).wait(300).quote({ bestAsk: 100.5 }).wait(300).quote({ bestAsk: 100.25 });
      s.wait(300).trade(100, 1).wait(300).quote({ bestBid: 99.75 }).wait(300).quote({ bestBid: 100 });
    }
    const r = s.wait(300).report();
    expect(r.verdict).toBe("PASS");
    expect(r.lag).toMatchObject({ disagreeing: 0, measured: 0, p50Ms: null });
  });

  it("the lag measures disagreeing prints only, against the latest change that moved a side off their price", () => {
    // An agreeing buy at a price vacated 300 ms earlier is not measured; a disagreeing one is, from the latest vacate.
    const s = stream().quote({ bestBid: 100, bestAsk: 100.25 }).wait(100).quote({ bestAsk: 100.5 }).wait(100).quote({ bestAsk: 100.25 });
    s.wait(300).trade(100.25, 0);
    expect(s.report().lag).toMatchObject({ disagreeing: 0, measured: 0 });
    s.wait(50).quote({ bestBid: 100.25, bestAsk: 100.5 }).wait(40).trade(100.25, 0);
    expect(s.report().lag).toMatchObject({ disagreeing: 1, measured: 1, p50Ms: 40 });
  });

  it("the lag percentiles come from the measured delays", () => {
    const s = stream().quote({ bestBid: 100, bestAsk: 100.25 });
    let ask = 100.25;
    for (const d of [10, 20, 30, 40, 50, 60, 70, 80, 90, 1000]) {
      s.wait(3000).quote({ bestBid: ask, bestAsk: ask + 0.25 }).wait(d).trade(ask, 0);
      ask += 0.25;
    }
    // A print at a price no quote change moved off is not counted.
    s.wait(3000).quote({ bestBid: ask, bestAsk: ask + 0.25 }).wait(10).trade(ask + 5, 1);
    ask += 0.25;
    // A change more than the look-back before the print is not counted.
    s.wait(3000).quote({ bestBid: ask, bestAsk: ask + 0.25 }).wait(2001).trade(ask, 0);
    const r = s.report();
    expect(r.lag.disagreeing).toBe(12);
    expect(r.lag.measured).toBe(10);
    expect(r.lag.p50Ms).toBe(50);
    expect(r.lag.p90Ms).toBe(90);
    expect(r.lag.over250).toBeCloseTo(0.1, 10);
  });
});

describe("SideCheck: stale prints and a stale quote feed", () => {
  it("skips a print whose exchange time is more than STALE_PRINT_MS older than its arrival (a replayed print)", () => {
    const s = stream().quote({ bestBid: 100, bestAsk: 100.25 }).wait(300);
    s.trade(100.25, 0, 1, SIDE_CHECK.STALE_PRINT_MS + 1).trade(100.25, 0, 1, SIDE_CHECK.STALE_PRINT_MS);
    const r = s.wait(300).report();
    expect(r.skipped.stalePrint).toBe(1);
    expect(r.all.buy.prints).toBe(1);
    expect(r.prints).toBe(2);
    // A stale print does not move the tick test either.
    const t = stream().trade(100, 0).trade(100.25, 0, 1, 60_000).trade(100.5, 0);
    expect(t.report().tickTest.buy.prints).toBe(1);
  });

  it("without a wall clock or a readable exchange time, a print is scored on arrival alone", () => {
    const s = stream().quote({ bestBid: 100, bestAsk: 100.25 }).wait(300);
    s.sc.trade(s.t, [{ price: 100.25, volume: 1, type: 0, timestamp: "2020-01-01T00:00:00Z" }]);
    s.sc.trade(s.t, [{ price: 100.25, volume: 1, type: 0, timestamp: "garbage" }], s.t);
    s.sc.trade(s.t, [{ price: 100.25, volume: 1, type: 0, timestamp: s.t - 60_000 }], s.t);
    const r = s.wait(300).report();
    expect(r.all.buy.prints).toBe(2);
    expect(r.skipped.stalePrint).toBe(1);
  });

  it("skips the quote rule while no quote message has arrived for STALE_QUOTE_MS, and says so", () => {
    const s = stream().quote({ bestBid: 100, bestAsk: 100.25 }).wait(SIDE_CHECK.STALE_QUOTE_MS).trade(100.25, 0);
    s.wait(1).trade(100.25, 0);
    const r = s.wait(300).report();
    expect(r.all.buy.prints).toBe(1);
    expect(r.skipped.staleQuote).toBe(1);
    expect(r.notes.join(" ")).toMatch(/quote feed was silent/);
    expect(steady(10).report().notes.join(" ")).not.toMatch(/quote feed was silent/);
  });
});
