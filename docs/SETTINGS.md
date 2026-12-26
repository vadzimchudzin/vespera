# Settings and stake limits — 0.21.0

## Navigation

The form has six task-oriented sections: Strategy, Stakes & risk, Execution,
Polymarket, Telegram and Interface. Navigation preserves the mounted inputs;
hidden sections do not discard drafts. Credentials and service actions have
their own controls, separate from trading settings. The risk plan belongs
next to sizing and limits, not server credentials or visual preferences.

See the [Russian settings reference](SETTINGS_RU.md) for the full inventory.
See [Telegram](TELEGRAM.md) for access requests and administrator onboarding.

## Sizing modes

| Mode | Next stake | Limitations |
| --- | --- | --- |
| ×2 | Base × 2^(step − 1) | Outcome prices and fees mean a winning step may not recover the series. |
| Fixed | The dollar amount at the current ladder step | Entry price never increases that amount. A stake cap may lower it. No guaranteed recovery. |
| Recover | Base + prior losses / net winning profit per dollar | Uses the current quote and fees. Expensive outcomes can cause very large stakes; use limits. |

Enter Fixed amounts with decimal points, separated by commas, semicolons or
new lines, for example `5, 10, 20, 40`. There must be 1–20 positive amounts,
each from $0.01 to $1,000,000 in cent increments. The new-profile ladder is
`1, 2, 4, 8, 16, 32`, but the default sizing mode is ×2. Base defaults to
$1.00 ($0.01–$1,000,000), and maximum steps defaults to 6 (integers 1–20).
In Fixed mode those two inputs are disabled: base becomes the first amount
and maximum steps becomes the ladder length. The effective values are saved
and survive restart. Switching away from Fixed alone keeps those values until
you edit them. Settlement uses the whole position's net P&L after fees and
any confirmed partial sales: a nonnegative result (including break-even)
resets to step 1, a negative result advances the ladder or halts it at its
loss limit. The winning side determines payout, not the ladder result.
Live waits for the authoritative venue outcome; a provisional Binance result
never moves the ladder. A skipped or confirmed zero-fill order does not
change the ladder. Once the final result is applied, the next ladder step is
evaluated once on the latest closed candle if its round is still open; a round
that is already over is skipped (`expired_settlement_signal`) and no older
setup is traded retrospectively.

The first upgrade keeps the existing sizing mode; it does not automatically
switch a live account to Fixed. Existing valid settings are retained. Legacy
out-of-range numerical values are clamped on load; new invalid saves are rejected.

## Limits and preview

Max stake, max series loss and daily loss limit each default to zero (off)
and accept $0–$1,000,000,000 in cent increments.

- **Max stake:** caps the stake, excluding fees. A cap may prevent recovery.
- **Max series loss:** accumulated series loss plus the prospective stake and
  fee must fit. Zero disables this limit. A refusal pauses before entry and
  does not advance the series or reduce the stake to fit.
- **Daily loss limit:** applies to net realised P&L, separately by Paper,
  dry run and live book. The prospective stake and fee must fit the remaining
  headroom. The day follows the executor's local timezone. Today's settled
  rows are protected from the rolling replay cap, including recent rows that
  may still count as today after a handoff to another timezone. Starting a new series does not clear this
  total; Reset Paper starts a new virtual book. The replay checkpoint also
  retains recent settlements across a handoff so the receiving executor can
  recompute P&L for its own local day.
- **Max entry price:** a limit between 0.05 and 1.00; 1.00 disables it.
  Lower values skip an expensive marketable quote or cap the price of a resting
  limit. This does not change the Fixed ladder itself.

Pre-entry checks and pause safeguards do not guarantee venue acceptance or a
fill. The venue can reject a locally valid order, for example if eligibility,
funding, or market conditions change. An ambiguous submission is not proof
that nothing was filled.

## The venue minimum lot

Polymarket enforces `min_order_size` in shares. Auto sizes from the actual
signed limit, not just the displayed ask. For marketable FAK the limit uses
book depth and slippage, capped by max entry price and aligned to the market
tick. Resting GTC uses its signed limit and its own quantity precision. A
five-share minimum at a signed limit of 0.72 needs $3.60 in notional before
fees, even if the displayed ask is 0.70.

- **Raise to the lot.** When needed, recompute the minimum at the amount's
  signed limit and precision. Raise the stake only when max stake and remaining
  series/daily budget permit it. The journal records `stake_raised_to_lot`.
- **Skip, do not stop.** When the cap or the budget forbids the lot, the round is
  skipped (`skip reason: below_min_stake`) with the exact minimum in the journal;
  the series does not advance and trading continues on the next signal.
- **Wait for the round's own book.** A quote with no asks at the round open is not
  the new round's price. The entry re-reads the book up to three times, 700 ms
  apart, instead of sizing and pricing the bet from the previous round.
- **Spend the wallet, never overdraw it.** When the wallet cannot cover the planned
  stake and fee but can cover the lot, the order goes out at the stake the balance
  supports (`order_sized_to_balance`). Below the lot there is no valid order at any
  size, and `insufficient_balance` skips that round.
- **Bounded patience.** One or two funding skips do not stop Auto; three in a row
  pause it with the venue's own message, so an empty wallet still surfaces instead
  of quietly skipping every round.

## Entry order: marketable or resting limit

Settings → Execution → **Entry order** picks how a signal reaches the book.

- **Marketable** (default) signs a FAK limit at the ask plus slippage, capped by
  max entry price and the tick. It pays what the book asks, takes whatever depth
  is there in one go, and kills the rest. This is what the app has always done.
- **Resting limit** signs a GTC order at its calculated limit price and leaves it on
  the book for **Hold window** seconds (5–600, default 45), never past the round's
  close minus ten seconds. If it has not filled by then it is withdrawn with
  `DELETE /order`. The round is skipped only if the final order evidence
  confirms it was unfilled; a cancel receipt alone does not prove zero fills.
  Any confirmed partial fill is booked at its actual amounts.

Resting entries trade differently on purpose: they never pay more than the limit,
and they can miss a move that runs away without them. They also hold the session
in `order_live` while they wait — Stop cancels within one poll (2 s), and a cancel
that fails pauses the session instead of trading on with an order nobody tracks.

Because a resting order can outlive the process, its hash is written to the
journal before the wait begins, together with its fee schedule. On the next start
the engine reads the last `order_live` and settles it first: nothing new is opened
until that order is withdrawn. If it filled while the app was down, the engine
stops with `resting_order_recovered`, keeps the order as a pending intent — so
**Check order** can read the venue and book the confirmed fill — and asks for that
check instead of guessing what the position is. Once the fill is booked, or the
round's result is recorded, the same order never blocks a Start again.

The plan shows a fresh series at the last available quote, or an explicit
0.50 estimate when no quote is available. It includes fees and stops at the
series budget. Actual future prices, fees and partial fills can differ. It is
not a guaranteed maximum loss or a profit forecast. Live execution rechecks
the refreshed order cost before submitting; external fees/account activity
must still be monitored on the venue.

## Auto readiness and long rounds

Before enabling real-money Auto, verify the actual signing key and funded
wallet on the intended executor. The account read, derived CLOB credentials
and dry-run signing do not prove live acceptance. `AUTO` is inference, not
ownership verification: for a Deposit Wallet confirm signer authorization
independently. An incompatible key, wallet or explicit wallet type fails the
signing identity check.

For a V3 quote, the app checks that Gamma, the order book and CLOB market
metadata agree on the market and token. Missing or invalid fee metadata
blocks the quote instead of falling back to estimated fees; an explicit
no-fee marker is accepted.

Verify the allowance for the exchange route reported by the actual market,
not an unrelated exchange. On V3 the live buy checks collateral approval for
the signed amount plus fee, and a sell checks approval for its conditional
position token. An insufficient or unknown V3 approval blocks submission;
Vespera reads approvals and does not grant or update them. Check the actual
funding, eligible route and permissions separately. Zero Mode uses the server's
direct network path, not the desktop trading proxy.

For 1h and 4h Auto strategy entries the venue round must start exactly at the
strategy candle's opening time. In New York standard time, an Eastern-aligned
4h venue schedule can be one hour out of phase with Binance's UTC-aligned 4h
candles. Even if a current quote or Test Order can find a venue round, Auto
skips a mismatched strategy entry rather than using another window. This is
not an end-to-end winter 4h Auto fix; do not count 4h discovery as verification
of 4h strategy execution.

## Indicator settings

- Fast average: 2–200 bars. Slow average: 5–500 bars and always above the fast
  period; adjusting conflicting periods raises the slow period automatically.
- SMA/EMA selects both indicator lines and signal calculations.
- Minimum opening: `abs(fast − slow) / ATR(14)`, 0–2 in steps of 0.05.
- Minimum cross: `abs(close − fast) / exchange tick size`, 0–2000 ticks.
- Confirmations: 0–10 additional qualifying consecutive candles; the sequence
  length is value + 1. Qualification follows the Full body switch.
- Chart refresh: 1–2000 ms. This throttles drawing, not strategy evaluation;
  signals still use closed candles.

## Editing and starting a new series

Trading settings cannot change during an open position, test-bet round or
order preparation/pending execution. Sizing settings cannot change after a
loss until the series ends or is explicitly abandoned. Cosmetic settings,
notifications and chart refresh remain adjustable.

Saving stake settings validates and persists; it never confirms or resets a
series. New Series and Reset Paper write a durable replay checkpoint before
changing the book or ladder. If that write fails, the current state stays
unchanged. To abandon a
losing series, Stop first, wait for any position to finish, and use New
series with confirmation. It does not recover money or erase daily losses.
An unknown live-order outcome cannot be cleared by this action; see
[RECONCILIATION.md](RECONCILIATION.md) for order and final-outcome reconciliation.
An inconclusive check does not clear the pending state. For an exact saved
buy that is conclusively canceled with zero matched size and an explicitly
empty associated-trades list, the Desk offers **Release canceled order**.
Confirmation rechecks the evidence and releases the lock without sending an
order, changing the ladder, or restarting trading.

## Upgrade and verification

Stop the application and back up its user-data folder before upgrading. No
new API key, server or database migration is required. Restore the matching
user-data backup with the old application if rolling back; old builds do not
understand Fixed mode or series budgets.

`npm test` includes all prior checks plus `settings.test.js` and
`settingsEngine.test.js`. UI verification uses the actual Electron renderer
with a disposable Paper profile, not production credentials. The managed
HTTP preview is a launcher status page, not a web version of the trading app.

## Verification

`src/main/settingsAudit.test.js` checks every setting end to end: the shared limits (edges accepted, outside and off-step values refused), the engine, a restart through the real host and settings store, the effect of each strategy setting on the signals of the same candles, and the binding of each window control to the shared limits. A new setting must be added to that test.
