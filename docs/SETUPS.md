# Saved setup versions — 0.23.0 source

Settings → Strategy contains the setup library. Save the accepted trading
configuration under a name, add a new immutable version, rename a setup, delete a
setup you no longer need, copy a selected version, apply it while stopped, or
import/export its JSON definition.

A setup contains strategy, symbol, signal timeframe, market timeframe,
indicator/entry parameters and sizing/risk limits. It never contains wallet
addresses, signing/API keys, bot/server tokens, proxy URLs, balances, positions,
journals, execution ownership, theme, language, Paper/Auto mode or dry-run state.
Import rejects unknown fields rather than treating a settings/profile file as
a setup. Importing and copying creates a new setup identity; it does not modify
an existing history or automatically apply/start it.

Saving captures accepted settings and selects that saved version without
changing the trading configuration. Applying a different version uses a durable
`setup-activation.json` intent: startup finishes an interrupted activation before
creating the Engine. If rollback cannot persist, commands and handoff remain
blocked until recovery. A well-formed imported symbol must also be listed for
the current executor before it can be applied.

## Applying and recording

Applying a version requires a stopped executor without an open position,
preparing/unknown order, active test round, pending final settlement or losing
series. It does not reset a series, erase daily losses, change execution owner,
switch Paper/Auto or disable dry run. Use the explicit existing New series flow
when appropriate, not setup activation as a way around a lock.

Saved versions are append-only. Editing the live settings does not rewrite the
saved version. A modified setup has a new configuration fingerprint; each new
trade captures the actual allowed configuration and its named-version identity
at preparation, so changing the selected setup never relabels an existing bet.
CSV carries setup identity/version/fingerprint, and old untagged trades remain
unattributed rather than guessed.

## Renaming and deleting

A setup can be renamed at any time, including while trading runs: only the label
moves. The newest version carries the setup name, so it is the one that changes;
older versions keep the label they were saved with, and no settings, fingerprint
or version number is ever rewritten. Parameter changes are still a new version,
never an in-place edit, so a booked trade can never point at different settings.

Deleting removes the setup and its whole version history. The active reference is
cleared with it, and the confirmation dialog says so before anything is removed.
Deleting the setup that is currently trading is refused (`execution_busy`) while
a position, pending order or test round is open; stop and resolve it first. A
booked trade keeps its captured attribution, so the journal and CSV stay readable
after the setup is gone.

## Editing a saved version

Settings → Strategy → library → **Edit** opens the selected version as a draft. It
lists the fields that decide trades (stake, ladder, sizing, the two averages, the
confirmation filters, the risk caps, entry style and timeframe) filled from that
version. Saving writes a **new version** of the same setup and does not apply it:
the running session keeps its settings and its attribution, and you apply the new
version when you want it. This exists because applying a setup is refused while a
position or a series is open, so otherwise a variant could only be prepared by
stopping the engine.

Fields the editor does not show (`fixedStakes`, notifications, `dryRun`, wallet
settings) are carried over from the version untouched. The store validates the
result exactly like a saved live setup, so an out-of-range value is rejected with
the field name instead of being written.

Because the set of saved fields grows with the app, a version written by an older
build is upgraded when the library is read: fields it did not have (for example
`entryStyle` and `holdSeconds`, added in 0.30.0) take their defaults and the
fingerprint that now covers them is recomputed and written back once. Without that
step an old library would fail validation and take every setup with it.

A deletion leaves a tombstone (`deleted: [{ id, at }]`, capped at the last 200) in
the library file. The handoff merge is a union, so without the marker a removed
setup would simply come back from the other device; with it the merge drops the
setup on both sides and clears an active reference that pointed at it. A library
written by an older build has no `deleted` key and still validates — it just
cannot express a removal. Saving a new version over a deleted id is an explicit
decision to keep the setup and lifts its tombstone.

## Timeframes and live markets

Signal timeframe and market expiration are separate fields in the definition.
The current execution policy requires them to be equal: closed signal candle S
enters the corresponding next round S+1. Mixed signal/expiration strategies are
not implemented; imports cannot quietly change that rule.

Paper retains all supported Binance chart intervals, including 1h and 4h.
Auto uses verified 5m/15m mappings and additionally 1h/4h for BTC, ETH, SOL and
XRP. DOGE, BNB and HYPE remain limited to the existing 5m/15m mappings. Listing
a chart interval is not evidence of a tradable round; a missing/closed round
never falls back to another timeframe.

Public Gamma checks on 2026-10-07 established:
- `btc-updown-4h-1791331200` (also ETH/SOL/XRP): UTC 00:00–04:00, Up/Down,
  accepting orders, Chainlink asset/USD TWAP-60s stream rules.
- `bitcoin-up-or-down-october-7-2026-12am-et` (also Ethereum/Solana/XRP):
  UTC 04:00–05:00, Up/Down, accepting orders, Binance 1h open/close rules.

Current hourly slugs use `<asset>-updown-1h-<unixStart>` and the asset's
Chainlink 60-second TWAP. A missing epoch slug permits the historical
ET-labeled Binance contract only if its exact UTC interval matches. Distinct
epochs distinguish repeated ET clock hours. Current 4h markets use Unix
starts on the venue's Eastern Time schedule, which can differ from the
Binance UTC chart. Discovery checks the expected ET-aligned start and can
try an exact legacy UTC-bucket slug after an explicit 404. Gamma's returned
slug, UTC start/end, distinct Up/Down token IDs, settlement source and
comparison rule must agree. Missing or unverifiable rounds are not filled
in with a different timeframe or settlement feed.

A manual current-round quote can use the venue's shifted window. Strategy
quotes tied to a chart candle require the exact same opening time, so a
UTC-based 4h strategy does not silently trade a different window in winter.
This does not realign the strategy's candle data or change the independent
Binance-versus-Chainlink price semantics. The four-hour schedule is based
on observed venues, not a guarantee of listings around future DST changes.

Reference: [Gamma market discovery](https://docs.polymarket.com/market-data/discover-markets).
Real-money results still follow the final venue checks described in
[RECONCILIATION](RECONCILIATION.md), not a Binance-only settlement assumption.

## Persistence and handoff

The setup library travels with the trading book in a confirmed Zero Mode
handoff, and is included in full-data backups. Setup JSON export transfers one
definition only, never account credentials or ownership. Preserve the complete
data directory during upgrades; do not hand-edit IDs, fingerprints or version
history. Older binaries do not understand this metadata or the expanded live
timeframe mapping. Follow [OPERATIONS](OPERATIONS.md) for stopped backups and
compatible rollback.
