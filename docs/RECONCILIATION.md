# Live-order and final-settlement reconciliation

Real-money Polymarket orders and results are fail-closed. The engine records a
durable intent (including client order ID, side, requested amount, round,
strike, timing, and fee schedule) before POST. The broker may attach a
read-only order hash/token/market identity through
`journal.attachOrderEvidence(clientOrderId, evidence)` immediately before the
POST. The journal allowlists identity and pricing metadata; signatures,
private keys, API credentials, and raw signed payloads are never persisted.

If the POST outcome is unknown, the pending marker survives restart and blocks
entries, mode changes, and handoff. `inspectPendingOrder()` performs a fresh
authoritative read without changing engine state. `resolvePendingOrder({
clientOrderId, orderId, confirm: true })` performs its own fresh inspection;
caller-supplied order details are never trusted. Only a valid `filled` result
with matching order identity and execution evidence is restored as a durable
`order_sent` (or `test_order`) before the pending marker is removed. Partial
fills are restored using actual filled amount, shares, price, and fee. A
not-found response alone, API outage, mismatch, malformed fill, or missing evidence
leaves the marker blocked. Successful resolution leaves trading stopped and
requires an explicit Start. For resting entries, a cancellation receipt alone
does not prove zero fills. If the final order read cannot confirm an unfilled
terminal status and confirmed trades cannot prove a fill, Auto pauses with the
pending lock intact rather than skipping the round.

Inspection calls authenticated `GET /data/order/{orderID}` and
`GET /data/trades?id=...&maker_address=...`. It checks the wallet, token, order
hash, terminal status, confirmed taker or maker trades and exact matched-size coverage.
For GTC entries, verification uses the signed collateral (not rounded cents),
limit and fee schedule. A fill can beat a cancellation or precede confirmation.
If the first post-cancel read cannot yet prove a zero fill, the engine reads up to five
times in total before round close, without repeating the POST or cancellation.
A late match goes through normal trade verification. An inconclusive last
read adds a `resting_unverified` diagnostic and retains the pending lock.
After observing a match, the engine can check up to five times without another
POST. Stop cancels further retries, not the pending lock.

After round close only, a purged order (empty or 404) or a terminal order
with a positive matched size but missing trade links can be checked against
the wallet's paginated trades. Only confirmed fills for the exact order hash
count. They must cover any observed fills and agree with a known final size.
An empty history or stalled pagination never proves cancellation.

Fees are derived per fill using the reported fee rate and the saved exponent;
this is not a separate on-chain fee-receipt verification. Missing fee metadata,
non-final trades or inconsistent amounts remain blocked. No estimate based on
side/time/stake is accepted as order identity.

For real-money strategy positions, the Binance close is only stored in a
durable `settlement_provisional` checkpoint. It does not update P&L, risk,
series progression, reports, or `settled` notifications. The open position
continues to lock new entries and execution handoff. A bounded, unreferenced
poller asks the broker for the authoritative Polymarket outcome; unresolved
results survive restart and polling is independent of Stop. Once resolved, a
single durable `settled` row tagged `settlementStatus: "final"` and
`settlementSource: "polymarket"` applies the actual outcome to P&L and risk.
The authoritative outcome determines whether remaining shares pay out. The
whole position's net P&L, including confirmed partial sales and fees,
determines the ladder result. This deliberately waits rather than replaying
later trades after a correction.
Finality requires `closed: true`, `umaResolutionStatus: "resolved"`, exact
binary 0/1 prices and the original held token in the requested round. A closed
market, a proposed result or a quote of 0.99 alone is not proof. The trading
session is paused while waiting (`final_settlement_pending`): no new entry is
made before the real result is applied to P&L and the series. If the session
was trading when the wait began — or Start was asked (with the real-money
confirmation) during the wait, as the server does after a restart — it starts
again by itself once the final result is in, through the ordinary Start with
all of its checks (halt, daily limit, proxy, region, candle source). It does
not start again after an explicit Stop, a series halt, another pause or a
failed settlement; a refused resume is logged as `auto_resume_refused` and
notified. The server keeps its restart intent only for an armed wait
(`autoResumePending` in the snapshot). Stop cancels that intent, not the
settlement. If Polymarket was already unreachable when the round ended,
the watchdog resumes its connection and region checks after the result.
A late network response cannot resume trading while a result is pending.
After the final result is applied the resume uses the ordinary Start, then
evaluates the latest closed candle once for the next ladder step. The entry is
placed only when that candle still meets the strategy, its round remains open
and no other bar was handled by the resumed session in between. A result that
arrives after the next round has closed is journaled as
`expired_settlement_signal` and does not chase the missed round; no setup,
a series halt or the daily limit also leaves the ladder without a new entry.

Checking the result from the desktop or Telegram does not consume the
background retry budget. A pending result is not a failure. If the resolver
is already polling, the check reports that the result is still pending.
An uncommitted final checkpoint cancels auto-resume and keeps the position
locked. Check storage and retry settlement before a new Start.
After bounded failure the durable provisional position remains blocked; a
later reconciliation attempt or restart can resume checks. Paper and dry-run
settlement still uses the Binance candle immediately. If the result cannot be
checkpointed, the position and ladder remain unchanged and trading pauses. A
result already saved in the checkpoint is not reapplied after an audit-log
append failure or restart.

The Engine exposes `finalPending` in snapshots. Consumers must display it as
unresolved, not as a win/loss. Live statistics and exports exclude explicitly
non-final rows and include authoritative final rows. Historical live rows
already booked by older releases remain included for risk continuity and are
labelled `legacy` / `legacy_binance` in CSV. Paper and dry-run statistics are
unchanged.

Upgrades should be performed while stopped with full backups. Existing live
positions retain their token identity from the journal; older entries without
that identity are not guessed and can remain blocked. Secrets encrypted in the
new format cannot be read by old binaries: rollback means stopping both sides
and restoring a compatible complete backup, not installing the old application
against the new data directory.

### Confirmed cancellation without a fill

If the venue returns the exact saved buy order (hash, maker, token and side),
a final canceled status, an explicit zero matched quantity and an explicit
empty associated-trades list, the Desk reconciliation panel offers **Release
canceled order**. Confirming rechecks the evidence before saving the release.
A timeout, missing order, missing trade list, or conflicting fill evidence
keeps the lock. The release does not submit another order, book a position,
change the ladder, or start trading. If clearing the pending file fails after
the release has been saved, the same reconciliation can be retried after restart.
