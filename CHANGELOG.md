# Changelog

## V2money — main integration (unreleased)

- Integrates main through `b3980b8` without releasing a new app version. The
  package remains V2's 0.28.2. Earlier main and V2 entries below describe their
  respective branch history, not additional releases from V2money.
- Retains the paper-only agents desk, a9/a10 lanes, separate V2 account,
  computed certificates and standalone real-data collector.
- Inherits signing/market, research persistence, AI error recovery, and desktop
  controls/chart improvements. See `docs/V2_INTEGRATION_VERIFICATION.md` for
  the checks performed on the merged tree and their limits.

## 0.31.5 — 2026-12-01

### Changed

- **Binance.US candles no longer block real-money trading.** If both Binance.com REST hosts are unreachable and history comes from Binance.US, Start is allowed and a running series keeps placing orders. The fallback is still shown in the header and journaled (`feed_fallback_binance_us` at Start, `signal_on_binance_us` for each real-money signal on such candles).

### Fixed

- **Real-money Start was refused and a running series paused with `feed_source_not_binance_com` ("свечи идут не с Binance.com") although Binance.com data was reachable.** The candle stream rotated through a list of WebSocket hosts that included a Binance.US stream. Any dropped Binance.com socket (a stale connection, a network blip, a 451 from `stream.binance.com` on a server outside Binance.com's regions) moved the rotation to Binance.US, and once that socket connected the feed stayed there with no way back. The feed then reported itself as degraded: Start on real money was refused, and the next signal of a running series paused trading with "no real order was placed". The stream now rotates through Binance.com hosts only; closed candles still come from the Binance.com REST history every 15 seconds if no stream is up, so another exchange's candles are never streamed. A closed or stale stream is no longer reported as the current source.
- **A single transient miss on both Binance.com REST hosts no longer switches the history to Binance.US.** Both Binance.com hosts are tried twice before the flagged Binance.US fallback, so one timeout at the moment of a signal no longer pauses the series.
- **WebSocket reconnect backoff resets after a good connection.** It used to count every reconnect since launch, so after a few drops each later reconnect waited the full 15 seconds.
- **Telegram showed "предел ставки $0" on the real-money confirmation when no stake limit was set.** A limit of 0 means no limit; it now reads "не задан".

## 0.31.4 — 2026-11-26

### Fixed

- **An unknown order from a closed round could never be reconciled: the session stayed paused with `order_outcome_unknown`.** Once a round has closed Polymarket purges the order from `GET /data/order` and answers with an empty body, which was read as "lookup unavailable" on every check. For a closed round the fill is now proven from our own trade history (`/data/trades` for our wallet within the round's time window): every CONFIRMED trade that names the order is summed, as taker or as maker. While the round is still open an empty answer proves nothing and the order stays pending; no trade naming the order leaves it unproven. Nothing is booked on a guess.
- **Maker fills from the venue were refused even when the order was still available.** Polymarket leaves `fee_rate_bps` empty on maker rows (makers pay no fee) and reports prices as floats (`0.4200001236066324` for a 0.42 limit). These were rejected as `order_fee_unproven` / `trade_amount_invalid`; an empty maker fee now counts as zero and prices are compared to the limit within 1e-6. 0.31.3's tests used idealised rows; the new tests use Polymarket's actual answers for the order that paused a session on 2026-11-26.

### Added

- **Telegram: "Check order" button and `/check`.** Reconciles the pending order against Polymarket in one tap: books the confirmed fill, releases the unknown-order lock and, for a round that has already closed, records its result from Polymarket right away. Without venue proof it books nothing and says why. Previously this was only possible from the desktop app.

## 0.31.3 — 2026-11-26

### Fixed

- **A resting limit that someone else filled paused trading with `order_outcome_unknown: trade_identity_mismatch`.** A resting (GTC) entry that rests on the book is the *maker* of the trade that fills it. Fill evidence only accepted trades where our order was the taker (`taker_order_id` = our order, `trader_side = TAKER`), so a partial or full fill of a resting order was treated as unproven: the session paused, the pending order stayed unresolved and the real position on Polymarket was not booked. Fill evidence now reads maker trades from our own row in `maker_orders` (order id, wallet, token, side, matched amount, price, maker fee rate) — the trade's top-level side/asset/size/price describe the taker, who may be buying the opposite outcome. A mix of a taker part (crossed at post) and maker fills is summed. Identity checks are unchanged in strictness: a maker row for another order, wallet, token or side is still rejected. A pending order left by this bug reconciles through **Check order** once 0.31.3 runs.
- **An unknown order outcome is no longer logged as "Polymarket unavailable".** The venue had answered; only the fill was unproven. The session still pauses until the order is checked, but the venue-failure counter is not raised, so the message no longer points at connectivity or a region block.

## 0.31.0 — 2026-11-20

### Added

- Saved-version editor (see below).

### Fixed

- `entryStyle`/`holdSeconds` were missing from the settings store defaults and from the snapshot whitelist, which broke saving any setup on a fresh install and reset the panel to the default. Both fixed, with guards.
- Saved libraries from earlier builds are upgraded on read instead of failing validation.

## 0.30.0 — 2026-11-20

- **Saved setups can be renamed and deleted.** The setup library used to be write-only: a name could only change by saving a new version from the live settings, and an unwanted setup stayed forever. Settings → Strategy now has **Rename** (a label change that never touches settings, fingerprints or version numbers, and is allowed while trading runs) and **Delete** (removes the setup and its history after an explicit confirmation, and clears the active reference). Deleting the setup that is currently trading is refused while a position, pending order or test round is open, so a live book is never left without its label. Booked trades keep the attribution captured at preparation, and the journal and CSV stay readable after a setup is gone. Both actions travel over the Zero Mode service protocol, and the store rejects unknown ids, empty names and corrupt files exactly as it did before.
- **AI advice speaks the interface language.** The explanation came back in English even with the window in Russian, because the system prompt never said which language to answer in. Settings → Language now decides it: the window sends its locale with the request and the prompt asks for Russian prose while indicator names, numbers and the JSON contract stay in English. Only `en` and `ru` are recognised — any other value falls back to English, so a locale string can never smuggle instructions into the system prompt.
- **A stake under the venue's minimum lot no longer stops trading.** With max entry price off, the bot sized the bet from the previous round's ask; at 0.70 the cheapest order is 5 shares ≈ $3.50, so a $1 lot came back as `below_min_size` and Auto paused until someone pressed Start — the same happened when the wallet could not cover stake and fee. The entry now checks the round's own minimum lot before signing: the stake is raised to the lot when the cap and budget allow it, the round is skipped when they do not, and the wallet is spent down to what it holds instead of being refused. A quote with no asks at the round open is re-read up to three times, so the bet is no longer priced from the previous round. Three funding skips in a row still pause Auto with the venue's message, so an empty wallet cannot hide. Changelog note: a resting limit (GTC) needs a cancel path the CLOB client does not have yet; a marketable order at the ask plus slippage is still the only entry.
- **Edit a saved version without stopping the engine.** The library could only save whatever the engine was running, and applying a setup is refused while a series is open — so preparing a variant meant stopping trading. Now **Edit** opens the selected version as a draft, lists the fields that decide trades, and saves it as a new version without applying it. The live session keeps its settings and attribution; you apply the new version when you want it. Fields the editor does not show are carried over untouched.
- **Two defects found while building it, both fixed.** `src/main/settingsStore.js` keeps its own `DEFAULTS`, separate from the shared ones — and it was missing `entryStyle`/`holdSeconds`, so a fresh engine had no value for them and *every* save of a setup failed with `invalid_setup_entryStyle`. The engine's snapshot also had an explicit settings whitelist that omitted both fields, so the panel would have shown "marketable / 45" no matter what was saved. Both are covered by tests now: a guard asserts every `SETUP_FIELDS` entry has a settings-store default, and the resting-order suite asserts the snapshot carries the entry style.
- **Old libraries upgrade instead of failing.** A version saved before a field existed would have failed validation and taken the whole library with it. On read, missing fields take their defaults, the fingerprint is recomputed and the file is written back once.
- **Key storage documented as it actually is.** The README still claimed `encryptSecret` could fall back to plaintext and that the key was derived from hostname/user/path. Neither is true any more: encryption fails closed, the master key is 32 random bytes in a 0700 directory as a 0600 file, permission drift and symlinks are refused, and the key never enters a handoff or an export. The remaining limit — the key sits next to the data, so it protects backups and sync but not the owner of the same local account — is now stated instead of implied.
- **A deleted setup now stays deleted across devices.** The library merges as a union, so a removal on one device came back from the other on the next handoff. Deletion now leaves a tombstone (`deleted: [{ id, at }]`, last 200 kept) that travels with the library: the merge drops the setup on both sides and clears an active reference pointing at it. Files written by older builds carry no `deleted` key and still load; saving a new version over a deleted id deliberately lifts the marker.
- **Resting limit entries (GTC).** Settings → Execution → *Entry order* can now place a resting limit instead of the marketable FAK: the order sits on the book for a hold window (5–600 s, always cancelled before the round closes), fills at its limit or is withdrawn, and never pays more than the limit. The CLOB client gained `cancelOrder` (DELETE /order) — without it an order that outlives its round could not be withdrawn, which is why the feature was missing. A resting order is journaled before the wait, so a restart settles it before anything new opens; a fill that happened while the app was down stops the session with `resting_order_recovered` instead of guessing. A cancel that fails also pauses rather than trading on with an untracked order.
- **`main` is tested on every push.** The workflow only ran on pull requests and `hoplite/**` branches, so a direct commit to `main` reached users without the Linux/Windows/macOS test matrix. The three-OS run now also triggers on `main`.

## 0.26.2 — 2026-11-12

- **The balance in Auto is the Polymarket wallet's, never the demo book.** After the server was restarted (an update, a crash, the handoff to the server) the window and Telegram showed the virtual Paper balance — the restored $1000-based demo book, e.g. $1005.13 — as the account balance, while the wallet held less; the wallet was read only after a Connect or the first settled trade. Now an Auto session that has not read its wallet yet says *checking* (a dash in the window), reads it by itself as soon as the state is looked at — the server does it while it warms its chart after a start — and renews it at most every 30 s while somebody looks, with one light request instead of a full ping. A failed reading keeps the last real figure, marked *stale*, instead of turning into $0.00 or the demo book; a changed wallet or key starts again from *checking*, and a late answer for the old account or mode is dropped. One shared rule (`src/shared/balance.js`) now decides what every screen shows: Paper — the virtual book; Auto — the wallet, and during a dry run the virtual account is reported apart. Telegram `/status` and `/balance` label the figure («кошелёк Polymarket» / «виртуальный (Пейпер)» / «пробный счёт») and say *unavailable* instead of $0.00. In Zero Mode the window no longer paints the local engine's virtual book while the server has not answered yet, and the footer shows a dash, not «$1,000.00», before the first snapshot.
- **Telegram speaks Russian when the interface does.** With the interface language set to Russian the bot's notifications, replies and buttons are in Russian: trade reports, status, the desktop going offline, confirmations. English stays as it was.
- **Telegram says when trading goes on again.** After «stopped» or «paused» the bot was silent about the next Start or the resume after a settlement, so the last message looked as if the bot had died. It now reports «running» once trading continues. The message about a closed desktop says plainly that the server keeps working.
- **Auto no longer stays stopped after every real-money trade.** When a round closed, the session paused to wait for the final Polymarket result and then stayed stopped until someone pressed Start — so after each trade the bot silently stopped trading. It now starts again by itself once the final result is applied, through the ordinary Start with all of its checks. It does not start again after an explicit Stop, a series halt, another pause or a failed settlement. The server keeps its restart intent through this wait, so a restart in the middle resumes too.
- **The desktop no longer looks disconnected during a long command.** The heartbeat waited in the same queue as commands; a slow Start made the server report the desktop as lost.
- **Verification:** the complete automated suite (52 test files) on Linux and on the Node and production dependencies of a Zero Mode server; new tests reproduce the demo-balance symptom on the previous code end to end (HTTP service, execution host, router, Telegram bot in English and Russian), and the window footer was exercised in headless Chromium against real engine snapshots. No real-money order was sent during testing. See [release verification](docs/RELEASE_VERIFICATION.md).

## 0.26.1 — 2026-11-09

## 0.28.2 — 2026-11-09

- **Zero Mode device reset:** Settings → Execution now has an explicit recovery-code action. It stops execution, revokes the shared server token, and shows a new token for signing in again. The authoritative book, settings and history are preserved on the server for the first new device; the new device does not overwrite them with its local book.
- **Position safety:** a real open position is sold at executable CLOB bids, with a durable intent written before submission. Only confirmed venue trades are applied; partial fills, remaining dust, insufficient depth, an unknown outcome, a test or paper position, or other unresolved state keep the reset locked. There is no blind retry after an ambiguous order. A zero-fill or unavailable market can require manual reconciliation or waiting for resolution; a sale is not guaranteed.
- **Local owner:** update the existing owning desktop too. While it is online it registers a private device proof, then stops, closes its position and transfers its book when the reset is requested from another device. An old, offline or unenrolled local desktop cannot be safely stopped or liquidated remotely; reset remains blocked instead of allowing duplicate trading.
- **Recovery and security:** owner, new credential and generation commit together; queued old requests are re-authorized, revoked tokens remain invalid after restart, and a lost reply can be recovered using the encrypted pending token. The code is separately provisioned on the server. Telegram and new trading commands are blocked during reset. Disk errors fail closed.
- **Verification:** automated unit, recovery, restart, token-rotation and simulated partial-sale integrations; settings UI tested locally. No real-money order was sent during testing. See [release verification](docs/RELEASE_VERIFICATION.md).

## 0.28.1 — 2026-11-05

- **The agents and the V2 lanes go through the app's proxy.** With a proxy in the API panel (where Polymarket is blocked, as in Belarus) the desk and both lanes still reached Polymarket directly and failed: every Gamma source showed `agents_source_unavailable`, a9 had Binance but no CLOB and no windows, a10 could not build its markets and the ring stayed empty. Now Gamma, the CLOB (`/books`, `/rewards/markets/multi`) and both WebSockets (the CLOB market channel and RTDS) go through that proxy over the same SOCKS routes as orders: the host name to the proxy first, IPv4 when the proxy refuses it, and the working route kept. Binance, Coinbase, Deribit, the weather and the news stay direct. A proxy that is set but unusable is never bypassed: requests fail with a reason, the lanes do not start and a running lane opens no new socket until the proxy works again. The server (Zero Mode) has no proxy and is unchanged.
- **Fewer bytes and handshakes through the proxy.** Requests ask for gzip or brotli, keep their tunnels between polls (one tunnel per host instead of one per request) and count the size cap on the unpacked bytes; a dropped read is retried once (the desk only reads).
- **Traffic.** Measured through a local proxy over six minutes: 30–75 MB a minute (about 2–4.5 GB an hour), almost all of it a9's CLOB market channel: its 8 Up/Down windows send 900–2000 messages a second and the server offers no compression. a10's book polls and RTDS take about 0.6 MB a minute each, the catalog about 6 MB every 30 minutes. A proxy with a traffic limit runs out fast.
- **The ring through the proxy.** The ring window has its own browser session with the same proxy, and the app answers an HTTP(S) proxy's login. Chromium cannot log in to a SOCKS proxy, so with a SOCKS proxy that has a login and password the ring does not open and says why; the agents work with either.
- **a10 builds its markets with fewer requests.** The reward markets come by rate, highest first, so the build stops after the first page with nothing at $5/day or more (13 pages instead of 40 today, with the same markets). A failed page is asked again up to twice and a failed books batch once before the build gives up.
- **Readable reasons.** The Agents panel and the Telegram alerts name network and proxy failures (no connection, timeout, the proxy is down, refused the login, dropped the connection, would not reach Polymarket, …) instead of codes; sources failing the same way share one line; the panel's subtitle says when Polymarket goes through the proxy.
- **Tests:** `proxy.test.js` on loopback: a CONNECT proxy with and without a login, a SOCKS5 relay that refuses host names, WebSockets through both, a dead and a broken proxy with no direct call, the lanes on fake sockets, a10's paging and retries, the desk's wiring and the ring's Chromium settings.

## 0.28.0 — 2026-11-05

- **V2 paper test in the agents desk.** Two fast lanes run the frozen V2 plans forward on live feeds, each with its own sockets and timers. **a9**, latency arbitrage (`latarb_v2`): a BTC jump on Binance over 2 bps in 1 s buys the jump's side of the BTC 5m Up/Down window at the CLOB ask as it stood 150 ms later and sells at the bid 10 s on, with both taker fees; with no bid it holds to the window's result. **a10**, LP with rewards (variant `hs`): two-sided quotes on up to 300 reward markets re-quoted every 10 s, fills from RTDS trades and book crossings, rewards by Polymarket's scoring formula with a pessimistic share, and a news shield that pulls a market and its event's neighbours for 5 minutes after a shock. a10 replaces the shadow maker a8, whose open positions are held to resolution. See [AGENTS](docs/AGENTS.md).
- **A separate V2 paper account at the plans' scale.** a9 has $1000 and up to $100 a trade (the 100-share size is never cut), a10 $20 000 and up to $200 a market. Their P&L stays out of the desk's equity, daily stop and drawdown; the desk's automatic halts do not stop the lanes (Stop and the emergency stop do), the hourly roster rules leave them alone, and there is no day stop inside the test: a stop after a loss would drop the worst hours from the sample.
- **Certificates computed by the desk.** a9: at least 2000 BTC trades (1000 of them BTC 5m), BTC 5m exit at the bid after 10 s above zero with a one-sided p < 0.01 clustered by window, an edge at the official result above zero, no day above 50% of the P&L and at least 70% of full days positive. A full day is a UTC day with 20 h of live Binance and CLOB feeds, at least 3 are needed, the verdict is taken once, and the kill switch (500 BTC 5m trades with an exit at or below zero) ends the test and pauses a9. BTC 15m, ETH 5m and ETH 15m trade as shadows for the certificate only; a strongly positive ETH control is flagged as a likely simulator fault. a10: two phases of 24 h with live books and trades, each with a net above zero and no market above 25% of it, the markets rebuilt before phase 2; the shield is tested on phase 1 against a shadow with the same quotes and no shield (paired by market, t > 2). The desk's reading of both plans is frozen as desk addenda in `research/v2money/latarb_v2.md` and `lp_v1.md`.
- **Agents → V2.** A new tab with the V2 account and the watchdog's problems; a9's checks, groups, UTC days with their feed hours, the kill switch, the verdict and warnings; a10's phases with and without the shield, the shield's t, net and shocks per day, time pulled and rewards given up. Open the V2 data folder (on this computer) and Start V2 afresh, which resets only the V2 account and certificates; the desk's Start afresh leaves V2 alone. The roster, the top cards, the journal and the report have V2 rows.
- **Watchdog.** A lane that should run but is down, or a feed silent for 90 s, shows on the V2 tab at once; after 3 minutes it raises an alert in the panel and in Telegram, and one more when it is back. A starting lane gets 90 s to connect, a10 5 minutes to build its markets first.
- **Telegram.** `/agents` has a V2 block apart from the desk's agents, the daily report a V2 section with both certificates; approved users hear of the kill switch, the verdict, a10's phases and the watchdog.
- **Research (`research/v2money`).** Paper bots for latency arbitrage and LP rewards with their pre-registrations and results, a hypothesis registry with variant counts, a skeptic pass (clustered t, bootstrap, concentration, Deflated Sharpe), a 24/7 watchdog and a reconciliation against public wallet data. Rejected on the way: a maker on crypto Up/Down (its first result counted each RTDS trade several times), copying "smart money", Kalshi × Polymarket. Not part of the installers.
- **Tests:** `lanes.test.js` (cores, lanes on fake sockets, shadows, results, phases, restarts, the watchdog and the desk wiring), `v2cert.test.js` (the statistics and both certificates) and V2 cases in `agents.test.js`, `desk.test.js` and `integration.test.js` (reset scopes through the host).

## 0.27.0 — 2026-11-04

- **Paper agents desk.** A new Agents panel runs eight agents across Polymarket on paper: bundle and ladder arbitrage, crypto levels, daily weather, favourites, near-resolution and forecast checks through the AI advisor, and a shadow maker. The catalog (top 300 events, the week's closings, daily temperatures, BTC/ETH for 35 days and held events) refreshes every 30 minutes; candidates are confirmed every minute on real CLOB books with taker fees. No real money and no signing: any mode other than `paper` is refused with `agents_live_requires_certificate` until the edge certificate (M6) exists. See [AGENTS](docs/AGENTS.md).
- **Sizing, limits and halts.** Quarter-Kelly on the book's all-in price, then the smallest of the per-trade, market, event, sector, total and agent limits; the journal names the limit that decided. A daily loss of 5% or a drawdown of 15% halts the desk; open positions are held to resolution. Hourly roster rules pause an agent after a 30% loss of its capital, a 10% loss after 20 settled trades, or a Brier score 0.02 worse than the market's after 30, retest it after 72 hours, retire it on a second pause and give a free slot to a variant of the best earner.
- **Guards against false edges found on live data.** Crypto levels price each strike with the volatility of its neighbours on the same ladder instead of Deribit's 30-day DVOL, which understated the next hours and the tails and showed an edge against every wing; ladder ends, inconsistent neighbours and the last two hours are left alone. Sides under 3¢ are not bought; a dated ladder rung counts only with its year written out; a ladder gap over 10¢ is treated as a misread; weather trades only the local day under way; a METAR batch that comes back full is asked again station by station.
- **AI for the agents** uses the advisor's OpenRouter key, model and per-request maximum, with its own daily cap ($1) inside the advisor's budget; each question reserves its worst-case price and sends `max_price`. The local model is not used for agents.
- **Every side keeps its own paper book.** The desk runs where execution is owned: the server in Zero Mode (`GET /v1/agents` for status, report and ring views), otherwise this computer. Telegram: `/agents`, `/agents_report`, `/agents_stop`, `/agents_start` and an Agents menu button; automatic halts are cleared only in the app. Approved users receive halts, a daily report and an optional trade digest.
- **The ring in a window.** Agents → Open the ring opens Engine Live (`tools/engine-viz/`) in its own window with a read-only feed of the desk's positions: marks beside the events held, a summary under the legend, `G` / `Shift+G` to step through them. The window gets no main preload, keys or settings.
- **Fixes from the first paper day.** Weather blends its probability with the book's mid (40% model, 60% market) and leaves a bucket alone when the model is more than 25 points from the market or the bucket has no two-sided quote; buckets the observations have settled are exempt. A single-market buy needs a bid on its side, a spread of at most 20% of the ask, a fill within 10% (at least 1¢) of the best ask and shares worth at least 80% of the entry at the bid right after. A game Polymarket lists as several events shares one event limit, and an agent holds at most 3 markets of one game (arbitrage aside). The panel no longer wraps a minus sign away from its number.
- **Data collector (V2 M0).** `npm run collect` records around the clock what the backtester will replay: the Polymarket CLOB market channel for BTC/ETH/SOL/XRP Up/Down × 5m, 15m, 1h, 4h, 1d (the current and next window of each series, over four sockets: one socket for all of them was dropped with 1013 "slow consumer" several times a minute), Chainlink price and TWAP-60 with a minute of history after every reconnect, fills on those markets, Binance trades and best prices, and every window's terms and official result. Hourly brotli JSONL files with a per-day manifest (lines, times, sha256, gaps); a crash loses at most a second and the torn file is recovered at the next start. `npm run collect -- check <day>` verifies the files, lists gaps per feed (Chainlink gaps the history filled are marked) and rebuilds each ended window's result from the recorded data against the official one; `status` reports on a running collector. A separate program: the app and the server do not start it and it is not packaged. About 2–2.6 GB a day, 20–30% of a core. See [COLLECTOR](docs/COLLECTOR.md).
- **Electron 44.10.1** (mitigation for compromised eMudhra intermediate certificates, GHSA-jr5w-w6x2-84p9) and undici 7.30.1 / 6.29.1; `npm audit` reports no high findings.
- **Zero Mode auto-resume survives repeated restarts (#28).** A chart warm-up snapshot reported before start was saved as a user stop, so a second server restart left the bot stopped; a run now ends only after the engine was seen running, and auto-resume keeps the bot marked as running only if the start succeeded.
- **Tests:** `agents.test.js`, `desk.test.js`, `aiBridge.test.js`, `integration.test.js` (host, router, server routes, Telegram commands, ownership and persistence) and `src/data/collector.test.js` (storage, recovery, sockets, windows, shards, the day check).

## 0.26.0 — 2026-10-12

- **The candle source is no longer a silent fallback.** History is requested from `api.binance.com`, then from the official market-data mirror `data-api.binance.vision` (Binance's public mirror of the Binance.com market data), and only then from Binance.US. Binance.US is a different exchange with different candles (on a 31-day check about 20% of signals differed), so using it is now reported: `snapshot().feed` shows the REST and WebSocket hosts and `degraded`, the header shows an amber **BINANCE.US** badge, the journal records `feed_fallback_binance_us`, Start on real money is refused with `feed_source_not_binance_com`, and a real-money order is never placed on such candles (the session pauses). Paper and dry run keep running with a warning.
- **Definite refusals reach the client as such.** Through the server, a refusal raised before any external effect (for example `ai_disabled`, `ai_local_desktop_only`, `ai_key_missing`, or any coded error from research and setup methods) is returned as `409` with its real code and the request is closed. Before, every such error became `command_outcome_unknown` (503) and left the request pending. Unclassified errors and errors of money-moving methods still fail closed as unknown.
- **One bad journal row can no longer stop the window from starting.** A malformed or old row used to throw inside `logLine` while the first snapshot was drawn, before any button was wired. The renderer now degrades that row instead.
- **The journal and Research speak the same language everywhere.** Nine event types (feed health, auto resumed, budget block, partial fill, market adjusted or blocked, derived keys, below the live minimum, failed result check) were shown by their raw names; Research run rows showed raw `backtest` and `complete`. All are translated in English and Russian, with readable reasons for feed and connection events.
- **Fixes carried over from PR #15:** open Stats and Journal panels refresh when the state changes, a paper reset asks for confirmation and explains when an open bet blocks it, a refused Start at the daily loss limit stays in the activity log, and journal lines are HTML-escaped.
- **Smaller window fixes:** the journal time column is no longer clipped, and the deposit panel tolerates an empty status reply.
- **Safer by default:** external links open only over https and the window never navigates away from the bundled interface; the order salt now comes from a cryptographic source instead of `Math.random`.
- **Tests:** `npm test` runs every file in its own process with a clean network environment, so system proxies no longer break the loopback tests, and prints a per-file result. New suites: candle source and real-money protection, server refusal classification, and a settings audit that checks every setting end to end: validator edges, the engine, a restart through the real host and store, the effect of each strategy setting on the signals of the same candles, and the binding of every control to the shared limits. 42 test files.

## 0.25.1 — 2026-10-08

- Update ethers within v5 and override its pinned websocket dependency to remove high/moderate production WebSocket advisories.
- Update Electron to 44.7 and electron-builder to 26.15.3; eliminate high/critical dependency advisories found in the old desktop runtime/build tooling. Require Node 22+.
- Gate release publication on Linux/Windows/macOS tests and successful Windows/macOS builds; use locked installation and validate release version/artifact names.
- Correct stale Telegram deployment instructions.
- Isolated Linux acceptance: actual headless Electron settings/setup/backtest, desktop-to-server Paper transfer, desktop closure/reopen, and safe return to local execution. Production deployment, live Telegram, real-money trades and multi-day soak remain unverified.
- Remaining npm audit findings: low production cryptography-chain advisories and moderate build-only sprintf-js advisory; no high/critical findings after this update. See release verification notes.

## 0.25.0 — source changes, 2026-10-07

- **Advisory AI:** optional OpenRouter and loopback local-model integration, disabled by default. A separate encrypted API key, request/day budgets, timeout/token caps, structured JSON validation and indicator-only patches keep recommendations away from account keys, sizing and execution controls.
- **Candidate workflow:** review a proposal and explicitly create a new saved setup identity; no automatic application or Start. Backtest/Paper validation uses the research lab and retains the approximate-result warning.
- **Local model:** optional curated pull through an existing local Ollama daemon with confirmation, hardware/size/license/digest metadata checks. A daemon digest is not independent model-blob verification; real model inference remains unverified without a runtime/key.
- Model network IO is isolated from the trading command queue so a slow recommendation cannot block Stop. No profit improvement or production AI quality is claimed.

## 0.24.0 — 2026-10-07

- **Research lab:** closed-candle historical replay using the same setup evaluator, Paper economics and risk rules; pinned versions and dataset fingerprints. Approximate Binance outcomes and a 0.50 entry assumption are disclosed, not presented as historical venue returns.
- **Parallel Paper:** up to ten separate books, balances, positions and series using shared market streams by symbol/timeframe; persisted virtual state, stopped/active ownership controls and comparisons by day/week/month.
- **Reports:** fees, net result, drawdown, win rate, sample size, setup version and CSV export. Research cannot access the live broker or signing credentials, and never changes the trading account's series.

## 0.23.0 — source changes, 2026-10-07

- **Saved setups:** named append-only versions of strategy, market, timeframe, indicators and sizing/limits; exact-version application while stopped, independent copies and bounded JSON import/export with a strict secret-free schema. Mode, dry run, credentials and balances are not setup fields.
- **Trade provenance:** immutable preparation-time setup snapshot and fingerprint retained through open positions, pending intents, settlement and restart; modified/custom settings do not impersonate an unchanged saved version. CSV, per-version statistics and Telegram reports carry version identity.
- **Zero Mode:** the library and exact selection transfer with the book; compatible appended histories merge and conflicting immutable histories fail closed.
- **Verified longer markets:** 1h and 4h mappings for BTC/ETH/SOL/XRP, with public Gamma evidence. Hourly slugs use ET/DST labels and Binance open/close rules; 4h uses UTC-floored slugs and Chainlink TWAP streams. Exact UTC range, tokens, source and comparison rules are checked before accepting a market. Other assets retain short-round mappings; no unsupported interval silently falls back.
- Added storage/import, setup attribution, real HTTP handoff/restart, native JSON dialog and timeframe/DST regressions. No real-money orders, production deployment or binary release claimed by these source changes.

## 0.22.0 — source changes, 2026-10-06

- **Operations readiness:** preflight, private checksummed offline backup, isolated restore, local health/resource monitor and systemd/TLS templates. Restored copies are fenced from server startup; symlink ancestors and active service locks are refused. Production deployment and a long soak are not claimed.
- **Unknown execution:** persist the exact V2 order hash before POST, inspect authenticated order and confirmed taker fills, and restore proven partial execution through the API panel without resending. Missing/404/zero-fill/inconsistent evidence retains the safety lock; legacy intents without identity require reviewed recovery.
- **Final settlement:** real-money positions remain locked after a provisional Binance close until the original Polymarket token's market reports resolved, binary final outcomes. Only the final result updates risk/P&L. Paper/dry run remain unchanged; this first conservative implementation requires Start after final settlement. Historical live losses remain counted and CSV labels their legacy source.
- **Secrets:** secure OS storage or AES-GCM with a random protected master key, atomic settings writes, no plaintext fallback, explicit legacy migration and recoverable key rotation. Full-directory backup is required; older binaries do not understand the new format.
- **Fill precision:** retain filled USD micro-units and shares; an incomplete successful POST response no longer substitutes the quote for execution evidence. Fees remain derived from confirmed trade rate and the saved market schedule, not independently verified on-chain receipts.


## 0.21.0 — 2026-10-06

- **Telegram control.** Configure a bot token in Settings, pair the root administrator with an expiring one-time code, and approve or revoke private-chat access requests. Status, balance, strategy, mode, restricted settings, Start/Stop and a confirmed New series use the existing executor, not a separate trading engine. Real-money Start confirms the risk plan once; strategy bets remain automatic.
- **Delivery and safety.** Encrypted executor-specific token/access state, durable update deduplication and a notification outbox with retry/backoff. Access revocation invalidates confirmations. Telegram cannot clear unknown orders or take over a disconnected executor. In Zero Mode the server bot does not need the desktop window.
- **Settings organization.** Strategy, Stakes & risk, Execution, Polymarket, Telegram and Interface sections replace the mixed long form. Section-specific saves, independent service controls and preserved drafts keep trading changes separate from connection and visual preferences.
- **Market-change regression.** If loading a new market fails, the old market/history and the entire settings/risk patch remain unchanged, rather than leaving memory partially updated after a rejected save.
- Added Telegram transport/access/replay tests and local/server integration checks. Production bot onboarding, final Polymarket settlement reconciliation, deployment and a long-running soak remain separate work. No real-money orders were used for verification.

## 0.20.0 — 2026-10-06

- **Headless server.** A Node service runs the existing engine without Electron, with bearer authentication, one process per data directory, serialized commands and durable request tombstones. Server execution always uses direct venue connections, not the desktop trading proxy.
- **Zero Mode.** Desktop IPC routes all engine/account functions to the selected executor. A confirmed stopped-book transfer preserves settings, risk, paper balance and recent journal history. Switching does not automatically Start; closing a remote UI does not Stop the server.
- **Exclusive ownership.** Server/desktop ownership and encrypted retry bundles survive crashes. A missing reply cannot enable a second core. Local recovery requires confirmed server release; there is no automatic offline fallback.
- **Connection UI.** Server URL/token setup, execution badge, transfer retry and stale-data warning. Unreachable-server controls are disabled without claiming server trading has stopped. The desktop token is encrypted and never returned to the renderer.
- **Chart handoff.** Reseed candles after a source change or corrected historical close, avoiding older-candle update errors.
- Added host, router, service-start and real HTTP handoff integration checks. Includes an isolated managed Paper server for real Electron screenshots. Production deployment, TLS, Telegram and a long-running production soak remain separate work.

## 0.19.0 — 2026-10-06

- **Fixed stake ladder.** Up to 20 explicit USD amounts, independent of outcome price. Base and step count follow the ladder. Existing ×2 and dynamic Recover remain distinct; neither ×2 nor Fixed promises recovery.
- **Series budget.** Stops before placing a stake plus estimated fees above remaining series or daily-loss headroom. Live execution rechecks the refreshed quote before POST; test bets also respect caps and budgets.
- **Unified settings.** One shared validator for renderer, engine and persistence; documented units and common slider boundaries. Invalid or locked patches reject atomically. Debounced changes are merged and saves serialized.
- **Safe edits and reset.** Position/order preparation locks trading edits; losses lock sizing edits. Save does not confirm/reset the lot. An explicit confirmed New series action while stopped resets series state without clearing daily losses.
- **Verification.** Added settings-normalization and settings-engine regressions to cross-platform CI. A managed isolated Electron preview supports real desktop UI checks without account credentials.

## 0.18.10 — 2026-10-06

- Includes the stability work below with a platform-correct permission test: Windows uses ACLs, while POSIX systems verify `0600`. File-creation mode is checked on every platform. Test CI now runs on Linux, Windows and macOS. The incomplete 0.18.9 build remains a draft and is not the recommended release.

## 0.18.9 — 2026-10-06 (unpublished draft)

- **Feed recovery.** Binance WebSocket handshakes time out, connection failures reconnect, stale REST responses cannot overwrite a switched market, and history is bounded to 2,000 candles. Only authoritative closed candles signal; REST recovery does not replay expired entries, and gaps in the required MA window block new entries.
- **Single-flight execution.** Closed candles process sequentially; simultaneous signal/test entries are blocked. Stop and settings changes cancel entry preparation before submission, including inside the live adapter.
- A successful live test bet locks further entries for its round, including after restart, without changing the strategy series or statistics.
- **Unknown order outcome protection.** Persist an intent before a live order. A lost POST response or HTTP 5xx locks further orders and Start across restarts rather than assuming the order failed. No automatic resend or automatic clearance; account reconciliation is required.
- **Durable recovery state.** Atomic checkpoints retain balances, open positions and series state independently of noisy logs and rotation. Late settlement uses the original round candle, not the latest close.
- **Temporary outage recovery.** Health checks continue through venue-down pauses and safely resume previously started sessions. Manual Stop, permanent order refusals, daily limits and unknown order outcomes remain blocked.
- Added network-free regression suites for feed lifecycle, state retention, order ambiguity and execution races. Retains the Windows and universal macOS packaging fixes from 0.18.8.

All notable versions of **Vespera (VSP)**. Tag `vX.Y.Z` to cut a build.

## 0.18.8 — 2026-09-26

- **macOS DMG is actually universal.** `npm run dist:mac` named the target on the command line (`--mac dmg`), which overrides the architecture in the config, so 0.18.7 still built Apple Silicon only; the new CI check caught it and 0.18.7 shipped for Windows only. The script now passes `--universal`.

## 0.18.7 — 2026-09-26

- **macOS: Intel Macs are supported.** The DMG contained an Apple Silicon build only, so on an Intel Mac the app did not start at all. It is now a universal app (one DMG, native on both).
- The release build checks the Mac app before publishing: the ad-hoc signature must verify and the binary must contain both `x86_64` and `arm64`.

## 0.18.6 — 2026-09-25

- **macOS build opens again.** The `.app` was shipped unsigned (`identity: null`): only the main binary carried the linker's ad-hoc signature, the bundle's resources and Info.plist were not sealed, and macOS on Apple Silicon refused it with *“Vespera” can't be opened*. The app is now ad-hoc signed during the build (`build/afterPack.js`) and the build fails if `codesign --verify --deep --strict` rejects it. It is still not notarized, so the first launch needs *Open Anyway* once (see README).

## 0.18.5 — 2026-09-24

- **Test bet.** API panel → *Test bet UP / DOWN* opens one minimum bet (5 shares at the order ceiling, about $3 at even odds) on the current round right now, after a confirmation that names the side, amount and price. It checks the whole live path (proxy, region, keys, balance, fill) without waiting up to an hour for a signal. It does not touch the series, statistics or the open-bet lock, and a failure never pauses Auto. In dry run it is signed and priced but not sent. It shows in the log as *Test bet*.

## 0.18.4 — 2026-09-24

- **Orders are sent as FAK (fill-and-kill) instead of FOK.** A FOK buy has to spend the stake down to the last micro-cent. Whenever the fill price does not divide the stake evenly ($5 / 0.54 = 9.259259… shares), a sliver was left over and the CLOB killed the whole order with `couldn't be fully filled`, even with plenty of liquidity in the book. Polymarket's own client now defaults market orders to FAK. FAK fills what matches and drops the dust; the bet is booked at what actually filled.
- A FAK that matches nothing is retried once on a fresh book, like a killed FOK before. A fill under 95% of the stake is written to the journal as `partial_fill` and shown in the log.

## 0.18.3 — 2026-09-24

- **Live orders fill instead of `400 order couldn't be fully filled. FOK orders are fully filled or killed`.**
  - **The entry price was the bid.** Polymarket's `/price?side=buy` returns the best *bid*, one tick under what a buyer pays. Quotes now take the best ask from the order book (`/price?side=sell` as a fallback). Sizing, the max entry price filter and Paper use the real ask.
  - **The limit had no room.** The order was signed at exactly the quoted price, and the 15m books move several cents a second at the open, so by the time it arrived the price was gone. The limit is now 2 cents above the book (never above your *Max entry price* or 0.99). The order still fills at the resting asks, so this costs nothing when the book holds still.
  - **One retry.** If a FOK is still killed, Vespera re-reads the book and places it once more with 4 cents of room. A killed FOK fills nothing, so this can't double a position. Other rejections are not retried.
- Dry run and the journal book the expected fill price, not the ceiling the order is signed at.

## 0.18.2 — 2026-09-24

- **SOCKS proxies no longer fail with `Socks5 proxy rejected connection - ConnectionRefused`.** With `socks5://` the address was resolved on the PC and the proxy got a bare IP. Polymarket sits behind Cloudflare, which also publishes IPv6 addresses; when the PC picked IPv6 (or a local resolver returned a wrong address), a proxy without IPv6 refused every call. Vespera now hands the proxy the host name (`socks5://` works as `socks5h://`, `socks4://` as `socks4a://`), and if the proxy refuses that, retries once over local IPv4 and remembers whichever route works. The retry happens during the SOCKS handshake, before any request bytes leave, so an order can never be sent twice.
- **Connect names the proxy fault** instead of showing a raw socket error: wrong login, nothing listening at the address, proxy timeout, wrong scheme, or a proxy that works but cannot reach Polymarket (tried both routes).
- **Real-money Start is refused while the proxy is broken**, with the reason in the log. A wrong proxy login during Auto pauses at once instead of burning three signals.
- CLOB request signatures use Polymarket's clock (from `/time`) so a PC clock that drifts does not get orders refused.
- A dropped read (`ECONNRESET`, `socket hang up`) is retried once; order posts are never retried after the connection opens.

## 0.18.1 — 2026-09-23

- **Connect now checks whether Polymarket accepts orders from your region.** From a blocked country (Belarus, US, …) the CLOB still answers the time, prices, balances and key derivation, so every check was green, yet every order came back `403 Trading restricted in your region`. Connect has a new *Trading region* row that asks Polymarket's geoblock endpoint (through the proxy when one is set) and is red when orders would be refused.
- **Real-money Start is refused in a blocked region**, with the reason and country in the log, instead of starting and failing on the first signal. Dry run still starts, since it never posts.
- A `403 … restricted in your region` order response pauses Auto at once (it used to count as an ordinary rejection).
- The *Trading region* row shows what Polymarket sees: country, IP and whether the proxy was used, so a proxy exiting in a blocked country (Germany, Netherlands, Poland, UK, Russia…) is obvious.
- **SOCKS proxies work.** `socks5://` / `socks4://` addresses used to be sent as HTTP CONNECT and every call failed; they now go through a SOCKS agent. `host:port` without a scheme is read as `http://`, an unknown scheme is refused instead of going direct, and the proxy password is never echoed.
- Checked against the official `@polymarket/clob-client-v2` 1.1.0: Vespera's V2 order signatures are byte-identical for EOA, Proxy/Safe and Deposit Wallet orders on both exchanges, and the CLOB still runs order version 2.

## 0.18.0 — 2026-09-23

- **Deposit from any network.** Menu → *Deposit* (or *Top up the wallet* under a short balance in Connect). Pick the coin and the network your funds are on, each with its icon and minimum: USDT on Tron, Polygon, Ethereum, BNB Chain, Arbitrum, Base, Optimism, Solana; USDC, ETH, SOL, BTC, BNB, POL, DAI, USDe and more. Vespera asks the Polymarket bridge (`bridge.polymarket.com`) for the deposit address tied to your Polymarket wallet and shows it with a QR code, a copy button, the minimum, the token contract and a warning to send only that coin on that network. The bridge converts the deposit to pUSD in the wallet; trading still uses pUSD.
- The panel lists the deposits seen at that address (credited / processing / failed) and refreshes every 15 s while open. The last coin and network are remembered. Bridge calls use the proxy from the API panel.
- The glass pickers can show icons and a secondary note.
- **Start works with a panel open.** The dimmed backdrop used to swallow the first click on Start / Stop (and Paper / Auto) while Settings was open: the panel closed and nothing started. The click now goes through. Start also shows that it is busy and writes to the log why it refused or failed instead of doing nothing.

## 0.17.0 — 2026-09-23

- **Three themes from one design system.** Every colour in the app is now a theme token (surfaces, fills, text, status, chart, markers), so Dark glass, Light glass and the new **Blue glass** share the same hierarchy and spacing. The chart reads its colours from the same tokens, including trade markers.
- **Light glass reworked.** Soft paper background with a faint blue/violet glow instead of flat white, denser dialogs so the chart does not bleed through, and status colours tuned for contrast on white (the neon green and pink of the dark theme were near-invisible there). Sliders, toggles and inputs got the Apple treatment: white thumbs with a hairline, a blue focus ring.
- **Blue glass (new).** Deep ocean-blue backdrop, blue call-to-action, cyan and orange averages, teal/rose candles.
- **Theme picker** shows a live preview card of each theme.
- The journal now colours a result by outcome: a loss is red, a win green (every settled row used to be green, losses included).
- *Today* is green only when positive, red when negative and neutral at zero; in Blue glass it no longer takes the button colour.

### Fixes from the audit

- **The pair and timeframe are locked while a bet is open.** Switching them used to settle the open bet against the new market's candle (a BTC strike against an ETH close). The picker shows the old market again and says why.
- **Saving settings mid-series no longer resets the series after a restart.** Every Save confirms the lot, and the journal restore treated that as a new series; it now restarts the series only when it was halted, exactly as the running engine does.
- Live settlement falls back to stake / entry price for shares if the fill size is missing.

## 0.16.1 — 2026-09-23

- **Mode indicator next to Paper/Auto.** Dry run stays a blue **DRY RUN** pill. Real money is now green and folds into a small pulsing green dot; hover it (or focus it with Tab) and it unfolds into **REAL MONEY** with the hint. The indicator sits outside the layout, so unfolding it never shifts the Paper/Auto switch. Motion is turned off when the system asks for reduced motion.

## 0.16.0 — 2026-09-23

- **CSV export.** Statistics → *Export trades to CSV* saves every settled bet still on disk, rotated journal files included (paper, dry run and real money, labelled per row): time, side, stake, entry price, shares, fee, strike, settle close, outcome, result, P&L, balance after, round and order id. UTF-8 with BOM so Excel opens it directly.
- **Results by day** in Statistics: bets, win rate, fees and result for the last 14 days of the current book.
- The journal shows results as `+$0.96` / `−$1.03` instead of `$-1.03`.
- The test suite now also compiles every renderer script and checks that EN and RU have the same keys and that every `t("…")` used by the UI exists, so a broken panel fails `npm test` (and the release build) instead of shipping.

## 0.15.0 — 2026-09-23

- **API panel: three fields and one button.** Wallet address, private key and wallet type, each with where to find it, then **Connect**. The CLOB key / secret / passphrase and the proxy moved under *Advanced*; the separate "Get API keys" and "OK" buttons are replaced by Connect.
- **Connect runs the whole setup in one pass:** saves the fields, gets the CLOB keys from the private key (unless keys were typed under *Advanced*), then shows a checklist with a reason and a fix for each item:
  - Polymarket reachable, or blocked in this region
  - private key valid (signer address shown), wallet address valid
  - wallet type used vs detected
  - CLOB keys received and accepted
  - current round found, with the live price and minimum size
  - pUSD balance against the first bet (stake + fee, at least the 5-share minimum) and against a full losing series
  - exchange allowed to spend pUSD (from `/balance-allowance`); if not, one trade on polymarket.com sets it
  - Items that depend on a failed one are marked skipped. The last result stays in the panel after reopening.
- Secrets typed into the panel are cleared from the window after Connect; they are stored encrypted and never returned to the renderer.

## 0.14.0 — 2026-09-23

- **Dry run for Auto, on by default.** Auto does everything except post the order: live Polymarket price, stake sizing, taker fee, the stake + fee balance check (when CLOB keys are set) and a real EIP-712 signature with your key. Dry-run bets settle and feed the series like live ones, but are booked separately from real money in the journal, *Today* and Statistics. A header badge shows **DRY RUN** or **REAL MONEY** whenever Auto is selected.
- **Real money needs a confirmation on every Start.** The dialog shows the wallet, wallet type, balance, market, sizing mode, stakes per step, total at risk, max stake and daily limit. Turning dry run off while Auto is running stops it, so going live always passes through this dialog. Switching Paper/Auto also stops a running engine for the same reason.
- **Daily loss limit.** Optional; once today's realised loss reaches it, the engine stops and refuses to start until local midnight. Counted per book (paper, dry run, real money). *Today* now shows the real day's result per book instead of a session counter that never reset.
- **Auto pauses instead of failing silently.**
  - A watchdog checks the CLOB every minute while Auto runs; three failures in a row (unreachable, geoblocked, proxy down) pause Auto with the reason.
  - A signal without a Polymarket quote is no longer skipped quietly: it is journaled, notified and counted toward the watchdog.
  - Order errors that will repeat on the next signal (insufficient balance, lot below the 5-share minimum, missing key) pause Auto at once; two CLOB rejections in a row pause it; a closed round does not.
  - Paused status is shown by the lamp with the reason; Start resumes. An open bet still settles while paused.

## 0.13.0 — 2026-09-23

- **Recovery sizing.** Settings → *Series sizing*: **×2** (unchanged default) or **Recover**. At Polymarket odds a ×2 martingale does not recover: payout is 1/price and the taker fee is lost on both outcomes, so at 0.50 a win on step 5 or 6 still ends the series at −$0.08 / −$1.20 on a $1 base. Recover sizes each stake from the live ask and fee schedule, `stake = base + seriesLoss / netWinPerDollar`, so any winning step pays back the whole series and nets the base profit. The series loss survives a restart.
- **Max stake.** Optional cap per bet; when recovery needs more the bet is capped and `stake_capped` is journaled, since a win will no longer clear the series.
- **Max entry price.** Skip a signal when the ask is above the limit (off by default). Higher prices pay less and need a higher win rate; a skip does not touch the series.
- **Series plan in Settings.** The stakes of a full losing series at the current price, the total at risk and the break-even win rate, with steps where a win would still lose marked red. Updates as you change base, steps, mode, cap or price limit.
- **Statistics panel.** Bets, win rate against the break-even win rate at the average entry price, result, fees paid, return on staked, max drawdown, longest losing streak, series lost to the step limit and bets per series step. Paper counts from the last reset; live is separate.
- The quote is now fetched before the stake is sized, so the stake and the filter use the same price.
- A paper reset or mode switch now also starts a new series after a restart (the journal restore ignored them).

## 0.12.2 — 2026-09-23

- **Wallet type list matches the rest of the app.** The native drop-down opened as a white Windows list with unreadable items; it is now the same glass menu as the pair/timeframe pickers, in both themes.
- **Wallet type logic.**
  - The choice is saved the moment it is picked (it used to be kept only after **Get API keys** or **OK**).
  - Without a stored private key the hint said "Detected: EOA", which was never true; it now asks for the key and wallet.
  - The hint shows readable names instead of codes, and warns when a manual choice differs from what the addresses imply.
  - Changing the wallet address re-runs detection.
- The last ping result under **OK** is translated instead of showing `reachable`.

## 0.12.1 — 2026-09-23

- **Auto lists only what Polymarket trades.** Up/Down rounds exist for BTC, ETH, SOL, XRP, DOGE, BNB and HYPE on 5m and 15m only (HYPE appears when Binance lists it). In Auto the pair and timeframe menus show just those; switching to Auto moves an unsupported pick to BTC 15m, and the engine refuses unsupported picks even if asked. Paper keeps the full Binance list, with Polymarket pairs first and marked **P**, the rest dimmed.
- **Market BUY amounts were rejected by the CLOB.** Marketable buys need the USD amount to 2 decimals and shares to 4; 0.12.0 sent USD to 5 decimals (e.g. `9.9958`). The full stake is now sent in cents and shares are truncated to 4 decimals.
- **Fees, checked end to end.**
  - The taker fee `shares × rate × (p(1−p))^e` is read from the market (`/clob-markets` → `fd`), and markets without fee details are treated as fee-free.
  - V2 charges it in USDC on top of the stake, so it is lost on a win and on a loss; live orders now check the wallet holds stake + fee before signing.
  - Live results are booked on what actually filled (`makingAmount` / `takingAmount`), so price improvement is counted: win = shares − stake − fee, loss = −stake − fee.
  - Paper without a live quote used a flat 0.5% fee against a ×2 payout; it now prices the round at 0.50 and charges the same taker fee (3.5% of the stake), never more optimistic than the venue. A `null` fee rate no longer turns into a zero fee.
  - Paper warns (`paper_below_live_min`) when a lot is under Polymarket's 5-share minimum, i.e. would be refused live.
- **Restart mid-round keeps the numbers.** The paper bet is restored with its shares, fee and the balance after the stake (a restart used to settle it at ×2 with no fee and a balance that never paid the stake). An unsettled live bet is restored too, so its result still reaches the series.
- **Settings.** The SMA/EMA switch called a missing function and threw, so it only applied after **Save** and the period labels kept saying SMA. It now applies live. Units are pluralised (1 свеча / 3 свечи / 5 свечей, 1 тик / 22 тика).
- **Chart axis follows the tick size.** Low-priced pairs like PEPE showed every price as `0.00`.

## 0.12.0 — 2026-09-23

- **Orders are signed for CLOB V2.** Polymarket switched production to CLOB V2 on 2026-04-28 and rejects V1-signed orders, so every live order from earlier builds failed. The signer now uses the V2 exchange (`0xE111…996B`, EIP-712 version `"2"`), the new Order struct (`timestamp`, `metadata`, `builder` instead of `nonce`, `feeRateBps`, `taker`), the neg-risk exchange when the book says so, and the V2 wire body.
- **Deposit Wallets are supported.** Every Polymarket account created since May 2026 trades through a Deposit Wallet (signature type 3, ERC-7739 wrapped signature). Auto-detect now tells EOA, legacy Proxy, legacy Safe and Deposit Wallet apart, and the API panel has a wallet-type override. Before, any non-EOA account was signed as a proxy and rejected.
- **L2 auth identifies the signing key.** `POLY_ADDRESS` carries the key's address, the balance check sends `signature_type`, and signed GET paths exclude the query string, as the CLOB expects.
- **A refused order is a refusal.** The CLOB answers some rejections with HTTP 200 and `success: false`; those used to be booked as open bets. The reason (`errorMsg`) is now reported.
- **Order amounts follow the CLOB precision rules.** Price on the market tick (0.001 on BTC 15m), shares to 2 decimals, and the FOK limit sweeps the book far enough to fill the stake instead of dying on a thin best ask.
- **Flat rounds resolve UP**, matching Polymarket's "end ≥ start" rule, in Paper and live. Live results are also checked against Polymarket's actual resolution (Chainlink TWAP); a disagreement is journaled and raised as `settle_mismatch`.
- **Taker fees are counted.** Paper charges `stake × 0.07 × (1 − p)` when a live quote exists (the market's own rate from `/clob-markets`), live P&L deducts the same estimate. The old flat 0.5% applies only without a quote.
- **Secrets no longer reach the window.** `settings:get` returned the decrypted private key and CLOB secrets to the renderer; it now returns only whether they are set.
- **The proxy actually works in the installed app.** `https-proxy-agent` was only present as a build-tool dependency and was not packaged, so the proxy URL was silently ignored and calls went out directly. It is now a runtime dependency, and a proxy that cannot load fails with `proxy_unavailable` instead of leaking a direct call.
- Live balance is always read as 6-decimal pUSD (small balances were shown unscaled). Venue text in the API panel is HTML-escaped. `package-lock.json` is regenerated (it was stuck at 0.9.0 without `ethers`).

## 0.11.1 — 2026-09-23

- **The API panel no longer hangs.** A failed network call rejected instead of returning, so "Signing and asking the CLOB…" stayed on screen forever. Every request now resolves with a readable reason, and the derive button reports it.
- **Geoblock is named as such.** Polymarket blocks a list of jurisdictions outright, so an unreachable CLOB and a blocked region used to look identical ("Unreachable"). The ping now checks `polymarket.com/api/geoblock` and says which one it is, with the detected country.
- **Proxy support.** An optional proxy URL in the API panel routes every CLOB and Gamma call through it, for running from a blocked region.
- Request timeout raised from 8s to 15s.

## 0.11.0 — 2026-09-23

- **API keys are derived in the app.** Polymarket has no screen that hands out `apiKey` / `secret` / `passphrase` — they come from an L1 `ClobAuth` signature. Paste the signing key and press **Get API keys from the private key**; Vespera signs, calls `/auth/derive-api-key` (falling back to `/auth/api-key`) and stores the result encrypted. Only the private key has to be copied by hand, from Polymarket → Account → Private key → Start export.
- **Proxy accounts sign correctly.** Email and Google accounts hold funds in a proxy wallet, so the wallet address is not the signing key's address. Orders now set `maker` to the wallet, `signer` to the key, and `signatureType` to POLY_PROXY. Signing a proxy account as an EOA — which is what the previous build did — gets every order rejected. The type is detected by comparing the two addresses and can be overridden.

## 0.10.0 — 2026-09-22

- **Real Polymarket quotes.** The venue now reads `/price`, `/midpoint` and `/book` for the live round. Entries are priced off the best ask, and the payout multiple is `1 / price` — Polymarket pays $1 per winning share, so an ask of 0.72 returns ×1.39, not ×2.
- **Paper settles on that same payout.** Results now match what the venue would actually pay. A winning $10 bet at 0.72 books +$3.84, a loss books the full −$10. Without a quote the broker falls back to the old flat ×2 so offline runs still work.
- **Live orders actually send.** The engine passed `{side, sizeUsd, round}` while the adapter expected `{tokenId, makerAmount}` — every live order died on `missing_tokenId`. The adapter now resolves the round, prices the book and sizes the order itself, in USDC micro units.
- **Order payload fixed.** The signature goes inside the order object, `side` is sent as `BUY`/`SELL`, `salt` as a number, and `owner` is the API key rather than the wallet address. The CLOB rejected the old shape.
- **Minimum order size is enforced before signing.** Polymarket requires 5 shares; a $1 lot at 0.50 is 2 shares and is now refused with the minimum lot in the message instead of a blind rejection.
- **Private key has a home.** The API panel takes it, `settingsStore` encrypts it with the other secrets, and it survives a restart. Before, nothing persisted it, so Auto always stopped at `auto_blocked: privateKey not set`.
- **Live rounds settle.** An Auto bet is tracked, closed against its round bar, and feeds the series, journal, chart markers and balance refresh. Previously the engine sat in `waiting_settlement` forever and kept firing new signals.
- **EMA.** `Average` in Settings switches both lines and every entry rule between SMA and EMA, seeded the TradingView way. Periods stay editable; chart legend and labels follow the choice.
- **1m no longer bets on the wrong round.** Polymarket only lists 5m and 15m Up/Down markets. Any other timeframe used to fall through to the 15m slug silently; it now reports `timeframe_unsupported`.
- Marker replay caches its moving-average series instead of recomputing per bar.

## 0.8.9 — 2026-09-21

- API panel keeps stored credentials. `apiKey`, `secret` and `passphrase` are never sent back to the window; an empty field means "keep what is saved", so pressing **OK** after a restart no longer wipes the keys.
- Credentials are encrypted at rest (Electron `safeStorage`, machine-bound AES-256-GCM fallback). Old plain configs are read once and re-encrypted. `settings.json` is written with 0600.
- The **OK** lamp only turns green when the L2 credentials are actually accepted. Rejected keys report `l2_failed` instead of a green dot.
- Journal rotates at 10 MB across 5 files and keeps at most 5000 entries in memory, so a long-running install no longer grows a single unbounded log.
- Halt threshold follows the **max steps** setting after a restart. Before, the restore path always assumed 6 losses.
- An arrow is drawn only for an order that actually happened. A rejected order (for example `insufficient_balance`) no longer leaves a phantom marker on the chart.
- Base lot typed in Settings is normalised and applied to the running series.
- **Full body on S** help text corrected: the two modes are different filters, not stricter/looser. Close-through needs the candle to touch the SMA, full body needs it entirely beyond the line — on fast timeframes the toggle can produce more arrows, not fewer.
- New `persistence.test.js` suite covers rotation, halt restore, credential retention, encryption and marker/order consistency.

## 0.8.8 — 2026-09-17

- **Full body on S** toggle in Settings. Off (default) = close through SMA20, more arrows (v0.8.3). On = entire body of the needed color beyond the line (v0.8.4). Pullback on S-1 stays body-only either way.
- Confirms fire only on the **exact** run length, so a 2-bar run does not re-enter when confirms is 0.
- API panel: CLOB `apiKey`, `secret`, `passphrase`, wallet address. OK pings CLOB, resolves the current Up/Down round, and with full L2 checks collateral. Live `marketBuy` still waits for an EIP-712 signer.

## 0.8.7 — 2026-09-17

- Polymarket mark next to the API field is the official round **P** with a light aura.
- Chart no longer wipes arrows on first load or when SMA periods change. Confirm / min-cross / SMA sliders still replay markers live.

## 0.8.6 — 2026-09-17

- Auto venue is **Polymarket CLOB** (`clob.polymarket.com`). **OK** pings `/time`. Gamma resolves the current crypto Up/Down round (`btc-updown-15m-{utcStart}` → Up/Down token IDs). Live `marketBuy` still `auto_not_wired` until an L1/L2 signer exists.
- API panel shows a Polymarket mark next to the key field.

## 0.8.5 — 2026-09-17

- **Confirms** slider: how many extra full same-color candles beyond the fast SMA after the first poke. `0` = first poke (v0.8.4). `1` = wait for one more, then enter.
- **Fast SMA** / **Slow SMA** periods are editable (default 20 / 200). Chart legend follows.

## 0.8.4 — 2026-09-17

- Signal candle `S` must be a **full body** of the needed color beyond SMA20. Open and close both on that side; wicks ignored. A green that straddles SMA20 no longer counts as a long, even if it closes above.

## 0.8.3 — 2026-09-16

- Min-cross on BTC was a no-op at 4 ticks ($0.04). Slider max is now 2000 ticks on BTC ($20). Label shows `$`. Dragging updates arrows only — chart is not reset.

## 0.8.2 — 2026-09-16

- Min-cross slider actually redraws arrows while you drag.
- Label shows ticks **and** dollars (BTC 4 ticks = $0.04). Range 0–500.
- Tick size is applied **before** arrows are replayed after symbol load.

## 0.8.1 — 2026-09-16

- Arrow marks the **entry candle `S+1`**, not the signal candle `S`.
- **Last candle** recenters both time and price so the live bar is on screen.
- Setting **?** tips render in a floating layer — no more clipped text.
- **Save** closes the panel immediately.

## 0.8.0 — 2026-09-16

- Pullback is **body-only**. `S-1` must close entirely beyond SMA20. Wicks do not count (customer case 1 is skipped, case 2 enters).
- Overnight stream: ping/pong, 90s stale reconnect, REST reconcile every 15s so arrows and candles survive a dead socket.

## 0.7.0 — 2026-09-15

- Settings **Save** sits outside the scroll area and always closes the panel.
- Setting hints hide behind a **?** — hover shows the text.
- Chart refresh is applied in the renderer (1 ms vs 1000 ms is visible). **Last candle** / TF / pair **center** the live bar.
- Theme / language no longer wipe entry arrows. Markers stay on the chart while idle.
- Venue SPI (`src/main/brokers`) so a live signer can plug in without touching Engine.

## 0.6.0 — 2026-09-15

- **Min cross** uses the pair’s exchange tick (XRP `0.0001`, not `$1`). 5 ticks = skip 3-tick and 4-tick touches; enter when the **closed** candle is ≥ 5 ticks past SMA20.
- Chart loads **2000** closed candles (was 400). SMA200 is present on the left.
- SMA20/200 on the chart use **closed** candles only — they no longer drift with the live bar, so arrows sit on the signal candle.
- Sliders (refresh, min opening, min cross) apply while you drag. Instrument and timeframe sit in the header as iOS pills. Status is a lamp (red idle / green running). Header arrow removed; blue **Last candle** on the chart stays.

## 0.5.0 — 2026-09-15

- Checklist entry: trend SMA200, pullback through SMA20, confirm on **closed** `S`, bet on **S+1**.
- Settings **Min cross**: skip unless close is at least X ticks beyond SMA20. `0` = any cross.
- Settings close (✕) is no longer clipped by the panel.
- Dead `requirePriorPenetration` flag removed; pullback on `S-1` is part of the rule.

## 0.4.1 — 2026-09-15

- TZ restored: signal only on **closed** candle `S`. Bet is on **S+1**. Forming candle never enters.
- Switching instrument (ETH) no longer crashes on WebSocket close.
- Theme / language are pill switches, not a clipped native dropdown.
- Min-opening hint: closed-candle confirmation, not “don’t enter while MAs overlap”.

## 0.4.0 — 2026-09-15

- Entries fire **as soon as SMA200/20 conditions appear on the live candle**, not after the close.
- SMA20 / SMA200 move with the live candle.
- Paper fill: 0.5% fee, open time, hold time, strike. Balance updates on every fill/settle.
- Notifications toggle (desktop + journal). Paper **Reset** button.
- Max steps (2, 6, …) halt exactly after that many losses.

## 0.3.2 — 2026-09-15

- Live stream host: `data-stream.binance.vision` (Binance `:9443` returns 451 in many regions). Candles move on every trade.

## 0.3.1 — 2026-09-15

- Chart stays pinned to the last candle. Pan left → **Last candle** button (and the header arrow) snaps back.
- Live candle is painted on every animation frame from Binance trades. REST no longer overwrites the forming bar every few seconds.
- Instrument list loads from Binance exchangeInfo (top USDT by volume). Preddy instruments later, same menu.
- SMA200/20 rules unchanged.

## 0.3.0 — 2026-09-15

- Chart is always live. Start/Stop only arms the strategy. Idle = candles, no trade arrows.
- Live candle follows Binance trades over WebSocket. Settings **Chart refresh** 1–1000 ms (default 100).
- Instrument and timeframe are full searchable lists (20 pairs, 1m…1d). Custom menus, not native OS dropdowns.
- Light theme is Apple-like: `#F2F2F7`, system blue `#007AFF`, homogeneous glass. Dark theme unchanged.
- Window buttons are traffic-light dots. Range thumbs are round. Log scrollbar has no up/down arrows.
- Auto immediately pings Preddy. If live balance is missing, the figure shows pulsing red `$0.00`.
- Journal lines are readable: «Setup · UP», «Bet placed», «Win», not raw `mode` / `skip`.
- Feed rail item removed. Chart, Stats, Journal, Settings.

## 0.2.0 — 2026-09-15

- Chart SMA20/SMA200 use **closed candles only**. The live bar still draws; it does not move the averages or create a signal.
- Settings slider **Min opening**: skip when SMA20 and SMA200 are stuck together. `0` = every cross (default). Value is ATR of the 15m bar.
- Paper chart markers stay on the signal candle `S`. The bet is still on `S+1`.
- Windows NSIS installer + macOS DMG via `v0.2.0` tag.

## 0.1.2 — 2026-09-15

- Strategy catalog in the left rail. Active **SMA200/20** lights green.
- New strategies register in `src/main/strategies/catalog.js` and show up in the list.
- Cannot switch strategy while a paper bet is open.

## 0.1.1 — 2026-09-15

- Paper: Stop does not kill an open virtual bet; it settles on the next close.
- Paper: Start does not fire on the already-closed last candle.
- Paper: missed 15m bars are processed in order; poll ticks no longer overlap.
- Paper: 6 losses halt until Confirm lot + Start. Skip does not change the series.
- Paper: restart restores an open paper bet from the journal.

## 0.1.0 — 2026-09-15

- First desktop shell (Windows + macOS).
- Glass UI from the frosted-panel references (~70% TradingView viewport).
- **Paper** mode: MA200 / MA20 rules, martingale ×2 to 6, halt until Start + lot confirm.
- Auto is visible but cannot send live orders (Preddy has no public trading API).
- Settings: API key + OK ping, theme, EN/RU.
- App icon (evening star) and installer shortcuts.
