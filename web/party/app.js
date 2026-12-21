// Avrana Party page (Full Mode shell at https://party.avrana.net/party/).
//
// What it does, in order: check that the Pi answers, load the game catalog, observe this phone's
// capabilities, and show each installed game with what it will be like on *this* phone. Guest copy
// only. Chat is the Party room, Party Core's own (AVR-54, lib/party-chat.js).
//
// The page is a frame with four places (Home, Party, Library, System: lib/frame.js) that are views
// of this one document, and two things that open over whichever is on screen: the Party drawer
// (people, and the Party's chat) and the Limited Mode sheet.
//
// Party mode (ADR 0011, the console model) is progressive enhancement: only when Party Core answers
// /party/api/state is this page the party's home screen. A phone with a profile is in the party on
// its own (no Join). The party is in one place and only its host moves it: home (this catalog), a
// round's setup (this page's full-screen setup scene) or a round and its results (the game's page,
// where every member's phone goes at once). Without Party Core the page is the catalog it always was.

import { probeCapabilities, statuses } from './lib/capabilities.js';
import { evaluateSeat, explain } from './lib/evaluate.js';
import { registerShell } from './lib/shell.js';
import { capitalize, h, howText, kindIcon, playersText, screenText } from './lib/ui.js';
import { hydrateIcons, icon } from './lib/icons.js';
import { trackVisibleHeight } from './lib/viewport.js';

import { createProfile } from './lib/profile.js';
import { avatarNode, wireProfile } from './lib/profile-ui.js';
import { createPartyChat, systemText } from './lib/party-chat.js';
import { loadCatalog, loadCoverIndex } from './lib/catalog-load.js';
import { contextOf, heroIsWide, pickArt } from './lib/cover-art.js';
import { donorAvailability, visibleGames, launchTarget } from './lib/catalog-view.js';
import { HOME, destination, justPlayed, locationOf, moveKey, partyGame, roster, roundToRemember, setupPanel, tileMode, roundKey, hostReturn } from './lib/party-mode.js';
import { createPartyClient } from './lib/party-client.js';
import { createDeparture } from './lib/departure.js';
import { leaveWords } from './lib/states.js';
import { createGameOrigins, gameAddress } from './lib/game-origins.js';
import { roundAddress } from './lib/play.js';
import { createGoingWatchdog } from './lib/going-watchdog.js';
import { createDeviceChecker, deviceRequirements } from './lib/device-check.js';
import { LIMITED, blockedGames, limitedNotice, modeOf, seatChoice } from './lib/limited.js';
import { VIEW_NAMES, arrange, consequence, filterLabel, fitLine, fitShort, homeShelves, seatsMark, seatsPhrase, stageLine, viewOf } from './lib/library.js';
import { PAGES, backWord, chatOffered, gameOf, hostLine, pageOf, pageTitle, partyTabLabel, presenceLabel, presenceLine, startTab, unreadMark } from './lib/frame.js';
import { drawSuggestions, byWords, approvalWords, approveButton, lastWords, roundInTheWay, suggestButton, suggestMode, suggestionItem, suggestionRows, suggestionsOn, wireSuggestions, withdrawButton } from './lib/suggestions.js';
import { LOST_AFTER_MS, awayHost, briefLine, fineLine, hostNote, hostPassed, linkState, linkWords, offLine, troubles } from './lib/states.js';

const $ = (id) => document.getElementById(id);
// "This phone" list, most useful first. Labels come from the catalog (contracts/capabilities.v0.json).
const PHONE_CHECKS = ['secure_context', 'webrtc', 'video.h264', 'wake_lock', 'web_audio', 'gamepad', 'vibration'];
const ESSENTIAL = ['secure_context', 'webrtc', 'video.h264'];
const HEALTH_EVERY_MS = 15000;

const state = { exit: null, staying: false, leaving: false, catalog: null, report: null, shell: null, reachable: null, healthTimer: null, donor: null, healths: new Map(), view: 'all',
  gamesKey: null, partyMode: false, partyBusy: false, joining: false, failShown: null, acked: false, rulesThen: null,
  mode: 'full', page: 'home', tab: 'people', chatStatus: 'closed', chatSaid: 0,
  polled: false, libView: 'medium', filters: { players: 0, screen: 'any' },
  // screen: what has the frame's middle (main: a place; scene: the briefing; going: on the way to a game)
  // game: the title whose page is open; back: where that page was opened from, to return there exactly
  // round: the briefing on screen (its id)
  // left: the round this document is leaving for; held: the Host's way-out screen on show (goingHost)
  // moveHeld: a move to a round that arrived while this phone was offline waits for the network
  // (ADR 0011 decision 3); answers: Party Core answers so far; heldAnswers: how many there were when
  // the move began to wait (a later one proves the network); lookTimer: the next look while it waits
  left: null, held: null, lobbyBusy: false, moveHeld: false, answers: 0, heldAnswers: 0, lookTimer: null,
  // preview: Home's facts open in place ({ id, from: 'stage' | 'great' | 'recent' }); flight: the art in the air
  preview: null, flight: null,
  screen: 'main', declined: null, round: null, game: null, back: null, rulesGame: null,
  // failingSince: when Party Core stopped answering (ms), or null; answered: something on the box
  // still answers; passed: hosting changed hands while this phone watched (lib/states.js);
  // box: the status document, asked for by the Host only; entries: the shelf as last drawn
  failingSince: null, answered: false, signin: false, lostTimer: null, trying: false, passed: null, box: null, entries: null,
  // covers / wideCovers: the owner's square and wide cover for a game (id -> path), from covers/index.json; badArt: the picture
  // addresses (owner, package, first-party) that would not load on this phone since the page last started
  covers: new Map(), wideCovers: new Map(), badArt: new Set(),
  // heroWide: whether each stage's box (Home's, the briefing's) is wide enough for a game's banner
  // (lib/cover-art.js heroIsWide); set from the box's own size once it is on screen, guessed from the window until then
  heroWide: { home: false, scene: false } };
state.heroWide.home = heroIsWide(window.innerWidth / Math.min(468, Math.max(280, 0.55 * window.innerHeight)));
state.heroWide.scene = heroIsWide(window.innerWidth / Math.min(280, Math.max(200, 0.33 * window.innerHeight)));

async function getJSON(url, init) {
  const res = await fetch(url, init);
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
  return res.json();
}

/** Does the Pi answer? api/origin.json comes from nginx on the Party box and is never answered
 * from the offline copy; anything else answering (another network's portal) does not count. */
async function checkReach() {
  try {
    const origin = await getJSON('api/origin.json', { cache: 'no-store' });
    return Boolean(origin && origin.schema === 'avrana.origin/v0');
  } catch {
    return false;
  }
}

async function health(path) {
  if (!path) return null;
  try {
    const res = await fetch(path, { cache: 'no-store', signal: AbortSignal.timeout(4000) });
    if (!res.ok) return { running: false };
    let body = null;
    try { body = await res.json(); } catch { /* health without details */ }
    const count = (v) => (Number.isInteger(v) ? v : null);
    const running = !(body && (body.error || body.emulator_running === false));
    return { running, players: count(body && body.players), max: count(body && body.max_players) };
  } catch {
    // No answer at all (out of range, a slow box): the tile still cannot be played from here, but
    // nobody knows the game is off, and the shelf does not say so (lib/library.js consequence).
    return { running: false, unknown: true };
  }
}

function setStatus(kind, text) {
  const status = $('status');
  status.dataset.state = kind;
  $('status-text').textContent = text;
  $('secure').hidden = !(kind === 'ok' && window.isSecureContext);
  // Connected, secure and not in Limited Mode: nothing a person needs to read (the words stay for
  // a screen reader). Anything else is said on the page.
  status.dataset.quiet = String(kind === 'ok' && window.isSecureContext && state.mode !== LIMITED);
}

const FIT = {
  ready: ['circle-check', 'Works on this phone'],
  limited: ['circle-alert', 'Works, with limits'],
  watch: ['eye', 'You can watch'],
  no: ['circle-slash', 'Not on this phone'],
};

function chipFor(result) {
  const fit = FIT[result.outcome] ? result.outcome : 'no';
  const [name, text] = FIT[fit];
  return h('span', { class: 'avrana-fit', 'data-fit': fit }, icon(name), text);
}

const ACCENT = /^#[0-9a-f]{6}$/i;

const ARTWORK = /^art\/(lan|kenney)-[A-Za-z0-9_]+\.svg$/;

/** Keep or drop a favourite: a toggle with a name per game. Focus stays on it after the redraw. */
function favButton(game, cls = '') {
  const on = profile.isFavorite(game);
  return h('button', { type: 'button', class: 'btn btn-ghost btn-square avrana-fav ' + cls, 'data-fav': game.id,
    'aria-label': (on ? 'Remove ' : 'Add ') + game.name + (on ? ' from favorites' : ' to favorites'),
    'aria-pressed': String(on), onclick: (event) => {
      const within = event.currentTarget.closest('#game-detail, #games');
      try { profile.toggleFavorite(game); renderProfile(); renderGames(false); }
      catch (err) { $('profile-note').textContent = err.message; }
      // The redraw replaced this button. When its row has left the shelf (un-kept in Favorites),
      // focus goes to the tab that is showing, never nowhere.
      const again = within && within.querySelector(`[data-fav="${CSS.escape(game.id)}"]`);
      (again || (within && within.id === 'games' ? $('game-views').querySelector('[aria-pressed="true"]') : null))?.focus();
    } }, icon('heart'));
}

/** A cover, by the ladder of lib/cover-art.js for where it is drawn: the cover the owner supplied for the
 * title (AVR-306), else the package's own picture for the place (a wide hero: its banner; a tile or a rail:
 * its cover; a list row, `small`: its icon), else the others, else the title's own art, else its kind icon on
 * its own colour. `mark` is the player range for the corner (lib/library.js seatsMark), or null. `shape`:
 * 'stage' for Home's (`place` 'home') and the briefing's ('scene') stage, wide or narrow by its measured box
 * (`state.heroWide`), 'wide' for a game's page (always 16:9), 'tall' for a 3:4 rail cover; square otherwise. */
function tileCover(game, mark, shape = '', small = false, place = 'home') {
  const art = ARTWORK.test(game.artwork || '') ? game.artwork : null;
  const context = contextOf(shape, small);
  const rung = pickArt(game, context, { own: state.covers.get(game.id) || null, ownWide: state.wideCovers.get(game.id) || null, art, wide: shape === 'wide' || (shape === 'stage' && state.heroWide[place]) }, state.badArt);
  const banner = Boolean(rung.fit);                                           // a banner: the width of the stage, never cropped at the sides ('whole': no cover, a narrow stage)
  const flat = !banner && (rung.kind === 'own' || rung.kind.startsWith('package-'));   // a picture whole in its box, not cropped to fill it
  const hero = context === 'hero';
  const el = h('span', { class: 'avrana-cover' + (shape ? ' ' + shape : '') + (rung.src ? ' has-art' : '') + (flat ? ' own-art' : '') + (banner ? ' banner-art' : '') + (rung.fit === 'whole' ? ' banner-low' : '') + (rung.kind === 'art' && rung.src.startsWith('art/kenney-') ? ' icon-art' : ''), 'data-art': rung.kind },
    // (a hero is the first thing on the page: asked for now; the rest of the shelf waits until it is near)
    rung.src ? h('img', { src: rung.src, alt: '', loading: hero ? 'eager' : 'lazy', fetchpriority: shape === 'stage' ? 'high' : null, decoding: 'async', width: rung.w, height: rung.h,
      // A picture that will not load (the box out of reach, nginx not serving package art yet, a format
      // this phone cannot draw) gives way to the next rung, here and wherever it is drawn next.
      onerror: () => { state.badArt.add(rung.src); el.replaceWith(tileCover(game, mark, shape, small, place)); },
    }) : icon(kindIcon(game)),
    mark ? h('span', { class: 'seats' + (mark.ok ? '' : ' no') }, icon(mark.ok ? 'users' : 'triangle-alert'), mark.text) : null);
  if (ACCENT.test(game.accent || '')) el.style.setProperty('--game-accent', game.accent);
  return el;
}

/** The stage's art follows the stage's box, not the phone: when the box crosses between wide and narrow
 * (a turn of the phone, a larger text size, a window resized) the stage's cover is drawn again from the other
 * end of the ladder. Only the stage is redrawn, and only when the answer changes (heroIsWide keeps a band
 * around the line), so nothing loops: drawing the art never changes the box, which the art does not size. */
function fitHero(box) {
  const stage = box.matches('.avrana-stage') ? box : box.querySelector('.avrana-stage');
  const rect = stage ? stage.getBoundingClientRect() : null;
  if (!rect || !rect.width || !rect.height) return;
  const place = stage.id === 'scene-stage' ? 'scene' : 'home';
  const wide = heroIsWide(rect.width / rect.height, state.heroWide[place]);
  if (wide === state.heroWide[place]) return;
  state.heroWide[place] = wide;
  const cover = stage.querySelector('.avrana-cover.stage');
  const id = (stage.closest('[data-game]') || {}).dataset?.game;
  const game = id && state.catalog?.games?.find((g) => g.id === id);
  if (cover && game) cover.replaceWith(tileCover(game, null, 'stage', false, place));
}
const heroWatch = typeof ResizeObserver === 'function' ? new ResizeObserver((entries) => entries.forEach((entry) => fitHero(entry.target))) : null;

const warnLine = (note, cls) => (note ? h('span', { class: cls }, icon(note.icon), note.text) : null);
/** What a cover says to a screen reader: the title, who can play, where it is seen, and anything
 * that stands in the way on this phone. */
const spoken = ({ game, note }, people) => [game.name,
  seatsMark(game, people).ok ? playersText(game.players) : seatsPhrase(game, people),
  screenText(game).text, note && note.text].filter(Boolean).join('. ');

/** Where a cover leads: the game's own page. The link is a real one (a new tab, a long press, the
 * phone's Back all work); a plain tap opens the page with where it was opened from, so Back lands
 * on the same cover. */
const gameLink = (game) => ({ href: '#game/' + game.id, onclick: (event) => openFrom(event, game.id) });

/** A cover on a shelf. It opens the game's page; it never starts one. */
function tile(entry, people, { seats = true, meta = true } = {}) {
  const { game, note } = entry;
  return h('li', {}, h('a', { class: 'avrana-tile', 'data-game': game.id, 'data-note': note ? note.kind : null,
    'aria-label': spoken(entry, people), ...gameLink(game) },
  tileCover(game, seats ? seatsMark(game, people) : null),
  h('span', { class: 't', text: game.name }),
  meta ? h('span', { class: 'm', text: screenText(game).text }) : null,
  warnLine(note, 'm warn')));
}

/** The same title as a row of the list, with its sentence and its facts in words. */
function row(entry, people) {
  const { game, note } = entry;
  const mark = seatsMark(game, people), screen = screenText(game);
  return h('li', { class: 'avrana-row' },
    h('a', { class: 'open', 'data-game': game.id, 'data-note': note ? note.kind : null,
      'aria-label': spoken(entry, people), ...gameLink(game) },
    tileCover(game, null, '', true),
    h('span', {}, h('span', { class: 't', text: game.name }),
      game.summary ? h('span', { class: 'd', text: game.summary }) : null,
      h('span', { class: 'f' },
        h('span', { class: mark.ok ? null : 'no' }, icon(mark.ok ? 'users' : 'triangle-alert'), seatsPhrase(game, people)),
        h('span', {}, icon(screen.icon), screen.text),
        warnLine(note, 'no')))),
    favButton(game));
}

/** Put `next` where `parent`'s children are, touching only what changed, so a periodic refresh
 * never moves keyboard focus off an unchanged control. A child marked data-sync="list" is kept and
 * its own children are compared the same way. */
function sync(parent, next) {
  const old = [...parent.children];
  if (old.length !== next.length || old.some((el, i) => el.tagName !== next[i].tagName || el.className !== next[i].className)) {
    // A node came or went (a game's rules arrived, a line no longer applies). What did not change
    // stays where it is, in order, so focus on it is not lost; the rest is put in around it.
    let at = 0;
    for (const node of next) {
      const found = old.findIndex((el, i) => i >= at && el.isEqualNode(node));
      if (found < 0) { parent.insertBefore(node, old[at] || null); continue; }
      for (let i = at; i < found; i++) old[i].remove();
      at = found + 1;
    }
    for (let i = at; i < old.length; i++) old[i].remove();
    return;
  }
  next.forEach((node, i) => {
    if (old[i].isEqualNode(node)) return;
    if (node.dataset.sync !== 'list') { old[i].replaceWith(node); return; }
    for (const attr of [...old[i].attributes]) if (!node.hasAttribute(attr.name)) old[i].removeAttribute(attr.name);
    for (const attr of node.attributes) old[i].setAttribute(attr.name, attr.value);
    sync(old[i], [...node.children]);
  });
}

function liveText(hp) {
  if (!hp) return null;
  if (!hp.running) return 'Not running right now';
  if (hp.players !== null && hp.max !== null) {
    return hp.players >= hp.max ? 'Full right now' : `${hp.players} of ${hp.max} playing`;
  }
  return 'Running';
}

/** A game's own page: what it is, whether it suits the people here and this phone, and its one
 * button. The facts, the fit, the live state and the button are the ones the Library's tile has
 * always had; only the Host's button moves the Party, and it does what it did. */
function detailNodes(entry, people) {
  const { game, result, live: hp, note } = entry;
  const ob = ONBOARDING.get(game.id) || null;
  const target = launchTarget(game);
  const installed = Boolean(game.installed && game.entry);
  const why = installed ? explain(result, state.catalog.labels || {}) : '';
  const running = installed && Boolean(target) && !(hp && !hp.running);
  const fits = result.outcome !== 'unavailable';
  const remember = (event) => {
    try {
      if (!profile.snapshot().name) {
        event.preventDefault(); openProfile();
        $('profile-note').textContent = 'Choose your Party name before opening a game.';
        return;
      }
      profile.ensureToken(); profile.remember(game); renderProfile();
    }
    catch (err) { event.preventDefault(); $('profile-note').textContent = err.message; }
  };
  const label = result.outcome === 'watch' ? 'Watch' : 'Play';
  const view = state.partyMode ? party.view() : null;
  const mode = view ? tileMode(game, view) : null;
  const inRound = roundInTheWay(view);          // AVR-88: a member in a round is offered no other Play
  const next = note && note.kind === 'off' ? null : suggestMode(game, view, state.catalog);
  const action = inRound && (!mode || mode.kind === 'starting') ? roundLine(inRound)
    : mode ? partyAction(game, mode, view.members.find((m) => m.host))
    : running && fits
    ? h('a', { class: 'btn btn-primary', href: target, onclick: remember }, icon(label === 'Watch' ? 'eye' : 'play'), label)
    : running
      ? h('a', { class: 'btn btn-outline', href: target, onclick: remember, text: 'Try anyway' })
      : h('button', { type: 'button', class: 'btn', disabled: true, text: installed ? 'Play' : 'Not installed' });
  // What the Host's button does to everyone, said beside it (it moves the whole Party at once).
  const helper = !mode ? null : mode.kind === 'start' ? 'Moves everyone to this game.'
    : mode.kind === 'wait' ? null : 'Everyone plays together: the host starts it.';
  const live = mode ? null
    : installed && hp?.integration === false ? 'Games update needed before opening here' : installed ? liveText(hp) : 'Experimental · Not installed on this Party box';
  const screen = screenText(game);
  const how = howText(game);
  const fit = view && view.me ? fitLine(game, people) : null;
  const about = ob && ob.premise && ob.premise !== game.summary ? ob.premise : '';
  return [
    tileCover(game, null, 'wide'),
    h('h1', { id: 'game-title', tabindex: '-1', text: game.name }),
    game.summary ? h('p', { class: 'avrana-premise', text: game.summary }) : null,
    about ? h('p', { class: 'avrana-about', text: about }) : null,
    h('p', { class: 'avrana-game-facts m-0' },
      h('span', {}, icon('users'), playersText(game.players)),
      h('span', {}, icon(screen.icon), screen.text)),
    how ? h('p', { class: 'avrana-line quiet', text: capitalize(how) }) : null,
    game.hardwareValidationRequired ? h('p', { class: 'avrana-line quiet', text: 'Needs a device check before use.' }) : null,
    fit ? h('p', { class: 'avrana-line' + (fit.ok ? '' : ' warn'), 'data-suits': String(fit.ok) }, icon(fit.icon), h('span', { text: fit.text })) : null,
    // where the page does not already say it in the game's own words (a Party game, whose live
    // line is the Host's): the same words as its cover
    mode && note && note.kind === 'off' ? h('p', { class: 'avrana-line warn', 'data-note': note.kind }, icon(note.icon), h('span', { text: note.text })) : null,
    installed ? h('div', { class: 'grid gap-1' }, chipFor(result), why ? h('p', { class: 'why m-0', text: why }) : null) : null,
    live ? h('p', { class: 'avrana-line quiet', text: live }) : null,
    h('div', { class: next ? 'avrana-act with-next' : 'avrana-act', 'data-sync': 'list' }, action, suggestControl(next, game), favButton(game)),
    suggestLine(next, game, view),
    helper ? h('p', { class: 'avrana-helper', text: helper }) : null,
    ob ? h('ul', { class: 'avrana-list' }, h('li', {}, h('button', { type: 'button', 'data-rules': game.id, 'aria-haspopup': 'dialog',
      onclick: () => openRules(game, ob) }, icon('book-open'), h('span', { text: 'How to play' }), h('span', { class: 'val' }, icon('chevron-right'))))) : null,
  ].filter(Boolean);
}

// ---- next-game suggestions (AVR-88; proposals.next_suggestions, off by default) -----------------

/** Instead of Play, for a member while the Party is in a round: what is on. */
function roundLine(id) {
  const on = partyGame(state.catalog, id);
  return h('p', { class: 'wait', 'data-round': '' }, icon('users'), h('span', {}, `The Party is playing ${on ? on.name : 'a game'}.`));
}

/** A member's one control for a title: suggest it, take that back, or approve someone else's. */
function suggestControl(next, game) {
  if (!next) return null;
  return next.kind === 'suggest' ? suggestButton(next.game, game.name)
    : next.kind === 'mine' ? withdrawButton(next.row, 'Remove suggestion') : approveButton(next.row);
}

/** What is known about this title as the next one, for everyone, the Host included. With suggestions on the
 * line is always there, hidden while it has nothing to say: one that came and went would have sync() rebuild
 * the buttons beside it, and take focus from whoever is on one. */
function suggestLine(next, game, view) {
  if (!suggestionsOn(view)) return null;
  const row = next && next.kind === 'suggest' ? null : suggestionRows(view, state.catalog).find((r) => r.game.id === game.id);
  const text = row ? `${byWords(row)}. ${approvalWords(row.approvals)}.`
    : next && next.replaces ? `This replaces your suggestion, ${next.replaces}.` : '';
  return h('p', { class: 'avrana-helper', 'data-suggested': row ? '' : null, hidden: !text, text });
}

/** Home's list, for everyone here. The title leads to its page, where the Host's own Start is. */
function renderNextUp(view) {
  const rows = suggestionRows(view, state.catalog), last = suggestionsOn(view) ? lastWords(view, state.catalog) : '';
  const hide = !rows.length && !last;
  if (hide && $('next-up').contains(document.activeElement)) titleEl().focus({ preventScroll: true });
  $('next-up').hidden = hide;
  if (hide) { $('next-list').replaceChildren(); return; }
  const host = view.members.find((m) => m.host);
  $('next-sub').textContent = view.me.host ? 'You choose what’s next. These are only suggestions.'
    : host ? `${host.name} chooses what’s next.` : '';
  $('next-list').hidden = !rows.length;
  drawSuggestions($('next-list'), rows.map((r) => suggestionItem(r, { link: gameLink(r.game),
    lead: h('span', { class: 'thumb', 'aria-hidden': 'true' }, tileCover(r.game, null, '', true)) })));
  $('next-last').textContent = last;
}

// ---- Party mode (ADR 0011: one party, one place, the host moves it) ---------------------------

/** A party game's button, while the party is home. The host's start is the only way it begins;
 * everyone else reads who starts it, as a sentence and not a button that cannot be pressed. */
function partyAction(game, mode, host) {
  if (mode.kind === 'profile') {
    return h('button', { type: 'button', class: 'btn btn-outline', text: 'Choose your name to play',
      onclick: () => openProfile() });
  }
  if (mode.kind === 'reconnect') {
    return h('button', { type: 'button', class: 'btn btn-outline', text: 'Reconnect to play', onclick: () => reconnect() });
  }
  if (mode.kind === 'start') {
    // Busy is said, not enforced by removing the button from reach: it keeps its place and the
    // focus while the start is on its way (hostStart ignores a second press).
    // The game is read from the button when it is pressed, never remembered by it.
    return h('button', { type: 'button', class: 'btn btn-primary', 'data-sync': 'list', 'data-start': mode.game,
      'aria-disabled': String(Boolean(state.partyBusy)),
      onclick: (event) => hostStart(event.currentTarget.dataset.start) }, icon('play'), 'Start for everyone');
  }
  if (mode.kind === 'wait') {
    return h('p', { class: 'wait', 'data-wait': '' }, icon('users'),
      h('span', {}, 'The host starts it. ', ...(host ? [h('bdi', { text: host.name }), ' chooses what the Party plays.'] : ['Nobody is hosting right now.'])));
  }
  return h('button', { type: 'button', class: 'btn', disabled: true, text: 'Starting…' });
}

async function hostStart(id) {
  if (state.partyBusy || !id) return;
  const game = partyGame(state.catalog, id) || { name: 'The game' };
  state.partyBusy = true;
  $('party-note').textContent = '';
  renderGames(false);
  const res = await party.launch(id);
  state.partyBusy = false;
  if (!res.ok) {
    $('party-note').textContent = res.message || `${game.name} didn’t start. Please try again.`;
    $('content').scrollTop = 0;                  // the reason is at the top of the page, in sight
  }
  await renderGames(false);
  if (!res.ok) refocusStart();
}

/** The Host's button was redrawn while a start was on its way. When the start came to nothing and
 * the Party did not move, focus goes back to the button and is not left nowhere. */
function refocusStart() {
  if (state.screen !== 'main' || state.page !== 'game' || document.activeElement !== document.body) return;
  $('game-detail').querySelector('.avrana-act .btn:not(:disabled)')?.focus({ preventScroll: true });
}

/** This phone's profile, as Party Core takes it (16 characters, a bundled avatar). */
function partyIdentity() {
  const me = profile.snapshot();
  const name = (me.name || '').trim().slice(0, 16).trim();
  return name ? { name, avatar: me.avatar } : null;
}

/** Presence is automatic (ADR 0011): once this phone has a profile it is in the party. Called on
 * every view, so a reopened page, a new party after a restart or a fresh profile all just join. */
async function ensurePresent(view) {
  if (view.me || view.departed || state.joining) return;   // left on purpose (AVR-580): only Reconnect brings it back
  const who = partyIdentity();
  if (!who) return;
  state.joining = true;
  const res = await party.join(who.name, who.avatar);
  state.joining = false;
  if (!res.ok && res.error !== 'left_party') $('party-note').textContent = res.message ? `${res.message} Change it in your profile.` : '';
}

/** Reconnect (AVR-580): the person's own opt back in after Leave. Party Core then puts this phone
 * where the Party is now; nothing here remembers where it was. */
async function reconnect() {
  const who = partyIdentity();
  if (!who) { openProfile(); return; }
  if (state.joining) return;
  state.joining = true;
  $('reconnect-btn').disabled = true;
  const res = await party.reconnect(who.name, who.avatar);
  state.joining = false;
  $('reconnect-btn').disabled = false;
  $('reconnect-note').textContent = res.ok ? '' : res.error === 'offline' || res.status >= 500
    ? 'Couldn’t reach the party. Check the Wi-Fi and try again.' : res.message || 'Couldn’t reconnect. Please try again.';
  if (!res.ok) $('reconnect-btn').focus();
}

/** Leave Party (AVR-580): say what it does, to the Host most of all, then ask. It changes only this
 * person's membership; it is not Home, End or Quit & Spectate. `fromGame`: the same question for a
 * guest who asked from a game page (exitOpen); Stay then closes that request. Focus goes to Stay,
 * the choice that changes nothing, only when the sheet opens. */
function openLeave({ fromGame = false } = {}) {
  const view = party.view(), impact = view && view.me && view.me.leave;
  if (!impact) return;
  const words = leaveWords(impact);
  $('leave-from-game').hidden = !fromGame;
  $('leave-text').textContent = words.text;
  $('leave-host').textContent = words.host;
  $('leave-cancel').textContent = fromGame ? 'Stay in Party' : 'Stay';
  if ($('leave').open) return;
  $('leave-note').textContent = '';
  $('leave-confirm').disabled = false;
  $('leave').showModal();
  $('leave-cancel').focus();
}

/** A guest's exit request (AVR-580 guest exit, Party PR #184): a game page of another origin asked
 * Party Core, and the bridge's existing `navigate` brought this phone here, a top-level Party page no
 * game can draw over. Party Home asks Leave or Stay and holds the page while it asks. The question
 * belongs to its request: it stays on screen for as long as that request is open, even once Party
 * Core stops moving pages for it, so nobody is taken away mid-decision. Stay (here or in another
 * tab), Leave or Reconnect closes the request, and then the page follows the party again. Returns
 * true while it holds the page. */
function exitOpen(view) {
  const ex = view.me ? view.me.exit : null;
  if (state.staying) return true;                               // Stay is on its way: hold, ask nothing
  if (state.exit && (!ex || ex.id !== state.exit)) {            // closed elsewhere: follow the party
    state.exit = null;
    if ($('leave').open) $('leave').close();
    return false;
  }
  if (!state.exit && !(ex && ex.live)) return false;            // nothing asked, or asked too long ago
  show('main');                                                 // before the request is held: a move closes sheets
  state.exit = ex.id;
  renderParty(view);
  openLeave({ fromGame: true });
  return true;
}

/** PROPOSAL home_in_round (AVR-703, Concept K K2): this member opened Party Home from the floating
 * Party control during a round. Home shows who is here and the round as "Game on", with Back to game
 * as the one action; nothing here ends the round. Returns true while it holds the page. */
function homeVisit(view) {
  const at = locationOf(view).at;
  const visiting = Boolean(view.me && view.me.home_visit && (at === 'game' || at === 'results'));
  $('k2').hidden = !visiting;
  if (!visiting) return false;
  show('main');
  renderParty(view);
  $('home-top').hidden = true;
  $('k2-title').textContent = gameName(view);
  if (suggestionsOn(view) && state.entries) {   // a game's facts, open on its page or in place, follow the list
    renderDetail(state.entries, view.members.length);
    if (state.preview) renderPreview(state.entries, view.members.length);
  }
  return true;
}
$('k2-back').addEventListener('click', async () => {
  $('k2-back').disabled = true;
  $('k2-error').textContent = '';
  const res = await party.backToGame();
  $('k2-back').disabled = false;
  if (!res.ok) { $('k2-error').textContent = 'Couldn’t reach the Party. Check the Wi-Fi and try again.'; return; }
  const view = party.view();
  if (view) onPartyView(view, view);
});

/** Stay in the Party: close the request; the view that answers takes the page where the party is. */
async function stayInParty() {
  if (state.leaving) return;            // Leave is on its way: it answers the question
  state.staying = true;
  const res = await party.stay();
  state.staying = false;
  if (!res.ok && state.exit) {          // not closed: still in the Party, still asked
    openLeave({ fromGame: true });
    $('leave-note').textContent = 'Couldn’t reach the Party. Check the Wi-Fi and try again.';
    return;
  }
  const view = party.view();
  if (view) onPartyView(view, view);
}

async function confirmLeave() {
  $('leave-confirm').disabled = true;
  state.leaving = true;                   // the sheet cannot be dismissed (or mean Stay) while Leave is on its way
  const res = await party.leave();
  state.leaving = false;
  if (!res.ok) {          // not confirmed: Party Core may or may not have removed this phone, so do not claim it
    $('leave-note').textContent = 'Couldn’t confirm that you left. Check the Wi-Fi and try again.';
    $('leave-confirm').disabled = false;
    return;
  }
  state.exit = null;                      // answered: closing the sheet is not a Stay
  $('leave').close();
  if (state.page !== 'home') { history.pushState(null, '', location.pathname + location.search); showPage('home'); }
  renderParty(party.view());
  $('reconnect-h').focus({ preventScroll: true });
}

/** A person on the Party page (Concept K, AVR-710): one row of the group. The face (dimmed when
 * away), the name, and what is true of them in words under it ("Here", "Away", "Here · Limited
 * Mode"), never colour or a dimmed face alone. The Host's row has the HOST tag. The Host can make
 * someone who is here the host (Party Core refuses anyone else, and says why). */
function personRow(m, hands) {

  return h('li', { 'data-id': m.id, 'data-away': m.away ? '' : null, 'data-mode': m.limited ? LIMITED : null },
    avatarNode({ avatar: m.avatar || '' }, 'sm'),
    h('span', { class: 'line' },
      h('span', { class: 'who' }, h('bdi', { text: m.name }), m.me ? ' (you)' : null),
      // ("Limited", as the drawer and the line-up say it: ADR 0012 D4)
      h('span', { class: 'sub' }, h('span', { text: m.away ? 'Away' : 'Here' }),
        m.limited ? h('span', { 'aria-hidden': 'true', text: ' · ' }) : null, m.limited ? h('span', { class: 'mode', text: 'Limited' }) : null)),
    m.host ? h('span', { class: 'avrana-tag host', text: 'Host' }) : null,
    hands && !m.me && !m.away && !m.host
      ? h('button', { type: 'button', class: 'btn btn-outline btn-sm hand', 'data-to': m.id, 'aria-label': `Make ${m.name} the host`,
        onclick: (event) => handHost(event.currentTarget.dataset.to) }, 'Make host')
      : null);
}

/** Hosting handed over: the page says so through the Party's own lines (host line, chat), and
 * focus goes to the people's heading, since the button is gone. A refusal says Party Core's why. */
async function handHost(to) {
  if (state.partyBusy) return;
  state.partyBusy = true;
  $('people-note').textContent = '';
  try {
    const res = await party.handHost(to);
    if (!res.ok) $('people-note').textContent = (res.body && res.body.message) || 'Hosting wasn’t handed over. Try again.';
    else $('party-h').focus({ preventScroll: true });
  } finally {
    state.partyBusy = false;
  }
}

/** A person at the party: face, name, and what is true of them in words (never colour or an
 * icon alone). The drawer's rows. */
function personItem(m, size = '') {
  return h('li', { 'data-choice': m.choice || null, 'data-away': m.away ? '' : null,
    'data-mode': m.limited ? LIMITED : null },
    avatarNode({ avatar: m.avatar || '' }, size),
    h('span', { class: 'who' }, h('bdi', { text: m.name }), m.me ? ' (you)' : null),
    h('span', { class: 'tags' },
      m.host ? h('span', { class: 'avrana-tag', text: 'Host' }) : null,
      // ADR 0012 D4: how each member reaches the party is visible to everyone
      m.limited ? h('span', { class: 'avrana-tag mode', text: 'Limited' }) : null,
      m.away ? h('span', { class: 'avrana-tag quiet', text: 'Away' }) : null));
}

const FOLD_KEY = 'avrana-limited-folded';

/** The Limited Mode banner (ADR 0012): shown only when Party Core says this phone reached it
 * over the plain-HTTP fallback. Plain words, what is missing on this phone, how it is restored. */
function renderLimited() {
  const on = state.mode === LIMITED && Boolean(state.report);
  // The mode is always marked on the phone it applies to: in full on Home until its person folds
  // the notice away (the owner, 2026-10-06), and by the mark in the top bar everywhere else, which
  // opens the same words over that page. The notice and the mark are never shown together. A
  // fold lasts for this visit: the next time the phone opens the Party in Limited Mode it is
  // told once more.
  // The briefing has no Home to say it on, so it carries the mark; its sheet has no link that
  // leaves the page (GAME-UX-CONTRACT rule 3.2).
  const folded = on && kept('sessionStorage', FOLD_KEY) === '1';
  $('limited').hidden = !on || folded;
  const brief = state.screen === 'scene';
  $('limited-mark').hidden = !on || (!brief && state.page === 'home' && !folded);
  $('about-leave').hidden = brief;
  if (!on) { if ($('about-limited').open) $('about-limited').close(); return; }
  const caps = statuses(state.report);
  const notice = limitedNotice({ caps, blocked: state.catalog ? blockedGames(visibleGames(state.catalog), caps) : [] });
  for (const where of ['limited', 'about']) {
    $(`${where}-intro`).textContent = notice.intro;
    $(`${where}-list`).replaceChildren(...notice.missing.map((text) => h('li', { text })));
    $(`${where}-restore`).textContent = notice.restore;
  }
}

// ---- the frame: four places, the Party control, the drawer ---------------------------------------

/** Show one of the shell's places. The party's own location is not this function's business:
 * show() hides the whole frame while the party is anywhere but home. */
function showPage(page, focus = false, game = null, back = null) {
  if (page !== 'home' && !(page === 'game' && back && back.within === 'home-preview')) { state.preview = null; delete state.previewNext; }
  state.page = page;
  state.game = page === 'game' ? game : null;
  state.back = page === 'game' ? back : null;
  if (page !== 'game' || $('game-detail').dataset.id !== game) {   // nothing of another game's page is kept
    $('game-detail').replaceChildren();
    for (const key of ['id', 'outcome', 'party']) delete $('game-detail').dataset[key];
  }
  for (const el of $('content').querySelectorAll('[data-page]')) el.hidden = el.dataset.page !== page;
  // A game's page is not a place of its own: the bar keeps the place it was opened from.
  const under = page === 'game' ? (state.back ? state.back.page : 'library') : page;
  for (const link of $('nav').querySelectorAll('a')) {
    if (link.dataset.go === under) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current');
  }
  if ($('nav').dataset.at && $('nav').dataset.at !== under) enter($('nav'));   // the lens swells as it moves (tier 2)
  $('nav').dataset.at = under;                   // where the lens slides to (CSS)
  document.documentElement.dataset.place = page;
  renderTop();
  renderLimited();
  if (page === 'game') renderGames(false);
  if (focus) { $('content').scrollTop = 0; titleEl().focus({ preventScroll: true }); }
}

/** The heading that names what is on screen, for focus after a move: the top bar's title, or on a
 * game's page the game's own name (the bar there holds the way back). */
const titleEl = () => (state.screen === 'main' && state.page === 'game' ? $('game-title') || $('top-back') : $('top-title'));

/** The top of the frame. Home: the Spire-A Home button (the page's name stays for a screen reader);
 * Party, Library and Me: the place's name; a game's page: the way back; a briefing: "Getting
 * ready". On the right, the utility: Search everywhere but a briefing (which has no Library),
 * Filters and View on the Library, and the Limited mark where it applies (renderLimited). */
function renderTop() {
  const brief = state.screen === 'scene', game = !brief && state.page === 'game';
  const home = !brief && state.page === 'home';
  const from = state.back ? state.back.page : 'library';
  $('top-back').hidden = !game;
  $('top-back').setAttribute('href', '#' + from);
  $('top-back-word').textContent = backWord(from);
  $('top-home').hidden = !home;
  $('top-title').hidden = game;
  const title = brief ? 'Getting ready' : pageTitle(state.page);
  $('top-title').textContent = title;
  $('top-title').classList.toggle('sr-only', home);
  $('top-title').classList.toggle('quiet', brief);
  $('util-search').hidden = brief || state.page === 'library';       // the Library has its own search field
  for (const id of ['lib-filter', 'lib-view']) $(id).hidden = brief || state.page !== 'library';
  if (!game) document.title = home ? title : `${title} · Avrana Party`;
}

/** Search, from the utility: the Library's search field, wherever it was asked for. */
function openSearch() {
  closeSheets();
  if (state.page !== 'library') { history.pushState(null, '', '#library'); showPage('library'); }
  // (no search field while the Pi is out of reach: focus then goes to the page's name, never nowhere)
  if ($('game-search').getClientRects().length) $('game-search').focus(); else $('top-title').focus();
}

/** A cover was tapped: its page opens as a new history entry that carries where it was opened
 * from (the place, its scroll, the cover). Both are made in the same step, so nothing a person
 * does next, however fast, can separate the page from its way back. Any other kind of click (a
 * new tab, a modifier key) is left to the link. */
function openFrom(event, id) {
  if (event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const from = { page: state.page === 'game' ? 'library' : state.page, scroll: $('content').scrollTop, id,
    within: event.currentTarget.closest('#games, #home-games, #home-preview')?.id || null };
  try { history.pushState({ avranaFrom: from }, '', '#game/' + id); } catch { return; }   // the plain link still works
  event.preventDefault();
  closeSheets();
  go();
}

/** Where the game's page on screen was opened from: what its history entry carries (a tap on a
 * cover, and the phone's Forward or a reload afterwards), else nothing (a typed address). */
function origin(id) {
  const kept = history.state && history.state.avranaFrom;
  return kept && kept.id === id && PAGES.includes(kept.page) ? { page: kept.page, scroll: Number(kept.scroll) || 0, id,
    within: ['games', 'home-games', 'home-preview'].includes(kept.within) ? kept.within : null } : null;
}

/** Show what the address names: a game's page, or one of the four places. Coming back from a
 * game's page to the place it was opened from restores that place as it was. */
function go(focus = true) {
  const id = gameOf(location.hash);
  if (id) { showPage('game', focus, id, origin(id)); return; }
  const page = pageOf(location.hash), back = state.back;
  const returning = Boolean(back && back.page === page);
  showPage(page, focus && !returning);
  if (!returning || !focus) return;
  $('content').scrollTop = back.scroll;
  const cover = (back.within ? $(back.within) : $('content')).querySelector(`[data-game="${CSS.escape(back.id)}"]`);
  (cover || $('top-title')).focus({ preventScroll: true });
}

/** Your name and avatar live on Me. */
function openProfile() {
  closeSheets();
  if (state.page !== 'me') { history.pushState(null, '', '#me'); showPage('me'); }
  $('profile').open = true;
  $('profile-name').focus();
}

const chatOn = () => chatOffered({ reachable: state.reachable, member: Boolean(state.partyMode && party.view() && party.view().me) });

/** Home's own words: a nameless phone's first step. Its shelves are drawn with the Library. */
function renderHome() {
  $('home-name').hidden = Boolean(profile.snapshot().name);
  if (state.reachable === false) $('home-games').hidden = true;   // nothing to browse while the Pi is out of reach
}

/** Everything open over the frame. None of it may stay over a place that changed underneath, or
 * over the Party moving (to a briefing, to a game, home again). */
const SHEETS = ['social', 'about-limited', 'lib-filters', 'lib-views', 'leave'];
function closeSheets() {
  for (const id of SHEETS) if ($(id).open) $(id).close();
  if ($('rules').open) $('rules').close();
}

/** The bar's own signals (Concept K retired the Party control at the top): what is new in the
 * Party's chat, as a count on the Party tab and its Chat row and in the tab's name; and Me drawn
 * with this phone's own avatar, the same profile its person sees on Me, whatever page is open. */
function renderBar() {
  $('party-chat-row').hidden = !chatOn();
  const fresh = chatOn() ? chat.state().unread : 0;
  $('nav-unread').textContent = unreadMark(fresh);
  $('party-chat-unread').textContent = unreadMark(fresh);
  $('nav-party').setAttribute('aria-label', partyTabLabel(fresh));
  $('party-chat').setAttribute('aria-label', fresh ? `Party chat, ${fresh === 1 ? '1 new message' : `${fresh} new messages`}` : 'Party chat');
  const me = profile.snapshot();
  const face = me.name || me.pfp ? avatarNode(me, 'nav') : icon('user-round');
  const key = `${me.avatar || ''}|${me.pfp || ''}|${Boolean(me.name)}`;
  if ($('nav-me').dataset.face !== key) { $('nav-me').dataset.face = key; $('nav-me').replaceChildren(face); }
  renderPresence($('scene-presence'), $('scene-faces'), $('scene-here'));
  // Home's row is drawn here too, so it never waits on the catalog (no lead, no shelves: still who is here)
  renderPresence($('home-presence'), $('home-faces'), $('home-here'), true);
  if ($('social').open) renderSocial();
}

/** A compact presence row: up to five faces (away ones dimmed, and said in words beside them),
 * then "+n", and how many are here. Hidden while there is no Party view. */
function renderPresence(row, faces, words, home = false) {
  const view = state.partyMode ? party.view() : null;
  const people = view ? roster(view) : [];
  const host = Boolean(view && view.me && view.me.host);
  if (home) $('home-host').hidden = !host;
  row.hidden = !people.length;
  if (!people.length) return;
  const shown = people.length > 5 ? people.slice(0, 4) : people;
  faces.replaceChildren(...shown.map((m) => {
    const face = avatarNode({ avatar: m.avatar || '' }, 'xs');
    if (m.away) face.dataset.away = '';
    return face;
  }), ...(people.length > shown.length ? [h('span', { class: 'more', text: `+${people.length - shown.length}` })] : []));
  words.textContent = presenceLine(people);
  row.setAttribute('aria-label', presenceLabel(people, { host: home && host }));
}

function renderSocial() {
  const view = state.partyMode ? party.view() : null;
  // Over a briefing the drawer is the people here and nothing else (GAME-UX-CONTRACT rule 3.2):
  // no chat, no way out. It says where the Party is.
  const brief = state.screen === 'scene';
  const chatting = chatOn() && !brief;
  const tab = startTab({ party: Boolean(view), chat: chatting, want: brief ? 'people' : state.tab });
  if (!tab) { $('social').close(); return; }
  state.tab = tab;
  const playing = brief && view ? partyGame(state.catalog, view.session && view.session.game) : null;
  const fresh = chat.state().unread;
  $('tab-chat-unread').textContent = unreadMark(fresh);
  $('tab-chat').setAttribute('aria-label', fresh ? `Chat, ${fresh === 1 ? '1 new message' : `${fresh} new messages`}` : 'Chat');
  $('social-where').hidden = !brief;
  $('social-where').textContent = brief ? `Getting ready${playing ? ` for ${playing.name}` : ''}.` : '';
  $('social-tabs').hidden = !(view && chatting);
  for (const button of $('social-tabs').querySelectorAll('button'))
    button.setAttribute('aria-pressed', String(button.dataset.tab === tab));
  $('pane-people').hidden = tab !== 'people';
  $('chat').hidden = tab !== 'chat';
  $('chat-form').hidden = tab !== 'chat';
  $('social-h').textContent = view ? 'Your Party' : 'Party chat';
  if (view) {
    const limited = new Set(view.members.filter((m) => m.mode === LIMITED).map((m) => m.id));
    $('social-people').replaceChildren(...roster(view).map((m) => personItem({ ...m, limited: limited.has(m.id) }, 'sm')));
  }
  syncChat();           // the side on screen may have changed by itself (this phone left the Party)
}

function openSocial(want) {
  state.tab = want;
  const chatting = chatOn() && state.screen !== 'scene';
  if (startTab({ party: state.partyMode && Boolean(party.view()), chat: chatting, want }) && !$('social').open) $('social').showModal();
  renderSocial();
}

function renderParty(view) {
  const me = view.me;
  const gone = !me && Boolean(view.departed);              // left on purpose: Reconnect? (AVR-580)
  $('party').hidden = false;
  $('party-people').hidden = gone;
  $('reconnect').hidden = !gone;
  $('party-leave-row').hidden = !me;
  $('party-this').hidden = $('party-chat-row').hidden;     // (a heading over nothing is never shown)
  if (me) $('reconnect-note').textContent = '';
  const count = view.members.length;
  $('party-count').textContent = count === 1 ? '1 person' : `${count} people`;
  const host = view.members.find((m) => m.host);
  const people = roster(view);
  const away = awayHost(view);
  $('party-host').textContent = hostLine(me, host, Boolean(away));
  renderHostNote(me ? hostNote({ away, passed: state.passed }) : null);
  const limited = new Set(view.members.filter((m) => m.mode === LIMITED).map((m) => m.id));
  const hands = Boolean(me && me.host);
  sync($('party-members'), people.map((m) => personRow({ ...m, limited: limited.has(m.id) }, hands)));
  renderHome();
  renderBar();
  renderNextUp(view);
  const s = view.session;
  const result = me && s && s.result_summary;
  $('party-result').hidden = !result;
  $('party-result').textContent = result
    ? `${(partyGame(state.catalog, s.game) || {}).name || s.game}: ${result.players.map((p) => `${p.name} ${p.standing}`).join(', ')}.`
    : '';
  const failed = s && s.outcome === 'launch_failed' && me && me.host && s.id !== state.failShown;
  if (failed) {
    state.failShown = s.id;
    const g = partyGame(state.catalog, s.game);
    $('party-note').textContent = `${g ? g.name : s.game} didn’t start.` + (s.detail ? ` ${s.detail}` : '');
    closeSheets();
    $('content').scrollTop = 0;                  // the reason is at the top of the page, in sight
    state.refocus = true;                        // once the page is redrawn (onPartyView)
  }
}

/** A line about the Party: a mark and a sentence. Redrawn only when its words change, so a
 * status that has not changed is not announced again. */
function stateLine(el, note, text = note && note.text) {
  el.hidden = !note;
  if (!note) { el.replaceChildren(); delete el.dataset.said; return; }
  if (el.dataset.said === text) return;
  el.dataset.said = text;
  el.replaceChildren(icon(note.icon), h('span', { text }));
}

/** The Host is away, or hosting passed on (lib/states.js hostNote), where Party Core's rule
 * applies and the shell is on screen: Home and the Party page. A hand-over to this phone is a
 * notice on Home, which its person puts away. */
function renderHostNote(note) {
  const mine = Boolean(note && note.mine);
  stateLine($('party-state'), mine ? null : note);
  stateLine($('people-state'), note, note ? [note.title, note.text].filter(Boolean).join('. ') : '');
  $('host-now').hidden = !mine;
  $('host-now-title').textContent = mine ? note.title : '';
  $('host-now-text').textContent = mine ? note.text : '';
}

/** A notice was put away, or went by itself: focus is not left on a control that is gone. */
function refocusFrom(el) {
  if (el.contains(document.activeElement)) titleEl().focus({ preventScroll: true });
}

// ---- this phone and the Party box ---------------------------------------------------------------

/** Every try at Party Core that ends (lib/party-client.js). The first one in a row that fails
 * starts "Reconnecting"; LOST_AFTER_MS later, still failing, the phone says it lost the box. The
 * client keeps trying throughout, so the first answer puts everything back by itself. */
function onLink({ ok, answered, signin = false }) {
  state.trying = false;
  if (signin || state.signin) {              // nothing to wait for: the page has to load again
    if (!state.signin) { state.signin = true; renderLink(); }
    return;
  }
  if (ok) state.answers += 1;
  if (ok) {
    if (state.failingSince === null) return;
    state.failingSince = null;
    clearTimeout(state.lostTimer);
    gameOrigins.refresh();                      // the box may have restarted with other registrations
    renderLink();
    state.badArt = new Set();                   // a cover that did not load while the box was away is tried again
    refreshHealth();                            // what was off may be on again, and the other way
    return;
  }
  state.answered = answered;
  if (state.failingSince === null) {
    state.failingSince = Date.now();
    state.lostTimer = setTimeout(renderLink, LOST_AFTER_MS + 20);
  }
  renderLink();
}

function renderLink() {
  const link = state.partyMode ? linkState(state.failingSince, Date.now(), state.signin) : 'ok';
  const view = party.view();
  const who = { link, answered: state.answered, host: Boolean(view && view.me && view.me.host) };
  const words = linkWords(who), lost = link === 'lost' || link === 'signin';
  const changed = document.documentElement.dataset.link !== link;
  document.documentElement.dataset.link = link;
  // (Home's "Connected" line would contradict it)
  $('status').hidden = Boolean(words);
  if (!words) refocusFrom($('net'));
  $('net').hidden = !words;
  if (words) {
    $('net').classList.toggle('quiet', !lost);
    $('net').classList.toggle('warn', lost);
    if (changed) $('net-icon').replaceChildren(lost ? icon('wifi-off') : h('span', { class: 'loading loading-spinner loading-xs' }));
    $('net-title').textContent = words.title;
    $('net-text').textContent = state.trying ? 'Trying again…' : words.text;
    $('net-retry').hidden = !words.retry;
  }
  // The briefing says it in its dock: a line while it reconnects; after that the choices, which
  // would go nowhere, give way to what happened and "Try again".
  const brief = linkWords({ ...who, brief: true });
  $('scene-net').hidden = link !== 'reconnecting';
  $('scene-net').textContent = link === 'reconnecting' ? brief.text : '';
  const inLive = $('scene-live').contains(document.activeElement), inLost = $('scene-lost').contains(document.activeElement);
  $('scene-live').hidden = lost;
  $('scene-lost').hidden = !lost;
  $('scene-lost-text').textContent = !lost ? '' : state.trying ? 'Trying again…' : `${brief.title}. ${brief.text}`;
  if (lost && inLive) $('scene-retry').focus({ preventScroll: true });
  if (!lost && inLost) titleEl().focus({ preventScroll: true });
  renderBox();
}

/** "Try again": ask Party Core now, not when the next try was due. */
function tryAgain() {
  if (state.signin) { location.reload(); return; }
  state.trying = true;
  renderLink();
  party.poke();
}

// ---- the Party box: trouble that changes what can be played ---------------------------------------

/** The status document (avrana.status/v0), asked for by the Host's phone only: the Host is the
 * person who can act on it. A read that fails keeps the last answer; the line above says when the
 * box itself is out of reach. */
async function refreshBox() {
  const view = state.partyMode ? party.view() : null;
  if (!view || !view.me || !view.me.host) { state.box = null; return; }
  try { state.box = await getJSON('api/status', { cache: 'no-store', signal: AbortSignal.timeout(4000) }); }
  catch { /* the last answer stands */ }
}

const TROUBLE_KEY = 'avrana-trouble-dismissed';
function put(store, key, value) {
  try { if (value === null) window[store].removeItem(key); else window[store].setItem(key, value); } catch { /* this phone keeps nothing */ }
}
function kept(store, key) {
  try { return window[store].getItem(key); } catch { return null; }
}

const healthBlock = (kind, mark, title, ...body) => h('div', { class: 'avrana-health' + (kind === 'warn' ? ' warn' : ''), 'data-health': kind },
  icon(mark), h('div', {}, h('b', { text: title }), ...body.filter(Boolean)));

/** The Host's notice on Home, and System's health: one quiet line when all is well, otherwise
 * what it means for play. The Host reads the box's own account; everyone else reads what their
 * shelf already shows ("Off for now"). Limited Mode's words are kept here whenever the phone is
 * in it, folded on Home or not. */
function renderBox() {
  if (!state.catalog) return;
  const view = state.partyMode ? party.view() : null;
  const host = Boolean(view && view.me && view.me.host);
  const link = document.documentElement.dataset.link || 'ok';
  const found = host && link === 'ok' ? troubles(state.box, visibleGames(state.catalog)) : [];
  const trouble = found[0] || null;
  // A trouble that has gone is forgotten, so that it is said again if it returns. A phone that
  // is merely out of touch knows nothing either way, and forgets nothing.
  if (host && link === 'ok' && state.box && !trouble) put('sessionStorage', TROUBLE_KEY, null);
  const show = Boolean(trouble) && kept('sessionStorage', TROUBLE_KEY) !== trouble.id;
  if (!show) refocusFrom($('trouble'));
  $('trouble').hidden = !show;
  $('trouble').dataset.trouble = trouble ? trouble.id : '';
  $('trouble-title').textContent = show ? trouble.title : '';
  $('trouble-text').textContent = show ? trouble.text : '';

  const blocks = [];
  const limited = state.mode === LIMITED && Boolean(state.report);
  if (limited) {
    const caps = statuses(state.report);
    const notice = limitedNotice({ caps, blocked: blockedGames(visibleGames(state.catalog), caps) });
    blocks.push(healthBlock('warn', 'triangle-alert', 'This phone is in Limited Mode', h('p', { text: notice.intro }),
      notice.missing.length ? h('ul', {}, notice.missing.map((text) => h('li', { text }))) : null, h('p', { text: notice.restore })));
  }
  const entries = state.entries ? [...state.entries.values()] : [];
  const installed = entries.filter((e) => e.game.installed && e.game.entry);
  let known = false;                             // is anything known about the box at all?
  const off = installed.filter((e) => e.note && e.note.kind === 'off');
  const onShelf = state.polled ? offLine(off.map((e) => e.game.name), installed.length - off.length) : null;
  const shelfBlock = () => healthBlock('warn', 'triangle-alert', onShelf.title, onShelf.text ? h('p', { text: onShelf.text }) : null);
  if (host) {
    known = Boolean(state.box);
    for (const t of found) blocks.push(healthBlock('warn', 'triangle-alert', t.title, h('p', { text: t.detail })));
    // A title the shelf marks off for a reason the box's account has no word for: System says
    // what the shelf says, and never "everything's working" over it.
    if (!found.length && link === 'ok' && onShelf) blocks.push(shelfBlock());
  } else if (state.polled) {
    known = installed.length > 0 && !installed.some((e) => e.live && e.live.unknown);
    if (onShelf) blocks.push(shelfBlock());
  }
  if (!blocks.length && known && link === 'ok' && state.reachable && state.report) {
    const fine = fineLine(ESSENTIAL.every((name) => state.report.caps[name] && state.report.caps[name].status === 'yes'));
    blocks.push(healthBlock('ok', 'circle-check', fine.title, h('p', { text: fine.text })));
  }
  sync($('health'), blocks);
  $('health').hidden = !blocks.length;
}

// ---- the setup scene ----------------------------------------------------------------------------
const ONBOARDING = new Map();       // game id -> onboarding.json (or null), fetched once

/** The game's onboarding (avrana.onboarding/v0), served beside its entry: /games/<slug>/. */
async function onboardingFor(game) {
  if (ONBOARDING.has(game.id)) return ONBOARDING.get(game.id);
  ONBOARDING.set(game.id, null);
  try {
    const url = new URL('onboarding.json', new URL(launchTarget(game), location.href)).pathname;
    const data = await getJSON(url, { cache: 'no-store' });
    if (data && data.schema === 'avrana.onboarding/v0' && Array.isArray(data.rules)) ONBOARDING.set(game.id, data);
  } catch { /* the catalog's summary is enough to choose */ }
  return ONBOARDING.get(game.id);
}

function acknowledged(ob) {
  if (!ob || !ob.ack) return true;
  try { return window.localStorage.getItem(ob.ack.key) === ob.ack.version; } catch { return state.acked; }
}
function acknowledge(ob) {
  state.acked = true;
  if (!ob || !ob.ack) return;
  try { window.localStorage.setItem(ob.ack.key, ob.ack.version); } catch { /* memory only */ }
}

/** Open How to play. `then`: an action to run on "Got it" (a first-timer's Play). */
function openRules(game, ob, then = null) {
  const facts = (ob && ob.facts) || {};
  const fill = (text) => String(text).replace(/\{(\w+)\}/g, (m, k) => (k in facts ? facts[k] : m));
  $('rules-title').textContent = `How to play ${game.name}`;
  $('rules-body').replaceChildren(...(ob ? ob.rules : [{ title: game.name, points: [game.summary || ''] }])
    .map((sec) => h('section', { class: 'avrana-rules' }, h('h3', { text: fill(sec.title) }),
      h('ul', {}, ...sec.points.map((p) => h('li', { text: fill(p) }))))));
  $('rules-ok').textContent = then ? 'Got it, I’ll play' : 'Got it';
  state.rulesThen = then;
  state.rulesGame = game;
  $('rules').showModal();
}

const deviceChecker = createDeviceChecker();   // EXPERIMENTAL (AVR-469): once per page, per set of needs
const deviceRedraws = new Set();               // the checks a redraw is already waiting on

/** What the game's declared device needs (contract `requires.device_caps`) say about Play on this
 * phone: { play, why }. A game that declares none is never held up. While the check runs Play waits
 * (Watch never does), and the briefing is drawn again when the answer is in. */
function deviceGate(game) {
  let req = null;
  try { req = deviceRequirements(game, evaluateSeat(game, statuses(state.report), 'player').presentation); } catch { req = null; }
  if (!req) return { play: true, why: '' };
  const kept = deviceChecker.peek(req);
  if (kept) return { play: kept.play, why: kept.why };
  const waiting = JSON.stringify(req);
  if (!deviceRedraws.has(waiting)) {               // one redraw per check, however often the scene is drawn meanwhile
    deviceRedraws.add(waiting);
    deviceChecker.check(req).then(() => {
      deviceRedraws.delete(waiting);
      const view = party.view();
      const panel = view && setupPanel(view);
      if (panel && panel.game === game.id) renderScene(view);
    });
  }
  return { play: false, why: 'Checking that this phone can run it…' };
}

async function choose(choice) {
  const view = party.view();
  const game = view && partyGame(state.catalog, view.session && view.session.game);
  const ob = game ? await onboardingFor(game) : null;
  if (choice === 'player' && game && (!seatChoice(state.mode, game, statuses(state.report)).play || !deviceGate(game).play)) return;
  if (choice === 'player' && game && !acknowledged(ob)) return openRules(game, ob, () => choose('player'));
  const res = await party.choose(choice);
  if (!res.ok) $('scene-status').textContent = res.message || 'Please try again.';
}

async function renderScene(view) {
  const panel = setupPanel(view);
  const game = partyGame(state.catalog, panel ? panel.game : null);
  if (!panel || !game) return;
  $('scene').dataset.game = game.id;
  $('scene-title').textContent = game.name;
  // the compact stage: the game's art (or its name, set large), and who hosts it
  sync($('scene-cover'), [tileCover(game, null, 'stage', false, 'scene'), h('span', { class: 'noart', text: game.name })]);
  $('scene-meta').textContent = [playersText(game.players),
    panel.host ? 'You host' : panel.hostName ? `${panel.hostName} hosts` : ''].filter(Boolean).join(' · ');
  $('scene-host').hidden = !panel.host;
  const ob = await onboardingFor(game);
  $('scene-premise').textContent = (ob && ob.premise) || game.summary || '';
  // Each person's answer is an icon and a word; the Host is marked by the word.
  const words = { player: ['check', 'Playing'], spectator: ['eye', 'Watching'] };
  const people = roster(view);
  const limited = new Set(view.members.filter((m) => m.mode === LIMITED).map((m) => m.id));
  $('scene-count').textContent = countLine(panel);
  $('scene-waiting').textContent = waitingLine(panel, view);
  $('scene-roster').replaceChildren(...people.map((m) => {
    const [ic, text] = words[m.choice] || ['hourglass', 'Choosing'];
    return h('li', { 'data-choice': m.choice || null, 'data-away': m.away ? '' : null, 'data-host': m.host ? '' : null },
      avatarNode({ avatar: m.avatar || '' }),
      h('span', { class: 'who' }, h(m.me ? 'span' : 'bdi', { text: m.me ? 'You' : m.name }),
        m.host ? h('span', { class: 'avrana-tag', text: 'Host' }) : null,
        // ADR 0012 D4: how each member reaches the Party is visible to everyone, here too
        limited.has(m.id) ? h('span', { class: 'avrana-tag mode', text: 'Limited' }) : null),
      h('span', { class: 'ans' }, icon(ic), h('span', { text: text })),
      m.away ? h('span', { class: 'avrana-tag quiet', text: 'Away' }) : null);
  }));
  $('choose-play').setAttribute('aria-pressed', String(panel.mine === 'player'));
  $('choose-watch').setAttribute('aria-pressed', String(panel.mine === 'spectator'));
  // One seat, one decision (ADR 0012): in Limited Mode, a phone that cannot play this game here
  // may still watch. Full Mode is not gated.
  const limits = seatChoice(state.mode, game, statuses(state.report), state.catalog.labels || {});
  const device = deviceGate(game);
  $('choose-play').disabled = panel.starting || !limits.play || !device.play;
  $('choose-watch').disabled = panel.starting || !limits.watch;
  $('scene-seat').textContent = !limits.play ? limits.why || 'This phone can only watch this one.' : device.why;
  // this phone's own check, and whether the game seats the people here (never another phone's)
  const own = !limits.play ? ['eye', 'This phone can watch'] : device.play ? ['circle-check', 'This phone can play'] : ['hourglass', 'Checking this phone'];
  if ($('scene-fit').textContent !== own[1]) { $('scene-fit').textContent = own[1]; $('scene-fit-mark').replaceChildren(icon(own[0])); }
  $('scene-fit-mark').dataset.fit = !limits.play ? 'watch' : device.play ? 'ready' : 'checking';
  const fit = fitLine(game, view.members.length);
  $('scene-fit-sub').textContent = fit ? fit.text : '';
  $('scene-start').hidden = !panel.host;
  $('scene-start').textContent = panel.starting ? `Starting ${game.name}…` : `Start ${game.name}`;
  $('scene-cancel').hidden = !panel.host || panel.starting;
  $('scene-start').disabled = !panel.canStart || state.partyBusy;
  $('scene-status').textContent = briefLine(panel, { away: awayHost(view), passed: state.passed });
}

/** Who has chosen what, in the briefing's words: "Playing 2 · Watching 1 · Choosing 1". */
function countLine(panel) {
  const parts = [`Playing ${panel.players}`, `Watching ${panel.spectators}`];
  if (!panel.starting && panel.waiting.length) parts.push(`Choosing ${panel.waiting.length}`);
  return parts.join(' · ');
}

/** Who is still choosing, by name ("you" for this phone), or that everyone has. */
function waitingLine(panel, view) {
  if (panel.starting) return '';
  const ids = (view.session && view.session.setup && view.session.setup.waiting) || [];
  if (!ids.length) return 'Everyone has chosen';
  const byId = new Map(view.members.map((m) => [m.id, m.name]));
  const names = ids.map((id) => (view.me && id === view.me.id ? 'you' : byId.get(id) || 'someone'));
  return `Choosing: ${names.length < 2 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`}`;
}

/** Which screen has the phone: a place of the frame (main), the briefing (scene) or the way to a
 * game (going). Where the Party is decides, never the address. The briefing keeps the frame's top
 * bar (who is here, the Limited mark) and nothing else of it. */
function show(which, round = null) {
  const moved = which !== state.screen || round !== state.round;
  state.round = round;
  // Whatever was open belonged to the screen that was there: an authoritative move closes it, so
  // nothing stands between a person and where the Party now is. (While the screen stays, the
  // drawer and the sheet stay open over it: a briefing keeps its place under them.)
  if (moved) { closeSheets(); state.passed = null; }     // "hosting passed" was about the place that was
  if (moved && which !== 'main') { state.preview = null; delete state.previewNext; }   // (and so was Home's preview)
  // tier 3: the briefing comes up, or the frame comes back (a first draw, or the same screen, is not a move)
  if (moved && state.screen && state.screen !== which) enter(which === 'scene' ? $('scene') : which === 'main' ? $('content') : null);
  state.screen = which;
  $('main').hidden = which === 'going';
  $('content').hidden = which !== 'main';
  $('nav').hidden = which !== 'main';
  $('scene').hidden = which !== 'scene';
  $('going').hidden = which !== 'going';
  $('skip').hidden = which !== 'main';
  document.documentElement.dataset.screen = which;
  if (which !== 'going') { goingWatch.cancel(); goingStuck(false); goingHost(null); }   // no longer on the way: no timer, no way out left over
  if (!moved) return;
  renderTop();
  renderLimited();
  if (which === 'scene') $('scene-scroll').scrollTop = 0;
  if (which !== 'going') titleEl().focus({ preventScroll: true });
}

function onPartyView(view, previous = null) {
  if (!state.partyMode) return;
  ensurePresent(view);
  syncRoom(view);
  const passed = hostPassed(previous, view);
  if (passed) state.passed = passed;
  else if (state.passed && previous && previous.party !== view.party) state.passed = null;   // a new Party: that was the last one's news
  const hosts = Boolean(view.me && view.me.host);
  if (hosts !== Boolean(previous && previous.me && previous.me.host)) refreshBox().then(renderBox);   // the Host's notice is the Host's
  // Party Core's game origins: asked again when the game list changes, or when the last ask failed.
  const gamesKey = view.games.join(',');
  if (state.gamesKey !== null && gamesKey !== state.gamesKey) gameOrigins.refresh(); else gameOrigins.retry();
  state.gamesKey = gamesKey;
  if (exitOpen(view)) return;                 // a guest's exit request: asked here, never in the game
  if (homeVisit(view)) return;                // PROPOSAL home_in_round (AVR-703): Home during a round
  // Until Party Core's answer is known the address is the same-origin path; the phone does not
  // leave on that guess (leaveForRound waits), and once it is known, refusing it keeps Party Home.
  const url = state.declined === moveKey(view) ? null      // this phone went back to Party Home from this move
    : destination(view, HOME, state.catalog, gameOrigins.isSettled() ? addressOf : null);
  if (url) {                                  // the party is in a round: this phone goes there
    // ...unless it is the Host's and was taken there already: the Host gets the Party's way out.
    const held = state.left === roundKey(view) ? null : hostReturn(view, kept('localStorage', SENT_KEY));
    if (held) { endHold(); show('going'); goingHost(held); return; }
    goingHost(null);
    if (!goingWatch.gaveUp && !state.moveHeld) $('going-text').textContent = `Taking you to ${gameName(view)}…`;   // not over the way out
    show('going');
    leaveForRound();
    return;
  }
  endHold();                                  // the Party is not in a round (any more): nothing to wait for
  if (view.me && locationOf(view).at === 'setup') {
    show('scene', locationOf(view).session || locationOf(view).game || null);
    renderBar();
    renderScene(view);
    return;
  }
  show('main');
  renderParty(view);
  renderGames(false).then(() => {
    if (!state.refocus) return;
    state.refocus = false;
    refocusStart();
  });
}

/** Where this page's game addresses are decided (lib/game-origins.js): Party Core's registrations,
 * never Limited Mode, never an address this page's own origin could be mistaken for. */
function addressOf(game, entry) {
  return gameAddress({ game, entry, origins: gameOrigins.get(), partyOrigin: location.origin,
    limited: state.mode === LIMITED });
}

/** Take this phone to the round, once Party Core has said where games open (or that it could not
 * say): never on a guess, so a slow answer cannot send a phone to the wrong address and back. */
// AVR-476: the Host leaves Party Home in the history, so the browser's own Back (trusted, and there
// even when a game fills the screen) brings them to the Party's way out (goingHost). Everyone else
// keeps one history entry: Back on a game page never bounces them through here. The watchdog's retry
// and "Try again" go the same way, so a slow first try cannot cost the Host their way back.
// PROPOSAL play_shell (AVR-766): with the proposal on, a game on another origin opens inside the
// Party's own play.html, so an installed app never leaves its /party/ scope.
function goToRound(to) {
  const view = party.view();
  const go = roundAddress(view, to, location.origin);
  if (view && view.me && view.me.host) location.assign(go); else location.replace(go);
}

function leaveForRound() {
  gameOrigins.settled().then(() => {
    const view = party.view();
    const to = view ? destination(view, HOME, state.catalog, addressOf) : null;
    if (to) {
      // A move that arrives while this phone is offline (a Wi-Fi drop, a wake-up, a poll that was already
      // on its way) waits for the network (ADR 0011 decision 3): navigating now would leave the phone on
      // the browser's own error page, which does not come back when the Wi-Fi does. An answer from Party
      // Core since the wait began proves the network, whatever the browser's flag still says.
      const proven = state.moveHeld && state.answers > state.heldAnswers;
      if (!proven && navigator.onLine === false) return holdMove(view);
      endHold();
      const g = partyGame(state.catalog, locationOf(view).game);
      const round = roundToRemember(view);     // a round this phone plays, while it is on
      if (g && round) recordRound(g, round);   // only once it is really going there
      // K3 on the way back: only on a phone that plays this round (a watched round is not "played",
      // the owner, 2026-10-06), and so only once it is really going there
      if (g && round) put('sessionStorage', JUST_KEY, JSON.stringify({ party: view.party, session: locationOf(view).session, game: g.id }));
      if (goingWatch.arm(to)) {                       // not again for a target already on its way, or given up on
        goingStuck(false);                            // a new target: no way out left over from the last one
        state.left = roundKey(view);                  // this document is on its way there; the phone keeps
        put('localStorage', SENT_KEY, state.left);    // that it was taken, for the Host's way out (goingHost)
        $('going-text').textContent = `Taking you to ${gameName(view)}…`;
        goToRound(to);
      }
    }
    else if (view) onPartyView(view, view);   // the round ended, or the answer was refused: Party Home
  });
}

/** Wait for the network before moving to a round. The phone looks at Party Core again at once, every
 * HELD_LOOK_MS and when the browser says `online` (one short ask each, not the 20 s long poll), and an
 * answer is accepted as the latest view, so the move is decided again from where the Party is NOW, never
 * replayed from the move that was held: a round that ended meanwhile keeps the phone on Party Home. Any
 * earlier navigation's watchdog stops: it must not retry an old target while the phone is offline. */
const HELD_LOOK_MS = 2000;

function holdMove(view) {
  goingWatch.cancel();
  goingStuck(false);
  const text = `Waiting for the connection to take you to ${gameName(view)}…`;   // said, not a spinner alone
  if ($('going-text').textContent !== text) $('going-text').textContent = text;
  if (state.moveHeld) return;
  state.moveHeld = true;
  state.heldAnswers = state.answers;
  window.addEventListener('online', lookAgain);
  lookAgain();                                      // at once: the browser's flag can be stale while the Wi-Fi works
}

async function lookAgain() {
  if (!state.moveHeld) return;
  clearTimeout(state.lookTimer);
  state.lookTimer = null;
  const answered = await party.refresh();          // an answer re-decides through onPartyView (leaveForRound)
  if (state.moveHeld && !answered && state.lookTimer === null) state.lookTimer = setTimeout(lookAgain, HELD_LOOK_MS);
}

function endHold() {
  if (!state.moveHeld) return;
  state.moveHeld = false;
  clearTimeout(state.lookTimer);
  state.lookTimer = null;
  window.removeEventListener('online', lookAgain);
}

/** The navigation to the round has not arrived (lib/going-watchdog.js): one retry has been made, and
 * now the going screen offers the way on and the way back, so nobody waits on it forever. */
function gameName(view) {
  const g = view ? partyGame(state.catalog, locationOf(view).game) : null;
  return g ? g.name : 'your party';
}

function goingStuck(on) {
  $('going-stuck').hidden = !on;
  $('going-wait').hidden = on;
  if (!on) return;
  $('going-text').textContent = `Can’t reach ${gameName(party.view())}.`;
  $('going-retry').focus({ preventScroll: true });
}

/** The Host's phone on Party Home while the party is in a round or on its results (hostReturn):
 * back to the game, or everyone back to the Party. Party Core's own control: it needs nothing of
 * the game's page, and a reload of Party Home shows it again. `held` null takes it away. */
const SENT_KEY = 'avrana-party-sent';
const JUST_KEY = 'avrana-party-just';      // the round this tab was taken to: Home's "Just played" (K3)
function goingHost(held) {
  $('going-host').hidden = !held;
  if (!held) {
    if (state.held) $('going-wait').hidden = false;
    state.held = null;
    return;
  }
  const view = party.view(), name = gameName(view), key = `${roundKey(view)}:${held.at}`;
  $('going-wait').hidden = true;
  $('going-stuck').hidden = true;
  $('going-text').textContent = held.at === 'results' ? `${name} is over.` : `${name} is on.`;
  $('going-return').textContent = `Return to ${name}`;
  if (state.held === key) return;             // the same screen, asked about again: leave what the Host is doing
  state.held = key;
  goingConfirm(false);
  $('going-problem').textContent = '';
  $('going-text').focus({ preventScroll: true });
}

function goingConfirm(on) {
  $('going-confirm').hidden = !on;
  $('going-choices').hidden = on;
}

async function bringEveryoneBack() {
  if (state.lobbyBusy) return;
  state.lobbyBusy = true;
  $('going-problem').textContent = '';
  const res = await party.lobby();
  state.lobbyBusy = false;
  goingConfirm(false);
  if (!res.ok) $('going-problem').textContent = 'That did not work. Please try again.';
  const view = party.view();
  if (view) onPartyView(view, view);          // home, or whoever is the Host now
}

async function renderGames(refresh = true) {
  if (!state.catalog || state.reachable === false) return;
  if (refresh) {
    const installed = state.catalog.games.filter((g) => g.installed && g.health);
    const [donor, ...healths] = await Promise.all([
      getJSON('/api/games', { cache: 'no-store', signal: AbortSignal.timeout(4000) })
        // an error status, or an answer that is not the list, is an answer; only silence is silence
        .then(donorAvailability).catch((err) => (err && (err.status || err instanceof SyntaxError) ? null : SILENT)),
      ...installed.map((g) => health(g.health)),
      refreshBox(),
    ]);
    state.donor = donor === SILENT ? null : donor;
    state.donorSilent = donor === SILENT;       // no answer at all, which is not "off"
    state.healths = new Map(installed.map((g, i) => [g.id, healths[i]]));   // (refreshBox's own answer is not one of them)
    state.polled = true;
    renderBar();                        // the chat is offered only while its own runtime answers
  }
  if (state.reachable === false || !state.polled) return;      // nothing is "off" before the first answer
  const caps = statuses(state.report);
  const entries = new Map();
  for (const game of visibleGames(state.catalog)) {
    profile.keyFor(game);
    const live = game.legacySlug ? state.donor?.get(game.legacySlug) || { running: false, unknown: state.donorSilent }
      : state.healths?.get(game.id);
    const result = evaluateSeat(game, caps, 'player');
    const installed = Boolean(game.installed && game.entry);
    entries.set(game.id, { game, live, result, note: consequence({ installed, outcome: result.outcome, live }) });
  }
  const view = state.partyMode ? party.view() : null;
  const people = view ? view.members.length : 0;
  const me = profile.snapshot();
  const all = [...entries.values()].map((entry) => entry.game);
  renderShelf(entries, arrange({ all, people, tab: state.view, query: $('game-search').value, filters: state.filters,
    keyOf: profile.keyFor, favorites: me.favorites, recent: me.recent }), people);
  renderHomeShelves(entries, homeShelves({ all, people, keyOf: profile.keyFor, recent: me.recent }), people);
  renderDetail(entries, people);
  state.entries = entries;
  renderBox();
}

const SILENT = Symbol('no answer');
const VIEW_ICONS = { large: 'grid-2x2', medium: 'grid-3x3', compact: 'layout-grid', list: 'list' };
const gamesWord = (n) => (n === 1 ? '1 game' : `${n} games`);

/** The Library: its shelves (or what stands in for them), and controls that say the same thing. */
function renderShelf(entries, shelf, people) {
  const of = (game) => entries.get(game.id);
  const reset = () => { state.filters = { players: 0, screen: 'any' }; renderGames(false); };
  const nodes = [];
  if (shelf.empty) {
    const undo = { search: () => { $('game-search').value = ''; renderGames(false); $('game-search').focus(); },
      filters: () => { reset(); $('lib-filter').focus(); },
      favorites: () => seeAll(), recent: () => seeAll() }[shelf.empty.kind];
    // (#game-count announces the same title; this block is not a second live region)
    nodes.push(h('div', { class: 'avrana-blank', 'data-empty': shelf.empty.kind }, icon(shelf.empty.icon),
      h('h3', { text: shelf.empty.title }), h('p', { text: shelf.empty.text }),
      h('button', { type: 'button', class: 'btn', text: shelf.empty.action, onclick: undo })));
  } else if (!shelf.total) {
    // no list at all: #catalog-error says so, and nothing here pretends otherwise
  } else if (state.libView === 'list') {
    const group = shelf.groups.length === 1 ? shelf.groups[0] : { title: 'All games', meta: `${shelf.count}, best fit first` };
    nodes.push(secHead(group, reset),
      h('ul', { class: 'avrana-rows', 'data-sync': 'list', 'aria-label': group.title }, shelf.flat.map((g) => row(of(g), people))));
  } else {
    for (const group of shelf.groups) {
      nodes.push(secHead(group, reset),
        h('ul', { class: 'avrana-grid ' + state.libView, 'data-sync': 'list', 'aria-label': group.title },
          group.games.map((g) => tile(of(g), people))));
    }
  }
  if (!shelf.empty && shelf.hidden) {
    nodes.push(h('p', { class: 'avrana-hid' }, `${gamesWord(shelf.hidden)} hidden by ${shelf.filtersOn === 1 ? 'this filter' : 'these filters'}. `,
      h('button', { type: 'button', class: 'avrana-textlink', text: 'Show all', onclick: () => { reset(); $('lib-filter').focus(); } })));
  }
  sync($('games'), nodes);
  $('games').setAttribute('aria-busy', 'false');
  $('games').dataset.view = state.libView;
  $('game-count').textContent = !shelf.total ? '' : shelf.empty ? shelf.empty.title : shelf.filtersOn || shelf.count !== shelf.total
    ? `${gamesWord(shelf.count)} of ${shelf.total}` : gamesWord(shelf.count);
  // the controls and the sheets agree with the results
  $('lib-filter').setAttribute('aria-label', filterLabel(state.filters));
  $('lib-filter-count').textContent = String(shelf.filtersOn);
  $('lib-filter-count').hidden = !shelf.filtersOn;
  $('filters-show').textContent = `Show ${gamesWord(shelf.count)}`;
  $('filters-party').textContent = people >= 1 ? `Your Party is ${people}` : '';
  for (const b of $('filter-players').querySelectorAll('button')) b.setAttribute('aria-pressed', String(Number(b.dataset.players) === state.filters.players));
  for (const b of $('filter-screens').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.screen === state.filters.screen));
  for (const b of $('view-choices').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.v === state.libView));
  $('lib-view').setAttribute('aria-label', 'View: ' + VIEW_NAMES[state.libView].toLowerCase());
  if ($('lib-view').dataset.shown !== state.libView) {
    $('lib-view').dataset.shown = state.libView;
    $('lib-view').replaceChildren(icon(VIEW_ICONS[state.libView]));
  }
}

function secHead(group, reset) {
  return h('div', { class: 'avrana-sec' }, h('h3', { text: group.title }),
    group.reset ? h('button', { type: 'button', class: 'avrana-textlink', text: 'Reset', onclick: () => { reset(); $('lib-filter').focus(); } })
      : h('span', { class: 'meta', text: group.meta }));
}

function setTab(name) {
  state.view = name;
  for (const item of $('game-views').querySelectorAll('button'))
    item.setAttribute('aria-pressed', String(item.dataset.view === name));
  renderGames(false);
}

/** "See all games" from an empty Favorites or Recent: the button goes away, so focus goes to All. */
function seeAll() {
  setTab('all');
  $('game-views').querySelector('[data-view="all"]').focus();
}

/** Home (Concept K K0, AVR-708): the stage, its actions, who is here, and what else suits them.
 * The stage's game is Featured: a recommendation from the catalog's fit (lib/library.js
 * homeShelves), never a game selected for the Party. Only the Host's own Start moves the Party
 * ("Select for Party", the same start as a game's page); a cover opens its facts in place. */
function renderHomeShelves(entries, shelves, people) {
  const of = (game) => entries.get(game.id);
  const just = justEntry(entries);
  const lead = just || (shelves.lead ? of(shelves.lead) : null);
  $('home-games').hidden = !lead;
  $('home-top').hidden = !lead;
  document.documentElement.dataset.stage = lead ? 'on' : 'off';
  if (!lead) { state.preview = null; renderPreview(entries, people); return; }
  const { game } = lead;
  const line = just ? stageLine(game, { just: true, people: party.view().members.length })
    : stageLine(game, { people, played: shelves.leadPlayed, players: playersText(game.players), screen: screenText(game).text });
  sync($('home-lead'), [h('section', { class: 'avrana-stage', 'data-game': game.id, 'data-note': lead.note ? lead.note.kind : null, 'data-just': just ? '' : null,
    'aria-labelledby': 'stage-title' },
  stageArt(game),
  h('div', { class: 'copy' },
    h('p', { class: 'avrana-eyebrow', text: line.eyebrow }),
    h('h2', { id: 'stage-title', class: 'avrana-display', text: game.name }),
    h('p', { class: 'avrana-meta', 'data-fits': line.fits === null ? null : String(line.fits), text: line.meta }),
    line.note ? h('p', { class: 'avrana-meta', text: line.note }) : null,
    warnLine(lead.note, 'avrana-meta warn'))), just ? roundOver(game) : null].filter(Boolean));
  $('home-actions').toggleAttribute('data-just', Boolean(just));
  const justKey = just ? game.id : '';
  if (($('home-lead').dataset.justKey || '') !== justKey) {      // the stage turns to, or from, "Just played"
    if ('justKey' in $('home-lead').dataset) enter($('home-lead'));
    $('home-lead').dataset.justKey = justKey;
  }
  sync($('home-actions'), just ? justActions(game) : stageActions(game));
  $('home-great-h').textContent = shelves.title;
  const great = shelves.great.filter((g) => g.id !== game.id);   // (the game on the stage is not on the rail too)
  $('home-great-sec').hidden = !great.length;                // never a heading over nothing
  sync($('home-great'), great.map((g) => card(of(g), people, 'great')));
  $('home-recent-sec').hidden = !shelves.played.length;
  sync($('home-recent'), shelves.played.map((g) => card(of(g), people, 'recent', false)));
  // a preview whose cover is no longer where it was opened (the lead changed, the game left the
  // rail) is put away: the stage is never left dimmed under nothing, or under another game's facts
  const at = state.preview && (state.preview.from === 'stage' ? [game] : state.preview.from === 'great' ? great : shelves.played);
  if (at && !at.some((g) => g.id === state.preview.id)) state.preview = null;
  renderPreview(entries, people);
}

/** K3 (AVR-709): the round the Party just came home from, when this tab went to it. */
function justEntry(entries) {
  if (!state.partyMode) return null;
  const g = partyGame(state.catalog, justPlayed(party.view(), justKept()));
  return (g && entries.get(g.id)) || null;
}

/** "Round over": the round is done, and who picks what is next. Nothing about how it went. */
function roundOver(game) {
  const view = party.view();
  const host = view.members.find((m) => m.host);
  const next = view.me && view.me.host ? 'Play again, or choose another game.' : host ? `${host.name} chooses what’s next.` : '';
  return h('div', { class: 'avrana-panel round-over' },
    h('p', { class: 'prow' }, h('span', { class: 'thumb', 'aria-hidden': 'true' }, tileCover(game, null, 'tall')),
      h('span', {}, h('span', { text: 'Round over' }), next ? h('span', { class: 'sub', text: next }) : null)));
}

/** K3's actions: the Host's Play again (a new setup for the same game, Party Core's start) and
 * Choose another game (this phone's Home goes back to Featured). Nobody else has either. */
function justActions(game) {
  const view = party.view();
  const mode = tileMode(game, view);
  if (!view.me || !view.me.host) return [];
  const again = mode && mode.kind === 'start'
    ? h('button', { type: 'button', class: 'btn btn-primary', 'data-start': mode.game, 'aria-disabled': String(Boolean(state.partyBusy)),
      onclick: (event) => hostStart(event.currentTarget.dataset.start) }, 'Play again')
    : mode && mode.kind === 'starting' ? h('button', { type: 'button', class: 'btn', disabled: true, text: 'Starting…' }) : null;
  return [again, h('button', { type: 'button', id: 'just-other', class: 'btn btn-outline', onclick: () => chooseAnother() }, 'Choose another game')].filter(Boolean);
}

function justKept() {
  try { return JSON.parse(kept('sessionStorage', JUST_KEY)); } catch { return null; }
}

function chooseAnother() {
  const rec = justKept();
  if (rec) put('sessionStorage', JUST_KEY, JSON.stringify({ ...rec, done: true }));
  renderGames(false);
  $('home-actions').querySelector('button')?.focus({ preventScroll: true });
}

/** The stage's art, full bleed. A title with no art of its own is its name, set large: never an
 * invented picture. A tap on it opens its facts, as Preview does (for a pointer; the keyboard and a
 * screen reader have Preview). */
function stageArt(game) {
  // (the name is always there, and shown only while the cover has no picture: a picture that fails
  // to load gives way to the next rung, which may have none)
  return h('div', { class: 'art', 'aria-hidden': 'true', onclick: () => togglePreview(game.id, 'stage') },
    tileCover(game, null, 'stage'), h('span', { class: 'noart', text: game.name }));
}

/** The stage's actions: the Host's Select (the one primary action), and Preview. A member who is
 * not the Host has no Select: the Host picks the games. */
function stageActions(game) {
  const view = state.partyMode ? party.view() : null;
  const mode = view ? tileMode(game, view) : null;
  const open = Boolean(state.preview && state.preview.id === game.id && state.preview.from === 'stage');
  return [selectButton(mode),
    h('button', { type: 'button', id: 'stage-preview', class: 'btn btn-outline', 'aria-expanded': String(open), 'aria-controls': 'home-preview',
      onclick: () => togglePreview(game.id, 'stage') }, 'Preview')].filter(Boolean);
}

/** "Select for Party": the Host's start, which moves everyone (to the briefing, or straight into a
 * game that has none). While a start is on its way it says so and keeps its place. */
function selectButton(mode) {
  if (mode && mode.kind === 'start') {
    return h('button', { type: 'button', class: 'btn btn-primary', 'data-start': mode.game, 'aria-disabled': String(Boolean(state.partyBusy)),
      onclick: (event) => hostStart(event.currentTarget.dataset.start) }, 'Select for Party');
  }
  return mode && mode.kind === 'starting' ? h('button', { type: 'button', class: 'btn', disabled: true, text: 'Starting…' }) : null;
}

/** A cover on Home's rail: it opens the game's facts in place, under the rail. It never selects. */
function card(entry, people, rail, seats = true) {
  const { game, note } = entry;
  const open = Boolean(state.preview && state.preview.id === game.id && state.preview.from === rail);
  return h('li', {}, h('button', { type: 'button', class: 'avrana-card', 'data-game': game.id, 'data-note': note ? note.kind : null,
    'aria-label': spoken(entry, people), 'aria-expanded': String(open), 'aria-controls': 'home-preview',
    onclick: () => togglePreview(game.id, rail) },
  tileCover(game, seats ? seatsMark(game, people) : null, 'tall'),
  h('span', { class: 't', text: game.name }),
  h('span', { class: 'm', text: screenText(game).text }),
  warnLine(note, 'm warn')));
}

// (only "ready" is a check mark: a limited or unverified answer says so, and never stands in the way)
const DEVICE = {
  ready: ['circle-check', 'This phone can play'],
  limited: ['circle-help', 'This phone may have limits'],
  watch: ['eye', 'This phone can watch'],
  unavailable: ['circle-slash', 'Not on this phone'],
  unknown: ['hourglass', 'Checking this phone'],
};

/** A game's facts, in place (Concept K's inline preview): what it is, whether it suits the people
 * here and this phone, and the Host's Select. Nothing in it is shared with anyone: it is this
 * phone's own look. The device line comes from this phone's own check, where an answer not known
 * yet never stands in the way. */
function previewNodes(entry, people) {
  const { game, result, note } = entry;
  const view = state.partyMode ? party.view() : null;
  const mode = view ? tileMode(game, view) : null;
  const ob = ONBOARDING.get(game.id) || null;
  const fit = view && view.me ? fitShort(game, people) : null;
  const screen = screenText(game), how = howText(game);
  const installed = Boolean(game.installed && game.entry);
  const next = note && note.kind === 'off' ? null : suggestMode(game, view, state.catalog);
  const [mark, words] = DEVICE[result.outcome] || DEVICE.unknown;
  const why = installed ? explain(result, state.catalog.labels || {}) : '';
  return [
    h('div', { class: 'head' },
      h('span', { class: 'thumb', 'aria-hidden': 'true' }, tileCover(game, null, 'tall')),
      h('div', { class: 'name' }, h('h2', { id: 'preview-title', tabindex: '-1', text: game.name }),
        h('p', { class: 'avrana-meta', text: [playersText(game.players), screen.text].join(' · ') })),
      h('button', { type: 'button', class: 'btn btn-ghost btn-square close', 'aria-label': 'Close', onclick: () => closePreview(true) }, icon('x'))),
    game.summary ? h('p', { class: 'd', text: game.summary }) : null,
    h('ul', { class: 'avrana-chips', 'aria-label': 'About ' + game.name },
      fit ? h('li', { class: fit.ok ? null : 'warn', text: fit.text }) : null,
      h('li', { text: screen.text }),
      how ? h('li', { text: capitalize(how) }) : null),
    installed ? h('p', { class: 'avrana-device', 'data-fit': result.outcome }, h('span', { class: 'well' }, icon(mark)),
      h('span', {}, h('span', { text: words }), why ? h('span', { class: 'why', text: why }) : null)) : null,
    note ? h('p', { class: 'avrana-line warn', 'data-note': note.kind }, icon(note.icon), h('span', { text: note.text })) : null,
    h('div', { class: 'acts', 'data-sync': 'list' }, selectButton(mode), suggestControl(next, game),
      ob ? h('button', { type: 'button', class: 'btn btn-outline', 'data-rules': game.id, 'aria-haspopup': 'dialog', onclick: () => openRules(game, ob) }, 'How to play') : null),
    suggestLine(next, game, view),
    h('a', { class: 'avrana-textlink more', 'data-game': game.id, ...gameLink(game) }, `More about ${game.name}`),
  ].filter(Boolean);
}

/** Draw the preview where it was opened from (under the stage, or under its rail), or put it away. */
function renderPreview(entries, people) {
  const panel = $('home-preview');
  const open = state.preview;
  const entry = open && entries.get(open.id);
  if (!entry) {
    state.preview = null;
    panel.hidden = true;
    panel.replaceChildren();
    $('home-actions').inert = false;
    delete $('home-actions').dataset.dim;
    return;
  }
  const after = open.from === 'stage' ? $('home-top') : $('home-' + open.from);
  if (panel.previousElementSibling !== after) after.after(panel);
  panel.dataset.id = entry.game.id;
  panel.hidden = false;
  sync(panel, previewNodes(entry, people));
  // one primary action at a time: the stage's own are dimmed and put out of reach meanwhile
  $('home-actions').inert = true;
  $('home-actions').dataset.dim = '';
  const own = entry.game.installed && entry.game.entry && new URL(launchTarget(entry.game), location.href).pathname.startsWith('/games/');
  if (own && !ONBOARDING.has(entry.game.id)) {
    onboardingFor(entry.game).then((ob) => { if (ob && state.preview && state.preview.id === entry.game.id) renderGames(false); });
  }
}

/** What opened the preview: the stage's Preview, or the rail cover. */
function opener(open) {
  if (!open) return null;
  return open.from === 'stage' ? $('stage-preview') : $('home-' + open.from).querySelector(`[data-game="${CSS.escape(open.id)}"]`);
}

/** Open a game's facts in place, or put them away when the same art is tapped again. */
function togglePreview(id, from) {
  const was = state.previewNext !== undefined ? state.previewNext : state.preview;   // (a flight may not have landed yet)
  if (was && was.id === id && was.from === from) { closePreview(true); return; }
  state.previewNext = { id, from };
  const art = from === 'stage' ? $('home-lead').querySelector('.avrana-cover') : opener({ id, from })?.querySelector('.avrana-cover');
  flight(art, () => { state.preview = { id, from }; delete state.previewNext; renderGames(false); }, () => $('home-preview').querySelector('.thumb .avrana-cover'))
    .then(() => {
      $('preview-title')?.focus({ preventScroll: true });
      $('home-preview').scrollIntoView({ block: 'nearest', behavior: reduceMotion() ? 'auto' : 'smooth' });
    });
}

/** Put the preview away; focus goes back to what opened it. */
function closePreview(focus) {
  const was = state.preview;
  if (!was) { delete state.previewNext; return; }
  state.previewNext = null;
  flight($('home-preview').querySelector('.thumb .avrana-cover'), () => { state.preview = null; delete state.previewNext; renderGames(false); },
    () => (was.from === 'stage' ? null : opener(was)?.querySelector('.avrana-cover')))
    .then(() => { if (focus) opener(was)?.focus({ preventScroll: true }); });
}

const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** A tier-3 entrance (Concept K, AVR-711): the CSS animates what is marked, once; the mark goes
 * when it ends (or soon after, if nothing ran: Reduce Motion, a hidden page). */
function enter(el) {
  if (!el) return;
  el.removeAttribute('data-enter');
  void el.offsetWidth;                    // (so the same entrance can run again)
  el.setAttribute('data-enter', '');
  const done = (event) => { if (!event || event.target === el || el.contains(event.target)) { el.removeAttribute('data-enter'); el.removeEventListener('animationend', done); } };
  el.addEventListener('animationend', done);
  setTimeout(() => done(), 1500);
}

/** Concept K proposals, from the address only and never kept: ?concept=motion runs tier 3 at
 * AVR-704's 600 ms, and says "Proposal" on screen while it does. */
const CONCEPTS = new Set((new URLSearchParams(location.search).get('concept') || '').split(',').map((c) => c.trim()).filter(Boolean));
if (CONCEPTS.has('motion')) {
  document.documentElement.dataset.concept = 'motion';
  $('concept-badge').hidden = false;
}

/** A cover's art flies to where the same game is drawn next (a same-document View Transition with
 * one name on one element at a time), or the change just happens: with no View Transitions, under
 * Reduce Motion, or when there is no art to fly. A tap while it flies lands it at once. Resolves
 * once the page has changed (before the flight ends), so focus can move straight away. */
function flight(from, update, to) {
  if (state.flight) state.flight.skipTransition();
  if (!from || !document.startViewTransition || reduceMotion()) { update(); return Promise.resolve(); }
  from.style.setProperty('view-transition-name', 'avrana-art');
  let landed = null;
  const t = document.startViewTransition(() => {
    unname(from);
    update();
    landed = to();
    if (landed) landed.style.setProperty('view-transition-name', 'avrana-art');
  });
  state.flight = t;
  t.flying = [from];
  t.finished.catch(() => {}).finally(() => {
    const newer = state.flight && state.flight !== t ? state.flight.flying : [];
    for (const el of [landed, from]) if (el && !newer.includes(el)) unname(el);
    if (state.flight === t) state.flight = null;
  });
  return t.updateCallbackDone.catch(() => {});
}

/** Take the flight's name off an element, leaving no empty style attribute behind. */
function unname(el) {
  el.style.removeProperty('view-transition-name');
  if (el.getAttribute('style') === '') el.removeAttribute('style');
}

/** The game's page, when it is the one on screen. A title that is not on the shelf (an old link, a
 * typo) is the Library. Its premise comes with the game's onboarding, which arrives a moment
 * after the page: the catalog's own sentence stands in until then. */
function renderDetail(entries, people) {
  if (state.page !== 'game') return;
  const entry = entries.get(state.game);
  if (!entry) {
    history.replaceState(null, '', '#library');
    showPage('library', document.activeElement === document.body);
    return;
  }
  const { game, result } = entry, root = $('game-detail');
  const mode = state.partyMode && party.view() ? tileMode(game, party.view()) : null;
  root.dataset.id = game.id;
  root.dataset.outcome = game.installed && game.entry ? result.outcome : 'unavailable';
  if (mode) root.dataset.party = mode.kind; else delete root.dataset.party;
  sync(root, detailNodes(entry, people));
  document.title = `${game.name} · Avrana Party`;
  // (asked only of a game served from /games/<slug>/, where onboarding lives; never of another service)
  const own = game.installed && game.entry && new URL(launchTarget(game), location.href).pathname.startsWith('/games/');
  if (own && !ONBOARDING.has(game.id)) {
    onboardingFor(game).then((ob) => { if (ob && state.game === game.id) renderGames(false); });
  }
}

/** A round this phone plays is remembered on this phone (the same list, and the same count, the
 * Play button has always written), once per round however often, and in however many tabs, the
 * page is opened during it. A round its person only watches is not (lib/party-mode.js
 * roundToRemember). */
function recordRound(game, where) {
  const round = String(where.session || game.id);
  try {
    if (localStorage.getItem('avrana-recent-round') === round) return;
    localStorage.setItem('avrana-recent-round', round);
  } catch { /* a phone that keeps nothing: remember() below keeps nothing either */ }
  try { profile.remember(game); } catch { /* this phone keeps nothing */ }
}

function renderPhone() {
  const labels = state.catalog ? state.catalog.labels || {} : {};
  const caps = state.report.caps;
  const items = PHONE_CHECKS.map((name) => {
    const status = (caps[name] && caps[name].status) || 'unknown';
    const label = labels[name] || { label: name, missing: `${name} isn’t available.` };
    const text = status === 'yes' ? capitalize(label.label)
      : status === 'no' ? label.missing : `${capitalize(label.label)}: not sure yet`;
    const mark = status === 'yes' ? 'check' : status === 'no' ? 'x' : 'circle-help';
    return h('li', { 'data-status': status, 'data-cap': name }, icon(mark), h('span', { text }));
  });
  if (state.shell && state.shell.state === 'registered') {
    items.splice(1, 0, h('li', { 'data-status': 'yes', 'data-cap': 'offline_copy' },
      icon('check'), h('span', { text: 'Party page saved on this phone' })));
  }
  $('phone-list').replaceChildren(...items);
  const allSet = ESSENTIAL.every((name) => caps[name] && caps[name].status === 'yes');
  $('phone-summary').textContent = allSet ? 'All set' : 'Some things are limited';
  // Limited Mode, in words: off, or on (and then it opens its explanation)
  const lim = state.mode === LIMITED;
  $('me-limited-v').textContent = lim ? 'On' : 'Off';
  $('me-limited').disabled = !lim;
  $('me-limited').querySelector('.val').hidden = !lim;
}

async function refreshHealth() {
  if (document.visibilityState !== 'visible' || !state.catalog || state.reachable === false) return;
  await renderGames();
}

async function boot() {
  if (location.hash === '#diag') {
    location.replace('diag/');
    return;
  }
  setStatus('checking', 'Checking the connection…');
  party.stop();
  state.failingSince = null;
  state.trying = false;
  clearTimeout(state.lostTimer);
  const [reachable, loaded, report, partyView, covers] = await Promise.all([
    checkReach(), loadCatalog(fetch), probeCapabilities(), party.probe(), loadCoverIndex(fetch),
    gameOrigins.refresh(),
  ]);
  state.reachable = reachable;
  state.covers = covers.covers;
  state.wideCovers = covers.wide;
  state.badArt = new Set();
  const catalog = loaded.catalog;       // empty, never null, when catalog.json is missing or corrupt (AVR-220)
  state.catalog = catalog;
  $('catalog-error').hidden = loaded.ok || !reachable;
  catalog.games.forEach((game) => profile.keyFor(game));
  state.report = report;
  $('away').hidden = reachable;
  $('games-section').hidden = !reachable;
  // Party mode only when the Pi answered, the catalog loaded and Party Core gave a real view.
  state.partyMode = Boolean(reachable && catalog && partyView);
  state.mode = modeOf(partyView);
  document.documentElement.dataset.mode = state.mode;
  document.documentElement.dataset.party = state.partyMode ? 'on' : 'off';
  $('party').hidden = !state.partyMode;
  $('party-people').hidden = !state.partyMode;
  $('party-off').hidden = state.partyMode;
  $('party-off').textContent = state.partyMode ? '' : reachable ? 'There’s no Party to join here right now.' : 'Not connected to the party.';
  if (state.partyMode) party.start(partyView);
  if (!reachable) {
    setStatus('away', 'Not connected to the party');
  } else {
    setStatus('ok', state.mode === LIMITED ? 'Connected in Limited Mode'
      : window.isSecureContext ? 'Connected to the party'
        : 'Connected. Open party.avrana.net for the full experience');
  }
  if (catalog) renderPhone();
  renderLimited();
  renderLink();
  if (reachable && catalog) await renderGames();
  renderHome();
  renderBar();
  syncChat();
  document.documentElement.dataset.ready = 'true';
  // The offline copy is never on the critical path.
  const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 500));
  idle(async () => {
    state.shell = await registerShell();
    if (state.catalog) renderPhone();
  });
}

hydrateIcons();
trackVisibleHeight();

let storage;
try { storage = window.localStorage; } catch { /* compatibility model reports persistence failure */ }
const profile = createProfile(storage);
// The Party room (AVR-54). It is read whenever this phone is in the Party, drawer open or not,
// which is how the Party control can say there is something new. Party Core writes every line;
// a line is drawn as text, a person's words never as a system line.
let storageTab;
try { storageTab = window.sessionStorage; } catch { /* unread starts over on each page */ }
const chat = createPartyChat({ storage: storageTab, onChange: renderChat });
function renderChat(snapshot) {
  state.chatStatus = snapshot.status;
  const view = party ? party.view() : null;
  const me = view && view.me ? view.me.id : null;
  const limited = state.mode === LIMITED || Boolean(view && view.members.some((m) => m.mode === LIMITED));
  const labels = { connecting: 'Connecting…', unavailable: 'Reconnecting…',
    not_member: 'Join the Party to chat.', closed: '' };
  $('chat-status').textContent = snapshot.status === 'connected'
    ? (limited ? 'Not private: a phone here is in Limited Mode, so others on this Wi-Fi could read these messages.' : '')
    : labels[snapshot.status] || '';
  $('chat-send').disabled = snapshot.status !== 'connected';
  const list = $('chat-messages');
  const pane = $('chat');
  const atEnd = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 40;
  const name = (id) => { const g = partyGame(state.catalog, id); return g ? g.name : 'The game'; };
  const items = snapshot.messages.map((m) => m.kind === 'system'
    ? h('li', { class: 'avrana-chat-system', 'data-seq': String(m.seq) }, h('span', { text: systemText(m, name) }))
    : h('li', { class: 'avrana-chat-line', 'data-seq': String(m.seq), 'data-mine': String(m.from === me) },
      avatarNode({ avatar: m.avatar || '' }, 'sm'),
      h('div', { class: 'min-w-0' },
        h('strong', { class: 'text-supporting font-medium text-muted' }, h('bdi', { text: m.from === me ? `${m.name} (you)` : m.name })),
        h('p', { class: 'm-0 whitespace-pre-wrap', dir: 'auto', text: m.text }))));
  if (snapshot.gap) items.unshift(h('li', { class: 'avrana-chat-system', text: 'Earlier messages are gone.' }));
  if (!items.length && snapshot.status === 'connected')
    items.push(h('li', { class: 'avrana-chat-empty', text: 'No messages yet. Say hello to the Party.' }));
  list.replaceChildren(...items);
  if (atEnd) pane.scrollTop = pane.scrollHeight;
  const showing = $('social').open && state.tab === 'chat' && state.screen !== 'scene';
  if (showing) {
    // Said once, politely, to a screen reader: the newest line from someone else.
    const fresh = snapshot.messages.filter((m) => m.kind === 'member' && m.from !== me && m.seq > state.chatSaid);
    const said = state.chatSaid;
    state.chatSaid = snapshot.messages.length ? snapshot.messages.at(-1).seq : 0;   // before markSeen re-renders
    if (fresh.length && said) $('chat-live').textContent = `${fresh.at(-1).name}: ${fresh.at(-1).text}`;
    chat.markSeen();
  } else state.chatSaid = snapshot.messages.length ? snapshot.messages.at(-1).seq : 0;
  renderBar();
}
/** The room follows the Party view: this member, this Party. */
function syncRoom(view) {
  if (state.partyMode && view && view.me && state.reachable !== false) chat.open(view.party, view.me.id);
  else if (chat.state().status !== 'closed') chat.close();
}
const renderProfile = wireProfile(profile, () => { renderGames(false); renderHome(); renderBar(); syncChat(); syncPresence(); });
/** A saved profile is who this phone is at the party: join with it, or show the new name. */
function syncPresence() {
  const view = party.view(), who = partyIdentity();
  if (!state.partyMode || !view || !who) return;
  if (view.me) party.rename(who.name, who.avatar); else ensurePresent(view);
}
const departure = createDeparture(storage);
const party = createPartyClient({ onView: onPartyView, onLink, departure });
wireSuggestions($('content'), { client: party, say: (text) => {
  $('party-note').textContent = text;
  if (text) $('content').scrollTop = 0;          // the reason is at the top of the page, in sight
}, after: (was) => {                              // the control changed its words: focus goes to what took its place
  const place = was.dataset.suggest === 'withdraw' && state.page === 'home' && !state.preview ? null
    : (state.page === 'game' ? $('game-detail') : $('home-preview')).querySelector('[data-suggest]');
  (place || ($('next-up').hidden || state.page !== 'home' ? titleEl() : $('next-h'))).focus({ preventScroll: true });
} });
const gameOrigins = createGameOrigins();
const goingWatch = createGoingWatchdog({ retry: goToRound, giveUp: () => goingStuck(true) });
$('going-retry').onclick = () => {
  goingStuck(false);
  $('going-text').textContent = `Taking you to ${gameName(party.view())}…`;
  $('going-text').focus({ preventScroll: true });   // the button that had focus is gone: its words are what changed
  goingWatch.again();
};
$('going-back').onclick = () => {
  const view = party.view();
  if (!view) return;
  state.declined = moveKey(view);
  window.stop();                              // the navigation that never arrived must not arrive later and take this phone away
  onPartyView(view, view);                    // Party Home, which show() moves to; the timer is cancelled there
};
$('going-return').onclick = () => {
  const view = party.view();
  if (!view) return;
  state.left = roundKey(view);                // this once, on purpose: go there
  goingWatch.cancel();                        // a fresh try, with its own waits
  goingHost(null);
  onPartyView(view, view);
};
$('going-lobby').onclick = () => {
  const view = party.view(), held = view ? hostReturn(view, kept('localStorage', SENT_KEY)) : null;
  if (!held || !held.confirm) { bringEveryoneBack(); return; }   // a finished round: its result is kept
  goingConfirm(true);                         // a round is on: it ends for everyone
  $('going-confirm-text').focus({ preventScroll: true });
};
$('going-lobby-yes').onclick = bringEveryoneBack;
$('going-lobby-no').onclick = () => { goingConfirm(false); $('going-return').focus({ preventScroll: true }); };
$('net-retry').onclick = tryAgain;
$('scene-retry').onclick = tryAgain;
$('host-now-x').onclick = () => {
  state.passed = null;
  const view = party.view();
  renderHostNote(view && view.me ? hostNote({ away: awayHost(view), passed: null }) : null);
  titleEl().focus({ preventScroll: true });
};
$('trouble-x').onclick = () => {
  put('sessionStorage', TROUBLE_KEY, $('trouble').dataset.trouble);
  renderBox();
  titleEl().focus({ preventScroll: true });
};
$('limited-fold').onclick = () => {
  put('sessionStorage', FOLD_KEY, '1');
  renderLimited();
  // the mark now stands where the notice was said; without storage the notice simply stays
  if (!$('limited-mark').hidden) $('limited-mark').focus({ preventScroll: true });
};
$('choose-play').onclick = () => choose('player');
$('choose-watch').onclick = () => choose('spectator');
$('scene-start').onclick = async () => {
  if (state.partyBusy) return;
  state.partyBusy = true;
  $('scene-start').disabled = true;
  const res = await party.startRound();
  state.partyBusy = false;
  if (!res.ok) $('scene-status').textContent = res.message || 'The round didn’t start. Please try again.';
  const view = party.view();
  if (view) onPartyView(view);
};
$('scene-cancel').onclick = async () => {        // the host: back home, everyone with them
  const res = await party.end();
  if (!res.ok) $('scene-status').textContent = res.message || 'Please try again.';
};
$('scene-rules').onclick = async () => {
  const view = party.view();
  const game = view && partyGame(state.catalog, view.session && view.session.game);
  if (game) openRules(game, await onboardingFor(game));
};
$('rules-close').onclick = () => $('rules').close();
// Close, Escape or a tap outside: the rules go away and nothing is chosen for the reader.
$('rules').addEventListener('click', (event) => { if (event.target === $('rules')) $('rules').close(); });
$('rules').addEventListener('close', () => { state.rulesThen = null; });
$('rules-ok').onclick = async () => {
  const game = state.rulesGame;
  if (game) acknowledge(await onboardingFor(game));
  const then = state.rulesThen;
  state.rulesThen = null;
  $('rules').close();
  if (then) then();
};
/** The Chat side on screen: what it shows has been seen. A phone with no name is not in the Party
 * yet, so its first step is a name. The room itself is read all the time (syncRoom). */
function syncChat() {
  const showing = $('social').open && state.tab === 'chat';
  const nameless = showing && state.reachable && !profile.snapshot().name;
  $('chat-name').hidden = !nameless;
  if (nameless) $('chat-status').textContent = 'Choose your name to chat.';
  if (showing && !nameless) chat.markSeen();   // a change is drawn by renderChat, through onChange
}
$('util-search').onclick = () => openSearch();
$('scene-presence').onclick = () => openSocial('people');
// Scrolled: the top row draws its ink edge again (Home's stage draws its own while it is at the top).
$('content').addEventListener('scroll', () => {
  const scrolled = $('content').scrollTop > 8;
  if (scrolled !== ('scrolled' in document.documentElement.dataset)) document.documentElement.toggleAttribute('data-scrolled', scrolled);
}, { passive: true });
// Home's presence row leads to the people, on the Party tab.
$('home-presence').onclick = () => { closeSheets(); history.pushState(null, '', '#party'); showPage('party', true); };
// The preview goes away with Escape (when nothing is open over it) and with a swipe down on it.
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !state.preview || state.screen !== 'main' || state.page !== 'home' || document.querySelector('dialog[open]')) return;
  event.preventDefault();
  closePreview(true);
});
{
  // (a drag that scrolled the page is a scroll, not a swipe)
  let from = null, scroll = 0;
  $('home-preview').addEventListener('touchstart', (event) => {
    from = event.touches.length === 1 ? { x: event.touches[0].clientX, y: event.touches[0].clientY } : null;
    scroll = $('content').scrollTop;
  }, { passive: true });
  $('home-preview').addEventListener('touchend', (event) => {
    const end = event.changedTouches[0];
    const dx = from ? Math.abs(end.clientX - from.x) : 0, dy = from ? end.clientY - from.y : 0;
    if (from && !event.touches.length && $('content').scrollTop === scroll && dy > 72 && dy > dx * 2) closePreview(true);
    from = null;
  });
  $('home-preview').addEventListener('touchcancel', () => { from = null; });
}
// A tap while art is flying lands it at once (the page under a View Transition takes no taps).
document.addEventListener('pointerdown', () => state.flight?.skipTransition(), true);
$('party-chat').onclick = () => openSocial('chat');
$('party-leave').onclick = () => openLeave();
$('leave-confirm').onclick = () => confirmLeave();
$('leave-cancel').onclick = () => $('leave').close();
// Closing the sheet any way (Stay, its close button, Escape) while a guest's exit request is open is Stay.
// Closing the sheet any other way (Back, which closes sheets) is Stay too: it changes nothing.
$('leave').addEventListener('close', () => { if (state.exit && !state.staying && !state.leaving) stayInParty(); });
$('leave').addEventListener('cancel', (e) => { if (state.leaving) e.preventDefault(); });
$('leave-close').onclick = () => $('leave').close();
$('reconnect-btn').onclick = () => reconnect();
$('social-tabs').onclick = (event) => {
  const button = event.target.closest('button[data-tab]');
  if (!button) return;
  state.tab = button.dataset.tab;
  renderSocial();
};
$('social-close').onclick = () => $('social').close();
$('social').addEventListener('close', () => syncChat());
$('chat-name').onclick = () => { $('social').close(); openProfile(); };
// "Skip to the games": the Library, with focus on its heading (the title, when there are none to show).
$('skip').onclick = (event) => {
  event.preventDefault();
  if (state.screen !== 'main') return;
  if (state.page !== 'library') { history.pushState(null, '', '#library'); showPage('library'); }
  ($('games-section').hidden ? $('top-title') : $('games-h')).focus();
};
$('limited-mark').onclick = () => { if (!$('about-limited').open) $('about-limited').showModal(); };
$('me-limited').onclick = () => { if (state.mode === LIMITED && !$('about-limited').open) $('about-limited').showModal(); };
$('about-close').onclick = () => $('about-limited').close();
$('about-done').onclick = () => $('about-limited').close();
// A tap outside either one closes it (the dialog element itself is only its backdrop and edge).
for (const id of SHEETS)
  $(id).addEventListener('click', (event) => { if (event.target === $(id)) $(id).close(); });
$('home-name').onclick = () => openProfile();
window.addEventListener('hashchange', () => {
  if (location.hash === '#diag') { location.replace('diag/'); return; }
  // The phone's Back, or a link: nothing stays open over a place that changed underneath it.
  closeSheets();
  go();
});
// Back, on a game's page: the way it was reached, so the place is as it was left. Reached by a
// link from elsewhere (or a reload), it is simply a link to the Library.
$('top-back').onclick = (event) => {
  if (!state.back) return;
  event.preventDefault();
  history.back();
};
$('chat-form').onsubmit = async (event) => {
  event.preventDefault();
  if (state.chatSending) return;
  state.chatSending = true;
  $('chat-send').disabled = true;
  const res = await chat.send($('chat-text').value);
  state.chatSending = false;
  $('chat-send').disabled = chat.state().status !== 'connected';
  if (res.ok) {
    $('chat-text').value = ''; $('chat-feedback').textContent = '';
    $('chat').scrollTop = $('chat').scrollHeight;
  } else $('chat-feedback').textContent = res.message;      // the words stay in the box to send again
};
$('chat-text').oninput = () => { if ($('chat-feedback').textContent) $('chat-feedback').textContent = ''; };
$('game-search').oninput = () => renderGames(false);
$('game-views').onclick = (event) => {
  const button = event.target.closest('button[data-view]');
  if (button) setTab(button.dataset.view);
};
// The Library's two sheets. A choice shows at once behind the sheet; the view is kept on this phone.
try { state.libView = viewOf(localStorage.getItem('avrana-library-view')); } catch { /* the medium grid */ }
$('lib-filter').onclick = () => { if (!$('lib-filters').open) $('lib-filters').showModal(); };
$('lib-view').onclick = () => { if (!$('lib-views').open) $('lib-views').showModal(); };
$('filter-players').onclick = (event) => {
  const button = event.target.closest('button[data-players]');
  if (!button) return;
  state.filters = { ...state.filters, players: Number(button.dataset.players) };
  renderGames(false);
};
$('filter-screens').onclick = (event) => {
  const button = event.target.closest('button[data-screen]');
  if (!button) return;
  state.filters = { ...state.filters, screen: button.dataset.screen };
  renderGames(false);
};
$('filters-reset').onclick = () => { state.filters = { players: 0, screen: 'any' }; renderGames(false); };
$('filters-show').onclick = () => $('lib-filters').close();
$('filters-close').onclick = () => $('lib-filters').close();
$('view-choices').onclick = (event) => {
  const button = event.target.closest('button[data-v]');
  if (!button) return;
  state.libView = viewOf(button.dataset.v);
  try { localStorage.setItem('avrana-library-view', state.libView); } catch { /* this phone keeps nothing */ }
  renderGames(false);
  $('lib-views').close();
};
$('views-close').onclick = () => $('lib-views').close();
window.addEventListener('pagehide', () => { chat.close(); party.stop(); });

heroWatch?.observe($('home-lead'));
heroWatch?.observe($('scene-stage'));
$('retry').addEventListener('click', () => { boot(); });
$('catalog-retry').addEventListener('click', () => { boot(); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (state.partyMode) { party.poke(); chat.poke(); }   // a phone waking up asks Party Core at once
  (state.reachable === false ? boot() : refreshHealth());
});
window.addEventListener('pageshow', (event) => {
  if (event.persisted) { state.left = null; boot(); }   // back from the cache: this document did not leave after all
  else syncChat();
});
go(false);
window.addEventListener('online', () => {
  if (state.reachable === false) boot();
  else if (state.partyMode) party.poke();     // the network is back: ask Party Core now, not at the next try
});
state.healthTimer = setInterval(refreshHealth, HEALTH_EVERY_MS);
boot();
