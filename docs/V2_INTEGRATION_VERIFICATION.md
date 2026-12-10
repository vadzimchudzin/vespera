# V2money / main integration — local verification

This is an unreleased V2money integration, not a production release. No server deployment, release, main update or remote push was performed. GitHub branch updates require the owner's separate review. Package identity stays V2 `0.28.2`; inherited main changes do not turn this into a main release.

## Merge inputs

- First parent (V2money): `b94b9e0a8dcb39000b51770d29a112b52d3016bf`.
- Second parent (main): `b3980b8fd5910a3abf478ac19f695c004973447f`.
- Common ancestor: `72b90de819360d3c1500f260130c5438b8ea2735`.

## Semantic resolutions

- Engine, journal and sale submission combine main signing/market routing, approvals, fees, durable submission intent and reconciliation with V2 account isolation. Ambiguous submissions are not blindly retried. Overlapping partial-sale reconciliation applies each fill once. Reset/restart preserves distinct Paper/Auto/Agents bookkeeping.
- V2 Agents retain their independent paper desk, a9 latency-arbitrage lane and a10 LP lane, certificate reporting and paper capital. Agents live requests remain refused (`agents_live_requires_certificate`), including desktop IPC, server and Telegram paths. This gate is not retroactively applied to the separate legacy Auto workflow.
- Async a9/a10 discovery, socket/book builds and a9 settlement responses are fenced across stop/reset/restart. A stale settlement cannot change a fresh run's paper P&L; a fresh request can still settle the new run.
- AI keeps V2 shared budget and agent recommendation routing while inheriting main language/error/recovery behavior. Reservation failures do not replay paid requests. Non-owner heartbeat returns HTTP 200 with `connected:false`, without altering ownership or last-seen state.
- Research keeps main setup/version routing, parallel Paper and persistence. Legacy V2 setup migration validates the original fingerprint before normalization. Feed-gap settlement uses recovered candles without contaminating another paper book. Backtests use one historical exchange source per dataset and honor date bounds.
- Collector supports new Gamma position IDs/exchange V3 and legacy token IDs/exchange V2 without silently replacing invalid new IDs. Source/exchange changes affect discovery signatures. Manifest corruption is quarantined and reindexed; torn-chunk recovery preserves verified data.
- Renderer retains the V2 Agents desk and inherited main close controls, saved group/version feedback, AI-to-Research route, RU field alignment, disconnected `$0.00` animation and actual Paper arrows/hover/toggle. Narrow Agent Desk equity content now wraps instead of clipping.
- Package/test scripts are a union, including all seven added merge regression files and main zero-fill regression. The lockfile was regenerated to match V2 Electron `^44.10.1` (resolved `44.12.2`), not copied blindly from main's incompatible `44.7.0` lock. The V2 test workflow is enabled; an unrelated main release-request change was not imported.

## Implemented versus planned

Implemented and tested here: paper Agent Desk and separate balances, a9/a10 paper lifecycle, collecting/certificate presentation and live rejection, collector schema/discovery/storage recovery, existing Research Backtest/parallel Paper, and desktop controls described above.

`AGENTS.md` and `V2MONEY_PLAN.md` include roadmap material. This merge does **not** establish profitable edge, production-ready arbitrage/market making, 14 days of uninterrupted collected data, historical order-book replay, OrderFilled/blockchain or Parquet ingestion, Monte Carlo ruin guarantees, a complete portfolio executor, or certified live-agent execution. Collecting/prototype states are not proof of profitability. The old Research model remains an explicitly approximate underlying-candle/$0.50 entry simulation, not a historical Polymarket fill reconstruction. Controlled winning fixtures are algorithm checks, not profit evidence.

## Actual checks

Runtime: Node `22.24.0`; actual Linux Electron `44.12.2`, matching the regenerated lock.

- Clean isolated production dependency install: `npm ci --omit=dev --ignore-scripts --no-audit --no-fund` — passed (84 packages).
- Clean isolated full locked dependency install: `npm ci --ignore-scripts --no-audit --no-fund` — passed (353 packages). Electron was downloaded separately and its binary version verified; installation scripts were not run by npm.
- `PATH=/home/user/vespera-local/node/bin:$PATH npm test` — **80/80 test files passed**, final frozen-tree run: 82 seconds. Explicit default list includes new AI, Agents, engine account/sale race and three Research regression files.
- `scripts/v2MergeUIRun.sh scripts/v2MergeUIDesk.cjs /home/user/vespera-v2-electron/electron /home/user/vespera-ui-lab/tools/node_modules/playwright /home/user/vespera-ui-lab/v2-merge-evidence` — passed.
- Same command with `scripts/v2MergeUIResearch.cjs` — passed.
- A clean export of the staged index, with only freshly installed locked dependencies linked, passed `npm test` again: **80/80 files in 88 seconds**. Both portable desktop scripts also passed against that export. No ignored fixture/source file is needed.
- All file paths from both parent trees remain present. No `node_modules`, output/runtime binaries or credential files were added. The inherited proxy-test PEM key is a public local-test fixture, not an account credential.
- `git diff --cached --check` and unmerged-index check — passed before commit.

The committed portable Linux runner accepts explicit Electron and Playwright paths, defaults the source to its checkout and evidence to ignored `out/`. It requires sudo network namespaces, ip, setpriv and xvfb-run; Playwright is an external test tool, not an application dependency. Fixture code is committed as `scripts/v2MergeUIFixtures.cjs`; no lab fixture file or hardcoded lab path is needed.

Desktop harnesses launch the real application from this checkout with isolated fixture profiles. They exercise nine app-panel close controls, Escape, menu navigation, saved group and setup version readback, a9/a10 paper allocations/certificates, live Agent rejection, AI errors and local-provider recommendation → Research, Backtests and two parallel Paper runs with independent balances/fees, and visible Paper arrow hover/toggle. AI provider responses and market/candle feeds are controlled fixtures; the renderer, IPC and application research/accounting paths are real.

Screenshots were generated in `/home/user/vespera-ui-lab/v2-merge-evidence/`, including `agent-desk-v2.png`, `agent-desk-v2-lp.png`, `agent-desk-paper-gate.png`, `disconnected-balance.png`, `stakes-group-saved.png`, `setup-version-saved.png`, `research-ru-layout.png`, `recommendation.png`, `backtest-journal.png`, `paper-journal.png`, `paper-chart-hover.png` and `paper-chart-hidden.png`.

## Remaining limits

- Standalone collector HTTP/WebSocket proxy behavior was not exercised. Its unchanged V2 CLI has no collector-specific proxy flag or application proxy binding; programmatic transport injection remains available. Passing Agents proxy tests must not be described as verification of standalone collector proxy routing.
- No billed external AI request, live trade, production server action, multiday public collection soak, installer build, or native Windows/macOS session was performed. Linux desktop fixtures and deterministic tests do not prove those paths.
- Captured/synthetic Gamma schemas and controlled feeds establish parsing/accounting behavior, not uninterrupted current venue availability or profitable execution.
