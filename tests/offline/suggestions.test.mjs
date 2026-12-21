// Next-game suggestions (AVR-88) on the phone's side: what each person reads and may do, from Party
// Core's view alone, and the client's three plain posts. Pure: no DOM (tests/party/next-game.spec.ts has that).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPartyClient } from '../../web/party/lib/party-client.js';
import { publicView } from '../../web/party/lib/bridge.js';
import { approvalWords, byWords, lastWords, roundInTheWay, suggestMode, suggestable, suggestionRows, suggestionsOn } from '../../web/party/lib/suggestions.js';

const title = (id, name) => ({ id, name, installed: true, entry: `/games/${id}/` });
const catalog = { games: [title('bluff', 'BLUFF'), title('expo', 'EXPO'), title('tanks', 'Tanks'), title('solo', 'Solo')] };
const game = (id) => catalog.games.find((g) => g.id === id);
const people = [{ id: 'm-a', name: 'Ana', host: true, presence: 'here' }, { id: 'm-b', name: 'Ben', presence: 'here' }, { id: 'm-c', name: 'Cleo', presence: 'away' }];
const view = (who, { list = [], last = null, at = 'home', proposals = ['next_suggestions'], state } = {}) => ({
  party: 'p', version: 3, members: people, host: 'm-a', me: people.find((m) => m.id === who) || null, proposals,
  state: state || (at === 'game' ? 'active' : 'lobby'), games: ['bluff', 'expo', 'tanks'],
  session: at === 'home' ? null : { id: 's', game: 'bluff', state: 'active' },
  location: { at, game: at === 'home' ? null : 'bluff', session: null }, suggestions: { list, last } });
const EXPO = { id: 'x1', game: 'expo', by: 'm-c', approvals: ['m-a', 'm-b'] };

test('off without the proposal, without a membership, or from a Party Core that has no list', () => {
  assert.equal(suggestionsOn(view('m-b')), true);
  for (const v of [null, view('m-b', { proposals: [] }), view('nobody'), { ...view('m-b'), suggestions: undefined }]) {
    assert.equal(suggestionsOn(v), false);
    assert.deepEqual(suggestionRows(v, catalog), []);
    assert.equal(suggestMode(game('expo'), v, catalog), null);
    assert.equal(roundInTheWay(v), null);
    assert.equal(lastWords(v, catalog), '');
    assert.deepEqual(suggestable(v, catalog), []);
  }
});

test('rows keep Party Core’s order and say people by name; a title this phone does not know is left out', () => {
  const v = view('m-b', { list: [EXPO, { id: 'x2', game: 'mystery', by: 'm-a', approvals: [] }, { id: 'x3', game: 'bluff', by: 'm-b', approvals: ['m-c'] }] });
  const rows = suggestionRows(v, catalog);
  assert.deepEqual(rows.map((r) => [r.game.name, r.by, r.mine, r.approved]), [['EXPO', 'Cleo', false, true], ['BLUFF', 'you', true, false]]);
  assert.equal(byWords(rows[0]), 'Cleo suggested it (away)');
  assert.equal(byWords(rows[1]), 'You suggested it');
  assert.equal(approvalWords(rows[0].approvals), '2 approvals: Ana and you');
  assert.equal(approvalWords(['Ana', 'Ben', 'you']), '3 approvals: Ana, Ben and you');
  assert.equal(approvalWords(['Ana']), '1 approval: Ana');
  assert.equal(approvalWords([]), 'No approvals yet');
});

test('a member suggests, approves someone else’s or takes back their own; the Host has none of them', () => {
  const v = view('m-b', { list: [EXPO, { id: 'x3', game: 'bluff', by: 'm-b', approvals: [] }] });
  assert.equal(suggestMode(game('expo'), v, catalog).kind, 'other');
  assert.equal(suggestMode(game('bluff'), v, catalog).kind, 'mine');
  assert.deepEqual(suggestMode(game('tanks'), v, catalog), { kind: 'suggest', game: 'tanks', replaces: 'BLUFF' });
  assert.equal(suggestMode(game('tanks'), view('m-b'), catalog).replaces, null);
  assert.equal(suggestMode(game('solo'), v, catalog), null);             // not one of the Party's games
  assert.equal(suggestMode(game('tanks'), view('m-a'), catalog), null);
  assert.deepEqual(suggestable(v, catalog).map((g) => g.name), ['BLUFF', 'Tanks']);
  assert.deepEqual(suggestable(view('m-a'), catalog), []);
});

test('while the Party is in a round a member is told which one, instead of Play; the Host and Home are as before', () => {
  assert.equal(roundInTheWay(view('m-b', { at: 'game' })), 'bluff');
  assert.equal(roundInTheWay(view('m-b', { at: 'results', state: 'lobby' })), 'bluff');
  assert.equal(roundInTheWay(view('m-a', { at: 'game' })), null);
  assert.equal(roundInTheWay(view('m-b')), null);
});

test('the list as a round ended is said only when the live one has moved on', () => {
  const last = { game: 'bluff', list: [{ game: 'expo', by: 'Cleo', approvals: ['Ana'] }, { game: 'mystery', by: 'Ben', approvals: [] }] };
  assert.equal(lastWords(view('m-b', { list: [EXPO], last }), catalog), 'When BLUFF ended: EXPO 1.');
  assert.equal(lastWords(view('m-b', { list: [{ ...EXPO, approvals: ['m-b'] }], last }), catalog), '');
  assert.equal(lastWords(view('m-b', { last: { game: 'bluff', list: [] } }), catalog), '');
});

test('a game page is told nothing of it (the bridge’s closed projection)', () => {
  assert.doesNotMatch(JSON.stringify(publicView(view('m-b', { list: [EXPO] }))), /suggest|x1|Cleo|m-c/);
});

test('client: three posts, with what they are about and no name or member id', async () => {
  const calls = [];
  const client = createPartyClient({ onView() {}, fetch: async (url, init = {}) => {
    if (init.method === 'POST') calls.push([url, JSON.parse(init.body)]);
    return { ok: true, status: 200, json: async () => view('m-b') };
  } });
  await client.suggest('expo');
  await client.withdrawSuggestion();
  await client.approveSuggestion('x1', false);
  assert.deepEqual(calls, [['api/suggest', { game: 'expo' }], ['api/suggest/withdraw', {}], ['api/suggest/approve', { suggestion: 'x1', approve: false }]]);
});
