import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Readable, Writable } from 'node:stream';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { Client } from 'basic-ftp';
import sharp from 'sharp';
import { isIP } from 'node:net';
import { digest, safePath, makeManifest, validateManifest } from './release-artifact.mjs';
import { acquireDeploymentLease } from './hostinger-lease.mjs';

const exec = promisify(execFile);
const origin = 'https://www.hinrichsspecialtyservices.com';

// Unlike basic-ftp's default parser, reject every malformed or unknown entry.
export function parseStrictMlsd(raw) {
  if (typeof raw !== 'string') throw new Error('Invalid MLSD directory listing.');
  if (!raw) return [];
  const lines = raw.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines.flatMap(line => {
    if (line.endsWith('\r')) line = line.slice(0, -1);
    const split = line.indexOf(' ');
    if (split <= 0 || /[\x00-\x1f\x7f]/.test(line)) throw new Error('Malformed MLSD directory entry.');
    const packed = line.slice(0, split), name = line.slice(split + 1);
    if (!name || name.includes('/') || name.includes('\\') || !packed.endsWith(';')) throw new Error('Malformed MLSD directory entry.');
    const facts = new Map();
    for (const fact of packed.slice(0, -1).split(';')) {
      const equals = fact.indexOf('=');
      const key = fact.slice(0, equals).toLowerCase(), value = fact.slice(equals + 1);
      if (equals <= 0 || !/^[a-z0-9.-]+$/.test(key) || !value || /[\s;]/.test(value) || facts.has(key)) throw new Error('Malformed MLSD directory facts.');
      facts.set(key, value);
    }
    const type = facts.get('type')?.toLowerCase();
    if ((type === 'cdir' && name === '.') || (type === 'pdir' && name === '..')) return [];
    if (name === '.' || name === '..') throw new Error('Invalid MLSD directory entry.');
    const isFile = type === 'file', isDirectory = type === 'dir';
    const isSymbolicLink = type === 'os.unix=symlink' || Boolean(type?.startsWith('os.unix=slink'));
    if (!isFile && !isDirectory && !isSymbolicLink) throw new Error('Unknown MLSD directory entry type.');
    return [{ name, isFile, isDirectory, isSymbolicLink }];
  });
}
// This account contains an older site copy at FTP /. The domain serves /public_html.
export function webrootClient(client) {
  const resolve = value => value === '/' ? '/public_html' : `/public_html/${safePath(value.replace(/^\//, ''))}`;
  return {
    get closed() { return client.closed; },
    access: options => client.access(options), close: () => client.close(),
    cd: value => client.cd(resolve(value)),
    pwd: async () => { if (await client.pwd() !== '/public_html') throw Error('Unexpected physical FTP destination'); return '/'; },
    ensureDir: value => client.ensureDir(resolve(value)),
    list: value => client.list(resolve(value)),
    listComplete: async value => {
      const oldParser = client.parseList, oldCommands = client.availableListCommands;
      let parsed = false;
      client.parseList = raw => { parsed = true; return parseStrictMlsd(raw); };
      client.availableListCommands = ['MLSD'];
      try {
        const entries = await client.list(resolve(value));
        if (!parsed || client.availableListCommands?.[0] !== 'MLSD') throw new Error('FTP server does not provide a complete MLSD listing.');
        return entries;
      } finally {
        client.parseList = oldParser;
        client.availableListCommands = oldCommands;
      }
    },
    uploadFrom: (local, remote) => client.uploadFrom(local, resolve(remote)),
    downloadTo: (local, remote) => client.downloadTo(local, resolve(remote)),
    rename: (from, to) => client.rename(resolve(from), resolve(to)),
    remove: remote => client.remove(resolve(remote)),
    sendIgnoringError: command => { if (!command.startsWith('SIZE /')) throw Error('Unsupported FTP command'); return client.sendIgnoringError(`SIZE ${resolve(command.slice(5))}`); },
  };
}
export async function httpBytes(name, releaseId = '', directOrigin = false) {
  const url = `${origin}/${safePath(name).split('/').map(encodeURIComponent).join('/')}${releaseId ? `?hsstRelease=${encodeURIComponent(releaseId)}` : ''}`;
  const ip = process.env.HOSTINGER_FTP_CONNECT_IP || '82.29.154.56';
  if (directOrigin && !isIP(ip)) throw Error('Invalid origin IP');
  const routing = directOrigin ? ['--resolve', `www.hinrichsspecialtyservices.com:443:${ip}`] : [];
  const { stdout } = await exec('curl', ['--fail', '--silent', '--show-error', '--location', '--proto', '=https', '--connect-timeout', '15', '--max-time', '60', ...routing, url], { encoding: 'buffer', maxBuffer: 50 * 1024 * 1024 });
  return stdout;
}
export async function equivalentImage(original, delivered) {
  const a = await sharp(original).metadata(), b = await sharp(delivered).metadata();
  if (a.width !== b.width || a.height !== b.height || (a.pages || 1) !== (b.pages || 1)) return false;
  const pixels = bytes => sharp(bytes).rotate().toColourspace('srgb').ensureAlpha().raw().toBuffer();
  const [x, y] = await Promise.all([pixels(original), pixels(delivered)]);
  return x.equals(y);
}
export async function remoteHash(client, remote) {
  const hash = createHash('sha256');
  await client.downloadTo(new Writable({ write(chunk, encoding, next) { hash.update(chunk); next(); } }), remote);
  return hash.digest('hex');
}
export async function verifyLive(root) {
  const manifest = await validateManifest(root);
  const files = Object.entries(manifest.files).filter(([name]) => !name.split('/').some(p => p.startsWith('.')) && !/\.(gz|br)$/.test(name));
  let checked = 0, optimized = 0;
  async function worker() {
    for (let item; (item = files.shift());) {
      const [name, expected] = item;
      const delivered = await httpBytes(name, manifest.releaseId);
      if (digest(delivered) !== expected.sha256) {
        if (!/\.(png|jpe?g|webp|avif)$/i.test(name)) throw new Error(`LIVE HASH MISMATCH: ${name}`);
        const original = await httpBytes(name, manifest.releaseId, true);
        if (digest(original) !== expected.sha256 || !await equivalentImage(original, delivered)) throw new Error(`ORIGIN OR CDN IMAGE MISMATCH: ${name}`);
        optimized++;
      }
      checked++;
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
  const live = JSON.parse((await httpBytes('release-manifest.json', manifest.releaseId)).toString());
  if (live.releaseId !== manifest.releaseId) throw new Error('Live release manifest does not match');
  for (const route of ['crm/login', 'crm/payments', 'crm/invoices', 'crm/clients/example']) {
    if (digest(await httpBytes(route, manifest.releaseId)) !== manifest.files['crm/index.html'].sha256) throw new Error(`CRM refresh route failed: ${route}`);
  }
  console.log(`Live verification passed: ${checked} files (${optimized} CDN-optimized images matched to exact origin hashes) and four CRM refresh routes.`);
}
export async function verifyDestination(client, ftpUser = process.env.HOSTINGER_FTP_USER) {
  if (ftpUser !== 'u855082584.hinrichsspecialtyservices.com') throw new Error('Unverified FTP account');
  await client.cd('/');
  if (await client.pwd() !== '/') throw new Error('FTP account must be jailed to the site webroot');
}

export async function acquireVerifiedDeploymentLease(client, rawClient, ftpUser = process.env.HOSTINGER_FTP_USER) {
  await verifyDestination(client, ftpUser);
  return acquireDeploymentLease(rawClient);
}

export async function preflight(client, { recovery = false, lease } = {}) {
  if (!lease || typeof lease.assertHeld !== 'function') throw new Error('A shared production deployment lease is required.');
  await lease.assertHeld();
  await verifyDestination(client);
  const probe = `/hsst-deploy-probe-${randomUUID()}.txt`, renamed = probe.replace('.txt', '-renamed.txt'), content = Buffer.from(randomUUID());
  let current;
  try {
    await lease.assertHeld();
    await client.uploadFrom(Readable.from(content), probe); current = probe;
    await lease.assertHeld();
    await client.rename(probe, renamed); current = renamed;
    if (await remoteHash(client, renamed) !== digest(content)) throw new Error('FTP rename/read-back failed');
    if (!recovery && digest(await httpBytes(renamed.slice(1))) !== digest(content)) throw new Error('FTP /public_html does not serve the public domain. Refusing upload.');
  } finally { if (current && !client.closed) { await lease.assertHeld(); await client.remove(current); } }
  console.log('Verified FTPS certificate, FTP /public_html destination, upload, rename, and domain read-back.');
}
export async function backupRemote(client, root, { quiet = false, lease } = {}) {
  if (!lease || typeof lease.assertHeld !== 'function') throw new Error('A shared production deployment lease is required.');
  if (typeof client.listComplete !== 'function') throw new Error('A complete FTP directory listing is required.');
  await lease.assertHeld();
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  if ((await fs.readdir(root)).length) throw new Error('Backup directory must be empty.');
  let count = 0;
  async function visit(prefix = '') {
    await lease.assertHeld();
    const entries = await client.listComplete(`/${prefix}`);
    await lease.assertHeld();
    if (!Array.isArray(entries)) throw new Error('Invalid FTP directory listing.');
    const names = new Set();
    for (const item of entries) {
      if (!item || typeof item.name !== 'string' || !item.name || item.name.includes('/') || item.name.includes('\\')) throw new Error('Invalid FTP directory entry.');
      if (['.', '..'].includes(item.name)) continue;
      if (names.has(item.name)) throw new Error('Duplicate FTP directory entry.');
      names.add(item.name);
      if (!prefix && item.name === 'previous-release-manifest.json') throw new Error('The remote snapshot cannot safely preserve its prior manifest.');
      const name = safePath(prefix ? `${prefix}/${item.name}` : item.name);
      if (item.isSymbolicLink !== false || item.isDirectory === item.isFile) throw new Error(`Cannot guarantee complete backup with unknown remote file type: ${name}`);
      const target = path.join(root, name);
      await lease.assertHeld();
      if (item.isDirectory === true && item.isFile === false) { await fs.mkdir(target, { recursive: true }); await visit(name); }
      else if (item.isFile === true && item.isDirectory === false) { await client.downloadTo(target, `/${name}`); await lease.assertHeld(); count++; }
      else throw new Error(`Unknown remote file type: ${name}`);
    }
  }
  await visit();
  await lease.assertHeld();
  const former = path.join(root, 'release-manifest.json');
  try { await fs.rename(former, path.join(root, 'previous-release-manifest.json')); }
  catch (error) { if (error.code === 'ENOENT') throw new Error('The remote original release manifest is missing.'); throw error; }
  try {
    await makeManifest(root, { releaseId: `backup-${Date.now()}`, createdAt: new Date().toISOString(), backup: true, ftpRoot: '/public_html' });
    await validateManifest(root);
    await lease.assertHeld();
  } catch (error) {
    // A snapshot created after ownership loss must not be reusable as a backup.
    await fs.rm(path.join(root, 'release-manifest.json'), { force: true });
    throw error;
  }
  if (!quiet) console.log(`Complete backup: ${count} files at ${root}`);
}
export async function inspectRemoteFile(client, name) {
  safePath(name);
  if (typeof client.listComplete !== 'function') throw new Error('A complete FTP directory listing is required.');
  const status = await client.sendIgnoringError(`SIZE /${name}`);
  if (![213, 550].includes(status.code)) throw new Error(`Cannot inspect remote file: ${name}`);
  const parts = name.split('/');
  let parent = '';
  const lookup = async part => {
    let entries;
    try { entries = await client.listComplete(`/${parent}`); }
    catch { throw new Error(`Cannot list remote directory for: ${name}`); }
    if (!Array.isArray(entries) || entries.some(entry => !entry || typeof entry.name !== 'string')) throw new Error(`Invalid remote directory listing for: ${name}`);
    const matches = entries.filter(entry => entry.name === part);
    if (matches.length > 1) throw new Error(`Ambiguous remote directory listing for: ${name}`);
    return matches[0];
  };
  for (const part of parts.slice(0, -1)) {
    const entry = await lookup(part);
    if (!entry) {
      if (status.code === 213) throw new Error(`Inconsistent remote file status: ${name}`);
      return false;
    }
    if (entry.isDirectory !== true || entry.isFile !== false || entry.isSymbolicLink !== false) throw new Error(`Unsafe remote directory type: ${name}`);
    parent = parent ? `${parent}/${part}` : part;
  }
  const entry = await lookup(parts.at(-1));
  if (entry && (entry.isFile !== true || entry.isDirectory !== false || entry.isSymbolicLink !== false)) throw new Error(`Unsafe remote file type: ${name}`);
  if ((status.code === 213) !== Boolean(entry)) throw new Error(`Inconsistent remote file status: ${name}`);
  return Boolean(entry);
}

async function verifyRemoteDirectory(client, name, lease, { create = false } = {}) {
  safePath(name);
  const parent = path.posix.dirname(name), basename = path.posix.basename(name);
  const entriesForParent = async () => {
    await lease.assertHeld();
    const entries = await client.listComplete(`/${parent === '.' ? '' : parent}`);
    if (!Array.isArray(entries) || entries.some(entry => !entry || typeof entry.name !== 'string')) throw new Error(`Invalid directory listing for: ${name}`);
    const matches = entries.filter(entry => entry.name === basename);
    if (matches.length > 1) throw new Error(`Ambiguous remote directory: ${name}`);
    return matches[0];
  };
  let entry = await entriesForParent();
  if (!entry && create) {
    await lease.assertHeld();
    await client.ensureDir(`/${name}`);
    await client.cd('/');
    entry = await entriesForParent();
  }
  if (!entry || entry.isDirectory !== true || entry.isFile !== false || entry.isSymbolicLink !== false) throw new Error(`Cannot verify restored directory: ${name}`);
}

export async function publishFiles(client, root, { verify = true, introduced = [], lease } = {}) {
  const manifest = await validateManifest(root);
  if (manifest.scope === 'crm-invoice') throw new Error('A CRM overlay cannot use the full-site uploader.');
  if (!lease || typeof lease.assertHeld !== 'function') throw new Error('A shared production deployment lease is required.');
  await lease.assertHeld();
  const stage = `/.hsst-stage-${randomUUID()}`;
  const quarantine = manifest.backup ? `/.hsst-quarantine-${randomUUID()}` : null;
  const rootEntries = await client.listComplete('/');
  if (!Array.isArray(rootEntries) || rootEntries.some(entry => !entry || typeof entry.name !== 'string')) throw new Error('Invalid FTP directory listing.');
  if ([stage, quarantine].filter(Boolean).some(name => rootEntries.some(entry => entry.name === name.slice(1)))) throw new Error('Release staging or quarantine directory already exists.');
  const names = [...Object.keys(manifest.files).filter(name => !(manifest.backup && name === 'previous-release-manifest.json')), 'release-manifest.json'];
  const sourcePath = name => path.join(root, manifest.backup && name === 'release-manifest.json' ? 'previous-release-manifest.json' : name);
  const entries = name => /\.html(?:\.(?:gz|br))?$/.test(name) || name === '.htaccess' || name === 'release-manifest.json';
  const ordered = [...names.filter(n => !entries(n)), ...names.filter(n => entries(n) && n !== 'release-manifest.json'), 'release-manifest.json'];
  const assertNoUnlistedSidecars = async name => {
    if (/\.(gz|br)$/.test(name)) return;
    for (const suffix of ['.gz', '.br']) {
      if (manifest.files[name + suffix]) continue;
      await lease.assertHeld();
      if (await inspectRemoteFile(client, `${name}${suffix}`)) throw new Error(`Unlisted compression sidecar requires review: ${name}${suffix}`);
    }
  };
  for (const name of names) await assertNoUnlistedSidecars(name);
  const directories = new Set();
  const ensure = async remote => { const dir = path.posix.dirname(remote); if (!directories.has(dir)) { await client.ensureDir(dir); await client.cd('/'); directories.add(dir); } };
  for (const name of names) {
    await lease.assertHeld();
    await ensure(`${stage}/${name}`);
    await client.uploadFrom(sourcePath(name), `${stage}/${name}`);
    const expected = name === 'release-manifest.json' ? (manifest.backup ? manifest.files['previous-release-manifest.json'].sha256 : digest(await fs.readFile(sourcePath(name)))) : manifest.files[name].sha256;
    if (await remoteHash(client, `${stage}/${name}`) !== expected) throw new Error(`Staged read-back mismatch: ${name}`);
  }
  console.log(`Staged and verified ${names.length} files. Publishing assets before documents.`);
  for (const name of names) await assertNoUnlistedSidecars(name);
  for (const name of ordered) {
    await lease.assertHeld();
    await assertNoUnlistedSidecars(name);
    await ensure(`/${name}`);
    await client.rename(`${stage}/${name}`, `/${name}`);
    await assertNoUnlistedSidecars(name);
  }
  const quarantined = new Map();
  if (manifest.backup && introduced.length) {
    for (const name of introduced) {
      await lease.assertHeld();
      safePath(name);
      if (manifest.files[name] || name === 'release-manifest.json') continue;
      if (!await inspectRemoteFile(client, name)) continue;
      const originalHash = await remoteHash(client, `/${name}`);
      await ensure(`${quarantine}/${name}`);
      await client.rename(`/${name}`, `${quarantine}/${name}`);
      quarantined.set(`${quarantine.slice(1)}/${name}`, originalHash);
    }
  }
  if (manifest.backup) {
    for (const name of manifest.directories) await verifyRemoteDirectory(client, name, lease, { create: true });
    await verifyRestoredSnapshot(client, manifest, lease, { stage, quarantine, names, quarantined });
  }
  await lease.assertHeld();
  if (verify && manifest.backup) {
    // Full snapshots also contain intentionally forbidden/retired HTTP paths.
    for (const [name, expected] of Object.entries(manifest.files)) {
      if (name === 'previous-release-manifest.json') continue;
      await lease.assertHeld();
      if (await remoteHash(client, `/${name}`) !== expected.sha256) throw new Error(`Restored snapshot mismatch: ${name}`);
    }
    if (await remoteHash(client, '/release-manifest.json') !== manifest.files['previous-release-manifest.json'].sha256) throw new Error('Restored release manifest mismatch.');
    for (const name of manifest.directories) await verifyRemoteDirectory(client, name, lease);
    console.log('Snapshot file bytes and directory inventory verified over FTPS. Ownership, permissions, ACLs, and timestamps are not verified.');
  } else if (verify) await verifyLive(root);
  await lease.assertHeld();
  console.log(`Published ${manifest.releaseId}. Previous assets retained; no deleting mirror used.`);
}

async function privateSnapshot(root) {
  try {
    const manifest = await validateManifest(root);
    if (!manifest.backup || manifest.ftpRoot !== '/public_html') throw new Error('invalid');
    const original = await fs.readFile(path.join(root, 'previous-release-manifest.json'));
    return { manifest, original, release: JSON.parse(original.toString('utf8')) };
  } catch { throw new Error('The private full snapshot is invalid.'); }
}

function sameSnapshot(a, b) {
  const left = Object.keys(a.files).sort(), right = Object.keys(b.files).sort();
  return JSON.stringify(a.directories) === JSON.stringify(b.directories) && JSON.stringify(left) === JSON.stringify(right) && left.every(name => a.files[name].bytes === b.files[name].bytes && a.files[name].sha256 === b.files[name].sha256);
}

async function captureComparableSnapshot(client, lease) {
  await lease.assertHeld();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hsst-overlay-check-'));
  try { await backupRemote(client, root, { quiet: true, lease }); return root; }
  catch (error) {
    await fs.rm(root, { recursive: true, force: true });
    if (error.message === 'The remote snapshot cannot safely preserve its prior manifest.') throw error;
    throw new Error('The private full snapshot could not be captured.');
  }
}

async function verifyRestoredSnapshot(client, frozen, lease, { stage, quarantine, names, quarantined }) {
  const freshRoot = await captureComparableSnapshot(client, lease);
  try {
    const fresh = await privateSnapshot(freshRoot);
    const internalDirs = new Set();
    const recordParents = (base, name) => {
      const root = base.slice(1);
      for (let dir = path.posix.dirname(`${root}/${name}`); dir === root || dir.startsWith(`${root}/`); dir = path.posix.dirname(dir)) internalDirs.add(dir);
    };
    for (const name of names) recordParents(stage, name);
    for (const [name, hash] of quarantined) {
      if (fresh.manifest.files[name]?.sha256 !== hash) throw new Error('Quarantined file changed during restoration.');
      recordParents(quarantine, name.slice(quarantine.length));
    }
    for (const dir of internalDirs) if (!fresh.manifest.directories.includes(dir)) throw new Error('Restore staging or quarantine directory is missing.');
    const comparable = {
      files: Object.fromEntries(Object.entries(fresh.manifest.files).filter(([name]) => !quarantined.has(name))),
      directories: fresh.manifest.directories.filter(name => !internalDirs.has(name)),
    };
    await lease.assertHeld();
    if (!sameSnapshot(frozen, comparable)) throw new Error('Restored production files or directories differ from backup.');
  } finally { await fs.rm(freshRoot, { recursive: true, force: true }); }
}

export async function verifyPreparedBackup(client, backup, lease) {
  if (!lease || typeof lease.assertHeld !== 'function') throw new Error('A shared production deployment lease is required.');
  await lease.assertHeld();
  const frozen = await privateSnapshot(backup);
  const currentRoot = await captureComparableSnapshot(client, lease);
  try {
    const current = await privateSnapshot(currentRoot);
    await lease.assertHeld();
    if (!sameSnapshot(frozen.manifest, current.manifest)) throw new Error('Production changed since the prepared backup was captured.');
  } finally { await fs.rm(currentRoot, { recursive: true, force: true }); }
}

// Deliberately not exposed as a CLI command until a shared, cross-deployer lease is supplied.
export function assertOwnedCrmTargets(frozen, candidate) {
  for (const [name, entry] of Object.entries(candidate.files)) {
    const full = frozen.manifest.files[name];
    if (name.startsWith('crm/') && full && !frozen.release.files?.[name]) throw new Error('Overlay would claim an unmanifested existing CRM asset.');
    if (name.startsWith('crm/') && !/^crm\/index\.html(?:\.(?:gz|br))?$/.test(name) && full && (full.bytes !== entry.bytes || full.sha256 !== entry.sha256)) throw new Error('Overlay would overwrite an existing CRM asset.');
  }
}

export async function publishCrmOverlay(client, root, publicBaseline, fullBaseline, { lease, reconnectVerified, baselineRootHadPreviousManifest, verifyBaseline = verifyLive, verifyAfter = verifyLive } = {}) {
  if (!lease || typeof lease.assertHeld !== 'function' || typeof lease.retain !== 'function' || typeof reconnectVerified !== 'function' || baselineRootHadPreviousManifest !== false) throw new Error('A verified shared deployment lease, reconnect hook, and baseline attestation are required.');
  const { auditCrmOverlay } = await import('./audit-crm-overlay.mjs');
  await lease.assertHeld();
  const audit = await auditCrmOverlay(root, publicBaseline, { verifyBaseline });
  if (audit.failures.length) throw new Error('The CRM overlay failed the release audit.');
  const candidate = await validateManifest(root);
  const candidateManifestBytes = await fs.readFile(path.join(root, 'release-manifest.json'));
  if (JSON.stringify(JSON.parse(candidateManifestBytes.toString('utf8'))) !== JSON.stringify(candidate)) throw new Error('The CRM overlay manifest changed during validation.');
  const frozen = await privateSnapshot(fullBaseline);
  const publicManifest = await fs.readFile(path.join(publicBaseline, 'release-manifest.json'));
  if (frozen.release.releaseId !== candidate.baseRelease || digest(frozen.original) !== digest(publicManifest)) throw new Error('The full and public baselines do not match.');
  for (const [name, entry] of Object.entries(frozen.release.files || {})) {
    const full = frozen.manifest.files[name];
    if (!full || full.bytes !== entry.bytes || full.sha256 !== entry.sha256) throw new Error('The full and public baselines do not match.');
  }
  assertOwnedCrmTargets(frozen, candidate);
  const checks = [];
  const assertNoDrift = async ({ staged = false } = {}) => {
    await lease.assertHeld();
    const freshDir = await captureComparableSnapshot(client, lease);
    checks.push(freshDir);
    const fresh = await privateSnapshot(freshDir);
    const expectedStaged = new Map(), expectedDirectories = new Set();
    if (staged) {
      for (const name of ordered) {
        const stagedName = `${stage.slice(1)}/${name}`;
        expectedStaged.set(stagedName, name === 'release-manifest.json' ? digest(candidateManifestBytes) : candidate.files[name].sha256);
        for (let dir = path.posix.dirname(stagedName); dir === stage.slice(1) || dir.startsWith(`${stage.slice(1)}/`); dir = path.posix.dirname(dir)) expectedDirectories.add(dir);
      }
      for (const [name, hash] of expectedStaged) if (fresh.manifest.files[name]?.sha256 !== hash) throw new Error('Staged CRM files changed after verification.');
      for (const dir of expectedDirectories) if (!fresh.manifest.directories.includes(dir)) throw new Error('Staged CRM directories changed after verification.');
    }
    const comparable = { files: Object.fromEntries(Object.entries(fresh.manifest.files).filter(([name]) => !expectedStaged.has(name))), directories: fresh.manifest.directories.filter(name => !expectedDirectories.has(name)) };
    if (!sameSnapshot(frozen.manifest, comparable)) throw new Error('Production changed since the full baseline was captured.');
  };
  const stage = `/.hsst-stage-${randomUUID()}`;
  const restoreStage = `/.hsst-stage-${randomUUID()}`;
  const quarantine = `/.hsst-quarantine-${randomUUID()}`;
  const made = new Set();
  const ensure = async remote => { const dir = path.posix.dirname(remote); if (!made.has(dir)) { await client.ensureDir(dir); await client.cd('/'); made.add(dir); } };
  const entries = Object.keys(candidate.files).filter(name => name.startsWith('crm/') && (!frozen.manifest.files[name] || frozen.manifest.files[name].sha256 !== candidate.files[name].sha256));
  for (const name of entries.filter(name => !/\.(gz|br)$/.test(name))) {
    for (const ext of ['.gz', '.br']) if (frozen.manifest.files[name + ext] && !candidate.files[name + ext]) throw new Error('An existing CRM compression sidecar would become stale.');
  }
  for (const ext of ['.gz', '.br']) if (frozen.manifest.files['release-manifest.json' + ext]) throw new Error('A release-manifest compression sidecar would become stale.');
  const isEntry = name => /^crm\/index\.html(?:\.(?:gz|br))?$/.test(name);
  const ordered = [...entries.filter(name => !isEntry(name)), ...entries.filter(name => isEntry(name) && name !== 'crm/index.html'), ...entries.filter(name => name === 'crm/index.html'), 'release-manifest.json'];
  const attempted = [];
  try {
    await assertNoDrift();
    await lease.assertHeld();
    const rootEntries = await client.listComplete('/');
    if (!Array.isArray(rootEntries) || rootEntries.some(entry => !entry || typeof entry.name !== 'string')) throw new Error('Invalid FTP directory listing.');
    if (rootEntries.some(entry => entry.name === stage.slice(1))) throw new Error('The staging directory already exists.');
    for (const name of ordered) {
      await lease.assertHeld();
      await ensure(`${stage}/${name}`);
      const expectedHash = name === 'release-manifest.json' ? digest(candidateManifestBytes) : candidate.files[name].sha256;
      if (digest(await fs.readFile(path.join(root, name))) !== expectedHash) throw new Error('The CRM overlay changed during staging.');
      await client.uploadFrom(path.join(root, name), `${stage}/${name}`);
      if (await remoteHash(client, `${stage}/${name}`) !== expectedHash) throw new Error('Staged CRM read-back mismatch.');
    }
    await assertNoDrift({ staged: true });
    for (const name of ordered) {
      await lease.assertHeld();
      await ensure(`/${name}`);
      attempted.push(name);
      await client.rename(`${stage}/${name}`, `/${name}`);
    }
    await lease.assertHeld();
    await verifyAfter(root);
    await lease.assertHeld();
    return { promoted: attempted.length, baseRelease: candidate.baseRelease, releaseId: candidate.releaseId };
  } catch (error) {
    if (attempted.length) {
      try {
        await reconnectVerified(client);
        await lease.assertHeld();
        const original = attempted.filter(name => name !== 'release-manifest.json' && frozen.manifest.files[name]);
        const restoreOrder = [...original.filter(name => name !== 'crm/index.html'), ...original.filter(name => name === 'crm/index.html'), ...(attempted.includes('release-manifest.json') ? ['release-manifest.json'] : [])];
        for (const name of restoreOrder) {
          const source = name === 'release-manifest.json' ? path.join(fullBaseline, 'previous-release-manifest.json') : path.join(fullBaseline, name);
          const expectedHash = name === 'release-manifest.json' ? digest(frozen.original) : frozen.manifest.files[name].sha256;
          if (digest(await fs.readFile(source)) !== expectedHash) throw new Error('The private CRM restore source changed.');
          await ensure(`${restoreStage}/${name}`);
          await client.uploadFrom(source, `${restoreStage}/${name}`);
          if (await remoteHash(client, `${restoreStage}/${name}`) !== expectedHash) throw new Error('CRM restore read-back failed.');
          await lease.assertHeld();
          await client.rename(`${restoreStage}/${name}`, `/${name}`);
        }
        for (const name of attempted.filter(name => name !== 'release-manifest.json' && !frozen.manifest.files[name])) {
          await lease.assertHeld();
          const present = await client.sendIgnoringError(`SIZE /${name}`);
          if (present.code === 550) throw new Error('Cannot prove an attempted CRM asset is absent.');
          if (present.code !== 213) throw new Error('Cannot inspect an attempted CRM asset.');
          await ensure(`${quarantine}/${name}`); await client.rename(`/${name}`, `${quarantine}/${name}`);
        }
        await verifyAfter(publicBaseline);
      } catch { lease.retain(); throw new Error('CRM promotion failed and automatic recovery needs attention.'); }
    }
    throw error;
  } finally {
    await Promise.all(checks.map(dir => fs.rm(dir, { recursive: true, force: true })));
  }
}
export async function retainLeaseOnRecoveryFailure(lease, recover) {
  try { await recover(); }
  catch (error) { lease.retain(); throw error; }
}

async function main() {
  const mode = process.argv[2], root = path.resolve(process.argv[3] || 'dist');
  if (mode === '--verify') return verifyLive(root);
  if (!['--preflight', '--publish', '--rollback', '--backup'].includes(mode)) throw new Error('Use --preflight, --publish, --backup, --verify, or --rollback [artifact directory]');
  if (mode === '--publish' || mode === '--rollback') throw new Error('Full-site publishing and rollback are disabled until target ownership and recovery provenance are verified.');
  for (const key of ['HOSTINGER_FTP_HOST', 'HOSTINGER_FTP_USER', 'HOSTINGER_FTP_PASSWORD']) if (!process.env[key]) throw new Error(`Missing ${key}`);
  if (!/^[a-zA-Z0-9.-]+$/.test(process.env.HOSTINGER_FTP_HOST)) throw new Error('Invalid TLS hostname');
  const options = { host: process.env.HOSTINGER_FTP_CONNECT_IP || process.env.HOSTINGER_FTP_HOST, port: 21, user: process.env.HOSTINGER_FTP_USER, password: process.env.HOSTINGER_FTP_PASSWORD, secure: true, secureOptions: { servername: process.env.HOSTINGER_FTP_HOST, rejectUnauthorized: true, minVersion: 'TLSv1.2' } };
  const rawClient = new Client(30000);
  const client = webrootClient(rawClient);
  const backup = path.resolve(process.env.HSST_BACKUP_DIR || path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'hsst-release-')), 'backup'));
  let backupComplete = false, publishing = false, outgoing, lease;
  try {
    await client.access(options);
    lease = await acquireVerifiedDeploymentLease(client, rawClient);
    await preflight(client, { recovery: mode === '--rollback', lease });
    if (mode === '--preflight') return;
    if (mode !== '--backup') outgoing = await validateManifest(root);
    if (outgoing?.scope === 'crm-invoice') throw new Error('CRM overlays require the separately guarded scoped uploader and a shared deployment lease.');
    if (outgoing?.backup && outgoing.ftpRoot !== '/public_html') throw new Error('Snapshot belongs to a different FTP destination');
    if (process.env.HSST_PREPARED_BACKUP === 'true') {
      const prepared = await validateManifest(backup);
      if (!prepared.backup || prepared.ftpRoot !== '/public_html') throw new Error('Prepared backup is not a complete public_html snapshot');
      await verifyPreparedBackup(client, backup, lease);
      console.log(`Using previously persisted complete backup: ${backup}`);
    } else await backupRemote(client, backup, { lease });
    backupComplete = true;
    if (mode === '--backup') return;
    const current = await validateManifest(backup);
    publishing = true; await publishFiles(client, root, { lease, introduced: mode === '--rollback' ? Object.keys(current.files).filter(name => !outgoing.files[name]) : [] });
  } catch (error) {
    console.error(`Release FAILED: ${error.message}`);
    if (publishing && backupComplete) {
      console.error(`Restoring complete pre-release snapshot from ${backup}`);
      try { await retainLeaseOnRecoveryFailure(lease, async () => { await client.access(options); await lease.assertHeld(); const previous = await validateManifest(backup); await publishFiles(client, backup, { lease, introduced: Object.keys(outgoing.files).filter(name => !previous.files[name]) }); }); }
      catch (restoreError) { console.error(`ROLLBACK NEEDS ATTENTION: ${restoreError.message}. Backup retained: ${backup}`); }
    }
    throw error;
  } finally {
    try { if (lease) await lease.release(); }
    finally { client.close(); }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] !== '--verify') {
    console.error('Full-site publishing and rollback are disabled until target ownership and recovery provenance are verified.');
    process.exitCode = 1;
  } else main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
