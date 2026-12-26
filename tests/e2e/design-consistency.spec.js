import { test, expect } from '@playwright/test';
import { PUBLIC_PAGES } from '../../src/scripts/site-pages.js';

test.beforeEach(async ({ page, baseURL }) => {
  const origin = new URL(baseURL).origin;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin
    ? route.continue() : route.abort());
  await page.emulateMedia({ reducedMotion: 'reduce' });
});

for (const width of [320, 390, 768, 1440]) {
  test(`public design stays consistent at ${width}px`, async ({ page }, testInfo) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height: 1000 });
    for (const { file } of PUBLIC_PAGES) {
      await page.goto(`/${file}`);
      await expect(page.locator('main')).toBeVisible();
      await expect(page.locator('.header')).toHaveCount(1);
      await expect(page.locator('footer')).toHaveCount(1);
      const violations = await page.locator('main .btn, footer .btn').evaluateAll(buttons => buttons.flatMap(button => {
        const css = getComputedStyle(button);
        const box = button.getBoundingClientRect();
        if (!box.width || !box.height) return [];
        const problems = [];
        if (box.height < 48) problems.push('short target');
        if (css.borderRadius !== '8px') problems.push('different corner radius');
        if (css.fontSize !== '16px') problems.push('different label size');
        if (css.textDecorationLine !== 'none') problems.push('unexpected underline');
        if (button.matches('.btn-primary') && css.backgroundColor !== 'rgb(37, 99, 235)') problems.push('different primary color');
        return problems.map(problem => `${button.textContent.trim()}: ${problem}`);
      }));
      expect(violations, file).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), file).toBe(true);
      const clipped = await page.locator('main h1, main h2, main p, main a, main button, main input, main select, main textarea').evaluateAll(elements => elements.filter(element => {
        const rect = element.getBoundingClientRect();
        return rect.width && rect.height && getComputedStyle(element).visibility !== 'hidden'
          && (rect.left < -1 || rect.right > innerWidth + 1);
      }).map(element => element.textContent.trim().slice(0, 60)));
      expect(clipped, file).toEqual([]);
      await page.screenshot({ path: testInfo.outputPath(`${file}-${width}.png`), fullPage: true });
    }
  });
}

test('shared actions retain keyboard focus and disabled feedback', async ({ page }) => {
  await page.goto('/digital-solutions.html');
  const action = page.locator('main .btn-primary').first();
  await action.focus();
  await expect(action).toBeFocused();
  await expect(action).toHaveCSS('outline-style', 'solid');
  await expect(action).toHaveCSS('outline-width', '3px');
  await action.hover();
  await expect(action).toHaveCSS('transform', 'none');
  await expect(action).toHaveCSS('background-color', 'rgb(29, 78, 216)');
  const submit = page.locator('#submitRequestBtn');
  await submit.evaluate(button => { button.disabled = true; button.setAttribute('aria-busy', 'true'); });
  await expect(submit).toBeDisabled();
  await expect(submit).toHaveCSS('cursor', 'progress');
  await expect(submit).toHaveCSS('background-color', 'rgb(23, 37, 67)');
  await page.goto('/contact.html');
  const field = page.locator('#firstName');
  await field.focus();
  await expect(field).toHaveCSS('outline-style', 'solid');
  await expect(field).toHaveCSS('outline-width', '3px');
  await page.goto('/privacy.html');
  const inlineLink = page.locator('main p a').first();
  await expect(inlineLink).toHaveCSS('text-decoration-line', 'underline');
});

test('resource search remains usable and filters the visible articles', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/blog.html');
  const search = page.getByRole('searchbox', { name: 'Search resources' });
  await expect(search).toHaveCSS('min-height', '48px');
  await search.fill('five monthly');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.locator('.article-card:visible')).toHaveCount(1);
  await expect(page.locator('.article-card:visible')).toContainText('five monthly website hours');
  await search.fill('');
  await page.getByRole('button', { name: 'Operations', exact: true }).click();
  await expect(page.locator('.article-card:visible')).toHaveCount(2);
  expect(await page.locator('.article-card:visible').evaluateAll(cards => cards.map(card => card.dataset.category))).toEqual(['operations', 'operations']);
});
