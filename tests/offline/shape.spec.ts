import { test, expect, type Page } from '@playwright/test';
import { place } from '../lib/frame';
import { faintEdges, focusWalk, lowContrast } from '../lib/a11y';

/**
 * Proposal: Shape v2 and matte chrome (?concept=shape, default off; docs/UI-DESIGN-SYSTEM.md). The
 * visual decisions Avrana Media made after Party adopted Concept K: one corner scale by role
 * (4 · 8 · 12 · 20), no pills, no glass, panels on a shade with no outline, and a cream focus ring.
 * Off by default, said on screen while on. Computed styles, in Chromium only.
 */
async function open(page: Page, search = '') {
  await page.addInitScript(() => localStorage.setItem('wc-name', 'Robin'));
  await page.request.post('/__test__/arcade/up');
  await page.goto('/party/' + search);
  await expect(page.locator('html')).toHaveAttribute('data-ready', 'true');
}

/** Every visible element's corner radius (px) and what it is, with its own height, in one place. */
const corners = (page: Page) => page.evaluate(() => [...document.querySelectorAll('#main *, #concept-badge')]
  .filter((el) => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden')
  .map((el) => {
    const cs = getComputedStyle(el), box = el.getBoundingClientRect();
    return { what: `${el.tagName.toLowerCase()}#${el.id}.${el.className.toString().trim().split(/\s+/).slice(0, 2).join('.')}`,
      radius: parseFloat(cs.borderTopLeftRadius) || 0, raw: cs.borderTopLeftRadius, w: box.width, h: box.height };
  }));

test('off by default: no shape attribute and no proposal mark', async ({ page }) => {
  await open(page);
  await expect(page.locator('html')).not.toHaveAttribute('data-shape', /./);
  await expect(page.locator('#concept-badge')).toBeHidden();
});

test('?concept=shape says "Proposal" on screen, and can be on with motion', async ({ page }) => {
  await open(page, '?concept=shape');
  await expect(page.locator('html')).toHaveAttribute('data-shape', 'v2');
  await expect(page.locator('#concept-badge')).toBeVisible();
  await expect(page.locator('#concept-badge')).toHaveText('Proposal · shape v2');
  await open(page, '?concept=motion,shape');
  await expect(page.locator('#concept-badge')).toHaveText('Proposal · motion 600 ms · shape v2');
  await expect(page.locator('html')).toHaveAttribute('data-concept', 'motion');
});

test('nothing is glass: the shell is matte and opaque', async ({ page }) => {
  await open(page, '?concept=shape');
  const blurred = await page.evaluate(() => [...document.querySelectorAll('*')]
    .filter((el) => /blur/.test(getComputedStyle(el).backdropFilter || getComputedStyle(el).getPropertyValue('-webkit-backdrop-filter')))
    .filter((el) => el.getClientRects().length).map((el) => el.id || el.className.toString()));
  expect(blurred).toEqual([]);
  for (const id of ['#nav', '#utility']) {
    const bg = await page.locator(id).evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(bg, id).toBe('rgb(28, 28, 31)');
  }
});

test('one corner scale in every place: 0, 4, 8, 12, 20, or a circle for a face, a dot or a mark', async ({ page }) => {
  await open(page, '?concept=shape');
  const allowed = new Set([0, 4, 8, 12, 20]);
  for (const name of ['home', 'party', 'library', 'me'] as const) {
    await place(page, name);
    const off = (await corners(page)).filter((c) => {
      if (allowed.has(Math.round(c.radius))) return false;
      // a circle: a square box whose corner is half its side or more (faces, dots, wells, the ring)
      const circle = Math.abs(c.w - c.h) < 1 && (c.raw.endsWith('%') || c.radius >= c.w / 2 - 0.5);
      return !circle;
    });
    expect(off, name).toEqual([]);
  }
});

test('panels stand on the raised shade with no outline; fields keep their edge', async ({ page }) => {
  await open(page, '?concept=shape');
  await place(page, 'me');
  const group = page.locator('.avrana-group:visible').first();
  await expect(group).toBeVisible();
  expect(await group.evaluate((el) => [getComputedStyle(el).backgroundColor, getComputedStyle(el).borderTopColor]))
    .toEqual(['rgb(30, 30, 33)', 'rgba(0, 0, 0, 0)']);
  await place(page, 'library');
  const field = page.locator('#main input:visible').first();
  if (await field.count()) {
    expect(await field.evaluate((el) => getComputedStyle(el).borderTopColor)).not.toBe('rgba(0, 0, 0, 0)');
  }
});

test('the focus ring is cream, not purple, after a key', async ({ page }) => {
  await open(page, '?concept=shape');
  await page.keyboard.press('Tab');
  const ring = await page.evaluate(() => getComputedStyle(document.activeElement!).outlineColor);
  expect(ring).toBe('rgb(237, 234, 228)');
});

test('the accessibility floor holds with the proposal on: text 4.5:1 on the shade, edges 3:1, a ring at every stop', async ({ page }) => {
  await open(page, '?concept=shape');
  for (const name of ['home', 'party', 'library', 'me'] as const) {
    await place(page, name);
    expect(await lowContrast(page), name).toEqual([]);
    expect(await faintEdges(page), name).toEqual([]);
  }
  await place(page, 'home');
  expect((await focusWalk(page)).bad).toEqual([]);
});

test('views are text tabs: no edge or fill, the chosen one marked by a purple rule and aria-pressed', async ({ page }) => {
  await open(page, '?concept=shape');
  await place(page, 'library');
  const tabs = await page.locator('#game-views button').evaluateAll((els) => els.map((el) => {
    const cs = getComputedStyle(el), rule = getComputedStyle(el, '::after');
    return { pressed: el.getAttribute('aria-pressed'), edge: cs.borderTopWidth, fill: cs.backgroundColor,
      rule: rule.content !== 'none' ? rule.backgroundColor : null, h: el.getBoundingClientRect().height };
  }));
  expect(tabs.length).toBeGreaterThan(1);
  for (const t of tabs) {
    expect(t.edge).toBe('0px');
    expect(t.fill).toBe('rgba(0, 0, 0, 0)');
    expect(t.h).toBeGreaterThanOrEqual(44);
    expect(t.rule).toBe(t.pressed === 'true' ? 'rgb(185, 169, 232)' : null);
  }
});
