import path from 'node:path';
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { auditRelease } from './check-release.mjs';
import { validateManifest } from './release-artifact.mjs';
import { PUBLIC_PAGES } from '../src/scripts/site-pages.js';

// The baseline verifier must check the snapshot against the live release, not just itself.
export async function auditCrmOverlay(candidateDir, baselineDir, { verifyBaseline } = {}) {
  if (typeof verifyBaseline !== 'function') throw new Error('Live baseline verification is required.');
  const baseline = await validateManifest(baselineDir);
  if (baseline.backup) throw new Error('A private backup cannot be used as a public baseline.');
  await verifyBaseline(baselineDir);
  const candidate = await validateManifest(candidateDir);
  if (candidate.scope !== 'crm-invoice' || !baseline.releaseId || candidate.baseRelease !== baseline.releaseId) throw new Error('Overlay baseline identity mismatch.');
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(candidate.releaseId || '') || candidate.releaseId === baseline.releaseId) throw new Error('A distinct, valid overlay release ID is required.');
  if (Object.keys(candidate).some(key => !['schema', 'scope', 'releaseId', 'baseRelease', 'createdAt', 'files'].includes(key))) throw new Error('Unexpected public release metadata.');
  const privatePath = name => name !== '.htaccess' && name.split('/').some(part => part.startsWith('.') || /^(private|backup|uploads)$/i.test(part));
  if (Object.keys(baseline.files).some(privatePath) || Object.keys(candidate.files).some(privatePath)) throw new Error('Public release contains a private or hidden path.');
  const publicPaths = manifest => Object.keys(manifest.files).filter(name => !name.startsWith('crm/')).sort();
  const before = publicPaths(baseline), after = publicPaths(candidate);
  if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('Overlay changes the public file inventory.');
  for (const name of before) {
    if (baseline.files[name].sha256 !== candidate.files[name].sha256 || baseline.files[name].bytes !== candidate.files[name].bytes) throw new Error(`Overlay changes a public file: ${name}`);
  }
  for (const [name, entry] of Object.entries(baseline.files)) {
    if (!name.startsWith('crm/') || /^crm\/index\.html(?:\.(?:gz|br))?$/.test(name)) continue;
    if (!candidate.files[name] || candidate.files[name].sha256 !== entry.sha256 || candidate.files[name].bytes !== entry.bytes) throw new Error(`Overlay changes or removes an existing CRM asset: ${name}`);
  }
  for (const name of Object.keys(candidate.files)) {
    if (!name.startsWith('crm/') || baseline.files[name]) continue;
    // Only browser-served static build types may be introduced into the asset directory.
    if (!name.startsWith('crm/assets/') || !/\.(?:m?js|css|png|jpe?g|webp|avif|gif|svg|ico|woff2?|ttf|otf)(?:\.(?:gz|br))?$/i.test(name) || /\.(?:php\d*|phtml|phar|cgi|pl|py|sh|asp|aspx|jsp)(?:\.|$)/i.test(name)) throw new Error('Overlay introduces an unsafe CRM asset type.');
  }
  for (const name of Object.keys(candidate.files).filter(name => name.startsWith('crm/') && /\.(?:gz|br)$/.test(name))) {
    const rawName = name.replace(/\.(?:gz|br)$/, '');
    if (!candidate.files[rawName]) throw new Error('Overlay contains an orphaned CRM compression sidecar.');
    const before = baseline.files[name], rawBefore = baseline.files[rawName], rawAfter = candidate.files[rawName];
    if (before?.sha256 === candidate.files[name].sha256 && rawBefore?.sha256 === rawAfter.sha256) continue;
    const raw = await fs.readFile(path.join(candidateDir, rawName));
    const compressed = await fs.readFile(path.join(candidateDir, name));
    let restored;
    try {
      const options = { maxOutputLength: Math.max(1, raw.length) };
      restored = name.endsWith('.gz') ? gunzipSync(compressed, options) : brotliDecompressSync(compressed, options);
    } catch { throw new Error('Overlay contains an invalid CRM compression sidecar.'); }
    if (!restored.equals(raw)) throw new Error('Overlay CRM compression sidecar does not match its content.');
  }
  const pages = PUBLIC_PAGES.filter(page => Boolean(baseline.files[page.file]));
  if (!pages.some(page => page.file === 'index.html')) throw new Error('Baseline lacks the home page.');
  const excludedPages = PUBLIC_PAGES.filter(page => !baseline.files[page.file]).map(page => page.file);
  const result = auditRelease(candidateDir, { pages });
  return { ...result, excludedPages, baselineRelease: baseline.releaseId, publicFilesVerified: before.length };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const [, , candidate, baseline] = process.argv;
  if (!candidate || !baseline) throw new Error('Usage: node scripts/audit-crm-overlay.mjs CANDIDATE BASELINE');
  const { verifyLive } = await import('./hostinger-release.mjs');
  const result = await auditCrmOverlay(candidate, baseline, { verifyBaseline: verifyLive });
  console.log(JSON.stringify(result, null, 2));
  if (result.failures.length) process.exitCode = 1;
}
