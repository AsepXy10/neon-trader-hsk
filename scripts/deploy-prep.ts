/**
 * Day 4 deploy-prep: prints everything the user needs to deploy the two
 * PolicyVaults on HSK testnet (chain 133) from his own MetaMask — no
 * signing happens here, this script only READS chain state and prints
 * constructor args + steps.
 *
 * Run: npx tsx scripts/deploy-prep.ts
 *
 * Vault constructor (11 args):
 *   owner, agent, guardian, quoteToken, priceToken, router, pool, factory,
 *   oracle, oracleDecimals, Limits{maxTrade, maxEpoch, maxExposure,
 *   dailyLossCap, maxSlippageBps, maxOracleDeviationBps, maxExitDiscountBps,
 *   maxOracleAge, cooldown}
 * Roles for the testnet demo: owner = agent = guardian = the burner
 * (0x27Fd…E8F8, the wallet in his MetaMask). Mainnet MUST split them
 * (guardian = a second device key); testnet keeps it simple on purpose.
 * Limits = production defaults (100/250/150/50 tUSDT, 250/250/500 bps,
 * 90000s, 60s). NOTE: the testnet pools currently sit ~865 bps from the
 * oracle, so production caps will refuse trades (OracleDeviation) until
 * the pool is recentered or the oracle/pool converge — see the printed
 * warning. That is the caps working as designed, not a bug.
 */
import { readFileSync } from 'node:fs';
import { createPublicClient, http, encodeAbiParameters, formatUnits, type Address, type Hex } from 'viem';
import { hskTestnet, AGENT_ADDRESS } from '../src/chains.js';
import { TESTNET } from '../src/addresses.js';
import { SUPRA_ADAPTERS, SUPRA_PAIRS } from '../src/supra.js';

const MARKETS = [
  {
    id: 'WHSK/USDT:3000', base: TESTNET.flowTokens.tWhsk, baseSym: 'tWHSK', baseDec: 18,
    quote: TESTNET.flowTokens.tUsdt, pool: TESTNET.pools.flowWhskUsdt3000,
    adapter: SUPRA_ADAPTERS.whsk, supraPair: SUPRA_PAIRS.HSK,
  },
  {
    id: 'WBTC/USDT:3000', base: TESTNET.flowTokens.tWbtc, baseSym: 'tWBTC', baseDec: 8,
    quote: TESTNET.flowTokens.tUsdt, pool: TESTNET.pools.flowWbtcUsdt3000,
    adapter: SUPRA_ADAPTERS.wbtc, supraPair: SUPRA_PAIRS.BTC,
  },
] as const;

const BURNER = AGENT_ADDRESS as Address;
const ARTIFACT = JSON.parse(readFileSync(new URL('../contracts/artifacts/PolicyVault.json', import.meta.url), 'utf8'));

const ERC20_ABI = [
  { name: 'balanceOf', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] },
  { name: 'decimals', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
] as const;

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

async function main() {
  const client = createPublicClient({ chain: hskTestnet, transport: http(), timeout: 120_000 });
  console.log('=== PolicyVault testnet deploy-prep (read-only, no signing) ===');
  console.log(`flattened source: contracts/PolicyVault.flattened.sol`);
  console.log(`bytecode: ${ARTIFACT.bytecode.length / 2 - 1} bytes (deployed ~13.8 KB) | solc 0.8.39, evmVersion paris, optimizer 200`);
  console.log(`deployer/owner/agent/guardian: ${BURNER} (burner — his MetaMask testnet wallet)`);
  console.log(`router (SwapRouter02, 7-field exactInputSingle): ${TESTNET.swapRouter02}`);
  console.log(`factory: ${TESTNET.factory} | limits: maxTrade 100 / maxEpoch 250 / maxExposure 150 / dailyLossCap 50 tUSDT, slippage 250 bps, deviation 250 bps, exit discount 500 bps, oracle age 90000s, cooldown 60s\n`);

  for (const m of MARKETS) {
    const args = [
      BURNER, BURNER, BURNER,
      m.quote, m.base, TESTNET.swapRouter02, m.pool, TESTNET.factory, m.adapter, 8, LIMITS,
    ] as const;
    const encoded = encodeAbiParameters(CONSTRUCTOR_TYPES, args as never);
    const balQ = (await client.readContract({ address: m.quote, abi: ERC20_ABI, functionName: 'balanceOf', args: [BURNER] })) as bigint;
    const balB = (await client.readContract({ address: m.base, abi: ERC20_ABI, functionName: 'balanceOf', args: [BURNER] })) as bigint;
    console.log(`--- ${m.id} ---`);
    console.log(`pool: ${m.pool} | priceToken: ${m.base} (${m.baseDec}dp) | quoteToken: ${m.quote} (6dp) | oracle adapter: ${m.adapter} (pair ${m.supraPair})`);
    console.log(`burner balances: ${formatUnits(balQ, 6)} tUSDT, ${formatUnits(balB, m.baseDec)} ${m.baseSym}`);
    console.log(`constructor args (Remix "Deploy" field, paste as one line):`);
    console.log(`  ${JSON.stringify([BURNER, BURNER, BURNER, m.quote, m.base, TESTNET.swapRouter02, m.pool, TESTNET.factory, m.adapter, 8, [LIMITS.maxTrade.toString(), LIMITS.maxEpoch.toString(), LIMITS.maxExposure.toString(), LIMITS.dailyLossCap.toString(), LIMITS.maxSlippageBps, LIMITS.maxOracleDeviationBps, LIMITS.maxExitDiscountBps, LIMITS.maxOracleAge, LIMITS.cooldown]])}`);
    console.log(`ABI-encoded constructor args (hex, for explorer verify / manual deploy):\n  ${encoded}\n`);
  }

  console.log('=== STEPS FOR THE USER (MetaMask, HSK testnet chain 133) ===');
  console.log('1. Open Remix (remix.ethereum.org) -> File Explorer -> upload contracts/PolicyVault.flattened.sol.');
  console.log('2. Compile: Solidity 0.8.39, EVM version paris, optimizer 200 runs.');
  console.log('3. Deploy & Run: environment "Injected Provider - MetaMask", account = the burner, contract PolicyVault.');
  console.log('   Paste the WHSK/USDT constructor-args line above, Deploy, confirm in MetaMask. Repeat for WBTC/USDT. Save both vault addresses.');
  console.log('4. In MetaMask (or the explorer), approve each vault to pull deposits:');
  console.log('   tUSDT approve(vault, 100_000_000) = 100 tUSDT; tWHSK approve(vaultWHSK, 10_000 * 1e18) if depositing base.');
  console.log('5. Call depositQuote(100_000_000) on each vault (100 tUSDT seed). Optional: depositBase for a starting long position.');
  console.log('6. Oracle refresh (anyone may submit, ~1 tx per market pair): fetch a DORA proof and call');
  console.log(`   verifyOracleProof(proof) on the Supra pull contract ${TESTNET.supra.pull} (pairs 517 + 0 in one proof).`);
  console.log('   The proof is only valid ~minutes — fetch it right before submitting. Day 5 tooling will automate this.');
  console.log('7. WARNING: testnet pools sit ~865 bps from the oracle (pool 0.086873 vs oracle ~0.07995), so with');
  console.log('   production caps the first execute() will revert OracleDeviation. That is the caps working.');
  console.log('   To demo a live trade, either recenter the pool (Flow\'s RecenterTestnetPool script) or wait for');
  console.log('   pool/oracle convergence. Do NOT loosen production caps on mainnet to force a trade.');
  console.log('\nNO mainnet deploy in this step — testnet only. The vault bytecode is identical for both; Day 6 covers mainnet.');
}

main().catch((e) => { console.error(e); process.exit(1); });
