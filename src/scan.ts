/**
 * Day 2 — live calibration scan (read-only).
 * For every known testnet pool: spot tick, 5m TWAP, 1h TWAP, gaps in bps,
 * a QuoterV2 quote for a standard size (price impact), plus bytecode
 * checks for the position manager / multicall from Flow's 133.json.
 * Prints the calibration conclusion for the 150 bps candidate threshold.
 */
import { createPublicClient, http, getAddress, type Address } from 'viem';
import { hskTestnet } from './chains.js';
import { TESTNET } from './addresses.js';
import {
  readPoolExtended,
  getQuote,
  priceFromSqrtPriceX96,
  evaluate,
  fetchSubgraphPools,
} from './signals.js';

interface PoolCfg {
  label: string;
  pool: Address;
  base: Address; // token we sell in the quote
  quote: Address; // token we receive
  baseDec: number;
  quoteDec: number;
  fee: number;
  quoteSize: bigint; // standard trade size in base units
  token0Dec: number;
  token1Dec: number;
  baseIsToken0: boolean; // true when the base token is pool token0
}

const POOLS: PoolCfg[] = [
  {
    label: 'Day1 USDT/WHSK fee500',
    pool: TESTNET.pools.usdtWhsk500,
    base: TESTNET.tokens.whsk, quote: TESTNET.tokens.usdt,
    baseDec: 18, quoteDec: 18, fee: 500,
    quoteSize: 1000n * 10n ** 18n, token0Dec: 18, token1Dec: 18, baseIsToken0: false,
  },
  {
    label: 'Day1 USDT/WHSK fee10000',
    pool: TESTNET.pools.usdtWhsk10000,
    base: TESTNET.tokens.whsk, quote: TESTNET.tokens.usdt,
    baseDec: 18, quoteDec: 18, fee: 10000,
    quoteSize: 1000n * 10n ** 18n, token0Dec: 18, token1Dec: 18, baseIsToken0: false,
  },
  {
    label: 'Day1 USDC/WHSK fee10000',
    pool: TESTNET.pools.usdcWhsk10000,
    base: TESTNET.tokens.whsk, quote: TESTNET.tokens.usdc,
    baseDec: 18, quoteDec: 6, fee: 10000,
    quoteSize: 1000n * 10n ** 18n, token0Dec: 6, token1Dec: 18, baseIsToken0: false,
  },
  {
    label: 'Flow tWHSK/tUSDT fee3000',
    pool: TESTNET.pools.flowWhskUsdt3000,
    base: TESTNET.flowTokens.tWhsk, quote: TESTNET.flowTokens.tUsdt,
    baseDec: 18, quoteDec: 6, fee: 3000,
    quoteSize: 1000n * 10n ** 18n, token0Dec: 18, token1Dec: 6, baseIsToken0: true,
  },
  {
    label: 'Flow tWBTC/tUSDT fee3000',
    pool: TESTNET.pools.flowWbtcUsdt3000,
    base: TESTNET.flowTokens.tWbtc, quote: TESTNET.flowTokens.tUsdt,
    baseDec: 8, quoteDec: 6, fee: 3000,
    quoteSize: 100_000n, // 0.001 tWBTC
    token0Dec: 8, token1Dec: 6, baseIsToken0: true,
  },
];

async function main() {
  const client = createPublicClient({ chain: hskTestnet, transport: http() });

  console.log('--- bytecode: position manager + multicall (Flow 133.json) ---');
  for (const [label, addr] of [['positionManager', TESTNET.positionManager], ['multicall3', TESTNET.multicall3]] as const) {
    const code = await client.getBytecode({ address: addr });
    console.log(`${label} ${addr}: ${code ? `${code.length} hex chars` : 'NONE'}`);
  }

  console.log('\n--- subgraph: our 5 pools ---');
  const sg = await fetchSubgraphPools(POOLS.map((p) => p.pool));
  for (const p of sg) {
    console.log(`${p.id.slice(0, 10)}… ${p.token0.symbol}/${p.token1.symbol} fee ${p.feeTier} txCount ${p.txCount} liquidity ${p.liquidity} TVL_USD ${p.totalValueLockedUSD} vol_USD ${p.volumeUSD}`);
  }

  console.log('\n--- live scan ---');
  for (const cfg of POOLS) {
    const snap = await readPoolExtended(cfg.pool, cfg.token0Dec, cfg.token1Dec);
    const gap5m = snap.tick - snap.twapTick5m;
    const gap1h = snap.tick - snap.twapTick1h;
    const cand = evaluate(snap, cfg.label);
    // Execution price from the quote, in quote-per-base human units.
    let impactBps = NaN;
    let execPrice = NaN;
    try {
      const q = await getQuote(cfg.base, cfg.quote, cfg.quoteSize, cfg.fee);
      execPrice = Number(q.amountOut) / Number(cfg.quoteSize) * 10 ** (cfg.baseDec - cfg.quoteDec);
      // Spot price in the same direction: quote-per-base.
      // snap.spotPrice is token1-per-token0; flip when base is token1.
      const spotQuotePerBase = cfg.baseIsToken0 ? snap.spotPrice : 1 / snap.spotPrice;
      impactBps = (execPrice / spotQuotePerBase - 1) * 10000;
    } catch (e) {
      console.log(`${cfg.label}: quote failed: ${(e as Error).message?.slice(0, 120)}`);
    }
    console.log(
      `${cfg.label}\n` +
      `  spot tick ${snap.tick} | 5m TWAP ${snap.twapTick5m} | gap ${gap5m} bps | 1h TWAP ${snap.twapTick1h} | gap ${gap1h} bps\n` +
      `  spot price ${snap.spotPrice.toFixed(6)} (token1/token0) | liquidity ${snap.liquidity}\n` +
      `  quote ${Number(cfg.quoteSize) / 10 ** cfg.baseDec} base -> exec ${Number.isNaN(execPrice) ? 'n/a' : execPrice.toFixed(6)} quote/base | impact ${Number.isNaN(impactBps) ? 'n/a' : impactBps.toFixed(1) + ' bps'}\n` +
      `  candidate: ${cand.direction} (${cand.reason})`,
    );
  }

  console.log('\n--- calibration ---');
  console.log('Round-trip cost on a 3000-fee pool: 30 bps in + 30 bps out = 60 bps fees,');
  console.log('plus price impact (measured above) plus gas. A 150 bps |spot-TWAP| gap');
  console.log('leaves ~90 bps of edge before impact/gas on fee-3000 pools — tradeable');
  console.log('only if impact stays under ~50 bps. On fee-10000 pools the round trip');
  console.log('alone costs 200 bps, so the 150 bps threshold can never clear it: those');
  console.log('pools need a 300+ bps gap or are not tradeable at all. Fee-500 pools');
  console.log('cost 10 bps round trip but are empty (no liquidity depth), so impact');
  console.log('dominates there. Conclusion: trade ONLY the Flow fee-3000 pools, and');
  console.log('only when the gap clears 150 bps AND the quoter impact is < 50 bps.');
}
main().catch((e) => { console.error('SCAN FAILED:', e.message ?? e); process.exit(1); });
