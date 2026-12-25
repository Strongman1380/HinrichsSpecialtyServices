// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const temporary = [];
afterEach(() => temporary.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })));

describe('full-stack release entry guards', () => {
  it.each(['deploy:crm', 'deploy:all'])('%s stops before invoking npm or Firebase deployment', script => {
    const directory = mkdtempSync(path.join(tmpdir(), 'hsst-deploy-guard-'));
    temporary.push(directory);
    const marker = path.join(directory, 'backend-invoked');
    for (const command of ['npm', 'firebase']) {
      const executable = path.join(directory, command);
      writeFileSync(executable, '#!/bin/sh\nprintf invoked > "$HSST_TEST_MARKER"\nexit 97\n');
      chmodSync(executable, 0o755);
    }
    const npm = path.join(path.dirname(process.execPath), 'npm');
    const result = spawnSync(npm, ['run', script], {
      cwd: process.cwd(), encoding: 'utf8', timeout: 15000,
      env: { PATH: [directory, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter), HSST_TEST_MARKER: marker, npm_config_cache: path.join(directory, 'cache'), CI: 'true' },
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Full-stack release is disabled');
    expect(existsSync(marker)).toBe(false);
  });

  it.each([
    ['website worktree', ['run', 'deploy:firebase']],
    ['CRM worktree', ['--prefix', 'HSP CRM', 'run', 'deploy:firebase']],
  ])('blocks standalone Firebase deployment from the %s', (label, args) => {
    const directory = mkdtempSync(path.join(tmpdir(), 'hsst-backend-guard-'));
    temporary.push(directory);
    const marker = path.join(directory, 'backend-invoked');
    for (const command of ['npm', 'firebase']) {
      const executable = path.join(directory, command);
      writeFileSync(executable, '#!/bin/sh\nprintf invoked > "$HSST_TEST_MARKER"\nexit 97\n');
      chmodSync(executable, 0o755);
    }
    const npm = path.join(path.dirname(process.execPath), 'npm');
    const result = spawnSync(npm, args, {
      cwd: process.cwd(), encoding: 'utf8', timeout: 15000,
      env: { PATH: [directory, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter), HSST_TEST_MARKER: marker, npm_config_cache: path.join(directory, 'cache'), CI: 'true' },
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Firebase deployment is disabled');
    expect(existsSync(marker)).toBe(false);
  });

  it('checks readiness in the production workflow before authentication and backend publication', () => {
    const workflow = readFileSync('.github/workflows/release.yml', 'utf8');
    const release = workflow.slice(workflow.indexOf('\n  release:\n'));
    const guard = release.indexOf('run: node scripts/check-full-release.mjs');
    const auth = release.indexOf('uses: google-github-actions/auth@v3');
    const backend = release.indexOf('npm run deploy:firebase');
    expect(guard).toBeGreaterThan(0);
    expect(auth).toBeGreaterThan(guard);
    expect(backend).toBeGreaterThan(auth);
  });
});
