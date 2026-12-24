import { test, expect } from './fixtures/maddie';

// Issue #106: a folded side panel opens from anywhere on its strip, including its label text.
test.describe('folded side panels', () => {
  test.beforeEach(async ({ maddie, mockApi }) => {
    void mockApi;
    await maddie.page.setViewportSize({ width: 1440, height: 820 });
    await maddie.goto('/');
  });

  test('clicking the Chords label opens the folded Chords panel', async ({ page }) => {
    const panel = page.locator('maddie-chords');
    const fold = panel.getByRole('button', { name: 'Fold chords' });
    if (await fold.isVisible()) await fold.click();
    const strip = panel.locator('section.strip');
    await expect(strip).toBeVisible();
    await strip.locator('.strip-title').click();
    await expect(panel.getByRole('button', { name: 'Fold chords' })).toBeVisible();
    // The open header no longer repeats the key in a pill next to the title.
    await expect(panel.locator('.main-head .key-pill')).toHaveCount(0);
  });

  test('clicking the Suggestions label opens the folded Suggestions rail once', async ({ page }) => {
    const panel = page.locator('maddie-chords');
    const fold = panel.getByRole('button', { name: 'Fold suggestions' });
    if (await fold.isVisible()) await fold.click();
    const show = panel.getByRole('button', { name: 'Show suggestions' });
    await expect(show).toBeVisible();
    await panel.locator('.rail.isFolded .rail-title').click();
    await expect(panel.getByRole('button', { name: 'Fold suggestions' })).toBeVisible();
    // The fold button itself still opens it, and only once (its click bubbles to the strip).
    await panel.getByRole('button', { name: 'Fold suggestions' }).click();
    await panel.getByRole('button', { name: 'Show suggestions' }).click();
    await expect(panel.getByRole('button', { name: 'Fold suggestions' })).toBeVisible();
  });
});
