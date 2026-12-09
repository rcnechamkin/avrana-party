# Proposal: Shape v2 and matte chrome, from Avrana Media

Status: **PROPOSAL, built behind `?concept=shape` (default off). Not deployed, not checked on a phone.**
Turning it on by default needs the owner's decision.

## Why

Party adopted Concept K on 2026-10-21 (AVR-705/706). Media adopted it a few days later, then kept refining it
through about twenty owner-reviewed passes up to 2026-11-13. Party has had none of those passes. Most of
them fix problems that were in the shared Concept K kit, not in Media's own content, so they apply to Party
as well. The Design Foundation still holds: "Party is a console; Media is a title card. Neither is restyled
to resemble the other." This proposal carries over Media's rules about shape and material. It does not copy
Media's look. Party keeps its purple, its console words, its stage, its covers and its bar of four places.

## How Media got to its current look

Sources, all in `rcnechamkin/avrana`: `docs/design/DESIGN.md` (Concept K section and its "History"),
`docs/design/shape-v2/README.md`, `docs/design/navigation/README.md`, `docs/design/my-avrana/README.md`, and the
Figma file "Avrana Media — Live UI Reference (2026-11)" (`QvRlumadjhB2kAnDIYyWxL`). Its page "00b · Design
direction" holds the same rules as DESIGN.md. This proposal was written from the repository's copies of
those rules, not from Figma directly.

| When | Media PR | What changed and why |
|---|---|---|
| 10-26 | #67–#74 (MK-1…MK-7) | Concept K lands: ink ground, Plus Jakarta Sans, glass on three shell controls, Cream primary |
| 10-27 | #89, MK-8 | "Glass only on floating chrome" replaces the Three Glass Rule; Library and Discover go matte |
| 10-27 | #96 (F-13) | One warning style: a rectangle, a glyph, words, an amber edge |
| 10-27 | #126 | Art corners 20 → about 5 % of width ("20px was too bubbly") |
| 10-29 | #159, #160 | Hero Round 10; quiet cards: art and two lines, no badges, no eyebrow over every heading |
| 11-03 | #256, #259 | Customize Home: the accent becomes the member's colour. Focus and progress turn Cream |
| 11-04 | #260, #263 | One accent button per view; the focus ring only after a key; no outlines after a tap |
| 11-04/05 | #262, #272 | Discover: "no pills". Filters and scopes become text tabs with a 2px accent rule |
| 11-12 | #327 | DESIGN.md reconciled with the live product; the "Not AI-slop" list written down |
| 11-12/13 | #337, #338 | L5 bottom bar: matte and opaque, a raised piece names the place ("trying too hard to be Liquid Glass") |
| 11-13 | #339, #340 | Shape v2: about 40 corner values and 16 pills read as "AI-made", so one scale by role: 4 · 8 · 12 · 20. Panels lose their outline and stand on a shade. Switches stay pills |

What these changes share: **one way to do each job, matte over glass, a shape for each role, and the accent
only marks what is chosen.**

## What `?concept=shape` changes in Party

Every rule is in one block at the end of `web/src/party.css`, scoped to `:root[data-shape="v2"]`. With the
proposal off, no rule matches, and the existing suites pass unchanged.

| Media rule | In Party |
|---|---|
| One corner scale by role | `--r-cover` 4 (covers, tags, counts), `--r-inner` 8 (buttons, fields, the utility, the Home button, anything inside a panel), `--r-panel` 12 (panels, grouped lists, the preview, the bar's piece), `--r-shell` 20 (the bar, sheets, the drawer). Party's own radius tokens (`--radius-*`, daisyUI's `field`/`box`/`selector`) point at these |
| No pills | The utility capsule, the round Home button, the preview's round close button, counts, tags and the Proposal mark become rounded rectangles. Faces, dots, icon wells and the layer's ring stay circles (marks) |
| Matte over glass | The bar, the utility and the Home button are opaque `#1c1c1f` with a 1px hairline and a soft shadow, with no blur, gloss or rim. The lens stays and slides as before, drawn as L5's raised piece (`#28282c`) |
| Panels stand on a shade | `avrana-panel`, `avrana-group`, `avrana-preview` and `avrana-health` lose their outline and sit on `raised`. Fields, outlined buttons, notices and forced colours keep their edges. Rules between rows stay |
| Filters are text tabs | `avrana-tabs` (All · Favorites · Recent; People · Chat): words, the chosen one in Cream over a 2px purple rule, 44px targets, `aria-pressed` as before |
| Accent only marks what is chosen | The focus ring is Cream, not purple. Purple stays on chosen tabs, segments, list ticks, "Selected for Party" and the HOST tag |
| No coloured glows | The connection dot drops its green halo |

Screenshots (Chromium, 390 × 844, before and after): `shape-v2/{home,library,me}-{before,after}.png`.

Tests: `tests/offline/shape.spec.ts` checks that it is off by default and says "Proposal" when on, that nothing
is blurred, that every visible corner in the four places is on the scale or a circle, the panel shade, the
text tabs, the Cream ring, and text contrast, control edges and a visible ring at every stop with the proposal
on. Before it was trusted, the corner check was run with the proposal off, and it failed on the glass bar,
the lens, the cards and the Preview button.

## Not carried over, and why

- **The L5 cradle** (the bar's moulded notch and the piece's 10px lift). It is Media's own geometry, drawn
  with an SVG mask, and Party's bar has five jobs that Media's does not (the unread count, Limited Mode, the
  briefing hand-off). The matte piece in the existing lens gets most of the effect. If the owner wants the full
  L5 bar, it is a separate slice.
- **The member's accent and the light theme** (Customize Home). Party is a shared device at a table, dark
  only, and Atomic Purple is its identity (Foundation: Media's yellow is Media-scoped).
- **The Title Card serif** and Media's yellow. These are Media's identity, not shared rules.
- **Removing the player-range corner on covers.** Media's "a card is art plus two lines" would drop it, but in
  Party it carries fit warnings ("Max 2", "Needs 3") that the shelf relies on. That is an owner question
  (below), not a styling change.
- **The in-game layer** (`layer.html`). It floats over moving game art, which is exactly where Media still
  allows floating chrome. It is its own document, and the proposal does not reach it.
- **The Design Foundation's `tokens.json`.** It is mirrored byte for byte with Media and changes Party-first
  by its own process. If the owner accepts this proposal, `themes.party`'s radii move to 4 · 8 · 12 · 20 there
  next.

## For the owner

1. Turn it on by default? It is one line in `app.js`, plus deleting the scope from the CSS block, then
   updating `shell.spec.ts`'s glass test and `coherence.spec.ts`'s tint test, which describe the old rules.
2. The player-range corner on covers: keep it as a fit mark, or fold it into the line under the cover as
   Media's quiet cards do?
3. The matte bar's piece: is it enough, or should Party get the full L5 cradle?
4. Check on an iPhone at low brightness: `raised` panels on `ink` (Media's same open question).

Not checked: a real iPhone, Safari or VoiceOver, an Android phone, or the Pi.
