# Order flow: the live field contract

This document says exactly how projectx-mcp computes order flow from the TopstepX / ProjectX market hub, field by field. **projectx-mcp is the live data and the reference.** backtester-mcp reproduces these fields from local historical data (MarketTick NQ L1/L2 parquet); where history lacks something live has, approximating it is backtester-mcp's job (see [What history lacks](#what-history-lacks)). Nothing here changes how live computes order flow.

Parity is checked two ways:

1. **The same field contract**: this document.
2. **The same vector files pass in both repos**: `vectors/*.json` hold hub event streams and the exact tool results today's code returns ([Golden vectors](#golden-vectors)). backtester-mcp copies the files, converts the inputs into its own pipeline, and must produce the same flow fields.

MNQ and MES bars carry the full-size contract's flow (NQ, ES); for recorded flow on them, the recorder must record `ENQ` and `EP`.

The code: `src/orderflow.ts` (pure logic), `src/flowfeed.ts` (the live feed per contract), `src/flowtools.ts` (the tools and get_bars' flow), `src/flowstore.ts` (recorded files).

## Where it sits

```
trading harness (LLM-agnostic)
   │  broker MCP interface: get_bars(includeOrderFlow), get_order_flow, get_footprint, …
   ├── projectx-mcp    live: TopstepX market hub (GatewayTrade, GatewayQuote, GatewayDepth) → this contract
   └── backtester-mcp  history: MarketTick NQ L1/L2 parquet → the same contract, checked with the same vectors
```

The harness computes no order flow itself.

## Inputs and timestamps

Three SignalR streams per contract, each item parsed defensively (bad items are skipped and counted in `coverage.live.skippedItems`):

| Stream | Payload fields used | Time used for the computation |
|---|---|---|
| `GatewayTrade` | `price` (> 0), `volume` (> 0), `type`, `timestamp` | **Exchange time**: `timestamp` |
| `GatewayDepth` | `type` (DomType), `price`, `volume` (the level size; `currentVolume` is not used), `timestamp` | **Receive time** (this machine's clock when the message arrived). `timestamp` is only checked and counted when bad. |
| `GatewayQuote` | `bestBid`, `bestAsk`, `lastPrice`, `volume` (session cumulative) | **Receive time** |

- A `timestamp` is usable when it is an ISO string with an explicit offset (`Z` or `±hh:mm`) or an epoch-ms number, and within 60 s (`MAX_CLOCK_SKEW_MS`) of the receive time. JavaScript's `Date.parse` keeps **millisecond** precision: sub-millisecond digits are truncated (`…00.1239Z` → `…00.123`). A print with an unusable timestamp is placed at its receive time and counted in `badTimestamps`.
- Minutes are **UTC**, half-open: minute `m` holds times `t` with `m ≤ t < m + 60 s` (`minuteOf(t) = floor(t / 60000) × 60000`). A row's `t` is the minute's start.
- So prints fall into minutes by exchange time, and book-derived fields (`ofiQuote`, `bookImbalance`) by receive time. Liveness, settle points, silences and the quote-volume cross-check also use receive time.

## Trade side

`bv` and `sv` come from **the exchange's trade-side flag**, `GatewayTrade.type` (`TRADE_SIDE_BY_TYPE`):

- `0`: buy aggressor (lifted the ask) → `bv`;
- `1`: sell aggressor (hit the bid) → `sv`;
- anything else, or no `type`: **no side**. The print counts in `volume`, `trades`, `vwap`, `high`, `low` and `maxPrint`, but not in `bv`, `sv`, the large-print volumes or the footprint. Its size is added to `sidelessVolume`, and its minute is incomplete, except for an opening auction print (below).

There is no inference from quotes or ticks. (The mapping comes from the ProjectX docs and is unverified against real pushes; see the README.)

### The opening auction print

The CME opens every trading day with an auction: the opening print is matched in the auction (the uncross), not by an aggressor, so it is neither a buy nor a sell. An **opening auction print** (`openingAuction` in `src/orderflow.ts`) is a print that

- has no side (no flag, or a `type` other than 0 and 1) and a usable exchange timestamp;
- has the exchange time (as the hub gives it, ms) of the trading day's first print: the first print the feed received at or after the trading-day start (17:00 America/Chicago, `tradingDayStart`), which itself had no side and a usable timestamp. Every such sideless print at that exchange time is one. A flagged first print keeps its side and the day has no opening auction print: the rule never overrides a flag;
- was seen by a feed that can show it missed nothing since the trading-day start: when the first print arrived, the current live interval was still up and had opened at least `FINALIZE_GRACE_MS` (2 s) before 17:00 CT in exchange time (this machine's clock counted at least `first print's time - receive time` behind the exchange's when that is positive), no silence over 10 s ended after 17:00 CT (`minuteComplete`'s rule: a silence that ended before it hid nothing after it; corrected for the clock the same way), and no trade item had been skipped as malformed since `FINALIZE_GRACE_MS` before 17:00 CT (in exchange time, corrected the same way). The clock correction is a lower bound: the first print's own network delay hides part of a lag, so a clock more than 2 s behind whose first print is delayed as long could still pass.

A minute holding an opening auction print is complete only if, in addition, every minute from the trading-day start to it is complete (a minute the feed missed, e.g. a trade-feed mismatch, may have held the day's real first print). `get_level_flow` applies the same chain: an opening auction print counts as a sideless print there (a gap) unless every earlier minute of the day is complete and its own minute is not contradicted (complete once decided; until then, no trade-feed mismatch so far).

Whether this rule ever fires live depends on the hub's messages around 17:00 CT, which nobody has measured: a hub silent through the daily halt until the opening print leaves 17:00 CT's minute incomplete by `minuteComplete`'s silence rule (as before this rule), and cvd null for the session. The recorder's `coverage.silences` around a real 17:00 CT open will tell.

No time bound: a delayed open is still the open (in the MarketTick NQ history, 2021-05 to 2025-11, the first print came within 10 minutes of 18:00 ET in 1,107 of 1,148 sessions, 0.2 ms to 595 s after it, median 40 ms, and was always a single print). It counts in `volume`, `trades`, `vwap`, `high`, `low` and `maxPrint`, like any print, and in `auctionVolume`, not in `sidelessVolume`: it is not a gap, so it does not make its minute incomplete, and it is in none of `bv`, `sv`, `delta`, `cumDelta`, the large-print volumes, the footprint, `poc` or the stacked runs. The session baselines (`get_level_flow`'s `normal`, the stacked runs' VsNormal) leave its volume out, so a minute read live and the same minute read from the recorder's CSV (which has no record of it) give the same baseline. Any other sideless print still makes its minute incomplete. Whether the live hub flags the opening print is unverified: if it does, it has a side and this rule does not apply.

## The L2 book (live)

One book per contract, price → size per side, from `GatewayDepth` items applied in arrival order (`Book` in `src/orderflow.ts`):

- `Reset` (6) clears both sides.
- `Ask` (1), `BestAsk` (3), `NewBestAsk` (10) set the ask size at `price`; `Bid` (2), `BestBid` (4), `NewBestBid` (9) the bid size. Size 0 removes the level.
- A `BestBid`/`NewBestBid` with size > 0 at P first removes every bid above P; a `BestAsk`/`NewBestAsk` at P every ask below P.
- `Trade` (5), `Fill` (11), `Low` (7), `High` (8), `Unknown` (0) don't touch the book.
- At most 1000 levels per side; the farthest are dropped beyond that.
- The book is **valid** once a level with size > 0 arrived on each side since the last `Reset` or disconnect. It stays valid if a side later empties. A disconnect clears it.

## Per-minute fields

Each row of `get_order_flow` (and each recorded JSONL row) is one UTC minute:

| Field | Definition | Null when |
|---|---|---|
| `bv` / `sv` | Sum of `volume` of prints with flag side buy / sell | never (0) |
| `delta` | `bv − sv` | never |
| `volume` | Sum of `volume` of every print, sided or not | never |
| `trades` | Number of prints | never |
| `vwap` | Σ price×size / Σ size over every print, rounded to 10 decimals | no print |
| `high` / `low` | Highest / lowest print price | no print |
| `maxPrint` | Largest single print size | no print |
| `largeBuyVolume` / `largeSellVolume` | Volume of sided prints whose size ≥ `largePrint` (default `PROJECTX_FLOW_LARGE_PRINT`, 10; per call) | never (0) |
| `ofiTrades` | `(bv − sv) / (bv + sv)` | `bv + sv = 0` |
| `ofiQuote` | Sum of the Cont-Kukanov-Stoikov event OFI (below) of the L1 events stamped in the minute | the book had no valid, sized state at any time in the minute and no OFI event fell in it |
| `bookImbalance` | Time-weighted mean of the top-5 book imbalance (below) over the time in the minute it was defined | it was never defined during the minute |
| `badTimestamps` | Prints in the minute with an unusable exchange timestamp | never |
| `sidelessVolume` | Volume of prints with no flag side, opening auction prints excepted | never |
| `auctionVolume` | Volume of opening auction prints ([above](#the-opening-auction-print)); the field is present only when above 0 | absent when 0 |
| `complete` | See [Completeness](#completeness) | never |
| `cumDelta` | Session cumulative delta through this minute (below) | see below |
| `source` | `live` or `recorded` | never |

Prints are applied once, by exchange time, in arrival order. Two kinds are never applied: a print for a minute whose verdict is already final is counted in `coverage.live.latePrints`, and a print timed before the current live interval (replayed after a reconnect) in `replayedPrints`.

### Quote OFI

After each `GatewayDepth` message is applied, if the book is valid, the L1 state is the book's best bid and best ask with their sizes (null for an empty side), stamped with the **receive time**. When it differs from the previous L1 state, its event OFI against the previous L1 state since the last reset is added to the minute of its receive time (Cont, Kukanov & Stoikov 2014, eq. 2):

```
e_n = 1{Pb_n ≥ Pb_n−1}·qb_n − 1{Pb_n ≤ Pb_n−1}·qb_n−1 − 1{Pa_n ≤ Pa_n−1}·qa_n + 1{Pa_n ≥ Pa_n−1}·qa_n−1
```

- One L1 state per depth **message**, not per item: several level changes in one message give one state.
- `e_n` is skipped (null) when either state has a null price or size, so a state with an empty side breaks the chain until two full states follow each other.
- The chain resets (no previous state) at a `Reset` item and at a disconnect.
- `GatewayQuote` prices never feed `ofiQuote`; without a valid book they only fill the L1 history of `get_top_of_book`.

### Book imbalance

After each depth message, the imbalance is `(B − A) / (B + A)`, where B and A are the summed sizes of the top 5 levels (best first) of each side of the live book; null when the book is not valid or B + A = 0. A valid book with one side empty gives ±1. The value holds from that receive time until the next depth message (or a disconnect, which makes it null) and is integrated over time, split at minute boundaries; `bookImbalance` = ∫ value dt / time defined, per minute.

### Cumulative delta

The session starts at the trading-day start, **17:00 America/Chicago** (`tradingDayStart`). `cumDelta` of minute m is Σ (bv − sv) over the session's minutes up to m, known only when every minute from the session's first minute through m is present and complete (live or recorded); from the first missing or incomplete minute on it is null for the rest of the session. `cumulativeDelta.value` in `get_order_flow` is the `cumDelta` of the latest complete row.

## Completeness

A minute is `complete` only when all of these hold (`minuteComplete`, `tradeFeedCheck`, `recordOf`):

1. **Subscribed before it:** the trade subscription was confirmed at least `FINALIZE_GRACE_MS` (2 s) before the minute started (corrected by a negative median clock skew) and stayed connected through its end.
2. **Settled:** with `graceMs` = 2 s + the positive median print delay (receive − exchange, at most 10 s more) and `settleMs` = 10 s + that delay (at most 20 s), the settle point is end + `graceMs` once a trade message arrived after that, else end + `settleMs`. Receive time must have passed it.
3. **Alive:** a hub message for the contract arrived at or after the settle point, and no gap between messages longer than 10 s (`SILENCE_LIMIT_MS`) touches [start, settle point]. A clock jump (sleep, stall) is a disconnect from the last message.
4. **The trade feed agrees with the quote feed** (quote samples bucketed by receive time): the quote's session `volume` did not rise by more than the printed volume + the allowed carry-in + max(2 contracts, 2 %). A minute with no print needs that volume known and flat (after the lag window) and no unexplained `lastPrice` change. The previous minute's shortfall may explain quote volume received within the lag window after the boundary (max(1 s, median delay), at most 5 s), one minute back, within one live interval. A contradicted minute counts in `coverage.live.tradeFeedMismatch`.
5. **Clean prints:** `badTimestamps = 0` and `sidelessVolume = 0` (an opening auction print is in `auctionVolume`, not `sidelessVolume`).

Once decided, a minute's verdict is frozen. Only complete minutes are recorded. When recorded and live rows exist for the same minute, a complete recorded row replaces an incomplete live one and a complete live row is kept (`mergeRecords`).

## Bars

### `get_bars` with `includeOrderFlow`

`includeOrderFlow: true` (default false) adds `flow` to each bar; `flowWindows` (at most 5 sizes, each 1-50 bars) adds windows. A bar `[t, t + span)` (span = `unitNumber` minutes, or ×60 for hours; other units carry no flow) gets the sum of its minute rows, the same rows `get_order_flow` returns (live merged with recorded):

| Field | Definition |
|---|---|
| `bv`, `sv`, `trades`, `volume`, `largeBuy`, `largeSell` | Sums of the minutes' `bv`, `sv`, `trades`, `volume`, `largeBuyVolume`, `largeSellVolume` |
| `delta` | `bv − sv` |
| `vwap` | Σ(minute `vwap` × minute `volume`) / Σ `volume`, rounded to 10 decimals; null with no volume |
| `ofiTrade` | `(bv − sv) / (bv + sv)`; null when 0 |
| `ofiQuote` | Sum of the minutes' `ofiQuote`; null when any minute's is null |
| `imbalance` | Mean of the minutes' non-null `bookImbalance` (each minute weighs the same); null when none |
| `complete` | Every minute of the span is present and complete |
| `cvd` | Session cumulative delta: Σ(bv − sv) from the trading-day start (17:00 America/Chicago, the anchor of `cumDelta`) through the bar's last minute, `cumDelta` of that minute. For a bar that crosses a session start, the session of its last minute. Null when any minute from the session start through the bar's end is missing or incomplete. |
| `rthCvd` | Σ(bv − sv) from 08:30 America/Chicago (the CME equity-index regular session open, in exchange time) of the trading day through the bar's last minute. Defined only for a bar that ends after 08:30 and at or before 15:00 America/Chicago (the regular session close) of its trading day: null for a bar that ends at or before 08:30 or after 15:00 (a bar that straddles 15:00 is null, it is not cut), and null when any minute from 08:30 through the bar's end is missing or incomplete. A bar that straddles 08:30 counts from 08:30. The trading day is the one of the bar's last minute. |
| `poc` | Point of control of the bar: the traded price with the most volume (sided prints) over the bar's minutes, from the minutes' per-price records. Tie: the price nearest the bar's `vwap` (above), then the lower price. Null when the bar has no sided volume. |
| `stackedBuy`, `stackedBuyLow`, `stackedBuyHigh` | The longest run of consecutive price levels (one tick apart) in the bar whose `buyImbalance` flag is set, by the footprint rule below at ratio 3 (`FOOTPRINT_IMBALANCE_RATIO`, the default of `get_footprint`), on the footprint built from the bar's minutes. `stackedBuy` is the run's length (0 when none); Low and High are its lowest and highest price (null when 0). On equal lengths the **higher** run is taken. |
| `stackedSell`, `stackedSellLow`, `stackedSellHigh` | The same for `sellImbalance`. |
| `stackedBuyVolume`, `stackedSellVolume` | The run's absolute size: the aggressive side's volume summed over the levels of that run (`stackedBuyLow` through `stackedBuyHigh`), `askVolume` (buyers lifting the offer) for the buy run and `bidVolume` (sellers hitting the bid) for the sell run, from the same footprint. The passive side at those prices is not counted. 0 when the run length is 0; null whenever the run is null (bar incomplete, per-price data unavailable, tick size unknown). |
| `stackedBuyVsNormal`, `stackedSellVsNormal` | The run's volume per minute of the bar, divided by the session's normal volume per minute before the bar, rounded to 2 decimals (`round(x × 100) / 100`): `(stackedBuyVolume / barMinutes) / normal`. The normal is `get_level_flow`'s `normal.volumePerMin` (`levelNormal`): the median `volume` of the complete minutes with volume > 0 of the bar's trading day (from its 17:00 CT start) before the bar's first minute, null with fewer than 5 such minutes (`LEVEL_FLOW.normalMinMinutes`); an even count takes the mean of the two middle values. Missing and incomplete minutes are left out, exactly as `levelNormal` leaves them out for `get_level_flow` (a feed that started mid-session, a recorder gap or a disconnect makes the sample smaller, not null); `normalMinutes` says how many minutes the median is of. The trading day is the one of the bar's last minute, so a bar that spans 17:00 CT has none before it: null. Null also when the run's volume is null, the normal is not above 0, the bar is outside the session reach of `cvd` (below), or the session read had a problem (a failed, unreadable or size-cut CSV read). 0 when there is no run and the normal is known. `sessionVolumeNormal` in `src/orderflow.ts`. |
| `stackedBuyMinRatio`, `stackedSellMinRatio` | The run's weakest level: the smallest ratio across the levels of that run (`stackedBuyLow` through `stackedBuyHigh`) by the flag's own diagonal comparison, `askVolume(P) / bidVolume(P − 1 tick)` for the buy run and `bidVolume(P) / askVolume(P + 1 tick)` for the sell run, from the same footprint, rounded **down** to 2 decimals (`floor(100 × num / den) / 100`, so 3.996 is 3.99 and a reader's "at least 4:1 on every level" is never passed by rounding up). Every level of a run is flagged, so each denominator is above 0 and the value is at least 3 (`FOOTPRINT_IMBALANCE_RATIO`); a level whose opposite side traded nothing is not flagged and so ends a run rather than entering it. Null when the run length is 0 or the run is null. `barReads` in `src/orderflow.ts`. |
| `normalMinutes` | How many minutes the VsNormal baseline is the median of: the count of the session's complete minutes with volume > 0 before the bar (`normal.minutes` of `get_level_flow`), given also under 5 (when the ratio is null). Null when there is no baseline: the bar spans 17:00 CT, is outside the session reach of `cvd`, or the session read had a problem. 0 means no counted minute yet (a bar at the session start, or none complete with trades). Compare the count with the minutes elapsed since 17:00 CT before the bar: a count well under that elapsed time is a partial sample (a feed that started late, a recorder gap), whose median can differ from the full session's (an RTH-only sample runs higher, so the ratio reads lower). A large count alone does not mean a full session. |
| `volumeVsRecent` | The bar's `volume` over the mean `volume` of the `RECENT_BARS` (10) spans of the bar's size just before it (`start − k × span`, k = 1..10, whether or not a bar exists there, as `windows`), rounded **down** to 2 decimals: `floor(100 × 10 × volume / Σ) / 100`, 1.5 = 150 %. Null unless every one of those spans is complete and starts at or after the 17:00 CT start of the session of the bar's last minute (no span of the previous session counts, so a bar has a value from its session's 11th bar on; a bar that spans 17:00 CT has none), and null when they traded nothing. They are spans, not returned bars: a complete minute with quotes and no trades counts as 0 though `get_bars` returns no bar for it. A bar over 136 minutes can never have its 10 spans and itself inside one session (25 h at most, the day the clocks fall back): for those `volumeVsRecent` is always null and no extra span is read (`recentSpansRead`); 2-hour bars have it only late in the session. It needs neither the tick size nor per-price data, and not the session reads: it is given at any age. The minutes read for the bars reach back 10 spans before the first bar (or the deepest window, if deeper), so the first bar of a request has its value too; when the recorder's JSONL read is cut at its size bound, a span it lost leaves the value null (the bar's own minutes are read first, newest first). A micro's bar uses its full-size contract's flow `volume`, never `v`. `recentVolumeSums` in `src/orderflow.ts`. |
| `windows["n"]` | `{ofiTrade, delta}` over the n spans ending with this bar (going back by span, whether or not a bar exists there): Σbv and Σsv over them. Both null unless every one of the n spans is complete. |

When `complete` is false, every other field is null (the new `cvd`, `rthCvd`, `poc` and `stacked*` fields too, the run volumes, their ratios and `volumeVsRecent` included: the completeness rule is the same, and `cvd`/`rthCvd` also need every earlier minute they sum). The footprint-derived fields (`poc`, `stacked*`) are also null when a minute's per-price records do not add up to its sided volume (per-price data unavailable); the `stacked*` fields are also null when the contract's tick size is unknown. The session minutes `cvd` and `rthCvd` need are read back to the session start exactly as `get_order_flow` does (live rows plus the recorder's CSV), and when the recorder's JSONL read for the bars' window is cut at its size bound the CSV is read for the whole window too. A failed or cut CSV read, or a failed session read, leaves those two null, is warned on stderr once per call, is named in `orderFlow.sessionNote` and shows in `orderFlow.recorded` (`error`, `truncated`); it never fails the bars.

**Bounded session reads.** `cvd` and `rthCvd` are given only for bars of the last 4 calendar days' sessions (`SESSION_READ_DAYS`): from the session that contains now's trading-day start minus 4 days (plus 2 h of slack for a DST change), which covers a weekend or a Monday holiday, up to 2 days after now's trading-day start (a bar's last minute must be at or after the first and before the second). Other bars have them null and `orderFlow.sessionNote` says so; it is present only when a bar falls outside, or a session read had a problem. The sums touch only those sessions' minutes, so the work does not grow with the age or the number of bars.

**Live history.** The live feed keeps 24 hours of minutes (`FLOW_LIMITS.historyMs`). A minute older than that is unknown, not an empty complete minute: live rows older than the kept history are not emitted, so a recorded row is used when there is one, and `cvd`/`rthCvd` are null when there is none.

**Tick size.** `poc` needs none; the `stacked*` fields need the contract's tick size. `get_bars` never waits for a tick lookup: it uses the cached tick size (the feed starts a bounded background lookup when it first subscribes the contract), and while it is not known the `stacked*` fields are null and `orderFlow.tickNote` says so.

**Micro bars carry the full-size contract's flow** (micro and mini are treated the same): the source contract is the same-expiry full-size contract, `flowSourceContract`: root `MNQ` → `ENQ` (NQ) and `MES` → `EP` (ES). Both roots are ProjectX's names in its contract ids and are **unverified** against the live contract list; an id the broker does not know is refused by the contract check and the bars get empty flow. Other contracts carry their own. `orderFlow` in the result names the source contract, the large-print threshold, the windows and the recorded read. Recorded minutes are read from the **source contract's** files, so MNQ and MES bars have recorded flow only when the recorder's `PROJECTX_FLOW_SYMBOLS` includes `ENQ` and `EP`.

**Time bound.** The flow part (the contract check, at most 2 s; the first subscribe, waited for at most 1 s, `BARS_FLOW_WAIT_MS`; the recorded read and the session read for `cvd`/`rthCvd`; no tick lookup is waited for) adds at most 3 s (`BARS_FLOW_BUDGET_MS`); past that the bars come back with empty flow and a note. The `History/retrieveBars` fetch itself keeps its existing request timeouts. A first call takes a subscription slot. When flow is unavailable (no feed, a refused subscription, the contract cap, the time bound, an error reading the minutes), every bar gets empty flow and `orderFlow.note` says why; the call does not fail.

**Bar boundaries.** The code takes each bar's `t` exactly as `History/retrieveBars` returns it, as the bar's open, and assumes the bar covers the whole UTC minutes `[t, t + span)`. It imposes no alignment of its own. How ProjectX aligns minute multiples (e.g. 5-minute bars on :00, :05, …) and hour bars (top of the UTC hour, or the session's 17:00 CT start), and whether a bar is cut at a session break, is **unverified**.

### Footprint (`get_footprint`)

Bars of `barMinutes` aligned to UTC (`floor(t / barMs) × barMs`), from the minutes' volume at price (sided prints only). Per price: `bidVolume` (sell aggressor), `askVolume` (buy aggressor). `buyImbalance` when askVolume(P) ≥ ratio × bidVolume(P − 1 tick) with a non-zero denominator; `sellImbalance` when bidVolume(P) ≥ ratio × askVolume(P + 1 tick); null without a tick size. POC: the price with the most volume; a tie goes to the price nearest the bar's VWAP, then the lower price. A bar is complete only when every minute is. Prices are the contract's raw prices.

## At-level values (`get_level_flow`)

The tape and the book at given prices since a given time, for the trading harness's armed entries (its
`docs/BROKER-MCP-INTERFACE.md`, `get_level_flow`, defines the keys; `get_server_config.levelFields` holds the words).
The computation is pure (`src/levelflow.ts`) over the feed's bounded tick history (`PrintTape`, 250,000 prints, and
`ChangeTape`, 500,000 book changes, columnar: about 23 MB per contract, kept only by MCP servers (`levelTape`), allocated on
a contract's first `get_level_flow` call, for at most 2 contracts (a third takes the slot of the one asked least recently, which starts over); nothing before that first call is kept, so its window is
incomplete). A level the `Book` prunes past `MAX_BOOK_LEVELS` is recorded as a removal (a level change).

- **Inputs.** `prices` (1-8, each snapped to the nearest tick: `levelPrice`), `since`, `until` (default and at most
  now minus `LEVEL_FLOW.settleMs`, 2 s: a print stamped before `asOf` has had that long to arrive), `bandTicks` (0-8, default 2). A micro reads its full-size contract (`flowSourceContract`). The window is
  `[since, asOf]`, at most 240 minutes; prints are filtered by exchange time, book changes by receive time.
- **Prints** (sided by the flag): `atBuy`/`atSell` exactly at P; `nearBuy`/`nearSell` within the band; `highTicks`/`lowTicks`
  the window's extremes in ticks from P; `approach` from the last print received at or before `since`, only inside the
  live interval covering the window (none across a gap); `progressTicks` past P in
  the approach's direction (at: the larger side); the largest print in the band (first of equals); `delta30s`/`delta60s`
  buy minus sell in the band over `(asOf - 30 s, asOf]` and `(asOf - 60 s, asOf]`, not limited to the window.
- **Book** (the `Book`'s level changes at P, with their prevSize, in order): `added` = the sum of increases;
  `pulled` = the decreases minus the volume traded against the side at P (sell for the bid, buy for the ask), at least 0;
  `refilled`: walking the changes, a decrease adds to what is owed and an increase refills what it can of it, the total
  capped at the volume traded against the side at P. A Best/NewBest sweep's removals are decreases like any other.
  `restingBid`/`restingAsk`: the book at `asOf` (the current book; for `until` before the newest change, rebuilt by undoing the
  later changes' sizes back to their prevSize; unknown, null, after a reset or with the history dropped).
- **Baselines** (`normal`, basis `session`): the session's complete minutes with trading before `since`'s minute (live
  plus recorded): the medians of volume and of |bv - sv| per minute, the mean print (volume / trades); at least 5 minutes
  or null. `restingPerLevel` = the median size of the 10 best levels of each side at `asOf` (the current book only).
  Ratios are rounded to 2 decimals and null when their base is null or 0.
- **Complete** only when: the at-level history started before the window; no silence over 10 s touches it and a hub
  message came within 10 s of `asOf`; the median print delay is at most 2 s (live only: history has no receive time);
  the trade subscription's live interval covers `[min(since, asOf - 60 s), asOf]`; the book was
  valid from before `since` and no reset or disconnect came after `since`; neither history dropped anything the window
  needs; no print in a band lacked a side, an opening auction print excepted (it is in no side's values). `note` lists what failed.
- **Golden vector** `level-flow.json`; the words `vectors/config/level-fields.json` (schema
  `projectx-level-fields-vector/1`). backtester-mcp reproduces both.

## What history lacks

backtester-mcp's job is to approximate these live behaviours from MarketTick data and to say how close it gets:

| Live | History (MarketTick NQ, 2021-05..2025-11) | What backtester-mcp has to do |
|---|---|---|
| Trade side from the exchange's flag (`type` 0/1) | No aggressor flag (L1 `type` 2 = trade) | Infer it, e.g. the quote rule against the L1 touch in force strictly before the print (≥ ask buy, ≤ bid sell), else the tick rule; measure agreement against recorded live minutes. |
| Prints by exchange time, ms precision | `ts` in µs UTC (tz-naive) | Truncate to ms before bucketing, to match. |
| Book, `ofiQuote` and `bookImbalance` by receive time | Exchange time only | Use exchange time; receive latency is not recoverable. |
| L1 state for `ofiQuote` = the live book's best levels, one per depth message | An L1 stream with every touch change (`type` 0 bid, 1 ask) | Decide whether to conflate touch changes to match the live message granularity; compare per-minute event counts with recorded live data. |
| A full price-keyed book from `GatewayDepth` DomTypes, top 5 levels | L1 touch + L2 `depth` = rank among non-empty levels behind the touch (MBP-10), add/update/remove | Keep the book keyed by price, level 1 from L1, levels behind from L2 (strictly outside the touch); take the top 5. |
| L2 always present while subscribed | An L2 gap of about 40 days (2024-08..2024-11) | `bookImbalance` null there (and `ofiQuote` too, if it is built from the book). |
| Completeness from subscription, settle, silence and the quote-volume cross-check | No subscription or quote-volume feed | Use its own coverage facts: data present, file gaps, the roll mask; keep rule 5 (no bad timestamps, no sideless volume). |
| The opening auction print: the trading day's first print, sideless, from a feed live since 17:00 CT | No flag, so the first print of a session has no side to infer (no earlier quote or trade): it is sideless | Apply the same rule to the inferred sides, anchored on 17:00 CT (18:00 ET), never on a file boundary or a reset at 00:00 ET; the data present from the session's start stands for "live from the trading-day start". |
| One contract per expiry; the recorder switches at the trading-day start when the active contract changes | Continuous NQ files; the roll at 00:00 ET on roll Mondays | Mask the roll; keep the session start at 17:00 CT (18:00 ET). Files are cut at 00:00 ET: stitch them. |
| Raw prices | Possibly back-adjusted bar prices | Apply the offset to price fields only (`vwap`, `high`, `low`, footprint prices), never to volumes or OFI. |
| MNQ bars carry NQ (`ENQ`) flow; MES bars carry ES (`EP`) flow | NQ only | Use NQ flow for MNQ, as live does. |
| Flow for every contract the broker lists | No flow for any contract but NQ (no ES, so none for MES either) | Serve no flow (empty, `complete: false`) for other contracts rather than borrow NQ's. |
| Bar `t` as `History/retrieveBars` returns it; each bar covers `[t, t + span)` in whole UTC minutes (ProjectX's alignment of minute multiples and hour bars unverified) | Bars built by backtester-mcp | Build the same `t` as ProjectX for every bar size (check against recorded `get_bars` output), then sum the same minutes. |

## Golden vectors

`vectors/*.json` are generated from today's code (`npx tsx test/gen-vectors.ts`) and checked by `test/vectors.test.ts`. Regenerate them only for an approved change to the live computation.

`vectors/config/bar-fields.json` (schema `projectx-bar-fields-vector/1`, outside the flat `vectors/*.json` set so the flow-vector runners never read it) is `get_server_config`'s `barFields` text: `{ config: { largePrint }, barFields }` at the default threshold 10 and at 25. It is generated by `npx tsx test/gen-bar-fields.ts` and checked by `test/barfields.test.ts`; backtester-mcp copies it and checks its own words against it. Regenerate it only for an approved change to the words.

The words cover twenty-three fields, including `flow.ofiQuote` (owner-approved 2026-12-02) and, after the first eleven, `flow.stackedBuyVolume`, `flow.stackedBuyVsNormal`, `flow.stackedSellVolume`, `flow.stackedSellVsNormal` (owner-approved 2026-12-14: the order flow book's rule that a stacked imbalance is read with its absolute volume; a 10:1 on 12 contracts is noise, a 3:1 on 300 at a structural level is not) and `flow.normalMinutes`, with the final words of all five (approved 2026-12-15 under the owner's delegation of the open review decisions, "Decide on open issues as quant": `normalMinutes` came out of the adversarial review, not the 2026-12-14 approval). The trading harness prints `prompt.brokerFieldsShown` entries (11 as shipped), so it prints the five only once it raises that to 16. After them come seven more (owner-approved 2026-12-15: the order flow book's stacked-imbalance setup, Ch.8, and its absorption and break of structure, Ch.9): `flow.stackedBuyLow`, `flow.stackedBuyHigh`, `flow.stackedSellLow` and `flow.stackedSellHigh` (the run's price zone, served before without words), `flow.stackedBuyMinRatio` and `flow.stackedSellMinRatio` (the book's "at least 4:1 on every level"; the run flag stays at 3), and `flow.volumeVsRecent` (the book's "at least 150 % of the last 10 candles"). They are appended, so no described field moves; the harness prints them only once it raises `prompt.brokerFieldsShown` to 23. `flow.complete` gained its opening auction sentence on 2026-12-15 (the owner's P1: order-flow reads correct and complete, the opening auction print counted in volume only and not a gap). `flow.imbalance` (the time-averaged top-5 L2 book imbalance) is deliberately **not** described: the L2 book is not a verified reconstruction (in the recorded data depth-1 is one tick behind L1), so describing it would invite reading an unreliable field. `test/barfields.test.ts` pins that decision; describing it needs a new owner decision.

| File | Covers |
|---|---|
| `trade-fields.json` | Flag sides (0, 1, other, missing), delta, volume, trades, vwap, high, low, maxPrint, large prints at two thresholds, ofiTrades, sideless minute incomplete, `get_trades` |
| `book-fields.json` | The L2 book rules, `ofiQuote` (CKS on depth messages), time-weighted `bookImbalance`, an empty side, `get_market_depth`, `get_top_of_book` |
| `completeness.json` | First partial minute, a silence over 10 s, a trade-feed mismatch, a bad timestamp, a late print, a disconnect with a replayed print |
| `rth-reads.json` | `get_bars` `rthCvd` around 08:30 and 15:00 America/Chicago on a CDT (2026-10-13) and a CST (2026-12-01) trading day: ends at 08:30 (null), from 08:30, straddles 08:30 (an hour from 08:00 and a 3-minute bar from 08:28 count from 08:30), ends exactly at 15:00 (the full regular-session sum), straddles or starts at 15:00 (null); `cvd` null (the feed starts mid-session); `poc` and `stacked*` at tick 0.25 |
| `level-flow.json` | `get_level_flow` at a support approached from above: volume at and near the price, progress, resting size, added/pulled/refilled, a NewBestBid sweep, the largest print, 30 s and 60 s delta, the baselines and ratios; an off-grid price, the micro, a window ending before now (book rebuilt at `asOf`), band 0, a window before the subscription (incomplete) |
| `bars-and-session.json` | Cumulative delta from the 17:00 CT session start, `get_footprint`, `get_bars` with `includeOrderFlow`: MNQ → NQ; 5-minute bars with 2- and 3-bar windows; bar `ofiQuote` and the plain mean of minute `bookImbalance` (minutes with unequal defined time); a quiet complete 1-minute bar (vwap and ofiTrade null); a window reaching before the first returned bar; hour bars |
| `opening-auction.json` | The opening auction print from a feed live before 17:00 CT: two sideless prints at the trading day's first print time (in `volume` and `auctionVolume`, not in `bv`/`sv`), the minute complete, `cumDelta` and bar `cvd` from 17:00 CT, the micro's bar, `get_level_flow` at the opening price complete (the opening print its largest print, with no side) and a window after it whose 60 s delta reaches over it; a later sideless print (incomplete, `cumDelta` and `cvd` null from it) |
| `opening-auction-flagged.json` | A flagged first print: it keeps its side, and a sideless print at its exchange time is a gap (the minute incomplete) |
| `opening-auction-silence.json` | No hub message from 12 s before 17:00 CT until the first print 1 s after it: the first print, sideless, stays sideless (the minute incomplete) |
| `opening-auction-skipped.json` | A trade item skipped as malformed before the first print: the first print, sideless, stays sideless (the minute incomplete) |
| `opening-auction-mismatch.json` | 300 contracts on the quote feed in 17:00 CT's minute that the trade feed never delivered, then a sideless first print: the minute incomplete (`tradeFeedMismatch`), `cumDelta` null, `get_level_flow` over the print incomplete |
| `opening-auction-late.json` | A feed subscribed 1 s before 17:00 CT, within the 2 s grace (`FINALIZE_GRACE_MS`): its first print, sideless, stays sideless (`sidelessVolume`, the minute incomplete) |
| `stack-zone.json` | `get_bars` stack zone, smallest ratios and `volumeVsRecent`: ten 20-contract minutes from 17:00 CT after a previous-session minute, a buy run at 100.25-100.75 on 1,299 contracts (ratios 4, 5 and 3.996: `stackedBuyMinRatio` 3.99 rounded down; `volumeVsRecent` 64.95), a sell run at 100.25-100.5 (ratios 5 and 4: 4; 0.58), a bar whose 10 reach into the previous session (null), an incomplete bar (all null), and the buy run's bar asked alone as MNQ (its 10 are read though no bar of the request is among them) |
| `stacked-runs.json` | `get_bars` `stackedBuyVolume`/`stackedSellVolume`, their VsNormal and `normalMinutes`: a heavy minute of the previous session (never counted), then six baseline minutes of 80 to 130 contracts from the 17:00 CT start, a 10:1 on 10 contracts (0.1, against the even-count median 105), a 3:1 two-level run on 300 a level (600, 6), a sell run on 120 (1.14), no run (0 and 0), a bar with under 5 baseline minutes (ratio null), an incomplete bar (all null), and a 5-minute MNQ bar (NQ's flow; the run volume per bar minute: 0.6 and 0.24) |

### Format (`schema: "projectx-orderflow-vector/1"`)

```json
{
  "schema": "projectx-orderflow-vector/1",
  "name": "trade-fields",
  "description": "…",
  "env": {},
  "tickSize": 0.25,
  "steps": [
    { "at": 1791842530000, "call": { "tool": "get_order_flow", "args": { "contractId": "CON.F.US.ENQ.Z26", "minutes": 1 } }, "expect": { "…": "…" } },
    { "at": 1791842532000, "hub": "quote", "contractId": "CON.F.US.ENQ.Z26", "payload": { "lastPrice": 100, "volume": 1000, "timestamp": "…" } },
    { "at": 1791842532000, "tick": true },
    { "at": 1791842581000, "hub": "trade", "contractId": "CON.F.US.ENQ.Z26", "payload": [{ "price": 100, "volume": 12, "type": 0, "timestamp": "2026-10-12T22:03:01.000Z" }] },
    { "at": 1791842600000, "hub": "depth", "contractId": "CON.F.US.ENQ.Z26", "payload": [{ "type": 2, "price": 99.75, "volume": 10, "timestamp": "…" }] },
    { "at": 1791843020000, "hub": "down" },
    { "at": 1791843070000, "hub": "resubscribed", "kind": "trades", "contractId": "CON.F.US.ENQ.Z26" },
    { "at": 1791843080000, "restBars": [{ "t": "2026-10-12T21:55:00.000Z", "o": 100, "h": 100.5, "l": 99.75, "c": 100, "v": 1 }] }
  ]
}
```

- `at`: the receive clock (epoch ms), never decreasing. Every step happens at its `at`.
- `hub`: a market-hub push in the hub's own payload form (`trade` = GatewayTrade items, `depth` = GatewayDepth items, `quote` = one GatewayQuote), a disconnect (`down`), or a subscription confirmed again (`resubscribed`). Pushes for a contract before its first tool call are ignored, as live.
- `tick`: one maintenance pass (the feed finalizes minutes; live runs it every 5 s).
- `call`: an MCP tool call at `at`, with `expect` = the exact JSON result. The first call for a contract subscribes it, and the hub confirms each feed at once.
- `restBars`: what `History/retrieveBars` returns to `get_bars` calls from that step on (none before the first such step).
- `env`: server environment; `tickSize`: what the contract lookup returns.

How backtester-mcp uses them: replay each vector's pushes through its own conversion of the same events (trades with a side from the flag, since the vector has one; depth and quotes stamped at `at`), and compare the **flow fields** of every `expect`: the rows' fields in [Per-minute fields](#per-minute-fields), `cumulativeDelta`, footprint bars and `get_bars`' `flow`. Integers must match exactly; floats to 1e-9. `coverage.live` describes projectx-mcp's own subscription and need not be reproduced, but `complete` must match.

## Open questions

- The GatewayTrade `type` mapping, the DomType enum, the payload fields the `ENQ` and `EP` roots for NQ and ES, and ProjectX's bar alignment are unverified against real pushes and the live contract list (README, "Unverified against the live hub").
- `bookImbalance` in a bar is a plain mean of minute means; recorded rows carry no weight, so a time-weighted bar mean would need a new recorded field.
- How well inferred sides match the flag on NQ is unknown until backtester-mcp measures it on recorded live minutes.
