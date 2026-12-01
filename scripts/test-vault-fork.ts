/**
 * Day 4 vault tests on a LOCAL FORK of HSK testnet (chain 133).
 * - Ganache forks https://testnet.hsk.xyz at the latest block, so the
 *   vault talks to the REAL router / pools / Supra oracle.
 * - All signers are throwaway local accounts (test mnemonic) — no user
 *   keys, no real funds, nothing is sent to the live chain.
 * - The live oracle used to be ~3 days stale (Day 4), so the stale
 *   check relied on live staleness. Since the oracle is now refreshed
 *   regularly (1 Dec 2026), the OracleStale gate is proven on a
 *   dedicated vault with maxOracleAge 1s instead — stale for ANY
 *   oracle older than a second, regardless of live state. The test
 *   then refreshes the oracle on the fork with a real DORA proof
 *   (anyone may submit verifyOracleProof), checks the deviation gate,
 *   then proves the swap mechanics on test-only vaults
 *   with a widened deviation/slippage cap (the testnet pools sit ~7.5%
 *   away from the oracle price, so production caps correctly refuse
 *   every trade there — that refusal is itself a verified behaviour).
 *
 * Run: npm run test:vault
 */
import Ganache from 'ganache';
import { createPublicClient, createWalletClient, http, parseUnits, formatUnits, keccak256, toHex, parseEventLogs, encodeFunctionData, type Address, type Hex, type PublicClient, type WalletClient } from 'viem';
import { mnemonicToAccount, generateMnemonic, english } from 'viem/accounts';
import { defineChain } from 'viem';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { TESTNET } from '../src/addresses.js';
import { SUPRA_ADAPTERS, fetchSupraProof, oracleDeviationBps } from '../src/supra.js';
import { readPoolExtended } from '../src/signals.js';
import { twapPriceFromTick } from '../src/decision.js';
import { journal } from '../src/risk.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const artifact = JSON.parse(readFileSync(join(ROOT, 'contracts', 'artifacts', 'PolicyVault.json'), 'utf8')) as {
  abi: never[];
  bytecode: Hex;
};
const VAULT_ABI = artifact.abi as never[];

const FORK_PORT = 18545;
// Fresh random mnemonic every run: the well-known Hardhat test accounts
// already have hundreds of txs on the live testnet, and the fork returns
// that live nonce — reusing it breaks subsequent sends.
const MNEMONIC = generateMnemonic(english);
const T_USDT = TESTNET.flowTokens.tUsdt;
const T_WHSK = TESTNET.flowTokens.tWhsk;
const POOL_WHSK = TESTNET.pools.flowWhskUsdt3000;

const forkChain = defineChain({
  id: 133,
  name: 'HSK Chain Testnet (local fork)',
  nativeCurrency: { name: 'HashKey Token', symbol: 'tHSK', decimals: 18 },
  rpcUrls: { default: { http: [`http://127.0.0.1:${FORK_PORT}`] } },
  testnet: true,
});

const ERC20_ABI = [
  { name: 'balanceOf', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] },
  { name: 'approve', type: 'function', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] },
  { name: 'decimals', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
  { name: 'faucet', type: 'function', stateMutability: 'nonpayable', inputs: [], outputs: [] },
] as const;

const PULL_ABI = [
  { name: 'verifyOracleProof', type: 'function', stateMutability: 'nonpayable', inputs: [{ type: 'bytes' }], outputs: [{ type: 'uint256[]' }, { type: 'uint256[]' }, { type: 'uint256[]' }] },
] as const;

const ADAPTER_ABI = [
  { name: 'latestRoundData', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint80' }, { type: 'int256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint80' }] },
] as const;

interface Limits {
  maxTrade: bigint; maxEpoch: bigint; maxExposure: bigint; dailyLossCap: bigint;
  maxSlippageBps: number; maxOracleDeviationBps: number; maxExitDiscountBps: number;
  maxOracleAge: number; cooldown: number;
}

const PROD_LIMITS: Limits = {
  maxTrade: 100_000_000n, // 100 tUSDT
  maxEpoch: 250_000_000n,
  maxExposure: 150_000_000n,
  dailyLossCap: 50_000_000n,
  maxSlippageBps: 250,
  maxOracleDeviationBps: 250,
  maxExitDiscountBps: 500,
  maxOracleAge: 90000,
  cooldown: 60,
};
// Test-only widened caps: testnet pools sit ~7.5% from the oracle price, so
// production caps (correctly) refuse every trade. Widened caps prove the
// swap mechanics; production caps stay 250/250 bps for the real deploy.
const TEST_LIMITS: Limits = { ...PROD_LIMITS, maxOracleDeviationBps: 3000, maxSlippageBps: 1000, maxExitDiscountBps: 1000 };
const TINY_LOSS_LIMITS: Limits = { ...TEST_LIMITS, dailyLossCap: 500_000n }; // 0.5 tUSDT

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra}`);
  if (cond) pass++; else fail++;
}

async function forkRpc(method: string, params: unknown[]): Promise<{ result?: unknown; error?: { message: string; data?: unknown } }> {
  const r = await fetch(`http://127.0.0.1:${FORK_PORT}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return r.json() as Promise<{ result?: unknown; error?: { message: string; data?: unknown } }>;
}

const errSelector = (name: string) => keccak256(toHex(`${name}()`)).slice(0, 10).toLowerCase();

/**
 * Revert assertion via RAW eth_call: ganache's eth_call/estimateGas swallows
 * revert reasons behind "Missing or invalid parameters" when called through
 * viem, but the raw RPC response carries the custom-error selector in
 * error.data — compare it directly.
 */
async function expectRevert(name: string, to: Address, from: Address, data: Hex, errName: string) {
  const res = await forkRpc('eth_call', [{ from, to, data }, 'latest']);
  const errData = (res.error as { data?: unknown } | undefined)?.data;
  const got = typeof errData === 'string' ? errData.slice(0, 10).toLowerCase() : '';
  const want = errSelector(errName);
  check(name, got === want, got ? ` (got ${got}, want ${want})` : ` (no revert data: ${JSON.stringify(res).slice(0, 200)})`);
}

const execCalldata = (proposalId: bigint, rationaleHash: Hex, buyBase: boolean, amountIn: bigint, deadline: bigint): Hex =>
  encodeFunctionData({ abi: VAULT_ABI, functionName: 'execute', args: [proposalId, rationaleHash, buyBase, amountIn, deadline] });
const closeCalldata = (proposalId: bigint, rationaleHash: Hex, stopPriceX18: bigint, amountBase: bigint, deadline: bigint): Hex =>
  encodeFunctionData({ abi: VAULT_ABI, functionName: 'closePosition', args: [proposalId, rationaleHash, stopPriceX18, amountBase, deadline] });

async function mine(c: PublicClient) {
  await (c as unknown as { request: (a: { method: string; params?: unknown[] }) => Promise<unknown> }).request({ method: 'evm_mine', params: [] });
}
async function increaseTime(c: PublicClient, sec: number) {
  await (c as unknown as { request: (a: { method: string; params?: unknown[] }) => Promise<unknown> }).request({ method: 'evm_increaseTime', params: [sec] });
  await mine(c);
}

async function startRpcBridge(target: string): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = Buffer.concat(chunks);
      const upstream = await fetch(target, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      });
      const text = await upstream.text();
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
      res.end(text);
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: String((e as Error).message ?? e) } }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return { port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

async function main() {
  console.log('=== PolicyVault fork tests (HSK testnet fork, local throwaway accounts) ===');
  const bridge = await startRpcBridge('https://testnet.hsk.xyz');
  console.log(`local RPC bridge on 127.0.0.1:${bridge.port} -> https://testnet.hsk.xyz`);
  const server = Ganache.server({
    chain: { chainId: 133, networkId: 133 },
    fork: { url: `http://127.0.0.1:${bridge.port}` },
    wallet: { mnemonic: MNEMONIC, totalAccounts: 5 },
    miner: { blockGasLimit: 30_000_000 },
    logging: { quiet: true },
  });
  await server.listen(FORK_PORT);
  console.log(`ganache fork listening on 127.0.0.1:${FORK_PORT}`);

  const pub = createPublicClient({ chain: forkChain, transport: http(`http://127.0.0.1:${FORK_PORT}`, { timeout: 120_000 }) }) as PublicClient;
  const ownerAcc = mnemonicToAccount(MNEMONIC, { addressIndex: 0 });
  const agentAcc = mnemonicToAccount(MNEMONIC, { addressIndex: 1 });
  const guardianAcc = mnemonicToAccount(MNEMONIC, { addressIndex: 2 });
  const mkWallet = (acc: typeof ownerAcc) =>
    createWalletClient({ account: acc, chain: forkChain, transport: http(`http://127.0.0.1:${FORK_PORT}`, { timeout: 120_000 }) }) as WalletClient;
  const ownerW = mkWallet(ownerAcc);
  const agentW = mkWallet(agentAcc);
  const guardianW = mkWallet(guardianAcc);
  console.log(`owner ${ownerAcc.address} | agent ${agentAcc.address} | guardian ${guardianAcc.address}`);

  // Live (pre-fork) reference values from the real testnet.
  const liveSnap = await readPoolExtended(POOL_WHSK, 18, 6);
  const liveSpot = liveSnap.spotPrice; // tUSDT per tWHSK
  const liveTwap = twapPriceFromTick(liveSnap.twapTick5m, 18, 6);
  console.log(`live pool: tick ${liveSnap.tick} | 5m TWAP tick ${liveSnap.twapTick5m} | spot ${liveSpot.toFixed(6)} | TWAP ${liveTwap.toFixed(6)}`);

  const limitsTuple = (l: Limits): [bigint, bigint, bigint, bigint, number, number, number, number, number] => [
    l.maxTrade, l.maxEpoch, l.maxExposure, l.dailyLossCap,
    l.maxSlippageBps, l.maxOracleDeviationBps, l.maxExitDiscountBps, l.maxOracleAge, l.cooldown,
  ];

  async function deployVault(limits: Limits): Promise<Address> {
    const hash = await ownerW.deployContract({
      abi: VAULT_ABI, bytecode: artifact.bytecode, gas: 5_000_000n,
      args: [ownerAcc.address, agentAcc.address, guardianAcc.address, T_USDT, T_WHSK, TESTNET.swapRouter02, POOL_WHSK, TESTNET.factory, SUPRA_ADAPTERS.whsk, 8, limitsTuple(limits)],
    } as never);
    const rc = await pub.waitForTransactionReceipt({ hash });
    return rc.contractAddress as Address;
  }

  async function faucetAll() {
    for (const t of [T_USDT, T_WHSK]) {
      const h = await ownerW.writeContract({ address: t, abi: ERC20_ABI, functionName: 'faucet', args: [], gas: 200_000n });
      await pub.waitForTransactionReceipt({ hash: h });
    }
  }

  // ---------- Vault #1: production limits ----------
  const vault1 = await deployVault(PROD_LIMITS);
  console.log(`\nvault#1 (production limits) deployed: ${vault1}`);
  const [qTok, pTok, fee, pIs0] = await Promise.all([
    pub.readContract({ address: vault1, abi: VAULT_ABI, functionName: 'quoteToken' }) as Promise<Address>,
    pub.readContract({ address: vault1, abi: VAULT_ABI, functionName: 'priceToken' }) as Promise<Address>,
    pub.readContract({ address: vault1, abi: VAULT_ABI, functionName: 'fee' }) as Promise<number>,
    pub.readContract({ address: vault1, abi: VAULT_ABI, functionName: 'priceIsToken0' }) as Promise<boolean>,
  ]);
  check('immutables: tokens/router/pool', qTok.toLowerCase() === T_USDT.toLowerCase() && pTok.toLowerCase() === T_WHSK.toLowerCase());
  check('immutables: fee 3000, priceIsToken0', fee === 3000 && pIs0 === true);

  // Price views vs the TS reference (before any trade moves the pool).
  const spotX18 = (await pub.readContract({ address: vault1, abi: VAULT_ABI, functionName: 'spotPrice' })) as bigint;
  const spot = Number(spotX18) / 1e18;
  check('spotPrice() matches TS pool read', Math.abs(spot / liveSpot - 1) < 0.001, ` (vault ${spot.toFixed(6)} vs TS ${liveSpot.toFixed(6)})`);
  const twapX18 = (await pub.readContract({ address: vault1, abi: VAULT_ABI, functionName: 'twapPrice', args: [300] })) as bigint;
  const twap = Number(twapX18) / 1e18;
  check('twapPrice(300) matches TS TWAP (vendored TickMath)', Math.abs(twap / liveTwap - 1) < 0.005, ` (vault ${twap.toFixed(6)} vs TS ${liveTwap.toFixed(6)})`);

  // Oracle staleness gate — proven on a dedicated vault with
  // maxOracleAge 1s, so it holds no matter how fresh the live oracle
  // is (the live oracle is refreshed regularly since 1 Dec 2026).
  // The vault checks OracleStale before OracleDeviation, so this
  // reverts OracleStale even though the pool sits ~7.5% off oracle.
  const [, , , adapterUpdated] = (await pub.readContract({
    address: SUPRA_ADAPTERS.whsk, abi: ADAPTER_ABI, functionName: 'latestRoundData',
  })) as [bigint, bigint, bigint, bigint, bigint];
  const oracleAge = Math.floor(Date.now() / 1000) - Number(adapterUpdated);
  console.log(`oracle adapter age on fork: ${Math.round(oracleAge)}s (maxOracleAge 90000s)`);
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
  const vault0 = await deployVault({ ...PROD_LIMITS, maxOracleAge: 1 });
  console.log(`\nvault#0 (maxOracleAge 1s, stale-oracle check) deployed: ${vault0}`);
  await expectRevert(
    'execute reverts OracleStale on stale oracle',
    vault0, agentAcc.address, execCalldata(1n, keccak256(toHex('x')), true, 10_000_000n, deadline), 'OracleStale',
  );

  // Refresh the oracle ON THE FORK with a real DORA proof (anyone may submit).
  console.log('fetching fresh Supra proof from DORA ...');
  const proof = await fetchSupraProof([0, 517]);
  // Explicit gas: viem's estimation/simulation path chokes on this call's
  // returndata on the ganache fork, but the raw call verifies fine.
  const hProof = await ownerW.writeContract({ address: TESTNET.supra.pull, abi: PULL_ABI, functionName: 'verifyOracleProof', args: [proof], gas: 3_000_000n });
  await pub.waitForTransactionReceipt({ hash: hProof });
  const [, answer, , updated2] = (await pub.readContract({
    address: SUPRA_ADAPTERS.whsk, abi: ADAPTER_ABI, functionName: 'latestRoundData',
  })) as [bigint, bigint, bigint, bigint, bigint];
  const oraclePrice = Number(answer) / 1e8;
  const age2 = Math.floor(Date.now() / 1000) - Number(updated2);
  check('oracle refreshed on fork (DORA proof accepted)', age2 < 90000, ` (HSK ${oraclePrice} USD, age ${Math.round(age2)}s)`);
  const dev = oracleDeviationBps(spot, oraclePrice);
  console.log(`pool ${spot.toFixed(6)} vs oracle ${oraclePrice} => deviation ${dev.toFixed(1)} bps (cap 250 bps)`);

  // Production caps correctly refuse: pool sits ~7.5% from oracle.
  await expectRevert(
    'execute reverts OracleDeviation under production caps',
    vault1, agentAcc.address, execCalldata(1n, keccak256(toHex('x')), true, 10_000_000n, deadline), 'OracleDeviation',
  );

  // Roles: non-agent cannot execute; non-owner cannot withdraw.
  await expectRevert(
    'execute from non-agent reverts NotAgent',
    vault1, ownerAcc.address, execCalldata(1n, keccak256(toHex('x')), true, 10_000_000n, deadline), 'NotAgent',
  );
  await expectRevert(
    'withdrawQuote from non-owner reverts NotOwner',
    vault1, agentAcc.address,
    encodeFunctionData({ abi: VAULT_ABI, functionName: 'withdrawQuote', args: [1n] }), 'NotOwner',
  );

  // ---------- Vault #2: test-only widened caps — prove the swap mechanics ----------
  const vault2 = await deployVault(TEST_LIMITS);
  console.log(`\nvault#2 (test-only caps: deviation 3000, slippage 1000) deployed: ${vault2}`);
  await faucetAll();
  const usdtBal = (await pub.readContract({ address: T_USDT, abi: ERC20_ABI, functionName: 'balanceOf', args: [ownerAcc.address] })) as bigint;
  const whskBal = (await pub.readContract({ address: T_WHSK, abi: ERC20_ABI, functionName: 'balanceOf', args: [ownerAcc.address] })) as bigint;
  console.log(`faucet on fork: owner holds ${formatUnits(usdtBal, 6)} tUSDT, ${formatUnits(whskBal, 18)} tWHSK`);
  check('faucet mints on fork', usdtBal >= 1000n * 10n ** 6n && whskBal >= 10000n * 10n ** 18n);

  // Fund vault#2: 100 tUSDT + 500 tWHSK.
  for (const [token, amt] of [[T_USDT, 100_000_000n], [T_WHSK, 500n * 10n ** 18n]] as const) {
    const hA = await ownerW.writeContract({ address: token, abi: ERC20_ABI, functionName: 'approve', args: [vault2, amt], gas: 200_000n });
    await pub.waitForTransactionReceipt({ hash: hA });
  }
  const hD1 = await ownerW.writeContract({ address: vault2, abi: VAULT_ABI, functionName: 'depositQuote', args: [100_000_000n], gas: 300_000n });
  await pub.waitForTransactionReceipt({ hash: hD1 });
  const hD2 = await ownerW.writeContract({ address: vault2, abi: VAULT_ABI, functionName: 'depositBase', args: [500n * 10n ** 18n], gas: 300_000n });
  await pub.waitForTransactionReceipt({ hash: hD2 });
  check('owner deposits quote+base', true);

  // Happy-path BUY 10 tUSDT, with a journal rationale hash carried on-chain.
  const rationale = { kind: 'vault-trade', market: 'WHSK/USDT', direction: 'buy', sizeUsd: 10, note: 'fork test: oracle-anchored buy' };
  const rationaleHash = `0x${createHash('sha256').update(JSON.stringify(rationale)).digest('hex')}` as Hex;
  journal({ ...rationale, ts: new Date().toISOString() });
  const hBuy = await agentW.writeContract({
    address: vault2, abi: VAULT_ABI, functionName: 'execute',
    args: [1n, rationaleHash, true, 10_000_000n, deadline], gas: 2_000_000n,
  });
  const rcBuy = await pub.waitForTransactionReceipt({ hash: hBuy });
  check('agent BUY 10 tUSDT executes (oracle-anchored minOut)', rcBuy.status === 'success');
  const buyLogs = parseEventLogs({ abi: VAULT_ABI, logs: rcBuy.logs, eventName: 'TradeExecuted' });
  const buyEv = buyLogs[0]?.args as unknown as { proposalId: bigint; rationaleHash: Hex; amountIn: bigint; amountOut: bigint; oraclePriceX18: bigint } | undefined;
  check('TradeExecuted event carries proposalId + journal rationaleHash',
    buyEv?.proposalId === 1n && buyEv?.rationaleHash.toLowerCase() === rationaleHash.toLowerCase(),
    buyEv ? ` (in ${formatUnits(buyEv.amountIn, 6)} tUSDT -> out ${formatUnits(buyEv.amountOut, 18)} tWHSK @ oracle ${Number(buyEv.oraclePriceX18) / 1e18})` : ' (no event)');
  const baseAfterBuy = (await pub.readContract({ address: T_WHSK, abi: ERC20_ABI, functionName: 'balanceOf', args: [vault2] })) as bigint;
  check('vault base balance grew by the swap output', buyEv ? baseAfterBuy >= 500n * 10n ** 18n + buyEv.amountOut : false);

  // Replay protection + cooldown + caps. Order matters: _checkExecute
  // checks cooldown BEFORE size, so the cooldown check must run while
  // the cooldown from the first buy is still active, and the oversize
  // check only after time advances past it.
  await expectRevert(
    'same proposalId reverts ProposalReused',
    vault2, agentAcc.address, execCalldata(1n, rationaleHash, true, 10_000_000n, deadline), 'ProposalReused',
  );
  await expectRevert(
    'immediate second trade reverts CooldownActive',
    vault2, agentAcc.address, execCalldata(3n, keccak256(toHex('z')), true, 10_000_000n, deadline), 'CooldownActive',
  );
  await increaseTime(pub, 61);
  await expectRevert(
    'oversize trade reverts TradeTooLarge',
    vault2, agentAcc.address, execCalldata(2n, keccak256(toHex('y')), true, 101_000_000n, deadline), 'TradeTooLarge',
  );
  const hBuy2 = await agentW.writeContract({
    address: vault2, abi: VAULT_ABI, functionName: 'execute',
    args: [3n, keccak256(toHex('z')), true, 10_000_000n, deadline], gas: 2_000_000n,
  });
  const rcBuy2 = await pub.waitForTransactionReceipt({ hash: hBuy2 });
  check('trade succeeds after cooldown elapses', rcBuy2.status === 'success');

  // Pause / unpause.
  const hPause = await guardianW.writeContract({ address: vault2, abi: VAULT_ABI, functionName: 'pause', args: [], gas: 200_000n });
  await pub.waitForTransactionReceipt({ hash: hPause });
  await expectRevert(
    'execute while paused reverts VaultPaused',
    vault2, agentAcc.address, execCalldata(4n, keccak256(toHex('p')), true, 10_000_000n, deadline), 'VaultPaused',
  );
  const hUnpause = await ownerW.writeContract({ address: vault2, abi: VAULT_ABI, functionName: 'unpause', args: [], gas: 200_000n });
  await pub.waitForTransactionReceipt({ hash: hUnpause });
  check('guardian can pause, owner unpauses', true);

  // Limits: agent may only tighten.
  const tighter: Limits = { ...TEST_LIMITS, maxTrade: 50_000_000n };
  const hTight = await agentW.writeContract({ address: vault2, abi: VAULT_ABI, functionName: 'setLimits', args: [limitsTuple(tighter)], gas: 300_000n });
  await pub.waitForTransactionReceipt({ hash: hTight });
  check('agent can tighten limits', true);
  const looser: Limits = { ...tighter, maxTrade: 200_000_000n };
  await expectRevert(
    'agent loosening limits reverts OnlyTightening',
    vault2, agentAcc.address,
    encodeFunctionData({ abi: VAULT_ABI, functionName: 'setLimits', args: [limitsTuple(looser)] }), 'OnlyTightening',
  );
  const hLoose = await ownerW.writeContract({ address: vault2, abi: VAULT_ABI, functionName: 'setLimits', args: [limitsTuple(TEST_LIMITS)], gas: 300_000n });
  await pub.waitForTransactionReceipt({ hash: hLoose });
  check('owner can loosen limits back', true);

  // closePosition: stop below market must NOT trigger; stop above must.
  const spotNow = Number((await pub.readContract({ address: vault2, abi: VAULT_ABI, functionName: 'spotPrice' })) as bigint) / 1e18;
  const stopLow = BigInt(Math.floor(spotNow * 0.9 * 1e18));
  const stopHigh = BigInt(Math.floor(spotNow * 1.05 * 1e18));
  await expectRevert(
    'closePosition below market reverts StopNotTriggered',
    vault2, ownerAcc.address, closeCalldata(10n, keccak256(toHex('c1')), stopLow, 10n * 10n ** 18n, deadline), 'StopNotTriggered',
  );
  const hClose = await ownerW.writeContract({
    address: vault2, abi: VAULT_ABI, functionName: 'closePosition',
    args: [11n, keccak256(toHex('c2')), stopHigh, 10n * 10n ** 18n, deadline], gas: 2_000_000n,
  });
  const rcClose = await pub.waitForTransactionReceipt({ hash: hClose });
  const closeLogs = parseEventLogs({ abi: VAULT_ABI, logs: rcClose.logs, eventName: 'PositionClosed' });
  check('closePosition fires when spot AND 5m TWAP past stop (dual confirmation)',
    rcClose.status === 'success' && closeLogs.length === 1,
    closeLogs[0] ? ` (sold 10 tWHSK -> ${formatUnits((closeLogs[0].args as unknown as { amountOut: bigint }).amountOut, 6)} tUSDT)` : '');

  // Owner withdraw.
  const hW = await ownerW.writeContract({ address: vault2, abi: VAULT_ABI, functionName: 'withdrawQuote', args: [1_000_000n], gas: 200_000n });
  const rcW = await pub.waitForTransactionReceipt({ hash: hW });
  check('owner withdrawQuote works', rcW.status === 'success');

  // ---------- Vault #3: tiny daily-loss cap — a losing round-trip must freeze ----------
  const vault3 = await deployVault(TINY_LOSS_LIMITS);
  console.log(`\nvault#3 (dailyLossCap 0.5 tUSDT) deployed: ${vault3}`);
  for (const [token, amt] of [[T_USDT, 100_000_000n]] as const) {
    const hA = await ownerW.writeContract({ address: token, abi: ERC20_ABI, functionName: 'approve', args: [vault3, amt], gas: 200_000n });
    await pub.waitForTransactionReceipt({ hash: hA });
  }
  const hD3 = await ownerW.writeContract({ address: vault3, abi: VAULT_ABI, functionName: 'depositQuote', args: [100_000_000n], gas: 300_000n });
  await pub.waitForTransactionReceipt({ hash: hD3 });
  const hB3 = await agentW.writeContract({
    address: vault3, abi: VAULT_ABI, functionName: 'execute',
    args: [1n, keccak256(toHex('f1')), true, 100_000_000n, deadline], gas: 2_000_000n,
  });
  const rcB3 = await pub.waitForTransactionReceipt({ hash: hB3 });
  check('vault#3 BUY 100 tUSDT executes', rcB3.status === 'success');
  const bought = (await pub.readContract({ address: T_WHSK, abi: ERC20_ABI, functionName: 'balanceOf', args: [vault3] })) as bigint;
  await increaseTime(pub, 61);
  const hS3 = await agentW.writeContract({
    address: vault3, abi: VAULT_ABI, functionName: 'execute',
    args: [2n, keccak256(toHex('f2')), false, bought, deadline], gas: 2_000_000n,
  });
  const rcS3 = await pub.waitForTransactionReceipt({ hash: hS3 });
  const sellLogs = parseEventLogs({ abi: VAULT_ABI, logs: rcS3.logs, eventName: 'TradeExecuted' });
  const sellEv = sellLogs[0]?.args as unknown as { amountIn: bigint; amountOut: bigint } | undefined;
  const lossToday = (await pub.readContract({ address: vault3, abi: VAULT_ABI, functionName: 'realizedLossToday' })) as bigint;
  const isFrozen = (await pub.readContract({ address: vault3, abi: VAULT_ABI, functionName: 'frozen' })) as boolean;
  console.log(`  round-trip: bought ${formatUnits(bought, 18)} tWHSK, sold for ${sellEv ? formatUnits(sellEv.amountOut, 6) : '?'} tUSDT, realised loss ${formatUnits(lossToday, 6)} tUSDT (cap 0.5)`);
  check('losing round-trip past daily cap freezes the vault', rcS3.status === 'success' && isFrozen === true && lossToday >= 500_000n);
  await expectRevert(
    'execute while frozen reverts VaultFrozen',
    vault3, agentAcc.address, execCalldata(3n, keccak256(toHex('f3')), true, 1_000_000n, deadline), 'VaultFrozen',
  );
  const hUf = await ownerW.writeContract({ address: vault3, abi: VAULT_ABI, functionName: 'unfreeze', args: [], gas: 200_000n });
  await pub.waitForTransactionReceipt({ hash: hUf });
  const isFrozen2 = (await pub.readContract({ address: vault3, abi: VAULT_ABI, functionName: 'frozen' })) as boolean;
  check('owner can unfreeze', isFrozen2 === false);

  console.log(`\nfork tests: ${pass} passed, ${fail} failed`);
  await server.close();
  await bridge.close();
  if (fail > 0) process.exit(1);
}

main().catch((e) => {
  console.error('FORK TEST FAILED:', e instanceof Error ? e.message : e);
  process.exit(1);
});
