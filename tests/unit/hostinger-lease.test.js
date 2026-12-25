// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { acquireDeploymentLease } from '../../scripts/hostinger-lease.mjs';
import { retainLeaseOnRecoveryFailure } from '../../scripts/hostinger-release.mjs';

class MemoryLockServer {
  directory = false;
  marker;
  failUpload = false;
  failRemoveDirectory = false;

  client() {
    const server = this;
    return {
      closed: false,
      async send(command) {
        if (command.startsWith('MKD ')) {
          if (server.directory) throw new Error('Directory already exists');
          server.directory = true;
        } else if (command.startsWith('RMD ')) {
          if (server.failRemoveDirectory || !server.directory || server.marker) throw new Error('Directory cannot be removed');
          server.directory = false;
        } else throw new Error('Unexpected command');
      },
      async uploadFrom(source) {
        if (server.failUpload) throw new Error('Transfer failed');
        const chunks = [];
        for await (const chunk of source) chunks.push(Buffer.from(chunk));
        server.marker = Buffer.concat(chunks);
      },
      async downloadTo(destination) {
        if (!server.directory || !server.marker) throw new Error('Missing owner');
        destination.end(server.marker);
      },
      async remove() { server.marker = undefined; },
    };
  }
}

describe('shared production deployment lease', () => {
  it('allows one holder and releases it only after verifying ownership', async () => {
    const server = new MemoryLockServer();
    const first = await acquireDeploymentLease(server.client());
    await expect(acquireDeploymentLease(server.client())).rejects.toThrow('Could not acquire');
    await first.assertHeld();
    await first.release();
    await expect(first.assertHeld()).rejects.toThrow('not held');
    const second = await acquireDeploymentLease(server.client());
    await second.release();
  });

  it('fails closed after disconnect, ownership replacement, or an incomplete acquisition', async () => {
    const server = new MemoryLockServer();
    const client = server.client();
    const lease = await acquireDeploymentLease(client);
    client.closed = true;
    await expect(lease.assertHeld()).rejects.toThrow('not held');
    client.closed = false;
    await lease.assertHeld();
    server.marker = Buffer.from('different owner');
    await expect(lease.release()).rejects.toThrow('ownership changed');
    expect(server.directory).toBe(true);
    await expect(acquireDeploymentLease(server.client())).rejects.toThrow('Could not acquire');

    const failed = new MemoryLockServer();
    failed.failUpload = true;
    await expect(acquireDeploymentLease(failed.client())).rejects.toThrow('requires inspection');
    expect(failed.directory).toBe(true);
    await expect(acquireDeploymentLease(failed.client())).rejects.toThrow('Could not acquire');
  });

  it('leaves an ambiguous failed release locked for inspection', async () => {
    const server = new MemoryLockServer();
    const lease = await acquireDeploymentLease(server.client());
    server.failRemoveDirectory = true;
    await expect(lease.release()).rejects.toThrow('Directory cannot be removed');
    expect(server.directory).toBe(true);
    await expect(acquireDeploymentLease(server.client())).rejects.toThrow('Could not acquire');
  });

  it('prevents releasing the shared lock after recovery fails', async () => {
    const server = new MemoryLockServer();
    const lease = await acquireDeploymentLease(server.client());
    await expect(retainLeaseOnRecoveryFailure(lease, async () => { throw new Error('rollback failed'); })).rejects.toThrow('rollback failed');
    await expect(lease.release()).rejects.toThrow('lock retained');
    expect(server.directory).toBe(true);
    await expect(acquireDeploymentLease(server.client())).rejects.toThrow('Could not acquire');
  });
});
