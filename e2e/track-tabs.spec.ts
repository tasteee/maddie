import { test, expect } from './fixtures/maddie';

// Issue #70: overflowing track tabs scroll sideways with the wheel, and edge carets reveal one tab per click.
test.describe('track tab overflow', () => {
  test.beforeEach(async ({ maddie, mockApi }) => {
    void mockApi;
    const { page } = maddie;
    await page.setViewportSize({ width: 1000, height: 720 });
    await maddie.goto('/');
    const tabs = page.locator('maddie-tracks [role="tab"]');
    const menuItem = page.getByRole('menuitem', { name: 'MIDI track' });
    const startCount = await tabs.count();
    for (let index = 1; index <= 12; index += 1) {
      await maddie.addMidiTrack();
      // Let the add-track menu finish closing before it opens again.
      await expect(tabs).toHaveCount(startCount + index);
      await expect(menuItem).toBeHidden();
    }
  });

  test('wheel and carets scroll the tabs', async ({ page }) => {
    const strip = page.locator('maddie-tracks .tabs');
    const startEdge = page.locator('maddie-tracks .edge-start');
    const endEdge = page.locator('maddie-tracks .edge-end');
    const scrollLeft = () => strip.evaluate((el) => el.scrollLeft);
    // Caret clicks smooth-scroll, so read positions only once the strip has stopped moving.
    const settle = () => expect.poll(async () => {
      const before = await scrollLeft();
      await page.waitForTimeout(150);
      return before === (await scrollLeft());
    }).toBe(true);

    await expect.poll(() => strip.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
    await strip.evaluate((el) => el.scrollTo({ left: 0 }));
    await expect(endEdge).toHaveAttribute('data-visible', '');
    await expect(startEdge).not.toHaveAttribute('data-visible', '');

    // A vertical wheel over the tabs moves them sideways.
    await strip.hover();
    await page.mouse.wheel(0, 240);
    await expect.poll(scrollLeft).toBeGreaterThan(0);
    await expect(startEdge).toHaveAttribute('data-visible', '');

    // Each end caret click brings the next cut-off tab fully clear of the fade.
    await strip.evaluate((el) => el.scrollTo({ left: 0 }));
    await expect(startEdge).not.toHaveAttribute('data-visible', '');
    for (let click = 0; click < 2; click += 1) {
      await settle();
      const hiddenIndex = await strip.evaluate((el) => {
        const bounds = el.getBoundingClientRect();
        const edge = el.parentElement!.querySelector<HTMLElement>('.edge-end')!.offsetWidth;
        const slots = Array.from(el.querySelectorAll('.tab-slot'));
        return slots.findIndex((slot) => slot.getBoundingClientRect().right > bounds.right - edge + 1);
      });
      expect(hiddenIndex).toBeGreaterThan(-1);
      await endEdge.click();
      await expect.poll(() => strip.evaluate((el, index) => {
        const bounds = el.getBoundingClientRect();
        const edge = el.parentElement!.querySelector<HTMLElement>('.edge-end')!.offsetWidth;
        const rect = el.querySelectorAll('.tab-slot')[index].getBoundingClientRect();
        return rect.left >= bounds.left - 1 && rect.right <= bounds.right - edge + 1;
      }, hiddenIndex)).toBe(true);
    }

    // The start caret walks back to the first tab, then its fade goes away.
    // Clicking mid-scroll could land just as the fade hides at the start, so wait for each scroll to finish.
    await settle();
    await expect(startEdge).toHaveAttribute('data-visible', '');
    for (let click = 0; click < 20; click += 1) {
      await settle();
      const isShowing = (await startEdge.getAttribute('data-visible')) !== null;
      if (!isShowing) break;
      const before = await scrollLeft();
      await startEdge.click();
      await expect.poll(scrollLeft).toBeLessThan(before);
    }
    await expect.poll(scrollLeft).toBe(0);
    await expect(startEdge).not.toHaveAttribute('data-visible', '');
  });
});
