/**
 * Signal -> decision pipeline (Day 3).
 * One cycle per market: pool snapshot + quoter impact + oracle + risk state
 * -> a TradeDecision with a written rationale (hashed into the journal).
 * Spot AMM only: a 'buy' opens a long, a 'sell' closes a recorded long.
 */
import { keccak256, toHex, type Address } from 'viem';
import type { PoolSnapshotExtended } from './signals.js';
import { evaluateWithQuote } from './signals.js';
import { LIMITS, checkTradeLimits, type AgentState } from './risk.js';
import { oracleGate } from './supra.js';

export interface MarketConfig {
  label: string;
  pair: string;
  pool: Address;
  base: Address; // token we buy/sell (price token)
  quote: Address; // tUSDT
  baseDec: number;
  quoteDec: number;
  fee: number;
  baseIsToken0: boolean;
  dec0: number; // pool token0 decimals
  dec1: number; // pool token1 decimals
  oraclePair: number; // Supra pair index
}

export interface TradeDecision {
  market: string;
  pair: string;
  direction: 'buy' | 'sell' | 'none';
  sizeBase: bigint; // raw units of base token
  sizeUsd: number; // nominal tUSDT
  expectedEdgeBps: number;
  rationale: string;
  rationaleHash: string;
  checks: { gap: string; impact: string; oracle: string; risk: string; balance: string };
}

export interface DecisionInputs {
  snapshot: PoolSnapshotExtended;
  impactBps: number; // quoter impact for the candidate size
  oraclePrice: number; // quote per base, human units; 0 if unavailable
  oracleAgeSec: number;
  gasCostUsd: number; // estimated gas for one swap, nominal USD
  baseBalance: bigint; // wallet balance of base (raw)
  quoteBalance: bigint; // wallet balance of quote (raw)
  state: AgentState;
}

/** TWAP tick -> price in token1-per-token0 human units. */
export function twapPriceFromTick(twapTick: number, dec0: number, dec1: number): number {
  return 1.0001 ** twapTick * 10 ** (dec0 - dec1);
}

function quotePerBase(snapshot: PoolSnapshotExtended, baseIsToken0: boolean): number {
  return baseIsToken0 ? snapshot.spotPrice : 1 / snapshot.spotPrice;
}

export function decide(market: MarketConfig, inp: DecisionInputs): TradeDecision {
  const { snapshot, state } = inp;
  const spot = quotePerBase(snapshot, market.baseIsToken0);
  const twap = (() => {
    const p = twapPriceFromTick(snapshot.twapTick5m, market.dec0, market.dec1);
    return market.baseIsToken0 ? p : 1 / p;
  })();
  const gapBps = snapshot.tick - snapshot.twapTick5m;
  const checks = { gap: '', impact: '', oracle: '', risk: '', balance: '' };
  const none = (reason: string, extra: Partial<TradeDecision> = {}): TradeDecision => {
    const rationale = `${market.pair}: NO TRADE — ${reason} (spot ${spot.toFixed(6)}, 5m TWAP ${twap.toFixed(6)}, gap ${gapBps} bps)`;
    return {
      market: market.label, pair: market.pair, direction: 'none',
      sizeBase: 0n, sizeUsd: 0, expectedEdgeBps: 0,
      rationale, rationaleHash: keccak256(toHex(rationale)), checks, ...extra,
    };
  };

  // 1. Gap + impact gates (Day 2 calibration).
  const cand = evaluateWithQuote(snapshot, market.pair, inp.impactBps);
  checks.gap = `gap ${gapBps} bps (threshold 150)`;
  checks.impact = `quoter impact ${inp.impactBps.toFixed(1)} bps (cap 50)`;
  if (cand.direction === 'none') return none(cand.reason);

  // 2. Oracle gate: fresh + pool within 250 bps of the oracle.
  const og = oracleGate(spot, inp.oraclePrice, inp.oracleAgeSec);
  checks.oracle = og.reason;
  if (!og.pass) return none(`oracle gate failed: ${og.reason}`);

  // 3. Size: min(maxTrade, epoch headroom, exposure headroom), in USD terms.
  const open = state.positions.filter((p) => p.market === market.label);
  const currentExposure = open.reduce((s, p) => s + p.sizeUsd, 0);
  const direction = cand.direction;
  let sizeUsd = Math.min(
    LIMITS.maxTradeUsd,
    LIMITS.maxEpochUsd - state.epochSpendUsd,
    direction === 'buy' ? LIMITS.maxExposureUsd - currentExposure : Number.POSITIVE_INFINITY,
  );
  if (direction === 'buy') {
    const quoteHuman = Number(inp.quoteBalance) / 10 ** market.quoteDec;
    sizeUsd = Math.min(sizeUsd, quoteHuman);
    checks.balance = `quote balance ${quoteHuman.toFixed(2)} tUSDT`;
  } else {
    const baseHuman = Number(inp.baseBalance) / 10 ** market.baseDec;
    const heldUsd = open.reduce((s, p) => s + p.sizeUsd, 0);
    if (open.length === 0) return none('sell signal but no open long position to close');
    sizeUsd = Math.min(sizeUsd, baseHuman * spot, heldUsd);
    checks.balance = `base balance ${baseHuman.toFixed(6)} (${(baseHuman * spot).toFixed(2)} tUSDT), open long ${heldUsd.toFixed(2)} tUSDT`;
  }
  if (sizeUsd < 5) return none(`sized trade ${sizeUsd.toFixed(2)} tUSDT is dust (< 5)`);
  const sizeBase = BigInt(Math.floor((sizeUsd / spot) * 10 ** market.baseDec));

  // 4. Risk limits.
  const newExposure = direction === 'buy' ? currentExposure + sizeUsd : currentExposure - sizeUsd;
  const rc = checkTradeLimits(state, sizeUsd, Math.max(0, newExposure));
  checks.risk = rc.reason;
  if (!rc.ok) return none(`risk check failed: ${rc.reason}`);

  // 5. Edge must clear round-trip costs (60 bps fees + impact + gas).
  const gasBps = sizeUsd > 0 ? (inp.gasCostUsd / sizeUsd) * 10000 : 0;
  const edgeBps = Math.abs(gapBps) - 60 - Math.abs(inp.impactBps) - gasBps;
  if (edgeBps <= 0) {
    return none(`edge ${edgeBps.toFixed(1)} bps does not clear costs (gap ${Math.abs(gapBps)} - fees 60 - impact ${Math.abs(inp.impactBps).toFixed(1)} - gas ${gasBps.toFixed(1)})`);
  }

  const rationale =
    `${direction.toUpperCase()} ${sizeUsd.toFixed(2)} tUSDT of ${market.pair} ` +
    `(${(Number(sizeBase) / 10 ** market.baseDec).toFixed(6)} base @ spot ${spot.toFixed(6)}, 5m TWAP ${twap.toFixed(6)}): ` +
    `gap ${gapBps} bps, quoter impact ${inp.impactBps.toFixed(1)} bps, oracle ${inp.oraclePrice.toFixed(6)} ` +
    `(age ${Math.round(inp.oracleAgeSec)}s, dev ${og.reason.split('pool ')[1] ?? ''}), ` +
    `expected edge ${edgeBps.toFixed(1)} bps after 60 bps fees + gas; ` +
    `limits: epoch ${state.epochSpendUsd.toFixed(0)}/${LIMITS.maxEpochUsd}, exposure ${currentExposure.toFixed(0)}/${LIMITS.maxExposureUsd}`;
  return {
    market: market.label, pair: market.pair, direction,
    sizeBase, sizeUsd, expectedEdgeBps: edgeBps,
    rationale, rationaleHash: keccak256(toHex(rationale)), checks,
  };
}
