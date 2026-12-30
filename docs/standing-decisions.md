# Standing decisions

What John has already decided, so no session escalates these again. Read this before
deciding a report "needs John". A report covered here is ordinary work: do it if it fits,
otherwise leave it open as backlog. Add a line here whenever John makes a new call.

## How to work

| Decision | Since |
|---|---|
| **Faithful to the tabletop.** Every genuine player choice is a real prompt; only purely mechanical steps auto-resolve, and each such deviation is documented in `docs/rules-spec.md`. So "this card should give me a choice" is a fix, not a question. | 2026-06-13 |
| **Rules sources.** Rulebook, FAQ, the Card Text Reference, and the Almanac (used throughout `docs/rules-spec.md`). A report citing the Almanac is a rules fix once checked against the local PDF. | established |
| **Defer to the prolific playtester on presentation.** Reporter `r-bme7eu3t-mtq2vh0m` has a clear vision for layout, battle presentation, the side panel, the hand, wording and consistency; implement their suggestions. | 2026-09-13 |
| **Event cards use the map.** Recruitment, movement, attacks and figure picks that an Event card grants go through the map interface, like die actions (report 2s3p6y0x000k6b70). | 2026-09-10 |
| **Presentation disagreements become settings.** When players disagree about how something looks or behaves on screen, John picks the default and the alternative becomes a choice on the ⚙ Settings panel (`src/play/settings.ts`): display only, never rules, hidden information or AI (one exception, John 2026-11-23: the Combat card question, below). Add one only when two real player camps exist. When a player asks for a presentation change that is (or becomes) a setting, the reply tells them where to find it: "the ⚙ button at the top right, beside Log". | 2026-10-11 |
| **AI changes are measured, not guessed.** Shadow-AI changes pass the two-gate A/B in `docs/ai-humanlike-yardstick.md`; the Shadow AI and FP AI are each owned by an interactive session. AI strategy feedback from players is backlog for those sessions, not a question for John. | 2026-08-31, 2026-09-10 |

## Settled specifics

| Decision | Since |
|---|---|
| Corsairs of Umbar moves the Army, then gives battle (faithful move-then-battle). | 2026-09-13 |
| Every Character carries a distinctive mark on the map. | 2026-09-13 |
| The GitHub repo is public; nothing publisher-owned or secret is ever committed. | 2026-09-14 |
| Undo past a dice roll or card draw is allowed in hotseat as well as vs the AI, with the warning and a public log record. | 2026-09-14 |
| Online games between two people can have undo, chosen when the game is created, and only with the opponent's agreement; never past dice, card draws or anything revealed (docs/online-undo.md). | 2026-12-30 |
| Event cards recruit to the maximum extent possible (no stopping early); a Muster die may recruit partially. | 2026-09-14 |
| Push to `main` and deploy verified fixes without asking (an exception to John's global "pushing waits for me" note). | 2026-10-08 |
| Board art: the download prompt stays (legal reasons). John won't seek permission for or pay for replacement art, but would include it as an option if someone provided it. | 2026-09-10 |
| Sign-in: anonymous play stays; optional profile features are welcome but not scheduled. | 2026-09-10 |
| Hover reach rings: on by default; "only on the plain map" and "never" are ⚙ Settings choices. | 2026-10-11 |
| Abandoned ranked games forfeit after a period of inactivity: the idle human seat loses once a ranked game has had no move for 14 days (`functions/_lib/forfeit.ts`, daily from the reminder cron). Games already quiet before the rule started (last move before 2026-09-27) are grandfathered. | 2026-10-11 |
| **Card text over the general rule when sources conflict.** Balrog of Moria ignores a Reveal icon on a declaration into a Free Peoples City or Stronghold even if the Shadow has captured it (card text, FAQ p.11, Almanac v98 p.27 "Balrog of Moria" b)(i): "this applies even if the Settlement has been captured"), although rulebook p.41 and the FAQ erratum say "controlled by the Free Peoples" for the general case (reports 3y1r5x6w581t291p, 0g1p702v370v1i5z). | 2026-11-08 |
| A Muster die may recruit into a full region (p.26 checks the stacking limit after the action); the owner then sends the excess back to reinforcements. The muster pop-up says so; the AI does not do it. | 2026-11-23 |
| Athelas, Bilbo's Song and There Is Another Way are playable at 0 Corruption (Almanac rules the last two; Athelas has no play condition). The screen asks "heal nothing — play anyway?"; the AI never does. | 2026-11-23 |
| The Nazgûl Strike! is always asked and may be declined outright ("you may"; Almanac notes the Shadow may not want the Hunt). Worn with Sorrow and Toil stays as is: no ruling, and declining it is never better. | 2026-11-23 |
| ⚙ "Combat card question: every round" (off by default): the one setting that reaches the rules, as an explicit exception to the display-only settings rule. Online only; the client sends the player's own `setPreference` on their move, and the engine then asks that side for a Combat card every round, even holding none it can play, so the skip no longer tells the opponent about the hand. | 2026-11-23 |
| Expansions (Lords of Middle-earth, Treebeard, Kings, Warriors): not scheduled. The base game stays the focus; expansions are a maybe-later wish, with no promise. Replies thank the player and say exactly that (report 6v61lv0ei9vwlnim). | 2026-12-07 |

## What still genuinely needs John

Flag a report for John (`~/bin/wotr-triage flag <reportId> "<question>"`) only with a
specific question, and only when it is one of these:

- a new feature or direction outside everything above;
- anything that costs money, needs his credentials or accounts, or has legal weight (art, licensing);
- reversing or overriding one of the decisions above;
- a rules question the sources above leave genuinely silent or contradictory;
- destructive or bulk data operations.

"Too big for one run", "touches files another session is editing", and "needs an A/B" are
not reasons to flag. Leave those open as backlog and say so in the run summary.
