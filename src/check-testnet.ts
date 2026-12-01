import { createPublicClient, http } from 'viem';
import { hskTestnet, hskMainnet, AGENT_ADDRESS } from './chains.js';

async function main() {
  const testnet = createPublicClient({ chain: hskTestnet, transport: http() });
  const mainnet = createPublicClient({ chain: hskMainnet, transport: http() });

  const [testBlock, testChainId, testBal] = await Promise.all([
    testnet.getBlockNumber(),
    testnet.getChainId(),
    testnet.getBalance({ address: AGENT_ADDRESS }),
  ]);
  console.log('TESTNET chainId:', testChainId, '| latest block:', testBlock.toString());
  console.log('TESTNET burner balance (tHSK):', (Number(testBal) / 1e18).toFixed(6), `(${testBal} wei)`);

  const [mainBlock, mainChainId] = await Promise.all([
    mainnet.getBlockNumber(),
    mainnet.getChainId(),
  ]);
  console.log('MAINNET chainId:', mainChainId, '| latest block:', mainBlock.toString());
}
main().catch((e) => { console.error('CHECK FAILED:', e.message ?? e); process.exit(1); });
