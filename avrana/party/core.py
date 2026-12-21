"""The party's authoritative state: membership, presence, host and the one game session.

Pure and synchronous: no sockets, no threads, no files. The caller (avrana.party.service) holds
one lock around every call and injects the clock. Callers are identified only by a `device_id`
the service resolved from its own cookie; names never authorize.

Rules come from docs/design/PARTY-LIFECYCLE.md and the lifecycle model (branch
experiment/party-sim, 52 tests + fuzz). What changed for production, and why:

* **Presence is liveness, not a socket.** A member is `here` while any authenticated party
  request (Party Home's poll, a game page's heartbeat, a ticket fetch) arrived within
  LIVE_WINDOW; otherwise `away`. Membership ends only on an explicit Leave, never on silence.
  The experiment tied presence to Party Home's event stream, so walking into a game looked like
  leaving the party.
* **Playing is not leaving.** A member who holds a place in the active game session shows as
  `playing`, and a host who is in the game keeps the role while their game page reaches the
  party; a host whose page has been silent past LIVE_WINDOW + HOST_GRACE is succeeded, in a game
  or not, keeping their seat (a game that waits for them would otherwise hold the party with
  nobody able to end it). The game owns
  in-game disconnects (grace, autopilot, pause); the party does not duplicate those timers. One
  bound is the party's (AVR-475, PARTY-LIFECYCLE TABLE_ABANDON): when every player's page has been
  silent past LIVE_WINDOW and then TABLE_ABANDON, the round ends as `abandoned` and the party goes
  home, so a table whose phones all died does not hold the party for ever.
* **One game session at a time**, launching -> active -> ending -> ended. The session carries the
  party-approved roster; each member gets an opaque participant id that exists only inside that
  session, so games never see device or member ids.
* **One place for everyone** (AVR-128). `nav` says where the party is: a game (its session became
  active) or home (the host ended it, or a switch's next game failed to start). It moves only on
  those committed transitions (PARTY-LIFECYCLE R2), keyed by (party, seq) (R5). Party Home and
  every integrated game page follow it. A game that ends by its own rules leaves `nav` alone: its
  end screen is the intermission, and the host's next start moves everyone on.
* **Pregame is the party's** (AVR-129, ADR 0010). A game configured with `pregame` opens in
  `setup`: the party is already on the game's page, nothing runs at the game yet, and every member
  who is here chooses to play or to watch this round. Only the host starts the round, and only
  once the game's minimum is met and everyone here has chosen; the choices become the roster's
  roles. Roles change only at that boundary: during a round a choice is refused, and a member who
  arrives late watches until the next setup.
* **One location** (ADR 0011, the console model). Every view carries `location`: where the
  whole party is right now, `home`, `setup` (a round being set up), `game` (a round on) or
  `results` (a round that ended by the game's own rules, held until the host moves on). Every
  member's phone renders that location; only the host moves it (start, round start, end, Party
  Home, play again). Presence is automatic: a phone with a profile joins on its own, until
  its person deliberately leaves (AVR-580): then only an explicit reconnect brings it back.
* **Switching is end, then launch.** The host's switch ends the game that is on (the service
  waits for that game's server to reset) before the next session exists, so two party games never
  run at once. If the old game does not confirm its end, the switch stops there: nothing new starts
  on top of a game that may still be running.

* **Two modes, one party** (ADR 0012, AVR-225). A member reached over trusted HTTPS is in
  `full` mode; one reached over the plain-HTTP fallback is in `limited` mode. The service says
  which when the member joins (it knows which listener the request arrived on); the mode is
  shown beside each member and never changes for that member, because a phone that changes
  mode is a new device. A Limited member has every party right, the host role included. When
  the role moves by succession, a Full Mode member who is here is preferred; a host who is
  here is never displaced, whatever their mode.

* **The Party room** (AVR-54, docs/design/MESSAGING.md). Each Party holds one message room in
  memory (avrana.party.messages); a new Party starts an empty one. System lines are derived in
  _commit from what the commit changed, so they are written by the same operation that changed the
  state and can be neither missing nor doubled. A message never changes `version`.

* **Next-game suggestions** (AVR-88, docs/design/NEXT-GAME-SUGGESTIONS.md; off unless `proposals`
  names 'next_suggestions'). Members suggest a title and approve each other's (avrana.party.suggestions):
  advice the Host reads and may ignore. It never selects, starts, queues or blocks anything.

Not here (deliberately): persistence across reboot (the party is memory-only; OPEN), kicks, binding votes,
profiles, teams, seat assignment (the game seats its roster), results and scores.
"""
import itertools
import re
import secrets
import unicodedata

from avrana.party import messages
from avrana.party import result as game_result
from avrana.party import suggestions

LIVE_WINDOW = 45.0         # s since the last party request before a member counts as away
HOST_GRACE = 30.0          # s an away host keeps the role before succession (PARTY-LIFECYCLE.md)
LAUNCH_TIMEOUT = 60.0      # s for the game to accept a launch
END_TIMEOUT = 15.0         # s for the game to confirm an end before the party stops waiting
# What a game may ask for instead (AVR-260): its contract's extensions["net.avrana.party"]
# launch_timeout_s / end_timeout_s, applied inside these limits (s). PROVISIONAL: owner decision 2
# on AVR-260 sets the limits once Checkers is measured (AVR-238). The end limit stays above the
# link's 3 s margin (sessions.END_LINK_MARGIN), so the link still gives up before Party Core does.
LAUNCH_BOUNDS = (10.0, 180.0)
END_BOUNDS = (6.0, 60.0)
PARTY_IDLE = 3 * 3600.0    # s with nobody here and no session before the party ends
EXIT_INTENT = 60.0         # s a guest's exit request moves their pages to Party Home (AVR-580 guest exit)
TABLE_ABANDON = 5 * 60.0   # s after the last player turned away before an active round is abandoned (AVR-475)


def bound(declared, default, limits):
    """A game's declared lifecycle bound clamped to Party Core's limits; the default when none."""
    if declared is None:
        return default
    return min(max(float(declared), limits[0]), limits[1])


GAME_LOST_FAILS = 3        # failed reachability checks, with no success between, ...
GAME_LOST_SPAN = 10.0      # ... all inside a window of this many s, close an active session (AVR-33)
# PROTOTYPE (AVR-673 phase 1, avrana.party.state_probe): a game that declared the state probe and
# answers "I do not hold this session" this many times over at least NOT_HOLDS_SPAN s, or gives no
# usable answer STATE_SILENT_FAILS times over at least STATE_SILENT_SPAN s, is flagged as not
# answering. A flag only: nothing closes the round. Any answer that holds clears it.
STATE_NOT_HOLDS_FAILS, STATE_NOT_HOLDS_SPAN = 2, 3.0
STATE_SILENT_FAILS, STATE_SILENT_SPAN = 3, 15.0
NAME_MAX = 16
RESERVED_NAMES = ('system', 'admin', 'host', 'avrana', 'moderator')
AVATAR = re.compile(r'^gaze-\d\d$')     # a bundled DiceBear Gaze avatar id (web/party/avatars/)

# Session states and outcomes. `outcome` is set exactly when the state becomes 'ended'.
LAUNCHING, ACTIVE, ENDING, ENDED = 'launching', 'active', 'ending', 'ended'
SETUP = 'setup'                 # pregame (AVR-129): members choose to play or watch; host starts
CHOICES = ('player', 'spectator')
OUTCOMES = ('completed', 'abandoned', 'ended_by_host', 'launch_failed')
ROLES = ('player', 'spectator')
FULL, LIMITED = 'full', 'limited'    # how a member's phone reaches the party (ADR 0012)
MODES = (FULL, LIMITED)


class Refused(Exception):
    """The request is not allowed now. `code` is stable for clients; the message is for people."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def new_id(kind):
    return f'{kind}-{secrets.token_hex(16)}'       # 128-bit random; never derived from anything


# Letters that draw as nothing although Unicode files them as letters or marks, not as format characters
# (AVR-140): the Hangul fillers (one alone made a blank name; after "Ada" it made a second "Ada" that the
# duplicate rule did not see), the braille blank, the combining grapheme joiner, and two Khmer vowels
# that Unicode says not to draw.
INVISIBLE = frozenset('\u115f\u1160\u3164\uffa0\u2800\u034f\u17b4\u17b5')
# Cyrillic and Greek letters that look like Latin ones, upper case and lower case apart (case is folded
# after this). Only for comparing names, never for showing them: "Ара" in Cyrillic and "Apa" are the same
# name to the duplicate rule, and "Ноѕт" is a reserved word. A small, deliberate subset of Unicode's
# confusables (UTS #39), for the three scripts a name may use.
LOOKALIKE = str.maketrans({
    'А': 'A', 'В': 'B', 'Е': 'E', 'К': 'K', 'М': 'M', 'Н': 'H', 'О': 'O', 'Р': 'P', 'С': 'C', 'Т': 'T',
    'У': 'Y', 'Х': 'X', 'Ѕ': 'S', 'І': 'I', 'Ј': 'J', 'а': 'a', 'е': 'e', 'о': 'o', 'р': 'p', 'с': 'c',
    'у': 'y', 'х': 'x', 'ѕ': 's', 'і': 'i', 'ј': 'j', 'һ': 'h', 'ԁ': 'd', 'ӏ': 'l', 'ԛ': 'q', 'ԝ': 'w',
    'т': 't',
    'Α': 'A', 'Β': 'B', 'Ε': 'E', 'Ζ': 'Z', 'Η': 'H', 'Ι': 'I', 'Κ': 'K', 'Μ': 'M', 'Ν': 'N', 'Ο': 'O',
    'Ρ': 'P', 'Τ': 'T', 'Υ': 'Y', 'Χ': 'X', 'α': 'a', 'ι': 'i', 'ο': 'o', 'ρ': 'p', 'υ': 'u', 'ν': 'v',
    # Lisu and Cherokee capitals drawn as Latin capitals (UTS #39; AVR-743): without them "HOST" written in Lisu
    # passed the reserved-word check, and "ADA" in Lisu was a second "Ada". Written as escapes: they look like Latin.
    '\ua4ee': 'A', '\ua4d0': 'B', '\ua4da': 'C', '\ua4d3': 'D', '\ua4f0': 'E', '\ua4dd': 'F', '\ua4d6': 'G',
    '\ua4e7': 'H', '\ua4f2': 'I', '\ua4d9': 'J', '\ua4d7': 'K', '\ua4e1': 'L', '\ua4df': 'M', '\ua4e0': 'N',
    '\ua4f3': 'O', '\ua4d1': 'P', '\ua4e3': 'R', '\ua4e2': 'S', '\ua4d4': 'T', '\ua4f4': 'U', '\ua4e6': 'V',
    '\ua4ea': 'W', '\ua4eb': 'X', '\ua4ec': 'Y', '\ua4dc': 'Z',
    '\u13aa': 'A', '\u13f4': 'B', '\u13df': 'C', '\u13a0': 'D', '\u13ac': 'E', '\u13c0': 'G', '\u13bb': 'H',
    '\u13ab': 'J', '\u13e6': 'K', '\u13de': 'L', '\u13b7': 'M', '\u13e2': 'P', '\u13a1': 'R', '\u13da': 'S',
    '\u13a2': 'T', '\u13d9': 'V', '\u13b3': 'W', '\u13c3': 'Z',
})
# Scripts whose letters pass for Latin ones: a name may use one of them, never two (the mixed-alphabet rule).
LOOKALIKE_SCRIPTS = frozenset({'LATIN', 'CYRILLIC', 'GREEK', 'LISU', 'CHEROKEE'})


def _name_key(name):
    """What two names are compared by: look-alike letters as Latin, case folded, letters and digits only."""
    return ''.join(ch for ch in name.translate(LOOKALIKE).casefold() if ch.isalnum())


def clean_name(raw):
    """Display-name rule (from the model): NFKC; no control/format characters; spaces collapsed;
    1..NAME_MAX characters; one look-alike script; not a reserved word. Raises Refused."""
    if not isinstance(raw, str):
        raise Refused('bad_name', 'Pick a name.')
    text = unicodedata.normalize('NFKC', raw)
    text = ''.join(ch for ch in text if unicodedata.category(ch) not in ('Cc', 'Cf') and ch not in INVISIBLE)
    text = ' '.join(text.split())
    if not 1 <= len(text) <= NAME_MAX:
        raise Refused('bad_name', f'Names are 1 to {NAME_MAX} characters.')
    scripts = {unicodedata.name(ch, 'UNKNOWN').split()[0] for ch in text if ch.isalpha()}
    if len(scripts & LOOKALIKE_SCRIPTS) > 1:
        raise Refused('bad_name', 'Please use one alphabet in your name.')
    key = _name_key(text)
    if not key or key.startswith(RESERVED_NAMES):
        raise Refused('bad_name', 'Please pick another name.')
    return text


def clean_avatar(raw):
    """A profile avatar: only a bundled Gaze id is kept; anything else shows the default."""
    return raw if isinstance(raw, str) and AVATAR.match(raw) else None


class Member:
    __slots__ = ('id', 'device_id', 'name', 'avatar', 'joined_at', 'last_seen', 'left', 'mode',
                 'watch_next', 'exit_id', 'exit_until', 'visiting')

    def __init__(self, device_id, name, now, avatar=None, mode=FULL):
        self.id = new_id('member')
        self.device_id = device_id
        self.name = name
        self.avatar = avatar
        self.mode = mode
        self.joined_at = now
        self.last_seen = now
        self.left = False
        self.watch_next = False         # Quit & Spectate at results: a spectator in the next round
        self.exit_id = None             # a guest's open exit request (request_exit), until Stay or Leave
        self.exit_until = 0.0           # until when that request moves this device's pages to Party Home
        self.visiting = False           # PROPOSAL home_in_round (AVR-703): looking at Party Home during a round


class Participant:
    """A member's place in one game session. `id` is what the game sees; it is random, exists
    only in this session, and survives reconnects (the same member always gets the same one)."""
    __slots__ = ('id', 'member_id', 'role')

    def __init__(self, member_id, role):
        self.id = new_id('participant')
        self.member_id = member_id
        self.role = role


class GameSession:
    def __init__(self, game, started_by, now):
        self.id = new_id('session')
        self.game_id = game['id']
        self.late_join = game.get('late_join', 'spectator_only')
        self.started_by = started_by
        self.created_at = now
        self.state = LAUNCHING
        self.state_since = now
        self.outcome = None
        self.result = None              # the accepted game result (ADR 0015), or None
        self.result_refused = None      # why a reported result was not accepted, or None
        self.detail = None              # e.g. why a launch failed; shown to people
        self.reason = None              # why Party Core closed it on its own: 'game_lost', or None
        self.game_confirmed_end = None  # True/False once an end-for-everyone was attempted
        self.replaced = None            # the session a host switch ended for this one (AVR-128)
        self.pregame = bool(game.get('pregame'))   # opened in setup (AVR-129)
        self.state_probe = bool(game.get('state_probe'))   # the game answers the AVR-673 probe
        self.game_answering = None if not self.state_probe else True
        self.state_misses = {}          # 'not_holds' | 'silent' -> times of misses since the last success
        self.launch_timeout = bound(game.get('launch_timeout_s'), LAUNCH_TIMEOUT, LAUNCH_BOUNDS)
        self.end_timeout = bound(game.get('end_timeout_s'), END_TIMEOUT, END_BOUNDS)
        self.min_players = game.get('min_players', 1)
        self.max_players = game['max_players']
        self.choices = {}               # member_id -> 'player' | 'spectator' (setup only)
        self.participants = {}          # member_id -> Participant (insertion order = roster order)

    def roster(self, members):
        """The game-facing roster: participant id, display name and role only."""
        return [{'participant': p.id, 'name': members[p.member_id].name, 'role': p.role}
                for p in self.participants.values()]


class Party:
    def __init__(self, now, clock=None):
        self.id = new_id('party')
        self.created_at = now
        self.version = 0
        self.members = {}               # member_id -> Member (insertion order = join order)
        self.host_id = None
        self.session = None             # the current or most recent GameSession
        self.released_at = {}           # member_id -> when their last session ended
        self.idle_since = now
        self.ended = False
        self.nav = {'seq': 0, 'to': 'home', 'game': None, 'session': None, 'from': None}
        self.pending = None             # the game a host switch moves to, while the old one ends
        self.room = messages.Room(clock or (lambda: now))   # the Party room; ends with the Party
        self.suggestions = suggestions.Suggestions(clock or (lambda: now))   # AVR-88; ends with the Party


class PartyCore:
    """One appliance, one party. Every public method applies due timers first, so a deadline
    holds at the moment someone acts, not only when the background tick runs (model rule R4)."""

    def __init__(self, clock, games, close_lost_game=False, proposals=()):
        self.clock = clock
        # Owner-gated proposals switched on in party-core.json (`proposals`), default none. They are
        # 'home_in_round' (AVR-703, Concept K K2): it conflicts with ADR 0011 decisions 3 and 5.
        # 'play_shell' (AVR-766, draft ADR 0018 revision 3): Core only names it in the view; play.html
        # frames the round's game inside /party/.
        # 'fab_panel' (AVR-769, revision 3 D5/D6): Core only names it; the Party menu in the shell is a
        # bounded sheet and its destructive Host verbs are held to confirm.
        # 'next_suggestions' (AVR-88): members suggest the next game and approve suggestions.
        self.proposals = frozenset(proposals)
        self.close_lost_game = close_lost_game    # AVR-33 switch (session_recovery.close_lost_game)
        self.games = dict(games)        # game_id -> {'id', 'max_players', 'late_join'}
        self.party = Party(clock(), clock)
        self._shown = {}                # member_id -> presence last published (timer diffing)
        self._misses = (None, [])       # (session id, times of failed checks inside the window)
        self.abandoned = []             # sessions TABLE_ABANDON closed whose game has not been told yet
        self._announced = None          # _facts() at the last commit (system lines)
        self.heartbeats = None          # avrana.party.heartbeats.Heartbeats when diagnostics are on (AVR-302)

    # ---- helpers ------------------------------------------------------------------------------
    def _commit(self):
        if self.location()['at'] not in ('game', 'results'):
            for m in self.party.members.values():      # a visit to Home ends with the round (AVR-703)
                m.visiting = False
        self.party.version += 1
        now = self.clock()
        self._shown = {m.id: self.presence(m, now) for m in self.party.members.values()}
        self._announce()

    def _facts(self):
        """What system lines are about: (party id, {member: (left, name)}, host, (session, state))."""
        p, s = self.party, self.party.session
        return (p.id, {m.id: (m.left, m.name) for m in p.members.values()}, p.host_id,
                (s.id, s.state) if s else None)

    def _announce(self):
        """Write the room's system lines for what this commit changed (MESSAGING.md decision 4):
        a first join or a return, a leave, a new host, a rename, a round becoming active, an
        active round finishing. Nothing else. A no-op rejoin or rename changes nothing here."""
        before, now = self._announced, self._facts()
        self._announced = now
        if before is None or before[0] != now[0]:
            before = (now[0], {}, None, None)
        room, members, arrived = self.party.room, self.party.members, set()
        for mid, (left, name) in now[1].items():
            was = before[1].get(mid)
            m = members[mid]
            if was is None:
                if not left:
                    arrived.add(mid)
                    room.system('joined', m)
            elif was[0] and not left:
                room.system('returned', m)
            elif not was[0] and left:
                room.system('left', m)
            elif not left and was[1] != name:
                room.system('renamed', m, was=was[1])
        # The first member of a Party becomes its host as they join: that is the join, not a change.
        if now[2] != before[2] and now[2] in members and not (before[2] is None and now[2] in arrived):
            room.system('host', members[now[2]])
        s, prev = self.party.session, before[3]
        if s is not None and now[3] != prev:
            started_by = members.get(s.started_by)
            if started_by is not None:
                same = prev is not None and prev[0] == s.id
                if s.state == ACTIVE and not (same and prev[1] == ACTIVE):
                    room.system('round_started', started_by, game=s.game_id)
                elif s.state == ENDED and same and prev[1] in (ACTIVE, ENDING):
                    room.system('round_ended', started_by, game=s.game_id, outcome=s.outcome)

    def _member_of(self, device_id):
        return next((m for m in self.party.members.values() if m.device_id == device_id), None)

    def _require_member(self, device_id):
        m = self._member_of(device_id)
        if m is None or m.left:
            raise Refused('not_member', 'Join the party first.')
        return m

    def _require_host(self, device_id, if_version):
        m = self._require_member(device_id)
        if m.id != self.party.host_id:
            raise Refused('not_host', 'Only the host can do that.')
        if if_version != self.party.version:
            raise Refused('stale', 'The party changed. Have another look and try again.')
        m.last_seen = self.clock()      # a host action is a party request: the host is here (AVR-33)
        return m

    def _live_session(self):
        s = self.party.session
        return s if s is not None and s.state != ENDED else None

    def _playing(self, member):
        s = self._live_session()
        p = s.participants.get(member.id) if s else None
        return p is not None and s.state == ACTIVE

    def _seen(self, member):
        """Liveness for presence and host grace: a member released from a game counts as seen
        at that moment, so a whole table coming home is not instantly 'away'."""
        return max(member.last_seen, self.party.released_at.get(member.id, member.last_seen))

    def presence(self, member, now=None):
        now = self.clock() if now is None else now
        if member.left:
            return 'left'
        if self._playing(member):
            return 'playing'
        return 'here' if now - self._seen(member) < LIVE_WINDOW else 'away'

    def _here(self, member, now):
        return self.presence(member, now) in ('here', 'playing')

    def _successor(self, now, exclude):
        """The earliest-joined member whose page reaches the party now. A player in the active
        game can take over (AVR-127): their game page follows the party, so they are live. A seat
        alone is not enough (ADR 0006 amendment): a seated player whose phone has gone would hold
        the role as uselessly as the Host it replaces. A Full Mode member is preferred over a
        Limited Mode one (ADR 0012 D4): the role is safer on a connection other guests cannot
        read. With nobody in Full Mode, Limited serves."""
        here = [m for m in self.party.members.values()
                if not m.left and m.id != exclude and now - self._seen(m) < LIVE_WINDOW]
        return next((m for m in here if m.mode == FULL), here[0] if here else None)

    def _set_host(self, member_id):
        self.party.host_id = member_id

    # ---- timers --------------------------------------------------------------------------------
    def tick(self):
        """Apply every due timer. Returns True when the party changed (the version moved)."""
        before = self.party.version
        self._run_timers()
        return self.party.version != before

    def _run_timers(self):
        party, now = self.party, self.clock()
        if party.ended:
            return
        s = party.session
        emptied = self._table_emptied(s)
        if emptied is not None and now - emptied >= TABLE_ABANDON:
            self._close(s, 'abandoned', 'Everyone left the game.')
            for member_id in s.participants:      # they are gone, not just home: no fresh presence,
                party.released_at.pop(member_id, None)    # so an away host is succeeded below
            self.abandoned.append(s)
        host = party.members.get(party.host_id)
        # A Host in the game keeps the role while their page reaches the party (every game page
        # follows it); a page silent past grace is a phone that has gone, in a game or not.
        if host is not None and now - self._seen(host) >= LIVE_WINDOW + HOST_GRACE:
            nxt = self._successor(now, exclude=host.id)
            self._set_host(nxt.id if nxt else None)           # None = vacant until someone is here
            self._commit()
        s = party.session
        if s is not None and s.state == LAUNCHING and now - s.state_since >= s.launch_timeout:
            self._close(s, 'launch_failed', 'The game did not start in time.')
        if s is not None and s.state == ENDING and now - s.state_since >= s.end_timeout:
            s.game_confirmed_end = False
            switching = party.pending is not None
            party.pending = None                  # a switch never starts over a game that
            self._close(s, 'ended_by_host',       # did not confirm its end (AVR-223: say so)
                        'The last game did not stop, so the next one did not start.' if switching
                        else 'The game did not confirm the end in time.')
        if party.pending is not None and s is not None and s.state == ENDED \
                and now - s.state_since >= END_TIMEOUT:
            party.pending = None                  # nobody opened the next game: drop the switch
            self._home_unless_live()
            self._commit()
        shown = {m.id: self.presence(m, now) for m in party.members.values()}
        if shown != self._shown:                              # here -> away by time alone is a
            self._commit()                                    # change other phones must see
        anyone_here = any(self._here(m, now) for m in party.members.values() if not m.left)
        if anyone_here or self._live_session():
            party.idle_since = None
        elif party.idle_since is None:
            party.idle_since = now
        if party.idle_since is not None and now - party.idle_since >= PARTY_IDLE:
            party.ended = True
            self._commit()

    def _table_emptied(self, s):
        """When the last occupied seat of an ACTIVE round emptied (PARTY-LIFECYCLE TABLE_ABANDON): the
        moment its last player turned away, i.e. LIVE_WINDOW after that player's page last reached
        the party (every game page follows the party, so a page that is open keeps its player here).
        Counted from that moment, not from a tick (R4). None while any player is still here, or for
        a round that is not active. Members who left the party do not hold a seat."""
        if s is None or s.state != ACTIVE:
            return None
        members = self.party.members
        seats = [members[mid] for mid, p in s.participants.items() if p.role == 'player' and mid in members]
        seats = [m for m in seats if not m.left] or [m for m in seats]
        if not seats:
            return None
        last = max(m.last_seen for m in seats)
        emptied = max(last, s.state_since) + LIVE_WINDOW
        return emptied if self.clock() >= emptied else None

    def _timed(self):
        self._run_timers()
        if self.party.ended:                                  # the next visitor starts afresh
            self.party = Party(self.clock(), self.clock)
            self._shown = {}

    # ---- membership ----------------------------------------------------------------------------
    def join(self, device_id, name, avatar=None, mode=FULL, explicit=False):
        """Become present. Phones call this on their own as soon as they have a profile (ADR
        0011: no Join ceremony); it is idempotent for a device that is already in. `mode` is the
        service's word for how this device reaches the party; it is set when the member is
        created and kept.

        A device that deliberately left (AVR-580, `leave`) is left-by-choice: an automatic join,
        from any tab, page or wake, is refused (`left_party`) until the person opts back in with
        `reconnect` (`explicit=True`). The opt-out is held here, not in the browser, so another
        tab or a stale page cannot undo it."""
        if mode not in MODES:
            raise ValueError(f'unknown mode {mode!r}')
        self._timed()
        clean = clean_name(name)
        now = self.clock()
        m = self._member_of(device_id)
        if m is not None and m.left and not explicit:
            raise Refused('left_party', 'You left the party. Reconnect to come back.')
        if m is None:
            m = Member(device_id, self._unique(clean, None), now, clean_avatar(avatar), mode)
            self.party.members[m.id] = m
        else:
            if self.heartbeats is not None:
                self.heartbeats.rejoin(m.id)
            if m.left:
                m.left = False
                m.exit_id = None
                m.name = self._unique(clean, m)
                live = self._live_session()
                if live is not None and live.state == SETUP:
                    live.choices.pop(m.id, None)     # back from Leave: choose Play or Watch again
            if avatar is not None:
                m.avatar = clean_avatar(avatar)
            m.last_seen = now
        if self.party.host_id is None:
            self._set_host(m.id)
        self._late_admit(m)
        self._commit()
        return m

    def touch(self, device_id):
        """A heartbeat from Party Home, a game page or a ticket fetch. Observers are ignored:
        looking at the party never joins it."""
        self._timed()
        m = self._member_of(device_id)
        if m is None or m.left:
            return None
        was_here = self._here(m, self.clock())
        m.last_seen = self.clock()
        if self.heartbeats is not None:
            self.heartbeats.beat(m.id, m.last_seen)
        if self.party.host_id is None:
            self._set_host(m.id)
            self._commit()
        elif not was_here:
            self._commit()                                    # away -> here is visible to others
        return m

    def rename(self, device_id, name, avatar=None):
        self._timed()
        m = self._require_member(device_id)
        m.name = self._unique(clean_name(name), m)
        if avatar is not None:
            m.avatar = clean_avatar(avatar)
        m.last_seen = self.clock()
        self._commit()
        return m

    def reconnect(self, device_id, name, avatar=None, mode=FULL):
        """The person's own opt back in after Leave (AVR-580): the only way out of left-by-choice.
        It restores membership only. A returning former Host does not get the role back unless
        nobody holds it (vacant); the party's location is whatever it is now."""
        return self.join(device_id, name, avatar, mode, explicit=True)

    def leave(self, device_id):
        """Explicit Leave: intentional departure from the membership (AVR-580), nothing else. It
        never moves the party: no End, no Home, no navigation, and a live session is untouched
        (the member's place in it stays; the game decides what an absent seat does). Idempotent: a
        second Leave, from another tab or a retry, changes nothing. A Host who leaves hands the
        role to the next member who is here at once and keeps no authority."""
        self._timed()
        m = self._member_of(device_id)
        if m is None:
            raise Refused('not_member', 'Join the party first.')
        if m.left:
            return
        m.left = True
        m.exit_id = None
        self.party.suggestions.left(m.id)
        if m.id == self.party.host_id:
            nxt = self._successor(self.clock(), exclude=m.id)
            self._set_host(nxt.id if nxt else self._no_successor(m))
        self._commit()

    def request_exit(self, device_id):
        """A guest's request to leave from a game page of another origin (AVR-580 guest exit). It only
        asks: membership, seats, roles and the party's location are untouched. For EXIT_INTENT
        seconds this device's pages go to Party Home (destination(), the bridge's existing
        `navigate`), where the person confirms Leave or chooses Stay on a top-level Party page the
        game cannot draw over. The open request (`exit_id`) lasts until Stay, Leave or Reconnect, so
        a confirmation on screen is never taken away by the expiry; the expiry only stops moving
        pages. A repeat keeps the same request and renews its time. Refused for the Host, whose Leave
        names the successor on Party Home, and outside a round (Leave is on Party Home then)."""
        self._timed()
        m = self._member_of(device_id)
        if m is None:
            raise Refused('not_member', 'Join the party first.')
        if m.left:
            raise Refused('left_party', 'You left the party. Reconnect to come back.')
        if m.id == self.party.host_id:
            raise Refused('host_uses_party_home', 'As the Host, leave from Party Home, where it says who hosts next.')
        if self.location()['at'] not in ('game', 'results'):
            raise Refused('not_in_round', 'Leave from Party Home.')
        now = self.clock()
        live = m.exit_id is not None and now < m.exit_until
        if m.exit_id is None:
            m.exit_id = new_id('exit')
        m.exit_until = now + EXIT_INTENT
        if not live:
            self._commit()                  # wakes this device's pages; a renewal moves nothing new

    def visit_home(self, device_id):
        """PROPOSAL home_in_round (AVR-703): this member looks at Party Home during a round, from the
        floating Party control. It moves only this device's pages (destination(), the bridge's
        existing `navigate`, as an exit request does); Party Home then shows the round as "Game on"
        with Back to game as its one action and no End. Seats, roles and the party's location are
        untouched; the game decides what a seat whose page is away does, as for any phone that
        locks. Refused while the proposal is off, and outside a round."""
        self._timed()
        if 'home_in_round' not in self.proposals:
            raise Refused('not_offered', 'Party Home opens when the round is over.')
        m = self._member_of(device_id)
        if m is None:
            raise Refused('not_member', 'Join the party first.')
        if m.left:
            raise Refused('left_party', 'You left the party. Reconnect to come back.')
        if self.location()['at'] not in ('game', 'results'):
            raise Refused('not_in_round', 'You are on Party Home already.')
        if not m.visiting:
            m.visiting = True
            self._commit()

    def back_to_game(self, device_id):
        """Back to game (AVR-703): this device's pages follow the round again. Idempotent."""
        self._timed()
        m = self._member_of(device_id)
        if m is None:
            raise Refused('not_member', 'Join the party first.')
        if m.visiting:
            m.visiting = False
            self._commit()

    def stay(self, device_id):
        """Stay in the Party: close this device's exit request, so its pages follow the party again.
        Idempotent: nothing open changes nothing."""
        self._timed()
        m = self._member_of(device_id)
        if m is None:
            raise Refused('not_member', 'Join the party first.')
        if m.exit_id is None:
            return
        m.exit_id = None
        self._commit()

    def _no_successor(self, leaver):
        """OWNER DECISION (AVR-580, decided 2026-10-18: keep vacant): what a Host's Leave does when nobody else is here to
        take over. Nothing destructive happens (the owner chose this): the role is vacant, the
        round (if any) goes on untouched, and the next member to arrive or be seen claims it
        (touch/join). A round is not ended, and the Leave is not refused. Returns the new host id."""
        return None

    def leave_impact(self, device_id):
        """What this member's Leave would do, for the confirmation: {'host', 'successor', 'round'}.
        `successor` is the display name who would host, or None; `round` is whether a game is
        being set up or is on. Pure: it changes nothing."""
        m = self._member_of(device_id)
        if m is None or m.left:
            return None
        is_host = m.id == self.party.host_id
        nxt = self._successor(self.clock(), exclude=m.id) if is_host else None
        return {'host': is_host, 'successor': nxt.name if nxt else None,
                'round': self._live_session() is not None}

    def transfer_host(self, device_id, to_member_id, if_version):
        self._timed()
        self._require_host(device_id, if_version)
        target = self.party.members.get(to_member_id)
        if target is None or target.left or not self._here(target, self.clock()):
            raise Refused('bad_target', 'You can only hand over to someone who is here.')
        self._set_host(target.id)
        self._commit()

    def quit_and_spectate(self, device_id, if_version):
        """Host: give up hosting and watch, at a boundary the party already has (AVR-132). Only
        while a round is being set up (the host's own choice becomes Watch) or on a finished
        round's results (the host watches the next round; Play again or a new game). The next host
        is chosen as for a host who leaves (_successor) and takes over at once; the former host stays
        a member, and nothing else moves: not the location, the session or anyone else's choice.

        Refused mid-round (`round_on`: roles never change under a running game), at home
        (`no_game`), with nobody here to take over (`no_successor`), and like any host action for
        someone who is not the host now or who acts on an old view. Coming back later (a reload,
        a rejoin) never makes them host again; only a hand-over or succession does."""
        self._timed()
        m = self._require_host(device_id, if_version)
        at, live = self.location()['at'], self._live_session()
        if live is not None and live.state != SETUP:          # starting, on or ending
            raise Refused('round_on', 'You can watch from the next round. Roles never change '
                                      'during a round.')
        if at not in ('setup', 'results'):
            raise Refused('no_game', 'There is no round to watch.')
        s = self.party.session
        nxt = self._successor(self.clock(), exclude=m.id)
        if nxt is None:
            raise Refused('no_successor', 'Nobody else is here to take over hosting.')
        if at == 'setup':
            s.choices[m.id] = 'spectator'
        else:
            m.watch_next = True
        self._set_host(nxt.id)
        self._commit()
        return nxt

    # ---- next-game suggestions (AVR-88) -------------------------------------------------------------
    def _suggesting(self, device_id):
        """The member asking, from their credential alone. The request is a party request, so they are
        connected at this moment (the same rule as any other: touch())."""
        self._timed()
        if 'next_suggestions' not in self.proposals:
            raise Refused('not_offered', 'Suggestions are not on here.')
        m = self._require_member(device_id)
        self.touch(device_id)
        return m

    def _suggested(self, change, *args):
        try:
            changed = change(*args)
        except suggestions.Refused as e:
            raise Refused(e.code, str(e)) from None
        if changed:
            self._commit()

    def suggest_game(self, device_id, game_id):
        """A member's one suggestion for the next game: any title this Party has (`games`, so never one
        the Owner took away), at any time, a round included. It moves nothing."""
        m = self._suggesting(device_id)
        game = self._game(game_id if isinstance(game_id, str) else None)
        self._suggested(self.party.suggestions.suggest, m.id, game['id'], self.games)

    def withdraw_suggestion(self, device_id):
        m = self._suggesting(device_id)
        self._suggested(self.party.suggestions.withdraw, m.id)

    def approve_suggestion(self, device_id, suggestion_id, yes):
        m = self._suggesting(device_id)
        if not isinstance(yes, bool):
            raise Refused('bad_choice', 'Approve it or not.')
        self._suggested(self.party.suggestions.approve, m.id, suggestion_id, yes, self.games)

    def _unique(self, clean, me):
        taken = {_name_key(o.name) for o in self.party.members.values() if o is not me and not o.left}
        final, n = clean, 2
        while _name_key(final) in taken:
            final = f'{clean[:NAME_MAX - len(str(n)) - 1]} {n}'
            n += 1
        return final

    # ---- the game session ------------------------------------------------------------------------
    def launch(self, device_id, game_id, if_version):
        """Host starts a game. The party decides the roster now: members who are here become
        players in join order up to the game's maximum; the rest are spectators. The game seats
        its players. Returns the new session, still 'launching' until the game accepts it."""
        self._timed()
        host = self._require_host(device_id, if_version)
        if self._live_session():
            raise Refused('busy', 'A game is already on. End it first.')
        return self._open_session(host, self._game(game_id))

    def _game(self, game_id):
        game = self.games.get(game_id)
        if game is None:
            raise Refused('unknown_game', 'That game is not available here.')
        return game

    def _open_session(self, host, game):
        now = self.clock()
        self.party.suggestions.selected()        # the Host chose: the advice for this choice is spent
        s = GameSession(game, host.id, now)
        self.party.session = s
        if s.pregame:
            # the party goes to the game's page for its setup; nothing runs at the game yet
            s.state, s.state_since = SETUP, now
            for m in self.party.members.values():
                if m.watch_next and not m.left:
                    s.choices[m.id] = 'spectator'    # their own choice still, and still theirs to change
                m.watch_next = False
            self._navigate('game', s)
            self._commit()
            return s
        here = [m for m in self.party.members.values() if not m.left and self._here(m, now)]
        watching = [m for m in here if m.watch_next]
        for m in here:
            m.watch_next = False                 # it was for this round only
        playing = [m for m in here if m not in watching]
        for i, m in enumerate(playing):
            p = Participant(m.id, 'player' if i < game['max_players'] else 'spectator')
            s.participants[m.id] = p
        for m in watching:
            s.participants[m.id] = Participant(m.id, 'spectator')
        self._commit()
        return s

    # ---- pregame (AVR-129) ------------------------------------------------------------------------
    def _eligible(self, now):
        """Who must choose before the round can start: every member who is here now."""
        return [m for m in self.party.members.values() if not m.left and self._here(m, now)]

    def setup_status(self, s, now=None):
        """(players, spectators, waiting, blocker) for a session in setup. `waiting` are members
        who are here and have not chosen; `blocker` is why the host cannot start yet, or None."""
        now = self.clock() if now is None else now
        eligible = self._eligible(now)
        players = [m for m in eligible if s.choices.get(m.id) == 'player']
        spectators = [m for m in eligible if s.choices.get(m.id) == 'spectator']
        waiting = [m for m in eligible if m.id not in s.choices]
        blocker = None
        if waiting:
            names = ', '.join(m.name for m in waiting[:3]) + (' …' if len(waiting) > 3 else '')
            blocker = f'Waiting for {names} to choose Play or Watch.'
        elif len(players) < s.min_players:
            blocker = f'{s.min_players} players needed; {len(players)} chose to play.'
        elif len(players) > s.max_players:
            blocker = f'At most {s.max_players} can play; {len(players)} chose to play.'
        return players, spectators, waiting, blocker

    def choose(self, device_id, choice):
        """A member's own choice for the round being set up: 'player' or 'spectator'. Any member,
        any number of times, until the host starts. Roles never change during a round."""
        self._timed()
        m = self._require_member(device_id)
        if choice not in CHOICES:
            raise Refused('bad_choice', 'Choose Play or Watch.')
        s = self._live_session()
        if s is None:
            raise Refused('no_game', 'No game is being set up.')
        if s.state != SETUP:
            raise Refused('round_on', 'Roles change between rounds. You can choose again when '
                                      'the host sets up the next round.')
        m.last_seen = self.clock()
        if s.choices.get(m.id) != choice:
            s.choices[m.id] = choice
            self._commit()
        return s

    def start_round(self, device_id, if_version):
        """The host starts the round set up: the choices become the roster (players in join order,
        then spectators). Refused until every member who is here has chosen and the game's minimum
        (and maximum) holds. Returns the session, now 'launching'."""
        self._timed()
        self._require_host(device_id, if_version)
        s = self._live_session()
        if s is None or s.state != SETUP:
            raise Refused('no_setup', 'No round is being set up.')
        players, spectators, waiting, blocker = self.setup_status(s)
        if blocker:
            raise Refused('unresolved' if waiting else 'player_count', blocker)
        for m in players:
            s.participants[m.id] = Participant(m.id, 'player')
        for m in spectators:
            s.participants[m.id] = Participant(m.id, 'spectator')
        s.state, s.state_since = LAUNCHING, self.clock()
        self._commit()
        return s

    def launch_accepted(self, session_id):
        """The game confirmed the launch. Stale or unknown sessions are ignored (False)."""
        self._timed()
        s = self.party.session
        if s is None or s.id != session_id or s.state != LAUNCHING:
            return False
        s.state, s.state_since = ACTIVE, self.clock()
        if self.party.nav['session'] != s.id:  # a pregame session: the party is already there
            self._navigate('game', s)
        self._commit()
        return True

    def launch_failed(self, session_id, detail):
        self._timed()
        s = self.party.session
        if s is None or s.id != session_id or s.state != LAUNCHING:
            return False
        self._close(s, 'launch_failed', detail)
        return True

    def begin_end(self, device_id, if_version):
        """Host ends the game for everyone. Tickets for the session stop at once; the service
        then asks the game to reset and reports back with end_confirmed()."""
        self._timed()
        self._require_host(device_id, if_version)
        s = self._live_session()
        if s is None or s.state == ENDING:
            raise Refused('no_game', 'No game is on.')
        if s.state == SETUP:                  # nothing runs at the game: close it here
            self._close(s, 'ended_by_host', 'The host cancelled the round.')
            return s
        if s.state == LAUNCHING:
            self._close(s, 'launch_failed', 'Cancelled by the host.')
            return s
        s.state, s.state_since = ENDING, self.clock()
        self._home_unless_live()
        self._commit()
        return s

    def begin_lobby(self, device_id, if_version):
        """Host: everyone back to Party Home, wherever the party is. The Party's own way out of a
        game: it asks nothing of the game's page, so it works when that page is broken, was
        reloaded and has no seat, or the game's process is gone.

        Returns (session, what is left for the service to do at the game):
          'release'  the party was on a finished round's results: the round is over and its result
                     is kept; the game's held results screen is released.
          'end'      a round was on: it is ended as the host's End does. Tickets stop at once and
                     `nav` goes home before the game is asked, so a game that never answers holds
                     nobody.
          None       nothing: a round being set up or starting was closed here, or a switch was
                     under way (it is called off; the switch itself is ending the old game).
        Refused like any host action for someone who is not the host now (succession included) or
        who acts on an old view; `no_game` when the party is home."""
        self._timed()
        self._require_host(device_id, if_version)
        if self.location()['at'] == 'results':
            return self.go_home(device_id, if_version), 'release'
        s = self._live_session()
        if s is not None and s.state == ENDING and self.party.pending is not None:
            self.party.pending = None             # no next game: the old one ends, and that is all
            self._home_unless_live()
            self._commit()
            return s, None
        s = self.begin_end(device_id, if_version)
        return s, 'end' if s.state == ENDING else None

    def begin_switch(self, device_id, game_id, if_version):
        """Host moves the party from the game that is on to another one (or a fresh round of the
        same). Starts ending the current session and returns it; the service ends it at the game,
        then calls launch_pending(). Until then the old session is still live (ending), so nothing
        else can start, and `nav` stays where it is: followers go straight to the next game."""
        self._timed()
        self._require_host(device_id, if_version)
        game = self._game(game_id)
        s = self._live_session()
        if s is None:
            raise Refused('no_game', 'No game is on. Start one instead.')
        if s.state not in (ACTIVE, SETUP) or self.party.pending is not None:
            raise Refused('busy', 'The party is already changing games. Wait a moment.')
        self.party.pending = game['id']
        if s.state == SETUP:                  # nothing runs at the game: it is ended already
            s.game_confirmed_end = True
            self._close(s, 'ended_by_host')
            return s
        s.state, s.state_since = ENDING, self.clock()
        self._commit()
        return s

    def launch_pending(self):
        """After a switch's old session closed: open the next game's session (launching) for the
        current host, or return None when the switch stops here. It stops when the old game did
        not confirm its end (it may still be running), or when nobody is host any more; the party
        then goes home and says why."""
        self._timed()
        game_id, self.party.pending = self.party.pending, None
        old = self.party.session
        if game_id is None or self._live_session() is not None:
            return None
        host = self.party.members.get(self.party.host_id)
        if not old.game_confirmed_end or host is None or host.left:
            old.detail = ('The last game did not stop, so the next one did not start.'
                          if not old.game_confirmed_end
                          else 'Nobody is hosting, so the next game did not start.')
            self._home_unless_live()
            self._commit()
            return None
        s = self._open_session(host, self.games[game_id])
        s.replaced = old.id                   # a failed start now sends everyone home
        if self.party.nav['session'] != s.id:
            # AVR-223: followers were at the old game; `nav` moves straight to the next session
            # (location `setup` while it launches) instead of bouncing through Party Home
            self._navigate('game', s)
            self._commit()
        return s

    def end_confirmed(self, session_id, confirmed):
        self._timed()
        s = self.party.session
        if s is None or s.id != session_id or s.state != ENDING:
            return False
        s.game_confirmed_end = bool(confirmed)
        self._close(s, 'ended_by_host')
        return True

    def game_reported_end(self, session_id, outcome, result=None):
        """The game says its session is over ('completed' or 'abandoned'). The caller has already
        authenticated the report as coming from that game's server. Anything but the live, active
        session is refused, so an old report can never end (or resurrect) a newer session.

        `result` is the structured result the report carried, if any (ADR 0015). The end and the
        result are judged separately: an authentic report ends the session whatever its result
        looks like, and a result that is not acceptable is dropped (`s.result_refused` says why),
        never repaired. A session ends once, so it has at most one result."""
        self._timed()
        if outcome not in ('completed', 'abandoned'):
            raise Refused('bad_outcome', 'Unknown outcome.')
        s = self.party.session
        if s is None or s.id != session_id or s.state not in (ACTIVE, ENDING):
            raise Refused('stale_session', 'That game session is not running.')
        if s.state == ENDING:                     # the host's end already won; the game agrees
            s.game_confirmed_end = True
            self._close(s, 'ended_by_host')
        else:
            self._close(s, outcome)
        if result is not None:
            self._accept_result(s, result)
        return s

    def _accept_result(self, s, reported):
        """THE boundary for game results (ADR 0015): the only place a result becomes the party's.
        It runs once per session, after the session closed, on a report already authenticated and
        bound to this session. An accepted result is kept on the session as the party's own
        record: the game's checked result plus what only the party knows (which member each
        participant was). History, stats and retention (AVR-71) start from this record; nothing
        is persisted here."""
        if s.outcome != 'completed':
            s.result_refused = 'not_completed'     # abandoned, or the host's end won the race
            return
        players = [p.id for p in s.participants.values() if p.role == 'player']
        try:
            checked = game_result.check(reported, s.game_id, players)
        except game_result.Refused as e:
            s.result_refused = str(e)
            return
        member_of = {p.id: p.member_id for p in s.participants.values()}
        record = {'schema': checked['schema'], 'session': s.id, 'game': checked['game'],
                  'outcome': s.outcome, 'mode': checked['mode'],
                  'standings': [dict(entry, member=member_of[entry['participant']])
                                for entry in checked['standings']]}
        if 'data' in checked:
            record['data_schema'], record['data'] = checked['data_schema'], checked['data']
        s.result = record

    def state_answer(self, session_id, outcome, at=None):
        """PROTOTYPE (AVR-673 phase 1): count one state-probe outcome (state_probe.HOLDS, NOT_HOLDS,
        SILENT or IGNORED) for the active session. Returns True when the flag changed. Never closes
        a round: a game flagged as not answering stays ACTIVE, and the Host's End is the recovery."""
        self._timed()
        s = self.party.session
        if s is None or s.id != session_id or s.state != ACTIVE or not s.state_probe or outcome == 'ignored':
            return False
        now = self.clock() if at is None else at
        before = s.game_answering
        if outcome == 'holds':
            s.state_misses = {}
            s.game_answering = True
        else:
            fails, span = ((STATE_NOT_HOLDS_FAILS, STATE_NOT_HOLDS_SPAN) if outcome == 'not_holds'
                           else (STATE_SILENT_FAILS, STATE_SILENT_SPAN))
            times = s.state_misses.setdefault(outcome, [])
            times.append(now)
            if len(times) >= fails and times[-1] - times[0] >= span:
                s.game_answering = False
        if s.game_answering != before:
            self._commit()
            return True
        return False

    def game_unreachable(self, session_id, at=None, window=GAME_LOST_SPAN):
        """A check found the active session's game server not answering. One miss means nothing (a
        restart, a busy Pi). GAME_LOST_FAILS misses inside a sliding window of GAME_LOST_SPAN
        seconds, with no success between, close the session (see game_lost); a miss older than the
        window no longer counts. `at` is when the check STARTED (a check that waited out a slow
        connect is stamped before the wait, not after it) and `window` is at least GAME_LOST_SPAN:
        the service widens it with the connect timeout so that three slow checks can still fit.
        Does nothing unless the `close_lost_game` switch is on. Returns True when it closed."""
        self._timed()
        s = self.party.session
        if not self.close_lost_game or s is None or s.id != session_id or s.state != ACTIVE:
            return False
        now = self.clock() if at is None else at
        sid, times = self._misses
        times = [t for t in (times if sid == s.id else []) if now - t < window] + [now]
        self._misses = (s.id, times)
        if len(times) >= GAME_LOST_FAILS:
            return self.game_lost(session_id)
        return False

    def game_reachable(self, session_id):
        """The game answered: the misses are forgotten."""
        if self._misses[0] == session_id:
            self._misses = (None, [])

    def game_lost(self, session_id):
        """The party's active session has no game any more. It ends as `abandoned` (the outcome a
        game that gave up reports, and the one every phone already handles: nav goes home, tickets
        stop, the seats are released) and carries reason `game_lost` so a phone can say so."""
        s = self.party.session
        if s is None or s.id != session_id or s.state != ACTIVE:
            return False
        s.reason = 'game_lost'
        self._close(s, 'abandoned', 'The game stopped.')
        self._misses = (None, [])
        return True

    def _close(self, s, outcome, detail=None):
        now = self.clock()
        if s.state in (ACTIVE, ENDING):          # a round that was on (not a cancelled setup or start)
            self.party.suggestions.round_ended(s.game_id, {m.id: m.name for m in self.party.members.values()}, self.games)
        s.state, s.state_since, s.outcome = ENDED, now, outcome
        if detail:
            s.detail = detail
        for member_id in s.participants:
            self.party.released_at[member_id] = now
        moved = outcome in ('ended_by_host', 'abandoned') or (outcome == 'launch_failed'
                                                              and (s.replaced or s.pregame))
        if moved and self.party.pending is None:
            self._home_unless_live()          # the host's end, or a failed switch: everyone home
        self._commit()

    def go_home(self, device_id, if_version):
        """Host: from a round's results back to Party Home, for everyone (ADR 0011). Returns the
        finished session, so the service can release the game's held results screen."""
        self._timed()
        self._require_host(device_id, if_version)
        if self.location()['at'] != 'results':
            raise Refused('not_results', 'The party is not on a results screen.')
        s = self.party.session
        self._navigate('home')
        self._commit()
        return s

    def location(self):
        """Where the whole party is: {'at': 'home'|'setup'|'game'|'results', 'game', 'session'}.
        It follows `nav` (committed moves only): a round being set up or starting is `setup`; a
        round on (or ending in a switch) is `game`; a round the game itself finished is
        `results` until the host moves on. An abandoned round (the game or its runtime gave up)
        has no results screen to hold: the party is home (AVR-223)."""
        n, s = self.party.nav, self.party.session
        if n['to'] != 'game' or s is None or s.id != n['session']:
            return {'at': 'home', 'game': None, 'session': None}
        at = {SETUP: 'setup', LAUNCHING: 'setup', ACTIVE: 'game', ENDING: 'game'}.get(s.state)
        if at is None:
            at = 'results' if s.outcome == 'completed' else 'home'
        if at == 'home':
            return {'at': 'home', 'game': None, 'session': None}
        return {'at': at, 'game': s.game_id, 'session': s.id}

    # ---- navigation (AVR-128) --------------------------------------------------------------------
    def _navigate(self, to, session=None):
        n = self.party.nav
        self.party.nav = {'seq': n['seq'] + 1, 'to': to,
                          'game': session.game_id if session else None,
                          'session': session.id if session else None,
                          'from': n['game'] if to == 'home' else None}

    def _home_unless_live(self):
        """Send `nav` home when it points at a game session that is no longer on."""
        n, s = self.party.nav, self._live_session()
        on = s is not None and s.id == n['session'] and s.state in (SETUP, LAUNCHING, ACTIVE)
        if n['to'] == 'game' and not on:
            self._navigate('home')

    def participant_for(self, device_id, game_id=None):
        """The caller's place in the active session (for a ticket), admitting a member who joined
        after the launch as a spectator. Returns (session, participant). A page that names its game
        gets nothing for another one: a direct or stale URL never joins, or starts, a party game."""
        self._timed()
        m = self._require_member(device_id)
        s = self._live_session()
        if s is not None and game_id is not None and game_id == s.game_id \
                and s.state in (SETUP, LAUNCHING):
            # the game's page waits for the host's start instead of joining a room on its own
            raise Refused('setup', 'The round is being set up.')
        if s is None or s.state != ACTIVE:
            raise Refused('no_game', 'No game is on.')
        if game_id is not None and game_id != s.game_id:
            raise Refused('no_game', 'The party is playing another game.')
        m.last_seen = self.clock()
        p = s.participants.get(m.id)
        if p is None:
            p = self._late_admit(m)
            self._commit()
        return s, p

    def is_host(self, session_id, participant_id):
        """Whether that participant of the active session is the party's host at this moment:
        True or False, or None when that session is not the one running (or has no such
        participant). For a game that is about to act on a ticket's host claim."""
        self._timed()
        s = self._live_session()
        if s is None or s.state != ACTIVE or s.id != session_id:
            return None
        p = next((p for p in s.participants.values() if p.id == participant_id), None)
        if p is None:
            return None
        return self.party.host_id is not None and p.member_id == self.party.host_id

    def _late_admit(self, m):
        """Party admission after launch. v0 admits late members as spectators only; a game that
        wants more says so in its contract (late_join) and a later version honours it."""
        s = self._live_session()
        if s is None or s.state != ACTIVE or m.id in s.participants:
            return s.participants.get(m.id) if s else None
        p = Participant(m.id, 'spectator')
        s.participants[m.id] = p
        return p

    # ---- views ---------------------------------------------------------------------------------------
    def view(self, device_id):
        """What one phone may see. No device ids, no participant ids of others, no tickets."""
        self._timed()
        party, now = self.party, self.clock()
        me = self._member_of(device_id) if device_id else None
        departed = me is not None and me.left
        if departed:
            me = None
        members = [{'id': m.id, 'name': m.name, 'avatar': m.avatar, 'mode': m.mode,
                    'presence': self.presence(m, now), 'host': m.id == party.host_id}
                   for m in party.members.values() if not m.left]
        s = party.session
        session = None
        if s is not None:
            mine = s.participants.get(me.id) if me else None
            session = {'id': s.id, 'game': s.game_id, 'state': s.state, 'outcome': s.outcome,
                       'detail': s.detail,
                       'players': sum(1 for p in s.participants.values() if p.role == 'player'),
                       'my_role': mine.role if mine else None}
            if self.close_lost_game:         # an additive key, present only with the switch on (AVR-33)
                session['reason'] = s.reason
            if s.state_probe:                # additive, only for a game that declared the probe (AVR-673)
                session['game_answering'] = s.game_answering
            # Party Home's minimal platform result (AVR-238). The authenticated record and
            # game-owned data stay private; the closed bridge projection does not forward this.
            if me and not me.left and s.result is not None:
                session['result_summary'] = {
                    'game': s.game_id, 'mode': s.result['mode'],
                    'players': [
                        {'name': party.members[e['member']].name if e['member'] in party.members else 'Player',
                         'standing': e['standing'], **({'rank': e['rank']} if 'rank' in e else {})}
                        for e in s.result['standings']]}
            if s.state == SETUP:
                players, spectators, waiting, blocker = self.setup_status(s, now)
                session['setup'] = {
                    'min': s.min_players, 'max': s.max_players,
                    'choices': {mid: c for mid, c in s.choices.items()
                                if mid in party.members and not party.members[mid].left},
                    'players': len(players), 'spectators': len(spectators),
                    'waiting': [m.id for m in waiting],
                    'blocker': blocker,
                    'mine': s.choices.get(me.id) if me else None}
        return {'party': party.id, 'version': party.version,
                'state': s.state if s is not None and s.state != ENDED else 'lobby',
                'members': members, 'host': party.host_id,
                'me': ({'id': me.id, 'name': me.name, 'host': me.id == party.host_id,
                        'mode': me.mode, 'watch_next': me.watch_next,
                        'leave': self.leave_impact(device_id),
                        # this device's own exit request, never shown to others; `live`: it moves pages
                        'exit': ({'id': me.exit_id, 'live': now < me.exit_until} if me.exit_id else None),
                        # additive, only with the proposal on (AVR-703): this device is looking at Home
                        **({'home_visit': me.visiting} if 'home_in_round' in self.proposals else {})}
                       if me else None),
                **({'proposals': sorted(self.proposals)} if self.proposals else {}),
                # additive, only with the proposal on and only for a member (AVR-88)
                **({'suggestions': party.suggestions.view(self.games)}
                   if me and 'next_suggestions' in self.proposals else {}),
                'departed': departed,     # this device left on purpose: no automatic join (AVR-580)
                'session': session,
                'nav': dict(party.nav),
                'location': self.location(),
                'switching_to': party.pending,
                # the party's games, for every phone: Party Home must know which titles the host
                # starts for everyone. Authority is me.host, re-checked on every host action.
                'games': sorted(self.games)}
