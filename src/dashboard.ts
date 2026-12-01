/**
 * Day 5 — Neon Trader dashboard (read-only).
 *
 * Serves a live view of the agent built on Days 1-4, reusing the existing
 * src/ modules for all data — no agent-core code is rewritten here:
 *   signals.ts  -> pool snapshots, quoter impact
 *   decision.ts -> per-market trade decision (gap/impact/oracle/risk/edge)
 *   supra.ts    -> Supra oracle prices + deviation gate
 *   risk.ts     -> LIMITS, state, hash-chained journal
 *   execute.ts  -> router allowances (read-only)
 *
 * Nothing here signs, sends, or simulates a state-changing call: every
 * on-chain read is a view/eth_call. No mainnet, no real funds.
 *
 *   npm run dashboard        # tsx src/dashboard.ts (default :8787)
 *   DASHBOARD_PORT=8899 npm run dashboard
 */
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, http, formatUnits, keccak256, toHex, type Address } from 'viem';
import { hskTestnet, AGENT_ADDRESS } from './chains.js';
import { TESTNET } from './addresses.js';
import { readPoolExtended, getQuote, measureImpact } from './signals.js';
import { decide, twapPriceFromTick, type MarketConfig } from './decision.js';
import { loadState, LIMITS, checkStops } from './risk.js';
import { readSupraPrice, readAdapterPrice, oracleDeviationBps, SUPRA_PAIRS, SUPRA_ADAPTERS } from './supra.js';
import { checkAllowance } from './execute.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = join(ROOT, 'data');
const JOURNAL_FILE = join(DATA_DIR, 'journal.jsonl');
const VAULTS_FILE = join(DATA_DIR, 'vaults.json');
const HTML_FILE = join(ROOT, 'dashboard', 'index.html');
const PORT = Number(process.env.DASHBOARD_PORT ?? 8787);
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

function vaultAbi(): unknown[] {
  try {
    const a = JSON.parse(readFileSync(join(ROOT, 'contracts', 'artifacts', 'PolicyVault.json'), 'utf8')) as { abi: unknown[] };
    return a.abi;
  } catch {
    return [];
  }
}
const VAULT_ABI = vaultAbi() as never;

function sha256Hex(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

interface JournalEntry {
  ts?: string;
  kind?: string;
  market?: string;
  direction?: string;
  sizeUsd?: number;
  edgeBps?: number;
  note?: string;
  rationale?: string;
  rationaleHash: string;
  prevHash: string;
  hash: string;
  [k: string]: unknown;
}

/** Re-read the journal and verify the hash chain end to end.
 *
 * Two checks per entry:
 *  1. link: hash == sha256(prevHash + rationaleHash) and prevHash chains
 *     to the previous entry's hash (proves no tamper/reorder/removal).
 *  2. content: rationaleHash == sha256 of the entry object as passed to
 *     journal(). Decision entries carry their own rationaleHash (the
 *     keccak256 of the decision text, from decide()) as the last field,
 *     so the fingerprint covers {...rest, rationaleHash: keccak(rationale)};
 *     other entries fingerprint the plain object. */
function readJournal(): { entries: number; valid: boolean; firstBadIndex: number | null; tail: JournalEntry[] } {
  if (!existsSync(JOURNAL_FILE)) return { entries: 0, valid: true, firstBadIndex: null, tail: [] };
  const lines = readFileSync(JOURNAL_FILE, 'utf8').split('\n').filter(Boolean);
  const parsed: JournalEntry[] = [];
  let valid = true;
  let firstBadIndex: number | null = null;
  let prevHash = '0'.repeat(64);
  for (let i = 0; i < lines.length; i++) {
    let e: JournalEntry;
    try {
      e = JSON.parse(lines[i]) as JournalEntry;
    } catch {
      valid = false;
      if (firstBadIndex === null) firstBadIndex = i;
      continue;
    }
    parsed.push(e);
    const { rationaleHash, prevHash: storedPrev, hash, ...rest } = e;
    const linkOk = sha256Hex(storedPrev + rationaleHash) === hash && storedPrev === prevHash;
    let contentOk = sha256Hex(JSON.stringify(rest)) === rationaleHash;
    if (!contentOk && typeof rest.rationale === 'string') {
      // Decision entries: journal() fingerprinted the object including
      // decide()'s own rationaleHash (keccak256 of the rationale text).
      const asPassed = { ...rest, rationaleHash: keccak256(toHex(rest.rationale)) };
      contentOk = sha256Hex(JSON.stringify(asPassed)) === rationaleHash;
    }
    if (!linkOk || !contentOk) {
      valid = false;
      if (firstBadIndex === null) firstBadIndex = i;
    }
    prevHash = hash;
  }
  return { entries: parsed.length, valid, firstBadIndex, tail: parsed.slice(-20).reverse() };
}

interface VaultStatus {
  market: string;
  deployed: boolean;
  address: string | null;
  note: string;
  paused?: boolean;
  frozen?: boolean;
  navQuote?: string;
  exposureQuote?: string;
  epochSpend?: string;
  realizedLossToday?: string;
  oraclePrice?: number;
  spotPrice?: number;
}

async function readVaults(client: ReturnType<typeof createPublicClient>): Promise<VaultStatus[]> {
  const out: VaultStatus[] = [];
  let addrs: Record<string, string> = {};
  try {
    if (existsSync(VAULTS_FILE)) addrs = JSON.parse(readFileSync(VAULTS_FILE, 'utf8')) as Record<string, string>;
  } catch {
    addrs = {};
  }
  for (const m of MARKETS) {
    const key = m.label === 'WHSK/USDT' ? 'whsk' : 'wbtc';
    const addr = addrs[key] as Address | undefined;
    if (!addr) {
      out.push({
        market: m.label, deployed: false, address: null,
        note: 'Not deployed yet — user step (Remix + MetaMask, see scripts/deploy-prep.ts). Agent runs off-chain caps until then.',
      });
      continue;
    }
    try {
      const [paused, frozen, nav, exposure, epochSpend, realizedLoss, oraclePrice, spotPrice] = await Promise.all([
        client.readContract({ address: addr, abi: VAULT_ABI, functionName: 'paused' }),
        client.readContract({ address: addr, abi: VAULT_ABI, functionName: 'frozen' }),
        client.readContract({ address: addr, abi: VAULT_ABI, functionName: 'navQuote' }),
        client.readContract({ address: addr, abi: VAULT_ABI, functionName: 'exposureQuote' }),
        client.readContract({ address: addr, abi: VAULT_ABI, functionName: 'epochSpend' }),
        client.readContract({ address: addr, abi: VAULT_ABI, functionName: 'realizedLossToday' }),
        client.readContract({ address: addr, abi: VAULT_ABI, functionName: 'oraclePrice' }),
        client.readContract({ address: addr, abi: VAULT_ABI, functionName: 'spotPrice' }),
      ]);
      out.push({
        market: m.label, deployed: true, address: addr, note: '',
        paused: paused as boolean, frozen: frozen as boolean,
        navQuote: formatUnits(nav as bigint, 6),
        exposureQuote: formatUnits(exposure as bigint, 6),
        epochSpend: formatUnits(epochSpend as bigint, 6),
        realizedLossToday: formatUnits(realizedLoss as bigint, 6),
        // oraclePrice() returns a (priceX18, updatedAt) tuple and both
        // prices are 1e18-scaled (see contracts/PolicyVault.sol) — the old
        // code divided by 1e8 and Number()ed the tuple (NaN -> null).
        oraclePrice: Number((oraclePrice as unknown as [bigint, bigint])[0]) / 1e18,
        spotPrice: Number(spotPrice as bigint) / 1e18,
      });
    } catch (e) {
      out.push({
        market: m.label, deployed: true, address: addr,
        note: `Vault address on record but on-chain read failed: ${String((e as Error).message).slice(0, 120)}`,
      });
    }
  }
  return out;
}

type MarketRow = Record<string, unknown>;

async function collectStatus(): Promise<Record<string, unknown>> {
  const startedAt = Date.now();
  const client = createPublicClient({ chain: hskTestnet, transport: http() });
  const state = loadState();
  const journal = readJournal();

  const [blockNumber, tHsk, tUsdt, tWbtc, tWhsk, gasPrice] = await Promise.all([
    client.getBlockNumber(),
    client.getBalance({ address: BURNER }),
    client.readContract({ address: TESTNET.flowTokens.tUsdt, abi: ERC20_ABI, functionName: 'balanceOf', args: [BURNER] }),
    client.readContract({ address: TESTNET.flowTokens.tWbtc, abi: ERC20_ABI, functionName: 'balanceOf', args: [BURNER] }),
    client.readContract({ address: TESTNET.flowTokens.tWhsk, abi: ERC20_ABI, functionName: 'balanceOf', args: [BURNER] }),
    client.getGasPrice(),
  ]);
  const [allowUsdt, allowWbtc, allowWhsk] = await Promise.all([
    checkAllowance(TESTNET.flowTokens.tUsdt, BURNER, TESTNET.swapRouter02),
    checkAllowance(TESTNET.flowTokens.tWbtc, BURNER, TESTNET.swapRouter02),
    checkAllowance(TESTNET.flowTokens.tWhsk, BURNER, TESTNET.swapRouter02),
  ]);

  const markets: MarketRow[] = await Promise.all(MARKETS.map(async (m): Promise<MarketRow> => {
    try {
      const snap = await readPoolExtended(m.pool, m.dec0, m.dec1);
      const oracle = await readSupraPrice(m.oraclePair);
      const adapter = await readAdapterPrice(m.oraclePair === SUPRA_PAIRS.HSK ? SUPRA_ADAPTERS.whsk : SUPRA_ADAPTERS.wbtc);
      const spot = m.baseIsToken0 ? snap.spotPrice : 1 / snap.spotPrice;
      const twap5m = (() => {
        const p = twapPriceFromTick(snap.twapTick5m, m.dec0, m.dec1);
        return m.baseIsToken0 ? p : 1 / p;
      })();
      const twap1h = (() => {
        const p = twapPriceFromTick(snap.twapTick1h, m.dec0, m.dec1);
        return m.baseIsToken0 ? p : 1 / p;
      })();
      const candSize = BigInt(Math.floor((100 / spot) * 10 ** m.baseDec));
      const { impactBps, execPrice } = await measureImpact(snap, m.base, m.quote, candSize, m.fee, m.baseDec, m.quoteDec, m.baseIsToken0);
      const q = await getQuote(m.base, m.quote, candSize, m.fee);
      const gasCostUsd = (Number(q.gasEstimate) * Number(gasPrice) * oracle.price) / 1e18;
      const dec = decide(m, {
        snapshot: snap, impactBps, oraclePrice: oracle.price, oracleAgeSec: oracle.ageSec,
        gasCostUsd,
        baseBalance: m.base === TESTNET.flowTokens.tWhsk ? tWhsk : tWbtc,
        quoteBalance: tUsdt, state,
      });
      const stops = checkStops(state.positions.filter((p) => p.market === m.label), spot, twap5m);
      return {
        label: m.label, pair: m.pair, pool: m.pool, fee: m.fee,
        spot, twap5m, twap1h, gapBps: snap.tick - snap.twapTick5m,
        tick: snap.tick, twapTick5m: snap.twapTick5m, liquidity: snap.liquidity.toString(),
        impactBps, execPrice, candidateSizeUsd: 100,
        oracle: {
          price: oracle.price, ageSec: Math.round(oracle.ageSec), fresh: oracle.fresh,
          populated: oracle.populated, adapterPrice: adapter.price,
          adapterAgeSec: Math.round(adapter.ageSec), adapterDescription: adapter.description,
          deviationBps: oracleDeviationBps(spot, oracle.price),
        },
        decision: {
          direction: dec.direction, sizeUsd: dec.sizeUsd, expectedEdgeBps: dec.expectedEdgeBps,
          rationale: dec.rationale, rationaleHash: dec.rationaleHash, checks: dec.checks,
        },
        stops: stops.map((s) => s.reason),
      };
    } catch (e) {
      return { label: m.label, pair: m.pair, pool: m.pool, fee: m.fee, error: String((e as Error).message).slice(0, 200) };
    }
  }));

  // Positions + PnL vs current spot.
  const spotByMarket = new Map(markets.map((r) => [r.label as string, r.spot as number | undefined]));
  let unrealizedUsd = 0;
  const positions = state.positions.map((p) => {
    const cur = spotByMarket.get(p.market);
    const unrl = cur !== undefined ? (cur - p.entryPrice) * p.sizeBase : 0;
    unrealizedUsd += unrl;
    return {
      ...p, currentPrice: cur ?? null, unrealizedPnlUsd: unrl,
      stopDistanceBps: cur !== undefined ? ((cur - p.stopPrice) / p.entryPrice) * 10000 : null,
      tpDistanceBps: cur !== undefined ? ((p.takeProfitPrice - cur) / p.entryPrice) * 10000 : null,
    };
  });
  const exposureUsd = state.positions.reduce((s, p) => s + p.sizeUsd, 0);
  const cooldownRemainingSec = state.lastTradeAtMs > 0
    ? Math.max(0, LIMITS.cooldownSec - (Date.now() - state.lastTradeAtMs) / 1000)
    : 0;

  const lastDecision = [...journal.tail].find((e) => e.kind === 'decision');
  const caps = [
    { id: 'maxTrade', name: 'Max trade', limit: LIMITS.maxTradeUsd, current: null, unit: 'tUSDT', status: 'ok', detail: 'per-trade cap' },
    { id: 'maxEpoch', name: 'Max epoch spend', limit: LIMITS.maxEpochUsd, current: state.epochSpendUsd, unit: 'tUSDT', status: state.epochSpendUsd >= LIMITS.maxEpochUsd ? 'breached' : state.epochSpendUsd / LIMITS.maxEpochUsd > 0.8 ? 'warn' : 'ok', detail: `epoch ${state.epochDay}` },
    { id: 'maxExposure', name: 'Max exposure', limit: LIMITS.maxExposureUsd, current: exposureUsd, unit: 'tUSDT', status: exposureUsd > LIMITS.maxExposureUsd ? 'breached' : exposureUsd / LIMITS.maxExposureUsd > 0.8 ? 'warn' : 'ok', detail: `${state.positions.length} open position(s)` },
    { id: 'dailyLoss', name: 'Daily loss breaker', limit: LIMITS.dailyLossCapUsd, current: state.realizedPnlTodayUsd, unit: 'tUSDT', status: state.realizedPnlTodayUsd <= -LIMITS.dailyLossCapUsd ? 'breached' : 'ok', detail: 'realised PnL today; breaker at -50' },
    { id: 'slippage', name: 'Max slippage', limit: LIMITS.maxSlippageBps, current: null, unit: 'bps', status: 'ok', detail: 'oracle-anchored amountOutMinimum' },
    { id: 'oracleDev', name: 'Max oracle deviation', limit: LIMITS.maxOracleDeviationBps, current: Math.max(...markets.map((r) => (r.oracle as { deviationBps?: number } | undefined)?.deviationBps ?? 0)), unit: 'bps', status: 'ok', detail: 'worst pool vs oracle now' },
    { id: 'oracleAge', name: 'Max oracle age', limit: LIMITS.maxOracleAgeSec, current: Math.max(...markets.map((r) => (r.oracle as { ageSec?: number } | undefined)?.ageSec ?? 0)), unit: 's', status: 'ok', detail: 'oldest oracle feed now' },
    { id: 'cooldown', name: 'Trade cooldown', limit: LIMITS.cooldownSec, current: Math.round(cooldownRemainingSec), unit: 's left', status: cooldownRemainingSec > 0 ? 'warn' : 'ok', detail: state.lastTradeAtMs ? `last trade ${new Date(state.lastTradeAtMs).toISOString()}` : 'no trades yet' },
    { id: 'stopLoss', name: 'Stop-loss', limit: LIMITS.stopLossBps, current: null, unit: 'bps', status: 'ok', detail: 'dual-confirmation (spot AND 5m TWAP)' },
    { id: 'takeProfit', name: 'Take-profit', limit: LIMITS.takeProfitBps, current: null, unit: 'bps', status: 'ok', detail: 'dual-confirmation (spot AND 5m TWAP)' },
  ];

  const vaults = await readVaults(client);

  return {
    generatedAt: new Date().toISOString(),
    collectMs: Date.now() - startedAt,
    network: { chainId: 133, name: 'HSK Chain Testnet', blockNumber: blockNumber.toString(), rpc: 'https://testnet.hsk.xyz', explorer: 'https://testnet-explorer.hskchain.net' },
    agent: {
      address: BURNER, mode: 'on-demand cycle (no daemon — run `npm run day3`)',
      epochDay: state.epochDay, lastCycleAt: lastDecision?.ts ?? null,
      tradesToday: state.tradesToday, epochSpendUsd: state.epochSpendUsd,
      realizedPnlTodayUsd: state.realizedPnlTodayUsd, lastTradeAtMs: state.lastTradeAtMs,
    },
    balances: {
      tHsk: formatUnits(tHsk, 18), tUsdt: formatUnits(tUsdt, 6),
      tWbtc: formatUnits(tWbtc, 8), tWhsk: formatUnits(tWhsk, 18),
      routerAllowances: {
        tUsdt: formatUnits(allowUsdt, 6), tWbtc: formatUnits(allowWbtc, 8), tWhsk: formatUnits(allowWhsk, 18),
      },
      router: TESTNET.swapRouter02,
    },
    markets, positions,
    pnl: {
      realizedTodayUsd: state.realizedPnlTodayUsd,
      unrealizedUsd, totalUsd: state.realizedPnlTodayUsd + unrealizedUsd,
    },
    risk: { limits: { ...LIMITS }, caps },
    vaults, journal,
  };
}

let lastGood: Record<string, unknown> | null = null;
let inFlight: Promise<Record<string, unknown>> | null = null;

async function getStatus(): Promise<Record<string, unknown>> {
  if (inFlight) return inFlight;
  const p = (async () => {
    try {
      const s = await Promise.race([
        collectStatus(),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('collect timeout (60s)')), 60000)),
      ]);
      lastGood = s;
      return s;
    } catch (e) {
      if (lastGood) return { ...lastGood, stale: true, staleError: String((e as Error).message).slice(0, 200) };
      throw e;
    } finally {
      inFlight = null;
    }
  })();
  inFlight = p;
  return p;
}

const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/api/status') {
      const s = await getStatus();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(s));
      return;
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(readFileSync(HTML_FILE, 'utf8'));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: String((e as Error).message).slice(0, 300) }));
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Neon Trader dashboard (read-only) at http://127.0.0.1:${PORT}/`);
  console.log(`API: http://127.0.0.1:${PORT}/api/status`);
});
