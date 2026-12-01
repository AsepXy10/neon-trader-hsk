/**
 * Risk controls (Day 3, off-chain mirror of contracts/DESIGN.md).
 * Limits are nominal tUSDT (the test stablecoin is treated as $1).
 * State persists to data/state.json; every decision is journaled to
 * data/journal.jsonl with a hash chain (rationaleHash per DESIGN.md).
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const LIMITS = {
  maxTradeUsd: 100,
  maxEpochUsd: 250,
  maxExposureUsd: 150,
  maxSlippageBps: 250,
  maxOracleDeviationBps: 250,
  maxOracleAgeSec: 90000,
  cooldownSec: 60,
  dailyLossCapUsd: 50,
  stopLossBps: 150,
  takeProfitBps: 300,
} as const;

export interface Position {
  market: string;
  side: 'long'; // spot AMM only — no shorting; a 'sell' closes a long
  entryPrice: number; // quote per base
  sizeBase: number; // human units
  sizeUsd: number;
  stopPrice: number;
  takeProfitPrice: number;
  openedAt: number; // epoch ms
  rationaleHash: string;
}

export interface AgentState {
  epochDay: string; // YYYY-MM-DD UTC
  epochSpendUsd: number;
  realizedPnlTodayUsd: number;
  lastTradeAtMs: number;
  positions: Position[];
  tradesToday: number;
}

const DATA_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'data');
const STATE_FILE = join(DATA_DIR, 'state.json');
const JOURNAL_FILE = join(DATA_DIR, 'journal.jsonl');

export function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

export function emptyState(): AgentState {
  return { epochDay: todayUtc(), epochSpendUsd: 0, realizedPnlTodayUsd: 0, lastTradeAtMs: 0, positions: [], tradesToday: 0 };
}

export function loadState(): AgentState {
  try {
    if (!existsSync(STATE_FILE)) return emptyState();
    const s = JSON.parse(readFileSync(STATE_FILE, 'utf8')) as AgentState;
    if (s.epochDay !== todayUtc()) {
      // New UTC day: reset the epoch counters, keep positions.
      return { ...s, epochDay: todayUtc(), epochSpendUsd: 0, realizedPnlTodayUsd: 0, tradesToday: 0 };
    }
    return s;
  } catch {
    return emptyState();
  }
}

export function saveState(s: AgentState): void {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
}

/** Append a journal entry; returns the entry's hash (hash-chained to the previous entry). */
export function journal(entry: Record<string, unknown>): string {
  mkdirSync(DATA_DIR, { recursive: true });
  let prevHash = '0'.repeat(64);
  if (existsSync(JOURNAL_FILE)) {
    const lines = readFileSync(JOURNAL_FILE, 'utf8').trim().split('\n').filter(Boolean);
    if (lines.length) prevHash = (JSON.parse(lines[lines.length - 1]) as { hash: string }).hash;
  }
  const rationale = JSON.stringify(entry);
  const rationaleHash = createHash('sha256').update(rationale).digest('hex');
  const hash = createHash('sha256').update(prevHash + rationaleHash).digest('hex');
  appendFileSync(JOURNAL_FILE, JSON.stringify({ ...entry, rationaleHash, prevHash, hash }) + '\n');
  return hash;
}

export interface RiskCheck { ok: boolean; reason: string }

export function checkTradeLimits(state: AgentState, sizeUsd: number, newExposureUsd: number): RiskCheck {
  if (state.realizedPnlTodayUsd <= -LIMITS.dailyLossCapUsd) {
    return { ok: false, reason: `daily loss breaker: realised PnL today ${state.realizedPnlTodayUsd.toFixed(2)} <= -${LIMITS.dailyLossCapUsd} — no new trades until tomorrow (UTC)` };
  }
  if (sizeUsd > LIMITS.maxTradeUsd) return { ok: false, reason: `size ${sizeUsd.toFixed(2)} > maxTrade ${LIMITS.maxTradeUsd}` };
  if (state.epochSpendUsd + sizeUsd > LIMITS.maxEpochUsd) return { ok: false, reason: `epoch spend ${state.epochSpendUsd.toFixed(2)} + ${sizeUsd.toFixed(2)} > maxEpoch ${LIMITS.maxEpochUsd}` };
  if (newExposureUsd > LIMITS.maxExposureUsd) return { ok: false, reason: `exposure ${newExposureUsd.toFixed(2)} > maxExposure ${LIMITS.maxExposureUsd}` };
  const sinceLast = (Date.now() - state.lastTradeAtMs) / 1000;
  if (state.lastTradeAtMs > 0 && sinceLast < LIMITS.cooldownSec) {
    return { ok: false, reason: `cooldown: last trade ${Math.round(sinceLast)}s ago < ${LIMITS.cooldownSec}s` };
  }
  return { ok: true, reason: 'limits pass' };
}

/**
 * Dual-confirmation stop (DESIGN.md): a stop closes a position ONLY when
 * spot AND the 5m TWAP are both past the stop — a spike alone cannot trigger it.
 * Same rule for take-profit. Returns the positions to close and why.
 */
export function checkStops(
  positions: Position[],
  spotPrice: number,
  twapPrice: number,
): { position: Position; reason: string }[] {
  const out: { position: Position; reason: string }[] = [];
  for (const p of positions) {
    const pastStop = (price: number) => price <= p.stopPrice; // long only
    const pastTp = (price: number) => price >= p.takeProfitPrice;
    if (pastStop(spotPrice) && pastStop(twapPrice)) {
      out.push({ position: p, reason: `STOP: spot ${spotPrice} and 5m TWAP ${twapPrice} both past stop ${p.stopPrice}` });
    } else if (pastTp(spotPrice) && pastTp(twapPrice)) {
      out.push({ position: p, reason: `TAKE-PROFIT: spot ${spotPrice} and 5m TWAP ${twapPrice} both past TP ${p.takeProfitPrice}` });
    }
  }
  return out;
}
