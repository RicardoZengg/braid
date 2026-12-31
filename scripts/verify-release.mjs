#!/usr/bin/env node
// 发布前检查 Rust 工作区版本、可选的回退值以及目标版本的路线图验收项。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION_LITERAL = /\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/gu;
const FILES = ['rust/Cargo.toml'];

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
    if (path.normalize(file) === path.normalize('rust/Cargo.toml')) {
      const section = source.split(/^\[workspace\.package\]\s*$/mu)[1]?.split(/^\[/mu)[0];
      const actual = section?.match(/^\s*version\s*=\s*["']([^"']+)["']/mu)?.[1];
      if (actual !== version) errors.push(`${file} workspace version ${actual} != ${version}`);
      continue;
    }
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

export function verifyRoadmap(source, version) {
  const errors = [];
  const target = 'v' + version;
  const stable = target.split('-')[0];
  const waiver = `<!-- release-waiver: ${target} -->`;
  let depth = 0;
  let fence = '';
  for (const [index, line] of source.split(/\r?\n/u).entries()) {
    const delimiter = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence) {
      if (delimiter?.startsWith(fence) && line.trim() === delimiter) fence = '';
      continue;
    }
    if (delimiter) {
      fence = delimiter;
      continue;
    }
    const heading = /^(#{1,6})\s+(\S+)/u.exec(line.trimStart());
    if (heading) {
      const level = heading[1].length;
      if (level <= depth) depth = 0;
      if (heading[2] === target || heading[2] === stable) depth = level;
      continue;
    }
    const item = depth && /^\s*[-*+]\s+\[ \]\s*(.*)$/u.exec(line);
    if (item && !item[1].endsWith(waiver)) {
      errors.push(`docs/ROADMAP.md:${index + 1} ${target} unchecked: ${item[1]}`);
    }
  }
  return errors;
}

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
  const roadmap = fs.readFileSync(path.join(root, 'docs/ROADMAP.md'), 'utf8');
  errors.push(...verifyRoadmap(roadmap, version));
  if (errors.length > 0) {
    for (const error of errors) process.stderr.write(`verify-release: ${error}\n`);
    return 1;
  }
  process.stdout.write(`verify-release: versions match ${version}\n`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  process.exit(main(undefined, args.length > 0 ? args : FILES));
}
