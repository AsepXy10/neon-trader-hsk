/**
 * Day 6 mainnet deploy-prep: prints everything the user needs to deploy the
 * two PolicyVaults on HSK mainnet (chain 177) from his own MetaMask — no
 * signing happens here, this script only READS chain state and prints
 * constructor args + steps.
 *
 * Run: npx tsx scripts/deploy-prep-mainnet.ts [DEPLOYER] [GUARDIAN] [ADAPTER_WHSK] [ADAPTER_WBTC]
 *   DEPLOYER      his mainnet MetaMask account (owner + agent)
 *   GUARDIAN      a SECOND MetaMask account (must differ from deployer on mainnet)
 *   ADAPTER_WHSK  SupraAggregatorAdapter for HSK/USD (pair 517) — deploy first, see step 1
 *   ADAPTER_WBTC  SupraAggregatorAdapter for BTC/USD (pair 0) — deploy first, see step 1
 * Without args it prints the adapter-deploy params + live mainnet state only.
 *
 * Mainnet oracle (verified 1 Dec 2026, HSK docs + Supra docs + on-chain):
 *   pull    0x16f70cAD28dd621b0072B5A8a8c392970E87C3dD
 *   storage 0x58e158c74DF7Ad6396C0dcbadc4878faC9e93d57
 *   DORA (mainnet proofs): https://rpc-mainnet-dora-2.supra.com/get_proof
 *   pairs: BTC/USD = 0, HSK/USD = 517. Adapter source:
 *   contracts/SupraAggregatorAdapter.sol (from Flow repo, Apache-2.0).
 *   WARNING 1 Dec: mainnet storage is ~14.5 days stale — a fresh DORA proof
 *   must be submitted to the pull contract before/after deploy, or the vault
 *   oracle gate (maxOracleAge 90000s) blocks every execute().
 * Mainnet pools (fee 3000): USDT/WHSK 0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC,
 * USDT/WBTC 0xd9EA2cE468957Ba49cCC38C4758Ed6ecD561449A. 1 Dec ~10:15 WIB:
 * WHSK pool ~0.07945 USDT vs stale oracle 0.083745 (~513 bps apart);
 * WBTC pool ~$59,124 vs stale oracle $64,649 (~854 bps apart). A FRESH
 * oracle proof should close most of that gap (both oracles are 14.5d old).
 * If deviation is still >250 bps after refresh, execute() reverts
 * OracleDeviation — caps working as designed, do NOT loosen them.
 */
import { readFileSync } from 'node:fs';
import { createPublicClient, http, encodeAbiParameters, formatUnits, getAddress, type Address } from 'viem';
import { MAINNET } from '../src/addresses.js';

const MAINNET_CHAIN = {
    id: 177, name: 'HSK Mainnet',
    nativeCurrency: { name: 'HSK', symbol: 'HSK', decimals: 18 },
    rpcUrls: { default: { http: ['https://mainnet.hsk.xyz'] } },
} as const;

const SUPRA_STORAGE = getAddress('0x58e158c74DF7Ad6396C0dcbadc4878faC9e93d57');
const SUPRA_PULL = getAddress('0x16f70cAD28dd621b0072B5A8a8c392970E87C3dD');
const DORA_URL = 'https://rpc-mainnet-dora-2.supra.com/get_proof';

const ARTIFACT = JSON.parse(readFileSync(new URL('../contracts/artifacts/PolicyVault.json', import.meta.url), 'utf8'));

const CONSTRUCTOR_TYPES = [
  { type: 'address' }, { type: 'address' }, { type: 'address' },
  { type: 'address' }, { type: 'address' }, { type: 'address' },
  { type: 'address' }, { type: 'address' }, { type: 'address' },
  { type: 'uint8' },
  {
        type: 'tuple', components: [
          { type: 'uint256', name: 'maxTrade' }, { type: 'uint256', name: 'maxEpoch' },
          { type: 'uint256', name: 'maxExposure' }, { type: 'uint256', name: 'dailyLossCap' },
          { type: 'uint16', name: 'maxSlippageBps' }, { type: 'uint16', name: 'maxOracleDeviationBps' },
          { type: 'uint16', name: 'maxExitDiscountBps' }, { type: 'uint32', name: 'maxOracleAge' },
          { type: 'uint32', name: 'cooldown' },
              ],
  },
  ] as const;

const LIMITS = {
    maxTrade: 100_000_000n, maxEpoch: 250_000_000n, maxExposure: 150_000_000n, dailyLossCap: 50_000_000n,
    maxSlippageBps: 250, maxOracleDeviationBps: 250, maxExitDiscountBps: 500, maxOracleAge: 90000, cooldown: 60,
};

const STORAGE_ABI = [
  { name: 'getSvalue', type: 'function', stateMutability: 'view', inputs: [{ type: 'uint256' }], outputs: [{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }] },
  ] as const;

async function main() {
    const [deployer, guardian, adapterWhsk, adapterWbtc] = process.argv.slice(2);
    const client = createPublicClient({ chain: MAINNET_CHAIN, transport: http(), timeout: 120_000 });
    const nowSec = Math.floor(Date.now() / 1000);
    const gasPrice = await client.getGasPrice();
    console.log('=== PolicyVault MAINNET deploy-prep (read-only, no signing) ===');
    console.log(`chain 177, block ${await client.getBlockNumber()}, gasPrice ${formatUnits(gasPrice, 9)} gwei`);
    console.log(`flattened source: contracts/PolicyVault.flattened.sol`);
    console.log(`bytecode: ${ARTIFACT.bytecode.length / 2 - 1} bytes | solc 0.8.39, evmVersion paris, optimizer 200`);
    console.log(`router (SwapRouter02): ${MAINNET.swapRouter02} | factory: ${MAINNET.factory}`);
    console.log(`Supra pull: ${SUPRA_PULL} | storage: ${SUPRA_STORAGE} | DORA: ${DORA_URL}`);
    for (const pair of [517, 0]) {
          const [, decimals, time, price] = await client.readContract({ address: SUPRA_STORAGE, abi: STORAGE_ABI, functionName: 'getSvalue', args: [BigInt(pair)] });
          const age = nowSec - Number(time) / 1000;
          console.log(`oracle pair ${pair}: $${Number(price) / 10 ** Number(decimals)} (age ${Math.round(age)}s, fresh=${age <= 90000})`);
    }

  console.log('\n=== STEP 1 — deploy 2 SupraAggregatorAdapter (Remix, solc 0.8.24) ===');
    console.log('Source: contracts/SupraAggregatorAdapter.sol (upload to Remix, compile 0.8.24).');
    console.log(`  HSK/USD adapter: constructor (${SUPRA_STORAGE}, 517, "HSK/USD")`);
    console.log(`  BTC/USD adapter: constructor (${SUPRA_STORAGE}, 0, "BTC/USD")`);
    console.log('Save both adapter addresses, then re-run this script with all 4 args.');

  if (!deployer || !guardian || !adapterWhsk || !adapterWbtc) {
        console.log('\n(no deployer/guardian/adapter args — vault constructor args skipped)');
        console.log('Usage: npx tsx scripts/deploy-prep-mainnet.ts <DEPLOYER> <GUARDIAN> <ADAPTER_WHSK> <ADAPTER_WBTC>');
        return;
  }
    if (getAddress(deployer) === getAddress(guardian)) {
          console.log('\nWARNING: guardian == deployer. Mainnet MUST split guardian (second MetaMask account).');
    }

  const markets = [
    { id: 'WHSK/USDT:3000', base: MAINNET.tokens.whsk, baseSym: 'WHSK', baseDec: 18, quote: MAINNET.tokens.usdt, pool: MAINNET.pools.usdtWhsk3000, adapter: getAddress(adapterWhsk) },
    { id: 'WBTC/USDT:3000', base: MAINNET.tokens.wbtc, baseSym: 'WBTC', baseDec: 8, quote: MAINNET.tokens.usdt, pool: MAINNET.pools.usdtWbtc3000, adapter: getAddress(adapterWbtc) },
      ] as const;

  console.log(`\n=== STEP 2 — deploy 2 PolicyVault (Remix, solc 0.8.39, paris, optimizer 200) ===`);
    console.log(`deployer/owner/agent: ${deployer} | guardian: ${guardian}`);
    for (const m of markets) {
          const args = [deployer, deployer, guardian, m.quote, m.base, MAINNET.swapRouter02, m.pool, MAINNET.factory, m.adapter, 8, LIMITS] as const;
          const encoded = encodeAbiParameters(CONSTRUCTOR_TYPES, args as never);
          console.log(`--- ${m.id} ---`);
          console.log(`pool: ${m.pool} | priceToken: ${m.base} (${m.baseDec}dp) | quoteToken: ${m.quote} (6dp) | oracle adapter: ${m.adapter}`);
          console.log(`constructor args (Remix "Deploy" field, paste as one line):`);
          console.log(`  ${JSON.stringify([deployer, deployer, guardian, m.quote, m.base, MAINNET.swapRouter02, m.pool, MAINNET.factory, m.adapter, 8, [LIMITS.maxTrade.toString(), LIMITS.maxEpoch.toString(), LIMITS.maxExposure.toString(), LIMITS.dailyLossCap.toString(), LIMITS.maxSlippageBps, LIMITS.maxOracleDeviationBps, LIMITS.maxExitDiscountBps, LIMITS.maxOracleAge, LIMITS.cooldown]])}`);
          console.log(`ABI-encoded constructor args (hex, for explorer verify / manual deploy):\n  ${encoded}\n`);
    }

  console.log('=== STEP 3 — fresh oracle proof (do BEFORE first execute) ===');
    console.log(`Fetch proof: POST ${DORA_URL} body {"pair_indexes":[0,517],"chain_type":"evm"}`);
    console.log(`Then call verifyOracleProof(proof) on pull ${SUPRA_PULL} (Remix: attach ABI, paste proof hex).`);
    console.log('Proof valid ~minutes — fetch right before submitting. Re-submit whenever oracle age nears 25h.');
    console.log('\n=== STEP 4 — fund vaults (OPTIONAL, real money — user decides amounts) ===');
    console.log('USDT approve(vault, amount) then depositQuote(amount) per vault. Eligibility needs the DEPLOY, not funding.');
    console.log('=== STEP 5 — verify on explorer + record vault addresses for the DoraHacks submission ===');
}

main().catch((e) => { console.error(e); process.exit(1); });
