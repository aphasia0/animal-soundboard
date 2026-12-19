import { test, expect } from '@playwright/test';
import { mockPublicContent } from './helpers/supabase-mock.js';

test.beforeEach(async ({ page }) => {
  await mockPublicContent(page);
});

async function enterFullscreen(page) {
  await page.goto('/animals');
  const normalName = await page.locator('.item-button.primary .item-name').textContent();
  await page.locator('.palette-btn[title="Tutto schermo"]').click();
  await expect(page.locator('.fullscreen-card')).toBeVisible();
  await expect(page.locator('.fullscreen-card-name')).toHaveText(normalName.trim());
  return normalName.trim();
}

test('mostra solo la card e richiede due tocchi per uscire', async ({ page }) => {
  await enterFullscreen(page);

  // La vista immersiva non lascia toolbar, progressi o altre card nel DOM.
  await expect(page.locator('.center-btns')).toHaveCount(0);
  await expect(page.locator('.progress-container')).toHaveCount(0);
  await expect(page.locator('.fullscreen-card')).toHaveCount(1);

  const exit = page.locator('.fullscreen-exit-button');
  await exit.click();
  await expect(page.locator('.fullscreen-exit-hint')).toHaveText(
    'Premi ancora per uscire'
  );
  await expect(page.locator('.fullscreen-card')).toBeVisible();

  await exit.click();
  await expect(page.locator('.fullscreen-card')).toHaveCount(0);
  await expect(page.locator('.center-btns')).toBeVisible();
});

test('il primo tocco di uscita si disarma dopo tre secondi', async ({ page }) => {
  await enterFullscreen(page);

  const exit = page.locator('.fullscreen-exit-button');
  await exit.click();
  await expect(page.locator('.fullscreen-exit-hint')).toBeVisible();

  await page.waitForTimeout(3200);
  await expect(page.locator('.fullscreen-exit-hint')).toHaveCount(0);

  // Ora serve di nuovo la coppia di tocchi: un tocco non esce.
  await exit.click();
  await expect(page.locator('.fullscreen-card')).toBeVisible();
  await exit.click();
  await expect(page.locator('.fullscreen-card')).toHaveCount(0);
});