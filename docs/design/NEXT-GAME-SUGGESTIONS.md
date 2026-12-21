# Next-game suggestions (AVR-88)

Status: implemented in source behind `proposals.next_suggestions`, **off by default**; not deployed,
not tried on phones or on the Pi. The scope is the owner's (AVR-88); the policies below marked *chosen
here* are this implementation's and are for the owner to confirm.

It is lightweight feedback for the Host. A member suggests one game, everyone else can approve it by
name, and the Host reads the list and does as they like. It is not a vote that binds: nothing selects,
starts, queues, ranks above or blocks a game, there is no private ballot, and no game learns of it.

## Rules

| | Policy |
|---|---|
| Who | Any member of the Party, watchers and Limited Mode phones included. The member is always the credential's; a name or a member id sent by a phone is ignored. No member, no list: it is in a member's view only |
| Suggesting | One title each, from the games this Party has. Another title replaces it and drops its approvals and its place, because they were for that title. A title is listed once: a second person is told to approve it instead (*chosen here*) |
| Approving | Any number of suggestions, one approval each, by name, changeable at any time, a round included. Nobody approves their own. Sending it twice changes nothing |
| Late approvals | An approval names the suggestion's random id, new for every title, so an approval for a title its member has since changed is refused (`no_suggestion`) and never counted for the new one |
| Host | A member like any other, and may approve. The screens offer the Host no Suggest, because the Host chooses (*chosen here*; Party Core would accept one). Changing Host changes nothing in the list |
| Order | Most approvals first; among equals, the earlier suggestion |
| A phone goes away | Its suggestion and approvals stay and count, and the row says "(away)". A locked phone is normal, and an order that moved with every locked phone would mislead (*chosen here*) |
| Somebody leaves the Party | Their suggestion and their approvals go at once (*chosen here*) |
| A round ends | However it ended, the list as it stood is kept as an advisory snapshot, in names, until the Host selects. The live list goes on beside it. Party Home says the snapshot in one line, and only once the live list differs. Somebody who left is still named in it (*chosen here*) |
| Clearing | Both go when the Host's selection opens the next game: a start, Play again, or a switch once the old game has stopped. A setup the Host then cancels, or a start that fails, does not bring them back (*chosen here*) |
| The Owner takes a title away | It is hidden from the list and the snapshot, and cannot be suggested or approved. It is back if the title is |
| Limits | 10 changes in 10 s for a member, 30 in 10 s for the Party; a repeat that changes nothing is free, and clearing does not reset them. At most one suggestion for each member, so the list is bounded by the Party |
| Restart or reboot | **Lost.** See below |

A change wakes the phones the way any Party change does, so it raises the Party's `version`. A Host's
request in flight at that moment can come back as stale, as when somebody joins (PARTY-LIFECYCLE.md,
"Still open"). The Party client re-checks every Host move against a fresh view and sends it once more
while it still means the same thing; a second refusal in a row is shown.

## Not met: surviving a reboot

AVR-88 asks for pending preferences to survive an unexpected reboot. Party Core keeps the whole Party in
memory, and whether a Party survives a reboot is the owner's open decision (PARTY-LIFECYCLE.md,
"Still open"; [the continuity proposal](proposals/2026-10-26-party-continuity.md)). Suggestions are
keyed to members, so on their own they would come back to a Party that nobody is in. This change
therefore invents no store. If the owner accepts the Party snapshot, `Suggestions.of`, its order and
`Suggestions.last` belong in it and are cleared by the same rule as above.

## Interface

`POST /party/api/suggest {game}`, `/party/api/suggest/withdraw {}` and
`/party/api/suggest/approve {suggestion, approve}`. Each answers with the member's view. Refusals:
`not_offered` (the switch is off), `not_member`, `unknown_game`, `already_suggested`, `no_suggestion`,
`own_suggestion`, `bad_choice`, `too_fast`.

A member's view gains, with the switch on only:

    "suggestions": {"list": [{"id", "game", "by": member id, "approvals": [member id]}],
                    "last": null | {"game", "list": [{"game", "by": name, "approvals": [name]}]}}

Nothing here is in the game contract or the Party bridge: a game page is never told.

## On a phone

- **Party Home**: "Suggested next", with Approve on other people's rows and Remove on your own. A title
  leads to its page, where the Host's own Start is. The section is absent while there is nothing to say.
- **A game's page and Home's Preview**: "Suggest for next", Approve, or "Remove suggestion". Library tiles
  carry no mark; a cover leads to the page.
- **The Party menu over a game**: the same list, and a list of titles to suggest one from. This is where
  a member has a say during a round, because Party Home brings their phone back to the game.
- **During a round** a member is offered no Play for another title. Its page says what the Party is
  playing, and Suggest takes Play's place.

Over a game on another origin the game's page could cover the Party menu. All it could gain is an
approval or a suggestion, which moves nothing and can be taken back.

## Turning it on

In `party-core.json`: `"proposals": {"next_suggestions": true}`, then restart Party Core (which ends the
running Party). On the dev server: `AVRANA_DEV_PROPOSALS=next_suggestions`. Off again: remove it.

## Evidence

`tests/unit/test_party_suggestions.py` (every rule and refusal, and the routes),
`tests/offline/suggestions.test.mjs` (words and shaping), `tests/party/next-game.spec.ts` (several phones
in Chromium, 320 px, 200% text, keyboard focus). Real phones, Safari and the Pi are unproven.
