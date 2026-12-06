#!/usr/bin/env node
// Release gate: every hardcoded version fallback must track package.json.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION_LITERAL = /\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/gu;

/** Prerelease builds may keep the stable `x.y.z` fallback instead of the full tag. */
export function literalMatchesVersion(literal, version) {
  return literal === version || (version.includes('-') && literal === version.split('-')[0]);
}

export function findVersionLiterals(source) {
  return String(source).match(VERSION_LITERAL) || [];
}

/** files: [{ path, source }] → list of human-readable errors (empty means pass). */
export function verifyVersionLiterals(files, version) {
  const errors = [];
  for (const { path: file, source } of files) {
    const literals = findVersionLiterals(source);
    if (literals.length === 0) errors.push(`${file} has no version fallback literal`);
    for (const literal of literals) {
      if (!literalMatchesVersion(literal, version)) {
        errors.push(`${file} fallback literal ${literal} != ${version}`);
      }
    }
  }
  return errors;
}

const FILES = ['src/mcp/braid-mcp.mjs', 'src/update-check.mjs'];

function main(
  root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
  fileList = FILES
) {
  const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  const files = fileList.map((file) => ({
    path: file,
    source: fs.readFileSync(path.join(root, file), 'utf8'),
  }));
  const errors = verifyVersionLiterals(files, version);
  if (errors.length > 0) {
    for (const error of errors) process.stderr.write(`verify-release: ${error}\n`);
    return 1;
  }
  process.stdout.write(`verify-release: fallback literals match ${version}\n`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  process.exit(main(undefined, args.length > 0 ? args : FILES));
}
