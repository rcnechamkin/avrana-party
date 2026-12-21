"""Next-game suggestions (AVR-88, docs/design/NEXT-GAME-SUGGESTIONS.md): what the Party would like to
play next, as advice to the Host.

One list per Party, in memory. A member holds at most one suggestion (a title); every other member may
approve it, by name and in public. The order is the number of approvals, then the earlier suggestion.
Nothing here starts, selects, queues or blocks a game: Party Core only shows the list, and the Host may
ignore it.

This module is pure state. It is told member ids that Party Core resolved from a credential, never
anything a phone said about who it is; membership, presence and the list of games are Party Core's.
"""
import secrets

from avrana.party.messages import _Window

MEMBER_RATE = (10, 10.0)    # changes per seconds, per member (a repeat that changes nothing is free)
PARTY_RATE = (30, 10.0)     # changes per seconds, per Party: every change wakes every phone


class Refused(Exception):
    """A suggestion request that is not allowed. `code` is stable for clients."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


class Suggestion:
    """`id` is random and new for every title: an approval names it, so one meant for a title its
    member has since changed is refused and never counted for the new one."""
    __slots__ = ('id', 'member', 'game', 'seq', 'approvals')

    def __init__(self, member, game, seq):
        self.id = 'suggestion-' + secrets.token_hex(8)
        self.member = member
        self.game = game
        self.seq = seq                               # the order suggestions were made in: the tie-break
        self.approvals = {}                          # member id -> True, in the order they approved


class Suggestions:
    """`clock` is Party Core's (monotonic)."""

    def __init__(self, clock):
        self.clock = clock
        self.seq = 0
        self.of = {}                                 # member id -> Suggestion
        self.last = None                             # the list as it was when the last round ended
        self._rates = {}                             # member id -> _Window
        self._party_rate = _Window(*PARTY_RATE)

    # ---- reading --------------------------------------------------------------------------------
    def ranked(self, games):
        """The suggestions of titles this Party has now, most approvals first, the earlier first
        among equals. A title the Owner took away is not shown (it is back if the title is)."""
        return sorted((s for s in self.of.values() if s.game in games),
                      key=lambda s: (-len(s.approvals), s.seq))

    def view(self, games):
        last = None
        if self.last is not None:
            rows = [r for r in self.last['list'] if r['game'] in games]
            last = {'game': self.last['game'], 'list': [dict(r, approvals=list(r['approvals'])) for r in rows]} if rows else None
        return {'list': [{'id': s.id, 'game': s.game, 'by': s.member, 'approvals': list(s.approvals)}
                         for s in self.ranked(games)],
                'last': last}

    # ---- members --------------------------------------------------------------------------------
    def suggest(self, member, game, games):
        """This member's one suggestion becomes `game`. Another title replaces the one before it, with
        its approvals and its place (they were for that title). True when something changed."""
        mine = self.of.get(member)
        if mine is not None and mine.game == game:
            return False
        if any(s.game == game for s in self.ranked(games)):
            raise Refused('already_suggested', 'Someone already suggested that game. Approve it instead.')
        self._spend(member)
        self.seq += 1
        self.of[member] = Suggestion(member, game, self.seq)
        return True

    def withdraw(self, member):
        if member not in self.of:
            return False
        self._spend(member)
        del self.of[member]
        return True

    def approve(self, member, suggestion_id, yes, games):
        """This member's approval of someone else's suggestion, given or taken back: one per member,
        however often it is sent. True when something changed."""
        found = next((s for s in self.ranked(games) if s.id == suggestion_id), None)
        if found is None:
            raise Refused('no_suggestion', 'That suggestion changed. Have another look.')
        if found.member == member:
            raise Refused('own_suggestion', 'That is your own suggestion.')
        if (member in found.approvals) == yes:
            return False
        self._spend(member)
        if yes:
            found.approvals[member] = True
        else:
            del found.approvals[member]
        return True

    def _spend(self, member):
        now = self.clock()
        mine = self._rates.setdefault(member, _Window(*MEMBER_RATE))
        if max(mine.wait(now), self._party_rate.wait(now)) > 0:
            raise Refused('too_fast', 'Slow down a little.')
        mine.add(now)
        self._party_rate.add(now)

    # ---- the Party moving ------------------------------------------------------------------------
    def left(self, member):
        """A member left the Party on purpose: their suggestion and their approvals go with them.
        (A phone that is only away keeps both.)"""
        self.of.pop(member, None)
        for s in self.of.values():
            s.approvals.pop(member, None)

    def round_ended(self, game, names, games):
        """Keep the list as it is now, in names, beside the live one, until the Host selects a game."""
        rows = [{'game': s.game, 'by': names.get(s.member, 'Someone'),
                 'approvals': [names.get(m, 'Someone') for m in s.approvals]} for s in self.ranked(games)]
        self.last = {'game': game, 'list': rows} if rows else None

    def selected(self):
        """The Host selected a game: the advice is spent. Rates stay, so this is no way round them."""
        self.of = {}
        self.last = None
