# PolicyVault — design (Day 1 draft, deploy Day 6 on mainnet)

Inspired by the Flow/Avow vault pattern, simplified for a 9-day build.
The vault holds the funds. The agent key can ONLY trade inside the limits.
Only the owner key can withdraw or loosen limits.

## Roles
- `owner` — human (anggara's wallet). Deposits, withdraws free balance,
  amends limits (looser), unpauses, revokes.
- `agent` — hot key the off-chain agent uses. Can only call `execute()`
  (trade inside limits) and `pause()`. Can NEVER withdraw or raise limits.
- `guardian` — second device key. Can only `pause()`. Unpause is owner-only.

## Immutables (fixed at deploy, one vault per market)
`quoteToken` (USDT), `priceToken` (WHSK/WBTC), `router` (HSKSwap
SwapRouter02), `pool`, `factory`, `oracle` (Supra adapter), `priceDecimals`.

## Limits (owner-set, agent can only tighten)
- `maxTradeUsd` — per trade, e.g. $100 testnet / $5–10 mainnet demo size.
- `maxEpochUsd` — per 24h epoch, e.g. $250.
- `maxExposureUsd` — max value held in priceToken, e.g. $150.
- `maxSlippageBps` 250, `maxOracleDeviationBps` 250 (pool vs oracle),
  `maxExitDiscountBps` 500, `maxOracleAge` 90000s, `cooldown` 60s.

## execute() checks (all revert with a named error on failure)
1. Not paused; caller is the agent.
2. Trade size <= maxTradeUsd; epoch spend + size <= maxEpochUsd;
   resulting exposure <= maxExposureUsd; cooldown elapsed.
3. Oracle price fresh (age <= maxOracleAge) and pool spot within
   maxOracleDeviationBps of the oracle price — a stale/manipulated
   pool price can never trigger a trade.
4. `minAmountOut` computed from the oracle price, not from the pool —
   the slippage floor is oracle-anchored (a `minAmountOut = 1` trade
   reverts, as in Flow's rogue-agent tests).
5. Swap via the fixed router + fixed pool only; output stays in the vault.

## Stop-loss / take-profit (off-chain keeper, on-chain enforced)
- The agent posts a stop level per position; a keeper (anyone) may close
  a position once spot AND 5-minute TWAP are both past the stop — the
  same dual-confirmation Avow uses, so a spike alone cannot trigger it.
- Daily loss limit: if realised losses today >= limit, `execute()` reverts
  until the next UTC day; a drawdown past the limit freezes the vault
  until the owner unfreezes it.

## Accounting
- Every `execute()` emits `TradeExecuted(proposalId, rationaleHash, ...)`;
  the off-chain journal stores the full reason and hashes it on-chain.
- NAV is marked at the pool TWAP; P&L = realised + unrealised vs deposits.

## Day 6 deploy checklist (mainnet, ~$5–10 real HSK)
1. Owner funds the deployer wallet with a few HSK (gas) + the demo
   trading capital in USDT (tiny — $5–10 of trades total).
2. Deploy one vault per market (WHSK/USDT first; WBTC/USDT if time).
3. Verify source on Blockscout; record addresses in `deployments/177.json`.
4. Tiny end-to-end trade on mainnet, then a smoke-test journal entry.
5. Demo video records the vault + UI, never the private keys.
