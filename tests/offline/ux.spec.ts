import { test, expect, type Page } from '@playwright/test';
import { place } from '../lib/frame';
import { faintEdges, focusWalk, lowContrast } from '../lib/a11y';

/**
 * Proposal: Avrana Media's components and layouts (?concept=ux, default off;
 * docs/design/proposals/2026-12-09-media-ux.md). The title sheet in place of the in-place preview,
 * quiet cards (art and two lines, no badge on the art), a "See all" card, a bar whose place names
 * itself, a words-only Library toolbar, one accent button, no spinner or shimmer. Chromium only.
 */
async function open(page: Page, search = '?concept=ux', hash = '') {
  await page.addInitScript(() => localStorage.setItem('wc-name', 'Robin'));
  await page.request.post('/__test__/arcade/up');
  await page.goto('/party/' + search + hash);
  await expect(page.locator('html')).toHaveAttribute('data-ready', 'true');
}

test('off by default: the preview opens in place, covers carry their corner, the toolbar is icons', async ({ page }) => {
  await open(page, '');
  await expect(page.locator('html')).not.toHaveAttribute('data-ux', /./);
  const card = page.locator('#home-great .avrana-card').first();
  await expect(card.locator('.seats')).toHaveCount(1);
  await card.click();
  await expect(page.locator('#home-preview')).toBeVisible();
  expect(await page.locator('#preview-sheet').evaluate((d: HTMLDialogElement) => d.open)).toBe(false);
  await place(page, 'library');
  await expect(page.locator('#utility #lib-filter')).toHaveCount(1);
  await expect(page.locator('#lib-words')).toHaveCount(0);
});

test('?concept=ux says "Proposal" on screen', async ({ page }) => {
  await open(page);
  await expect(page.locator('html')).toHaveAttribute('data-ux', 'on');
  await expect(page.locator('#concept-badge')).toHaveText('Proposal · media ux');
});

test('a rail card opens the title sheet: a modal dialog that takes focus and gives it back', async ({ page }) => {
  await open(page);
  const card = page.locator('#home-great .avrana-card').first();
  await expect(card).toHaveAttribute('aria-haspopup', 'dialog');
  const name = await card.getAttribute('data-game');
  await card.click();
  const sheet = page.locator('#preview-sheet');
  await expect(sheet).toBeVisible();
  expect(await sheet.evaluate((d: HTMLDialogElement) => d.open && d.matches(':modal'))).toBe(true);
  await expect(sheet.locator('#home-preview')).toBeVisible();
  await expect(page.locator('#preview-title')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();
  await expect(page.locator(`#home-great .avrana-card[data-game="${name}"]`)).toBeFocused();
  // the stage's Preview opens the same sheet, and its Close puts it away
  await page.locator('#stage-preview').click();
  await expect(sheet).toBeVisible();
  await sheet.locator('.close').click();
  await expect(sheet).toBeHidden();
  await expect(page.locator('#stage-preview')).toBeFocused();
});

test('quiet cards: art and two lines, no badge on the art; the fit is said in words when it does not fit', async ({ page }) => {
  await open(page);
  for (const sel of ['#home-great .avrana-card', '#home-recent .avrana-card']) {
    await expect(page.locator(`${sel} .seats`)).toHaveCount(0);
  }
  const first = page.locator('#home-great .avrana-card').first();
  await expect(first.locator('.m').first()).toContainText(/player/);
  // one line each, clamped visually; the full words stay in the accessible name
  expect(await first.locator('.t').evaluate((el) => getComputedStyle(el).whiteSpace)).toBe('nowrap');
  await expect(first).toHaveAttribute('aria-label', /player/);
  await place(page, 'library');
  await expect(page.locator('#games .avrana-tile').first()).toBeVisible();
  await expect(page.locator('#games .avrana-tile .seats')).toHaveCount(0);
});

test('the bar names only the place on screen; every tab keeps its name', async ({ page }) => {
  await open(page);
  for (const name of ['party', 'library', 'me', 'home'] as const) {
    await place(page, name);
    const words = await page.locator('#nav a').evaluateAll((els) => els.map((a) => {
      const w = a.querySelector('.w')!, box = w.getBoundingClientRect();
      return { current: a.hasAttribute('aria-current'), drawn: box.width > 2 && box.height > 2, text: a.textContent!.trim() };
    }));
    for (const w of words) {
      expect(w.drawn, `${name}: ${w.text}`).toBe(w.current);
      expect(w.text.length).toBeGreaterThan(1);
    }
  }
  await expect(page.locator('#nav a[data-go="library"]')).toHaveAccessibleName(/Library/);
});

test('the Library toolbar is words: Filters and View open their sheets', async ({ page }) => {
  await open(page);
  await place(page, 'library');
  const bar = page.locator('#lib-words');
  await expect(bar.locator('#lib-filter')).toBeVisible();
  await expect(bar.locator('#lib-filter')).toContainText('Filters');
  await expect(bar.locator('#lib-view')).toContainText('View');
  await expect(page.locator('#utility #lib-filter')).toHaveCount(0);
  await bar.locator('#lib-view').click();
  await expect(page.locator('#lib-views')).toBeVisible();
  await page.keyboard.press('Escape');
  await bar.locator('#lib-filter').click();
  await expect(page.locator('#lib-filters')).toBeVisible();
});

test('one accent button: the region’s main action wears purple; no spinner is drawn', async ({ page }) => {
  await open(page);
  // (no main action shows on this Home without a Party, so the token every btn-primary reads is checked, then one drawn)
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--color-primary').trim())).toBe('#b9a9e8');
  await page.locator('#home-great .avrana-card').first().click();
  const probe = await page.evaluate(() => { const b = document.createElement('button'); b.className = 'btn btn-primary'; document.getElementById('preview-sheet')!.append(b);
    const bg = getComputedStyle(b).backgroundColor; b.remove(); return bg; });
  expect(probe).toBe('rgb(185, 169, 232)');
  expect(await page.locator('#status .spin').evaluate((el) => getComputedStyle(el).display)).toBe('none');
});

test('the accessibility floor holds with the proposal on', async ({ page }) => {
  await open(page, '?concept=shape,ux');
  for (const name of ['home', 'party', 'library', 'me'] as const) {
    await place(page, name);
    expect(await lowContrast(page), name).toEqual([]);
    expect(await faintEdges(page), name).toEqual([]);
  }
  await place(page, 'home');
  expect((await focusWalk(page)).bad).toEqual([]);
  await page.locator('#home-great .avrana-card').first().click();
  expect(await lowContrast(page, '#preview-sheet')).toEqual([]);
});
