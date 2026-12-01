// Read-only mainnet (177) oracle + pool check for Day 6 deploy prep.
import { createPublicClient, http, getAddress } from 'viem';

const client = createPublicClient({
  chain: { id: 177, name: 'HSK Mainnet', nativeCurrency: { name: 'HSK', symbol: 'HSK', decimals: 18 }, rpcUrls: { default: { http: ['https://mainnet.hsk.xyz'] } } },
  transport: http(),
});

const PULL = '0x16f70cAD28dd621b0072B5A8a8c392970E87C3dD';
const STORAGE = '0x58e158c74DF7Ad6396C0dcbadc4878faC9e93d57';

const STORAGE_ABI = [
  { name: 'getSvalue', type: 'function', stateMutability: 'view', inputs: [{ type: 'uint256' }], outputs: [{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }] },
];
const POOL_ABI = [
  { name: 'slot0', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint160', name: 'sqrtPriceX96' }, { type: 'int24', name: 'tick' }, { type: 'uint16' }, { type: 'uint16' }, { type: 'uint16' }, { type: 'uint8' }, { type: 'bool' }] },
  { name: 'token0', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { name: 'token1', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { name: 'fee', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint24' }] },
  { name: 'liquidity', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint128' }] },
];

const nowSec = Math.floor(Date.now() / 1000);
console.log('block:', await client.getBlockNumber());

for (const [name, addr] of [['pull', PULL], ['storage', STORAGE]]) {
  const code = await client.getBytecode({ address: getAddress(addr) });
  console.log(`${name} ${addr} code bytes:`, code ? (code.length - 2) / 2 : 0);
}

for (const pair of [517, 0]) {
  const [round, decimals, time, price] = await client.readContract({ address: getAddress(STORAGE), abi: STORAGE_ABI, functionName: 'getSvalue', args: [BigInt(pair)] });
  const updatedSec = Number(time) / 1000;
  console.log(`pair ${pair}: price ${Number(price) / 10 ** Number(decimals)} USD, decimals ${decimals}, round ${round}, age ${Math.round(nowSec - updatedSec)}s`);
}

for (const [name, pool] of [['USDT/WHSK', '0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC'], ['USDT/WBTC', '0xd9EA2cE468957Ba49cCC38C4758Ed6ecD561449A']]) {
  const [t0, t1, fee, liq, s0] = await Promise.all([
    client.readContract({ address: getAddress(pool), abi: POOL_ABI, functionName: 'token0' }),
    client.readContract({ address: getAddress(pool), abi: POOL_ABI, functionName: 'token1' }),
    client.readContract({ address: getAddress(pool), abi: POOL_ABI, functionName: 'fee' }),
    client.readContract({ address: getAddress(pool), abi: POOL_ABI, functionName: 'liquidity' }),
    client.readContract({ address: getAddress(pool), abi: POOL_ABI, functionName: 'slot0' }),
  ]);
  const sqrt = Number(s0[0]) / 2 ** 96;
  const price = sqrt * sqrt; // token1 per token0 in raw units
  console.log(`${name} ${pool}: token0 ${t0} token1 ${t1} fee ${fee} liq ${liq} tick ${s0[1]} sqrtPriceX96 ${s0[0]} rawPrice ${price}`);
}
