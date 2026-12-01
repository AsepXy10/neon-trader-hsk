/** Read-only: burner token balances on HSK testnet (Flow tokens + tHSK). */
import { createPublicClient, http, formatUnits } from 'viem';
import { hskTestnet, AGENT_ADDRESS } from './chains.js';
import { TESTNET } from './addresses.js';

const ERC20_ABI = [
  { name: 'balanceOf', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] },
  { name: 'allowance', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'address' }], outputs: [{ type: 'uint256' }] },
] as const;

async function main() {
  const client = createPublicClient({ chain: hskTestnet, transport: http() });
  const burner = AGENT_ADDRESS as `0x${string}`;
  const tHsk = await client.getBalance({ address: burner });
  console.log(`tHSK: ${formatUnits(tHsk, 18)}`);
  for (const [label, addr, dec] of [
    ['tUSDT', TESTNET.flowTokens.tUsdt, 6],
    ['tWBTC', TESTNET.flowTokens.tWbtc, 8],
    ['tWHSK', TESTNET.flowTokens.tWhsk, 18],
  ] as const) {
    const [bal, allow] = await Promise.all([
      client.readContract({ address: addr, abi: ERC20_ABI, functionName: 'balanceOf', args: [burner] }),
      client.readContract({ address: addr, abi: ERC20_ABI, functionName: 'allowance', args: [burner, TESTNET.swapRouter02] }),
    ]);
    console.log(`${label}: balance ${formatUnits(bal, dec)} | router allowance ${formatUnits(allow, dec)}`);
  }
}
main().catch((e) => { console.error('FAILED:', e.message ?? e); process.exit(1); });
