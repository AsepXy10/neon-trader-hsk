import { defineChain, type Chain } from 'viem';

export const hskTestnet: Chain = defineChain({
  id: 133,
  name: 'HSK Chain Testnet',
  nativeCurrency: { name: 'HashKey Token', symbol: 'tHSK', decimals: 18 },
  rpcUrls: { default: { http: ['https://testnet.hsk.xyz'] } },
  blockExplorers: { default: { name: 'HSK Testnet Explorer', url: 'https://testnet-explorer.hskchain.net' } },
  testnet: true,
});

export const hskMainnet: Chain = defineChain({
  id: 177,
  name: 'HSK Chain',
  nativeCurrency: { name: 'HashKey Token', symbol: 'HSK', decimals: 18 },
  rpcUrls: { default: { http: ['https://mainnet.hsk.xyz'] } },
  blockExplorers: { default: { name: 'HSK Explorer', url: 'https://explorer.hskchain.net' } },
  testnet: false,
});

// Burner agent wallet — ADDRESS ONLY. The key is never stored here.
export const AGENT_ADDRESS = '0x27Fd42D8052DFaF83218D36aa61711eB3c6fE8f8' as const;
