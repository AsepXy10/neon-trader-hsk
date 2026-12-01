# Day 5 — Agent Dashboard UI (28 Nov 2026)

Read-only live dashboard for the Neon Trader agent (HSK Chain Horizon
Hackathon, Track 1). Shows the agent's live testnet state; **nothing here
signs, sends, or simulates a state-changing call** — every on-chain read
is a view/`eth_call`. No mainnet, no real funds, no signing key.

## What was built

- `src/dashboard.ts` — Node `http` server (no new dependencies; run with
  tsx). `GET /` serves the page, `GET /api/status` returns one JSON
  snapshot built by reusing the existing modules — no agent-core code was
  rewritten:
  - `signals.ts` → pool snapshots (spot, 5m/1h TWAP, liquidity) + quoter
    impact for a 100 tUSDT candidate
  - `decision.ts` → per-market decision (direction, size, expected edge,
    rationale + the five checks) with the live state
  - `supra.ts` → Supra oracle price/age/freshness + pool-vs-oracle deviation
  - `risk.ts` → `LIMITS`, `loadState()` (positions, epoch spend, realised
    PnL, cooldown), `checkStops()` (dual-confirmation)
  - `execute.ts` → router allowances (read-only)
  - `data/journal.jsonl` → last 20 entries + full hash-chain verification
    (link check **and** content fingerprint; decision entries carry
    `decide()`'s own keccak rationaleHash inside the fingerprinted object)
  - `data/vaults.json` (optional) → if vault addresses are recorded, the
    dashboard reads `paused/frozen/navQuote/exposureQuote/epochSpend/
    realizedLossToday/oraclePrice/spotPrice` from the PolicyVault artifact;
    until then both vaults show NOT DEPLOYED with the deploy-prep pointer.
- `dashboard/index.html` — single self-contained page (no CDN/fonts):
  agent status, signals table (spot vs 5m/1h TWAP, gap, impact, oracle,
  decision + rationale), positions & P&L, risk caps with live usage,
  vault status, burner balances + router allowances, hash-chained journal.
  Auto-refreshes `/api/status` every 15 s; per-market failures render as
  an error row instead of killing the page; a failed collect serves the
  last good snapshot marked STALE.
- `package.json`: added `"dashboard": "tsx src/dashboard.ts"`.

## How to run

```bash
cd ~/workspace/hsk-hackathon
npm run dashboard            # http://127.0.0.1:8787/  (API: /api/status)
DASHBOARD_PORT=8899 npm run dashboard
```

Server is currently running (tsx pid 9397, started 28 Nov ~09:18 WIB);
stop it with `kill <pid>` (`pgrep -f "tsx src/dashboard.ts"` to find it).
`npm run build` is clean; `npm run day3:selftest` untouched (13/13).

## Verified live (28 Nov 2026, ~09:15 WIB)

- `GET /` 200 (13,463 bytes); `GET /api/status` 200 in ~3.6 s;
  inline JS passes `node --check`.
- Live scan (`npm run day3` cycle, 02:15 UTC): both Flow fee-3000 pools
  gap 0 bps → NO TRADE; WHSK spot 0.086885, WBTC spot 77,178.13;
  balances 0.0994 tHSK / 1,000 tUSDT / 0.01 tWBTC / 10,000 tWHSK;
  router allowances all 0 (expected — no approve yet).
- Journal: 14 entries, chain **VALID** (first live cycle today appended 2
  fresh decisions). Note: an earlier `valid=false` was a stale server
  holding port 8787 after a code edit, not a broken chain — the old
  process was killed by PID and the server restarted.
- Honest states the dashboard surfaces: Supra oracle is **stale again**
  (HSK $0.08132 / BTC $60,291.85, age ~94.6 h > 25 h max) and pools sit
  684 bps (WHSK) / 2,801 bps (WBTC) from the oracle — any trade would
  fail the oracle gate until a fresh DORA proof refreshes it. No open
  positions; realised PnL today 0.

## Still missing / for Day 6–7

- **Vaults not deployed** (user step, Day 4): no `data/vaults.json` yet —
  deploy both vaults via Remix + MetaMask (`scripts/deploy-prep.ts`),
  deposit 100 tUSDT each, then save addresses as
  `data/vaults.json` (`{"whsk": "0x…", "wbtc": "0x…"}`) and the dashboard
  picks up live vault state automatically. First `execute()` will revert
  `OracleDeviation` until the pool recenters — caps working as designed.
- **Day 6 (mainnet deploy):** NOT this dashboard's job — needs the user
  + real HSK. The dashboard is testnet-only (chain 133 hardcoded) and
  must be pointed at mainnet addresses before it can show mainnet state.
- **Day 7 (demo video):** screen-record the dashboard with a live cycle;
  good shots: 0-bps gap → NO TRADE rationale, stale-oracle banner state,
  journal hash-chain VALID badge, and (once deployed) vault NAV/exposure.
- Nice-to-haves not built: a daemon mode (agent is on-demand; the
  dashboard shows "last cycle" from the journal), historical charts
  (journal has decisions only — no price history is stored), and
  authenticated/remote access (binds 127.0.0.1 only by design).
