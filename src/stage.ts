/**
 * Stage the first gap (Day 3): how big a swap moves the pool's spot
 * >= 150 bps from its TWAP, and what it costs. Nothing is executed.
 * The quoter's sqrtPriceX96After is the ground truth for the post-trade
 * price; a binary search finds the smallest amountIn that moves the tick
 * the target distance.
 */
import { getQuote } from './signals.js';
import type { Address } from 'viem';

/** sqrtPriceX96 -> pool tick (Uniswap V3: tick = 2*ln(sqrtPrice/2^96)/ln(1.0001)). */
export function tickFromSqrtPriceX96(sqrtPriceX96: bigint): number {
  const ratio = Number(sqrtPriceX96) / 2 ** 96;
  return 2 * Math.log(ratio) / Math.log(1.0001);
}

export interface StagingResult {
  amountIn: bigint;
  amountOut: bigint;
  tickBefore: number;
  tickAfter: number;
  gapBps: number; // signed: tickAfter - tickBefore
  execPrice: number; // quote per base, human units
  spotPrice: number; // quote per base, human units
  impactBps: number;
  feeBps: number; // one leg = 30 bps on a fee-3000 pool
  costUsd: number; // fees + impact on the staging leg, nominal tUSDT
}

export interface StagingOptions {
  tokenIn: Address;
  tokenOut: Address;
  fee: number;
  tickNow: number;
  spotPriceQuotePerBase: number;
  baseDec: number;
  quoteDec: number;
  maxAmountIn: bigint;
  targetBps?: number;
  direction: 'down' | 'up'; // down = sell base (price falls), up = buy base (price rises)
}

/**
 * Smallest amountIn (<= maxAmountIn) that moves the spot tick the target
 * distance in the given direction. Returns null when even the whole
 * balance cannot move the pool that far.
 */
export async function findStagingSize(o: StagingOptions): Promise<StagingResult | null> {
  const target = o.targetBps ?? 150;
  const movedEnough = (tickAfter: number) =>
    o.direction === 'down' ? o.tickNow - tickAfter >= target : tickAfter - o.tickNow >= target;

  const maxQ = await getQuote(o.tokenIn, o.tokenOut, o.maxAmountIn, o.fee);
  if (!movedEnough(tickFromSqrtPriceX96(maxQ.sqrtPriceX96After))) return null;

  let lo = 0n;
  let hi = o.maxAmountIn;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2n;
    if (mid === lo) break;
    const q = await getQuote(o.tokenIn, o.tokenOut, mid, o.fee);
    if (movedEnough(tickFromSqrtPriceX96(q.sqrtPriceX96After))) hi = mid;
    else lo = mid;
  }
  const q = await getQuote(o.tokenIn, o.tokenOut, hi, o.fee);
  const tickAfter = tickFromSqrtPriceX96(q.sqrtPriceX96After);
  const execPrice = (Number(q.amountOut) / Number(hi)) * 10 ** (o.baseDec - o.quoteDec);
  const impactBps = (execPrice / o.spotPriceQuotePerBase - 1) * 10000;
  const amountInUsd = (Number(hi) / 10 ** o.baseDec) * o.spotPriceQuotePerBase;
  return {
    amountIn: hi,
    amountOut: q.amountOut,
    tickBefore: o.tickNow,
    tickAfter,
    gapBps: tickAfter - o.tickNow,
    execPrice,
    spotPrice: o.spotPriceQuotePerBase,
    impactBps,
    feeBps: o.fee / 100,
    costUsd: amountInUsd * (o.fee / 10000 + Math.abs(impactBps) / 10000),
  };
}
