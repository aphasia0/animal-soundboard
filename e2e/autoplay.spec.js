import { test, expect } from '@playwright/test';
import { mockPublicContent } from './helpers/supabase-mock.js';

test.beforeEach(async ({ page }) => {
  await mockPublicContent(page);
});

test('autoplay plays the sound of the newly visible card', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      'user_settings',
      JSON.stringify({
        cardMode: 1,
        cardNavMode: 'linear',
        primaryColor: '#39ff14',
        secondaryColor: '#ff0000',
        maxTimeMs: 3000,
        playbackMode: 'autoplay',
        hasSettings: true,
      }),
    );

    // I suoni dei mock sono sintetizzati: registra le frequenze impostate sugli
    // oscillatori per capire quale strumento viene realmente avviato.
    window.__oscillatorFrequencies = [];
    const originalCreateOscillator = AudioContext.prototype.createOscillator;
    AudioContext.prototype.createOscillator = function (...args) {
      const oscillator = originalCreateOscillator.apply(this, args);
      const setFrequency = oscillator.frequency.setValueAtTime.bind(
        oscillator.frequency,
      );
      oscillator.frequency.setValueAtTime = (value, time) => {
        window.__oscillatorFrequencies.push(value);
        return setFrequency(value, time);
      };
      return oscillator;
    };
  });

  await page.goto('/animals');

  const card = page.locator('.item-button.primary');
  await expect(card.locator('.item-name')).toHaveText('Card Animali');
  if (test.info().project.use.hasTouch) await card.tap();
  else await card.click();

  await expect(card.locator('.item-name')).toHaveText('Card Animali 2', {
    timeout: 6000,
  });

  const frequencies = await page.evaluate(
    () => window.__oscillatorFrequencies,
  );
  // Il secondo mock usa synth:xilofono, che parte da 523.25 Hz e poi 587.33 Hz.
  // Il bug riavviava synth:pianoforte (261.63 Hz) sulla nuova card.
  expect(
    frequencies.some((frequency) => Math.abs(frequency - 587.33) < 0.01),
  ).toBe(true);
});