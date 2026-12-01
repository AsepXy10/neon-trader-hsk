/**
 * Day 3 runner — agent core, live against HSK testnet (read-only + dry-runs).
 * One cycle: balances -> pool snapshots -> Supra oracle -> decision ->
 * staging-size calc -> swap dry-run (eth_call) -> Supra proof dry-run.
 * NOTHING is signed or sent: the agent has no key. Live-trade parameters
 * are printed so the user can execute them in the HSKSwap testnet app.
 * Run with --selftest for the deterministic pure-function checks (no RPC).
 */
import { createPublicClient, http, formatUnits, type Address } from 'viem';
import { hskTestnet, AGENT_ADDRESS } from './chains.js';
import { TESTNET } from './addresses.js';
import { readPoolExtended, getQuote, measureImpact } from './signals.js';
import { decide, twapPriceFromTick, type MarketConfig } from './decision.js';
import { loadState, saveState, journal, checkStops, LIMITS, emptyState } from './risk.js';
import { buildExactInputSingleCalldata, oracleMinOut, checkAllowance, simulateSwap, simulateSwapAsIfApproved, type SwapParams } from './execute.js';
import { findStagingSize, tickFromSqrtPriceX96 } from './stage.js';
import { readSupraPrice, readAdapterPrice, fetchSupraProof, simulateVerifyProof, oracleDeviationBps, SUPRA_PAIRS, SUPRA_ADAPTERS } from './supra.js';

const BURNER = AGENT_ADDRESS as Address;

const MARKETS: MarketConfig[] = [
  {
    label: 'WHSK/USDT', pair: 'tWHSK/tUSDT', pool: TESTNET.pools.flowWhskUsdt3000,
    base: TESTNET.flowTokens.tWhsk, quote: TESTNET.flowTokens.tUsdt,
    baseDec: 18, quoteDec: 6, fee: 3000, baseIsToken0: true, dec0: 18, dec1: 6,
    oraclePair: SUPRA_PAIRS.HSK,
  },
  {
    label: 'WBTC/USDT', pair: 'tWBTC/tUSDT', pool: TESTNET.pools.flowWbtcUsdt3000,
    base: TESTNET.flowTokens.tWbtc, quote: TESTNET.flowTokens.tUsdt,
    baseDec: 8, quoteDec: 6, fee: 3000, baseIsToken0: true, dec0: 8, dec1: 6,
    oraclePair: SUPRA_PAIRS.BTC,
  },
];

const ERC20_ABI = [
  { name: 'balanceOf', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] },
] as const;

function fmt(n: number, d = 2): string {
  return n.toFixed(d);
}

async function runLive() {
  const client = createPublicClient({ chain: hskTestnet, transport: http() });
  const state = loadState();
  console.log('=== Neon Trader — Day 3 agent cycle (read-only + dry-runs, no tx sent) ===');
  console.log(`burner ${BURNER} | epoch ${state.epochDay} | spend ${state.epochSpendUsd}/${LIMITS.maxEpochUsd} | realised PnL today ${state.realizedPnlTodayUsd} | positions ${state.positions.length}`);

  const [tHsk, tUsdt, tWbtc, tWhsk, gasPrice] = await Promise.all([
    client.getBalance({ address: BURNER }),
    client.readContract({ address: TESTNET.flowTokens.tUsdt, abi: ERC20_ABI, functionName: 'balanceOf', args: [BURNER] }),
    client.readContract({ address: TESTNET.flowTokens.tWbtc, abi: ERC20_ABI, functionName: 'balanceOf', args: [BURNER] }),
    client.readContract({ address: TESTNET.flowTokens.tWhsk, abi: ERC20_ABI, functionName: 'balanceOf', args: [BURNER] }),
    client.getGasPrice(),
  ]);
  console.log(`balances: tHSK ${formatUnits(tHsk, 18)} | tUSDT ${formatUnits(tUsdt, 6)} | tWBTC ${formatUnits(tWbtc, 8)} | tWHSK ${formatUnits(tWhsk, 18)} | gasPrice ${gasPrice} wei`);
  const balances: Record<string, bigint> = { tUSDT: tUsdt, tWBTC: tWbtc, tWHSK: tWhsk };
  void balances;

  for (const m of MARKETS) {
    console.log(`\n--- ${m.label} (${m.pool}) ---`);
    try {
      const snap = await readPoolExtended(m.pool, m.dec0, m.dec1);
      const oracle = await readSupraPrice(m.oraclePair);
      const adapter = await readAdapterPrice(m.oraclePair === SUPRA_PAIRS.HSK ? SUPRA_ADAPTERS.whsk : SUPRA_ADAPTERS.wbtc);
      const spot = m.baseIsToken0 ? snap.spotPrice : 1 / snap.spotPrice;
      const twap = (() => {
        const p = twapPriceFromTick(snap.twapTick5m, m.dec0, m.dec1);
        return m.baseIsToken0 ? p : 1 / p;
      })();
      console.log(`spot tick ${snap.tick} | 5m TWAP ${snap.twapTick5m} | gap ${snap.tick - snap.twapTick5m} bps | spot ${spot.toFixed(6)} | TWAP ${twap.toFixed(6)} | liquidity ${snap.liquidity}`);
      console.log(`oracle (storage pair ${m.oraclePair}): ${oracle.populated ? `${oracle.price} USD, age ${Math.round(oracle.ageSec)}s, fresh=${oracle.fresh}` : 'UNPOPULATED'} | adapter ${adapter.description}: ${adapter.price} USD, age ${Math.round(adapter.ageSec)}s`);

      // Stops on open positions (dual confirmation).
      const stops = checkStops(state.positions.filter((p) => p.market === m.label), spot, twap);
      for (const s of stops) console.log(`STOP/TRIGGER: ${s.reason}`);

      // Candidate size: 100 tUSDT worth of base, for the impact gate.
      const candSize = BigInt(Math.floor((100 / spot) * 10 ** m.baseDec));
      const { impactBps } = await measureImpact(snap, m.base, m.quote, candSize, m.fee, m.baseDec, m.quoteDec, m.baseIsToken0);
      const q = await getQuote(m.base, m.quote, candSize, m.fee);
      const gasCostUsd = Number(q.gasEstimate) * Number(gasPrice) * oracle.price / 1e18;
      const dec = decide(m, {
        snapshot: snap, impactBps, oraclePrice: oracle.price, oracleAgeSec: oracle.ageSec,
        gasCostUsd, baseBalance: m.base === TESTNET.flowTokens.tWhsk ? tWhsk : tWbtc,
        quoteBalance: tUsdt, state,
      });
      console.log(`decision: ${dec.direction.toUpperCase()} — ${dec.rationale}`);
      journal({ ts: new Date().toISOString(), kind: 'decision', market: m.label, direction: dec.direction, sizeUsd: dec.sizeUsd, edgeBps: dec.expectedEdgeBps, rationale: dec.rationale, rationaleHash: dec.rationaleHash });
    } catch (e) {
      console.log(`${m.label}: CYCLE FAILED — ${String((e as Error).message).slice(0, 200)}`);
    }
  }

  // --- Stage the first gap: sell base to push spot 150 ticks below TWAP ---
  console.log('\n--- staging: size to move spot 150 bps from TWAP (sell base) ---');
  const whsk = MARKETS[0];
  const snapW = await readPoolExtended(whsk.pool, whsk.dec0, whsk.dec1);
  const spotW = snapW.spotPrice; // token1/token0 = tUSDT per tWHSK, base is token0
  const staging = await findStagingSize({
    tokenIn: whsk.base, tokenOut: whsk.quote, fee: whsk.fee,
    tickNow: snapW.tick, spotPriceQuotePerBase: spotW,
    baseDec: 18, quoteDec: 6, maxAmountIn: tWhsk, direction: 'down',
  });
  if (!staging) {
    console.log('WHSK/USDT: even selling the whole 10,000 tWHSK balance cannot move the pool 150 bps — staging impossible at this balance.');
  } else {
    const amtHuman = Number(staging.amountIn) / 1e18;
    console.log(`WHSK/USDT: sell ${fmt(amtHuman, 2)} tWHSK -> ${fmt(Number(staging.amountOut) / 1e6, 2)} tUSDT`);
    console.log(`  tick ${staging.tickBefore} -> ${staging.tickAfter} (gap ${staging.gapBps} bps) | exec ${staging.execPrice.toFixed(6)} vs spot ${staging.spotPrice.toFixed(6)} | impact ${staging.impactBps.toFixed(1)} bps | fee ${staging.feeBps} bps | staging cost ${fmt(staging.costUsd, 2)} tUSDT`);
    const reversalNet = 150 - 60 - Math.abs(staging.impactBps) * 2; // gap minus round-trip fees (60) minus both legs' impact
    console.log(`  economics: reversion leg gross +150 bps, net after 60 bps round-trip fees + ~2x impact = ${fmt(reversalNet, 1)} bps (before gas). Full cycle incl. staging cost is net-negative — staging is a demo cost on empty testnet pools, as Flow did; on mainnet gaps come from real traders.`);
    // --- Dry-run the staging swap end-to-end ---
    const oracleHsk = await readSupraPrice(SUPRA_PAIRS.HSK);
    const minOut = oracleMinOut(staging.amountIn, 18, 6, oracleHsk.price, true, 250);
    const params: SwapParams = {
      tokenIn: whsk.base, tokenOut: whsk.quote, fee: 3000, recipient: BURNER,
      amountIn: staging.amountIn, amountOutMinimum: minOut, sqrtPriceLimitX96: 0n,
    };
    const allow = await checkAllowance(whsk.base, BURNER, TESTNET.swapRouter02);
    console.log(`  router allowance for tWHSK: ${formatUnits(allow, 18)} (0 = the user must approve the router first)`);
    console.log(`  oracle-anchored amountOutMinimum: ${fmt(Number(minOut) / 1e6, 2)} tUSDT (oracle ${oracleHsk.price} USD, -250 bps slippage)`);
    const sim = await simulateSwap(params);
    console.log(`  dry-run eth_call: ${sim.ok ? `OK — amountOut ${sim.amountOut !== undefined ? fmt(Number(sim.amountOut) / 1e6, 2) + ' tUSDT' : '(empty returndata)'} (${sim.note})` : `REVERTS — ${sim.revertReason} (${sim.note})`}`);
    if (!sim.ok) {
      const sim2 = await simulateSwapAsIfApproved(params);
      console.log(`  dry-run as-if-approved (allowance override): ${sim2.ok ? `OK — amountOut ${sim2.amountOut !== undefined ? fmt(Number(sim2.amountOut) / 1e6, 2) + ' tUSDT' : '(empty returndata)'} (${sim2.note})` : `REVERTS — ${sim2.revertReason} (${sim2.note})`}`);
    }
    console.log('\n  === EXACT PARAMS — staging swap (execute in the HSKSwap testnet app) ===');
    console.log(`  pool: ${whsk.pool} (tWHSK/tUSDT, fee 3000)`);
    console.log(`  tokenIn: ${params.tokenIn} (tWHSK) | tokenOut: ${params.tokenOut} (tUSDT)`);
    console.log(`  amountIn: ${params.amountIn} (${fmt(amtHuman, 4)} tWHSK) | amountOutMinimum: ${params.amountOutMinimum} (${fmt(Number(minOut) / 1e6, 2)} tUSDT)`);
    console.log(`  sqrtPriceLimitX96: 0 (no deadline field — SwapRouter02 7-field struct) | recipient: ${params.recipient}`);
    console.log(`  calldata: ${buildExactInputSingleCalldata(params)}`);
    console.log('  NOTE: the router needs an ERC20 approve(tWHSK -> router) first — one approve tx in the app or explorer, then this swap.');
  }

  // WBTC staging check (small balance).
  const wbtc = MARKETS[1];
  const snapB = await readPoolExtended(wbtc.pool, wbtc.dec0, wbtc.dec1);
  const stagingB = await findStagingSize({
    tokenIn: wbtc.base, tokenOut: wbtc.quote, fee: wbtc.fee,
    tickNow: snapB.tick, spotPriceQuotePerBase: snapB.spotPrice,
    baseDec: 8, quoteDec: 6, maxAmountIn: tWbtc, direction: 'down',
  });
  console.log(stagingB
    ? `WBTC/USDT: sell ${fmt(Number(stagingB.amountIn) / 1e8, 6)} tWBTC moves spot ${stagingB.gapBps} bps (cost ${fmt(stagingB.costUsd, 2)} tUSDT)`
    : 'WBTC/USDT: the 0.01 tWBTC balance cannot move the pool 150 bps — staging impossible at this balance.');

  // --- Supra proof flow: fetch + simulate verifyOracleProof ---
  console.log('\n--- Supra pull-oracle proof flow ---');
  try {
    const proof = await fetchSupraProof([SUPRA_PAIRS.BTC, SUPRA_PAIRS.HSK]);
    console.log(`proof fetched from DORA: ${proof.length} hex chars (${(proof.length - 2) / 2} bytes)`);
    const simP = await simulateVerifyProof(proof, BURNER);
    console.log(`simulate verifyOracleProof on pull ${TESTNET.supra.pull}: ${simP.ok ? 'OK — proof verifies in eth_call (a real tx would update the storage)' : `REVERTS — ${simP.revertReason}`}`);
  } catch (e) {
    console.log(`proof flow FAILED — ${String((e as Error).message).slice(0, 200)}`);
  }

  saveState(state);
  console.log('\nDone. State + journal saved to data/. No transaction was signed or sent.');
}

function runSelfTests() {
  console.log('=== Day 3 self-tests (pure functions, no RPC) ===');
  let pass = 0;
  let fail = 0;
  const check = (name: string, cond: boolean, extra = '') => {
    console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra}`);
    if (cond) pass++; else fail++;
  };

  // tickFromSqrtPriceX96: Flow's init sqrtPrice for the WHSK pool should be ~tick -300,757 (Day-2 scan).
  const t = tickFromSqrtPriceX96(23424620556133384227500n);
  check('tickFromSqrtPriceX96 (WHSK init sqrtPrice)', Math.abs(t - -300757) < 500, ` (got ${t.toFixed(0)})`);
  // twapPriceFromTick: tick -300757 with dec 18/6 -> ~0.0874 tUSDT/tWHSK.
  const p = twapPriceFromTick(-300757, 18, 6);
  check('twapPriceFromTick (WHSK)', Math.abs(p - 0.0874) < 0.002, ` (got ${p.toFixed(6)})`);

  // oracleDeviationBps.
  check('oracleDeviationBps math', Math.abs(oracleDeviationBps(0.0874, 0.0874) - 0) < 1e-9 && Math.abs(oracleDeviationBps(0.0883, 0.0874) - 103) < 1);

  const mkSnap = (tick: number, twap: number) => ({
    pool: '0x0000000000000000000000000000000000000000' as Address,
    sqrtPriceX96: 0n, tick, twapTick5m: twap, twapTick1h: twap,
    spotPrice: twapPriceFromTick(tick, 18, 6), liquidity: 0n,
  });
  const mkMarket = (): MarketConfig => ({
    label: 'WHSK/USDT', pair: 'tWHSK/tUSDT', pool: '0x0000000000000000000000000000000000000000' as Address,
    base: '0x0000000000000000000000000000000000000000' as Address,
    quote: '0x0000000000000000000000000000000000000000' as Address,
    baseDec: 18, quoteDec: 6, fee: 3000, baseIsToken0: true, dec0: 18, dec1: 6, oraclePair: 517,
  });
  const baseInp = {
    oraclePrice: 0.0874, oracleAgeSec: 60, gasCostUsd: 0.001,
    baseBalance: 10000n * 10n ** 18n, quoteBalance: 1000n * 10n ** 6n, state: emptyState(),
  };

  // 1. Spot 200 bps BELOW TWAP (tick -300957 vs -300757), small impact, fresh oracle -> BUY, ~100 USD, edge ~130 bps.
  const d1 = decide(mkMarket(), { ...baseInp, snapshot: mkSnap(-300957, -300757), impactBps: -10, oraclePrice: 0.0855 });
  check('decide: -200 bps gap -> BUY', d1.direction === 'buy' && d1.sizeUsd === 100, ` (${d1.direction}, ${d1.sizeUsd} USD, edge ${d1.expectedEdgeBps.toFixed(1)} bps)`);
  // 2. Gap below threshold -> none.
  const d2 = decide(mkMarket(), { ...baseInp, snapshot: mkSnap(-300657, -300757), impactBps: -10 });
  check('decide: 100 bps gap -> none', d2.direction === 'none');
  // 3. Impact over cap -> none.
  const d3 = decide(mkMarket(), { ...baseInp, snapshot: mkSnap(-300957, -300757), impactBps: -60, oraclePrice: 0.0855 });
  check('decide: impact -60 bps -> none', d3.direction === 'none');
  // 4. Stale oracle -> none.
  const d4 = decide(mkMarket(), { ...baseInp, snapshot: mkSnap(-300957, -300757), impactBps: -10, oraclePrice: 0.0855, oracleAgeSec: 100000 });
  check('decide: stale oracle -> none', d4.direction === 'none');
  // 5. Oracle too far from pool -> none (spot ~0.0852 vs oracle 0.0800 = ~645 bps).
  const d5 = decide(mkMarket(), { ...baseInp, snapshot: mkSnap(-300957, -300757), impactBps: -10, oraclePrice: 0.08 });
  check('decide: oracle deviation >250 bps -> none', d5.direction === 'none');
  // 6. Spot 200 bps ABOVE TWAP -> sell signal, but no position -> none.
  const d6 = decide(mkMarket(), { ...baseInp, snapshot: mkSnap(-300557, -300757), impactBps: -10, oraclePrice: 0.0885 });
  check('decide: sell signal, no position -> none', d6.direction === 'none');

  // 7. Dual-confirmation stop: spot past stop, TWAP not -> no close; both past -> close.
  const pos = {
    market: 'WHSK/USDT', side: 'long' as const, entryPrice: 0.0874, sizeBase: 100, sizeUsd: 8.74,
    stopPrice: 0.0861, takeProfitPrice: 0.09, openedAt: Date.now(), rationaleHash: 'x',
  };
  check('stop: spot past, TWAP not -> no close', checkStops([pos], 0.0860, 0.0870).length === 0);
  check('stop: both past -> close', checkStops([pos], 0.0860, 0.0860).length === 1);
  check('stop: spot not past -> no close', checkStops([pos], 0.0870, 0.0860).length === 0);

  // 8. oracleMinOut: 1000 tWHSK @ 0.0874 oracle, -250 bps -> ~85.2 tUSDT.
  const minOut = oracleMinOut(1000n * 10n ** 18n, 18, 6, 0.0874, true, 250);
  check('oracleMinOut math', Math.abs(Number(minOut) / 1e6 - 85.21) < 0.5, ` (got ${(Number(minOut) / 1e6).toFixed(2)} tUSDT)`);

  console.log(`\nself-tests: ${pass} passed, ${fail} failed`);
  if (fail > 0) process.exit(1);
}

if (process.argv.includes('--selftest')) runSelfTests();
else runLive().catch((e) => { console.error('DAY3 FAILED:', e.message ?? e); process.exit(1); });
