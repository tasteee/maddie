import { test, expect } from './fixtures/maddie';

// The section options menu: short labels, one Insert row, Duplicate and Delete side by side,
// and clearing the name removes the label (#110 and Shane's menu notes).
test.describe('section menu', () => {
  test.beforeEach(async ({ maddie, mockApi }) => {
    void mockApi;
    await maddie.page.setViewportSize({ width: 1440, height: 820 });
    await maddie.goto('/');
    const sections = maddie.page.locator('maddie-sections');
    if ((await sections.locator('.section-dot').count()) === 0) {
      await sections.getByRole('button', { name: 'Add section label' }).click();
      await maddie.page.keyboard.press('Escape');
    }
  });

  test('shows the slim set of actions', async ({ page }) => {
    const sections = page.locator('maddie-sections');
    await sections.locator('.section-dot').first().click();
    const menu = sections.getByRole('dialog', { name: 'Section options' });
    await expect(menu).toBeVisible();
    for (const name of ['Select notes', 'Select notes in all tracks', 'Split in half', 'Insert empty section before',
      'Insert empty section after', 'Duplicate', 'Delete']) {
      await expect(menu.getByRole('button', { name, exact: true })).toBeVisible();
    }
    await expect(menu.getByRole('button', { name: 'Remove section label' })).toHaveCount(0);
  });

  test('clearing the name removes the label', async ({ page }) => {
    const sections = page.locator('maddie-sections');
    const before = await sections.locator('.section-dot').count();
    await sections.locator('.section-dot').first().click();
    const input = sections.getByRole('textbox', { name: 'Section name' });
    await input.fill('');
    await input.press('Enter');
    await expect(sections.locator('.section-dot')).toHaveCount(before - 1);
  });
});
