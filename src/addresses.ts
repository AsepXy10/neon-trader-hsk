/**
 * HSKSwap addresses — verified on-chain 2026-11-24 (Day 1).
 * Mainnet: bytecode present + Factory.getPool() + subgraph all agree.
 * Testnet: token + pool addresses read from the testnet subgraph and
 * confirmed by on-chain calls (name/symbol/decimals, pool.factory()).
 * Testnet Router02/QuoterV2: NOT YET VERIFIED (see TODO below) — Day 2.
 */
import { getAddress } from 'viem';

export const MAINNET = {
  chainId: 177,
  factory: getAddress('0x972cA9D1662F5e029cD18327D29026532E84c742'),
  swapRouter02: getAddress('0x2c16f75b95Cf1390c328aB70e2CEE7f4b80bD8F3'),
  quoterV2: getAddress('0x603f70466fDdbE3F238220B9a74FFF419a2BbFDD'),
  nonfungiblePositionManager: getAddress('0xDF0A9b833Db0E4CeEa103A4408f3B68e7FC0cad5'),
  multicall: getAddress('0x7D0CBa43EbDD69ec2CE3B5AeAD3b0FbC796c565B'),
  tickLens: getAddress('0x0BA7274A183d9f91a0387d45853613B2d626A590'),
  v3Migrator: getAddress('0x4DaA3DaD4fe453767C5aeEFf2e2A15b0e85Fe62D'),
  // Universal Router: only a truncated address (0x76D86a…d56918) appears in
  // public sources — UNVERIFIED, not included. Not needed for Track 1.
  tokens: {
    usdt: getAddress('0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029'), // Tether USD, 6d
    weth: getAddress('0xefd4bC9afD210517803f293ABABd701CaeeCdfd0'), // Wrapped Ether, 18d
    wbtc: getAddress('0x6119CA49a79f5825C8B345F8d7aC36B272565b14'), // Wrapped BTC, 8d
    whsk: getAddress('0xB210D2120d57b758EE163cFfb43e73728c471Cf1'), // Wrapped HSK, 18d
    usdcE: getAddress('0x054ed45810DbBAb8B27668922D110669c9D88D0a'), // Bridged USDC, 6d
  },
  pools: {
    usdtWeth3000: getAddress('0xb92b79ed6b370D5cFee2E14B1D0983C258304C16'),
    usdtWbtc3000: getAddress('0xd9EA2cE468957Ba49cCC38C4758Ed6ecD561449A'),
    usdtWhsk3000: getAddress('0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC'),
    usdcEWhsk3000: getAddress('0xB580D654cE892181937Aac80EA165950CB7D0E02'),
  },
  subgraph: 'https://graphnode.hashkeychain.net/subgraphs/name/hskswap',
  // Chainlink feeds (read by the agent only — contracts cannot read them):
  // Only truncated addresses appear in public sources — UNVERIFIED, not
  // included. Day 2 resolves the full feed addresses or uses Supra instead.
} as const;

export const TESTNET = {
  chainId: 133,
  factory: getAddress('0x2dC2c21D1049F786C535bF9d45F999dB5474f3A0'), // from pool.factory()
  // VERIFIED Day 2 (src/verify-testnet.ts, 24 Nov 2026) from Flow's
  // deployments/133.json (AceVikings/horizon-hack-flow, raw GitHub loaded
  // fine after Day 1's transient 503): bytecode present on 133, and
  // router.factory() + router.WETH9() + quoter.factory() all return the
  // factory above; a live quote on the WHSK/USDT pool returned a price.
  swapRouter02: getAddress('0xa6914E66690c6794244B5f66a09eAEbf66254237'),
  quoterV2: getAddress('0x73820d9eE5Bf1BfcD429580320FC7A374E8fa1cC'),
  positionManager: getAddress('0x73dEc6bfa6751509b08480bd97f54b874E3b20e8'), // Flow 133.json; bytecode check in src/scan.ts
  multicall3: getAddress('0xcA11bde05977b3631167028862bE2a173976CA11'), // Flow 133.json (standard Multicall3)
  tokens: {
    // NOTE: testnet "USDT" has 18 decimals (not 6 like mainnet).
    usdt: getAddress('0x98B6173A8B7DFc52ce8bc88f1184a918A1CCaa4F'), // "USDT", 18d (subgraph set)
    whsk: getAddress('0xCA8aAceEC5Db1e91B9Ed3a344bA026c4a2B3ebF6'), // "Wrapped HSK", 18d (subgraph set; also router.WETH9())
    usdc: getAddress('0x93f960a8dab5a541e93e6ddacd54f49a1750de81'), // "USDC", 6d (subgraph set)
  },
  // Flow's OWN test tokens — a DIFFERENT set from the subgraph tokens
  // above (same factory, different token contracts). VERIFIED Day 2:
  // name/symbol/decimals read on-chain. These are the tokens in the
  // seeded, actually-traded pools. Flow's faucet mints them (see README).
  flowTokens: {
    tUsdt: getAddress('0xD57a8171b83E154145f47DcE512786173a9A36ca'), // "Test Tether USD (ATE testnet)", 6d
    tWbtc: getAddress('0x2C7A171A58AE1690Cf1e01e296aB0CF9Dfc04aA2'), // "Test Wrapped BTC (ATE testnet)", 8d
    tWhsk: getAddress('0x198c3EC5530463290e2F16988Bf6B8006F4C6995'), // "Test Wrapped HSK (ATE testnet)", 18d
  },
  pools: {
    usdtWhsk500: getAddress('0xff2b7e501c870980bf5641b4a70d0f9fb0f6f6ab'),
    usdtWhsk10000: getAddress('0xecb84943b34b31a0ead637d073bf6ab891c277fc'),
    usdcWhsk10000: getAddress('0xfa887000c2d191aa5103a847b514ab0037eaea26'),
    // Flow's seeded pools (fee 3000). VERIFIED Day 2: factory() ok,
    // token0/token1/fee match the Flow markets, liquidity present,
    // subgraph indexes them (txCount 27 and 48 — actually traded).
    flowWhskUsdt3000: getAddress('0x840fa6e439F52cEa60dABec8BBB820DE80dDb542'),
    flowWbtcUsdt3000: getAddress('0x9d6A06ae873aD5d34ef13Ac8afE3BA80d1A5eF07'),
  },
  // Supra pull oracle on testnet (from Flow 133.json — NOT yet verified;
  // Day 3 integrates the pull-oracle proof flow).
  supra: {
    pull: getAddress('0x443A0f4Da5d2fdC47de3eeD45Af41d399F0E5702'),
    storage: getAddress('0x6Cd59830AAD978446e6cc7f6cc173aF7656Fb917'),
    proofUrl: 'https://rpc-testnet-dora-2.supra.com/get_proof',
  },
  subgraph: 'https://graphnode-testnet.hashkeychain.net/subgraphs/name/uniswap-v3/hsk-test',
  faucet: 'https://hsk.xyz/faucet', // official; also thirdweb.com/133/faucet — 0.01 tHSK / 24h
} as const;
