# Neon Trader — AI Agent Trading on HSKSwap

**HSK Chain Horizon Hackathon · Seoul — Track 1: AI Agent Trading**
([DoraHacks](https://dorahacks.io/hackathon/hskchainseoul/detail))

Track 1 prize pool: **$6,000** (1st $3,000 / 2nd $2,000 / 3rd $1,000).
Submit on DoraHacks by **Wed 3 Dec 2026, 11:00 WIB** (13:00 KST).
Demo Day: **5 Dec 2026** (Seoul, remote pitching available).
Winners announced: **6 Dec 2026**. Entry is free; solo build by `gnds21`.

Live dashboard: **https://asepxy10.github.io/neon-bay/hsk-dashboard.html**

## What Neon Trader is

An AI agent that watches HSKSwap (Uniswap V3 fork) pools on HSK Chain,
spots when a pool price drifts from fair value — its own 5-minute TWAP
**and** the Supra oracle price — and trades the mean-reversion. Every
trade is checked **on-chain** by a vault that caps what the agent can
lose. The agent can never drain the vault, trade into a bad price, or
exceed its limits — even with a bad prompt or a stolen key.

A conversational UI + dashboard shows positions and P&L live and lets
the owner tighten the risk settings.

## Honest status — please read this first

**No live trade is possible on testnet right now, and none is claimed.**
As of 1 Dec 2026:

- Pool prices vs the Supra oracle are far apart — **WHSK ~640 bps,
  WBTC ~2,890 bps** — against the vault's **250 bps** deviation cap.
- The agent's gap vs its own 5-minute TWAP is **0 bps** on both pools
  (nobody else trades these thin testnet pools), below the 150 bps
  signal threshold.
- So the agent correctly decides **NO_TRADE** on every cycle. That is
  the risk system working as designed, not a bug.

We do **not** loosen the caps to force a trade, and we do **not** stage a
fake trade. What *is* proven, end-to-end, is the execution path:

- **Fork tests 30/30 pass** (`scripts/test-vault-fork.ts`, ganache fork
  of live HSK testnet): a BUY of 10 tUSDT executes through the vault
  (out 114.76 tWHSK, oracle-anchored minOut), `TradeExecuted` carries
  the proposalId + journal rationaleHash, `closePosition` fires on dual
  confirmation, and every cap is verified by revert selector
  (`OracleDeviation`, `ProposalReused`, `CooldownActive`,
  `TradeTooLarge`, `VaultPaused`, `OnlyTightening`,
  `StopNotTriggered`). A losing round-trip past the daily cap freezes
  the vault; the owner unfreezes it.
- **Self-tests 13/13 pass** (`npm run day3:selftest`) — deterministic
  checks of the decision / risk / execution logic, no RPC needed.
- Both vaults are **deployed, funded, and verified on-chain on HSK
  testnet** (see below), and the Supra oracle was refreshed on-chain
  with a fresh DORA proof on 1 Dec 2026.

A live trade becomes possible only when a real ≥150 bps gap appears
*and* the pool-vs-oracle deviation falls inside 250 bps. Until then the
agent watches, journals, and abstains — and says why.

## Architecture

```
                 ┌─────────────────────────────┐
                 │  Off-chain agent (TS + viem) │
                 │  src/signals · decision ·    │
                 │  risk · execute · supra      │
                 └──────┬──────────────┬───────┘
                        │ read-only    │ propose
                        ▼              ▼
   HSKSwap pools ──► spot + 5m TWAP   PolicyVault (on-chain)
   Supra oracle ──► oracle price      ├─ caps: trade / epoch /
   QuoterV2 ──────► impact check      │   exposure / slippage
                        │              ├─ oracle-anchored minOut
                        ▼              ├─ dual-confirmation stop
                 hash-chained journal ├─ drawdown freeze
                 data/journal.jsonl   └─ TradeExecuted event
```

### Agent pipeline (one cycle, `npm run day3`)

1. **Signals** (`src/signals.ts`) — for each pool, read `slot0` (spot
   tick) and `observe([300, 0])` (5-minute TWAP tick), plus a QuoterV2
   quote and the subgraph price feed.
2. **Decision** (`src/decision.ts`) — a candidate fires only when
   |spot − TWAP| ≥ **150 bps** AND the quoter impact for the trade size
   is < **50 bps**. Direction: spot above TWAP → sell the base;
   below → buy.
3. **Risk** (`src/risk.ts`) — sizing + caps (see below), 60 s cooldown,
   daily loss cap, stop-loss that closes only when spot **and** 5m TWAP
   are both past the stop (a spike alone cannot trigger it).
4. **Oracle gate** (`src/supra.ts`) — no trade when the pool is >250 bps
   from the Supra oracle price, or the oracle feed is stale (>25 h).
5. **Execute** (`src/execute.ts`) — builds the `exactInputSingle`
   calldata for SwapRouter02 and simulates it with `eth_call`. The
   agent holds **no signing key**; execution goes through the vault.
6. **Journal** — every decision is appended to `data/journal.jsonl`,
   hash-chained (`rationaleHash` / `prevHash` / `hash`), so each
   on-chain `TradeExecuted` event can be matched to its off-chain
   reasoning.

### PolicyVault (on-chain, `contracts/PolicyVault.sol`)

One vault per market (WHSK/USDT, WBTC/USDT). Roles: owner / agent /
guardian. The router, pool, and oracle adapter are immutable at deploy.

- Per-trade, per-epoch, and exposure caps.
- Oracle-anchored slippage floor (`oracleMinOut`) — the vault, not the
  agent, sets the minimum acceptable output.
- Dual-confirmation stop (`closePosition`): spot **and** 5m TWAP must
  both be past the stop.
- Drawdown freeze: a losing day past the cap freezes the vault until
  the owner unfreezes it.
- Every trade emits `TradeExecuted` with a `proposalId` +
  `rationaleHash` matching a hash-chained journal entry.
- Only-tightening rule: the agent/owner can tighten limits freely but
  can only loosen them with guardian confirmation.

Design notes: `contracts/DESIGN.md`. Single-file Remix-ready build:
`contracts/PolicyVault.flattened.sol`. Compiled artifact (ABI +
bytecode): `contracts/artifacts/PolicyVault.json`. Compiles clean with
solc 0.8.39, evmVersion paris, optimizer 200 — bytecode 17,079 bytes,
deployed 13,788 bytes.

### Supra oracle (`contracts/SupraAggregatorAdapter.sol`)

A Chainlink-AggregatorV3-shaped adapter over Supra's pull oracle
(storage contract + pair index), written for the vault. The agent
fetches a fresh DORA proof from
`https://rpc-mainnet-dora-2.supra.com/get_proof` (body
`{"pair_indexes":[0,517],"chain_type":"evm"}`) and submits it on-chain
via `verifyOracleProof` on the pull contract. Pair 0 = BTC/USD,
pair 517 = HSK/USD, both 8 decimals.

**Gotchas found the hard way (Day 3–6):**

- The DORA endpoint sends **no CORS headers** — a browser `fetch`
  fails; fetch the proof with `curl` outside the browser.
- Remix's script-runner `send()` calls from inside its iframe **never
  reach MetaMask** (silent stall, no popup, no error, no tx). Use the
  main Remix UI (Deployed Contracts → Transact) for user-confirmed txs.
- Remix (ethers) rejects constructor addresses whose mixed-case is not
  valid EIP-55 checksum — **lowercase all addresses** before pasting.
- The testnet router is Uniswap **SwapRouter02** (7-field
  `exactInputSingle`, no deadline, selector `0x04e45aaf`), **not** the
  8-field v3-periphery version (selector `0x414bf389`, which reverts
  empty on this router). Proven by ganache opcode trace, router
  bytecode scan, and live `eth_call`. The vault and `src/execute.ts`
  both use the 7-field interface; expiry is enforced by the vault's own
  `deadline` argument.

## Live testnet deployment (chain 133) — verified on-chain 1 Dec 2026

Owner of both vaults: burner wallet
`0x27Fd42D8052DFaF83218D36aa61711eB3c6fE8F8`.
Each vault was funded with **100 tUSDT**
(`approve` + `depositQuote(100_000_000)`); burner tUSDT left: 800.

| | Vault 1 — WHSK/USDT | Vault 2 — WBTC/USDT |
|---|---|---|
| **Vault** | `0x3f2D09C6b42b7f1af07Bb4185BF88BB0c46b0109` | `0xB69eEf0B3B8Dd3841fc9418A2D4152bD0F2c5353` |
| Deploy tx | `0x5bac12db3fb9bb1572da4024fae9c55428514c7219cd5809fc7c6f467542fcfb` | `0xf7242be6dfdd76e3bcce8554046302ed3bcb27b5c3551f9f13e9f6f5135faced` |
| Block | 36454261 | 36454598 |
| Approve tx | `0x89a458343b82b178e6a4ccddbe92647a64599a597891883950668557eac98041` | `0x607f46e483fbffb1ced943f1ae7a46572755c8bcc08f2fd298395199c5f85436` |
| Deposit tx | `0x2761921d652dd05730f91170860329c6019bfb3c5a256df69c39f1f0249998e2` | `0x0ecd2b16aec440a9084657adfd2bff6f0bbae91db16e0e4733d6037f380ed10e` |

Both vaults have bytecode on-chain (13,788 bytes each); Sourcify
auto-verification failed for chain 133 (not indexed) — the contracts
are proven on-chain anyway.

### Oracle proof (fresh, 1 Dec 2026)

`verifyOracleProof` tx
`0x409b6fd56b4c0e397e2c8620f223d8ce51b175da9d41e12513dc6114af8c57c5`,
block **36455976**, to pull
`0x443A0f4Da5d2fdC47de3eeD45Af41d399F0E5702` — status success.
Oracle now fresh: **HSK/USD $0.0819, BTC/USD $60,532.36**
(`maxOracleAge` 90,000 s ≈ 25 h, so fresh until ~12:16 WIB 2 Dec 2026;
re-submit a fresh proof if the demo is recorded after that).

### Testnet addresses (chain 133)

- SwapRouter02 `0xa6914E66690c6794244B5f66a09eAEbf66254237`
- QuoterV2 `0x73820d9eE5Bf1BfcD429580320FC7A374E8fa1cC`
- Pools (fee 3000): WHSK/USDT
  `0x840fa6e439F52cEa60dABec8BBB820DE80dDb542`,
  WBTC/USDT `0x9d6A06ae873aD5d34ef13Ac8afE3BA80d1A5eF07`
- Supra pull `0x443A0f4Da5d2fdC47de3eeD45Af41d399F0E5702`,
  storage `0x6Cd59830AAD978446e6cc7f6cc173aF7656Fb917`
- Tokens: tUSDT `0xD57a8171b83E154145f47DcE512786173a9A36ca` (6d),
  tWHSK `0x198c3EC5530463290e2F16988Bf6B8006F4C6995` (18d),
  tWBTC `0x2C7A171A58AE1690Cf1e01e296aB0CF9Dfc04aA2` (8d)
- Burner balances (1 Dec): **0.0922 tHSK / 800 tUSDT / 0.01 tWBTC /
  10,000 tWHSK**

Mainnet (chain 177) addresses verified Day 1 are in
`src/addresses.ts`. Note: the hackathon admin confirmed on 1 Dec 2026
that **testnet deployment suffices before Demo Day** — mainnet deploy
is not required for submission. (Winning teams may still need a
mainnet deploy to claim prizes; that is a post-win step.)

## Risk caps

| Limit | Value |
|---|---|
| Max per trade | $100 |
| Max per epoch (day) | $250 |
| Max exposure | $150 |
| Max slippage | 250 bps |
| Max oracle deviation | 250 bps |
| Max oracle age | 90,000 s (~25 h) |
| Cooldown between trades | 60 s |
| Daily loss cap | $50 |
| Signal threshold (spot vs 5m TWAP) | 150 bps |
| Quoter-impact gate | < 50 bps |

Round-trip cost on the fee-3000 pools is ~60 bps fees + ~40 bps
impact, so a 150 bps gap leaves ~50 bps of edge before gas. The
threshold was calibrated Day 2 against live pool data; only the two
Flow fee-3000 pools can ever pass both gates.

## How to run

Requires Node ≥ 20.

```bash
npm install
npm run build
```

Copy `.env.example` to `.env` if you need to override RPC URLs; the
defaults point at the public HSK testnet/mainnet RPCs. **Never commit
`.env`. The agent never needs a private key** — it is read-only plus
`eth_call` simulations; all signing happens in the operator's wallet
(MetaMask / Remix).

```bash
npm run check:testnet   # testnet + mainnet blocks, burner tHSK balance
npm run verify:testnet  # verify router / quoter / tokens / pools on-chain
npm run scan            # full calibration scan of the testnet pools
npm run start           # read-only signal scan of the two tradeable pools
npm run day3            # full agent cycle (decisions, risk, staging calc,
                        # Supra proof dry-run) — read-only, no tx sent
npm run day3:selftest   # 13 deterministic unit tests (no RPC)
npm run dashboard       # live dashboard at http://127.0.0.1:8787/
```

The dashboard (`dashboard/index.html`, served by `src/dashboard.ts`)
shows agent status, signals (spot vs TWAP, gap, impact, oracle,
decision), positions & P&L, risk caps, vault status, burner balances +
allowances, and the hash-chained journal. A static snapshot is published
at https://asepxy10.github.io/neon-bay/hsk-dashboard.html
(source: `dashboard-static/hsk-dashboard.html`).

### Oracle setup (refresh the on-chain price)

1. Fetch a fresh DORA proof (outside the browser — no CORS headers):
   ```bash
   curl -s https://rpc-mainnet-dora-2.supra.com/get_proof \
     -H 'Content-Type: application/json' \
     -d '{"pair_indexes":[0,517],"chain_type":"evm"}'
   ```
   The response's `proof_bytes` is bare hex without `0x`.
2. In Remix (main UI, not the script runner), call `verifyOracleProof`
   on the pull contract with the proof bytes. One tx refreshes both
   pairs; re-submit whenever the age nears 25 h.

### Deploying the vaults (Remix, testnet)

```bash
npx tsx scripts/deploy-prep.ts
```

It prints both markets' constructor args (human + ABI-encoded) and the
exact MetaMask steps. Upload `contracts/PolicyVault.flattened.sol` to
Remix, compile with solc **0.8.39, evmVersion paris, optimizer 200**,
deploy both vaults (lowercase the addresses first), then per vault
`approve` + `depositQuote(100 tUSDT)`, then submit a fresh DORA proof
(see above). Mainnet variant: `scripts/deploy-prep-mainnet.ts`
(adapters first — `contracts/SupraAggregatorAdapter.sol` — then vaults).

### Tests

```bash
npm run day3:selftest            # 13/13 deterministic tests
npx tsx scripts/test-vault-fork.ts   # 30/30 fork tests (ganache fork of
                                     # live HSK testnet; throwaway local
                                     # accounts only — no real keys)
npx tsx scripts/compile-vault.ts    # recompile PolicyVault via solc
```

## Build log (Days 1–6)

- **Day 1 (24 Nov):** scaffold (TS + viem); verified mainnet + testnet
  HSKSwap addresses on-chain; live scan read real pool state (all pools
  dead: 0 bps gap — expected). Vault design written.
- **Day 2:** testnet SwapRouter02 + QuoterV2 verified on-chain; Flow's
  tWBTC + fee-3000 pools found; QuoterV2 + subgraph feed wired;
  150 bps threshold calibrated (+ <50 bps impact gate); token faucets
  claimed (1,000 tUSDT / 0.01 tWBTC / 10,000 tWHSK).
- **Day 3:** agent core (signal → decision → risk → execute), hash-chained
  journal, Supra proof flow working end-to-end; oracle found ~7 days
  stale and refreshed on-chain by the operator. Staging economics
  checked honestly: WHSK cannot be moved 150 bps with the faucet
  balance; WBTC staging exceeds the $100 trade cap — staging is a demo
  cost, not a profit path.
- **Day 4 (27 Nov):** PolicyVault built; the 8-field vs 7-field router
  bug found and fixed (see above); fork tests 30/30; self-tests 13/13.
- **Day 5 (28 Nov):** dashboard built and published to GitHub Pages.
- **Day 6 (1 Dec):** both PolicyVaults deployed + funded on testnet;
  mainnet oracle path resolved (Supra pull/storage verified on mainnet);
  admin confirmed testnet suffices before Demo Day; fresh DORA proof
  submitted on-chain — oracle fresh, agent live and correctly abstaining.

## Links

- Hackathon: https://dorahacks.io/hackathon/hskchainseoul/detail
- Dashboard: https://asepxy10.github.io/neon-bay/hsk-dashboard.html
- HSK testnet explorer: https://testnet-explorer.hskchain.net
- HSK faucet: https://hsk.xyz/faucet

## License

MIT. Supra adapter adapted from Flow's repository (Apache-2.0, see
`contracts/SupraAggregatorAdapter.sol` header).
