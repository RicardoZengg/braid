import { fileURLToPath } from 'node:url';
import { nativeFlow } from './native.mjs';

const BRAID_BIN_PATH = fileURLToPath(new URL('../../bin/braid.mjs', import.meta.url));

export function cliCommandPrefix(braidBin = BRAID_BIN_PATH) {
  return `node "${String(braidBin).replaceAll('\\', '/').replaceAll('"', '\\"')}"`;
}

let catalog;
export function sdkCatalog() {
  return (catalog ??= nativeFlow('sdk_catalog', {}, { strict: true }));
}

export function targetId(target) {
  const { targets } = sdkCatalog();
  if (!target) {
    throw new Error(`missing target harness: pass \`--to <${targets.join('|')}>\``);
  }
  const id = String(target).toLowerCase();
  if (targets.includes(id)) return id;
  throw new Error(`unknown target "${target}" (active targets: ${targets.join(', ')})`);
}
