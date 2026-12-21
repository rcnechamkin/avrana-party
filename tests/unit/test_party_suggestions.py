"""Next-game suggestions (AVR-88, docs/design/NEXT-GAME-SUGGESTIONS.md): the rules in Party Core with an
injected clock, then the routes over real HTTP. Off unless `proposals.next_suggestions` is on."""
import threading
import unittest

from avrana.contracts import party_config
from avrana.party import core, registry, suggestions
from avrana.party.core import Refused
from test_party_core import BLUFF, BOMBER, PREGAME, Clock
from test_party_service import Phone, ServiceCase, TWO_GAMES

EXPO = {'id': 'expo', 'max_players': 5, 'late_join': 'spectator_only'}
ON = ('next_suggestions',)
A, B, C, D = 'device-a', 'device-b', 'device-c', 'device-d'


def party(games=(BLUFF, BOMBER, EXPO), proposals=ON):
    """Ana hosts; Ben, Cleo and Dee are here."""
    clock = Clock()
    pc = core.PartyCore(clock, {g['id']: g for g in games}, proposals=proposals)
    for device, name in ((A, 'Ana'), (B, 'Ben'), (C, 'Cleo'), (D, 'Dee')):
        pc.join(device, name)
    return pc, clock


def mid(pc, device):
    return pc._member_of(device).id


def shown(pc, device=A):
    """[(game, who suggested it, [who approved])], in names, as `device` is told."""
    v = pc.view(device)
    names = {m['id']: m['name'] for m in v['members']}
    return [(s['game'], names[s['by']], [names[a] for a in s['approvals']]) for s in v['suggestions']['list']]


def sid(pc, game):
    return next(s['id'] for s in pc.view(A)['suggestions']['list'] if s['game'] == game)


class Rules(unittest.TestCase):
    def refused(self, code, fn, *args):
        with self.assertRaises(Refused) as e:
            fn(*args)
        self.assertEqual(e.exception.code, code)

    def on(self, pc, game='bluff'):
        s = pc.launch(A, game, pc.party.version)
        pc.launch_accepted(s.id)
        return s

    # ---- the switch, and who is told -------------------------------------------------------------
    def test_off_by_default_every_verb_is_refused_and_the_view_is_as_before(self):
        self.assertIs(party_config.PROPOSAL_DEFAULTS['next_suggestions'], False)
        self.assertIs(party_config.check_proposals({'proposals': {'next_suggestions': True}})[0]['next_suggestions'], True)
        pc, _ = party(proposals=())
        version = pc.party.version
        self.refused('not_offered', pc.suggest_game, B, 'expo')
        self.refused('not_offered', pc.withdraw_suggestion, B)
        self.refused('not_offered', pc.approve_suggestion, B, 'x', True)
        self.assertNotIn('suggestions', pc.view(B))
        self.assertEqual(pc.party.version, version)

    def test_only_a_member_is_told_and_nothing_private_is(self):
        pc, _ = party()
        pc.suggest_game(B, 'expo')
        pc.approve_suggestion(C, sid(pc, 'expo'), True)
        self.assertNotIn('suggestions', pc.view(None))
        self.assertNotIn('suggestions', pc.view('device-stranger'))
        pc.leave(D)
        self.assertNotIn('suggestions', pc.view(D))
        told = repr(pc.view(A)['suggestions'])
        self.assertNotIn('device-', told)
        self.assertNotIn('participant-', told)
        self.assertEqual(set(pc.view(A)['suggestions']['list'][0]), {'id', 'game', 'by', 'approvals'})
        self.assertEqual(pc.view(A)['suggestions'], pc.view(B)['suggestions'])     # the Host has no private account

    # ---- one suggestion each ---------------------------------------------------------------------
    def test_one_suggestion_each_changed_and_taken_back(self):
        pc, _ = party()
        pc.suggest_game(B, 'expo')
        pc.approve_suggestion(C, sid(pc, 'expo'), True)
        pc.suggest_game(B, 'bomber')                          # the approval was for EXPO, not for Ben
        self.assertEqual(shown(pc), [('bomber', 'Ben', [])])
        version = pc.party.version
        pc.suggest_game(B, 'bomber')                          # a repeat changes nothing, and wakes nobody
        self.assertEqual(pc.party.version, version)
        pc.withdraw_suggestion(B)
        self.assertEqual(shown(pc), [])
        version = pc.party.version
        pc.withdraw_suggestion(B)
        self.assertEqual(pc.party.version, version)

    def test_a_title_is_listed_once(self):
        pc, _ = party()
        pc.suggest_game(B, 'expo')
        self.refused('already_suggested', pc.suggest_game, C, 'expo')
        pc.suggest_game(C, 'bluff')
        self.refused('already_suggested', pc.suggest_game, C, 'expo')
        self.assertEqual(shown(pc), [('expo', 'Ben', []), ('bluff', 'Cleo', [])])    # the refusal cost Cleo nothing

    def test_only_a_title_the_party_has(self):
        pc, _ = party()
        for bad in ('checkers', '', None, 7, ['expo'], {'id': 'expo'}):
            self.refused('unknown_game', pc.suggest_game, B, bad)
        self.assertEqual(shown(pc), [])

    # ---- approvals -------------------------------------------------------------------------------
    def test_one_approval_each_however_often_it_is_sent_and_taken_back(self):
        pc, _ = party()
        pc.suggest_game(B, 'expo')
        for _ in range(3):
            pc.approve_suggestion(C, sid(pc, 'expo'), True)
        self.assertEqual(shown(pc), [('expo', 'Ben', ['Cleo'])])
        version = pc.party.version
        pc.approve_suggestion(C, sid(pc, 'expo'), True)
        self.assertEqual(pc.party.version, version)
        pc.approve_suggestion(C, sid(pc, 'expo'), False)
        pc.approve_suggestion(C, sid(pc, 'expo'), False)
        self.assertEqual(shown(pc), [('expo', 'Ben', [])])

    def test_nobody_approves_their_own(self):
        pc, _ = party()
        pc.suggest_game(B, 'expo')
        self.refused('own_suggestion', pc.approve_suggestion, B, sid(pc, 'expo'), True)

    def test_an_approval_for_a_title_that_changed_meanwhile_is_never_counted_for_the_new_one(self):
        pc, _ = party()
        pc.suggest_game(B, 'expo')
        old = sid(pc, 'expo')
        pc.suggest_game(B, 'bomber')
        self.refused('no_suggestion', pc.approve_suggestion, C, old, True)
        pc.suggest_game(B, 'expo')                            # the same title again is a new suggestion
        self.refused('no_suggestion', pc.approve_suggestion, C, old, True)
        for bad in (None, 7, [], {}, mid(pc, B)):
            self.refused('no_suggestion', pc.approve_suggestion, C, bad, True)
        for bad in (None, 1, 'true'):
            self.refused('bad_choice', pc.approve_suggestion, C, sid(pc, 'expo'), bad)
        self.assertEqual(shown(pc), [('expo', 'Ben', [])])

    def test_most_approvals_first_then_the_earlier_suggestion(self):
        pc, _ = party()
        pc.suggest_game(B, 'expo')
        pc.suggest_game(C, 'bomber')
        pc.suggest_game(D, 'bluff')
        self.assertEqual([g for g, _, _ in shown(pc)], ['expo', 'bomber', 'bluff'])
        pc.approve_suggestion(A, sid(pc, 'bluff'), True)
        pc.approve_suggestion(B, sid(pc, 'bluff'), True)
        pc.approve_suggestion(D, sid(pc, 'bomber'), True)
        self.assertEqual([g for g, _, _ in shown(pc)], ['bluff', 'bomber', 'expo'])
        pc.approve_suggestion(B, sid(pc, 'bluff'), False)     # one each: the earlier suggestion leads again
        self.assertEqual([g for g, _, _ in shown(pc)], ['bomber', 'bluff', 'expo'])
        for d in (B, C, D):
            self.assertEqual(shown(pc, d), shown(pc))         # everyone reads the same order

    # ---- who may ---------------------------------------------------------------------------------
    def test_someone_who_is_not_in_the_party_may_not(self):
        pc, _ = party()
        pc.suggest_game(B, 'expo')
        pc.leave(C)
        for device in ('device-stranger', C):                 # never joined; left, with a live credential
            self.refused('not_member', pc.suggest_game, device, 'bluff')
            self.refused('not_member', pc.approve_suggestion, device, sid(pc, 'expo'), True)
            self.refused('not_member', pc.withdraw_suggestion, device)
        self.refused('not_member', pc.suggest_game, mid(pc, B), 'bluff')      # a member id is not a credential
        self.assertEqual(shown(pc), [('expo', 'Ben', [])])

    def test_a_spectator_may_during_a_round_and_votes_change_while_it_is_on(self):
        pc, _ = party()
        s = self.on(pc)                                       # BLUFF seats three: Dee watches
        self.assertEqual(s.participants[mid(pc, D)].role, 'spectator')
        pc.suggest_game(D, 'expo')
        pc.approve_suggestion(B, sid(pc, 'expo'), True)
        pc.approve_suggestion(B, sid(pc, 'expo'), False)
        pc.approve_suggestion(C, sid(pc, 'expo'), True)
        self.assertEqual(shown(pc), [('expo', 'Dee', ['Cleo'])])
        self.assertEqual((s.state, pc.location()['at'], len(s.participants)), (core.ACTIVE, 'game', 4))

    def test_a_limited_member_has_the_same_say(self):
        pc, _ = party()
        pc.join('device-e', 'Eli', mode=core.LIMITED)
        pc.suggest_game('device-e', 'expo')
        self.assertEqual(shown(pc), [('expo', 'Eli', [])])

    # ---- advice only -----------------------------------------------------------------------------
    def test_no_number_of_approvals_moves_the_party_or_gives_anyone_the_hosts_start(self):
        pc, _ = party()
        before = (pc.location(), pc.party.nav, pc.party.host_id, pc.party.session)
        pc.suggest_game(B, 'expo')
        for d in (A, C, D):
            pc.approve_suggestion(d, sid(pc, 'expo'), True)
        self.assertEqual((pc.location(), pc.party.nav, pc.party.host_id, pc.party.session), before)
        self.refused('not_host', pc.launch, B, 'expo', pc.party.version)
        s = pc.launch(A, 'bomber', pc.party.version)          # the Host ignores a unanimous list
        self.assertEqual(s.game_id, 'bomber')

    # ---- a round ends; the Host selects ----------------------------------------------------------
    def test_the_list_as_a_round_ended_is_kept_until_the_host_selects(self):
        pc, _ = party()
        s = self.on(pc)
        pc.suggest_game(D, 'expo')
        pc.approve_suggestion(C, sid(pc, 'expo'), True)
        pc.game_reported_end(s.id, 'completed')
        kept = {'game': 'bluff', 'list': [{'game': 'expo', 'by': 'Dee', 'approvals': ['Cleo']}]}
        self.assertEqual(pc.view(B)['suggestions']['last'], kept)
        self.assertEqual(shown(pc), [('expo', 'Dee', ['Cleo'])])      # the live list goes on from it
        pc.approve_suggestion(B, sid(pc, 'expo'), True)
        pc.leave(C)
        pc.go_home(A, pc.party.version)                       # going home selects nothing
        self.assertEqual(pc.view(B)['suggestions']['last'], kept)     # as it was, whoever left since
        self.assertEqual(shown(pc), [('expo', 'Dee', ['Ben'])])
        pc.launch(A, 'expo', pc.party.version)
        self.assertEqual(pc.view(B)['suggestions'], {'list': [], 'last': None})

    def test_what_counts_as_a_round_that_ended(self):
        for end in ('host', 'abandoned', 'silence'):
            with self.subTest(end):
                pc, clock = party()
                s = self.on(pc)
                pc.suggest_game(B, 'expo')
                if end == 'host':
                    pc.begin_end(A, pc.party.version)
                    self.assertIsNone(pc.view(A)['suggestions']['last'])
                    pc.end_confirmed(s.id, True)
                elif end == 'abandoned':
                    pc.game_reported_end(s.id, 'abandoned')
                else:
                    clock.advance(core.LIVE_WINDOW + core.TABLE_ABANDON + 1)
                    pc.tick()
                self.assertEqual(pc.view(A)['suggestions']['last']['game'], 'bluff')
        pc, _ = party()                                       # nothing was suggested: nothing to keep
        s = self.on(pc)
        pc.game_reported_end(s.id, 'completed')
        self.assertIsNone(pc.view(A)['suggestions']['last'])

    def test_a_cancelled_setup_or_a_failed_start_is_a_selection_but_not_a_round(self):
        pc, _ = party(games=(PREGAME, EXPO))
        pc.suggest_game(B, 'expo')
        pc.launch(A, 'bluff', pc.party.version)
        self.assertEqual(shown(pc), [])
        pc.suggest_game(B, 'expo')                            # the next one after this, already
        pc.begin_end(A, pc.party.version)
        self.assertEqual((shown(pc), pc.view(A)['suggestions']['last']), ([('expo', 'Ben', [])], None))
        s = pc.launch(A, 'expo', pc.party.version)
        pc.launch_failed(s.id, 'No.')
        self.assertEqual(pc.view(A)['suggestions'], {'list': [], 'last': None})

    def test_a_switch_clears_the_list_only_when_the_next_game_opens(self):
        pc, _ = party()
        s = self.on(pc)
        pc.suggest_game(B, 'expo')
        pc.begin_switch(A, 'bomber', pc.party.version)
        pc.end_confirmed(s.id, False)                         # the old game did not stop: no selection
        self.assertIsNone(pc.launch_pending())
        self.assertEqual(shown(pc), [('expo', 'Ben', [])])
        s = self.on(pc)
        pc.suggest_game(B, 'expo')
        pc.begin_switch(A, 'bomber', pc.party.version)
        pc.end_confirmed(s.id, True)
        pc.launch_pending()
        self.assertEqual(pc.view(A)['suggestions'], {'list': [], 'last': None})

    # ---- people going ----------------------------------------------------------------------------
    def test_leaving_takes_a_suggestion_and_every_approval_with_it(self):
        pc, _ = party()
        pc.suggest_game(B, 'expo')
        pc.suggest_game(C, 'bomber')
        for game in ('expo', 'bomber'):
            pc.approve_suggestion(D, sid(pc, game), True)
        pc.leave(D)
        self.assertEqual(shown(pc), [('expo', 'Ben', []), ('bomber', 'Cleo', [])])
        pc.leave(B)
        self.assertEqual(shown(pc), [('bomber', 'Cleo', [])])
        pc.reconnect(B, 'Ben')                                # back with nothing kept for them
        self.assertEqual(shown(pc), [('bomber', 'Cleo', [])])

    def test_a_phone_that_goes_quiet_keeps_its_suggestion_its_approvals_and_the_order(self):
        pc, clock = party()
        pc.suggest_game(B, 'expo')
        pc.suggest_game(C, 'bomber')
        pc.approve_suggestion(D, sid(pc, 'bomber'), True)
        before = shown(pc)
        clock.advance(core.LIVE_WINDOW + core.HOST_GRACE + 60)
        pc.touch(A)
        v = pc.view(A)
        self.assertEqual({m['name']: m['presence'] for m in v['members']}['Cleo'], 'away')
        self.assertEqual(shown(pc), before)
        pc.approve_suggestion(D, sid(pc, 'expo'), True)       # asking is being here
        self.assertEqual({m['name']: m['presence'] for m in pc.view(A)['members']}['Dee'], 'here')

    def test_hosting_passing_on_changes_nothing_in_the_list(self):
        pc, _ = party()
        pc.suggest_game(A, 'expo')                            # the Host is a member too
        pc.approve_suggestion(B, sid(pc, 'expo'), True)
        pc.transfer_host(A, mid(pc, B), pc.party.version)
        self.assertEqual(shown(pc), [('expo', 'Ana', ['Ben'])])

    # ---- titles going, and the Party going ---------------------------------------------------------
    def test_a_title_the_owner_takes_away_is_hidden_here_and_in_the_kept_list(self):
        pc, _ = party()
        s = self.on(pc)
        pc.suggest_game(B, 'expo')
        pc.suggest_game(C, 'bomber')
        gone = sid(pc, 'expo')
        pc.game_reported_end(s.id, 'completed')

        class Svc:
            core, lock = pc, threading.Lock()

            def _notify(self):
                pass
        registry.apply(Svc(), {}, {'bluff': BLUFF, 'bomber': BOMBER}, {})
        v = pc.view(A)['suggestions']
        self.assertEqual([r['game'] for r in v['list']], ['bomber'])
        self.assertEqual([r['game'] for r in v['last']['list']], ['bomber'])
        self.refused('unknown_game', pc.suggest_game, D, 'expo')
        self.refused('no_suggestion', pc.approve_suggestion, D, gone, True)
        self.refused('unknown_game', pc.launch, A, 'expo', pc.party.version)
        pc.suggest_game(B, 'bluff')                           # Ben's one suggestion is his to change
        registry.apply(Svc(), {}, {g['id']: g for g in (BLUFF, BOMBER, EXPO)}, {})
        self.assertEqual([g for g, _, _ in shown(pc)], ['bomber', 'bluff'])

    def test_a_new_party_or_a_restart_starts_with_nothing(self):
        pc, clock = party()
        pc.suggest_game(B, 'expo')
        clock.advance(core.PARTY_IDLE + 1)
        pc.tick()
        clock.advance(core.PARTY_IDLE + 1)
        pc.join(A, 'Ana')
        self.assertEqual(pc.view(A)['suggestions'], {'list': [], 'last': None})

    # ---- bounds ------------------------------------------------------------------------------------
    def test_a_member_cannot_flood_the_party_and_selecting_does_not_reset_that(self):
        pc, clock = party()
        n, span = suggestions.MEMBER_RATE
        for i in range(n):
            pc.suggest_game(B, ('expo', 'bomber')[i % 2])
        self.refused('too_fast', pc.suggest_game, B, 'expo')
        self.assertEqual(shown(pc), [('bomber', 'Ben', [])])
        pc.suggest_game(B, 'bomber')                          # a repeat changes nothing and is free
        pc.approve_suggestion(C, sid(pc, 'bomber'), True)     # nobody else is slowed down
        pc.launch(A, 'bluff', pc.party.version)
        self.refused('too_fast', pc.suggest_game, B, 'expo')
        clock.advance(span)
        pc.suggest_game(B, 'expo')

    def test_the_whole_party_is_bounded_too(self):
        n, span = suggestions.PARTY_RATE
        clock, games = Clock(), {f'g{i}': {} for i in range(n + 1)}
        advice = suggestions.Suggestions(clock)
        for i in range(n):
            advice.suggest(f'member-{i}', f'g{i}', games)     # everyone well inside their own limit
        with self.assertRaises(suggestions.Refused) as e:
            advice.suggest('member-late', f'g{n}', games)
        self.assertEqual(e.exception.code, 'too_fast')
        clock.advance(span)
        self.assertTrue(advice.suggest('member-late', f'g{n}', games))


class Routes(ServiceCase):
    games = dict(TWO_GAMES, expo=EXPO)

    def setUp(self):
        super().setUp()
        self.svc.core.proposals = frozenset(ON)
        self.ana, self.ben, self.cleo = self.join('Ana'), self.join('Ben'), self.join('Cleo')

    def join(self, name):
        p = Phone(self.server.server_address[1])
        self.assertEqual(p.post('join', {'name': name})[0], 200)
        return p

    def list_of(self, phone):
        return phone.state()[1]['suggestions']['list']

    def test_suggest_approve_and_take_back(self):
        status, v, _ = self.ben.post('suggest', {'game': 'expo'})
        self.assertEqual(status, 200)
        row = v['suggestions']['list'][0]
        self.assertEqual((row['game'], row['by']), ('expo', v['me']['id']))
        status, v, _ = self.cleo.post('suggest/approve', {'suggestion': row['id'], 'approve': True})
        self.assertEqual((status, v['suggestions']['list'][0]['approvals']), (200, [v['me']['id']]))
        self.assertEqual(self.list_of(self.ana), v['suggestions']['list'])
        self.assertEqual(self.ben.post('suggest/withdraw')[0], 200)
        self.assertEqual(self.list_of(self.ana), [])
        self.assertEqual((self.link.launched, self.link.ended), ([], []))       # no game heard of it

    def test_who_is_asking_is_the_credential_never_the_body(self):
        ana, ben = self.ana.state()[1]['me']['id'], self.ben.state()[1]['me']['id']
        spoof = {'member': ana, 'by': ana, 'name': 'Ana', 'device': ana, 'host': True}
        self.ben.post('suggest', dict(spoof, game='expo'))
        row = self.list_of(self.ana)[0]
        self.assertEqual(row['by'], ben)
        status, body, _ = self.ben.post('suggest/approve', dict(spoof, suggestion=row['id'], approve=True))
        self.assertEqual((status, body['error']), (409, 'own_suggestion'))      # still Ben, whatever he says
        cleo = self.cleo.state()[1]['me']['id']
        for _ in range(3):
            self.cleo.post('suggest/approve', dict(spoof, suggestion=row['id'], approve=True))
        self.assertEqual(self.list_of(self.ana)[0]['approvals'], [cleo])
        self.cleo.post('suggest/withdraw', dict(spoof, member=ben))             # only ever one's own
        self.assertEqual(len(self.list_of(self.ana)), 1)

    def test_no_credential_a_made_up_one_or_one_that_left_is_refused_and_told_nothing(self):
        self.ben.post('suggest', {'game': 'expo'})
        row = self.list_of(self.ana)[0]
        stranger, forged = Phone(self.server.server_address[1]), Phone(self.server.server_address[1])
        forged.cookie = 'A' * 43
        self.cleo.post('leave')
        for p in (stranger, forged, self.cleo):
            for path, body in (('suggest', {'game': 'bluff'}), ('suggest/withdraw', {}),
                               ('suggest/approve', {'suggestion': row['id'], 'approve': True})):
                status, answer, _ = p.post(path, body)
                self.assertEqual((status, answer['error']), (403, 'not_member'), path)
            self.assertNotIn('suggestions', p.state()[1])
        self.assertEqual(self.list_of(self.ana), [row])

    def test_another_origin_and_a_plain_get_change_nothing(self):
        status, body, _ = self.ben.post('suggest', {'game': 'expo'}, headers={'Origin': 'https://games.avrana.net'})
        self.assertEqual((status, body['error']), (403, 'bad_origin'))
        self.assertEqual(self.ben.req('GET', '/party/api/suggest')[0], 404)
        self.assertEqual(self.list_of(self.ana), [])

    def test_refusals_have_a_status_and_words(self):
        for body in ({}, {'game': 'checkers'}, {'game': ['expo']}):
            status, answer, _ = self.ben.post('suggest', body)
            self.assertEqual((status, answer['error']), (404, 'unknown_game'))
        self.ben.post('suggest', {'game': 'expo'})
        status, answer, _ = self.cleo.post('suggest', {'game': 'expo'})
        self.assertEqual((status, answer['error']), (409, 'already_suggested'))
        self.assertTrue(answer['message'])
        self.assertEqual(self.cleo.post('suggest/approve', {'suggestion': 'suggestion-00', 'approve': True})[0], 409)
        self.assertEqual(self.cleo.post('suggest/approve', {'suggestion': self.list_of(self.ana)[0]['id']})[0], 400)
        for i in range(suggestions.MEMBER_RATE[0]):
            status, answer, _ = self.cleo.post('suggest', {'game': ('bluff', 'bomber')[i % 2]})
        self.assertEqual(status, 200)
        status, answer, _ = self.cleo.post('suggest', {'game': 'bluff'})
        self.assertEqual((status, answer['error']), (429, 'too_fast'))

    def test_a_waiting_phone_hears_of_an_approval_at_once(self):
        self.ben.post('suggest', {'game': 'expo'})
        v = self.ana.state()[1]
        got = []
        t = threading.Thread(target=lambda: got.append(self.ana.state(since=v['version'], wait=20)[1]))
        t.start()
        self.cleo.post('suggest/approve', {'suggestion': v['suggestions']['list'][0]['id'], 'approve': True})
        t.join(5)
        self.assertFalse(t.is_alive())
        self.assertEqual(len(got[0]['suggestions']['list'][0]['approvals']), 1)

    def test_a_guest_never_starts_the_game_everyone_approved(self):
        self.ben.post('suggest', {'game': 'expo'})
        row = self.list_of(self.ana)[0]
        for p in (self.ana, self.cleo):
            p.post('suggest/approve', {'suggestion': row['id'], 'approve': True})
        version = self.ben.state()[1]['version']
        status, body, _ = self.ben.post('session/launch', {'game': 'expo', 'if_version': version})
        self.assertEqual((status, body['error']), (403, 'not_host'))
        self.assertEqual(self.link.launched, [])
        self.assertEqual(self.ana.post('session/launch', {'game': 'bomber', 'if_version': version})[0], 200)
        self.assertEqual(self.ben.state()[1]['suggestions'], {'list': [], 'last': None})

    def test_with_the_switch_off_the_routes_refuse_and_the_view_has_no_key(self):
        self.svc.core.proposals = frozenset()
        status, body, _ = self.ben.post('suggest', {'game': 'expo'})
        self.assertEqual((status, body['error']), (400, 'not_offered'))
        self.assertNotIn('suggestions', self.ben.state()[1])


if __name__ == '__main__':
    unittest.main()
