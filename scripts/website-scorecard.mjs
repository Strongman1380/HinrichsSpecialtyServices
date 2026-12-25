import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const sections = {
  Search: ['Impressions', 'Clicks', 'CTR (%)', 'Average position'],
  Traffic: ['Homepage visits', 'Monitored visits', 'Page views'],
  Local: ['Profile views', 'Call clicks', 'Website clicks', 'Direction requests'],
  Inquiries: ['New inquiry events'],
  Health: ['Observed uptime (%)', 'Confirmed broken links', 'Homepage response (ms)', 'URLs available', 'URLs checked'],
};
const statuses = ['verified', 'partial', 'pending', 'unavailable', 'not applicable'];

export function previousMonth(period) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new Error('Expected YYYY-MM period');
  const [year, month] = period.split('-').map(Number);
  return month === 1 ? `${String(year - 1).padStart(4, '0')}-12` : `${year}-${String(month - 1).padStart(2, '0')}`;
}

export function comparison(current, previous) {
  if (current == null || previous == null) return null;
  const difference = current - previous;
  return {
    absolute: Number(difference.toFixed(4)),
    percent: previous === 0 ? null : Number((100 * difference / previous).toFixed(2)),
    direction: difference === 0 ? 'unchanged' : difference > 0 ? 'up' : 'down',
  };
}

export function buildReport(client, input) {
  const prior = previousMonth(input.period);
  if (!/^[a-z\d][a-z\d-]*$/.test(client.id) || input.client !== client.id ||
      input.origin !== client.origin || new URL(client.origin).origin !== client.origin ||
      !client.origin.startsWith('https://')) throw new Error('Input does not match client origin and ID');
  if (input.prior !== prior) throw new Error('Prior period must be the previous calendar month');
  if (!['monthly', 'baseline', 'synthetic'].includes(input.mode)) throw new Error('Invalid report mode');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.asOf) || input.period >= input.asOf.slice(0, 7)) {
    throw new Error('Reporting period must precede the month of the source verification date');
  }
  const sourceSections = Object.entries(sections).map(([name, labels]) => {
    const source = input.sources[name];
    if (!source || !statuses.includes(source.status)) throw new Error(`Invalid ${name} status`);
    if (Object.keys(source.metrics ?? {}).some(key => !labels.includes(key))) throw new Error(`Unexpected ${name} metric`);
    const metrics = labels.map(label => {
      const values = source.metrics?.[label] ?? [null, null];
      if (!Array.isArray(values) || values.length !== 2 ||
          values.some(value => value !== null && (!Number.isFinite(value) || value < 0))) {
        throw new Error(`Expected two nonnegative numbers or null for ${label}`);
      }
      const [current, previous] = values;
      if (source.status !== 'verified' && previous !== null) throw new Error(`Prior ${name} figures require comparable verified windows`);
      if (['pending', 'unavailable', 'not applicable'].includes(source.status) && current !== null) {
        throw new Error(`Unavailable ${name} figure must be null`);
      }
      const delta = comparison(current, previous);
      return { label, current, previous, delta };
    });
    return { name, status: source.status, note: source.note ?? null, metrics };
  });
  return { client: client.id, origin: client.origin, business: client.business, period: input.period,
    prior, mode: input.mode, asOf: input.asOf, sections: sourceSections, interpretation: input.interpretation };
}

function generate(configPath, sourcePath, outDir) {
  if (!configPath || !sourcePath || !outDir || process.argv.length !== 5) {
    throw new Error('Usage: node scripts/website-scorecard.mjs CLIENT.json SOURCE.json OUTPUT_DIR');
  }
  const read = path => JSON.parse(readFileSync(path, 'utf8'));
  const report = buildReport(read(configPath), read(sourcePath));
  const output = resolve(outDir, report.client, report.mode === 'synthetic' ? 'synthetic' : 'published', report.period);
  const previousReport = join(output, 'report.json');
  if (existsSync(previousReport) && read(previousReport).origin !== report.origin) {
    throw new Error('Report output belongs to a different origin');
  }
  const scratch = mkdtempSync(join(tmpdir(), 'website-scorecard-'));
  try {
    copyFileSync(new URL('../notes/reporting/scorecard.typ', import.meta.url), join(scratch, 'scorecard.typ'));
    writeFileSync(join(scratch, 'report.json'), JSON.stringify(report, null, 2) + '\n');
    execFileSync('typst', ['compile', 'scorecard.typ', 'scorecard.pdf'], { cwd: scratch, stdio: 'inherit' });
    const pdfInfo = execFileSync('pdfinfo', [join(scratch, 'scorecard.pdf')], { encoding: 'utf8' });
    if (!/^Pages:\s+1\s*$/m.test(pdfInfo)) throw new Error('Scorecard exceeds the one-page limit');
    mkdirSync(output, { recursive: true });
    for (const file of ['report.json', 'scorecard.pdf']) copyFileSync(join(scratch, file), join(output, file));
    console.log(output);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    generate(...process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
