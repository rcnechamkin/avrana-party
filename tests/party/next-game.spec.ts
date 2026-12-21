import { test, expect, type Page } from '@playwright/test';
import { lowContrast, unnamed } from '../lib/a11y';
import { openGame, place, sideways, smallTargets } from '../lib/frame';
import { arrive, endForEveryone, goQuiet, later, phone, post, version, view, type Phone } from '../lib/phones';

/**
 * Next-game suggestions (AVR-88; proposals.next_suggestions, on for this dev server only): several phones
 * suggest a title and approve each other's, on Party Home and over a round, and only the Host ever moves
 * the Party. home_in_round is on too, so that a member can browse during a round.
 * Tier 2: real Chromium and Party Core, simulated appliance, stub game pages. Not a phone (Tier 3, NOT RUN).
 */

let phones: Phone[] = [];
test.beforeEach(async ({ request }) => {
  phones = [];
  expect((await request.post('/__test__/party/reset')).status()).toBe(204);
});
test.afterEach(async () => { for (const p of phones) await p.context.close(); });

const rows = (page: Page) => page.locator('#next-list > li');
const layerOf = (page: Page) => page.frameLocator('iframe[title="Your Party"]');
const atGame = /\/games\/expo\/(\?.*)?$/;

test('three phones: suggest from a game’s page, approve on Home, one order for everyone, and the Host still chooses', async ({ browser }) => {
  const [ada, bob, cleo] = phones = [await phone(browser, 'Ada'), await phone(browser, 'Bob'), await phone(browser, 'Cleo')];
  for (const p of phones) await expect(p.page.locator('#next-up'), 'nothing suggested, nothing shown').toBeHidden();

  // Bob suggests from the game's own page; he is offered no start there
  await place(bob.page, 'library');
  let page = await openGame(bob.page, 'expo');
  await expect(page.getByRole('button', { name: 'Start for everyone' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Suggest EXPO for next' }).focus();
  await bob.page.keyboard.press('Enter');
  await expect(page.locator('[data-suggested]')).toHaveText('You suggested it. No approvals yet.');
  await expect(page.locator('[data-suggest="withdraw"]'), 'focus is on what took its place').toBeFocused();
  expect((await post(cleo, 'suggest', { game: 'bluff' })).status()).toBe(200);

  for (const p of [ada, cleo]) {
    await expect(rows(p.page)).toHaveCount(2);
    await expect(rows(p.page).nth(0)).toContainText('EXPO');           // equal: the earlier one first
    await expect(rows(p.page).nth(0)).toContainText('Bob suggested it');
  }
  // The Host approves BLUFF with the keyboard: it goes first on every phone, and focus stays with it
  const approve = rows(ada.page).filter({ hasText: 'BLUFF' }).getByRole('button', { name: 'Approve BLUFF, Cleo’s suggestion' });
  await approve.focus();
  await ada.page.keyboard.press('Space');
  await expect(approve).toHaveAttribute('aria-pressed', 'true');
  await expect(rows(ada.page).nth(0)).toContainText('1 approval: you');
  await expect(approve).toBeFocused();
  await place(bob.page, 'home');
  for (const p of phones) await expect(rows(p.page).nth(0)).toContainText('BLUFF');
  await expect(rows(bob.page).nth(0)).toContainText('1 approval: Ada');
  // ...and taken back
  await approve.click();
  await expect(approve).toHaveAttribute('aria-pressed', 'false');
  await expect(rows(bob.page).nth(0)).toContainText('EXPO');
  // Cleo sees Bob's title as his, and approves it from its page
  await place(cleo.page, 'library');
  page = await openGame(cleo.page, 'expo');
  await page.getByRole('button', { name: 'Approve EXPO, Bob’s suggestion' }).click();
  await expect(page.locator('[data-suggested]')).toHaveText('Bob suggested it. 1 approval: you.');

  // Nothing moved, and a guest's own start is refused; the Host starts something nobody suggested
  expect((await view(ada)).location.at).toBe('home');
  expect((await post(bob, 'session/launch', { game: 'expo', if_version: await version(bob) })).status()).toBe(403);
  await rows(ada.page).nth(0).getByRole('link', { name: 'EXPO' }).click();
  await expect(ada.page.locator('#game-detail').getByRole('button', { name: 'Start for everyone' })).toBeVisible();
  await expect(ada.page.locator('#game-detail [data-suggested]')).toHaveText('Bob suggested it. 1 approval: Cleo.');
  expect((await post(ada, 'session/launch', { game: 'arcade-gauntlet2', if_version: await version(ada) })).status()).toBe(200);
  expect((await view(bob)).suggestions).toEqual({ list: [], last: null });
});

test('one suggestion each: another replaces it, Home’s preview offers it, and removing it leaves nothing', async ({ browser }) => {
  const [ada, bob] = phones = [await phone(browser, 'Ada'), await phone(browser, 'Bob')];
  await bob.page.locator('#stage-preview').click();
  const facts = bob.page.locator('#home-preview'), first = await facts.locator('#preview-title').innerText();
  await facts.getByRole('button', { name: `Suggest ${first} for next` }).click();
  await expect(rows(ada.page)).toHaveCount(1);
  await expect(rows(ada.page)).toContainText(first);
  await place(bob.page, 'library');
  const other = first === 'EXPO' ? 'bluff' : 'expo';
  const page = await openGame(bob.page, other);
  await expect(page).toContainText(`This replaces your suggestion, ${first}.`);
  await page.locator('[data-suggest="suggest"]').click();
  await expect(rows(ada.page)).toHaveCount(1);
  await expect(rows(ada.page)).toContainText(other === 'expo' ? 'EXPO' : 'BLUFF');
  await place(bob.page, 'home');
  await rows(bob.page).getByRole('button').click();
  for (const p of phones) await expect(p.page.locator('#next-up')).toBeHidden();
  expect(await bob.page.evaluate(() => document.activeElement?.id)).toBe('top-title');
  // The Host is not offered a suggestion: choosing is theirs
  await place(ada.page, 'library');
  await expect((await openGame(ada.page, 'expo')).locator('[data-suggest]')).toHaveCount(0);
});

test('over a round: a watcher suggests from the drawer, votes change, no other title offers Play; the list outlives the round', async ({ browser }) => {
  const [ada, bob] = phones = [await phone(browser, 'Ada'), await phone(browser, 'Bob')];
  for (const p of phones) await p.context.addInitScript(() => { try { localStorage.setItem('avrana-test-layer', '1'); } catch { /* none */ } });
  expect((await post(ada, 'session/launch', { game: 'expo', if_version: await version(ada) })).status()).toBe(200);
  const cleo = await arrive(browser, 'Cleo', { layer: true });          // late: she watches
  phones.push(cleo);
  for (const p of phones) await expect(p.page).toHaveURL(atGame);
  await expect.poll(async () => (await view(cleo)).me?.name).toBe('Cleo');

  const [la, lb, lc] = phones.map((p) => layerOf(p.page));
  for (const l of [la, lb, lc]) { await l.locator('#layer-button').click(); await expect(l.locator('#layer-next')).toBeVisible(); }
  await expect(la.locator('#layer-next-form'), 'the Host chooses, and does not suggest').toBeHidden();
  await expect(lc.locator('#layer-next-go'), 'no title is suggested that nobody picked').toBeDisabled();
  await lc.getByLabel('Your suggestion').selectOption({ label: 'BLUFF' });
  const hostAction = la.locator('#layer-actions button').first();
  await hostAction.focus();
  await lc.locator('#layer-next-go').focus();
  await cleo.page.keyboard.press('Enter');
  await expect(lc.locator('#layer-next-list')).toContainText('You suggested it');
  await expect(lc.locator('#layer-next-go')).toBeDisabled();
  await expect(lc.locator('#layer-next-h'), 'focus moves on from a button that is now off').toBeFocused();
  await expect(la.locator('#layer-next-list')).toContainText('Cleo suggested it');
  await expect(hostAction, 'a suggestion takes no focus from the Host').toBeFocused();
  const vote = lb.getByRole('button', { name: 'Approve BLUFF, Cleo’s suggestion' });
  await vote.focus();
  await bob.page.keyboard.press('Enter');
  await expect(vote).toHaveAttribute('aria-pressed', 'true');
  await expect(vote).toBeFocused();
  await expect(la.locator('#layer-next-list')).toContainText('1 approval: Bob');
  for (const p of phones) await expect(p.page, 'nobody moved').toHaveURL(atGame);

  // Bob looks at Party Home during the round: no Play for another title, and still a say
  expect((await post(bob, 'home/visit', {})).status()).toBe(200);
  await expect(bob.page.locator('#k2')).toBeVisible();
  await place(bob.page, 'library');
  for (const id of ['bluff', 'arcade-gauntlet2']) {
    const page = await openGame(bob.page, id);
    await expect(page.locator('[data-round]')).toHaveText('The Party is playing EXPO.');
    await expect(page.locator('.avrana-act').getByText(/^(Play|Start|Starting|Watch|Try)/)).toHaveCount(0);
  }
  expect((await post(bob, 'home/back', {})).status()).toBe(200);
  await expect(bob.page).toHaveURL(atGame);

  // The round ends: the list goes on at Home, and says how it stood once it has moved on
  await endForEveryone(ada);
  for (const p of phones) await expect(rows(p.page)).toContainText('1 approval');
  await expect(bob.page.locator('#next-last')).toBeEmpty();
  await rows(bob.page).getByRole('button').click();
  for (const p of phones) await expect(p.page.locator('#next-last')).toHaveText('When EXPO ended: BLUFF 1.');
  // The Host selects: spent, for everyone
  await ada.page.goto('/party/');
  expect((await post(ada, 'session/launch', { game: 'bluff', if_version: await version(ada) })).status()).toBe(200);
  expect((await view(bob)).suggestions).toEqual({ list: [], last: null });
});

test('somebody else’s suggestion takes no focus from a person on that game’s page', async ({ browser }) => {
  const [, bob, cleo] = phones = [await phone(browser, 'Ada'), await phone(browser, 'Bob'), await phone(browser, 'Cleo')];
  await place(cleo.page, 'library');
  const page = await openGame(cleo.page, 'expo');
  const favorite = page.locator('.avrana-act button').last();
  await favorite.focus();
  await post(bob, 'suggest', { game: 'expo' });
  await expect(page.locator('[data-suggested]')).toHaveText('Bob suggested it. No approvals yet.');
  await expect(favorite).toBeFocused();
});

test('a quiet phone keeps its suggestion, marked away; leaving takes it along', async ({ browser, request }) => {
  const [ada, bob, cleo] = phones = [await phone(browser, 'Ada'), await phone(browser, 'Bob'), await phone(browser, 'Cleo')];
  await post(cleo, 'suggest', { game: 'expo' });
  await expect(rows(ada.page)).toHaveCount(1);
  const back = await goQuiet(cleo);
  await later(request, 50);
  for (const p of [ada, bob]) await expect(rows(p.page)).toContainText('Cleo suggested it (away)');
  await back();
  await cleo.page.goto('/party/');
  await expect(rows(ada.page)).not.toContainText('(away)');
  expect((await post(cleo, 'leave', {})).status()).toBe(200);
  for (const p of [ada, bob]) await expect(p.page.locator('#next-up')).toBeHidden();
  await expect(cleo.page.locator('#next-up')).toBeHidden();
});

for (const size of [{ width: 320, height: 640, text: 100 }, { width: 320, height: 640, text: 200 }, { width: 390, height: 844, text: 100 }]) {
  test(`${size.width} px at ${size.text}% text: nothing sideways, every control named, reachable and big enough, nothing moving`, async ({ browser }) => {
    const options = { viewport: { width: size.width, height: size.height }, reducedMotion: 'reduce' as const };
    const [ada, bob, cleo] = phones = [await phone(browser, 'Ada', options), await phone(browser, 'Bartholomew Long', options), await phone(browser, 'Cleo', options)];
    for (const p of phones) {
      await p.context.addInitScript((text) => {
        try { localStorage.setItem('avrana-test-layer', '1'); } catch { /* none */ }
        document.addEventListener('DOMContentLoaded', () => { document.documentElement.style.fontSize = `${text}%`; });
      }, size.text);
      await p.page.reload();
      await expect(p.page.locator('html')).toHaveAttribute('data-ready', 'true');
    }
    await post(bob, 'suggest', { game: 'arcade-gauntlet2' });
    await post(cleo, 'suggest', { game: 'expo' });
    const list = (await view(ada)).suggestions.list;
    await post(ada, 'suggest/approve', { suggestion: list[0].id, approve: true });
    for (const p of [ada, bob]) {
      await expect(rows(p.page)).toHaveCount(2);
      // At 200% Home's own status line already runs past a 320 px screen, so what is held here is this list.
      if (size.text === 100) expect(await sideways(p.page)).toBeLessThanOrEqual(0);
      expect(await p.page.locator('#next-up').evaluate((root) => [...root.querySelectorAll('*')]
        .filter((el) => el.getBoundingClientRect().right > root.getBoundingClientRect().right + 1).map((el) => el.outerHTML.slice(0, 80)))).toEqual([]);
      expect(await smallTargets(p.page, '#next-up a, #next-up button')).toEqual([]);
      expect(await lowContrast(p.page, '#next-up')).toEqual([]);
      expect(await unnamed(p.page, '#next-up')).toEqual([]);
    }
    await place(bob.page, 'library');
    await openGame(bob.page, 'expo');
    expect(await sideways(bob.page)).toBeLessThanOrEqual(0);
    expect(await smallTargets(bob.page, '#game-detail [data-suggest]')).toEqual([]);
    // the same over a game, in the drawer
    expect((await post(ada, 'session/launch', { game: 'expo', if_version: await version(ada) })).status()).toBe(200);
    await post(cleo, 'suggest', { game: 'bluff' });
    const layer = layerOf(bob.page);
    await expect(bob.page).toHaveURL(atGame);
    await layer.locator('#layer-button').click();
    await expect(layer.locator('#layer-next-list > li')).toHaveCount(1);
    await layer.locator('#layer-next-go').scrollIntoViewIfNeeded();
    const bad = await layer.locator('#layer-next').evaluate((root) => [
      ...(root.scrollWidth > root.clientWidth ? ['scrolls sideways'] : []),
      ...[...root.querySelectorAll('button, select')].filter((el) => el.getBoundingClientRect().height < 44).map((el) => `small: ${el.id || el.textContent}`)]);
    expect(bad).toEqual([]);
  });
}
