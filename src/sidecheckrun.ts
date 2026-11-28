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

const MODES_REFUSED = ["--record-flow", "--http"];

/**
 * The arguments after the program: `--check-sides`, `--symbol <root>` or `--symbol=<root>` (default ENQ: the
 * full-size NQ whose prints a micro's bar flow reads) and `--minutes <n>` or `--minutes=<n>` (default: until
 * stopped). Anything else, a repeated option, or another mode (`--record-flow`, `--http`) is refused.
 */
export function sideCheckArgs(argv: string[]): { symbol: string; minutes: number | null } {
  for (const mode of MODES_REFUSED) if (argv.includes(mode)) throw new SideCheckError(`--check-sides cannot run with ${mode}`);
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check-sides") continue;
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (name !== "--symbol" && name !== "--minutes") throw new SideCheckError(`--check-sides: unknown argument "${arg}" (it takes --symbol <root> and --minutes <n>)`);
    if (values.has(name)) throw new SideCheckError(`${name} may be given once`);
    const v = eq === -1 ? argv[++i] : arg.slice(eq + 1);
    if (v === undefined || v === "" || v.startsWith("--")) throw new SideCheckError(`${name} needs a value`);
    values.set(name, v);
  }
  const symbol = values.get("--symbol") ?? "ENQ";
  if (!/^[A-Za-z0-9]{1,8}$/.test(symbol)) throw new SideCheckError(`--symbol must be a contract root such as ENQ, got "${symbol}"`);
  const rawMinutes = values.get("--minutes");
  let minutes: number | null = null;
  if (rawMinutes !== undefined) {
    if (!/^\d+$/.test(rawMinutes) || Number(rawMinutes) < 1) throw new SideCheckError(`--minutes must be a whole number of minutes from 1, got "${rawMinutes}"`);
    minutes = Number(rawMinutes);
  }
  return { symbol: symbol.toUpperCase(), minutes };
}

/** The process exit code for a verdict: PASS 0, NOT_CLEAN 2 (also a stop before any result), REVERSED 3. 1 is an error or a refusal. */
export function exitCodeOf(verdict: SideReport["verdict"]): number {
  return verdict === "PASS" ? 0 : verdict === "REVERSED" ? 3 : 2;
}

const side = (name: string, t: SideTally) => `${name} ${t.prints} prints ${t.agreeShare === null ? "n/a" : `${(t.agreeShare * 100).toFixed(1)}%`} agree`;

function lagText(l: SideReport["lag"]): string {
  const of = `${l.measured} of ${l.disagreeing} disagreeing prints`;
  if (l.p50Ms === null || l.p90Ms === null || l.over250 === null) return `lag of disagreeing prints behind the clearing quote n/a (${of})`;
  return `lag of disagreeing prints behind the clearing quote p50 ${l.p50Ms} ms, p90 ${l.p90Ms} ms, ${(l.over250 * 100).toFixed(1)}% over 250 ms (${of})`;
}

/** One stderr line: the verdict, its reasons, the per-side figures, the tick-test note and the lag. */
export function summaryLine(contractId: string, r: SideReport): string {
  return [
    `side check ${contractId}: ${r.verdict}`,
    ...r.reasons.map((x) => `reason: ${x}`),
    ...r.notes.filter((n) => n.startsWith("the tick test")).map((n) => `note: ${n}`),
    `stable ${side("buy", r.stable.buy)}, ${side("sell", r.stable.sell)}`,
    `all ${side("buy", r.all.buy)}, ${side("sell", r.all.sell)}`,
    `tick test ${r.tickTest.direction} (${side("buy", r.tickTest.buy)}, ${side("sell", r.tickTest.sell)})`,
    lagText(r.lag),
    `other types ${r.otherType.prints} prints`,
    `skipped no quote ${r.skipped.noQuote}, locked/crossed ${r.skipped.lockedOrCrossed}, inside spread ${r.skipped.insideSpread}, stale prints ${r.skipped.stalePrint}, stale quote ${r.skipped.staleQuote}`,
  ].join("; ");
}

export interface SideCheckDeps {
  config: Config;
  client: Pick<ProjectXClient, "post">;
  hub: FlowHub;
  /** Arrival clock for ordering and windows: monotonic (default performance.now). */
  now?: () => number;
  /** Wall clock, only to compare with a print's exchange time (default Date.now). */
  wallNow?: () => number;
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
  const now = d.now ?? (() => performance.now());
  const wallNow = d.wallNow ?? Date.now;
  const contractId = await resolveActiveContract(d.client, d.symbol);
  if (!contractId) throw new SideCheckError(`no active contract for ${d.symbol}`);
  const check = new SideCheck({ onQuoteKeys: (keys) => d.warn(`side check: quote payload keys: ${keys.join(", ")}`) });
  const kinds: FeedKind[] = ["quotes", "trades"];
  // The feeds the hub has confirmed; after a closed connection nothing restores them but this run's timer.
  const up = new Set<FeedKind>();
  const trying = new Set<FeedKind>();
  const removeListener = d.hub.addListener({
    quote: (id, data) => void (id === contractId && check.quote(now(), data)),
    trade: (id, data) => void (id === contractId && check.trade(now(), data, wallNow())),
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

export interface SideCheckMainDeps {
  /** The arguments after the program. */
  argv: string[];
  loadConfig: () => Config;
  /** Builds the REST client and the market hub (no network until used). */
  connect: (config: Config) => { client: Pick<ProjectXClient, "post">; hub: FlowHub & { close(): Promise<void> } };
  timers: Timers;
  warn: (line: string) => void;
  /** Registers the stop handler (SIGINT, SIGTERM). Called before any login, so a stop always ends cleanly. */
  onSignal: (handler: () => void) => void;
  exit: (code: number) => void;
  now?: () => number;
  wallNow?: () => number;
}

/** The `--check-sides` process: arguments, config, stop handler, the run, the final report, the exit code by verdict. */
export async function sideCheckMain(d: SideCheckMainDeps): Promise<void> {
  let args: { symbol: string; minutes: number | null };
  let config: Config;
  try {
    args = sideCheckArgs(d.argv);
    config = d.loadConfig();
  } catch (e) {
    d.warn(e instanceof Error ? e.message : String(e));
    return d.exit(1);
  }
  let run: SideCheckRun | null = null;
  let ended = false;
  let hub: (FlowHub & { close(): Promise<void> }) | null = null;
  const end = async (code: number) => {
    await hub?.close().catch(() => {});
    d.exit(code);
  };
  const finish = (report: SideReport | null) => {
    if (ended) return;
    ended = true;
    if (report) d.warn(`side check report: ${JSON.stringify(report)}`);
    else d.warn("side check: stopped before it started; no result");
    void end(report ? exitCodeOf(report.verdict) : exitCodeOf("NOT_CLEAN"));
  };
  d.onSignal(() => finish(run ? run.stop() : null));
  const conn = d.connect(config);
  hub = conn.hub;
  try {
    const started = await startSideCheck({ config, client: conn.client, hub, now: d.now, wallNow: d.wallNow, warn: d.warn, timers: d.timers, symbol: args.symbol, minutes: args.minutes, onDone: (r) => finish(r) });
    if (ended) {
      started.stop();
      return;
    }
    run = started;
  } catch (e) {
    if (ended) return;
    ended = true;
    d.warn(e instanceof Error ? e.message : String(e));
    await end(1);
  }
}
