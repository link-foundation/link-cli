#!/usr/bin/env node
// Prints the header and every record of a doublets "united" links file
// (C# UnitedMemoryLinks<T>, Rust doublets unit::Store<T>): 8 header words,
// then one 8-word record per address (source, target, left/right/size as
// source, left/right/size as target).
// Usage: node dump-doublets.mjs FILE [--u64]
import { readFileSync } from 'node:fs';

const [path, ...flags] = process.argv.slice(2);
const wide = flags.includes('--u64');
const bytes = readFileSync(path);
if (bytes.length < 64) {
  console.log(`file ${path}: ${bytes.length} bytes, shorter than a header; not a united file`);
  process.exit(0);
}
const width = wide ? 8 : 4;
const word = (index) =>
  wide ? Number(bytes.readBigUInt64LE(index * width)) : bytes.readUInt32LE(index * width);
const words = Math.floor(bytes.length / width);
const names = [
  'allocated',
  'reserved',
  'free',
  'firstFree',
  'rootAsSource',
  'rootAsTarget',
  'lastFree',
  'reserved8',
];
console.log(`file ${path}: ${bytes.length} bytes, ${words / 8} records of ${width * 8} bytes`);
console.log('header', Object.fromEntries(names.map((name, i) => [name, word(i)])));
for (let address = 1; (address + 1) * 8 <= words; address++) {
  const fields = Array.from({ length: 8 }, (_, i) => word(address * 8 + i));
  if (fields.every((value) => value === 0) && address > word(0)) continue;
  console.log(address, fields.join(' '));
}
