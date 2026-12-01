/**
 * Signal engine (Day 1 skeleton — live reads, no trading yet).
 * Idea, proven by the Flow/Avow projects on this chain: a pool drifts from
 * its fair price (oracle / CEX mid) and mean-reverts. We only trade the
 * reversion when the gap clears fees + slippage + gas.
 *
 * Day 2 wires: QuoterV2 quotes + subgraph price feed + Supra oracle reads.
 * Day 3 wires: sizing + risk caps. Day 4: the vault executes.
 */
import { createPublicClient, http, type Address } from 'viem';
import { hskTestnet, hskMainnet } from './chains.js';
import { TESTNET } from './addresses.js';

const QUOTER_ABI = [
  {
    // QuoterV2 declares quoteExactInputSingle nonpayable, but it never
    // writes state (it is meant to be static-called); declared 'view'
    // here so viem's readContract accepts it.
    name: 'quoteExactInputSingle',
    type: 'function',
    stateMutability: 'view',
    inputs: [{
      type: 'tuple',
      name: 'params',
      components: [
        { type: 'address', name: 'tokenIn' },
        { type: 'address', name: 'tokenOut' },
        { type: 'uint256', name: 'amountIn' },
        { type: 'uint24', name: 'fee' },
        { type: 'uint160', name: 'sqrtPriceLimitX96' },
      ],
    }],
    outputs: [
      { type: 'uint256', name: 'amountOut' },
      { type: 'uint160', name: 'sqrtPriceX96After' },
      { type: 'uint32', name: 'initializedTicksCrossed' },
      { type: 'uint256', name: 'gasEstimate' },
    ],
  },
] as const;

export interface Quote {
  amountOut: bigint;
  sqrtPriceX96After: bigint;
  gasEstimate: bigint;
  ticksCrossed: number;
}

/** Live QuoterV2 quote for an exact input (testnet only for now). */
export async function getQuote(
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
  fee: number,
): Promise<Quote> {
  const client = createPublicClient({ chain: hskTestnet, transport: http() });
  const [amountOut, sqrtPriceX96After, ticksCrossed, gasEstimate] = await client.readContract({
    address: TESTNET.quoterV2,
    abi: QUOTER_ABI,
    functionName: 'quoteExactInputSingle',
    args: [{ tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96: 0n }],
  });
  return { amountOut, sqrtPriceX96After, gasEstimate, ticksCrossed };
}

/** sqrtPriceX96 -> price of token1 per token0, in human units. */
export function priceFromSqrtPriceX96(sqrtPriceX96: bigint, dec0: number, dec1: number): number {
  const ratio = Number(sqrtPriceX96) / 2 ** 96;
  return ratio * ratio * 10 ** (dec0 - dec1);
}

export interface SubgraphPool {
  id: string;
  token0: { symbol: string };
  token1: { symbol: string };
  feeTier: string;
  totalValueLockedUSD: string;
  volumeUSD: string;
  txCount?: string;
  liquidity?: string;
}

/** Read pools from the testnet subgraph (symbols, fee tiers, activity). */
// NOTE: the subgraph carries no USD pricing for test tokens —
// totalValueLockedUSD/volumeUSD are "0" for every pool. Use txCount and
// on-chain liquidity to judge whether a pool is alive, not USD fields.
export async function fetchSubgraphPools(ids?: string[]): Promise<SubgraphPool[]> {
  const where = ids?.length ? `(where: { id_in: [${ids.map((id) => `"${id.toLowerCase()}"`).join(', ')}] })` : '(first: 20, orderBy: txCount, orderDirection: desc)';
  const query = `{ pools${where} { id token0 { symbol } token1 { symbol } feeTier totalValueLockedUSD volumeUSD txCount liquidity } }`;
  const res = await fetch(TESTNET.subgraph, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query }),
  });
  const json = (await res.json()) as { data?: { pools?: SubgraphPool[] }; errors?: unknown };
  if (json.errors) throw new Error(`subgraph error: ${JSON.stringify(json.errors)}`);
  return json.data?.pools ?? [];
}

export interface PoolSnapshotExtended extends PoolSnapshot {
  twapTick1h: number;
  spotPrice: number; // token1 per token0, human units
  liquidity: bigint;
}

/** Read spot + 5m TWAP + 1h TWAP + spot price from a V3 pool. */
export async function readPoolExtended(
  pool: Address,
  dec0: number,
  dec1: number,
  testnet = true,
): Promise<PoolSnapshotExtended> {
  const chain = testnet ? hskTestnet : hskMainnet;
  const client = createPublicClient({ chain, transport: http() });
  const [slot0, [cum5m], [cum1h], liquidity] = await Promise.all([
    client.readContract({ address: pool, abi: POOL_ABI, functionName: 'slot0' }),
    client.readContract({ address: pool, abi: POOL_ABI, functionName: 'observe', args: [[300, 0]] }),
    client.readContract({ address: pool, abi: POOL_ABI, functionName: 'observe', args: [[3600, 0]] }),
    client.readContract({ address: pool, abi: POOL_ABI, functionName: 'liquidity' }),
  ]);
  const twapTick5m = Number((cum5m[1] - cum5m[0]) / 300n);
  const twapTick1h = Number((cum1h[1] - cum1h[0]) / 3600n);
  return {
    pool,
    sqrtPriceX96: slot0[0],
    tick: slot0[1],
    twapTick5m,
    twapTick1h,
    spotPrice: priceFromSqrtPriceX96(slot0[0], dec0, dec1),
    liquidity,
  };
}

export interface PoolSnapshot {
  pool: Address;
  sqrtPriceX96: bigint;
  tick: number;
  twapTick5m: number; // 5-minute TWAP tick from observe([300, 0])
  spotPrice: number; // token1 per token0, human units (decimals-adjusted by caller)
}

export interface Candidate {
  pool: Address;
  pair: string;
  spotVsTwapBps: number; // + means spot above TWAP
  direction: 'buy' | 'sell' | 'none';
  reason: string;
}

const POOL_ABI = [
  { name: 'slot0', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint160', name: 'sqrtPriceX96' }, { type: 'int24', name: 'tick' }, { type: 'uint16' }, { type: 'uint16' }, { type: 'uint16' }, { type: 'uint8' }, { type: 'bool' }] },
  { name: 'observe', type: 'function', stateMutability: 'view', inputs: [{ type: 'uint32[]', name: 'secondsAgos' }], outputs: [{ type: 'int56[]', name: 'tickCumulatives' }, { type: 'uint160[]', name: 'secondsPerLiquidityCumulativeX128s' }] },
  { name: 'liquidity', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint128' }] },
] as const;

/** Read spot + 5-minute TWAP tick from a V3 pool. */
export async function readPool(pool: Address, testnet = true): Promise<PoolSnapshot> {
  const chain = testnet ? hskTestnet : hskMainnet;
  const client = createPublicClient({ chain, transport: http() });
  const [slot0, [tickCumulatives]] = await Promise.all([
    client.readContract({ address: pool, abi: POOL_ABI, functionName: 'slot0' }),
    client.readContract({ address: pool, abi: POOL_ABI, functionName: 'observe', args: [[300, 0]] }),
  ]);
  const twapTick5m = Number((tickCumulatives[1] - tickCumulatives[0]) / 300n);
  return { pool, sqrtPriceX96: slot0[0], tick: slot0[1], twapTick5m, spotPrice: 0 };
}

/** Tick gap -> basis points (1 tick = 0.01% = 1 bp). */
export function tickGapBps(spotTick: number, twapTick: number): number {
  return spotTick - twapTick;
}

/**
 * Spread-revert candidate rule (Day 2 calibrates the threshold):
 * - |spot - TWAP| >= 150 bps (pool drifted far from its own 5m average)
 * - direction: spot above TWAP -> sell the base (price should fall back);
 *   spot below TWAP -> buy.
 * The vault (Day 4) re-checks the gap against the Supra oracle before
 * executing, so a stale or manipulated TWAP alone can never trigger a trade.
 */
export function evaluate(snapshot: PoolSnapshot, pair: string, minGapBps = 150): Candidate {
  const gap = tickGapBps(snapshot.tick, snapshot.twapTick5m);
  if (Math.abs(gap) < minGapBps) {
    return { pool: snapshot.pool, pair, spotVsTwapBps: gap, direction: 'none', reason: `gap ${gap} bps < ${minGapBps} bps threshold` };
  }
  return {
    pool: snapshot.pool,
    pair,
    spotVsTwapBps: gap,
    direction: gap > 0 ? 'sell' : 'buy',
    reason: `spot ${Math.abs(gap)} bps ${gap > 0 ? 'above' : 'below'} 5m TWAP — mean-reversion candidate`,
  };
}

/**
 * Day 2 calibration (live scan 24 Nov 2026, all 5 testnet pools):
 * - Every pool: spot tick = 5m TWAP = 1h TWAP (0 bps gaps). Nobody trades
 *   these pools, so no signal exists until a gap is staged or appears.
 * - Flow fee-3000 pools are the ONLY tradeable ones: a 1000 tWHSK quote
 *   cost -33.9 bps of impact; a 0.001 tWBTC quote cost -45.5 bps.
 *   Round trip = 60 bps fees + ~40 bps impact, so a 150 bps gap leaves
 *   ~50 bps of edge before gas — the threshold stands, with an impact gate.
 * - Day-1 pools are NOT tradeable: fee-10000 round trip (200 bps) exceeds
 *   the 150 bps threshold by itself; the fee-10000 USDT/WHSK quote reverts
 *   (liquidity 0); the fee-500 pool shows -9644 bps impact on a 1000-WHSK
 *   quote (its reported liquidity is not executable depth); USDC/WHSK
 *   shows -7413 bps. Rule: trade only the Flow fee-3000 pools, gap >= 150
 *   bps AND quoter impact < 50 bps.
 */
export async function measureImpact(
  snapshot: PoolSnapshotExtended,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
  fee: number,
  baseDec: number,
  quoteDec: number,
  baseIsToken0: boolean,
): Promise<{ execPrice: number; impactBps: number }> {
  const q = await getQuote(tokenIn, tokenOut, amountIn, fee);
  const execPrice = (Number(q.amountOut) / Number(amountIn)) * 10 ** (baseDec - quoteDec);
  const spotQuotePerBase = baseIsToken0 ? snapshot.spotPrice : 1 / snapshot.spotPrice;
  return { execPrice, impactBps: (execPrice / spotQuotePerBase - 1) * 10000 };
}

/** Gap rule + quoter-impact gate: a candidate that would pay too much impact is not a trade. */
export function evaluateWithQuote(
  snapshot: PoolSnapshot,
  pair: string,
  quoteImpactBps: number,
  minGapBps = 150,
  maxImpactBps = 50,
): Candidate {
  const base = evaluate(snapshot, pair, minGapBps);
  if (base.direction === 'none') return base;
  if (Math.abs(quoteImpactBps) >= maxImpactBps) {
    return {
      pool: snapshot.pool,
      pair,
      spotVsTwapBps: base.spotVsTwapBps,
      direction: 'none',
      reason: `gap ${base.spotVsTwapBps} bps clears threshold but quoter impact ${quoteImpactBps.toFixed(1)} bps >= ${maxImpactBps} bps cap — abstain`,
    };
  }
  return { ...base, reason: `${base.reason}; quoter impact ${quoteImpactBps.toFixed(1)} bps < ${maxImpactBps} bps cap` };
}
