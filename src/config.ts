import { homedir } from "node:os";
import { join } from "node:path";
import { FOOTPRINT_IMBALANCE_RATIO, RECENT_BARS } from "./orderflow.js";

export interface Config {
  username: string;
  apiKey: string;
  apiUrl: string;
  marketHubUrl: string;
  tradingEnabled: boolean;
  allowedAccountIds: number[];
  allowedSymbols: string[];
  maxOrderSize: number;
  maxPositionSize: number;
  maxDailyLoss: number;
  journalPath: string;
  /** Seconds between protection checks (only with trading enabled); 0 turns it off. */
  reconcileSeconds: number;
  /** An uncovered position must be seen on two checks at least this far apart before it is flattened. */
  reconcileGraceSeconds: number;
  /** Root symbols the flow recorder subscribes (recorder mode only). */
  flowSymbols: string[];
  /** Where the recorder writes complete minutes and MCP servers read them back; null = off. */
  flowDir: string | null;
  /** Default large-print threshold in contracts. */
  flowLargePrint: number;
  /** Most contracts with order-flow subscriptions per process. */
  flowMaxContracts: number;
  /** get_bars adds order flow when the call doesn't pass includeOrderFlow. */
  barsOrderFlow: boolean;
  /** get_bars' flow windows when the call doesn't pass flowWindows. */
  barsFlowWindows: number[];
}

/** get_bars' flowWindows limits: at most this many windows, each 1..BARS_FLOW_WINDOW_MAX bars. */
export const BARS_FLOW_WINDOWS_MAX = 5;
export const BARS_FLOW_WINDOW_MAX = 50;

type Env = Record<string, string | undefined>;

function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function num(env: Env, key: string, fallback: number): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${key} must be a non-negative number, got "${raw}"`);
  return n;
}

/** Trimmed and lowercased; empty is false; only "true" or "false" are accepted. */
function bool(env: Env, key: string): boolean {
  const raw = (env[key] ?? "").trim();
  const v = raw.toLowerCase();
  if (v === "" || v === "false") return false;
  if (v === "true") return true;
  throw new Error(`${key} must be "true" or "false", got "${raw}"`);
}

/**
 * A comma list of get_bars flow windows. Unset or blank is none. Each item is trimmed, then checked in order:
 * digits only (an empty item is invalid), 1..BARS_FLOW_WINDOW_MAX, no duplicates, at most BARS_FLOW_WINDOWS_MAX.
 */
function flowWindows(env: Env, key: string): number[] {
  const raw = (env[key] ?? "").trim();
  if (!raw) return [];
  const items = raw.split(",").map((s) => s.trim());
  const bad = (item: string) => new Error(`${key} windows must be whole numbers from 1 to ${BARS_FLOW_WINDOW_MAX}, got "${item}"`);
  for (const item of items) if (!/^\d+$/.test(item)) throw bad(item);
  const values = items.map(Number);
  values.forEach((n, i) => {
    if (n < 1 || n > BARS_FLOW_WINDOW_MAX) throw bad(items[i]);
  });
  const seen = new Set<number>();
  for (const n of values) {
    if (seen.has(n)) throw new Error(`${key} has a duplicate window ${n}`);
    seen.add(n);
  }
  if (values.length > BARS_FLOW_WINDOWS_MAX) throw new Error(`${key} allows at most ${BARS_FLOW_WINDOWS_MAX} windows`);
  return values;
}

function expandHome(path: string): string {
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

export function loadConfig(env: Env = process.env): Config {
  const username = env.PROJECTX_USERNAME?.trim() ?? "";
  const apiKey = env.PROJECTX_API_KEY?.trim() ?? "";
  if (!username || !apiKey) {
    throw new Error(
      "PROJECTX_USERNAME and PROJECTX_API_KEY must be set (in the MCP client's env block or a .env file). " +
        "Generate a key at https://topstepx.com/settings?tab=api",
    );
  }
  const allowedAccountIds = list(env.PROJECTX_ALLOWED_ACCOUNT_IDS).map((s) => {
    const n = Number(s);
    if (!Number.isInteger(n)) throw new Error(`PROJECTX_ALLOWED_ACCOUNT_IDS contains a non-integer: "${s}"`);
    return n;
  });
  return {
    username,
    apiKey,
    apiUrl: (env.PROJECTX_API_URL?.trim() || "https://api.topstepx.com").replace(/\/+$/, ""),
    marketHubUrl: env.PROJECTX_MARKET_HUB_URL?.trim() || "https://rtc.topstepx.com/hubs/market",
    tradingEnabled: env.PROJECTX_TRADING_ENABLED?.trim().toLowerCase() === "true",
    allowedAccountIds,
    allowedSymbols: list(env.PROJECTX_ALLOWED_SYMBOLS).map((s) => s.toUpperCase()),
    maxOrderSize: num(env, "PROJECTX_MAX_ORDER_SIZE", 1),
    maxPositionSize: num(env, "PROJECTX_MAX_POSITION_SIZE", 2),
    maxDailyLoss: num(env, "PROJECTX_MAX_DAILY_LOSS", 500),
    journalPath: expandHome(env.PROJECTX_JOURNAL_PATH?.trim() || "~/.projectx-mcp/journal.jsonl"),
    reconcileSeconds: num(env, "PROJECTX_RECONCILE_SECONDS", 30),
    reconcileGraceSeconds: num(env, "PROJECTX_RECONCILE_GRACE_SECONDS", 15),
    flowSymbols: list(env.PROJECTX_FLOW_SYMBOLS).map((s) => s.toUpperCase()),
    flowDir: env.PROJECTX_FLOW_DIR?.trim() ? expandHome(env.PROJECTX_FLOW_DIR.trim()) : null,
    flowLargePrint: num(env, "PROJECTX_FLOW_LARGE_PRINT", 10),
    flowMaxContracts: Math.max(1, Math.floor(num(env, "PROJECTX_FLOW_MAX_CONTRACTS", 6))),
    barsOrderFlow: bool(env, "PROJECTX_BARS_ORDER_FLOW"),
    barsFlowWindows: flowWindows(env, "PROJECTX_BARS_FLOW_WINDOWS"),
  };
}

/** Smallest reconcile interval; a smaller non-zero setting is raised to this. */
export const MIN_RECONCILE_SECONDS = 5;

/** The reconcile interval in effect: 0 when off (trading disabled or set to 0), else at least MIN_RECONCILE_SECONDS. */
export function reconcileInterval(c: Config): number {
  if (!c.tradingEnabled || c.reconcileSeconds <= 0) return 0;
  return Math.max(MIN_RECONCILE_SECONDS, c.reconcileSeconds);
}

/** Schema of vectors/config/bar-fields.json: config in, get_server_config's barFields out (backtester-mcp checks it too). */
export const BAR_FIELDS_VECTOR_SCHEMA = "projectx-bar-fields-vector/1";

export interface BarFieldEntry {
  meaning: string;
  per?: string;
  digits?: number;
}

/**
 * get_server_config's `barFields`: this server's own words for the few get_bars flow fields a reader needs
 * ({ "<dotted path on a bar>": { meaning, per?, digits? } }, the broker interface's rules: a one-line meaning of at
 * most 250 characters, `per` a dotted path the field is shown divided by, `digits` 0 to 6, stated with `per`).
 * `largePrint` is the large-print threshold in effect (config.flowLargePrint), so the words state the one the values use.
 * The large-print fields are shown per `flow.volume`, never `v`: a micro's `v` is its own REST volume while its flow is
 * its full-size contract's. The other flow fields stay in the bar JSON without words.
 */
export function barFields(largePrint: number): Record<string, BarFieldEntry> {
  const large = (side: "buyer" | "seller") =>
    `Share (0 to 1) of the bar's traded volume in ${side}-initiated prints of at least ${largePrint} contracts each. Null when the bar is not complete or had no trades.`;
  const Side = (s: "buy" | "sell") => (s === "buy" ? "Buy" : "Sell");
  const runVolume = (s: "buy" | "sell", what: string) =>
    `Contracts ${what} across the price levels of this bar's stacked${Side(s)} run: the run's absolute size. 0 when there is no run. Null when stacked${Side(s)} is null. A micro's bar counts its full-size contract's.`;
  const runVsNormal = (s: "buy" | "sell") =>
    `stacked${Side(s)}Volume per bar minute over the session's median volume per minute before the bar (2 decimals): 1 = a normal minute. Null under 5 baseline minutes, for a bar spanning 17:00 CT, past the 4-day reach, or after a failed or cut session read.`;
  const zone = (s: "buy" | "sell", end: "Low" | "High") =>
    `${end === "Low" ? "Lowest" : "Highest"} price of this bar's stacked${Side(s)} run; stacked${Side(s)}Low to stacked${Side(s)}High is the run's price zone (every level in it ${s === "buy" ? "buyers" : "sellers"} pressing). Null when stacked${Side(s)} is 0 or null.`;
  const minRatio = (s: "buy" | "sell") =>
    `Smallest ratio across the stacked${Side(s)} run's levels of ${s} aggression to the ${s === "buy" ? "sell aggression one tick below" : "buy aggression one tick above"}, rounded down to 2 decimals: 4 = every level at least 4:1. Null when stacked${Side(s)} is 0 or null; a level with no ${s === "buy" ? "sell below" : "buy above"} is never in a run.`;
  return {
    "flow.delta": {
      meaning: "Buyer-initiated minus seller-initiated traded volume in this bar, in contracts: positive = buyers were the aggressors, negative = sellers. Null when the bar is not complete.",
    },
    "flow.cvd": {
      meaning:
        "Buyer- minus seller-initiated volume from the session start (17:00 CT) to this bar's close: sign = net aggressor side since the start, direction over recent bars = side aggressing lately. Null if any minute since the start is incomplete.",
    },
    "flow.rthCvd": {
      meaning:
        "Same sum from 08:30 CT, the regular session open, to this bar's close; given only for bars within 08:30-15:00 CT (exchange time): null for a bar ending at or before 08:30 or after 15:00, or when any minute since 08:30 is incomplete.",
    },
    "flow.stackedBuy": {
      meaning: `Longest run of consecutive price levels in this bar where buy aggression is at least ${FOOTPRINT_IMBALANCE_RATIO}x the sell aggression one tick below (buyers pressing); 0 = none. Prices in stackedBuyLow/High. Null when unavailable.`,
    },
    "flow.stackedSell": {
      meaning: `Longest run of consecutive price levels in this bar where sell aggression is at least ${FOOTPRINT_IMBALANCE_RATIO}x the buy aggression one tick above (sellers pressing); 0 = none. Prices in stackedSellLow/High. Null when unavailable.`,
    },
    "flow.poc": { meaning: "Price with the most traded volume in this bar (ties go to the price nearest the bar's vwap, then the lower). Null when the bar is not complete or its per-price volume is unavailable." },
    "flow.ofiTrade": {
      digits: 2,
      meaning:
        "Buyer-initiated minus seller-initiated traded volume over their sum for this bar, -1 to 1: positive = buyers traded more, near 0 = about even. Null when the bar is not complete or had no trades. A micro's bar shows its full-size contract's trades.",
    },
    "flow.ofiQuote": {
      meaning:
        "Net change in best bid and ask queue sizes over this bar, in contracts: positive = more buy-side pressure at the inside quote, negative = more sell-side. Quotes, not trades. Null when the bar is incomplete or a minute had no valid book.",
    },
    "flow.largeBuy": { per: "flow.volume", digits: 3, meaning: large("buyer") },
    "flow.largeSell": { per: "flow.volume", digits: 3, meaning: large("seller") },
    "flow.complete": {
      meaning: "True when every minute of the bar is complete in this server's data (the 17:00 CT opening auction print has no buyer or seller side: volume only, not a gap); when false, the bar's other flow values are null and say nothing.",
    },
    "flow.stackedBuyVolume": { meaning: runVolume("buy", "bought by aggressive buyers (lifting the offer)") },
    "flow.stackedBuyVsNormal": { meaning: runVsNormal("buy") },
    "flow.stackedSellVolume": { meaning: runVolume("sell", "sold by aggressive sellers (hitting the bid)") },
    "flow.stackedSellVsNormal": { meaning: runVsNormal("sell") },
    "flow.normalMinutes": {
      meaning:
        "Minutes the VsNormal median is of: complete minutes with trades this session before the bar. Compare with the minutes since 17:00 CT: far fewer = a partial sample (e.g. a feed that started late). 0 = none yet; null = no baseline.",
    },
    "flow.stackedBuyLow": { meaning: zone("buy", "Low") },
    "flow.stackedBuyHigh": { meaning: zone("buy", "High") },
    "flow.stackedSellLow": { meaning: zone("sell", "Low") },
    "flow.stackedSellHigh": { meaning: zone("sell", "High") },
    "flow.stackedBuyMinRatio": { meaning: minRatio("buy") },
    "flow.stackedSellMinRatio": { meaning: minRatio("sell") },
    "flow.volumeVsRecent": {
      meaning: `This bar's flow.volume over the mean volume of the ${RECENT_BARS} same-size bar spans before it, rounded down to 2 decimals: 1.5 = 150%. Null unless all ${RECENT_BARS} are complete and in this bar's session (from 17:00 CT). A micro's bar counts its full-size contract's.`,
    },
  };
}

/**
 * get_server_config's `levelFields`: this server's words for the keys of a get_level_flow level entry (the broker
 * interface's barFields entry rules: one line, at most 250 characters). P is the asked price on the tick grid; the
 * window runs from `since` to `asOf`; the band is P plus or minus `bandTicks` ticks. Definitions: docs/ORDER-FLOW-DESIGN.md.
 */
export function levelFields(): Record<string, { meaning: string }> {
  const vs = (what: string, base: string) => ({ meaning: `${what} divided by ${base} (2 decimals): 1 = normal, 3 = three times normal. Null when the baseline is unknown.` });
  const normalRest = "the book's normal resting size per level (the median size of its 10 best levels a side at asOf)";
  return {
    approach: { meaning: "Where price came from: above, below or at P, by the last trade at or before since. Null when no earlier trade is kept." },
    atBuy: { meaning: "Contracts bought by aggressive buyers (lifting the offer) exactly at P during the window." },
    atSell: { meaning: "Contracts sold by aggressive sellers (hitting the bid) exactly at P during the window." },
    nearBuy: { meaning: "Aggressive buy volume within the band around P during the window, in contracts." },
    nearSell: { meaning: "Aggressive sell volume within the band around P during the window, in contracts." },
    progressTicks: {
      meaning: "How far price traded past P during the window, in ticks, in the direction it came from (from above: below P). 0 = held at P. Null without an approach or a trade.",
    },
    highTicks: { meaning: "Highest trade in the window, in ticks from P (negative = below P). Null without a trade." },
    lowTicks: { meaning: "Lowest trade in the window, in ticks from P (negative = below P). Null without a trade." },
    restingBid: { meaning: "Contracts resting on the bid at P at asOf (0 = none). Null when the book is unknown." },
    restingAsk: { meaning: "Contracts resting on the offer at P at asOf (0 = none). Null when the book is unknown." },
    bidAdded: { meaning: "Contracts added to the bid at P during the window (every increase of its size)." },
    askAdded: { meaning: "Contracts added to the offer at P during the window (every increase of its size)." },
    bidPulled: { meaning: "Contracts that left the bid at P without trading during the window: its decreases minus the sell volume traded there, 0 or more." },
    askPulled: { meaning: "Contracts that left the offer at P without trading during the window: its decreases minus the buy volume traded there, 0 or more." },
    bidRefilled: {
      meaning: "Contracts that came back on the bid at P after size left it during the window (decrease, then increase), at most the sell volume traded there: buyers replenishing the level.",
    },
    askRefilled: {
      meaning: "Contracts that came back on the offer at P after size left it during the window (decrease, then increase), at most the buy volume traded there: sellers replenishing the level.",
    },
    largestPrint: { meaning: "Size of the largest single trade within the band during the window, in contracts. Null without a trade." },
    largestPrintPrice: { meaning: "Price of that largest trade. Null without a trade." },
    largestPrintSide: { meaning: "Aggressor side of that largest trade: buy or sell. Null without a trade." },
    delta30s: { meaning: "Aggressive buy minus sell volume within the band in the last 30 seconds before asOf: positive = buyers pressing at the level, negative = sellers." },
    delta60s: { meaning: "Aggressive buy minus sell volume within the band in the last 60 seconds before asOf: positive = buyers pressing at the level, negative = sellers." },
    nearVolumeVsNormal: vs("The band's volume per minute of the window", "the session's median volume per minute"),
    delta30sVsNormal: vs("delta30s", "half the session's median absolute buy-minus-sell volume per minute"),
    delta60sVsNormal: vs("delta60s", "the session's median absolute buy-minus-sell volume per minute"),
    largestPrintVsNormal: vs("largestPrint", "the session's mean trade size"),
    restingBidVsNormal: vs("restingBid", normalRest),
    restingAskVsNormal: vs("restingAsk", normalRest),
    bidRefilledVsNormal: vs("bidRefilled", normalRest),
    askRefilledVsNormal: vs("askRefilled", normalRest),
    bidPulledVsNormal: vs("bidPulled", normalRest),
    askPulledVsNormal: vs("askPulled", normalRest),
  };
}

/** Config safe to show the model: no credentials. */
export function publicConfig(c: Config) {
  return {
    apiUrl: c.apiUrl,
    username: c.username,
    tradingEnabled: c.tradingEnabled,
    allowedAccountIds: c.allowedAccountIds.length ? c.allowedAccountIds : "any",
    allowedSymbols: c.allowedSymbols.length ? c.allowedSymbols : "any",
    maxOrderSize: c.maxOrderSize,
    maxPositionSize: c.maxPositionSize,
    maxDailyLoss: c.maxDailyLoss || "off",
    journalPath: c.journalPath,
    // The protection check runs only with trading enabled.
    reconcileSeconds: reconcileInterval(c) || "off",
    reconcileGraceSeconds: c.reconcileGraceSeconds,
    flow: {
      largePrint: c.flowLargePrint,
      maxContracts: c.flowMaxContracts,
      recordedBackfill: c.flowDir ? "on" : "off",
      // get_bars' defaults when a call doesn't pass includeOrderFlow / flowWindows.
      barsOrderFlow: c.barsOrderFlow,
      barsFlowWindows: c.barsFlowWindows,
    },
    // The words for get_bars' flow fields, with the large-print threshold in effect.
    barFields: barFields(c.flowLargePrint),
    // The words for get_level_flow's level keys.
    levelFields: levelFields(),
  };
}
