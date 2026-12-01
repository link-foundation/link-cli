// The LFS sidecar (issue #216, features-spec.md section 6): until links-fs
// has JavaScript bindings (link-foundation/lfs#5), the JavaScript clink
// serves an LFS image (`--s3-volume IMAGE`, `--s3-blobs lfs:IMAGE` and
// `lfs:` erasure shards) through the Rust clink, started as a child process
// on a loopback port with random keys and stopped with the server.

import { spawn as spawnProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { S3ClientStore } from './s3-client.js';
import { Credentials } from './s3-sigv4.js';

/** The environment variable that names the Rust clink of the sidecar. */
export const LFS_CLINK = 'CLINK_LFS_CLINK';

const BANNER = /^clink S3 server listening on (\S+)/;

/** The Rust clink to run: `--s3-lfs-clink`, else `CLINK_LFS_CLINK`; `what` needs it. */
export function lfsClink(option, env, what) {
  const path = option ?? env[LFS_CLINK] ?? '';
  if (path !== '') return path;
  throw new Error(
    `${what} needs the Rust clink as a sidecar until links-fs has JavaScript bindings: ` +
      `give its path with --s3-lfs-clink PATH or ${LFS_CLINK}.`,
  );
}

/**
 * The arguments of a sidecar serving `volume`: `{ image, size, minPartSize }`,
 * where a new image is `size` bytes and `size` and `minPartSize` may be `null`.
 */
export function sidecarArgs({ image, size = null, minPartSize = null }, credentials) {
  const sized = size === null ? [] : ['--s3-volume-size', String(size)];
  const parts = minPartSize === null ? [] : ['--s3-min-part-size', String(minPartSize)];
  return [
    '--serve',
    '127.0.0.1:0',
    '--s3',
    '--s3-volume',
    image,
    ...sized,
    ...parts,
    '--s3-access-key',
    credentials.accessKey,
    '--s3-secret-key',
    credentials.secretKey,
  ];
}

/** The address of a banner line, `null` when the line is not the banner. */
export const bannerAddress = (line) => BANNER.exec(line)?.[1] ?? null;

/** A running sidecar: its endpoint, a client of it and `stop()`. */
export class Sidecar {
  #child;
  #exited;
  #endpoint;
  #credentials;

  constructor(child, exited, endpoint, credentials) {
    this.#child = child;
    this.#exited = exited;
    this.#endpoint = endpoint;
    this.#credentials = credentials;
  }

  endpoint() {
    return this.#endpoint;
  }

  /**
   * A client of the sidecar (in its default region, `us-east-1`); it sends
   * `x-clink-replicated`, as every client a server makes.
   */
  client() {
    return new S3ClientStore(this.#endpoint, this.#credentials, 'us-east-1', { replicated: true });
  }

  /** Stops the sidecar as Ctrl+C would (it saves its image) and waits for it. */
  async stop() {
    if (this.#child.exitCode === null && this.#child.signalCode === null) {
      this.#child.kill('SIGINT');
    }
    await this.#exited;
  }

  /**
   * Starts `clink` serving `volume` (as `sidecarArgs` takes it); resolves
   * once its banner is out.
   * `io.stderr` takes what the sidecar writes to standard error, `io.spawn`
   * stands for `child_process.spawn`.
   */
  static start(clink, volume, io = {}) {
    const credentials = new Credentials(
      `lfs-${randomBytes(8).toString('hex')}`,
      randomBytes(24).toString('hex'),
    );
    const spawn = io.spawn ?? spawnProcess;
    const stderr = io.stderr ?? process.stderr;
    const child = spawn(clink, sidecarArgs(volume, credentials), {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const exited = new Promise((resolve) => child.once('close', resolve));
    child.stderr.on('data', (chunk) => stderr.write(chunk));
    return new Promise((resolve, reject) => {
      let text = '';
      const fail = (why) => reject(new Error(`The LFS sidecar ${clink} ${why}.`));
      child.once('error', (error) => fail(`could not start: ${error.message}`));
      child.once('exit', (code, signal) => fail(`exited (${signal ?? code}) before it listened`));
      child.stdout.on('data', (chunk) => {
        text += chunk.toString('utf8');
        const end = text.indexOf('\n');
        if (end < 0) return;
        child.stdout.removeAllListeners('data');
        child.stdout.resume();
        const address = bannerAddress(text.slice(0, end));
        if (address === null) {
          child.kill('SIGINT');
          fail(`printed '${text.slice(0, end)}' instead of its banner`);
          return;
        }
        child.removeAllListeners('exit');
        resolve(new Sidecar(child, exited, `http://${address}`, credentials));
      });
    });
  }
}
