import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BAR_FIELDS_VECTOR_SCHEMA, barFields, loadConfig, publicConfig } from "../src/config.js";
import { setup } from "./helpers.js";

/**
 * get_server_config's barFields: the server's own words for the bar fields a reader needs. The rules below are the
 * harness's broker MCP interface rules (its barFieldProblems), ported, plus its print limits (250 characters; the entry limit is raised from 6 to 10, then to 11 for the order-flow reads, to 16 for the stacked runs' volume and its baseline, and to 23 for the stack zone, the runs' smallest ratios and the
 * volume against the recent bars: the harness prints prompt.brokerFieldsShown entries, 11 as shipped, so it must raise that to 23 to print the last twelve).
 */
const PATH = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*$/;
const DIGITS = /^[0-6]$/;
const MEANING_MAX = 250;
const ENTRIES_MAX = 23;
function barFieldProblems(v: unknown): string[] {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return ["barFields is not an object"];
  const out: string[] = [];
  const entries = Object.entries(v as Record<string, any>);
  if (entries.length > ENTRIES_MAX) out.push(`more than ${ENTRIES_MAX} entries`);
  for (const [path, e] of entries) {
    if (!PATH.test(path)) out.push(`${JSON.stringify(path)} is not a dotted path`);
    else if (e === null || typeof e !== "object" || Array.isArray(e)) out.push(`${path}: not an object`);
    else if (typeof e.meaning !== "string" || !e.meaning.trim() || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(e.meaning)) out.push(`${path}: meaning is not a non-empty one-line string`);
    else if (e.meaning.length > MEANING_MAX) out.push(`${path}: meaning is over ${MEANING_MAX} characters`);
    else if (e.per !== undefined && (typeof e.per !== "string" || !PATH.test(e.per))) out.push(`${path}: per is not a dotted path`);
    else if (e.digits !== undefined && (!Number.isInteger(e.digits) || !DIGITS.test(String(e.digits)))) out.push(`${path}: digits is not a whole number 0 to 6`);
    else if (e.per !== undefined && e.digits === undefined) out.push(`${path}: a field with per states its digits`);
  }
  return out;
}

/** The owner-approved words, verbatim, at a given threshold. */
const designed = (n: number | string) => ({
  "flow.ofiTrade": { digits: 2, meaning: "Buyer-initiated minus seller-initiated traded volume over their sum for this bar, -1 to 1: positive = buyers traded more, near 0 = about even. Null when the bar is not complete or had no trades. A micro's bar shows its full-size contract's trades." },
  "flow.ofiQuote": { meaning: "Net change in best bid and ask queue sizes over this bar, in contracts: positive = more buy-side pressure at the inside quote, negative = more sell-side. Quotes, not trades. Null when the bar is incomplete or a minute had no valid book." },
  "flow.complete": { meaning: "True when every minute of the bar is complete in this server's data (the 17:00 CT opening auction print has no buyer or seller side: volume only, not a gap); when false, the bar's other flow values are null and say nothing." },
  "flow.largeBuy": { per: "flow.volume", digits: 3, meaning: `Share (0 to 1) of the bar's traded volume in buyer-initiated prints of at least ${n} contracts each. Null when the bar is not complete or had no trades.` },
  "flow.largeSell": { per: "flow.volume", digits: 3, meaning: `Share (0 to 1) of the bar's traded volume in seller-initiated prints of at least ${n} contracts each. Null when the bar is not complete or had no trades.` },
  "flow.delta": { meaning: "Buyer-initiated minus seller-initiated traded volume in this bar, in contracts: positive = buyers were the aggressors, negative = sellers. Null when the bar is not complete." },
  "flow.cvd": { meaning: "Buyer- minus seller-initiated volume from the session start (17:00 CT) to this bar's close: sign = net aggressor side since the start, direction over recent bars = side aggressing lately. Null if any minute since the start is incomplete." },
  "flow.rthCvd": { meaning: "Same sum from 08:30 CT, the regular session open, to this bar's close; given only for bars within 08:30-15:00 CT (exchange time): null for a bar ending at or before 08:30 or after 15:00, or when any minute since 08:30 is incomplete." },
  "flow.poc": { meaning: "Price with the most traded volume in this bar (ties go to the price nearest the bar's vwap, then the lower). Null when the bar is not complete or its per-price volume is unavailable." },
  "flow.stackedBuy": { meaning: "Longest run of consecutive price levels in this bar where buy aggression is at least 3x the sell aggression one tick below (buyers pressing); 0 = none. Prices in stackedBuyLow/High. Null when unavailable." },
  "flow.stackedSell": { meaning: "Longest run of consecutive price levels in this bar where sell aggression is at least 3x the buy aggression one tick above (sellers pressing); 0 = none. Prices in stackedSellLow/High. Null when unavailable." },
  "flow.stackedBuyVolume": { meaning: "Contracts bought by aggressive buyers (lifting the offer) across the price levels of this bar's stackedBuy run: the run's absolute size. 0 when there is no run. Null when stackedBuy is null. A micro's bar counts its full-size contract's." },
  "flow.stackedBuyVsNormal": { meaning: "stackedBuyVolume per bar minute over the session's median volume per minute before the bar (2 decimals): 1 = a normal minute. Null under 5 baseline minutes, for a bar spanning 17:00 CT, past the 4-day reach, or after a failed or cut session read." },
  "flow.stackedSellVolume": { meaning: "Contracts sold by aggressive sellers (hitting the bid) across the price levels of this bar's stackedSell run: the run's absolute size. 0 when there is no run. Null when stackedSell is null. A micro's bar counts its full-size contract's." },
  "flow.stackedSellVsNormal": { meaning: "stackedSellVolume per bar minute over the session's median volume per minute before the bar (2 decimals): 1 = a normal minute. Null under 5 baseline minutes, for a bar spanning 17:00 CT, past the 4-day reach, or after a failed or cut session read." },
  "flow.normalMinutes": { meaning: "Minutes the VsNormal median is of: complete minutes with trades this session before the bar. Compare with the minutes since 17:00 CT: far fewer = a partial sample (e.g. a feed that started late). 0 = none yet; null = no baseline." },
  "flow.stackedBuyLow": { meaning: "Lowest price of this bar's stackedBuy run; stackedBuyLow to stackedBuyHigh is the run's price zone (every level in it buyers pressing). Null when stackedBuy is 0 or null." },
  "flow.stackedBuyHigh": { meaning: "Highest price of this bar's stackedBuy run; stackedBuyLow to stackedBuyHigh is the run's price zone (every level in it buyers pressing). Null when stackedBuy is 0 or null." },
  "flow.stackedSellLow": { meaning: "Lowest price of this bar's stackedSell run; stackedSellLow to stackedSellHigh is the run's price zone (every level in it sellers pressing). Null when stackedSell is 0 or null." },
  "flow.stackedSellHigh": { meaning: "Highest price of this bar's stackedSell run; stackedSellLow to stackedSellHigh is the run's price zone (every level in it sellers pressing). Null when stackedSell is 0 or null." },
  "flow.stackedBuyMinRatio": { meaning: "Smallest ratio across the stackedBuy run's levels of buy aggression to the sell aggression one tick below, rounded down to 2 decimals: 4 = every level at least 4:1. Null when stackedBuy is 0 or null; a level with no sell below is never in a run." },
  "flow.stackedSellMinRatio": { meaning: "Smallest ratio across the stackedSell run's levels of sell aggression to the buy aggression one tick above, rounded down to 2 decimals: 4 = every level at least 4:1. Null when stackedSell is 0 or null; a level with no buy above is never in a run." },
  "flow.volumeVsRecent": { meaning: "This bar's flow.volume over the mean volume of the 10 same-size bar spans before it, rounded down to 2 decimals: 1.5 = 150%. Null unless all 10 are complete and in this bar's session (from 17:00 CT). A micro's bar counts its full-size contract's." },
});

const config = (env: Record<string, string> = {}) => loadConfig({ PROJECTX_USERNAME: "u", PROJECTX_API_KEY: "k", ...env });
const at = (obj: unknown, path: string): unknown => path.split(".").reduce<any>((o, k) => (o !== null && typeof o === "object" && k in o ? o[k] : undefined), obj);

describe("barFields", () => {
  it("are the design's twenty-three entries, word for word, at the default threshold 10", () => {
    expect(barFields(10)).toEqual(designed(10));
    expect(publicConfig(config()).barFields).toEqual(designed(10));
    // The lengths the review measured with the threshold at 10.
    expect(Object.values(barFields(10)).map((e) => e.meaning.length)).toEqual([173, 237, 232, 204, 206, 182, 247, 236, 150, 151, 223, 237, 246, 236, 247, 229, 170, 171, 175, 176, 245, 246, 246]);
  });

  it("are in the order the harness prints them, most important first", async () => {
    const ORDER = ["flow.delta", "flow.cvd", "flow.rthCvd", "flow.stackedBuy", "flow.stackedSell", "flow.poc", "flow.ofiTrade", "flow.ofiQuote", "flow.largeBuy", "flow.largeSell", "flow.complete",
      // After the eleven the harness prints today (prompt.brokerFieldsShown 11): nothing it prints now moves.
      "flow.stackedBuyVolume", "flow.stackedBuyVsNormal", "flow.stackedSellVolume", "flow.stackedSellVsNormal", "flow.normalMinutes",
      // Appended after those sixteen, so no described field moves.
      "flow.stackedBuyLow", "flow.stackedBuyHigh", "flow.stackedSellLow", "flow.stackedSellHigh", "flow.stackedBuyMinRatio", "flow.stackedSellMinRatio", "flow.volumeVsRecent"];
    expect(Object.keys(barFields(10))).toEqual(ORDER);
    expect(Object.keys(publicConfig(config()).barFields)).toEqual(ORDER);
    expect(Object.keys((await (await setup()).call("get_server_config")).data.barFields)).toEqual(ORDER);
    for (const c of JSON.parse(readFileSync(join(import.meta.dirname, "..", "vectors", "config", "bar-fields.json"), "utf8")).cases) expect(Object.keys(c.barFields)).toEqual(ORDER);
  });

  it("describe flow.ofiQuote and never flow.imbalance (the L2 book is not a verified reconstruction)", () => {
    for (const n of [10, 25]) {
      expect(Object.keys(barFields(n))).toContain("flow.ofiQuote");
      expect(Object.keys(barFields(n)).filter((k) => /imbalance|bookImbalance/i.test(k))).toEqual([]);
    }
    expect(JSON.stringify(publicConfig(config()).barFields)).not.toMatch(/flow\.imbalance/);
  });

  it("carry the large-print threshold in effect", () => {
    expect(publicConfig(config({ PROJECTX_FLOW_LARGE_PRINT: "25" })).barFields).toEqual(designed(25));
    expect(publicConfig(config({ PROJECTX_FLOW_LARGE_PRINT: "25" })).barFields["flow.largeBuy"].meaning).toContain("at least 25 contracts");
    expect(JSON.stringify(barFields(7))).not.toContain("at least 10 ");
  });

  it("are valid under the broker interface rules at any threshold", () => {
    for (const n of [0, 1, 10, 25, 1000, 123456789]) expect(barFieldProblems(barFields(n))).toEqual([]);
  });

  it("the ported rules refuse what the interface refuses", () => {
    const ok = { meaning: "a value" };
    for (const bad of [
      { "flow.x": { meaning: "" } },
      { "flow.x": { meaning: "   " } },
      { "flow.x": { meaning: "a\tb" } },
      { "flow.x": { meaning: "a\nb" } },
      { "flow.x": { meaning: "a\u2028b" } },
      { "flow.x": { meaning: "a\u2029b" } },
      { "flow.x": { meaning: "a\u200bb" } },
      { "flow.x": { meaning: "a\u202eb" } },
      { "flow.x": { meaning: "\ufeffab" } },
      { "flow.x": { meaning: "x".repeat(251) } },
      { "flow..x": ok },
      { "1flow": ok },
      { "flow.x": { ...ok, per: "flow volume", digits: 2 } },
      { "flow.x": { ...ok, per: "flow.volume" } },
      { "flow.x": { ...ok, digits: 7 } },
      { "flow.x": { ...ok, digits: 1.5 } },
      { "flow.x": null },
      Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`f${i}`, ok])),
    ]) expect(barFieldProblems(bad)).not.toEqual([]);
    expect(barFieldProblems({ "flow.x": { meaning: "x".repeat(250), per: "v", digits: 0 } })).toEqual([]);
  });

  it("every field and every per path is on a complete flow bar of the bars vector", () => {
    const v = JSON.parse(readFileSync(join(import.meta.dirname, "..", "vectors", "bars-and-session.json"), "utf8"));
    const bars: any[] = v.steps.filter((s: any) => s.call?.tool === "get_bars" && s.call.args.includeOrderFlow).flatMap((s: any) => s.expect.bars);
    const complete = bars.filter((b) => b.flow?.complete === true && b.flow.volume > 0);
    expect(complete.length).toBeGreaterThan(0);
    for (const bar of complete) {
      for (const [path, e] of Object.entries(barFields(10)) as Array<[string, { per?: string }]>) {
        expect(at(bar, path), path).not.toBeUndefined();
        if (e.per) expect(typeof at(bar, e.per), e.per).toBe("number");
      }
    }
    // A large-print share is a share: at most the bar's flow volume.
    for (const bar of complete) expect(bar.flow.largeBuy + bar.flow.largeSell).toBeLessThanOrEqual(bar.flow.volume);
  });

  it("get_server_config serves them, built from the server's config", async () => {
    expect((await (await setup()).call("get_server_config")).data.barFields).toEqual(designed(10));
    expect((await (await setup({ env: { PROJECTX_FLOW_LARGE_PRINT: "40" } })).call("get_server_config")).data.barFields).toEqual(designed(40));
  });
});

describe("the bar-fields vector (vectors/config/bar-fields.json)", () => {
  const DIR = join(import.meta.dirname, "..", "vectors", "config");
  const load = () => JSON.parse(readFileSync(join(DIR, "bar-fields.json"), "utf8"));

  it("is one of the two config vectors (the other: level-fields.json, test/levelflow.test.ts), with its own schema, at the default threshold and one other", () => {
    expect(readdirSync(DIR).filter((f) => f.endsWith(".json")).sort()).toEqual(["bar-fields.json", "level-fields.json"]);
    const v = load();
    expect(v.schema).toBe(BAR_FIELDS_VECTOR_SCHEMA);
    expect(v.name).toBe("bar-fields");
    expect(v.cases.map((c: any) => c.config.largePrint)).toEqual([10, 25]);
  });

  it("today's code reproduces it exactly, and it holds the design's words", () => {
    for (const c of load().cases) {
      expect(barFields(c.config.largePrint)).toEqual(c.barFields);
      expect(c.barFields).toEqual(designed(c.config.largePrint));
      expect(barFieldProblems(c.barFields)).toEqual([]);
    }
  });
});
