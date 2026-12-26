// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import sharp from 'sharp';
import { makeManifest, safePath, validateManifest } from '../../scripts/release-artifact.mjs';
import { publishFiles, publishCrmOverlay, backupRemote, verifyPreparedBackup, acquireVerifiedDeploymentLease, inspectRemoteFile, parseStrictMlsd, assertOwnedCrmTargets, webrootClient, equivalentImage } from '../../scripts/hostinger-release.mjs';
import { PUBLIC_PAGES, SITE_ORIGIN, renderSitemap } from '../../src/scripts/site-pages.js';
import { renderPublicPage } from '../../src/components/public-pages-plugin.js';

const temporary = [];
const heldLease = { assertHeld: async () => {} };
async function artifact(version) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hsst-release-test-')); temporary.push(root);
  await fs.mkdir(path.join(root, 'crm'));
  await fs.mkdir(path.join(root, 'assets'));
  for (const name of ['index.html', 'portfolio.html', 'crm/index.html', '.htaccess', `assets/${version}.css`]) await fs.writeFile(path.join(root, name), `${version}:${name}`);
  await makeManifest(root, { releaseId: version });
  return root;
}
class MemoryFTP {
  availableListCommands = ['MLSD'];
  files = new Map(); renames = []; uploads = 0; failUpload = Infinity; failRename = Infinity;
  directories = new Set();
  async ensureDir(name) {
    const parts = name.split('/').filter(Boolean);
    for (let i = 1; i <= parts.length; i++) this.directories.add('/' + parts.slice(0, i).join('/'));
  }
  async cd() {}
  async uploadFrom(local, remote) { if (++this.uploads === this.failUpload) throw Error('Rehearsed transfer failure'); this.files.set(remote, await fs.readFile(local)); }
  async downloadTo(output, remote) { const bytes = this.files.get(remote); if (!bytes) throw Error(`Missing ${remote}`); if (typeof output === 'string') await fs.writeFile(output, bytes); else { output.write(bytes); output.end(); } }
  async rename(from, to) { if (this.renames.length === this.failRename) { this.failRename = Infinity; throw Error('Rehearsed rename failure'); } this.renames.push(to); this.files.set(to, this.files.get(from)); this.files.delete(from); }
  async sendIgnoringError(command) { return { code: this.files.has(command.slice(5)) ? 213 : 550 }; }
  async remove(remote) { this.files.delete(remote); }
  async listComplete(prefix) { return this.list(prefix); }
  async list(prefix) {
    const base = prefix.endsWith('/') ? prefix : `${prefix}/`, rows = new Map();
    for (const key of this.directories) { if (!key.startsWith(base)) continue; const rest = key.slice(base.length), name = rest.split('/')[0]; if (name) rows.set(name, { name, isFile: false, isDirectory: true, isSymbolicLink: false }); }
    for (const key of this.files.keys()) { if (!key.startsWith(base)) continue; const rest = key.slice(base.length), name = rest.split('/')[0]; rows.set(name, { name, isFile: !rest.includes('/'), isDirectory: rest.includes('/'), isSymbolicLink: false }); }
    if (this.failMlsd) throw new Error('MLSD unavailable');
    if (typeof this.parseList === 'function') return this.parseList([...rows.values()].map(entry => `type=${entry.isDirectory ? 'dir' : 'file'}; ${entry.name}\r\n`).join(''));
    return [...rows.values()];
  }
}

async function overlayFixture() {
  const baseline = await fs.mkdtemp(path.join(os.tmpdir(), 'hsst-overlay-test-')); temporary.push(baseline);
  await fs.mkdir(path.join(baseline, 'images')); await fs.mkdir(path.join(baseline, 'crm/assets'), { recursive: true });
  for (const page of PUBLIC_PAGES) await fs.writeFile(path.join(baseline, page.file), renderPublicPage(`<!doctype html><html><head><title>${page.label}</title><meta name="description" content="Fixture"><meta name="robots" content="${page.indexable === false ? 'noindex' : 'index'}, follow"><link rel="canonical" href="${SITE_ORIGIN}${page.canonical || `/${page.file}`}"></head><body><!-- public-header --><main id="main-content"><h1>${page.label}</h1></main><!-- public-footer --></body></html>`, page.file));
  for (const name of ['favicon.svg', 'favicon.ico', 'apple-touch-icon.png', 'images/hsst-logo-96.webp', '.htaccess']) await fs.writeFile(path.join(baseline, name), 'fixture');
  await fs.writeFile(path.join(baseline, 'robots.txt'), `Sitemap: ${SITE_ORIGIN}/sitemap.xml\n`);
  await fs.writeFile(path.join(baseline, 'sitemap.xml'), renderSitemap());
  await fs.writeFile(path.join(baseline, 'contact.html.gz'), gzipSync(await fs.readFile(path.join(baseline, 'contact.html'))));
  await fs.writeFile(path.join(baseline, 'crm/index.html'), '<html><head><meta name="robots" content="noindex"></head><body><script src="/crm/assets/old.js"></script></body></html>');
  await fs.writeFile(path.join(baseline, 'crm/index.html.gz'), gzipSync(await fs.readFile(path.join(baseline, 'crm/index.html'))));
  await fs.writeFile(path.join(baseline, 'crm/index.html.br'), brotliCompressSync(await fs.readFile(path.join(baseline, 'crm/index.html'))));
  await fs.writeFile(path.join(baseline, 'crm/assets/old.js'), '// old');
  const initial = await makeManifest(baseline, { releaseId: 'live' });
  const ftp = new MemoryFTP();
  for (const name of [...Object.keys(initial.files), 'release-manifest.json']) ftp.files.set(`/${name}`, await fs.readFile(path.join(baseline, name)));
  ftp.files.set('/private-not-in-public-manifest', Buffer.from('private'));
  ftp.files.set('/index.html.gz', Buffer.from('unlisted-sidecar'));
  ftp.files.set('/.hsst-stage-unrelated/root.txt', Buffer.from('existing root'));
  ftp.files.set('/private/.hsst-probe-personal/nested.txt', Buffer.from('existing nested'));
  const full = await fs.mkdtemp(path.join(os.tmpdir(), 'hsst-overlay-full-')); temporary.push(full);
  await backupRemote(ftp, full, { quiet: true, lease: heldLease });
  const candidate = await fs.mkdtemp(path.join(os.tmpdir(), 'hsst-overlay-next-')); temporary.push(candidate);
  await fs.cp(baseline, candidate, { recursive: true });
  await fs.writeFile(path.join(candidate, 'crm/assets/new.js'), '// new');
  await fs.writeFile(path.join(candidate, 'crm/index.html'), '<html><head><meta name="robots" content="noindex"></head><body><script src="/crm/assets/new.js"></script></body></html>');
  await fs.writeFile(path.join(candidate, 'crm/index.html.gz'), gzipSync(await fs.readFile(path.join(candidate, 'crm/index.html'))));
  await fs.writeFile(path.join(candidate, 'crm/index.html.br'), brotliCompressSync(await fs.readFile(path.join(candidate, 'crm/index.html'))));
  await makeManifest(candidate, { releaseId: 'next', scope: 'crm-invoice', baseRelease: 'live' });
  const options = { lease: { retained: false, assertHeld: async () => {}, retain() { this.retained = true; } }, reconnectVerified: async () => {}, baselineRootHadPreviousManifest: false, verifyBaseline: async () => {}, verifyAfter: async () => {} };
  return { ftp, baseline, candidate, full, options };
}
afterEach(async () => { for (const root of temporary.splice(0)) await fs.rm(root, { recursive: true, force: true }); });
describe('recoverable Hostinger releases', () => {
  it.each(['--publish', '--rollback'])('disables unsafe full-site %s before credentials or network access', mode => {
    const result = spawnSync(process.execPath, ['scripts/hostinger-release.mjs', mode], { encoding: 'utf8', timeout: 15000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('disabled until target ownership and recovery provenance are verified');
  });

  it.each(['crm/index.html.gz', 'crm/index.html.br'])('rejects claiming an unmanifested index sidecar: %s', name => {
    const prior = { manifest: { files: { [name]: { bytes: 1, sha256: 'old' } } }, release: { files: {} } };
    const candidate = { files: { [name]: { bytes: 2, sha256: 'new' } } };
    expect(() => assertOwnedCrmTargets(prior, candidate)).toThrow('unmanifested existing CRM asset');
  });
  it('parses every MLSD entry strictly, including names that look like metadata', () => {
    const entries = parseStrictMlsd('type=cdir; .\r\ntype=pdir; ..\r\ntype=file; total-private\r\ntype=dir; nested folder\r\n');
    expect(entries.map(entry => entry.name)).toEqual(['total-private', 'nested folder']);
    expect(entries[0].isFile).toBe(true);
    expect(entries[1].isDirectory).toBe(true);
    for (const raw of [
      'type=file; first\r\nmalformed entry\r\ntype=file; last\r\n',
      'type=file; first\r\nsize=3; missing-type\r\n',
      'type=file;type=dir; duplicate\r\n',
      'type=unknown; mystery\r\n',
      'type=file; ../unsafe\r\n',
    ]) expect(() => parseStrictMlsd(raw)).toThrow();
  });

  it('rejects malformed entries even when a valid MLSD entry follows them', async () => {
    const raw = new MemoryFTP();
    raw.list = async () => raw.parseList('type=file; good\r\ninvalid entry\r\ntype=file; last\r\n');
    await expect(webrootClient(raw).listComplete('/')).rejects.toThrow('Malformed MLSD');
    expect(raw.parseList).toBeUndefined();
    expect(raw.availableListCommands).toEqual(['MLSD']);
  });
  it('backs up hidden and unmanifested files using complete recursive listings', async () => {
    const ftp = new MemoryFTP();
    ftp.files.set('/.htaccess', Buffer.from('hidden root'));
    ftp.files.set('/private/.unmanifested', Buffer.from('hidden nested'));
    ftp.files.set('/.hsst-stage-unrelated/root.txt', Buffer.from('unrelated root directory'));
    ftp.files.set('/private/.hsst-probe-personal/nested.txt', Buffer.from('unrelated nested directory'));
    for (const name of ['index.html', 'portfolio.html', 'crm/index.html']) ftp.files.set('/' + name, Buffer.from('fixture'));
    ftp.files.set('/release-manifest.json', Buffer.from('{"releaseId":"fixture"}'));
    const backup = await fs.mkdtemp(path.join(os.tmpdir(), 'hsst-release-test-')); temporary.push(backup);
    await backupRemote(ftp, backup, { quiet: true, lease: heldLease });
    expect(await fs.readFile(path.join(backup, '.htaccess'), 'utf8')).toBe('hidden root');
    expect(await fs.readFile(path.join(backup, 'private/.unmanifested'), 'utf8')).toBe('hidden nested');
    expect(await fs.readFile(path.join(backup, '.hsst-stage-unrelated/root.txt'), 'utf8')).toBe('unrelated root directory');
    expect(await fs.readFile(path.join(backup, 'private/.hsst-probe-personal/nested.txt'), 'utf8')).toBe('unrelated nested directory');
    expect((await validateManifest(backup)).files['private/.unmanifested']).toBeDefined();
  });

  it('rejects incomplete or denied backup listings before claiming a complete snapshot', async () => {
    const raw = new MemoryFTP();
    raw.failMlsd = true;
    const first = await fs.mkdtemp(path.join(os.tmpdir(), 'hsst-release-test-')); temporary.push(first);
    await expect(backupRemote(webrootClient(raw), first, { quiet: true, lease: heldLease })).rejects.toThrow('MLSD unavailable');
    await expect(fs.access(path.join(first, 'release-manifest.json'))).rejects.toThrow();
    const ftp = new MemoryFTP();
    ftp.files.set('/private/file', Buffer.from('data'));
    const list = ftp.listComplete.bind(ftp);
    ftp.listComplete = async dir => { if (dir === '/private') throw new Error('listing denied'); return list(dir); };
    const second = await fs.mkdtemp(path.join(os.tmpdir(), 'hsst-release-test-')); temporary.push(second);
    await expect(backupRemote(ftp, second, { quiet: true, lease: heldLease })).rejects.toThrow('listing denied');
    await expect(fs.access(path.join(second, 'release-manifest.json'))).rejects.toThrow();
  });

  it('stops a backup when ownership is lost during a file download', async () => {
    const ftp = new MemoryFTP();
    ftp.files.set('/data.txt', Buffer.from('data'));
    let held = true;
    const lease = { assertHeld: async () => { if (!held) throw new Error('lease lost'); } };
    const download = ftp.downloadTo.bind(ftp);
    ftp.downloadTo = async (...args) => { await download(...args); held = false; };
    const backup = await fs.mkdtemp(path.join(os.tmpdir(), 'hsst-release-test-')); temporary.push(backup);
    await expect(backupRemote(ftp, backup, { quiet: true, lease })).rejects.toThrow('lease lost');
    await expect(fs.access(path.join(backup, 'release-manifest.json'))).rejects.toThrow();
  });

  it('removes the generated backup manifest if lease ownership is lost during final verification', async () => {
    const ftp = new MemoryFTP();
    for (const name of ['index.html', 'portfolio.html', 'crm/index.html', '.htaccess']) ftp.files.set('/' + name, Buffer.from('fixture'));
    ftp.files.set('/release-manifest.json', Buffer.from('{"releaseId":"fixture"}'));
    const backup = await fs.mkdtemp(path.join(os.tmpdir(), 'hsst-release-test-')); temporary.push(backup);
    const lease = { assertHeld: async () => {
      const exists = await fs.access(path.join(backup, 'release-manifest.json')).then(() => true, () => false);
      const originalSaved = await fs.access(path.join(backup, 'previous-release-manifest.json')).then(() => true, () => false);
      if (exists && originalSaved) throw new Error('lease lost');
    } };
    await expect(backupRemote(ftp, backup, { quiet: true, lease })).rejects.toThrow('lease lost');
    await expect(fs.access(path.join(backup, 'release-manifest.json'))).rejects.toThrow();
  });
  it('proves FTP file absence with a complete parent listing and rejects ambiguous responses', async () => {
    const ftp = new MemoryFTP();
    expect(await inspectRemoteFile(ftp, 'assets/missing.js.gz')).toBe(false);
    ftp.files.set('/assets/file.js.gz', Buffer.from('compressed'));
    expect(await inspectRemoteFile(ftp, 'assets/file.js.gz')).toBe(true);
    ftp.sendIgnoringError = async () => ({ code: 550 });
    await expect(inspectRemoteFile(ftp, 'assets/file.js.gz')).rejects.toThrow('Inconsistent');
    ftp.listComplete = async () => { throw new Error('listing denied'); };
    await expect(inspectRemoteFile(ftp, 'assets/missing.js.gz')).rejects.toThrow('Cannot list');
    const list = ftp.list.bind(ftp);
    ftp.listComplete = async prefix => prefix === '/' ? list(prefix) : [{ name: 'missing.js.gz', isFile: false, isDirectory: false, isSymbolicLink: true }];
    await expect(inspectRemoteFile(ftp, 'assets/missing.js.gz')).rejects.toThrow('Unsafe remote file type');
    ftp.listComplete = async prefix => prefix === '/' ? list(prefix) : [{ name: 'missing.js.gz', isFile: true, isDirectory: false, isSymbolicLink: false }, { name: 'missing.js.gz', isFile: true, isDirectory: false, isSymbolicLink: false }];
    await expect(inspectRemoteFile(ftp, 'assets/missing.js.gz')).rejects.toThrow('Ambiguous');
  });

  it('proves a new nested path is absent without creating its parent directory', async () => {
    const ftp = new MemoryFTP();
    expect(await inspectRemoteFile(ftp, 'new/subdir/asset.js.gz')).toBe(false);
    expect(ftp.directories.size).toBe(0);
    ftp.sendIgnoringError = async () => ({ code: 213 });
    await expect(inspectRemoteFile(ftp, 'new/subdir/asset.js.gz')).rejects.toThrow('Inconsistent');
  });

  it('rejects FTP directory listings that may omit hidden files', async () => {
    const raw = new MemoryFTP();
    raw.failMlsd = true;
    await expect(webrootClient(raw).listComplete('/')).rejects.toThrow('MLSD unavailable');
  });

  it('fails full publishing if absence of a compression sidecar cannot be inspected', async () => {
    const ftp = new MemoryFTP(), root = await artifact('incomplete-listing');
    ftp.listComplete = async () => { throw new Error('listing denied'); };
    await expect(publishFiles(ftp, root, { verify: false, lease: heldLease })).rejects.toThrow('listing denied');
  });

  it('preserves an existing unlisted sidecar and refuses to publish before uploading', async () => {
    const ftp = new MemoryFTP(), root = await artifact('preexisting-sidecar');
    ftp.files.set('/index.html.gz', Buffer.from('pre-existing user data'));
    await expect(publishFiles(ftp, root, { verify: false, lease: heldLease })).rejects.toThrow('Unlisted compression sidecar requires review');
    expect(ftp.files.get('/index.html.gz').toString()).toBe('pre-existing user data');
    expect(ftp.uploads).toBe(0);
    expect(ftp.renames).toEqual([]);
  });

  it('preserves a sidecar introduced while staging and refuses promotion', async () => {
    const ftp = new MemoryFTP(), root = await artifact('concurrent-sidecar');
    const upload = ftp.uploadFrom.bind(ftp);
    ftp.uploadFrom = async (local, remote) => {
      await upload(local, remote);
      if (ftp.uploads === 1) ftp.files.set('/index.html.br', Buffer.from('concurrent user data'));
    };
    await expect(publishFiles(ftp, root, { verify: false, lease: heldLease })).rejects.toThrow('Unlisted compression sidecar requires review');
    expect(ftp.files.get('/index.html.br').toString()).toBe('concurrent user data');
    expect(ftp.renames).toEqual([]);
  });

  it('does not remove an unlisted sidecar when restoring a backup', async () => {
    const ftp = new MemoryFTP(), root = await artifact('restore-with-sidecar');
    await publishFiles(ftp, root, { verify: false, lease: heldLease });
    const backup = await fs.mkdtemp(path.join(os.tmpdir(), 'hsst-release-test-')); temporary.push(backup);
    await backupRemote(ftp, backup, { quiet: true, lease: heldLease });
    ftp.files.set('/index.html.gz', Buffer.from('later user data'));
    const uploads = ftp.uploads;
    await expect(publishFiles(ftp, backup, { lease: heldLease })).rejects.toThrow('Unlisted compression sidecar requires review');
    expect(ftp.files.get('/index.html.gz').toString()).toBe('later user data');
    expect(ftp.uploads).toBe(uploads);
  });

  it('does not treat a denied SIZE on an existing introduced file as absence during restore', async () => {
    const ftp = new MemoryFTP(), root = await artifact('restore-baseline');
    await publishFiles(ftp, root, { verify: false, lease: heldLease });
    const backup = await fs.mkdtemp(path.join(os.tmpdir(), 'hsst-release-test-')); temporary.push(backup);
    await backupRemote(ftp, backup, { quiet: true, lease: heldLease });
    ftp.files.set('/introduced.txt', Buffer.from('unverified file'));
    const original = ftp.sendIgnoringError.bind(ftp);
    ftp.sendIgnoringError = async command => command === 'SIZE /introduced.txt' ? { code: 550 } : original(command);
    await expect(publishFiles(ftp, backup, { verify: false, introduced: ['introduced.txt'], lease: heldLease })).rejects.toThrow('Inconsistent remote file status');
    expect(ftp.files.has('/introduced.txt')).toBe(true);
  });
  it('checks the FTP account and destination before creating a deployment lock', async () => {
    let attempts = 0;
    const raw = { send: async () => { attempts++; throw new Error('MKD attempted'); } };
    const good = { cd: async () => {}, pwd: async () => '/' };
    const wrong = { cd: async () => {}, pwd: async () => '/wrong' };
    await expect(acquireVerifiedDeploymentLease(good, raw, 'wrong-account')).rejects.toThrow('Unverified FTP account');
    await expect(acquireVerifiedDeploymentLease(wrong, raw, 'u855082584.hinrichsspecialtyservices.com')).rejects.toThrow('webroot');
    expect(attempts).toBe(0);
    await expect(acquireVerifiedDeploymentLease(good, raw, 'u855082584.hinrichsspecialtyservices.com')).rejects.toThrow('Could not acquire');
    expect(attempts).toBe(1);
  });
  it('rejects a prepared backup when any unmanifested production file changes', async () => {
    const ftp = new MemoryFTP(), root = await artifact('baseline');
    await publishFiles(ftp, root, { verify: false, lease: heldLease });
    ftp.files.set('/private-state.txt', Buffer.from('unchanged'));
    const backup = await fs.mkdtemp(path.join(os.tmpdir(), 'hsst-release-test-')); temporary.push(backup);
    await backupRemote(ftp, backup, { quiet: true, lease: heldLease });
    await expect(verifyPreparedBackup(ftp, backup, heldLease)).resolves.toBeUndefined();
    ftp.files.set('/private-state.txt', Buffer.from('changed'));
    await expect(verifyPreparedBackup(ftp, backup, heldLease)).rejects.toThrow('Production changed');
  });
  it('inventories empty directories, detects their loss, and recreates them on restore', async () => {
    const ftp = new MemoryFTP(), root = await artifact('empty-directory');
    await publishFiles(ftp, root, { verify: false, lease: heldLease });
    await ftp.ensureDir('/private/empty');
    const backup = await fs.mkdtemp(path.join(os.tmpdir(), 'hsst-release-test-')); temporary.push(backup);
    await backupRemote(ftp, backup, { quiet: true, lease: heldLease });
    expect((await validateManifest(backup)).directories).toContain('private/empty');
    await expect(verifyPreparedBackup(ftp, backup, heldLease)).resolves.toBeUndefined();
    ftp.directories.delete('/private/empty');
    await expect(verifyPreparedBackup(ftp, backup, heldLease)).rejects.toThrow('Production changed');
    await publishFiles(ftp, backup, { lease: heldLease });
    expect(ftp.directories.has('/private/empty')).toBe(true);
  });

  it('does not report complete restoration when a newly introduced empty directory remains', async () => {
    const ftp = new MemoryFTP(), root = await artifact('new-empty-directory');
    await publishFiles(ftp, root, { verify: false, lease: heldLease });
    const backup = await fs.mkdtemp(path.join(os.tmpdir(), 'hsst-release-test-')); temporary.push(backup);
    await backupRemote(ftp, backup, { quiet: true, lease: heldLease });
    await ftp.ensureDir('/new/empty');
    await expect(publishFiles(ftp, backup, { lease: heldLease })).rejects.toThrow('files or directories differ');
    expect(ftp.directories.has('/new/empty')).toBe(true);
  });

  it('verifies a restored inventory while preserving a quarantined introduced file', async () => {
    const ftp = new MemoryFTP(), root = await artifact('clean-restore');
    await publishFiles(ftp, root, { verify: false, lease: heldLease });
    const backup = await fs.mkdtemp(path.join(os.tmpdir(), 'hsst-release-test-')); temporary.push(backup);
    await backupRemote(ftp, backup, { quiet: true, lease: heldLease });
    ftp.files.set('/introduced.txt', Buffer.from('preserve me'));
    await publishFiles(ftp, backup, { introduced: ['introduced.txt'], lease: heldLease });
    expect(ftp.files.has('/introduced.txt')).toBe(false);
    const quarantined = [...ftp.files.entries()].find(([name]) => name.startsWith('/.hsst-quarantine-') && name.endsWith('/introduced.txt'));
    expect(quarantined?.[1].toString()).toBe('preserve me');
  });

  it('rejects legacy backups without a directory inventory before uploading', async () => {
    const ftp = new MemoryFTP(), root = await artifact('legacy-backup');
    await publishFiles(ftp, root, { verify: false, lease: heldLease });
    const backup = await fs.mkdtemp(path.join(os.tmpdir(), 'hsst-release-test-')); temporary.push(backup);
    await backupRemote(ftp, backup, { quiet: true, lease: heldLease });
    const manifestPath = path.join(backup, 'release-manifest.json');
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    delete manifest.directories;
    await fs.writeFile(manifestPath, JSON.stringify(manifest));
    const uploads = ftp.uploads;
    await expect(publishFiles(ftp, backup, { verify: false, lease: heldLease })).rejects.toThrow('directory inventory is required');
    expect(ftp.uploads).toBe(uploads);
  });

  it('rejects backups without their original release manifest before uploading', async () => {
    const ftp = new MemoryFTP(), root = await artifact('missing-original-manifest');
    await publishFiles(ftp, root, { verify: false, lease: heldLease });
    const backup = await fs.mkdtemp(path.join(os.tmpdir(), 'hsst-release-test-')); temporary.push(backup);
    await backupRemote(ftp, backup, { quiet: true, lease: heldLease });
    const manifestPath = path.join(backup, 'release-manifest.json');
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    delete manifest.files['previous-release-manifest.json'];
    await fs.writeFile(manifestPath, JSON.stringify(manifest));
    const uploads = ftp.uploads;
    await expect(publishFiles(ftp, backup, { verify: false, lease: heldLease })).rejects.toThrow('original release manifest is required');
    expect(ftp.uploads).toBe(uploads);
  });

  it('rejects an original release manifest modified after backup validation', async () => {
    const ftp = new MemoryFTP(), root = await artifact('mutated-original');
    await publishFiles(ftp, root, { verify: false, lease: heldLease });
    const backup = await fs.mkdtemp(path.join(os.tmpdir(), 'hsst-release-test-')); temporary.push(backup);
    await backupRemote(ftp, backup, { quiet: true, lease: heldLease });
    const upload = ftp.uploadFrom.bind(ftp);
    ftp.uploadFrom = async (local, remote) => {
      if (local === path.join(backup, 'previous-release-manifest.json')) await fs.writeFile(local, '{"changed":true}');
      return upload(local, remote);
    };
    await expect(publishFiles(ftp, backup, { verify: false, lease: heldLease })).rejects.toThrow('Staged read-back mismatch');
  });
  it('refuses full-site publishing without a verified lease or after lease loss', async () => {
    const ftp = new MemoryFTP(), root = await artifact('locked');
    await expect(publishFiles(ftp, root, { verify: false })).rejects.toThrow('lease is required');
    await expect(publishFiles(ftp, root, { verify: false, lease: { assertHeld: async () => { throw new Error('lease lost'); } } })).rejects.toThrow('lease lost');
    expect(ftp.uploads).toBe(0);
    expect(ftp.renames).toEqual([]);
  });
  it('promotes only CRM files and preserves unmanifested public paths and sidecars', async () => {
    const { ftp, baseline, candidate, full, options } = await overlayFixture();
    await expect(publishFiles(ftp, candidate, { verify: false })).rejects.toThrow('full-site uploader');
    await expect(publishCrmOverlay(ftp, candidate, baseline, full)).rejects.toThrow('shared deployment lease');
    const originalPublic = Buffer.from(ftp.files.get('/index.html'));
    const result = await publishCrmOverlay(ftp, candidate, baseline, full, options);
    expect(result).toMatchObject({ baseRelease: 'live', releaseId: 'next' });
    expect(ftp.files.get('/index.html')).toEqual(originalPublic);
    expect(ftp.files.get('/index.html.gz').toString()).toBe('unlisted-sidecar');
    expect(ftp.files.get('/private-not-in-public-manifest').toString()).toBe('private');
    expect(ftp.files.get('/crm/assets/old.js').toString()).toBe('// old');
    expect(ftp.files.get('/crm/assets/new.js').toString()).toBe('// new');
    expect(ftp.renames).toEqual(['/crm/assets/new.js', '/crm/index.html.br', '/crm/index.html.gz', '/crm/index.html', '/release-manifest.json']);
  }, 20_000);

  it('refuses drift and unexpected prior manifests before uploading', async () => {
    const first = await overlayFixture();
    first.ftp.files.set('/private-not-in-public-manifest', Buffer.from('changed'));
    await expect(publishCrmOverlay(first.ftp, first.candidate, first.baseline, first.full, first.options)).rejects.toThrow('Production changed');
    expect(first.ftp.uploads).toBe(0);
    const second = await overlayFixture();
    second.ftp.files.set('/previous-release-manifest.json', Buffer.from('existing'));
    await expect(publishCrmOverlay(second.ftp, second.candidate, second.baseline, second.full, second.options)).rejects.toThrow('prior manifest');
    expect(second.ftp.uploads).toBe(0);
  });

  it('refuses to overwrite a different unmanifested CRM asset', async () => {
    const { ftp, baseline, candidate, full, options } = await overlayFixture();
    const name = 'crm/assets/new.js';
    ftp.files.set(`/${name}`, Buffer.from('existing unmanifested asset'));
    await fs.writeFile(path.join(full, name), 'existing unmanifested asset');
    await makeManifest(full, { releaseId: 'backup', backup: true, ftpRoot: '/public_html' });
    await expect(publishCrmOverlay(ftp, candidate, baseline, full, options)).rejects.toThrow('unmanifested existing CRM asset');
    expect(ftp.uploads).toBe(0);
    expect(ftp.files.get(`/${name}`).toString()).toBe('existing unmanifested asset');
  });

  it.each(['crm/index.html.gz', 'crm/index.html.br'])('refuses to claim or overwrite an unmanifested existing entry sidecar: %s', async name => {
    const { ftp, baseline, candidate, full, options } = await overlayFixture();
    const oldManifestPath = path.join(baseline, 'release-manifest.json');
    const oldManifest = JSON.parse(await fs.readFile(oldManifestPath, 'utf8'));
    delete oldManifest.files[name];
    await fs.rm(path.join(baseline, name));
    const original = JSON.stringify(oldManifest, null, 2) + '\n';
    await fs.writeFile(oldManifestPath, original);
    await fs.writeFile(path.join(full, 'previous-release-manifest.json'), original);
    await makeManifest(full, { releaseId: 'backup', backup: true, ftpRoot: '/public_html' });
    const before = Buffer.from(ftp.files.get('/' + name));
    await expect(publishCrmOverlay(ftp, candidate, baseline, full, options)).rejects.toThrow('unsafe CRM asset type');
    expect(ftp.uploads).toBe(0);
    expect(ftp.files.get('/' + name)).toEqual(before);
  });

  it.each(['.htaccess', 'contact.html.gz'])('rejects a private full baseline inconsistent with the public manifest: %s', async name => {
    const { ftp, baseline, candidate, full, options } = await overlayFixture();
    await fs.writeFile(path.join(full, name), 'changed full snapshot');
    await makeManifest(full, { releaseId: 'backup', backup: true, ftpRoot: '/public_html' });
    await expect(publishCrmOverlay(ftp, candidate, baseline, full, options)).rejects.toThrow('full and public baselines do not match');
    expect(ftp.uploads).toBe(0);
  });

  it('refuses drift discovered after staging, before promoting any file', async () => {
    const { ftp, baseline, candidate, full, options } = await overlayFixture();
    const originalUpload = ftp.uploadFrom.bind(ftp);
    ftp.uploadFrom = async (local, remote) => {
      await originalUpload(local, remote);
      if (ftp.uploads === 1) ftp.files.set('/private-not-in-public-manifest', Buffer.from('changed during staging'));
    };
    await expect(publishCrmOverlay(ftp, candidate, baseline, full, options)).rejects.toThrow('Production changed');
    expect(ftp.renames).toEqual([]);
    expect(ftp.files.get('/crm/assets/old.js').toString()).toBe('// old');
  });

  it('detects drift in pre-existing reserved-prefix paths during staging', async () => {
    const { ftp, baseline, candidate, full, options } = await overlayFixture();
    const upload = ftp.uploadFrom.bind(ftp);
    ftp.uploadFrom = async (local, remote) => {
      await upload(local, remote);
      if (ftp.uploads === 1) ftp.files.set('/private/.hsst-probe-personal/nested.txt', Buffer.from('changed'));
    };
    await expect(publishCrmOverlay(ftp, candidate, baseline, full, options)).rejects.toThrow('Production changed');
    expect(ftp.renames).toEqual([]);
    expect(ftp.files.get('/.hsst-stage-unrelated/root.txt').toString()).toBe('existing root');
  });

  it('rejects changes to a previously verified transaction staging file', async () => {
    const { ftp, baseline, candidate, full, options } = await overlayFixture();
    const upload = ftp.uploadFrom.bind(ftp);
    ftp.uploadFrom = async (local, remote) => {
      await upload(local, remote);
      if (/^\/\.hsst-stage-[^/]+\/release-manifest\.json$/.test(remote)) {
        const stage = remote.slice(0, remote.lastIndexOf('/'));
        ftp.files.set(`${stage}/crm/assets/new.js`, Buffer.from('changed after upload'));
      }
    };
    await expect(publishCrmOverlay(ftp, candidate, baseline, full, options)).rejects.toThrow('Staged CRM files changed');
    expect(ftp.renames).toEqual([]);
  });

  it('does not promote files after an upload failure or a lost lease', async () => {
    const first = await overlayFixture();
    first.ftp.failUpload = 2;
    await expect(publishCrmOverlay(first.ftp, first.candidate, first.baseline, first.full, first.options)).rejects.toThrow('transfer failure');
    expect(first.ftp.renames).toEqual([]);
    const second = await overlayFixture();
    second.options.lease.assertHeld = async () => { throw new Error('lease lost'); };
    await expect(publishCrmOverlay(second.ftp, second.candidate, second.baseline, second.full, second.options)).rejects.toThrow('lease lost');
    expect(second.ftp.uploads).toBe(0);
  });

  it('restores only scoped paths after a partial promotion failure', async () => {
    const { ftp, baseline, candidate, full, options } = await overlayFixture();
    const originalIndex = Buffer.from(ftp.files.get('/crm/index.html'));
    const originalManifest = Buffer.from(ftp.files.get('/release-manifest.json'));
    ftp.failRename = 1;
    await expect(publishCrmOverlay(ftp, candidate, baseline, full, options)).rejects.toThrow('rename failure');
    expect(ftp.files.get('/crm/index.html')).toEqual(originalIndex);
    expect(ftp.files.get('/release-manifest.json')).toEqual(originalManifest);
    expect(ftp.files.get('/private-not-in-public-manifest').toString()).toBe('private');
    expect(ftp.files.get('/index.html.gz').toString()).toBe('unlisted-sidecar');
    expect(ftp.files.has('/crm/assets/new.js')).toBe(false);
    expect([...ftp.files.keys()].some(name => name.startsWith('/.hsst-quarantine-') && name.endsWith('/crm/assets/new.js'))).toBe(true);
  });

  it('retains the deployment lease when an attempted new asset cannot be verified during recovery', async () => {
    const { ftp, baseline, candidate, full, options } = await overlayFixture();
    ftp.failRename = 0;
    await expect(publishCrmOverlay(ftp, candidate, baseline, full, options)).rejects.toThrow('automatic recovery needs attention');
    expect(options.lease.retained).toBe(true);
  });

  it('recovers after a promotion rename succeeds but its response is lost', async () => {
    const { ftp, baseline, candidate, full, options } = await overlayFixture();
    const original = Buffer.from(ftp.files.get('/crm/index.html.br'));
    const rename = ftp.rename.bind(ftp);
    let failOnce = true;
    ftp.rename = async (from, to) => {
      await rename(from, to);
      if (to === '/crm/index.html.br' && failOnce) { failOnce = false; throw new Error('rename response lost'); }
    };
    await expect(publishCrmOverlay(ftp, candidate, baseline, full, options)).rejects.toThrow('rename response lost');
    expect(ftp.files.get('/crm/index.html.br')).toEqual(original);
    expect(ftp.files.has('/crm/assets/new.js')).toBe(false);
    expect([...ftp.files.keys()].some(name => name.startsWith('/.hsst-quarantine-') && name.endsWith('/crm/assets/new.js'))).toBe(true);
  });

  it('reconnects and verifies the destination before restoring after disconnection', async () => {
    const { ftp, baseline, candidate, full, options } = await overlayFixture();
    const original = Buffer.from(ftp.files.get('/crm/index.html.br'));
    const rename = ftp.rename.bind(ftp), upload = ftp.uploadFrom.bind(ftp), download = ftp.downloadTo.bind(ftp);
    let disconnected = false, failOnce = true, reconnects = 0;
    ftp.rename = async (from, to) => {
      if (disconnected) throw new Error('connection closed');
      await rename(from, to);
      if (to === '/crm/index.html.br' && failOnce) { failOnce = false; disconnected = true; throw new Error('connection lost'); }
    };
    ftp.uploadFrom = async (...args) => { if (disconnected) throw new Error('connection closed'); return upload(...args); };
    ftp.downloadTo = async (...args) => { if (disconnected) throw new Error('connection closed'); return download(...args); };
    options.reconnectVerified = async client => { expect(client).toBe(ftp); expect(disconnected).toBe(true); disconnected = false; reconnects++; };
    await expect(publishCrmOverlay(ftp, candidate, baseline, full, options)).rejects.toThrow('connection lost');
    expect(reconnects).toBe(1);
    expect(ftp.files.get('/crm/index.html.br')).toEqual(original);
  });

  it('restores the original CRM index and manifest when post-release verification fails', async () => {
    const { ftp, baseline, candidate, full, options } = await overlayFixture();
    const originalIndex = Buffer.from(ftp.files.get('/crm/index.html'));
    const originalManifest = Buffer.from(ftp.files.get('/release-manifest.json'));
    let verifies = 0;
    options.verifyAfter = async () => { if (++verifies === 1) throw new Error('verification failed'); };
    await expect(publishCrmOverlay(ftp, candidate, baseline, full, options)).rejects.toThrow('verification failed');
    expect(verifies).toBe(2);
    expect(ftp.files.get('/crm/index.html')).toEqual(originalIndex);
    expect(ftp.files.get('/release-manifest.json')).toEqual(originalManifest);
    expect(ftp.files.get('/index.html.gz').toString()).toBe('unlisted-sidecar');
    expect(ftp.files.get('/private-not-in-public-manifest').toString()).toBe('private');
  });
  it('accepts image recompression but rejects different content or dimensions', async () => {
    const image = color => sharp({ create: { width: 180, height: 180, channels: 4, background: color } }).png().toBuffer();
    const original = await image('#123456'), compressed = await sharp(original).png({ palette: true }).toBuffer();
    expect(await equivalentImage(original, compressed)).toBe(true);
    expect(await equivalentImage(original, await image('#ff0000'))).toBe(false);
    expect(await equivalentImage(original, await sharp(original).resize(90).png().toBuffer())).toBe(false);
    const pixels = Buffer.alloc(256 * 256 * 3);
    for (let y = 0; y < 256; y++) for (let x = 0; x < 256; x++) pixels.fill((x + y) % 2 ? 255 : 0, (y * 256 + x) * 3, (y * 256 + x + 1) * 3);
    const checkerboard = await sharp(pixels, { raw: { width: 256, height: 256, channels: 3 } }).png().toBuffer();
    const gray = await sharp({ create: { width: 256, height: 256, channels: 3, background: '#808080' } }).png().toBuffer();
    expect(await equivalentImage(checkerboard, gray)).toBe(false);
  });
  it('scopes every uploaded file and rename to the actual public_html destination', async () => {
    const raw = new MemoryFTP(), root = await artifact('scoped');
    raw.files.set('/index.html', Buffer.from('unrelated older copy'));
    await publishFiles(webrootClient(raw), root, { verify: false, lease: heldLease });
    expect(raw.files.get('/index.html').toString()).toBe('unrelated older copy');
    expect(raw.files.get('/public_html/index.html').toString()).toBe('scoped:index.html');
    expect(raw.renames.every(name => name.startsWith('/public_html/'))).toBe(true);
    expect(() => webrootClient(raw).cd('/../outside')).toThrow();
  });
  it('rejects traversal and any altered artifact before transfer', async () => {
    for (const name of ['../secret', '/index.html', 'a/../b', 'a\\b', 'a\nb']) expect(() => safePath(name)).toThrow();
    const root = await artifact('new'); await fs.writeFile(path.join(root, 'index.html'), 'corrupted');
    await expect(validateManifest(root)).rejects.toThrow('hash mismatch');
  });
  it('does not publish any entry document when an upload fails', async () => {
    const ftp = new MemoryFTP(), root = await artifact('next'); ftp.files.set('/index.html', Buffer.from('previous')); ftp.failUpload = 3;
    await expect(publishFiles(ftp, root, { verify: false, lease: heldLease })).rejects.toThrow('transfer failure');
    expect(ftp.files.get('/index.html').toString()).toBe('previous'); expect(ftp.renames).toEqual([]);
  });
  it('preserves data but reports incomplete restoration after a partial rename leaves unexplained staging paths', async () => {
    const ftp = new MemoryFTP(), before = await artifact('before'), next = await artifact('next');
    await publishFiles(ftp, before, { verify: false, lease: heldLease });
    const originalManifest = Buffer.from(ftp.files.get('/release-manifest.json'));
    const backup = await fs.mkdtemp(path.join(os.tmpdir(), 'hsst-release-test-')); temporary.push(backup);
    await backupRemote(ftp, backup, { lease: heldLease });
    ftp.failRename = ftp.renames.length + 3;
    await expect(publishFiles(ftp, next, { verify: false, lease: heldLease })).rejects.toThrow('rename failure');
    const introduced = ['new.html', 'js/new.js', 'nested/.htaccess', 'new.html.gz', 'missing.html'];
    for (const name of introduced.slice(0, -1)) ftp.files.set('/' + name, Buffer.from('new behavior'));
    await expect(publishFiles(ftp, backup, { introduced, lease: heldLease })).rejects.toThrow('differ from backup');
    for (const name of introduced) expect(ftp.files.has('/' + name)).toBe(false);
    for (const name of introduced.slice(0, -1)) expect([...ftp.files.keys()].some(key => key.startsWith('/.hsst-quarantine-') && key.endsWith('/' + name))).toBe(true);
    for (const name of ['index.html', 'portfolio.html', 'crm/index.html', '.htaccess']) expect(ftp.files.get(`/${name}`).toString()).toBe(`before:${name}`);
    expect(ftp.files.get('/release-manifest.json')).toEqual(originalManifest);
    expect(ftp.files.has('/previous-release-manifest.json')).toBe(false);
    expect(await fs.readFile(path.join(backup, 'previous-release-manifest.json'))).toEqual(originalManifest);
    expect(ftp.files.has('/assets/before.css')).toBe(true);
    expect(ftp.renames.indexOf('/assets/before.css')).toBeLessThan(ftp.renames.indexOf('/index.html'));
    expect((await validateManifest(backup)).backup).toBe(true);
  });
});
