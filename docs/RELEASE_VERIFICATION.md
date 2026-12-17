# Vespera 0.31.15 — order verification and settlement

## Changes since 0.31.14

- A missing or mismatched ID on a journaled FAK response now leaves the signed order pending for reconciliation instead of booking an unrelated fill.
- Resting fills are reconciled against signed collateral and confirmed trades, including partial fills and fills during cancellation.
- Preserve settlement intent across restarts and show pending settlement checks in Telegram.

## Local verification

- Node.js 22 on Linux: 64/64 test files passed. Built the Windows x64 NSIS installer locally using Electron Builder and Wine. Extracted the installer and verified the architecture, package version and all 135 files in src against the packaged ASAR.
- Unsigned Windows installer; not run on Windows. No macOS DMG built or verified on this Linux host.
- SHA-256: `d56b0b648b91ecc851b29ada367cc9a5e6640b842637f0c981a37ccce440d5fe  Vespera-0.31.15-win-x64.exe`
- In server mode, update the execution server separately; installing the desktop client alone does not update it.

## Limitations and operator acceptance

- No real-money order was placed while preparing this release.
- A pending intent made from an order journaled by an older build carries no fee schedule; the documented crypto schedule (`0.07`/`1`) is assumed for it and logged as `resting_fee_assumed`. A maker fill — what a resting order usually gets — pays no fee either way, and a taker leg whose real rate differs is still refused rather than booked.

## Security audit limitations

Passing tests does not constitute an independent security audit or prove all venue or failure modes. Keep private keys, recovery codes, token files and data backups access-controlled. An exchange outage, pending trade, unavailable proof or storage failure must not be bypassed by manually changing ownership.
