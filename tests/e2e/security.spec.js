import { test, expect } from '@playwright/test';

test('security navigation and inquiries work across screen sizes', async ({ page }) => {
  for (const width of [375, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/');
    await expect(page.locator('.service-stack-card a[href="security.html"]')).toBeVisible();
    const security = page.locator('.nav-menu a[href="security.html"]');
    if (await page.locator('.nav-toggle').isVisible()) await page.locator('.nav-toggle').click();
    await page.locator('.nav-disclosure > summary').click();
    await security.click();
    await expect(page).toHaveURL(/security\.html$/);
    await expect(page.locator('.nav-menu a[aria-current="page"]')).toHaveText('Security');
    await expect(page.locator('.security-card')).toHaveCount(6);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.locator('.skip-link').focus();
    await expect(page.locator('.skip-link')).toBeVisible();
  }
  const buttons=page.getByRole('link', { name: 'Discuss Your Security Needs' });
  await expect(buttons).toHaveCount(2);
  for (const button of await buttons.all()) await expect(button).toHaveAttribute('href','contact.html?service=security-management');
  await buttons.first().focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#interest')).toHaveValue('security-management');
  await page.evaluate(() => {
    window.Database.submitLeadToCRM = async lead => { window.__securityLead=lead; return { success:true }; };
  });
  await page.locator('#contactForm button[type="submit"]').click();
  expect(await page.evaluate(() => window.__securityLead)).toBeUndefined();
  await page.locator('#firstName').fill('Test');
  await page.locator('#lastName').fill('Visitor');
  await page.locator('#email').fill('test@example.com');
  await page.locator('#message').fill('Please help review our workspace and network security.');
  await page.locator('#privacy').check();
  await page.locator('#contactForm button[type="submit"]').click();
  await expect.poll(() => page.evaluate(() => window.__securityLead?.interest)).toBe('security-management');
});
