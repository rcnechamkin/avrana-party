import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { HOME, readView, partyGame, tileMode, destination, roster, roundToRemember, setupPanel, roundKey, hostReturn, justPlayed } from '../../web/party/lib/party-mode.js';
import { createPartyClient } from '../../web/party/lib/party-client.js';

const catalog = JSON.parse(readFileSync(new URL('../../web/party/catalog.json', import.meta.url)));
const byId = (id) => catalog.games.find((g) => g.id === id);

// A Party Core view (avrana/party/core.py PartyCore.view) with only what the page reads.
function view({ version = 5, state = 'lobby', me = { id: 'member-a', name: 'Ana', host: true }, session = null,
  games = ['bluff'], party = 'party-1', nav = { seq: 0, to: 'home', game: null, session: null, from: null },
  switching_to = null, location = { at: 'home', game: null, session: null } } = {}) {
  return { party, version, state, members: me ? [{ id: me.id, name: me.name, presence: 'here', host: me.host }] : [],
    host: me && me.host ? me.id : 'member-x', me, session, games, nav, switching_to, location };
}
const at = (where, game = 'bluff', session = 'session-1') => ({ at: where, game: where === 'home' ? null : game, session });
const active = (id = 'session-1', game = 'bluff', state = 'active') =>
  ({ id, game, state, outcome: null, detail: null, players: 2, my_role: 'player' });
const ben = { id: 'member-b', name: 'Ben', host: false };

test('a phone remembers a round only while it is on, and only when its person plays it', () => {
  assert.deepEqual(roundToRemember(view({ state: 'active', session: active(), location: at('game') })), { game: 'bluff', session: 'session-1' });
  // a round someone only watched is not in their "recently played" (the owner, 2026-10-06)
  assert.equal(roundToRemember(view({ me: ben, state: 'active', session: { ...active(), my_role: 'spectator' }, location: at('game') })), null);
  assert.equal(roundToRemember(view({ state: 'active', session: { ...active(), my_role: null }, location: at('game') })), null);   // not in the round
  assert.equal(roundToRemember(view({ state: 'active', session: null, location: at('game') })), null);
  for (const where of ['home', 'setup', 'results'])                         // held results: a late phone was never in that round
    assert.equal(roundToRemember(view({ location: at(where) })), null, where);
  assert.equal(roundToRemember(view({ me: null, location: at('game') })), null);   // no profile, no record
  assert.equal(roundToRemember(null), null);
  assert.equal(roundToRemember({}), null);
});

test('only a real Party Core view turns Party mode on; anything else keeps the catalog', () => {
  assert.ok(readView(view()));
  for (const body of [null, 'x', {}, { detail: 'Not Found' }, { error: 'not_found' },
    { party: 'p', version: '5', members: [], games: [] }, { party: 3, version: 1, members: [], games: [] },
    { party: 'p', version: 1, members: 'x', games: [] }, { party: 'p', version: 1, members: [], games: 'bluff' }]) {
    assert.equal(readView(body), null, JSON.stringify(body));
  }
});

test('a Party Core game maps to its catalog title and launch path, never a hard-coded one', () => {
  assert.equal(partyGame(catalog, 'bluff').id, 'bluff');
  const donor = { ...catalog, games: [...catalog.games, { ...byId('bluff'), id: 'lan-chess', legacySlug: 'chess', entry: '/games/chess/', launchTarget: '/games/chess/' }] };
  assert.equal(partyGame(donor, 'chess').id, 'lan-chess');              // by the provider's slug
  assert.equal(partyGame(catalog, 'chess'), null);                      // a retired donor title is not offered
  assert.equal(partyGame(catalog, 'nope'), null);
  assert.equal(partyGame(catalog, 'ps1-worms'), null);                  // not installed: not offered
});

test('home: the host starts a party game, members wait, a phone without a profile is asked for a name', () => {
  const bluff = byId('bluff'), chess = { ...bluff, id: 'lan-chess', legacySlug: 'chess' };
  assert.equal(tileMode(bluff, view()).kind, 'start');
  assert.equal(tileMode(bluff, view({ me: ben })).kind, 'wait');
  assert.equal(tileMode(bluff, view({ me: null })).kind, 'profile');     // no Join: a profile is presence
  assert.equal(tileMode(chess, view()), null);                          // not a party game: today's tile
  assert.equal(tileMode(bluff, null), null);                            // catalog mode
  assert.equal(tileMode(byId('ps1-worms'), view({ games: ['ps1-worms'] })), null);
  assert.equal(tileMode(bluff, view({ state: 'launching', session: active('s', 'bluff', 'launching') })).kind, 'starting');
});

// ADR 0011 (the console model): one location for the whole party; a member's page is always there.
test('destination: every member page is where the party is, whatever page it is on', () => {
  const m = (loc, me = ben, games = ['bluff', 'arcade-gauntlet2']) => view({ me, games, location: loc });
  const BLUFF = '/games/bluff/?avrana=1', ARCADE = '/arcade/';
  const cases = [
    // [location, here, expected]
    [at('home'), HOME, null],
    [at('home'), 'bluff', '/party/'],              // a party game is never played alone in a party
    [at('home'), 'backgammon', null],              // a personal standalone game, while the party is home
    [at('setup'), HOME, null],                     // the setup scene is Party Home's
    [at('setup'), 'bluff', '/party/'],             // not the table: the setup scene
    [at('setup'), 'backgammon', '/party/'],        // the host took the party somewhere: go
    [at('game'), HOME, BLUFF],                     // Party Home cannot be browsed during a round
    [at('game'), 'bluff', null],
    [at('game'), 'backgammon', BLUFF],             // no "playing BLUFF" while in Backgammon
    [at('game'), 'arcade-gauntlet2', BLUFF],
    [at('results'), HOME, BLUFF],                  // results are the game's, until the host moves on
    [at('results'), 'bluff', null],
    [at('game', 'arcade-gauntlet2'), 'bluff', ARCADE],
    [at('game', 'arcade-gauntlet2'), HOME, ARCADE],
  ];
  for (const [loc, here, want] of cases) {
    assert.equal(destination(m(loc), here, catalog), want, `${loc.at}/${loc.game} on ${here}`);
    assert.equal(destination(m(loc, { ...ben, host: true }), here, catalog), want, 'the host too');
  }
  // nobody without a profile is moved; nor is anyone when Party Core has no location (older)
  assert.equal(destination(m(at('game'), null), 'backgammon', catalog), null);
  const old = m(at('game')); delete old.location;
  assert.equal(destination(old, HOME, catalog), null);
  // a game the catalog cannot open here: Party Home, never a dead link
  assert.equal(destination(m(at('game', 'nope')), 'bluff', catalog), '/party/');
  assert.equal(destination(m(at('game', 'nope')), HOME, catalog), null);
});

test('the roster: every member with avatar, host and round choice, from Party Core only', () => {
  const v = view({ me: ben });
  v.members = [{ id: 'member-a', name: 'Ana', avatar: 'gaze-07', presence: 'here', host: true },
    { id: 'member-b', name: 'Ben', avatar: null, presence: 'away', host: false }];
  v.session = { id: 's', game: 'bluff', state: 'setup', setup: { choices: { 'member-a': 'spectator' } } };
  assert.deepEqual(roster(v), [
    { id: 'member-a', name: 'Ana', avatar: 'gaze-07', host: true, me: false, away: false, choice: 'spectator' },
    { id: 'member-b', name: 'Ben', avatar: null, host: false, me: true, away: true, choice: null }]);
});

// ---- the client: one long poll, actions win over polls, stale host actions retried once ------------

function fakeServer(views) {
  const calls = [];
  let pending = [];
  const fetch = (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
    const route = views(url, init, calls.length);
    if (route === 'hang') {
      return new Promise((resolve, reject) => {
        pending.push(reject);
        init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      });
    }
    const [status, body] = route;
    return Promise.resolve({ ok: status >= 200 && status < 300, status, json: async () => body });
  };
  return { fetch, calls, release: () => { pending.forEach((r) => r(new Error('gone'))); pending = []; } };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

test('probe: a 404 or a non-Party answer is catalog mode', async () => {
  for (const route of [[404, { detail: 'Not Found' }], [200, { hello: 1 }], [502, null]]) {
    const srv = fakeServer(() => route);
    const client = createPartyClient({ fetch: srv.fetch, onView() {} });
    assert.equal(await client.probe(), null);
  }
  const srv = fakeServer(() => { throw new TypeError('offline'); });
  assert.equal(await createPartyClient({ fetch: srv.fetch, onView() {} }).probe(), null);
});

test('a stale host start is re-checked against a fresh view and tried once more', async () => {
  let version = 5;
  const srv = fakeServer((url, init) => {
    if (url.endsWith('state')) return [200, view({ version })];
    if (url.includes('state?')) return 'hang';
    const body = JSON.parse(init.body);
    if (body.if_version !== version) { version++; return [409, { error: 'stale', message: 'The party changed.' }]; }
    return [200, view({ version: version + 2, state: 'active', session: active() })];
  });
  const seen = [];
  const client = createPartyClient({ fetch: srv.fetch, onView: (v) => seen.push(v) });
  client.start(view({ version: 4 }));
  const res = await client.launch('bluff');
  assert.equal(res.ok, true);
  const posts = srv.calls.filter((c) => c.method === 'POST');
  assert.deepEqual(posts.map((c) => c.body.if_version), [4, 6]);
  assert.equal(client.view().state, 'active');
  client.stop(); srv.release();
});

test('a start refused for a real reason (not the host, busy) is never retried', async () => {
  for (const [error, status] of [['not_host', 403], ['busy', 409]]) {
    const srv = fakeServer((url) => url.includes('state?') ? 'hang'
      : url.endsWith('state') ? [200, view()] : [status, { error, message: 'No.' }]);
    const client = createPartyClient({ fetch: srv.fetch, onView() {} });
    client.start(view());
    const res = await client.launch('bluff');
    assert.equal(res.ok, false);
    assert.equal(res.error, error);
    assert.equal(srv.calls.filter((c) => c.method === 'POST').length, 1);
    client.stop(); srv.release();
  }
});

test('a poll that was already in flight when an action ran never overwrites the action result', async () => {
  const polls = [];
  const srv = fakeServer((url) => url.includes('state?') ? 'hang' : [200, view({ version: 7 })]);
  const fetch = (url, init = {}) => {
    if (!url.includes('state?')) return srv.fetch(url, init);
    return new Promise((resolve, reject) => {                         // answered by the test
      polls.push(resolve);
      init.signal?.addEventListener('abort', () => setTimeout(() => reject(new Error('aborted')), 50));
    });
  };
  const seen = [];
  const client = createPartyClient({ fetch, onView: (v) => seen.push(v) });
  client.start(view({ version: 6, me: null }));
  await tick();
  assert.equal(polls.length, 1);                                     // the observer's poll is out
  await client.act('join', { name: 'Ana' });
  assert.equal(client.view().me.name, 'Ana');
  // it comes back after the Join, newer but without the cookie's view: discarded
  polls[0]({ ok: true, status: 200, json: async () => view({ version: 8, me: null }) });
  await tick(); await tick();
  assert.equal(client.view().me.name, 'Ana');
  assert.ok(polls.length >= 2);                                      // and a fresh poll went out
  polls.at(-1)({ ok: true, status: 200, json: async () => view({ version: 9 }) });
  await tick(); await tick();
  assert.equal(client.view().version, 9);
  assert.equal(seen.at(-1).version, 9);
  client.stop();
});

test('the host switch goes to session/switch with the version and is retried once only when stale', async () => {
  let version = 7;
  const on = (v) => view({ version: v, state: 'active', session: active(), games: ['bluff', 'chess'] });
  const srv = fakeServer((url, init) => {
    if (url.endsWith('state')) return [200, on(version)];
    if (url.includes('state?')) return 'hang';
    const body = JSON.parse(init.body);
    if (body.if_version !== version) { version++; return [409, { error: 'stale', message: 'The party changed.' }]; }
    return [200, view({ version: version + 3, state: 'active', session: active('session-2', 'chess') })];
  });
  const client = createPartyClient({ fetch: srv.fetch, onView() {} });
  client.start(on(6));
  const res = await client.switchTo('chess');
  assert.equal(res.ok, true);
  const posts = srv.calls.filter((c) => c.method === 'POST');
  assert.deepEqual(posts.map((c) => [c.url, c.body.game, c.body.if_version]),
    [['api/session/switch', 'chess', 6], ['api/session/switch', 'chess', 8]]);
  client.stop(); srv.release();
});

// ---- AVR-129: the Party's pregame -------------------------------------------------------------

const setupSession = (setup, id = 'session-1', game = 'bluff') =>
  ({ id, game, state: 'setup', outcome: null, detail: null, players: 0, my_role: null, setup });
function setupView({ me = ben, mine = null, waiting = ['member-a'], blocker = 'Waiting for Ana to choose Play or Watch.',
  version = 8, players = 1, spectators = 0 } = {}) {
  const v = view({ version, state: 'setup', me, session: setupSession({ min: 2, max: 6, mine, waiting, blocker,
    players, spectators, choices: {} }), nav: { seq: 1, to: 'game', game: 'bluff', session: 'session-1', from: null } });
  v.members = [{ id: 'member-a', name: 'Ana', presence: 'here', host: true }, { id: 'member-b', name: 'Ben', presence: 'here', host: false }];
  return v;
}

test('setupPanel: the decision and the host area, for members, only while a round is set up', () => {
  const p = setupPanel(setupView());
  assert.deepEqual(p, { game: 'bluff', mine: null, players: 1, spectators: 0, min: 2, max: 6, waiting: ['Ana'],
    host: false, hostName: 'Ana', canStart: false, starting: false, blocker: 'Waiting for Ana to choose Play or Watch.' });
  assert.equal(setupPanel(setupView({ me: null })), null);                  // no profile, no decision
  const host = { id: 'member-a', name: 'Ana', host: true };
  assert.equal(setupPanel(setupView({ me: host })).canStart, false);         // someone has not chosen
  assert.equal(setupPanel(setupView({ me: host, mine: 'player', waiting: [], blocker: null, players: 2 })).canStart, true);
  assert.equal(setupPanel(setupView({ mine: 'player', waiting: [], blocker: null, players: 2 })).canStart, false);
  const starting = setupView({ me: host, mine: 'player', waiting: [], blocker: null, players: 2 });
  starting.state = 'launching'; starting.session.my_role = 'player';
  assert.deepEqual([setupPanel(starting).starting, setupPanel(starting).canStart, setupPanel(starting).mine], [true, false, 'player']);
  assert.equal(setupPanel(view({ state: 'active', session: active() })), null);   // the round is on
});

test('choose and start: the member’s own choice; the host’s start retried once only when stale', async () => {
  let version = 8;
  const srv = fakeServer((url, init) => {
    if (url.endsWith('state')) return [200, setupView({ me: { id: 'member-a', name: 'Ana', host: true }, version })];
    if (url.includes('state?')) return 'hang';
    const body = JSON.parse(init.body);
    if (url.endsWith('session/choice')) {        // someone else joins right after: this answer is stale
      version += 2;
      return [200, setupView({ me: { id: 'member-a', name: 'Ana', host: true }, version: version - 1, mine: body.choice })];
    }
    if (body.if_version !== version) { version++; return [409, { error: 'stale', message: 'The party changed.' }]; }
    return [200, view({ version: version + 2, state: 'active', session: active() })];
  });
  const client = createPartyClient({ fetch: srv.fetch, onView() {} });
  client.start(setupView({ me: { id: 'member-a', name: 'Ana', host: true }, version: 7 }));
  assert.equal((await client.choose('spectator')).ok, true);
  const res = await client.startRound();
  assert.equal(res.ok, true);
  const posts = srv.calls.filter((c) => c.method === 'POST');
  assert.deepEqual(posts.map((c) => [c.url, c.body.choice || c.body.if_version]),
    [['api/session/choice', 'spectator'], ['api/session/start', 9], ['api/session/start', 11]]);
  client.stop(); srv.release();
});

test('a start refused because someone has not chosen is never retried', async () => {
  const srv = fakeServer((url) => url.includes('state?') ? 'hang'
    : url.endsWith('state') ? [200, setupView()] : [409, { error: 'unresolved', message: 'Waiting for Cy to choose Play or Watch.' }]);
  const client = createPartyClient({ fetch: srv.fetch, onView() {} });
  client.start(setupView({ me: { id: 'member-a', name: 'Ana', host: true } }));
  const res = await client.startRound();
  assert.equal(res.error, 'unresolved');
  assert.equal(srv.calls.filter((c) => c.method === 'POST').length, 1);
  client.stop(); srv.release();
});

// ---- the Host's way out of a game, on Party Home (Party Core's `lobby`) ---------------------------

test('hostReturn: the Host, on Party Home for a round this phone was already taken to, is given the choice', () => {
  const on = view({ state: 'active', session: active(), location: at('game') });
  const key = roundKey(on);
  assert.equal(key, 'party-1:session-1');
  assert.equal(roundKey(view()), null);                                      // home: no round
  assert.equal(hostReturn(on, null), null);                                  // never taken there: go, as everyone does
  assert.deepEqual(hostReturn(on, key), { at: 'game', game: 'bluff', confirm: true });   // a round is on: ending it is asked about
  // after a reload of Party Home the phone still remembers (the caller keeps `sent` in localStorage)
  assert.deepEqual(hostReturn(JSON.parse(JSON.stringify(on)), key), { at: 'game', game: 'bluff', confirm: true });
  // ticketless results: the game page may have nothing to show; the result is kept, so no question
  const results = view({ state: 'lobby', session: { ...active(), state: 'ended', outcome: 'completed' }, location: at('results') });
  assert.deepEqual(hostReturn(results, key), { at: 'results', game: 'bluff', confirm: false });
});

test('hostReturn: nobody but the Host now, and never for another round (Play again is followed)', () => {
  const on = view({ state: 'active', session: active(), location: at('game') });
  const key = roundKey(on);
  assert.equal(hostReturn(view({ me: ben, state: 'active', session: active(), location: at('game') }), key), null);   // a former host too
  assert.equal(hostReturn(view({ me: null, state: 'active', session: active(), location: at('game') }), key), null);
  const again = view({ state: 'active', session: active('session-2'), location: at('game', 'bluff', 'session-2') });
  assert.equal(hostReturn(again, key), null);                                // a new session: this phone goes there
  assert.equal(hostReturn(view({ party: 'party-2', state: 'active', session: active(), location: at('game') }), key), null);
  for (const where of ['home', 'setup']) assert.equal(hostReturn(view({ location: at(where) }), key), null, where);
  assert.equal(hostReturn(null, key), null);
});

test('the host’s end is retried once only when stale and the same session is still on (#208)', async () => {
  let version = 7;
  const setup = (v, { host = true, id = 'session-1' } = {}) => view({ version: v, state: 'setup', session: active(id, 'bluff', 'setup'),
    location: at('setup', 'bluff', id), me: { id: 'member-a', name: 'Ana', host } });
  const serve = (fresh) => fakeServer((url, init) => {
    if (url.endsWith('state')) return [200, fresh(version)];
    if (url.includes('state?')) return 'hang';
    const body = JSON.parse(init.body);
    if (body.if_version !== version) { version++; return [409, { error: 'stale', message: 'The party changed.' }]; }
    return [200, view({ version: version + 1 })];
  });
  const posts = (srv) => srv.calls.filter((c) => c.method === 'POST').map((c) => [c.url, c.body.if_version]);
  // a guest chose just before the tap: the fresh view still shows this round, so it is ended
  let srv = serve(setup);
  let client = createPartyClient({ fetch: srv.fetch, onView() {} });
  client.start(setup(6));
  let res = await client.end();
  assert.equal(res.ok, true);
  assert.deepEqual(posts(srv), [['api/session/end', 6], ['api/session/end', 8]]);
  client.stop(); srv.release();
  // hosting passed on meanwhile, or another round is on now: the refusal stands, nothing more is sent
  for (const fresh of [(v) => setup(v, { host: false }), (v) => setup(v, { id: 'session-2' })]) {
    version = 7;
    srv = serve(fresh);
    client = createPartyClient({ fetch: srv.fetch, onView() {} });
    client.start(setup(6));
    res = await client.end();
    assert.deepEqual([res.ok, res.error, posts(srv).length], [false, 'stale', 1]);
    client.stop(); srv.release();
  }
  // and a real refusal is never retried
  srv = fakeServer((url) => url.includes('state?') ? 'hang' : url.endsWith('state') ? [200, setup(6)] : [409, { error: 'no_game', message: 'No game is on.' }]);
  client = createPartyClient({ fetch: srv.fetch, onView() {} });
  client.start(setup(6));
  res = await client.end();
  assert.deepEqual([res.error, posts(srv).length], ['no_game', 1]);
  client.stop(); srv.release();
});

test('Party Home from results, hand-over and watching instead are retried once when only an approval got in between (AVR-88)', async () => {
  let version;
  const results = (v, { host = true, id = 'session-1', to = true } = {}) => ({ ...view({ version: v, location: at('results', 'bluff', id),
    me: { id: 'member-a', name: 'Ana', host } }),
    members: [{ id: 'member-a', name: 'Ana', host }, ...(to ? [{ id: 'member-b', name: 'Bo', host: !host }] : [])] });
  const serve = (fresh) => fakeServer((url, init) => {
    if (url.endsWith('state')) return [200, fresh(version)];
    if (url.includes('state?')) return 'hang';
    if (JSON.parse(init.body).if_version !== version) { version++; return [409, { error: 'stale', message: 'The party changed.' }]; }
    return [200, view({ version: version + 1 })];
  });
  const moves = [['api/home', (c) => c.goHome()], ['api/host', (c) => c.handHost('member-b')], ['api/host/spectate', (c) => c.spectate()]];
  const run = async (fresh, move) => {
    version = 7;
    const srv = serve(fresh), client = createPartyClient({ fetch: srv.fetch, onView() {} });
    client.start(results(6));
    const res = await move(client);
    client.stop(); srv.release();
    return [res.ok, srv.calls.filter((c) => c.method === 'POST').map((c) => [c.url, c.body.if_version])];
  };
  for (const [url, move] of moves) {
    assert.deepEqual(await run(results, move), [true, [[url, 6], [url, 8]]]);
    assert.deepEqual(await run((v) => results(v, { host: false }), move), [false, [[url, 6]]], 'no longer the Host');
  }
  // another round's results, or nobody to hand over to: not what the Host asked for, so never sent again
  assert.deepEqual(await run((v) => results(v, { id: 'session-2' }), moves[0][1]), [false, [['api/home', 6]]]);
  assert.deepEqual(await run((v) => results(v, { to: false }), moves[1][1]), [false, [['api/host', 6]]]);
  assert.deepEqual(await run((v) => results(v, { id: 'session-2' }), moves[2][1]), [false, [['api/host/spectate', 6]]]);
});

test('lobby goes to api/lobby with the version, and is retried once only when stale and still not home', async () => {
  let version = 7;
  const on = (v, host = true) => view({ version: v, state: 'active', session: active(), location: at('game'),
    me: { id: 'member-a', name: 'Ana', host } });
  const serve = (fresh) => fakeServer((url, init) => {
    if (url.endsWith('state')) return [200, fresh(version)];
    if (url.includes('state?')) return 'hang';
    const body = JSON.parse(init.body);
    if (body.if_version !== version) { version++; return [409, { error: 'stale', message: 'The party changed.' }]; }
    return [200, view({ version: version + 1 })];
  });
  let srv = serve(on);
  let client = createPartyClient({ fetch: srv.fetch, onView() {} });
  client.start(on(6));
  let res = await client.lobby();
  assert.equal(res.ok, true);
  assert.deepEqual(srv.calls.filter((c) => c.method === 'POST').map((c) => [c.url, c.body.if_version]), [['api/lobby', 6], ['api/lobby', 8]]);
  assert.equal(client.view().location.at, 'home');
  client.stop(); srv.release();
  // hosting passed to someone else meanwhile: the refusal stands, nothing is sent again
  version = 7;
  srv = serve((v) => on(v, false));
  client = createPartyClient({ fetch: srv.fetch, onView() {} });
  client.start(on(6));
  res = await client.lobby();
  assert.deepEqual([res.ok, res.error, srv.calls.filter((c) => c.method === 'POST').length], [false, 'stale', 1]);
  client.stop(); srv.release();
  // and a real refusal is never retried
  srv = fakeServer((url) => url.includes('state?') ? 'hang' : url.endsWith('state') ? [200, on(6)] : [403, { error: 'not_host', message: 'No.' }]);
  client = createPartyClient({ fetch: srv.fetch, onView() {} });
  client.start(on(6));
  res = await client.lobby();
  assert.deepEqual([res.error, srv.calls.filter((c) => c.method === 'POST').length], ['not_host', 1]);
  client.stop(); srv.release();
});

test('justPlayed: the round this phone went to, once the Party is home from it, and only then', () => {
  const kept = { party: 'party-1', session: 'session-1', game: 'bluff' };
  assert.equal(justPlayed(view(), kept), 'bluff');                                       // home again
  assert.equal(justPlayed(view({ me: ben }), kept), 'bluff');                            // a guest too
  for (const where of ['setup', 'game', 'results'])                                      // not while the Party is elsewhere
    assert.equal(justPlayed(view({ state: 'active', session: active(), location: at(where) }), kept), null, where);
  assert.equal(justPlayed(view({ state: 'setup', session: active('session-2', 'bluff', 'setup') }), kept), null);   // a new round on its way
  assert.equal(justPlayed(view({ party: 'party-2' }), kept), null);                      // another Party
  assert.equal(justPlayed(view(), { ...kept, done: true }), null);                       // the Host chose another game
  assert.equal(justPlayed(view({ me: null }), kept), null);                              // no profile, no Party Home of its own
  for (const bad of [null, {}, { party: 'party-1' }, { party: 'party-1', game: 3 }]) assert.equal(justPlayed(view(), bad), null);
  assert.equal(justPlayed(null, kept), null);
});
