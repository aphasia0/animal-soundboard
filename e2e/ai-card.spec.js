import { test, expect } from '@playwright/test';
import {
  mockPublicContent,
  mockSupabaseAuth,
  TEST_USER,
} from './helpers/supabase-mock.js';

const CATEGORY = {
  id: 'b6bbbe43-4f4d-4e70-bc18-530591997121',
  user_id: TEST_USER.id,
  name: 'I miei draghi',
  emoji: '🐉',
  created_at: new Date().toISOString(),
};

const CARD = {
  id: '123e4567-e89b-12d3-a456-426614174000',
  category_id: CATEGORY.id,
  user_id: TEST_USER.id,
  name: 'Drago',
  image_url: '/animals-nocircle/lion.svg',
  sound_url: 'synth:pianoforte',
  created_at: new Date().toISOString(),
};

async function mockUserCategory(page) {
  await page.route('**/rest/v1/user_categories**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([{ ...CATEGORY, user_cards: [{ count: 0 }] }]),
    })
  );
}

async function login(page) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Accedi' }).click();
  await page.fill('input[type=email]', TEST_USER.email);
  await page.fill('input[type=password]', 'valid-password');
  await page.locator('.submit-btn').click();
  await expect(page.locator('[data-tooltip="Account"]')).toBeVisible();
}

test.describe('creazione card AI', () => {
  test('un utente anonimo non vede il pulsante nella categoria', async ({ page }) => {
    await mockPublicContent(page);
    await page.goto(`/category/${CATEGORY.id}`);

    await expect(page.getByText('Nessuna card ancora')).toBeVisible();
    await expect(page.getByRole('button', { name: /Crea con AI/ })).toHaveCount(0);
  });

  test('utente loggato: nome + prompt, effects e card selezionata', async ({ page }) => {
    let cards = [];
    const createRequests = [];
    const statusRequests = [];

    await mockSupabaseAuth(page);
    await mockUserCategory(page);

    await page.route('**/rest/v1/user_cards**', (route) => {
      if (route.request().method() !== 'GET') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(cards),
      });
    });

    await page.route('**/webhook/soundpad-card-app', async (route) => {
      const cors = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
      };
      if (route.request().method() === 'OPTIONS') {
        return route.fulfill({ status: 204, headers: cors });
      }
      const respond = (status, payload) =>
        route.fulfill({
          status,
          headers: { ...cors, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });

      const body = route.request().postDataJSON();
      if (body.action === 'quota') {
        return respond(200, { ok: true, limit: 5, used: 0, remaining: 5 });
      }
      if (body.action === 'create') {
        createRequests.push(body);
        return respond(202, {
          ok: true,
          requestId: body.requestId,
          status: 'pending',
          quota: { limit: 5, used: 1, remaining: 4 },
        });
      }
      if (body.action === 'status') {
        statusRequests.push(body);
        cards = [CARD];
        return respond(200, {
          ok: true,
          requestId: body.requestId,
          status: 'succeeded',
          cardId: CARD.id,
          quota: { limit: 5, used: 1, remaining: 4 },
        });
      }
      return respond(400, { ok: false, error: 'azione inattesa' });
    });

    await login(page);
    await page.goto(`/category/${CATEGORY.id}`);

    await expect(page.getByText('Nessuna card ancora')).toBeVisible();
    await page.getByRole('button', { name: /Crea con AI/ }).click();

    const modal = page.locator('.modal');
    await expect(modal.getByRole('heading', { name: '✨ Crea con AI' })).toBeVisible();
    await expect(modal.getByText(/Ti restano 5 card oggi/)).toBeVisible();

    await modal.getByPlaceholder('Es. Drago').fill('Drago');
    await modal
      .getByPlaceholder(/Un piccolo drago verde/)
      .fill('Un piccolo drago verde che sputa una fiammella');

    await modal.getByRole('button', { name: 'Crea card', exact: true }).click();

    await expect(page.locator('.item-name')).toHaveText('Drago', { timeout: 15000 });
    await expect(page.locator('.modal')).toHaveCount(0);

    expect(createRequests).toHaveLength(1);
    expect(createRequests[0]).toMatchObject({
      action: 'create',
      name: 'Drago',
      prompt: 'Un piccolo drago verde che sputa una fiammella',
      categoryId: CATEGORY.id,
    });
    expect(createRequests[0].requestId).toBeTruthy();
    expect(statusRequests[0].requestId).toBe(createRequests[0].requestId);
  });
});