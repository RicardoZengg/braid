import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nativeBinaryFileName, resolveNativeBraidBin } from '../../src/native-bin.mjs';

const HELPERS_DIR = path.dirname(fileURLToPath(import.meta.url));

export const TESTS_DIR = path.resolve(HELPERS_DIR, '..');
export const ROOT_DIR = path.resolve(TESTS_DIR, '..');
export const SRC_DIR = path.join(ROOT_DIR, 'src');
export const BRAID_BIN = path.join(ROOT_DIR, 'bin', 'braid.mjs');
export const MCP_ARGS = [BRAID_BIN, 'mcp'];

export function nativeBraidBin() {
  const bin = resolveNativeBraidBin();
  if (!bin) {
    throw new Error(
      `Cannot find the native braid binary (${nativeBinaryFileName()}); set BRAID_BIN_NATIVE.`
    );
  }
  return bin;
}

export function mcpServerCommand() {
  const bin = resolveNativeBraidBin() || BRAID_BIN;
  if (bin.endsWith('.mjs')) return { command: process.execPath, args: [bin, 'mcp'] };
  return { command: bin, args: ['mcp'] };
}

export const FAKE_FILES = {
  agy: path.join(TESTS_DIR, 'fakes', 'fake-agy.mjs'),
  codex: path.join(TESTS_DIR, 'fakes', 'fake-codex.mjs'),
  claude: path.join(TESTS_DIR, 'fakes', 'fake-claude.mjs'),
  dsh: path.join(TESTS_DIR, 'fakes', 'fake-dsh.mjs'),
  grok: path.join(TESTS_DIR, 'fakes', 'fake-grok.mjs'),
};
