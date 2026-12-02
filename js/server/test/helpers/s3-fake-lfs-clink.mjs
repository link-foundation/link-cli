// A stand-in for the Rust clink as the LFS sidecar of s3-sidecar.js, so the
// JavaScript tests need no Rust build. Run as
// `node s3-fake-lfs-clink.mjs BEHAVIOUR ...sidecar arguments`, where
// BEHAVIOUR is:
//
// - `serve`: serves the arguments with the JavaScript clink, the volume
//   IMAGE as the links `--db IMAGE` with its bytes in `IMAGE.objects`
//   (`memory`: a scratch database with the bytes in RAM);
// - `junk`: prints a line that is not a banner, then waits to be stopped;
// - `exit`: complains on standard error and exits with status 3.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../../src/main.js';

const [behaviour, ...args] = process.argv.slice(2);
const value = (name) => args[args.indexOf(name) + 1];

if (behaviour === 'exit') {
  process.stderr.write('this clink has no lfs feature\n');
  process.exit(3);
} else if (behaviour === 'junk') {
  process.stdout.write('hello from a clink that is not a sidecar\n');
  setInterval(() => {}, 1000);
} else {
  const image = value('--s3-volume');
  const memory = image === 'memory';
  const database = memory ? join(mkdtempSync(join(tmpdir(), 'clink-lfs-')), 'v.links') : image;
  process.exitCode = await main([
    '--db',
    database,
    '--serve',
    value('--serve'),
    '--s3',
    '--s3-blobs',
    memory ? 'memory' : `dir:${image}.objects`,
    '--s3-access-key',
    value('--s3-access-key'),
    '--s3-secret-key',
    value('--s3-secret-key'),
  ]);
}
