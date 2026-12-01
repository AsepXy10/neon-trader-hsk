/**
 * Swap execution module (Day 3): builds SwapRouter02 exactInputSingle
 * calldata and DRY-RUNS it with eth_call from the burner address.
 * Nothing here signs or sends a transaction — the agent has no key.
 *
 * ROUTER INTERFACE (fixed Day 4): HSKSwap's router is Uniswap
 * SwapRouter02 (IV3SwapRouter) — exactInputSingle is a 7-field struct
 * with NO deadline, selector 0x04e45aaf. The old v3-periphery 8-field
 * struct (with deadline, 0x414bf389) does not exist on this router and
 * reverts with empty data (proven by fork trace + live eth_call).
 * Expiry lives in the vault's own `deadline` check, not the router call.
 */
import { createPublicClient, http, encodeFunctionData, keccak256, encodeAbiParameters, type Address, type Hex } from 'viem';
import { hskTestnet, AGENT_ADDRESS } from './chains.js';
import { TESTNET } from './addresses.js';

const ROUTER_ABI = [
  {
    name: 'exactInputSingle', type: 'function', stateMutability: 'payable',
    inputs: [{
      type: 'tuple', name: 'params', components: [
        { type: 'address', name: 'tokenIn' },
        { type: 'address', name: 'tokenOut' },
        { type: 'uint24', name: 'fee' },
        { type: 'address', name: 'recipient' },
        { type: 'uint256', name: 'amountIn' },
        { type: 'uint256', name: 'amountOutMinimum' },
        { type: 'uint160', name: 'sqrtPriceLimitX96' },
      ],
    }],
    outputs: [{ type: 'uint256', name: 'amountOut' }],
  },
] as const;

const ERC20_ABI = [
  { name: 'allowance', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'address' }], outputs: [{ type: 'uint256' }] },
  { name: 'balanceOf', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] },
] as const;

export interface SwapParams {
  tokenIn: Address; tokenOut: Address; fee: number;
  recipient: Address; amountIn: bigint;
  amountOutMinimum: bigint; sqrtPriceLimitX96: bigint;
}

export function buildExactInputSingleCalldata(p: SwapParams): Hex {
  return encodeFunctionData({ abi: ROUTER_ABI, functionName: 'exactInputSingle', args: [{ ...p }] });
}

/**
 * Oracle-anchored amountOutMinimum (DESIGN.md §4): from the oracle price,
 * not the pool — a minAmountOut of 1 (or a pool-derived one) would let a
 * bad price through. oraclePriceQuotePerBase is quote-per-base in human units.
 */
export function oracleMinOut(
  amountIn: bigint, tokenInDec: number, tokenOutDec: number,
  oraclePriceQuotePerBase: number, baseIsTokenIn: boolean, slippageBps = 250,
): bigint {
  const amountInHuman = Number(amountIn) / 10 ** tokenInDec;
  const expectedOutHuman = baseIsTokenIn
    ? amountInHuman * oraclePriceQuotePerBase
    : amountInHuman / oraclePriceQuotePerBase;
  const floored = expectedOutHuman * (1 - slippageBps / 10000);
  return BigInt(Math.floor(floored * 10 ** tokenOutDec));
}

export async function checkAllowance(token: Address, owner: Address, spender: Address): Promise<bigint> {
  const client = createPublicClient({ chain: hskTestnet, transport: http() });
  return client.readContract({ address: token, abi: ERC20_ABI, functionName: 'allowance', args: [owner, spender] });
}

export interface SimResult {
  ok: boolean;
  amountOut?: bigint;
  revertReason?: string;
  calldata: Hex;
  note: string;
}

/** eth_call dry-run of the exact router call from the burner. No tx is sent. */
export async function simulateSwap(p: SwapParams, from: Address = AGENT_ADDRESS as Address): Promise<SimResult> {
  const client = createPublicClient({ chain: hskTestnet, transport: http() });
  const calldata = buildExactInputSingleCalldata(p);
  try {
    const out = await client.call({ account: from, to: TESTNET.swapRouter02, data: calldata });
    if (out.data && out.data !== '0x') {
      return { ok: true, amountOut: BigInt(out.data), calldata, note: 'eth_call returned amountOut' };
    }
    return { ok: true, calldata, note: 'eth_call succeeded with empty returndata' };
  } catch (e) {
    const msg = (e as Error).message ?? String(e);
    return { ok: false, revertReason: msg.slice(0, 300), calldata, note: 'eth_call reverted' };
  }
}

/**
 * Same simulation, but with the ERC20 allowance slot overridden to max
 * (OpenZeppelin ERC20 layout: _allowances is slot 1) so the calldata
 * itself can be validated even before the user approves the router.
 * If the RPC does not support stateOverride, this reports that plainly.
 */
export async function simulateSwapAsIfApproved(p: SwapParams, from: Address = AGENT_ADDRESS as Address): Promise<SimResult> {
  const client = createPublicClient({ chain: hskTestnet, transport: http() });
  const calldata = buildExactInputSingleCalldata(p);
  const inner = keccak256(encodeAbiParameters(
    [{ type: 'address' }, { type: 'uint256' }],
    [from, 1n],
  ));
  const slot = keccak256(encodeAbiParameters(
    [{ type: 'address' }, { type: 'uint256' }],
    [TESTNET.swapRouter02, BigInt(inner)],
  ));
  const maxUint = `0x${'f'.repeat(64)}` as Hex;
  try {
    const out = await client.call({
      account: from,
      to: TESTNET.swapRouter02,
      data: calldata,
      stateOverride: [{ address: p.tokenIn, stateDiff: [{ slot, value: maxUint }] }],
    });
    if (out.data && out.data !== '0x') {
      return { ok: true, amountOut: BigInt(out.data), calldata, note: 'eth_call with allowance override returned amountOut' };
    }
    return { ok: true, calldata, note: 'eth_call with allowance override succeeded with empty returndata' };
  } catch (e) {
    const msg = (e as Error).message ?? String(e);
    return { ok: false, revertReason: msg.slice(0, 300), calldata, note: 'eth_call with allowance override failed' };
  }
}
