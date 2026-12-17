# Vespera 0.31.17 — automatic Polymarket settlement

## Changes since 0.31.16

- Automatic settlement now requires the same independent Chainlink evidence as the execution server. Proposed or disputed UMA results, missing token evidence and malformed prices cannot advance the ladder.

## Local verification

- Node.js 22 on Linux: 64/64 test files passed. Extracted the local NSIS installer and verified x64, version 0.31.17 and all 135 tracked source files against the packaged ASAR.
- Local Windows build SHA-256 (CI builds may differ): `4e0eb574e6db7ae7fe345510de7c2f7e077bcd516769723d3733e93a8d3c3667`.
- Windows x64: unsigned standalone NSIS installer, maximum compression, differential packaging disabled, en-US and ru locales. Installation on Windows and the macOS build have not been verified locally.
- In server mode, update the execution server separately; installing the desktop client alone does not update it.

## Limitations and operator acceptance

- No real-money order was placed while preparing this release.
- A pending intent made from an order journaled by an older build carries no fee schedule; the documented crypto schedule (`0.07`/`1`) is assumed for it and logged as `resting_fee_assumed`. A maker fill — what a resting order usually gets — pays no fee either way, and a taker leg whose real rate differs is still refused rather than booked.

## Security audit limitations

Passing tests does not constitute an independent security audit or prove all venue or failure modes. Keep private keys, recovery codes, token files and data backups access-controlled. An exchange outage, pending trade, unavailable proof or storage failure must not be bypassed by manually changing ownership.
