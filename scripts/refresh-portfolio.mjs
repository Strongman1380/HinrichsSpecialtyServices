import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const repo = fileURLToPath(new URL('../', import.meta.url));
const portfolio = join(repo, 'portfolio.html');
const begin = '          <!-- portfolio:begin -->';
const end = '          <!-- portfolio:end -->';
const escapeHtml = value => value.replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);

function publicUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port &&
        !url.search && !url.hash && /\.[a-z]{2,}$/i.test(url.hostname) && !url.hostname.endsWith('.local')) return url.href;
  } catch {
    // Invalid or relative URLs are not publication candidates.
  }
  return null;
}

function renderCards(entries) {
  const ids = new Set();
  const urls = new Set();
  if (!Array.isArray(entries) || !entries.length) throw new Error('Portfolio needs at least one approved entry.');
  return entries.map(({ id, name, industry, description, url, screenshot }, index) => {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id ?? '') || ids.has(id)) {
      throw new Error('Portfolio IDs must be unique lowercase slugs.');
    }
    ids.add(id);
    if (![name, industry, description].every(value => typeof value === 'string' && value.trim())) {
      throw new Error(id + ' needs a name, industry, and description.');
    }
    const href = url === undefined ? null : publicUrl(url);
    const linkKey = href?.replace('://www.', '://').replace(/\/$/, '');
    if (url !== undefined && (!href || urls.has(linkKey))) {
      throw new Error(id + ' needs a unique public HTTPS URL or no URL.');
    }
    if (href) urls.add(linkKey);
    if (typeof screenshot !== 'boolean') throw new Error(id + ' needs an explicit screenshot setting.');
    const imagePath = 'images/portfolio/' + id + '.webp';
    if (screenshot && !existsSync(join(repo, imagePath))) throw new Error('Missing ' + imagePath);

    const title = escapeHtml(name);
    const attrs = href ? `href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer" aria-label="Visit ${title} website (opens in a new tab)"` : '';
    const image = screenshot ? `<img src="${imagePath}" width="1200" height="675" loading="${index === 0 ? 'eager' : 'lazy'}" decoding="async" alt="${title} homepage design">` : '';
    const preview = image && (href ? `<a class="portfolio-project-image" ${attrs}>${image}</a>` : `<div class="portfolio-project-image">${image}</div>`);
    const link = href ? `<a class="portfolio-project-link" ${attrs}>Visit website <span aria-hidden="true">↗</span></a>` : '';
    return [
      `          <article class="portfolio-project" aria-labelledby="project-${id}">`,
      preview && '            ' + preview,
      '            <div class="portfolio-project-details">',
      `              <p class="portfolio-industry">${escapeHtml(industry)}</p>`,
      `              <h2 id="project-${id}">${title}</h2>`,
      `              <p>${escapeHtml(description)}</p>`,
      link && '              ' + link,
      '            </div>',
      '          </article>',
    ].filter(Boolean).join('\n');
  }).join('\n');
}

const skippedDirs = new Set([
  'node_modules', 'vendor', 'venv', 'dist', 'dist-site', 'build', 'coverage', 'playwright-report',
  'test-results', 'website-scrape', 'artifacts', 'output', 'assets', 'images', 'docs', 'reports', 'tmp',
  'tests', 'e2e', 'functions', 'mcp-server', 'src', 'scripts', 'public', 'firebase-public',
  'demo-hosting', 'firebase-staging', 'hostinger-public',
]);

function optionalText(file) {
  const metadata = lstatSync(file, { throwIfNoEntry: false });
  return metadata?.isFile() ? readFileSync(file, 'utf8') : '';
}

function jsonMetadata(file) {
  try {
    return JSON.parse(optionalText(file)) ?? {};
  } catch (error) {
    if (error instanceof SyntaxError) return {};
    throw error;
  }
}

function scanProjects(source) {
  const rows = [];
  function visit(folder, depth) {
    const contents = readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    const files = new Set(contents.filter(item => item.isFile()).map(item => item.name));
    const entry = ['index.html', 'index.htm', 'index.php', 'public/index.html', 'firebase-public/index.html']
      .find(file => {
        if (!file.includes('/')) return files.has(file);
        return contents.some(item => item.name === dirname(file) && item.isDirectory()) &&
          lstatSync(join(folder, file), { throwIfNoEntry: false })?.isFile();
      });
    const hasConfig = ['package.json', 'firebase.json', 'vercel.json', 'BUILD_PLAN.md'].some(file => files.has(file));
    const folderPath = relative(source, folder);
    const container = depth === 1 && ['Old', 'Backups'].includes(basename(folder));
    if (depth > 0 && !container && (entry || hasConfig || depth === 1 || (depth === 2 && dirname(folderPath) === 'Old'))) {
      const pkg = jsonMetadata(join(folder, 'package.json'));
      const config = jsonMetadata(join(folder, 'firebase.json'));
      const firebase = jsonMetadata(join(folder, '.firebaserc'));
      const html = /\.html?$/.test(entry ?? '') ? optionalText(join(folder, entry)) : '';
      const title = html.match(/<title(?:\s[^>]*)?>([^<]*)<\/title>/i)?.[1].trim().slice(0, 160);
      const canonical = [...html.matchAll(/<link\s[^>]*>/gi)]
        .find(([tag]) => /\brel=["']canonical["']/i.test(tag))?.[0]
        .match(/\bhref=["']([^"']+)["']/i)?.[1];
      const hostingSites = [config.hosting ?? []].flat().flatMap(({ site, target }) => {
        if (site) return [site];
        if (!target) return [];
        return Object.values(firebase.targets ?? {}).flatMap(value => value.hosting?.[target] ?? []);
      });
      const technologies = ['astro', 'next', 'nuxt', 'react', 'react-native', 'svelte', 'vite', 'typescript', 'firebase']
        .filter(name => Object.hasOwn(pkg.dependencies ?? {}, name) || Object.hasOwn(pkg.devDependencies ?? {}, name));
      if (entry && !technologies.length) technologies.push(entry.endsWith('.php') ? 'PHP' : 'HTML');
      const evidence = Object.fromEntries(Object.entries({
        entry, title, package: pkg.name, stack: technologies,
        urlCandidates: [...new Set([canonical, ...hostingSites.map(site => 'https://' + site + '.web.app/')].map(publicUrl).filter(Boolean))],
        markers: [...files].filter(name => ['README.md', 'BUILD_PLAN.md', 'firebase.json', 'package.json', 'vercel.json'].includes(name)),
      }).filter(([, value]) => value !== undefined));
      rows.push({ path: folderPath, ...evidence });
    }
    for (const item of contents) {
      const child = join(folder, item.name);
      if (item.isSymbolicLink() && (depth === 0 || container)) {
        rows.push({ path: relative(source, child), kind: 'symlink (target not scanned)' });
      } else if (container && item.isFile() && /\.(?:zip|tar|tar\.gz|tgz)$/i.test(item.name)) {
        rows.push({ path: relative(source, child), kind: 'archive' });
      } else if (item.isDirectory() && !item.name.startsWith('.') && !skippedDirs.has(item.name) &&
          !/^(?:dist-|node_modules|venv|__)/.test(item.name)) {
        visit(child, depth + 1);
      }
    }
  }
  visit(source, 0);
  if (!rows.length) throw new Error('Website source yielded no project candidates.');
  return rows;
}

function writeChanged(file, text, mode) {
  if (optionalText(file) === text) return;
  const temporary = file + '.' + randomUUID();
  writeFileSync(temporary, text, { mode, flag: 'wx' });
  try {
    renameSync(temporary, file);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

const { values } = parseArgs({ options: { check: { type: 'boolean' }, source: { type: 'string' } } });
const entries = JSON.parse(readFileSync(join(repo, 'content/portfolio.json'), 'utf8'));
const html = readFileSync(portfolio, 'utf8');
const [before, ...rest] = html.split(begin);
const [oldCards, ...after] = (rest[0] ?? '').split(end);
if (rest.length !== 1 || after.length !== 1 || oldCards === undefined || html.indexOf(end) < html.indexOf(begin)) {
  throw new Error('Portfolio page must contain one ordered pair of generation markers.');
}
const updated = before + begin + '\n' + renderCards(entries) + '\n' + end + after[0];

if (values.check) {
  if (html !== updated) throw new Error('Portfolio markup is stale. Run npm run portfolio:refresh.');
} else {
  const source = values.source ?? '/Volumes/Seagate Portable Drive/Local Repositories/Websites';
  const rows = scanProjects(source);
  const stateDir = join(homedir(), '.local', 'state', 'hsst-portfolio');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeChanged(join(stateDir, 'discovery.json'), JSON.stringify(rows, null, 2) + '\n', 0o600);
  writeChanged(portfolio, updated, 0o644);
  console.log(`${entries.length} approved projects. ${rows.length} candidates in ${stateDir}/discovery.json.`);
}
