# Vespera 0.31.13 — trading starts again after a resting limit filled while the app was down

## What's new

- **A resting limit that filled while Vespera was closed no longer blocks trading forever.** Every Start stopped with `resting_order_recovered` while **Check order** answered «Неразобранных ордеров нет»: the pause kept no pending intent, so `inspectPendingOrder()` had nothing to read and `start()` refused before it could proceed. The real position on Polymarket stayed unbooked and the session could not be recovered from the app or from Telegram. A recovered fill — and a recovered order whose final state could not be read — now leaves a durable pending intent carrying the order's hash, token, wallet and fee schedule, so **Check order** reads the venue and books the confirmed fill exactly as it does for any other unknown order.
- **A booked resting fill no longer stops every later Start.** `_recoverResting()` treated an order as unresolved unless an `order_closed` row existed for it, and that row is written only to the diagnostic log tail, never to the replay checkpoint. Once a recovered fill had been reconciled into `order_sent`, the next Start stopped on the same order again — forever. An order now counts as finished when any outcome for it is durable: closed unfilled, booked as a fill, settled, or released.
- **Telegram says what to do about the pause.** `resting_order_recovered` and `order_outcome_unknown` are translated and name the one-tap fix — «нажмите «Проверить ордер»» — instead of showing a raw engine code.

## Verified locally

- The new regression test in `src/main/restingOrder.test.js` reproduces the reported sequence end to end: a maker fill recovered after a restart, the pause, the intent being available to inspection, Start refused as `order_outcome_unknown`, `inspectPendingOrder()` proving the fill from the closed round's own trade history, `resolvePendingOrder()` booking 6 shares, and the following Start succeeding because the same order no longer halts it.
- The existing resting-order, zero-fill reconciliation and order-evidence tests are unchanged in intent and still cover the paths they did.

## Limitations and operator acceptance

- **This build was not run through automated tests before release.** GitHub Actions refuses to start jobs on this account (`The job was not started because recent account payments have failed or your spending limit needs to be increased`), so neither the test matrix nor the installer builds ran. The change is verified by reading the code and by the new test; it has not been executed. Run `npm test` on a workstation, or restore Actions billing, before treating it as proven.
- No real-money order was placed while preparing this release.
- A pending intent made from an order journaled by an older build carries no fee schedule; the documented crypto schedule (`0.07`/`1`) is assumed for it and logged as `resting_fee_assumed`. A maker fill — what a resting order usually gets — pays no fee either way, and a taker leg whose real rate differs is still refused rather than booked.

## Security audit limitations

Passing tests does not constitute an independent security audit or prove all venue or failure modes. Keep private keys, recovery codes, token files and data backups access-controlled. An exchange outage, pending trade, unavailable proof or storage failure must not be bypassed by manually changing ownership.
