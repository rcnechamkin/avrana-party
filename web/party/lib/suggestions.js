// Next-game suggestions (AVR-88, docs/design/NEXT-GAME-SUGGESTIONS.md), off unless Party Core names
// 'next_suggestions'. What the Party would like next, by name: advice the Host reads and may ignore.
// Party Core keeps the list, its order and every rule; this shapes its answer for Party Home and for
// the Party layer over a game, and nothing here starts or selects a game.
import { h } from './ui.js';
import { icon } from './icons.js';
import { coreId, liveSession, locationOf, partyGame } from './party-mode.js';

/** Are suggestions on for this phone: the proposal is on and this phone is in the Party. */
export function suggestionsOn(view) {
  return Boolean(view && view.me && Array.isArray(view.proposals) && view.proposals.includes('next_suggestions')
    && view.suggestions && Array.isArray(view.suggestions.list));
}

/** Party Core's list, in its order, with the names a person reads. A title this phone's catalog does
 * not know is left out. */
export function suggestionRows(view, catalog) {
  if (!suggestionsOn(view)) return [];
  const people = new Map(view.members.map((m) => [m.id, m]));
  const name = (id) => (id === view.me.id ? 'you' : (people.get(id) || {}).name || 'someone');
  return view.suggestions.list.map((s) => ({ id: s.id, core: s.game, game: partyGame(catalog, s.game),
    mine: s.by === view.me.id, by: name(s.by), away: (people.get(s.by) || {}).presence === 'away',
    approvals: s.approvals.map(name), approved: s.approvals.includes(view.me.id) })).filter((r) => r.game);
}

const list = (names) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/** "2 approvals: Cleo and you", or that there are none yet. */
export function approvalWords(names) {
  return names.length ? `${names.length === 1 ? '1 approval' : `${names.length} approvals`}: ${list(names)}` : 'No approvals yet';
}

/** Who suggested it, and that their phone is away: "Bob suggested it", "You suggested it". */
export const byWords = (row) => (row.mine ? 'You suggested it' : `${row.by} suggested it${row.away ? ' (away)' : ''}`);

/** The list as it was when the last round ended, in one line, or '' when there is none or it says
 * nothing the live list does not. */
export function lastWords(view, catalog) {
  const last = suggestionsOn(view) ? view.suggestions.last : null;
  if (!last) return '';
  const title = (id) => { const g = partyGame(catalog, id); return g ? g.name : null; };
  const said = last.list.filter((r) => title(r.game)).map((r) => `${title(r.game)} ${r.approvals.length}`);
  const now = suggestionRows(view, catalog).map((r) => `${r.game.name} ${r.approvals.length}`);
  if (!said.length || said.join() === now.join()) return '';
  return `When ${title(last.game) || 'the round'} ended: ${said.join(' · ')}.`;
}

/** What this member may do about `game` as the next one: { kind, ... } or null (not a Party game here,
 * suggestions off, or the Host, who chooses instead of suggesting).
 *   suggest  { game (Party Core's id), replaces: my other suggestion's title or null }
 *   mine     { row }        other  { row }: someone else's, to approve */
export function suggestMode(game, view, catalog) {
  if (!suggestionsOn(view) || view.me.host) return null;
  const id = coreId(game, view);
  if (!id || !partyGame(catalog, id)) return null;
  const rows = suggestionRows(view, catalog), row = rows.find((r) => r.core === id);
  if (row) return { kind: row.mine ? 'mine' : 'other', row };
  const mine = rows.find((r) => r.mine);
  return { kind: 'suggest', game: id, replaces: mine ? mine.game.name : null };
}

/** The Party game a member's phone is in a round of, or on the results of (null at home and for the Host): while it
 * lasts no other title offers that member Play. */
export function roundInTheWay(view) {
  if (!suggestionsOn(view) || view.me.host) return null;
  const loc = locationOf(view);
  return loc.at !== 'home' ? loc.game : liveSession(view) ? view.session.game : null;
}

/** The titles a member may suggest from the drawer: the Party's games nobody else has suggested. */
export function suggestable(view, catalog) {
  if (!suggestionsOn(view) || view.me.host) return [];
  const taken = new Set(suggestionRows(view, catalog).filter((r) => !r.mine).map((r) => r.core));
  return view.games.filter((id) => !taken.has(id)).map((id) => ({ id, game: partyGame(catalog, id) }))
    .filter((g) => g.game).map((g) => ({ id: g.id, name: g.game.name })).sort((a, b) => (a.name < b.name ? -1 : 1));
}

// ---- drawing -------------------------------------------------------------------------------------------
// Every control says what it does in data attributes, never in a closure, so a control kept across a
// redraw always acts on what it shows. `wireSuggestions` listens for all of them.

export function approveButton(row) {
  return h('button', { type: 'button', class: 'btn btn-outline avrana-approve', 'data-suggest': 'approve', 'data-id': row.id,
    'aria-pressed': String(row.approved), 'aria-label': `Approve ${row.game.name}, ${row.by}’s suggestion` }, icon('check', { cls: 'tick' }), 'Approve');
}
export function withdrawButton(row, text = 'Remove') {
  return h('button', { type: 'button', class: 'btn btn-outline', 'data-suggest': 'withdraw', 'data-id': row.id,
    'aria-label': `Remove your suggestion, ${row.game.name}` }, text);
}
export function suggestButton(id, name) {
  return h('button', { type: 'button', class: 'btn btn-outline', 'data-suggest': 'suggest', 'data-id': id,
    'aria-label': `Suggest ${name} for next` }, 'Suggest for next');
}

/** One suggestion as a row. `lead`: the row's picture; `link`: the title's way to its page. */
export function suggestionItem(row, { lead = null, link = null } = {}) {
  return h('li', { 'data-suggestion': row.id, 'data-core': row.core }, lead,
    h('span', { class: 'line' },
      h('span', { class: 'who' }, link ? h('a', { class: 'avrana-textlink', ...link }, row.game.name) : row.game.name),
      h('span', { class: 'sub' }, h('bdi', { text: byWords(row) })),
      h('span', { class: 'sub' }, h('bdi', { text: approvalWords(row.approvals) }))),
    row.mine ? withdrawButton(row) : approveButton(row));
}

const FOCUS = '[data-suggest][data-id]';
/** Draw `items` (li with data-suggestion) into `ul`, touching only rows that changed. Focus stays with
 * the suggestion it was on, wherever its row now is, never with the place in the list. */
export function drawSuggestions(ul, items) {
  const at = ul.contains(document.activeElement) ? document.activeElement : null;
  const id = at && at.closest('li').dataset.suggestion, link = at && at.matches('a');
  const old = new Map([...ul.children].map((li) => [li.dataset.suggestion, li]));
  const next = items.map((li) => { const was = old.get(li.dataset.suggestion); return was && was.isEqualNode(li) ? was : li; });
  if (next.length === ul.children.length && next.every((li, i) => li === ul.children[i])) return;
  ul.replaceChildren(...next);
  if (at && document.activeElement !== at) {
    const row = next.find((li) => li.dataset.suggestion === id);
    (row && row.querySelector(link ? 'a' : FOCUS))?.focus({ preventScroll: true });
  }
}

/** One listener for every suggestion control under `root`. `client`: the Party client; `say(text)`: where
 * a refusal is read; `after(el)`: where focus goes when the control it was on is gone or can no longer be used. */
export function wireSuggestions(root, { client, say, after = () => {} }) {
  let busy = false;
  root.addEventListener('click', async (event) => {
    const button = event.target.closest(FOCUS);
    if (!button || busy) return;
    const { suggest: what, id } = button.dataset;
    const focused = document.activeElement === button;
    busy = true;
    say('');
    const res = what === 'approve' ? await client.approveSuggestion(id, button.getAttribute('aria-pressed') !== 'true')
      : what === 'withdraw' ? await client.withdrawSuggestion() : await client.suggest(id);
    busy = false;
    if (!res.ok) say(res.error === 'offline' || res.status >= 500 || !res.message
      ? 'Couldn’t reach the Party. Check the Wi-Fi and try again.' : res.message);
    const now = document.activeElement;
    if (focused && (!button.isConnected || button.disabled) && (!now || now === document.body || now === button)) after(button);
  });
}
