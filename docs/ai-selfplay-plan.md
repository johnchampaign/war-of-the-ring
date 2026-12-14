# Self-play training — plan and build log

Status: **iteration 0 running** (John, 2026-11-21: "Do both — start the self-play
training"; the other half is a local CWOTR sparring partner, below). Companion to
`ai-search-plan.md`, whose conclusion motivates this.

## Why

The playout search (`search.ts`) gained 10–15 points against whichever policy its
playouts used for the opponent. Against an opponent it did not model, it gained only
~6 points, and that gain was not significant. Its playouts are our heuristic, so the
search inherits that heuristic's picture of the game. The tournament leaders play
nothing like it.

What we need is a position judgement that is not "what would our heuristic do next".
That means a learned value, improved by playing with it and learning again.

## The loop (approximate policy iteration)

1. **Generate:** self-play with the current player, plus variety: human-like FP in
   30% of games, and per-side noise (0–35% of top-level decisions taken at random
   from the heuristic top 3). Record every turn start and ~12% of mid-turn
   decisions. `scripts/selfplay-gen.mjs`.
2. **Train:** a value net on all positions so far, labelled with the real winner.
   `scripts/train-value-net.mjs`; `--init` warm-starts from the previous net.
3. **Play:** `netPlayer.ts`, one ply scored by the net. Each of the heuristic's top
   8 moves is applied on 8 shared determinizations (no peeking, as in `search.ts`).
   Pending choices (both sides) are resolved by the heuristic until the game is back
   at an ordinary decision. Then the net scores the position. There is no playout
   of the opponent's turn: the net judges it.
4. **Measure:** paired A/Bs on the usual seeds, against both the heuristic and the
   human-like FP, and against CWOTR once the bridge exists. Every gate stays 0.
5. Repeat from 1, generating with the new player (`selfplay-gen --net`).

## The pieces

- `src/ai/encode.ts`: 1,353 small-integer inputs (Uint8, ~1.3 KB per position).
  - Per region, 12 channels: FP regulars, elites, leaders, characters; Shadow
    regulars, elites, Nazgûl, minions; control; siege; the Fellowship's last-known
    location.
  - Globals: turn, phase, dice left by face, the Hunt box and pool mix, Elven Rings,
    Fellowship tracks, characters, politics, reinforcements, card counts, VP.
  - Public information only.
  - Bump `ENCODING_VERSION` on any layout change. Stored data and nets check it.
- `src/ai/valueNet.ts`: an MLP, 1,353 → 128 → 32 → P(Shadow wins).
  - Inputs are scaled by 1/std but not centred, so the many empty region channels
    stay zero and the first layer is a sparse sum.
  - Pure TS, ~50 µs per position.
- Training is plain mini-batch Adam in JS: ~70 s per epoch per million positions.
  The last 10% of the last file is held out, by whole games.

## Budget (one core, the shared locks)

| step | cost |
|---|---|
| heuristic self-play | ~0.1 s/game, ~25 positions/game |
| net self-play (both sides, 6 × 4) | ~6 s/game |
| net player in an A/B (one side, 8 × 8) | ~3 s/game |

CWOTR's C engine self-plays ~1,000 games/s on 9 threads. We are far slower, so we
lean on variety from cheap heuristic games for iteration 0 and spend net
self-play only where it changes the data.

## CWOTR as a sparring partner

CWOTR (`behindmedia/CWOTR`, public, **no licence**) is used to measure only: it is
never vendored, copied or shipped. Its `proto/bridge` referees a game on its own C
engine and speaks the WotR Bot Protocol (`behindmedia/wotr-protocol`, spec CC BY
4.0) to one outside bot over stdin/stdout. Its repo ships no trained weights, so we
train it locally (`bin/wotr train`).

To play it we need our own protocol client. PR #1 is a third-party one; we write
ours from the spec instead.

### Our protocol client (`src/protocol/`, `scripts/protocol-bot.mjs`)

- `names.ts`: the protocol vocabulary mapped to our ids. The differences are:
  - `gandalf-the-grey` / `-white`;
  - `-strat-` card ids;
  - `rovanion`;
  - special Hunt tiles keyed by their card;
  - standard tiles by value and reveal.
- `viewToState.ts`: a protocol view → our GameState. The opponent's hidden cards
  are markers, as in our redacted views. Feed it to `determinize`.
- `decide.ts`: answers each `decide`, in this order:
  1. **A queued plan.** At ACTION, FELLOWSHIP_PHASE and HUNT_ALLOCATION our chooser
     picks one of our actions. That action is matched to the referee's option, and
     the protocol's later steps for the same action (army, units, attack, recruit,
     characters) are queued as a plan.
  2. **A rebuilt battle.** Combat card, casualty, cease, retreat, siege and extend
     questions: `pendingCombat` and the pending choice are rebuilt from the view's
     `battle`, then our chooser answers.
  3. **Our engine's own pending choices.** Hunt damage, reveal, hand discards and
     Guide.
  4. **Our engine's follow-ups.** A second army, a second recruit or more
     characters are answered by playing our action forward in a private copy.
  5. **Simple rules**, for card questions and advance, with option 0 as the last
     resort.
- `scripts/protocol-replay.mjs`: feeds recorded referee logs through the client
  offline. On 6 tournament games: 2,109 decisions, 0 view errors, 0 answers off the
  list, ~99% of first steps matched.
- `scripts/spar-cwotr.mjs`: runs games against CWOTR's `proto/bridge referee`.

Building CWOTR here takes local Makefile copies:
- gcc (no clang);
- `-iquote` (its `src/features.h` shadows glibc's);
- `-D_GNU_SOURCE`;
- `touch src/data.c src/data.h` (otherwise make reruns its generator against a
  sibling checkout of our repo).

## Build log

- **2026-12-14, Advantageous Position waits out a first round the attacker already fights on 6s; ships.**
  Report bpm3d8v1tgt8biok: the Free Peoples played it in the first round at the Fords of Isen. The to-hit
  number clamps at 6, so the card's −1 does nothing while the attacker needs 6s. The AI already waited in a
  City; a Fortification slipped through. Paired A/B on d35d1e9, 2000 games per seed family, FP wins vs the
  heuristic Shadow, base 1296 / 1287 (same as the e16 set arm, so the harness is deterministic). No timeouts
  or gate failures in 12 000 games.

  | change | report | f1 / f2 | flips | verdict |
  |---|---|---|---|---|
  | No Advantageous Position while the attacker already hits only on 6s (first round, City or Fortification) | bpm3d8v1tgt8biok | 1298 / 1276 | +147 −156 (z −0.52) | flat; shipped |
  | Never at the Fords of Isen in defence | bpm3d8v1tgt8biok | 1299 / 1277 | +149 −156 (z −0.40) | flat; not shipped |

  The situation is rare (Osgiliath, the other Fortification, belongs to no Nation, so the card's condition
  never holds there). Probe: `scripts/probe-ai-1214c.mjs`. Also: the `test` script's chain had three probes
  doubled by an earlier `&` in a sed replacement (each ran twice, once with stray arguments); cleaned up.

- **2026-12-14, four Free Peoples AI changes from one playtester's reports; Gandalf rule tested and kept.**
  Five reports (game sdl1ply50t0adi5t). Paired A/B on 2d1e3c4, 2000 games per seed family, FP wins vs
  the heuristic Shadow, base 1285 / 1270 (f3: 1311). No timeouts or gate failures in 40 000 games.

  | change | report | f1 / f2 | flips | verdict |
  |---|---|---|---|---|
  | No Wisdom of Elrond on a Muster die when every Nation it could move is already active | d4l5baybv9btblcv | 1303 / 1250 | +163 −165 (z −0.11) | flat; shipped |
  | No politics step to War while a Shadow Army stands in or beside one of the Nation's Settlements | 48d7czzsil8wnkgy | 1310 / 1273 | +478 −450 (z +0.92) | shipped |
  | The Grey Havens Army stays home unless it attacks | lxe2cxztqzybbwwj | 1288 / 1260 | +248 −255 (z −0.31) | flat; shipped |
  | An Army of 1-2 units feels no pull from a target more than 3 regions away (was: more than 6) | lxe2cxztqzybbwwj | 1291 / 1251 | +387 −400 (z −0.46) | flat; shipped |
  | Keep Axe and Bow under Foul Thing's forced random casualty when that Companion covers most of the hit | 6rpemtiaou6g6kpt | 1278 / 1268 (f3 1313) | +6 −13 (z −1.61) | never ahead in two families; not shipped |
  | Gandalf the Grey always the casualty of a 1 | oif2n4hrqqerpknx | 1255 / 1272 | +339 −367 (z −1.05) | test; not shipped |
  | Gandalf the Grey never the casualty of a 1 | oif2n4hrqqerpknx | 1292 / 1270 | +95 −88 (z +0.52) | test, level with the current rule; not shipped |
  | Shipping set (the first four) | | 1296 / 1287 | +662 −634 (z +0.78) | shipped as a set |

  The Axe and Bow report's premise was off: Foul Thing from the Deep forces a random casualty, so
  Legolas could not be chosen as Guide; the misplay tested was spending the card. The current Gandalf
  rule (a 1 only with a Will of the West die and a Minion in play) stays. Probe: `scripts/probe-ai-1214b.mjs`.

- **2026-12-14, the Fellowship paces its Mordor run, and half-dead recruit cards are kept; both ship.**
  Two reports from one playtester (game 8fug20xzgbv5dxi9). Paired A/B on 377e0ce, 2000 games per
  seed family, FP wins vs the heuristic Shadow, base 1128 / 1118. No timeouts or gate failures in 20 000 games.

  | change | report | f1 / f2 | flips | verdict |
  |---|---|---|---|---|
  | On the Mordor Track, one step a turn while the Shadow has 6 VP or fewer (the last step is always taken) | cgghf3wg9ugfy8ku | 1274 / 1270 | +763 −465 (z +8.5) | win; shipped |
  | Same, 4 VP or fewer | | 1229 / 1244 | +611 −384 (z +7.2) | win, smaller; not shipped |
  | A two-part recruit card (Leader or Strategy draw) with one part dead is kept while a Muster die does the same | 0aqj1046zd6zn79b | 1145 / 1120 | +96 −77 (z +1.44) | shipped |
  | Shipping set (both) | | 1285 / 1270 | +792 −483 (z +8.65) | win; shipped as a set |

  The pace changes how games end, per 4000: Corruption deaths 1635 -> 1297, Ring wins 2162 -> 2429,
  Shadow military wins 119 -> 159; mean length 12.9 -> 14.8 turns. Every earlier attempt to change
  how often the Fellowship moves (see the moveFellowship notes) pushed it to move MORE; this one
  spaces out the Mordor steps instead, so fewer dice sit in the Hunt Box when an Eye is drawn.
  The human-like yardstick defers to this code, so its baseline moves too. Probe: `scripts/probe-ai-1214.mjs`.

- **2026-12-13, six Free Peoples AI changes from one playtester's reports; six of seven ship.**
  Paired A/B on 7f6e62f (AI identical to e4ed56e), 2000 games per seed family, fresh base arm:
  FP wins vs the heuristic Shadow 1055 / 1062 (f3: 1053). No timeouts or gate failures in 40 000 games.

  | change | report | f1 / f2 | flips | verdict |
  |---|---|---|---|---|
  | No move into a Hunt that hits with 85%+ (counts Hunt dice, FP dice in the box, Shadow re-rolls) | qr31l4dxryaozzyw | 1119 / 1110 | +841 −729 (z +2.83) | win; shipped |
  | Draw Character cards when the two decks tie | 3pc3txl1h69xdpws | 1084 / 1059 | +314 −288 (z +1.06) | shipped |
  | A heal-declaration may waste at most 1 Progress | 8yyk8jwcqx6hf1v0 | 1052 / 1066 | +132 −131 (z +0.06) | flat; shipped |
  | A retreat prefers a Stronghold the Army still fits (5 or fewer units), then a City | 1oo2s3i1ujr4lmqp | 1060 / 1053 | +213 −217 (z −0.19) | flat; shipped |
  | A revealed Fellowship hides before playing a healing card | pjpt6fwls55eeqgo | 1033 / 1070 | +175 −189 (z −0.73) | flat; shipped |
  | Mirror of Galadriel heals only in Lórien (it was scored as a heal anywhere) | rr3kg73d54o3suty | 1057 / 1059 | +105 −106 (z −0.07) | bug fix, flat; shipped |
  | Politics steps in the order Gondor, Rohan, Elves, North, Dwarves | pp30st3bwjkb1r26 | 1019 / 1031, f3 1044 | +894 −970 over 3 families (z −1.76) | worse in all three families; not shipped |
  | Shipping set (first six together) | | 1128 / 1118 | +952 −823 (z +3.06) | win; shipped as a set |

  Probe: `scripts/probe-ai-1213.mjs`.

- **2026-12-12, five AI changes from one playtester's reports; all five ship.** Paired A/B on
  0d624cb, 2000 games per seed family, fresh base arm (FP wins vs the heuristic Shadow
  1041 / 1038; Shadow wins vs the heuristic FP 959 / 962, vs the human-like FP 1055 / 1061). No
  timeouts or gate failures in 32 000 games.

  | change | report | f1 / f2 | flips | verdict |
  |---|---|---|---|---|
  | FP: Strider hides without a die he needs and spends Muster, Army-Muster, Event, Character before Will of the West | sc9wydjtdm4mpdya | 1046 / 1040 | +303 −296 (z +0.29) | flat; shipped |
  | FP: Gwaihir / We Prove the Swifter split a Companion off only to wake a passive Nation or move an already-separated Companion somewhere useful | f9c0wf21kf34mol9 | 1059 / 1041 | +323 −302 (z +0.84) | flat; shipped |
  | FP: Book of Mazarbul / Fear! Fire! Foes! only when a Companion can reach the trigger region; King Brand's Men held once Dale is lost or the North has no Regulars | 012rs8spg5ovmr9j, iegsle0p8xu2huxz | 1079 / 1037 | +404 −367 (z +1.33) | shipped |
  | FP: the second figure of a two-figure muster is scored (Leader to an Army of 3+, ideally facing a Shadow Army; Regular by recruit score) | 416f0yisc0k6sh3x | 1060 / 1064 | +533 −488 (z +1.41) | shipped |
  | Shadow: a one- or two-unit Army-die move gives way to a move by an Army of 5+ scoring within 15 | bokhvoic9ovd79i9, abwcw73gb0i4r4vg | heur 935 / 977, hl 1058 / 1096 (Shadow) | heur +841 −850 (z −0.22), hl +920 −882 (z +0.90) | flat / positive; shipped |
  | FP set (first four together) | | 1058 / 1035 | +747 −733 (z +0.36) | flat; shipped as a set |

  The Shadow change is the opportunity-cost form of the 12-11 DRIBBLE knob, which banned
  straggler moves outright and stranded fresh musters. Probe: `scripts/probe-ai-1212b.mjs`.

- **2026-12-12, the Shadow passes over objectives it cannot take; shipped.** The first
  never-ending AI-vs-AI games (20000-action cap; seeds 1283, 101209 in the 12-11 batch, 1471
  on ac8c467 itself) all had the Shadow's plan aimed at a target it could never take while
  weakly held Strongholds stood untouched:
  - a City or Stronghold with 6+ defenders: the attack rule wants 2:1 and a stack holds ten;
  - a region a Free Peoples card bars (A Power too Great, Tom Bombadil) once the decks ran
    dry and the Shadow could no longer pay the two cards to lift it.

  The campaign target now skips both, plan objectives and the greedy pick alike. Paired A/B on
  ac8c467, 2000 games x 2 families, Shadow wins:

  | change | vs heuristic FP | vs human-like FP | games past turn 60 | verdict |
  |---|---|---|---|---|
  | base | 926 / 940 | 1049 / 1023 | 3 of 8000 (one timeout) | |
  | skip what can't be taken | 959 / 962 (flips +315 −261, z +2.25) | 1055 / 1061 (flips +295 −251, z +1.88) | 0 | **winner; shipped** |
  | plus "grind" (a full stack storms without 2:1 when the stacks around make 2:1) | 947 / 961 (z +1.70) | 1054 / 1060 (z +1.79) | 0 | adds nothing; not shipped |

  From turn 60 of the stalled games, every continuation now ends in a Shadow win by turn 77.
  Probe: `scripts/probe-ai-1212.mjs`.

- **2026-12-11, five AI changes from one playtester's 12-08 reports; four ship.** Paired A/B on
  5faa69c (5c73a27's AI), 2000 games per seed family, fresh base arm (FP wins vs the heuristic
  Shadow 1054 / 1045; Shadow wins vs the human-like FP 1089 / 1022).

  | change | report | f1 / f2 | flips | verdict |
  |---|---|---|---|---|
  | FP: while Gandalf the Grey guides and an Event die is up, a useful card (score ≥ 20) goes down before the Fellowship moves, paid with the Event die | y178o0xgvemqli34 | 1057 / 1018 | +558 −582 (z −0.71) | flat; shipped |
  | FP: Gandalf the White keeps a Companion in Fangorn while The Ents Awake is still live, unless the destination is threatened | dh6ymj47dwu9p1to | 1049 / 1047 | +128 −131 (z −0.19) | flat; shipped |
  | FP: a beaten Army retreats beside an empty Shadow Stronghold (Minas Morgul) | o2tevpm955gaxud7 | 1057 / 1059 | +80 −63 (z 1.42) | shipped |
  | the three FP changes together | | 1046 / 1046 | +631 −638 (z −0.20) | flat |
  | Shadow: Olog-hai / Half-orcs only on an Event die; the unit placed off a settlement | e3b5fsxvcnghmirn | heuristic 932 / 948 (z −0.83); human-like 1072 / 1036 (z −0.11) | | flat on both gates; shipped |
  | Shadow: an Army die never moves a 1–2 unit group except into an FP settlement | bokhvoic9ovd79i9, abwcw73gb0i4r4vg | heuristic z +1.17; human-like z +0.12 | | flat; **not shipped** (below) |

  - The one-straggler rule strands every fresh muster in its home Stronghold, and in seed 1283
    (human-like) the game never ended. The reported moves were musters merging into Moria's
    army, so a "merges are fine" exemption would undo the fix. The reports stay open for a
    rule built around opportunity cost instead (a big Army had a better move).
  - Two games hit the 20000-action cap (seeds 1283 and 101209), the first in ~336k A/B games.
    Both are AI-vs-AI deadlocks: a barring card (A Power too Great / Tom Bombadil) on the table,
    both decks empty so the Shadow cannot pay to lift it, a Fellowship that stopped moving, and
    Shadow armies shuffling beside weakly held unbarred targets. The base arms play both seeds
    to a Shadow win by turn 11; the knobs only change the path. Backlog.
  - Probe: `scripts/probe-ai-1211.mjs`.

- **2026-12-10, a batch of eleven AI changes from one playtester's ten reports (+1 from the backlog); seven ship.**
  Paired A/B on 91abb11, 2000 games per seed family; f3 = seed offset 200000 where f1 and f2
  disagreed. Gate counters 0 in all 44 runs.

  Free Peoples, FP wins vs the heuristic Shadow:

  | change | report | f1 / f2 / f3 | flips | verdict |
  |---|---|---|---|---|
  | base | | 1160 / 1141 / 1131 | | |
  | a Hunt hit is taken as Corruption, not a random Companion, unless 2/3 of the draws are fully used (and short of 12) | wtcflb16kqhtq566, uzr8ufwp1vcd6awl | 1142 / 1131 | +644 −672 (z −0.77) | flat; shipped |
  | Combat cards by the reporter's ranking and conditions | keo4yyhygo466vhv | 1161 / 1158 | +728 −710 (z 0.47) | flat; shipped |
  | no march into open ground beside a Shadow Army of 4+ and twice the arriving stack | j0trjdk30of313yu | 1144 / 1152 / 1143 | +224 −217 (z 0.33) | flat; shipped |
  | attack only a City or Stronghold, or the Witch-king or the Mouth of Sauron | vwqtzhmmsqntyknl | 1134 / 1168 / 1154 | +467 −443 (z 0.80) | flat; shipped |
  | no attack out of a Stronghold unless a VP target or a Nazgûl / Minion | w18v7jzq0rka7lnw | 1138 / 1141 / 1132 | +255 −276 (z −0.91) | flat; **not shipped**, the attack rule above already covers it |
  | the reporter's muster priority list | zukrucinrg4ajf0h | 1125 / 1076 | +722 −822 (z −2.54) | **loser; not shipped** |
  | muster rather than move while a Nation is At War and a recruit is possible | etryv891abm3cs2o, lxtu6buhrnrw202t | 1133 / 1112 | +305 −361 (z −2.17) | **loser; not shipped** |
  | the five flat ones together (the shipped four plus the Stronghold rule) | | 1102 / 1138 / 1115 | +1224 −1301 (z −1.53) | leans negative in all three families but inside the −2 line |

  Shadow, Shadow wins vs the heuristic FP (base 840 / 859) and the human-like FP (base 1123 / 1080 / 1125):

  | change | report | heuristic | human-like | verdict |
  |---|---|---|---|---|
  | Combat cards by the reporter's ranking; Words of Power on Gandalf, then Aragorn; Relentless Assault / Onslaught paid in full or not at all; a never-play card for the Witch-king's Sorcerer draw | 4vfehfgsv94igkct | 852 / 868 (z 0.53) | 1199 / 1075 / 1102 (z 0.95) | flat; shipped |
  | one Hunt die until Saruman, then three (four by Moria) | 78wwuxxrk1x7ofpf | 813 / 841 (z −1.08) | 1096 / 1131 (z 0.56) | not shipped; the next row is better |
  | three Hunt dice once Saruman is in play | 78wwuxxrk1x7ofpf | 912 / 935 (z 3.59) | 1103 / 1110 / 1138 (z 0.45) | **winner; shipped** |
  | both together, as shipped | | 935 / 925 (z 3.88) | 1146 / 1218 (z 3.87) | **+161 and +161 of 4000** |

  - As shipped, the Shadow ranking keeps two earlier report fixes it would have undone: Deadly
    Strife and Desperate Battle still use the hit-counting rule (3w0r36515c5d2q6w), and Devilry
    of Orthanc is not played on fewer than three dice (2dmygxizop2powe2). The "both together"
    row was measured with those two in.
  - Tom Bombadil is held once the Shire has fallen (vvy5q3p4ep6nm0b1). It changed none of 40
    smoke games, so it ships on its probe.
  - Against CWOTR (60 FP-side games), the four shipped FP changes: 44 → 42, flips +10 −12 (z −0.43), so neutral.
  - Probe: `scripts/probe-ai-1210.mjs`.

- **2026-12-09, four FP report fixes from one playtester, all shipped.** Paired A/B on a8fd97f,
  FP wins vs the heuristic Shadow, 2000 games per seed family. Gate counters 0 in all 22 runs.

  | change | report | f1 / f2 / f3 | flips | verdict |
  |---|---|---|---|---|
  | base | | 1143 / 1153 / 1154 | | |
  | an Elven Ring turns a die into an Army die when an at-war FP Army stands beside a Shadow-held Stronghold with no Shadow Army in it | 0fzsftnvb7ub1iud | 1149 / 1157 | +25 −15 (z 1.6) | positive in both families; shipped |
  | with one Settlement to muster in, take the Elite and not a lone Leader (the three figures used to tie, and noise picked) | rascx2kwdb4i7oed | 1141 / 1157 | +49 −47 | flat; shipped |
  | no FP muster into a Stronghold already holding 5+ units while another place is free | bjaorj7zt5c8g0h0 | 1155 / 1128 / 1163 | +342 −346 (z −0.15) | flat over 6000; shipped |
  | a retreating FP Army takes a Fortification (Osgiliath, Fords of Isen) when one is offered | blbi9p5wanbknz6d | 1144 / 1154 | +213 −211 | flat; shipped |

  - f3 run for the Stronghold-cap fix only: f1 +12, f2 −25 (z −1.58) disagreed; f3 +9.
  - Against CWOTR (60 FP-side games), all four together: 43 → 44, flips +8 −7, so neutral.
  - Probe: `scripts/probe-ai-1209.mjs`.

- **2026-12-08, four FP report fixes from one playtester.** Paired A/B on 270e784 (adca959's AI),
  FP wins vs the heuristic Shadow, 2000 games per seed family. Gate counters 0 in all 24 runs.

  | change | report | f1 / f2 / f3 | flips | verdict |
  |---|---|---|---|---|
  | base | | 1153 / 1133 / 1160 | | |
  | Shield-wall (Faramir's Rangers) stays in hand when the Army has 1 Health or less, since it cancels a hit only when two land | q0ljwtmibwy798vp | 1150 / 1137 | +152 −151 | flat; shipped |
  | Wisdom of Elrond ranks Gondor, Rohan, the North, the Dwarves (was: first listed, the Dwarves) | dzsllgpjerggwvvr | 1173 / 1168 | +288 −233 (z 2.4) | **+55 of 4000; shipped** |
  | Rohan recruit cards (Riders of Théoden, Éomer) take Helm's Deep, then Edoras, while there is room | w97su37y6buah38k | 1152 / 1148 | +127 −113 | flat; shipped |
  | at Progress 1+ with Shadow Army or Nazgûl in or next to the Fellowship, declare toward Mordor clear of them | si7lu8rdr28mxa3s | 1131 / 1129 / 1166 | +134 −154 (z −1.2) | flat over 6000; shipped separately |

  - f3 = seed offset 200000, run for the declare fix because f1 (z −2.14) and f2 (z −0.41) disagreed.
  - Against CWOTR (60 FP-side games), the first three together: 41 → 44, flips +4 −1, so neutral to good.
  - The declare fix on top (2026-12-09): CWOTR 44 → 43, flips +0 −1, so neutral; shipped as the report's fix.
  - Not changed: drawing with six cards in hand (report 4l31jnp3i0kgt45m). Of 400 random hands only
    3 drew at all, each with no useful card, so a draw-penalty knob changed nothing.
  - Probe: `scripts/probe-ai-1208.mjs`.
- **2026-12-06, five FP report fixes, all flat; shipped by John's call.** Paired A/B on
  8c06bef plus the retreat rule, FP wins vs the heuristic Shadow, 2000 games per seed family.

  | change | report | f1 / f2 | flips | verdict |
  |---|---|---|---|---|
  | base | | 1138 / 1138 | | |
  | Gandalf the Grey is not the Hunt casualty while the Wizard's Staff is on the table | u9n5tlpyfxsvmy41 | 1134 / 1135 | +14 −21 | flat; shipped |
  | Help Unlooked For stays in hand when every attack it offers is outmatched | 33cvnu5qx834ecl2 | 1152 / 1127 | +105 −102 | flat; shipped |
  | an attack's strength counts only units of Nations At War | y8goiziqkbfoa995 | 1131 / 1141 | +32 −36 | flat; shipped |
  | with a Shadow-held Moria, Dol Guldur or Gundabad on the way and Progress to pass it, declare beyond it | c9fcvvwlkh391rf2 | 1140 / 1136 | +16 −16 | flat; shipped |
  | at Progress 0 in an FP City or Stronghold, declare in place if it heals or activates, even next to a Shadow Army | 7pr4b83n282x62sh | 1138 / 1135 | +24 −27 | flat; shipped |

  - John's call (2026-12-06): ship flat fixes that cure the reported behaviour.
  - Against CWOTR (60 FP-side games), all five together: 41 → 41, flips +3 −3, so neutral.
  - The Leader-nationality half of y8goiziqkbfoa995 is the documented rules-spec deviation
    ("Free Peoples Leaders are not per-Nation"), unchanged.
  - Leave-one-out (2026-12-07, same base and families): all five together 1153 / 1133 vs
    base 1138 / 1138, flips +187 −177, so the combination does not lose. Dropping any one
    fix never helped: Staff 0 / −1, Help Unlooked For −24 / +1 (f1 z −2.33, the card hold
    is pulling its weight), At War +5 / −3, Moria 0 / 0, in-place −7 / −1. Nothing reverted.
    Gate counters 0 in all 12 runs.
  - Probe: `scripts/probe-ai-1206.mjs`.
- **2026-12-05, the FP west: far marches and retreat destinations.** Report
  ovvqr38c2w4nls4k: the Grey Havens' Elite and Leader stepped to Harlindon (an Army die's
  second move, "one region closer" to an empty Minas Morgul twelve away); the North
  retreated from the Shire to Evendim, not Tower Hills (the first legal region). Paired
  A/B on aff7339, FP wins vs the heuristic Shadow, 2000 games per seed family. Every gate
  counter was 0 in all 16 runs.

  | change | f1 / f2 / f3 | flips | verdict |
  |---|---|---|---|
  | base | 1120 / 1150 / 1135 | | |
  | no campaign pull for an FP Army more than 6 regions from the target | 1158 / 1145 / 1161 | +639 −580 (z 1.7) | **+59 of 6000; shipped** |
  | retreat scored: +20 joins a friendly Army, +5 per VP of each adjacent own Settlement, −5 per adjacent enemy Army | 1121 / 1143 | +98 −104 | flat; **shipped 2026-12-06 by John's call** |

  - f3 = seed offset 200000, run because f1 and f2 disagreed.
  - Against CWOTR (60 FP-side games): 39 → 40, flips +3 −2, so neutral.
  - The retreat rule shipped 2026-12-06 by John's call, as the fix for the report. Against
    CWOTR (60 FP-side games): 40 → 41, flips +1 −0.
  - Probe: `scripts/probe-ai-1204.mjs`.
- **2026-12-04, the FP garrison after a win next to its Stronghold, flat; shipped
  2026-12-05 by choice.** Report 1zp3b5jd1fucxkkx: Minas Tirith beat Lossarnach and
  advanced all but one Regular, with ten Shadow Regulars and the Witch-king in Osgiliath.
  Paired A/B on b3d70df, FP wins vs the heuristic Shadow, 2000 games per seed family.
  Every gate counter was 0 in all 12 runs.

  | change | f1 / f2 | flips | verdict |
  |---|---|---|---|
  | base | 1131 / 1137 | | |
  | keep home hits × walls ≥ the biggest adjacent Shadow Army | 1118 / 1149 | +70 −71 | flat |
  | …≥ half of it | 1120 / 1150 | +63 −61 | flat; **shipped** |

  - Elites stay first (two hits each). The Army just beaten doesn't count, and a
    Stronghold's walls double the garrison.
  - John chose to ship the half version for the human opponent: log mining
    (2026-08-30) found that walking into an emptied Stronghold was the biggest human
    exploit of the FP AI. Against CWOTR (60 FP-side games) 39 → 39, no flips.
    Probe: `scripts/probe-ai-1204.mjs`.
- **2026-12-03, FP heroes and weak Armies, flat; shipped 2026-12-04 by choice.** Report usbyp13ftve00rym: the FP AI
  flew Gandalf the White to a lone Regular in the Carrock and lost him there. Paired A/B
  on e368d09, FP wins vs the heuristic Shadow, 2000 games per seed family. Every gate
  counter was 0 in all 16 runs.

  | change | f1 / f2 | flips | Gandalf the White killed (of 4000) | verdict |
  |---|---|---|---|---|
  | base | 1135 / 1136 | | 566 | |
  | no join bonus (18) into a vulnerable Army, any Companion | 1132 / 1138 | +89 −90 | 506 | flat |
  | Gandalf the White or Aragorn leaving a vulnerable Army scores 30 | 1134 / 1129 | +65 −73 | 445 | flat |
  | both | 1131 / 1137 | +127 −130 | 405 | flat |

  - Vulnerable: a Shadow Army that can reach the region within two steps has at least
    twice the FP Army's hits (Regular 1, Elite 2; doubled in an FP Stronghold).
  - The rules save Gandalf (566 → 405 deaths) but are worth no wins in self-play.
    Not shipped at first; on 2026-12-04 John chose to ship both anyway, for the human
    opponent. Against CWOTR (60 FP-side games) 40 → 39, one flip, so neutral. Probe:
    `scripts/probe-ai-1204.mjs`.
  - Limits: the heuristic Shadow does not hunt heroes on purpose, so a human may
    punish this more. Aragorn enters play in about 2 games per 1000, too few to measure.
- **2026-11-28, two player reports on the FP AI.** Paired A/B on 2e542a1, FP wins vs
  the heuristic Shadow, 2000 games per seed family. Every gate counter was 0 in all
  runs.

  | change | f1 / f2 / f3 | flips | verdict |
  |---|---|---|---|
  | Ents Awake at 90 when Saruman is alone in Orthanc | 1133 → 1130, 1101 → 1100 | +13 −17 | flat: rarely arises |
  | …plus 60 against an Orthanc garrison of 1–2 units | 1133 → 1134, 1101 → 1135, 1123 → 1152 | +315 −251, z 2.7 | **+64 of 6000; shipped** |
  | Palantír discard at 45 by Will of the West | 1133 → 1126, 1101 → 1102 | +81 −87 | flat |
  | …plus 40 by die + Elven Ring | 1133 → 1128, 1101 → 1100 | +160 −166 | flat |

  - Reports xwtcu1kv2lrk63a8 (Ents never used against Saruman) and 6j5q27p4x7i2hvcr
    (the Palantír never discarded).
  - f3 = seed offset 200000, run because f1 alone was flat.
  - Against CWOTR (60 FP-side games, `spar/fp.sh`): 41 → 40, one flip, so neutral.
- **2026-11-23, the leader's remaining habits, all rejected.** These ran on the
  shipped code (453a7bd, Voice at half weight) against a fresh baseline: 2000
  games × f1 / f2. Base Shadow wins were 867 / 899 vs the heuristic FP and
  1156 / 1142 vs the human-like FP. Base FP wins vs the heuristic Shadow were
  1133 / 1101. Every gate counter was 0 in all 28 runs.

  | change | result (f1 / f2) | flips | verdict |
  |---|---|---|---|
  | Shadow draws (score 30, not 12) at ≤ 4 cards | Shadow 881 / 890 heur, 1125 / 1114 human-like | +560 −555 heur, +611 −670 human-like | flat, slightly worse vs human-like |
  | FP declares at Progress ≥ 2, gain ≥ 2 | FP 1104 / 1111 | +244 −263 | flat to worse |
  | FP declares at Progress ≥ 1, gain ≥ 1 | FP 1097 / 1114 | +386 −409 | flat to worse |
  | FP Elven Ring → Character die while hidden (40) | FP 1150 / 1123 | +916 −877 (z ≈ 0.9) | flat, as on 2026-11-07 |

  - No change shipped and none went to CWOTR.
  - The declare knobs did change play. Push-declares went from ~1,600 per 1,000
    games to ~2,000 (Progress 2) and ~2,550 (Progress 1). The extra declares
    won nothing.
  - Of Normal's habits, only the Voice of Saruman difference paid in our game.
- **2026-11-23, testing the leader's habits as heuristic changes.** Each habit got a
  paired A/B: 2000 games × 2 seed families × both FP yardsticks, Shadow wins, base
  826 / 801 against the heuristic FP and 1111 / 1093 against the human-like FP.

  | change | heuristic FP | human-like FP | verdict |
  |---|---|---|---|
  | Hunt: 1 die before Mordor | 706 / 702 | 1024 / 1026 | loses (z −2.2 to −4.2) |
  | Hunt: 1 die in Mordor | 760 / 752 | 1072 / 1041 | loses (z −2.4 to −4.5) |
  | Voice of Saruman off | 850 / 873 | 1108 / 1131 | +131, one dip |
  | Voice of Saruman at half weight | 847 / 867 | 1134 / 1121 | **+138, up in all four; shipped** |

  - Against CWOTR, half weight was neutral: 63 → 60 of 90 Shadow games, z −0.48.
    `spar-cwotr.mjs --side sh` plays only our-Shadow seeds.
  - A leader's habit is a hypothesis, not a fix. Normal's light Hunt works inside
    Normal's game, not ours.
  - The soak also caught an offered-then-refused card move (sh-str-09 into Lórien
    under A Power too Great), now fixed.
- **2026-11-21, vs CWOTR (trained locally, 400 × 320 games), 60 seeds, our side
  alternating:**

  | our bot | as FP | as Shadow | total |
  |---|---|---|---|
  | heuristic, client v1 | 14/30 | 27/30 | 41/60 |
  | heuristic, client v2 | **21/30** | 26/30 | 47/60 |
  | search `--search-mix 0.5`, client v2 | 22/30 | 20/30 | 42/60 |

  The client changes from v1 to v2 count (FP z 2.11):
  - Hunt-damage reductions are mapped.
  - An unmatched pick asks our AI for its next choice instead of taking option 0.
  - The Fellowship phase falls back to `done`.
  - Card questions get defaults.

  Against an opponent it does not model, the playout search did not help: 47 → 42
  overall, z −1.09; as Shadow z −1.90. This is the same verdict as A/B 5 in
  `ai-search-plan.md`. Our local CWOTR is weaker than the tournament's (that one
  drew 20–20 with us), but it is an honest yardstick that is not us.
- **2026-11-21, iteration 0 (`net0`: 40k noisy-heuristic games, 1.1M positions,
  h1 128):**
  - Held-out log-loss was 0.629 against a base rate of 0.693, after the first
    epoch. Every later epoch overfit: train 0.48, held-out up to 0.81. With 40k
    games of labels the net memorises games, not positions.
  - Paired A/Bs:

    | player | vs | heuristic | `net0` |
    |---|---|---|---|
    | net Shadow (margin 0.02) | heuristic FP | 86 | 87 |
    | net Shadow (margin 0.02) | human-like FP | 116 | 93 (z −2.41) |
    | net FP (margin 0.02) | heuristic Shadow | 114 | 98 (z −1.62) |
    | net Shadow (margin 0.08) | human-like FP | 116 | 107 |
    | net FP (margin 0.08) | heuristic Shadow | 114 | 114 |

  - At margin 0.02 the net overruled half of the decisions it saw, and lost. At
    0.08 it was neutral. A better predictor of the winner is not yet a better
    judge *between candidate moves*.
  - `net0b`: 100k games, 40% of positions, h1 64, L2 1e-4. Held-out 0.645, and
    no longer overfitting (train 0.60). Margin 0.08:

    | player | vs | heuristic | `net0b` | z |
    |---|---|---|---|---|
    | net Shadow | human-like FP | 116 | 109 | −0.73 |
    | net FP | heuristic Shadow | 114 | 118 | 0.43 |
    | net Shadow | heuristic FP | 86 | 99 | 1.52 |

    Neutral within noise. **Iteration 0 gives no player gain.**
  - Generating iteration 1 with the net player costs ~6 s/game, so ~17 h per
    10k games on one core. With no gain from iteration 0, the loop is parked.
- **2026-11-21, where the leaders differ (`scripts/protocol-agree.mjs`).** At
  Normal's (1st place) decisions in the tournament logs, our heuristic picks the
  same option 42% of the time as FP and 24% as Shadow.
  - Shadow, commonest differences:
    - Normal recruits with Muster dice where we take Voice of Saruman.
    - Normal puts **1** Hunt die where we put 2.
    - Normal draws a card where we play one.
  - FP, commonest differences:
    - Normal draws where we play.
    - Normal recruits.
    - Normal **declares** where we end the Fellowship phase.
    - Normal uses Elven Rings.

  These are hypotheses for heuristic A/Bs, measured against both yardsticks and
  CWOTR. They do not show that Normal is right at each decision.

  The tool also found a client bug: with no die named, the client took the first
  matching die, often a Will of the West. It now pays as our engine does: plain
  face, then Army/Muster, Will last.
- **2026-11-21:** CWOTR built and training locally: 400 iterations × 320 games,
  2 threads. The client plays it end to end. First games, against the *untrained*
  CWOTR (`prior`, its strategy-guide formula), went to the Shadow almost every
  time whichever side we had. Our Free Peoples lose to corruption around turn 10,
  so the Free Peoples side is where to look.
- **2026-11-21:** encode / valueNet / netPlayer / selfplay-gen / train-value-net
  built. Smoke-tested: the inference module matches the trainer exactly, and the net
  controller runs gate-clean. Iteration 0 is running: 40,000 noisy-heuristic games
  (seeds 1,000,001+) → `net0`, then A/Bs on f1.
