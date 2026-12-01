/**
 * Day 2 — verify the Flow deployments/133.json testnet addresses on-chain.
 * Read-only: no wallet, no signature, no transaction.
 * Checks bytecode + identity calls for router, quoter, tokens, pools,
 * then a live QuoterV2 quote on the WHSK/USDT pool.
 */
import { createPublicClient, http, getAddress } from 'viem';
import { hskTestnet } from './chains.js';

const client = createPublicClient({ chain: hskTestnet, transport: http() });

const ROUTER = getAddress('0xa6914E66690c6794244B5f66a09eAEbf66254237'); // Flow 133.json hskdex.router
const QUOTER = getAddress('0x73820d9eE5Bf1BfcD429580320FC7A374E8fa1cC'); // Flow 133.json hskdex.quoter
const FACTORY = getAddress('0x2dC2c21D1049F786C535bF9d45F999dB5474f3A0');
const WETH9 = getAddress('0xCA8aAceEC5Db1e91B9Ed3a344bA026c4a2B3ebF6'); // = Day 1 WHSK

const TOKENS = {
  tUSDT: getAddress('0xD57a8171b83E154145f47DcE512786173a9A36ca'),
  tWBTC: getAddress('0x2C7A171A58AE1690Cf1e01e296aB0CF9Dfc04aA2'),
  tWHSK: getAddress('0x198c3EC5530463290e2F16988Bf6B8006F4C6995'),
} as const;

const POOLS = {
  wbtcUsdt3000: getAddress('0x9d6A06ae873aD5d34ef13Ac8afE3BA80d1A5eF07'),
  whskUsdt3000: getAddress('0x840fa6e439F52cEa60dABec8BBB820DE80dDb542'),
} as const;

const ROUTER_ABI = [
  { name: 'factory', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { name: 'WETH9', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
] as const;

const QUOTER_ABI = [
  { name: 'factory', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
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

const TOKEN_ABI = [
  { name: 'name', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
  { name: 'symbol', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
  { name: 'decimals', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
] as const;

const POOL_ABI = [
  { name: 'factory', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { name: 'token0', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { name: 'token1', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { name: 'fee', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint24' }] },
  { name: 'liquidity', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint128' }] },
  { name: 'slot0', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint160', name: 'sqrtPriceX96' }, { type: 'int24', name: 'tick' }, { type: 'uint16' }, { type: 'uint16' }, { type: 'uint16' }, { type: 'uint8' }, { type: 'bool' }] },
  { name: 'observe', type: 'function', stateMutability: 'view', inputs: [{ type: 'uint32[]', name: 'secondsAgos' }], outputs: [{ type: 'int56[]', name: 'tickCumulatives' }, { type: 'uint160[]', name: 'secondsPerLiquidityCumulativeX128s' }] },
] as const;

async function main() {
  console.log('--- bytecode ---');
  for (const [label, addr] of [['router', ROUTER], ['quoter', QUOTER], ...Object.entries(TOKENS), ...Object.entries(POOLS)] as const) {
    const code = await client.getBytecode({ address: addr });
    console.log(`${label} ${addr} bytecode: ${code ? `${code.length} hex chars` : 'NONE — EOA/empty'}`);
  }

  console.log('--- router identity ---');
  const [routerFactory, routerWeth9] = await Promise.all([
    client.readContract({ address: ROUTER, abi: ROUTER_ABI, functionName: 'factory' }),
    client.readContract({ address: ROUTER, abi: ROUTER_ABI, functionName: 'WETH9' }),
  ]);
  console.log('router.factory() =', routerFactory, '| expected', FACTORY, '| match:', routerFactory.toLowerCase() === FACTORY.toLowerCase());
  console.log('router.WETH9()   =', routerWeth9, '| expected', WETH9, '| match:', routerWeth9.toLowerCase() === WETH9.toLowerCase());

  console.log('--- quoter identity ---');
  const quoterFactory = await client.readContract({ address: QUOTER, abi: QUOTER_ABI, functionName: 'factory' });
  console.log('quoter.factory() =', quoterFactory, '| expected', FACTORY, '| match:', quoterFactory.toLowerCase() === FACTORY.toLowerCase());

  console.log('--- Flow tokens ---');
  for (const [label, addr] of Object.entries(TOKENS) as [keyof typeof TOKENS, `0x${string}`][]) {
    const [name, symbol, decimals] = await Promise.all([
      client.readContract({ address: addr, abi: TOKEN_ABI, functionName: 'name' }),
      client.readContract({ address: addr, abi: TOKEN_ABI, functionName: 'symbol' }),
      client.readContract({ address: addr, abi: TOKEN_ABI, functionName: 'decimals' }),
    ]);
    console.log(`${label} ${addr}: name="${name}" symbol="${symbol}" decimals=${decimals}`);
  }

  console.log('--- Flow pools ---');
  for (const [label, addr] of Object.entries(POOLS) as [keyof typeof POOLS, `0x${string}`][]) {
    const [factory, token0, token1, fee, liquidity, slot0] = await Promise.all([
      client.readContract({ address: addr, abi: POOL_ABI, functionName: 'factory' }),
      client.readContract({ address: addr, abi: POOL_ABI, functionName: 'token0' }),
      client.readContract({ address: addr, abi: POOL_ABI, functionName: 'token1' }),
      client.readContract({ address: addr, abi: POOL_ABI, functionName: 'fee' }),
      client.readContract({ address: addr, abi: POOL_ABI, functionName: 'liquidity' }),
      client.readContract({ address: addr, abi: POOL_ABI, functionName: 'slot0' }),
    ]);
    console.log(`${label} ${addr}: factory ok=${factory.toLowerCase() === FACTORY.toLowerCase()} token0=${token0} token1=${token1} fee=${fee} liquidity=${liquidity} tick=${slot0[1]} sqrtPriceX96=${slot0[0]}`);
  }

  console.log('--- live quote (WHSK -> tUSDT, 1 tWHSK, fee 3000) ---');
  try {
    const quote = await client.readContract({
      address: QUOTER,
      abi: QUOTER_ABI,
      functionName: 'quoteExactInputSingle',
      args: [{ tokenIn: TOKENS.tWHSK, tokenOut: TOKENS.tUSDT, amountIn: 1_000_000_000_000_000_000n, fee: 3000, sqrtPriceLimitX96: 0n }],
    });
    console.log('quote amountOut (tUSDT, 6d):', quote[0].toString(), '| gasEstimate:', quote[3].toString(), '| ticks crossed:', quote[2]);
    console.log('implied price: 1 tWHSK =', (Number(quote[0]) / 1e6).toFixed(6), 'tUSDT');
  } catch (e) {
    console.log('QUOTE FAILED:', (e as Error).message?.slice(0, 300));
  }
}
main().catch((e) => { console.error('VERIFY FAILED:', e.message ?? e); process.exit(1); });
