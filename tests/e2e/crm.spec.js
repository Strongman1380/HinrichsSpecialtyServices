import { expect, test } from '@playwright/test';

test.describe('same-origin CRM', () => {
  test('opens CRM login from the public mobile navigation', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await page.getByRole('button', { name: 'Toggle navigation menu' }).click();
    const loginLink = page.locator('.nav-menu a[href="/crm/login"]');
    await expect(loginLink).toBeVisible();
    await loginLink.click();
    await expect(page).toHaveURL(/\/crm\/login$/);
    await expect(page.getByRole('heading', { name: 'HSST Admin CRM' })).toBeVisible();
  });

  test('serves the branded CRM login from the website build', async ({ page }) => {
    await page.goto('/crm/');
    await expect(page).toHaveURL(/\/crm\/login$/);
    await expect(page.getByRole('heading', { name: /HSST Admin CRM/i })).toBeVisible();
    await expect(page.locator('img[alt="Hinrichs Specialty Services and Technology"]')).toBeVisible();
  });

  test('protects the Payments route when no administrator is signed in', async ({ page }) => {
    await page.goto('/crm/');
    await page.evaluate(() => {
      history.pushState({}, '', '/crm/payments');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await expect(page).toHaveURL(/\/crm\/login$/);
  });
});
