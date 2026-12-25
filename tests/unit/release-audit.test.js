import { afterEach, describe, expect, it, vi } from 'vitest';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { auditRelease } from '../../scripts/check-release.mjs';
import { auditCrmOverlay } from '../../scripts/audit-crm-overlay.mjs';
import { makeManifest } from '../../scripts/release-artifact.mjs';
import { PUBLIC_PAGES, SITE_ORIGIN, renderSitemap } from '../../src/scripts/site-pages.js';
import { renderPublicPage } from '../../src/components/public-pages-plugin.js';

const fixtures = [];
afterEach(() => fixtures.splice(0).forEach(directory => rmSync(directory, { recursive: true, force: true })));

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'hsst-release-test-'));
  fixtures.push(directory);
  const write = (name, content) => writeFileSync(join(directory, name), content);
  mkdirSync(join(directory, 'images'));
  mkdirSync(join(directory, 'assets'));
  mkdirSync(join(directory, 'crm/assets'), { recursive: true });
  for (const page of PUBLIC_PAGES) {
    write(page.file, renderPublicPage(`<!doctype html><html lang="en"><head><title>${page.label}</title>
      <meta name="description" content="Fixture page"><meta name="robots" content="${page.indexable === false ? 'noindex' : 'index'}, follow">
      <link rel="canonical" href="${SITE_ORIGIN}${page.canonical || `/${page.file}`}"></head><body>
      <!-- public-header --><main id="main-content"><h1>${page.label}</h1></main><!-- public-footer --></body></html>`, page.file));
  }
  for (const name of ['favicon.svg', 'favicon.ico', 'apple-touch-icon.png', 'images/hsst-logo-96.webp']) write(name, 'fixture');
  write('robots.txt', readFileSync('robots.txt', 'utf8'));
  write('.htaccess', readFileSync('public/.htaccess', 'utf8'));
  write('sitemap.xml', renderSitemap());
  write('crm/index.html', '<!doctype html><html><head><meta name="robots" content="noindex,nofollow"></head><body><script src="/crm/assets/app.js"></script></body></html>');
  write('crm/assets/app.js', '// production fixture');
  return { directory, write, change: (name, update) => write(name, update(readFileSync(join(directory, name), 'utf8'))) };
}

describe('release artifact audit', () => {
  it('runs the overlay CLI and reports an invalid baseline without an import deadlock', () => {
    const missing = join(mkdtempSync(join(tmpdir(), 'hsst-missing-baseline-')), 'missing');
    fixtures.push(join(missing, '..'));
    const result = spawnSync(process.execPath, ['scripts/audit-crm-overlay.mjs', missing, missing], { encoding: 'utf8', timeout: 15000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('ENOENT');
    expect(result.stderr).not.toContain('unsettled top-level await');
  });
  it('checks a CRM overlay against a verified immutable public baseline', async () => {
    const baseline = fixture().directory;
    await makeManifest(baseline, { releaseId: 'live' });
    const candidate = mkdtempSync(join(tmpdir(), 'hsst-overlay-test-')); fixtures.push(candidate);
    cpSync(baseline, candidate, { recursive: true });
    writeFileSync(join(candidate, 'crm/assets/new.js'), '// new invoice bundle');
    writeFileSync(join(candidate, 'crm/index.html'), '<html><head><meta name="robots" content="noindex"></head><body><script src="/crm/assets/new.js"></script></body></html>');
    await makeManifest(candidate, { releaseId: 'next', scope: 'crm-invoice', baseRelease: 'live' });
    const verifyBaseline = vi.fn(async () => {});
    const result = await auditCrmOverlay(candidate, baseline, { verifyBaseline });
    expect(verifyBaseline).toHaveBeenCalledWith(baseline);
    expect(result).toMatchObject({ failures: [], excludedPages: [], baselineRelease: 'live' });
    await expect(auditCrmOverlay(candidate, baseline)).rejects.toThrow('Live baseline verification');
    await makeManifest(candidate, { releaseId: 'live', scope: 'crm-invoice', baseRelease: 'live' });
    await expect(auditCrmOverlay(candidate, baseline, { verifyBaseline })).rejects.toThrow('distinct, valid overlay release ID');
    await makeManifest(candidate, { releaseId: 'bad&release', scope: 'crm-invoice', baseRelease: 'live' });
    await expect(auditCrmOverlay(candidate, baseline, { verifyBaseline })).rejects.toThrow('distinct, valid overlay release ID');
    await makeManifest(candidate, { releaseId: 'next', scope: 'crm-invoice', baseRelease: 'live' });
    writeFileSync(join(candidate, 'crm/index.html'), '<html><head></head><body><script src="/crm/assets/missing.js"></script></body></html>');
    await makeManifest(candidate, { releaseId: 'next', scope: 'crm-invoice', baseRelease: 'live' });
    const broken = await auditCrmOverlay(candidate, baseline, { verifyBaseline });
    expect(broken.failures).toEqual(expect.arrayContaining(['CRM must be noindex.', '/crm/index.html -> missing /crm/assets/missing.js']));
    writeFileSync(join(candidate, 'crm/index.html'), '<html><head><meta name="robots" content="noindex"></head><body><script src="/crm/assets/new.js"></script></body></html>');
    writeFileSync(join(candidate, 'contact.html'), 'altered');
    await makeManifest(candidate, { releaseId: 'next', scope: 'crm-invoice', baseRelease: 'live' });
    await expect(auditCrmOverlay(candidate, baseline, { verifyBaseline })).rejects.toThrow('Overlay changes a public file');
  });

  it('rejects public additions, omissions, and replacement of old CRM assets', async () => {
    const baseline = fixture().directory;
    await makeManifest(baseline, { releaseId: 'live' });
    const candidate = mkdtempSync(join(tmpdir(), 'hsst-overlay-test-')); fixtures.push(candidate);
    cpSync(baseline, candidate, { recursive: true });
    const verifyBaseline = async () => {};
    writeFileSync(join(candidate, 'unexpected.html'), 'unexpected');
    await makeManifest(candidate, { releaseId: 'next', scope: 'crm-invoice', baseRelease: 'live' });
    await expect(auditCrmOverlay(candidate, baseline, { verifyBaseline })).rejects.toThrow('public file inventory');
    rmSync(join(candidate, 'unexpected.html'));
    rmSync(join(candidate, 'contact.html'));
    await makeManifest(candidate, { releaseId: 'next', scope: 'crm-invoice', baseRelease: 'live' });
    await expect(auditCrmOverlay(candidate, baseline, { verifyBaseline })).rejects.toThrow('public file inventory');
    cpSync(join(baseline, 'contact.html'), join(candidate, 'contact.html'));
    writeFileSync(join(candidate, 'crm/assets/app.js'), '// changed existing bundle');
    await makeManifest(candidate, { releaseId: 'next', scope: 'crm-invoice', baseRelease: 'live' });
    await expect(auditCrmOverlay(candidate, baseline, { verifyBaseline })).rejects.toThrow('existing CRM asset');
  });

  it('rejects unsafe newly introduced CRM asset types', async () => {
    const baseline = fixture().directory;
    await makeManifest(baseline, { releaseId: 'live' });
    const candidate = mkdtempSync(join(tmpdir(), 'hsst-overlay-test-')); fixtures.push(candidate);
    cpSync(baseline, candidate, { recursive: true });
    for (const filename of ['shell.php', 'shell.php.js', 'payload.cgi.gz']) {
      writeFileSync(join(candidate, 'crm/assets', filename), 'fixture');
      await makeManifest(candidate, { releaseId: 'next', scope: 'crm-invoice', baseRelease: 'live' });
      await expect(auditCrmOverlay(candidate, baseline, { verifyBaseline: async () => {} })).rejects.toThrow('unsafe CRM asset type');
      rmSync(join(candidate, 'crm/assets', filename));
    }
  });

  it('checks new and changed gzip and Brotli sidecars against their raw assets', async () => {
    const baseline = fixture().directory;
    const initialIndex = readFileSync(join(baseline, 'crm/index.html'));
    writeFileSync(join(baseline, 'crm/index.html.gz'), gzipSync(initialIndex));
    await makeManifest(baseline, { releaseId: 'live' });
    const candidate = mkdtempSync(join(tmpdir(), 'hsst-overlay-test-')); fixtures.push(candidate);
    cpSync(baseline, candidate, { recursive: true });
    const raw = Buffer.from('// new invoice asset');
    writeFileSync(join(candidate, 'crm/assets/new.js'), raw);
    writeFileSync(join(candidate, 'crm/assets/new.js.gz'), gzipSync(raw));
    writeFileSync(join(candidate, 'crm/assets/new.js.br'), brotliCompressSync(raw));
    await makeManifest(candidate, { releaseId: 'next', scope: 'crm-invoice', baseRelease: 'live' });
    expect((await auditCrmOverlay(candidate, baseline, { verifyBaseline: async () => {} })).failures).toEqual([]);
    writeFileSync(join(candidate, 'crm/assets/new.js.gz'), gzipSync(Buffer.from('incorrect')));
    await makeManifest(candidate, { releaseId: 'next', scope: 'crm-invoice', baseRelease: 'live' });
    await expect(auditCrmOverlay(candidate, baseline, { verifyBaseline: async () => {} })).rejects.toThrow(/invalid CRM compression|does not match/);
    writeFileSync(join(candidate, 'crm/assets/new.js.gz'), gzipSync(raw));
    writeFileSync(join(candidate, 'crm/assets/new.js.br'), Buffer.from('corrupt'));
    await makeManifest(candidate, { releaseId: 'next', scope: 'crm-invoice', baseRelease: 'live' });
    await expect(auditCrmOverlay(candidate, baseline, { verifyBaseline: async () => {} })).rejects.toThrow('invalid CRM compression');
    writeFileSync(join(candidate, 'crm/assets/new.js.br'), brotliCompressSync(raw));
    rmSync(join(candidate, 'crm/assets/new.js'));
    await makeManifest(candidate, { releaseId: 'next', scope: 'crm-invoice', baseRelease: 'live' });
    await expect(auditCrmOverlay(candidate, baseline, { verifyBaseline: async () => {} })).rejects.toThrow('orphaned CRM compression');
    writeFileSync(join(candidate, 'crm/assets/new.js'), raw);
    writeFileSync(join(candidate, 'crm/index.html'), '<html><head><meta name="robots" content="noindex"></head><body>Changed</body></html>');
    await makeManifest(candidate, { releaseId: 'next', scope: 'crm-invoice', baseRelease: 'live' });
    await expect(auditCrmOverlay(candidate, baseline, { verifyBaseline: async () => {} })).rejects.toThrow(/invalid CRM compression|does not match/);
  });
  it('accepts accessible SVG titles while rejecting duplicate document titles', () => {
    const { directory, change } = fixture();
    change('index.html', html => html.replace('</main>', '<svg><title>Illustration</title></svg></main>'));
    expect(auditRelease(directory).failures).toEqual([]);
    change('index.html', html => html.replace('</head>', '<title>Duplicate</title></head>'));
    expect(auditRelease(directory).failures).toContain('/: expected one head > title');
  });
  it('accepts a complete artifact and validates all inventory pages, including success', () => {
    const { directory } = fixture();
    expect(auditRelease(directory)).toMatchObject({ pages: PUBLIC_PAGES.length, sitemapPages: PUBLIC_PAGES.filter(page => page.indexable !== false).length, failures: [] });
  });

  it('reports duplicate IDs, document structure, canonical tags and loaded scripts', () => {
    const { directory, change, write } = fixture();
    write('assets/example.js', '// fixture');
    change('index.html', html => html.replace('</body>', '<main id="main-content"></main><script src="/assets/example.js?v=1"></script><script src="/assets/example.js?v=2"></script></body>')
      .replace('</head>', `<link rel="canonical" href="${SITE_ORIGIN}/"></head><head></head>`));
    const { failures } = auditRelease(directory);
    expect(failures).toEqual(expect.arrayContaining([
      '/: duplicate ID main-content', '/: expected one main', '/: expected one head element',
      '/: expected one link[rel="canonical"]', '/: duplicate loaded asset /assets/example.js',
    ]));
  });

  it('checks responsive/social/CSS assets, anchors, malformed paths and sitemap duplication', () => {
    const { directory, change, write } = fixture();
    write('assets/site.css', '.hero { background: url("../images/missing-background.webp") }');
    change('index.html', html => html.replace('</head>', '<link rel="stylesheet" href="/assets/site.css"><meta property="og:image" content="/images/missing-social.webp"></head>')
      .replace('</main>', '<img srcset="/images/missing-small.webp 320w, /images/missing-large.webp 768w"><a href="/contact.html#absent">Contact</a><img src="/%E0%A4%A"></main>'));
    change('sitemap.xml', xml => xml.replace('</urlset>', `<url><loc>${SITE_ORIGIN}/</loc></url></urlset>`));
    const { failures } = auditRelease(directory);
    expect(failures).toEqual(expect.arrayContaining([
      '/assets/site.css -> missing /images/missing-background.webp', '/ -> missing /images/missing-social.webp',
      '/ -> missing /images/missing-small.webp', '/ -> missing /images/missing-large.webp',
      '/ -> missing anchor /contact.html#absent', '/: invalid asset path /%E0%A4%A', 'Duplicate sitemap URLs',
    ]));
  });

  it('fails clearly for missing CRM output and permits it only in explicit public-only mode', () => {
    const { directory } = fixture();
    rmSync(join(directory, 'crm'), { recursive: true });
    expect(auditRelease(directory).failures).toEqual(expect.arrayContaining(['Missing crm/index.html', 'Missing crm/assets']));
    expect(auditRelease(directory, { publicOnly: true }).failures).toEqual([]);
  });

  it('rejects a crawl-blocked CRM and success accidentally indexed or listed in the sitemap', () => {
    const { directory, change } = fixture();
    change('robots.txt', text => `${text}\nDisallow: /crm/\n`);
    change('success.html', html => html.replace('content="noindex, follow"', 'content="index, follow"'));
    change('sitemap.xml', xml => xml.replace('</urlset>', `<url><loc>${SITE_ORIGIN}/success.html</loc></url></urlset>`));
    expect(auditRelease(directory).failures).toEqual(expect.arrayContaining([
      'robots.txt prevents crawlers reading CRM noindex', '/success.html: incorrect indexing policy', `Unexpected sitemap URL ${SITE_ORIGIN}/success.html`,
    ]));
  });
});
