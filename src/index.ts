/**
 * Neon Trader — HSK Chain AI agent trading (Track 1). Day 2: read-only
 * scan of the tradeable pools (Flow's fee-3000 pools only — the Day-1
 * pools are untradeable; see the calibration note in src/signals.ts).
 * Spot + 5m TWAP + quoter impact, then the gap+impact candidate rule.
 */
import { TESTNET } from './addresses.js';
import { readPoolExtended, measureImpact, evaluateWithQuote } from './signals.js';
import type { Address } from 'viem';

const MARKETS = [
  {
    pool: TESTNET.pools.flowWhskUsdt3000, pair: 'tWHSK/tUSDT',
    base: TESTNET.flowTokens.tWhsk, quote: TESTNET.flowTokens.tUsdt,
    baseDec: 18, quoteDec: 6, fee: 3000, size: 1000n * 10n ** 18n,
    dec0: 18, dec1: 6, baseIsToken0: true,
  },
  {
    pool: TESTNET.pools.flowWbtcUsdt3000, pair: 'tWBTC/tUSDT',
    base: TESTNET.flowTokens.tWbtc, quote: TESTNET.flowTokens.tUsdt,
    baseDec: 8, quoteDec: 6, fee: 3000, size: 100_000n, // 0.001 tWBTC
    dec0: 8, dec1: 6, baseIsToken0: true,
  },
] as const;

async function main() {
  console.log('Neon Trader — HSK testnet signal scan (read-only, no trades)');
  for (const m of MARKETS) {
    try {
      const snap = await readPoolExtended(m.pool, m.dec0, m.dec1);
      const { execPrice, impactBps } = await measureImpact(
        snap, m.base as Address, m.quote as Address, m.size, m.fee,
        m.baseDec, m.quoteDec, m.baseIsToken0,
      );
      const c = evaluateWithQuote(snap, m.pair, impactBps);
      console.log(
        `${m.pair} ${m.pool}:\n` +
        `  spot tick ${snap.tick} | 5m TWAP ${snap.twapTick5m} | 1h TWAP ${snap.twapTick1h} | spot ${snap.spotPrice.toFixed(6)}\n` +
        `  quote exec ${execPrice.toFixed(6)} | impact ${impactBps.toFixed(1)} bps\n` +
        `  -> ${c.direction} (${c.reason})`,
      );
    } catch (e) {
      console.log(`${m.pair} ${m.pool}: READ FAILED — ${String((e as Error).message).slice(0, 120)}`);
    }
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
