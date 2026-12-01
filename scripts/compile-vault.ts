/**
 * Compile contracts/PolicyVault.sol with solc-js (offline, no hardhat).
 * - Standard-JSON input; @uniswap imports resolved from node_modules.
 * - evmVersion "paris": avoids PUSH0 (Shanghai+) in case HSK nodes lag.
 * - Writes contracts/artifacts/PolicyVault.json (abi + bytecode).
 * - Writes contracts/PolicyVault.flattened.sol (single file for Remix)
 *   and verifies the flattened file compiles standalone.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const solc = require('solc') as {
  compile: (input: string) => string;
  version: () => string;
};

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CONTRACT = join(ROOT, 'contracts', 'PolicyVault.sol');
const ARTIFACT_DIR = join(ROOT, 'contracts', 'artifacts');
const FLATTENED = join(ROOT, 'contracts', 'PolicyVault.flattened.sol');

function resolveKey(fromKey: string, spec: string): string {
  if (spec.startsWith('@')) return spec;
  if (spec.startsWith('./') || spec.startsWith('../')) {
    const dir = fromKey.split('/').slice(0, -1).join('/');
    const parts = [...dir.split('/'), ...spec.split('/')];
    const out: string[] = [];
    for (const p of parts) {
      if (p === '.' || p === '') continue;
      if (p === '..') out.pop();
      else out.push(p);
    }
    return out.join('/');
  }
  return spec;
}

const IMPORT_RE = /^\s*import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]\s*;/gm;

/** Only the files actually reachable from PolicyVault.sol — the whole
 *  @uniswap trees contain files pinned to solc 0.7.6 / @openzeppelin
 *  imports that this contract never touches. */
function buildSources(): Record<string, { content: string }> {
  const sources: Record<string, { content: string }> = {};
  const readKey = (key: string): string => {
    if (key.startsWith('@uniswap/')) {
      const parts = key.split('/');
      const pkg = parts.slice(0, 2).join('/'); // @uniswap/v3-core
      return readFileSync(join(ROOT, 'node_modules', pkg, parts.slice(2).join('/')), 'utf8');
    }
    if (key.startsWith('contracts/')) return readFileSync(join(ROOT, key), 'utf8');
    throw new Error(`cannot resolve import ${key}`);
  };
  const visit = (key: string) => {
    if (sources[key]) return;
    const content = readKey(key);
    sources[key] = { content };
    for (const m of content.matchAll(IMPORT_RE)) visit(resolveKey(key, m[1]));
  };
  visit('contracts/PolicyVault.sol');
  return sources;
}

function compile(input: unknown): { abi: unknown; bytecode: string; deployedBytecode: string } {
  const out = JSON.parse(solc.compile(JSON.stringify(input))) as {
    errors?: { severity: string; message: string; formattedMessage?: string }[];
    contracts?: Record<string, Record<string, { abi: unknown; evm: { bytecode: { object: string }; deployedBytecode: { object: string } } }>>;
  };
  const errors = (out.errors ?? []).filter((e) => e.severity === 'error');
  for (const e of out.errors ?? []) {
    if (e.severity === 'warning') console.log('  warn:', (e.formattedMessage ?? e.message).split('\n')[0]);
  }
  if (errors.length) {
    for (const e of errors) console.error(e.formattedMessage ?? e.message);
    throw new Error(`solc failed with ${errors.length} error(s)`);
  }
  const c = out.contracts?.['contracts/PolicyVault.sol']?.['PolicyVault']
    ?? out.contracts?.['PolicyVault.flattened.sol']?.['PolicyVault'];
  if (!c) throw new Error('PolicyVault not found in solc output');
  return { abi: c.abi, bytecode: '0x' + c.evm.bytecode.object, deployedBytecode: '0x' + c.evm.deployedBytecode.object };
}

/** Strip the trailing CBOR metadata hash (ipfs + solc version) so two
 *  builds of identical code from different source layouts compare equal. */
function stripMetadata(bytecode: string): string {
  const marker = 'a264697066735822';
  const i = bytecode.toLowerCase().lastIndexOf(marker);
  return i === -1 ? bytecode : bytecode.slice(0, i);
}
function flatten(sources: Record<string, { content: string }>): string {
  const resolved = new Map<string, string>(); // key -> file content
  const order: string[] = [];
  const visiting = new Set<string>();

  function visit(key: string) {
    if (resolved.has(key)) return;
    if (visiting.has(key)) throw new Error(`import cycle at ${key}`);
    const src = sources[key];
    if (!src) throw new Error(`flatten: cannot resolve import ${key}`);
    visiting.add(key);
    const specs = [...src.content.matchAll(IMPORT_RE)].map((m) => m[1]);
    for (const s of specs) visit(resolveKey(key, s));
    visiting.delete(key);
    resolved.set(key, src.content);
    order.push(key);
  }
  visit('contracts/PolicyVault.sol');

  const chunks: string[] = ['// SPDX-License-Identifier: MIT', 'pragma solidity ^0.8.20;', ''];
  for (const key of order) {
    let body = resolved.get(key)!;
    body = body
      .replace(/^\s*\/\/\s*SPDX-License-Identifier:.*$/gm, '')
      .replace(/^\s*pragma\s+solidity[^;]*;.*$/gm, '')
      .replace(/^\s*pragma\s+experimental\s+ABIEncoderV2\s*;.*$/gm, '')
      .replace(IMPORT_RE, '');
    chunks.push(`// ---- ${key} ----`);
    chunks.push(body.trim());
    chunks.push('');
  }
  return chunks.join('\n');
}

function main() {
  console.log(`solc ${solc.version()}`);
  const sources = buildSources();
  const input = {
    language: 'Solidity',
    sources,
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: 'paris',
      outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object'] } },
    },
  };
  console.log('compiling PolicyVault.sol ...');
  const { abi, bytecode, deployedBytecode } = compile(input);
  mkdirSync(ARTIFACT_DIR, { recursive: true });
  writeFileSync(join(ARTIFACT_DIR, 'PolicyVault.json'), JSON.stringify({ contractName: 'PolicyVault', abi, bytecode, deployedBytecode }, null, 2));
  console.log(`  bytecode: ${bytecode.length / 2 - 1} bytes`);
  console.log(`  deployed: ${deployedBytecode.length / 2 - 1} bytes`);

  console.log('flattening for Remix ...');
  const flat = flatten(sources);
  writeFileSync(FLATTENED, flat);
  console.log('verifying flattened file compiles standalone ...');
  const flatOut = compile({
    language: 'Solidity',
    sources: { 'PolicyVault.flattened.sol': { content: flat } },
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: 'paris',
      outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object'] } },
    },
  });
  if (stripMetadata(flatOut.deployedBytecode) !== stripMetadata(deployedBytecode)) {
    throw new Error('flattened code differs from modular build (excluding metadata hash)!');
  }
  console.log('  flattened OK — code identical to modular build (metadata hash differs, as expected).');
  console.log('done.');
}

main();
