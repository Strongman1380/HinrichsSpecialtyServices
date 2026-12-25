import { test, expect } from '@playwright/test';

for (const [file, service] of [['grant-writing.html', 'grant-writing'], ['security.html', 'security-management']]) {
  test(`both ${file} inquiry links preselect and submit the correct service`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
    for (const index of [0, 1]) {
      await page.goto(`/${file}`);
      const links = page.locator(`a[href="contact.html?service=${service}"]`);
      await expect(links).toHaveCount(2);
      await links.nth(index).click();
      await expect(page.locator('#interest')).toHaveValue(service);
      await page.evaluate(() => {
        window.Database.submitLeadToCRM = async lead => {
          window.__inquiryLead = lead;
          return { success: true };
        };
      });
      await page.locator('#contactForm button[type="submit"]').click();
      expect(await page.evaluate(() => window.__inquiryLead)).toBeUndefined();
      await page.locator('#firstName').fill('Test');
      await page.locator('#lastName').fill('Visitor');
      await page.locator('#email').fill('test@example.com');
      await page.locator('#message').fill('Please help us understand the next steps for this service.');
      await page.locator('#privacy').check();
      await page.locator('#contactForm button[type="submit"]').click();
      await expect.poll(() => page.evaluate(() => window.__inquiryLead?.interest)).toBe(service);
    }
  });
}
