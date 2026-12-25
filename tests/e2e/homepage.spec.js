import { test, expect } from '@playwright/test';

test.describe('Homepage', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
  });

  test('should load successfully', async ({ page }) => {
    await expect(page).toHaveTitle(/Hinrichs Specialty Services/);
  });

  test('should display hero section', async ({ page }) => {
    const heroTitle = page.locator('.hero-title');
    await expect(heroTitle).toBeVisible();
    await expect(heroTitle).toContainText('handled');
  });

  test('should have working navigation', async ({ page }) => {
    await page.locator('a[href="digital-solutions.html"]:visible').first().click();
    await expect(page).toHaveURL(/digital-solutions/);
  });

  test('should display five service cards', async ({ page }) => {
    const panels = page.locator('.service-stack-card');
    await expect(panels).toHaveCount(5);
    await expect(panels.nth(3).getByRole('link', { name: 'Explore grant writing and research' })).toHaveAttribute('href', 'grant-writing.html');
  });

  test('grant-writing inquiries preselect the service', async ({ page }) => {
    await page.locator('.nav-menu a[href="grant-writing.html"]').click();
    await expect(page).toHaveURL(/grant-writing\.html$/);
    await expect(page.locator('.nav-menu a[aria-current="page"]')).toHaveText('Grant Writing');
    await expect(page.getByRole('link', { name: 'Send Us a Private Message' })).toHaveCount(2);
    for (const link of await page.getByRole('link', { name: 'Send Us a Private Message' }).all()) {
      await expect(link).toHaveAttribute('href', 'contact.html?service=grant-writing');
    }
    await page.getByRole('link', { name: 'Send Us a Private Message' }).first().click();
    await expect(page).toHaveURL(/contact\.html\?service=grant-writing$/);
    await expect(page.locator('#interest')).toHaveValue('grant-writing');
    await page.evaluate(() => {
      window.Database.submitLeadToCRM = async (lead) => {
        window.__grantLead = lead;
        return { success: true };
      };
    });
    await page.locator('#firstName').fill('Test');
    await page.locator('#lastName').fill('Visitor');
    await page.locator('#email').fill('test@example.com');
    await page.locator('#message').fill('I would like help exploring grant funding.');
    await page.locator('#privacy').check();
    await page.locator('#contactForm button[type="submit"]').click();
    await expect.poll(() => page.evaluate(() => window.__grantLead?.interest)).toBe('grant-writing');
  });

  test('should have accessible navigation', async ({ page }) => {
    const nav = page.locator('nav');
    await expect(nav).toBeVisible();
    await expect(page.locator('.nav-brand-image')).toHaveAttribute('alt', 'Hinrichs Specialty Services and Technology');
  });

  test('should handle mobile menu toggle', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 667 });

    const menuToggle = page.locator('.nav-toggle');
    await menuToggle.click();

    const navMenu = page.locator('.nav-menu');
    await expect(navMenu).toHaveClass(/active/);
    await navMenu.getByRole('link', { name: 'Grant Writing' }).click();
    await expect(page).toHaveURL(/grant-writing\.html$/);
    await menuToggle.click();
    await expect(navMenu.getByRole('link', { name: 'Grant Writing' })).toHaveAttribute('aria-current', 'page');
  });

  test('should have skip to main content link', async ({ page }) => {
    const skipLink = page.locator('.skip-link');
    await skipLink.focus();
    await expect(skipLink).toBeVisible();
  });

  test('keeps Admin CRM on the same Hostinger origin', async ({ page }) => {
    const admin = page.locator('footer a[href="/crm/login"]');
    await expect(admin).not.toHaveAttribute('target', '_blank');
    expect(new URL(await admin.getAttribute('href'), page.url()).origin).toBe(new URL(page.url()).origin);
  });

  test('honors reduced motion', async ({ browser }) => {
    const context = await browser.newContext({ reducedMotion: 'reduce' });
    const reducedPage = await context.newPage();
    await reducedPage.goto('/');
    await expect(reducedPage.locator('.hero-title')).toBeVisible();
    expect(await reducedPage.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(true);
    await context.close();
  });
});
