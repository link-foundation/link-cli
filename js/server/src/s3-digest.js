// The digests the S3 wire needs: MD5 for ETags and `Content-MD5`, SHA-256
// and HMAC-SHA256 for Signature Version 4 and content addresses, and the
// CRC checksums (`x-amz-checksum-*`) recent AWS SDKs send by default. Port of
// rust/src/object_storage/digest.rs; the hashes come from `node:crypto`, the
// CRCs are computed here (Node.js 20 has none of them).

import { createHash, createHmac } from 'node:crypto';

/** Lowercase hexadecimal of `bytes`. */
export const hex = (bytes) => Buffer.from(bytes).toString('hex');

/** Lowercase hexadecimal MD5 of `bytes`. */
export const md5Hex = (bytes) => createHash('md5').update(bytes).digest('hex');

/** Lowercase hexadecimal SHA-256 of `bytes`. */
export const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** SHA-256 of `bytes`. */
export const sha256 = (bytes) => createHash('sha256').update(bytes).digest();

/** MD5 of `bytes`. */
export const md5 = (bytes) => createHash('md5').update(bytes).digest();

/** HMAC-SHA256 of `message` under `key`. */
export const hmacSha256 = (key, message) => createHmac('sha256', key).update(message).digest();

/** HMAC-SHA1 of `message` under `key` (Signature Version 2). */
export const hmacSha1 = (key, message) => createHmac('sha1', key).update(message).digest();

/** The table of a reflected 32-bit CRC. */
function table32(polynomial) {
  const table = new Uint32Array(256);
  for (let byte = 0; byte < 256; byte++) {
    let crc = byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ polynomial : crc >>> 1;
    table[byte] = crc >>> 0;
  }
  return table;
}

const CRC32 = table32(0xedb88320);
const CRC32C = table32(0x82f63b78);

function crc32With(table, bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = table[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** CRC-32 (ISO-HDLC), the `x-amz-checksum-crc32` algorithm. */
export const crc32 = (bytes) => crc32With(CRC32, bytes);

/** CRC-32C (Castagnoli), the `x-amz-checksum-crc32c` algorithm. */
export const crc32c = (bytes) => crc32With(CRC32C, bytes);

const MASK64 = (1n << 64n) - 1n;
const CRC64 = (() => {
  const table = new Array(256);
  for (let byte = 0n; byte < 256n; byte++) {
    let crc = byte;
    for (let bit = 0; bit < 8; bit++)
      crc = crc & 1n ? (crc >> 1n) ^ 0x9a6c9329ac4bc9b5n : crc >> 1n;
    table[Number(byte)] = crc;
  }
  return table;
})();

/** CRC-64/NVME, the `x-amz-checksum-crc64nvme` algorithm, as a BigInt. */
export function crc64nvme(bytes) {
  let crc = MASK64;
  for (const byte of bytes) crc = CRC64[Number((crc ^ BigInt(byte)) & 0xffn)] ^ (crc >> 8n);
  return crc ^ MASK64;
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Standard padded base64 of `bytes`. */
export const base64 = (bytes) => Buffer.from(bytes).toString('base64');

/** Decodes standard base64, padded or not; `null` when it is not base64. */
export function base64Decode(text) {
  const digits = text.replace(/=+$/, '');
  const out = [];
  let buffer = 0;
  let bits = 0;
  for (const char of digits) {
    const value = BASE64.indexOf(char);
    if (value < 0) return null;
    buffer = ((buffer << 6) | value) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  return Buffer.from(out);
}

function bigEndian32(value) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

function bigEndian64(value) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(value);
  return bytes;
}

/**
 * The value an `x-amz-checksum-<algorithm>` header carries for `bytes`, or
 * `null` for an algorithm this server does not compute.
 */
export function checksum(algorithm, bytes) {
  switch (algorithm.replace(/[A-Z]/g, (letter) => letter.toLowerCase())) {
    case 'crc32':
      return base64(bigEndian32(crc32(bytes)));
    case 'crc32c':
      return base64(bigEndian32(crc32c(bytes)));
    case 'crc64nvme':
      return base64(bigEndian64(crc64nvme(bytes)));
    case 'sha1':
      return base64(createHash('sha1').update(bytes).digest());
    case 'sha256':
      return base64(sha256(bytes));
    default:
      return null;
  }
}
