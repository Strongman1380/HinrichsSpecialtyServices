import { lookup } from 'node:dns/promises';
import { connect } from 'node:tls';
import { performance } from 'node:perf_hooks';
import { SITE_ORIGIN } from '../src/scripts/site-pages.js';

const site = new URL(SITE_ORIGIN);
const timeoutMs = 8_000;
const contactedAt = new Date().toISOString();
const excludedPath = /^\/(?:crm|api|submissions|enrollment|referral-intake|dv-weekly-payment|success)(?:\/|\.html$|$)/i;
const externalHosts = new Set([
  'ab-lawn-pros.web.app',
  'coaching-with-michelle.web.app',
  'general-exteriors-lincoln.web.app',
  'privacy-fence-construction.web.app',
  'renewed-horizon.web.app',
  'yorktherapists.web.app',
  'www.facebook.com',
  'www.linkedin.com',
]);

async function checkHttp(url, { method = 'GET', readBody = false } = {}) {
  const started = performance.now();
  try {
    const res = await fetch(url, { method, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    const responseMs = Math.round(performance.now() - started);
    const body = readBody && res.ok ? await res.text() : '';
    if (!body) await res.body?.cancel();
    return { status: res.status, responseMs, location: res.headers.get('location'), body };
  } catch (error) {
    return { status: null, error: error.cause?.code || error.name, body: '' };
  }
}

async function batch(values, run) {
  const items = [...values];
  const results = [];
  for (let index = 0; index < items.length; index += 5) {
    results.push(...await Promise.all(items.slice(index, index + 5).map(run)));
  }
  return results;
}

function checkTls(host) {
  return new Promise(resolve => {
    const socket = connect({ host, port: 443, servername: host, rejectUnauthorized: true });
    socket.setTimeout(timeoutMs, () => socket.destroy(Object.assign(new Error('TLS timeout'), { code: 'TIMEOUT' })));
    socket.once('error', error => resolve({ valid: false, error: error.code }));
    socket.once('secureConnect', () => {
      const certificate = socket.getPeerCertificate();
      const expiresAt = new Date(certificate.valid_to).toISOString();
      resolve({
        valid: socket.authorized,
        expiresAt,
        daysRemaining: Math.floor((Date.parse(expiresAt) - Date.now()) / 86_400_000),
      });
      socket.end();
    });
  });
}

function readAttribute(tag, name) {
  const match = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return match?.[1] ?? match?.[2] ?? match?.[3];
}

function publicUrl(value, base) {
  if (!value || value.startsWith('#')) return null;
  try {
    const url = new URL(value.replaceAll('&amp;', '&'), base);
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;
    url.search = '';
    url.hash = '';
    return url;
  } catch {
    return null;
  }
}

function inspectPage(body, url, links, images, external) {
  for (const tag of body.match(/<(?:a|img|source)\b[^>]*>/gi) ?? []) {
    const anchor = /^<a\b/i.test(tag);
    const candidates = anchor
      ? [readAttribute(tag, 'href')]
      : [readAttribute(tag, 'src'), ...(readAttribute(tag, 'srcset') ?? '').split(',').map(part => part.trim().split(/\s+/)[0])];
    for (const candidate of candidates) {
      const target = publicUrl(candidate, url);
      if (!target || excludedPath.test(target.pathname)) continue;
      if (target.origin === site.origin) (anchor ? links : images).add(target.href);
      else if (anchor && externalHosts.has(target.hostname)) external.add(target.href);
    }
  }

  const canonical = (body.match(/<link\b[^>]*>/gi) ?? [])
    .find(tag => readAttribute(tag, 'rel')?.toLowerCase() === 'canonical');
  const schema = [...body.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter(([, tag]) => readAttribute(tag, 'type') === 'application/ld+json');
  let invalidJsonLd = 0;
  for (const [, , json] of schema) {
    try { JSON.parse(json); } catch { invalidJsonLd++; }
  }
  return {
    canonical: canonical ? readAttribute(canonical, 'href') ?? null : null,
    jsonLdBlocks: schema.length,
    invalidJsonLd,
  };
}

async function checkHead(url, internal) {
  const head = await checkHttp(url, { method: 'HEAD' });
  const res = internal && [403, 405].includes(head.status) ? await checkHttp(url) : head;
  return { url, status: res.status, ...(res.error && { error: res.error }) };
}

export async function websiteHealth() {
  const home = site.href;
  const contact = new URL('/contact.html', site).href;
  const sitemapUrl = new URL('/sitemap.xml', site).href;
  const robotsUrl = new URL('/robots.txt', site).href;
  const start = new URL(home);
  start.protocol = 'http:';
  const [dns, tls, startResult, feed, robots] = await Promise.all([
    lookup(site.hostname, { all: true }).then(
      answers => ({ resolved: answers.length > 0, records: answers.length }),
      error => ({ resolved: false, error: error.code }),
    ),
    checkTls(site.hostname),
    checkHttp(start),
    checkHttp(sitemapUrl, { readBody: true }),
    checkHttp(robotsUrl, { readBody: true }),
  ]);

  const fromSitemap = [...new Set([...feed.body.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/gi)]
    .map(([, value]) => publicUrl(value, sitemapUrl))
    .filter(url => url?.origin === site.origin && !excludedPath.test(url.pathname))
    .map(url => url.href))];
  const urls = new Set([home, contact, ...fromSitemap]);
  const links = new Set();
  const images = new Set();
  const external = new Set();
  let contactForm = false;
  const pages = await batch([...urls].slice(0, 40), async url => {
    const { body, location, ...http } = await checkHttp(url, { readBody: true });
    if (url === contact) contactForm = /<form\b[^>]*\bid=["']contactForm["']/i.test(body);
    return { url, ...http, ...(body && inspectPage(body, url, links, images, external)) };
  });
  const checkedUrls = new Set(pages.map(({ url }) => url));
  const [internalResults, imageResults, externalResults] = await Promise.all([
    batch([...links].filter(url => !checkedUrls.has(url)).sort().slice(0, 80), url => checkHead(url, true)),
    batch([...images].sort().slice(0, 120), url => checkHead(url, true)),
    batch([...external].sort().slice(0, 20), url => checkHead(url, false)),
  ]);
  const isMissing = ({ status }) => status === 404 || status === 410;
  const isInconclusive = row => !isMissing(row) && (row.status === null || row.status < 200 || row.status >= 300);

  return {
    checkedAt: contactedAt,
    origin: site.origin,
    dns,
    tls,
    redirect: { status: startResult.status, target: startResult.location ?? null },
    homepage: pages.find(({ url }) => url === home),
    sitemap: { status: feed.status, publicUrls: fromSitemap.length },
    robots: { status: robots.status, advertisesSitemap: robots.body.includes(sitemapUrl) },
    contactForm: { renderedInHtml: contactForm },
    pages,
    links: {
      internalChecked: internalResults.length,
      brokenInternal: internalResults.filter(isMissing),
      internalInconclusive: internalResults.filter(isInconclusive),
      imagesChecked: imageResults.length,
      missingImages: imageResults.filter(isMissing),
      imagesInconclusive: imageResults.filter(isInconclusive),
      externalChecked: externalResults.length,
      brokenExternal: externalResults.filter(isMissing),
      externalInconclusive: externalResults.filter(isInconclusive),
    },
  };
}

const result = await websiteHealth();
console.log(JSON.stringify(result, null, 2));
