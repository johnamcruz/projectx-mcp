/**
 * `projectx-mcp --check-sides`: the side check (scored by src/sidecheck.ts) against the live market hub. A
 * read-only diagnostic the owner runs with trading off: it serves no MCP, builds no journal, reconcile or order
 * path, refuses to start while PROJECTX_TRADING_ENABLED is true, and subscribes only the quote and trade feeds of
 * one contract. It logs a summary to stderr every SIDE_CHECK_REPORT_MS and the full report when it stops.
 */
import type { ProjectXClient } from "./client.js";
import type { Config } from "./config.js";
import { resolveActiveContract } from "./flowfeed.js";
import type { FeedKind, FlowHub } from "./realtime.js";
import type { Timers } from "./reconcile.js";
import { SideCheck, type SideReport, type SideTally } from "./sidecheck.js";

export const SIDE_CHECK_REPORT_MS = 60_000;

export class SideCheckError extends Error {}

/** `--symbol <root>` (default ENQ: the full-size NQ whose prints a micro's bar flow reads) and `--minutes <n>` (default: until stopped). */
export function sideCheckArgs(argv: string[]): { symbol: string; minutes: number | null } {
  const value = (name: string) => {
    const i = argv.indexOf(name);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new SideCheckError(`${name} needs a value`);
    return v;
  };
  const symbol = value("--symbol") ?? "ENQ";
  if (!/^[A-Za-z0-9]{1,8}$/.test(symbol)) throw new SideCheckError(`--symbol must be a contract root such as ENQ, got "${symbol}"`);
  const rawMinutes = value("--minutes");
  let minutes: number | null = null;
  if (rawMinutes !== undefined) {
    if (!/^\d+$/.test(rawMinutes) || Number(rawMinutes) < 1) throw new SideCheckError(`--minutes must be a whole number of minutes from 1, got "${rawMinutes}"`);
    minutes = Number(rawMinutes);
  }
  return { symbol: symbol.toUpperCase(), minutes };
}

const side = (name: string, t: SideTally) => `${name} ${t.prints} prints ${t.agreeShare === null ? "n/a" : `${(t.agreeShare * 100).toFixed(1)}%`} agree`;

/** One stderr line: the verdict and the per-side figures. */
export function summaryLine(contractId: string, r: SideReport): string {
  return [
    `side check ${contractId}: ${r.verdict}`,
    `stable ${side("buy", r.stable.buy)}, ${side("sell", r.stable.sell)}`,
    `all ${side("buy", r.all.buy)}, ${side("sell", r.all.sell)}`,
    `tick test ${r.tickTest.direction} (${side("buy", r.tickTest.buy)}, ${side("sell", r.tickTest.sell)})`,
    `other types ${r.otherType.prints} prints`,
    `skipped no quote ${r.skipped.noQuote}, locked/crossed ${r.skipped.lockedOrCrossed}, inside spread ${r.skipped.insideSpread}`,
  ].join("; ");
}

export interface SideCheckDeps {
  config: Config;
  client: Pick<ProjectXClient, "post">;
  hub: FlowHub;
  now?: () => number;
  warn: (line: string) => void;
  timers: Timers;
  symbol: string;
  minutes: number | null;
  /** Called once with the final report when the run stops on its own (after `minutes`). */
  onDone?: (r: SideReport) => void;
}

export interface SideCheckRun {
  contractId: string;
  check: SideCheck;
  /** Stop listening and unsubscribe; returns the final report (the same one on every call). */
  stop(): SideReport;
}

export async function startSideCheck(d: SideCheckDeps): Promise<SideCheckRun> {
  if (d.config.tradingEnabled) {
    throw new SideCheckError("--check-sides runs only with trading off: set PROJECTX_TRADING_ENABLED=false (it places no orders and needs none).");
  }
  const now = d.now ?? Date.now;
  const contractId = await resolveActiveContract(d.client, d.symbol);
  if (!contractId) throw new SideCheckError(`no active contract for ${d.symbol}`);
  const check = new SideCheck({ onQuoteKeys: (keys) => d.warn(`side check: quote payload keys: ${keys.join(", ")}`) });
  const kinds: FeedKind[] = ["quotes", "trades"];
  // The feeds the hub has confirmed; after a closed connection nothing restores them but this run's timer.
  const up = new Set<FeedKind>();
  const trying = new Set<FeedKind>();
  const removeListener = d.hub.addListener({
    quote: (id, data) => void (id === contractId && check.quote(now(), data)),
    trade: (id, data) => void (id === contractId && check.trade(now(), data)),
    subscribed: (kind, id) => void (id === contractId && up.add(kind)),
    down: () => {
      check.down(now());
      up.clear();
      d.warn("side check: hub connection dropped; the quote is forgotten until it is pushed again, resubscribing on the timer");
    },
  });
  const resubscribe = () => {
    for (const kind of kinds) {
      if (up.has(kind) || trying.has(kind)) continue;
      trying.add(kind);
      d.hub
        .subscribe(kind, contractId)
        .catch((e) => d.warn(`side check: ${kind} resubscribe failed: ${e instanceof Error ? e.message : String(e)}`))
        .finally(() => trying.delete(kind));
    }
  };
  const startedAt = now();
  let final: SideReport | null = null;
  const stop = (): SideReport => {
    if (final) return final;
    d.timers.cancel(handle);
    removeListener();
    final = check.report(now());
    for (const kind of kinds) d.hub.unsubscribe(kind, contractId).catch(() => {});
    return final;
  };
  const handle = d.timers.every(SIDE_CHECK_REPORT_MS, () => {
    d.warn(summaryLine(contractId, check.report(now())));
    resubscribe();
    if (d.minutes !== null && now() - startedAt >= d.minutes * 60_000) d.onDone?.(stop());
  });
  try {
    await d.hub.subscribe("quotes", contractId);
    await d.hub.subscribe("trades", contractId);
  } catch (e) {
    stop();
    throw e;
  }
  d.warn(`side check: ${contractId} quotes and trades subscribed; trading off, no orders`);
  return { contractId, check, stop };
}
