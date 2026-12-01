/**
 * Supra pull oracle (Day 3).
 * Flow's deployment (deployments/133.json) uses Supra S-Value:
 *  - storage (SupraSValueFeedStorage proxy) 0x6Cd59830AAD978446e6cc7f6cc173aF7656Fb917
 *  - pull    (SupraOraclePull proxy)        0x443A0f4Da5d2fdC47de3eeD45Af41d399F0E5702
 *  - pairs: BTC/USD = 0, HSK/USD = 517 (from Flow's adapter constructor args)
 *  - adapters (AggregatorV3-shaped views over the storage):
 *      WBTC 0x9bbb840B9e1086177507D958E40668f3cEF99372 (pair 0)
 *      WHSK 0xeCC8Fe21c7C0D39988856b6B67860bAe55A8c9A2 (pair 517)
 * The adapter source (contracts/src/oracles/SupraAggregatorAdapter.sol) is
 * the ground truth for the storage interface: getSvalue(uint256) returns
 * (round, decimals, time, price), time in MILLISECONDS.
 * Proof flow: POST get_proof to the DORA RPC -> submit the proof bytes to
 * pull.verifyOracleProof(proof) (anyone can send it; a real tx needs a
 * signature — this module only builds + simulates the call).
 */
import { createPublicClient, http, encodeFunctionData, type Address, type Hex } from 'viem';
import { hskTestnet } from './chains.js';
import { TESTNET } from './addresses.js';

export const SUPRA_PAIRS = { BTC: 0, HSK: 517 } as const;

export const SUPRA_ADAPTERS = {
  wbtc: '0x9bbb840B9e1086177507D958E40668f3cEF99372' as Address,
  whsk: '0xeCC8Fe21c7C0D39988856b6B67860bAe55A8c9A2' as Address,
} as const;

const STORAGE_ABI = [
  {
    name: 'getSvalue', type: 'function', stateMutability: 'view',
    inputs: [{ type: 'uint256', name: 'pairIndex' }],
    outputs: [
      { type: 'uint256', name: 'round' },
      { type: 'uint256', name: 'decimals' },
      { type: 'uint256', name: 'time' },
      { type: 'uint256', name: 'price' },
    ],
  },
] as const;

const ADAPTER_ABI = [
  { name: 'latestRoundData', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint80', name: 'roundId' }, { type: 'int256', name: 'answer' }, { type: 'uint256', name: 'startedAt' }, { type: 'uint256', name: 'updatedAt' }, { type: 'uint80', name: 'answeredInRound' }] },
  { name: 'description', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
  { name: 'pairIndex', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
] as const;

const PULL_ABI = [
  { name: 'verifyOracleProof', type: 'function', stateMutability: 'nonpayable', inputs: [{ type: 'bytes', name: '_bytesProof' }], outputs: [{ type: 'uint256[]', name: 'pairs' }, { type: 'uint256[]', name: 'prices' }, { type: 'uint256[]', name: 'decimals' }] },
  { name: 'verifyOracleProofV2', type: 'function', stateMutability: 'nonpayable', inputs: [{ type: 'bytes', name: '_bytesProof' }], outputs: [{ type: 'uint256[]', name: 'pairs' }, { type: 'uint256[]', name: 'prices' }, { type: 'uint256[]', name: 'timestamp' }, { type: 'uint256[]', name: 'decimal' }, { type: 'uint256[]', name: 'round' }] },
] as const;

export interface SupraPrice {
  pairIndex: number;
  populated: boolean;
  price: number; // human units (USD per token)
  feedDecimals: number;
  round: bigint;
  updatedAtSec: number;
  ageSec: number;
  fresh: boolean; // age <= maxOracleAge
}

/** Read one Supra pair straight from the S-Value storage contract. */
export async function readSupraPrice(pairIndex: number, maxAgeSec = 90000): Promise<SupraPrice> {
  const client = createPublicClient({ chain: hskTestnet, transport: http() });
  const [round, decimals, time, price] = await client.readContract({
    address: TESTNET.supra.storage, abi: STORAGE_ABI, functionName: 'getSvalue', args: [BigInt(pairIndex)],
  });
  const nowSec = Math.floor(Date.now() / 1000);
  const updatedAtSec = Number(time) / 1000;
  const populated = decimals > 0n && price > 0n;
  return {
    pairIndex,
    populated,
    price: populated ? Number(price) / 10 ** Number(decimals) : 0,
    feedDecimals: Number(decimals),
    round,
    updatedAtSec,
    ageSec: nowSec - updatedAtSec,
    fresh: populated && nowSec - updatedAtSec <= maxAgeSec,
  };
}

export interface AdapterPrice {
  adapter: Address;
  pairIndex: number;
  description: string;
  answer: bigint; // 8dp
  price: number; // human units
  updatedAtSec: number;
  ageSec: number;
  roundId: bigint;
}

/** Read one pair through Flow's AggregatorV3-shaped adapter (answer in 8dp). */
export async function readAdapterPrice(adapter: Address): Promise<AdapterPrice> {
  const client = createPublicClient({ chain: hskTestnet, transport: http() });
  const [roundData, description, pairIndex] = await Promise.all([
    client.readContract({ address: adapter, abi: ADAPTER_ABI, functionName: 'latestRoundData' }),
    client.readContract({ address: adapter, abi: ADAPTER_ABI, functionName: 'description' }),
    client.readContract({ address: adapter, abi: ADAPTER_ABI, functionName: 'pairIndex' }),
  ]);
  const [roundId, answer, , updatedAt] = roundData;
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    adapter, pairIndex: Number(pairIndex), description,
    answer, price: Number(answer) / 1e8,
    updatedAtSec: Number(updatedAt), ageSec: nowSec - Number(updatedAt), roundId,
  };
}

/** Fetch a fresh proof for the given pair indexes from Supra's DORA RPC.
 *  Body shape per Supra's official oracle-pull-example (rest/javascript/evm_client):
 *  POST <proofUrl>/get_proof with { pair_indexes: [...], chain_type: 'evm' } —
 *  NOT a JSON-RPC envelope (that returns HTTP 400 "Invalid JSON body").
 *  Response: { proof_bytes: '0x...' }. */
export async function fetchSupraProof(pairIndexes: number[]): Promise<Hex> {
  const res = await fetch(TESTNET.supra.proofUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pair_indexes: pairIndexes, chain_type: 'evm' }),
  });
  if (!res.ok) throw new Error(`DORA get_proof HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const json = (await res.json()) as { proof_bytes?: string; proof?: string };
  const raw = json.proof_bytes ?? json.proof;
  // DORA returns proof_bytes as bare hex WITHOUT the 0x prefix.
  if (!raw || typeof raw !== 'string' || !/^[0-9a-fA-F]+$/.test(raw)) {
    throw new Error(`DORA get_proof unexpected response shape: ${JSON.stringify(json)?.slice(0, 200)}`);
  }
  return (raw.startsWith('0x') ? raw : `0x${raw}`) as Hex;
}

export function buildVerifyProofCalldata(proof: Hex): Hex {
  return encodeFunctionData({ abi: PULL_ABI, functionName: 'verifyOracleProof', args: [proof] });
}

/** eth_call simulation of verifyOracleProof from the burner (no signing, no tx sent). */
export async function simulateVerifyProof(proof: Hex, from: Address): Promise<{ ok: boolean; revertReason?: string }> {
  const client = createPublicClient({ chain: hskTestnet, transport: http() });
  try {
    await client.call({ account: from, to: TESTNET.supra.pull, data: buildVerifyProofCalldata(proof) });
    return { ok: true };
  } catch (e) {
    const msg = (e as Error).message ?? String(e);
    return { ok: false, revertReason: msg.slice(0, 300) };
  }
}

/** |pool - oracle| / oracle in bps. Pool price and oracle price must be in the same units (quote per base). */
export function oracleDeviationBps(poolPrice: number, oraclePrice: number): number {
  if (oraclePrice <= 0) return Number.POSITIVE_INFINITY;
  return Math.abs(poolPrice / oraclePrice - 1) * 10000;
}

export function oracleGate(poolPrice: number, oraclePrice: number, ageSec: number, maxDeviationBps = 250, maxAgeSec = 90000): { pass: boolean; reason: string } {
  if (oraclePrice <= 0) return { pass: false, reason: 'oracle price is 0 / pair unpopulated' };
  if (ageSec > maxAgeSec) return { pass: false, reason: `oracle stale: age ${Math.round(ageSec)}s > ${maxAgeSec}s` };
  const dev = oracleDeviationBps(poolPrice, oraclePrice);
  if (dev > maxDeviationBps) return { pass: false, reason: `pool ${dev.toFixed(1)} bps from oracle > ${maxDeviationBps} bps cap` };
  return { pass: true, reason: `oracle fresh (age ${Math.round(ageSec)}s), pool ${dev.toFixed(1)} bps from oracle` };
}
