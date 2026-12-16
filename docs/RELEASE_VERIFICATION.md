# Vespera 0.31.14 — resting order recovery

## Changes since 0.31.13

- Recovery keeps the largest previously observed matched quantity for a resting order. A later zero or an incomplete set of trades cannot clear that evidence.
- Telegram distinguishes an unavailable lookup from a confirmed outcome. Keep trading paused while the outcome is unknown.
- The server upgrade checks Node.js and sudo up front, bounds its health probe and reports failed preflight as a failure.

## Local verification

- Node.js 22 on Linux: 64/64 test files passed. The Windows x64 NSIS installer was unpacked and checked against the patched sources. It is unsigned and has not been run on Windows.
- In server mode, update the execution server separately; installing the desktop client alone does not update it.

## Limitations and operator acceptance

- No real-money order was placed while preparing this release.
- A pending intent made from an order journaled by an older build carries no fee schedule; the documented crypto schedule (`0.07`/`1`) is assumed for it and logged as `resting_fee_assumed`. A maker fill — what a resting order usually gets — pays no fee either way, and a taker leg whose real rate differs is still refused rather than booked.

## Security audit limitations

Passing tests does not constitute an independent security audit or prove all venue or failure modes. Keep private keys, recovery codes, token files and data backups access-controlled. An exchange outage, pending trade, unavailable proof or storage failure must not be bypassed by manually changing ownership.
