import { randomBytes } from 'node:crypto';
import { Readable, Writable } from 'node:stream';

// Use one fixed directory outside public_html. A stale or ambiguous lock is
// never taken over automatically: an operator must inspect it first.
const LOCK_DIR = '/.hsst-production-deploy-lock';
const OWNER_PATH = `${LOCK_DIR}/owner`;

export async function acquireDeploymentLease(client) {
  const owner = randomBytes(32).toString('hex');
  try {
    // FTP MKD is a single server operation, unlike ensureDir's recursive logic.
    await client.send(`MKD ${LOCK_DIR}`);
  } catch {
    throw new Error('Could not acquire the shared production deployment lock; it may already be held or require inspection.');
  }

  try {
    await client.uploadFrom(Readable.from([owner]), OWNER_PATH);
  } catch {
    // The server may have accepted the upload despite a lost response.
    throw new Error('Deployment lock ownership could not be established; the lock requires inspection.');
  }

  let released = false, retained = false;
  async function assertHeld() {
    if (released || client.closed) throw new Error('Production deployment lock is not held.');
    const chunks = [];
    let size = 0;
    try {
      await client.downloadTo(new Writable({ write(chunk, encoding, callback) {
        size += chunk.length;
        if (size > 64) return callback(new Error('Invalid owner marker'));
        chunks.push(Buffer.from(chunk));
        callback();
      } }), OWNER_PATH);
    } catch {
      throw new Error('Production deployment lock ownership could not be verified.');
    }
    if (Buffer.concat(chunks).toString('utf8') !== owner) throw new Error('Production deployment lock ownership changed.');
  }

  return {
    assertHeld,
    retain() { retained = true; },
    async release() {
      if (retained) throw new Error('Production deployment lock retained because recovery needs attention.');
      await assertHeld();
      // If either operation fails, do not try to remove any other owner's lock.
      await client.remove(OWNER_PATH);
      await client.send(`RMD ${LOCK_DIR}`);
      released = true;
    },
  };
}
