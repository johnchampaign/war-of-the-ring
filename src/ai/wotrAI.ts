// Heuristic AI (v1). A synchronous chooser over the SAME action vocabulary as a
// human, scoring legal actions toward each side's win condition and resolving
// pending choices sensibly. It reads only public information (the redacted view):
// region contents, the Fellowship's public Corruption/Progress, dice — never the
// opponent's hand or the RNG. Deterministic given the passed rng (tie-breaks).
//
// Strategy in brief:
//  - FP: push the Fellowship toward Mordor while keeping Corruption survivable
//    (declare to advance the figure, enter Mordor, hide when revealed; trade a
//    Companion for Corruption only in the danger zone); heal via events.
//  - Shadow: allocate the Hunt hard, mobilize nations to War, muster and press
//    attacks on Free Peoples Cities/Strongholds for Military-victory VP.
import type { GameState, Side, RegionId, Nation } from '../engine/types';
import type { WotrAction, MoveSel } from '../adapter/wotrAction';
import type { Rng } from 'digital-boardgame-framework';
import { REGIONS, levelOf, characterDef, sideOfNation, characterSide, EVENT_BY_ID } from '../engine/data';
import { unitCount, forceUnitCount, forceLeadership, STACKING_LIMIT, splitBlockReason, fellowshipRegion, armySide, ownNationsIn, type Force } from '../engine/armies';
import { sortieForce, heroicDeathForce } from '../engine/combat';
import { MORDOR_ENTRANCES, separationActivates, separationDestinations, separationRange } from '../engine/fellowship';
import { characterDestinations } from '../engine/charMove';
import { cardSplitBlockReason, dreadfulSpellsBestDice, stormcrowNations, wosesFitsWhole, wosesMoveFits } from '../engine/handlers/index';
import { combatModsFor, type CombatMods } from '../engine/combatCards';
import { SH_FORCE_DISCARD_UNLOCKS } from '../engine/persistent';
import { getHandler } from '../engine/handlers/registry';
import { huntRerollSources } from '../engine/hunt';
import { canBringAragorn, canBringGandalfWhite } from '../engine/fellowship';
import { companionGroupDestinations, CARD_COMPANION_MOVE_OPTS } from '../engine/charMove';

// ————— Fellowship plan (docs/ai-fellowship-plan.md) ————————————————————————
// A small, explicit machine that BIASES the scorer for a handful of Fellowship
// actions instead of reweighting them globally. Pure function of the state —
// recomputed each decision, never stored — reading only what the FP player sees.
//
// Stage 1 (RUN) was built, measured and reverted — see score → moveFellowship.
// Stage 2 (this build): HEAL. The Fellowship is RESTING in an unconquered FP
// City/Stronghold: it declares in place each Fellowship phase (−1 Corruption,
// p.39, and it stays Hidden) and does NOT move in between — every action-phase
// move is a Hunt roll that undoes the rest, and the banked Progress is thrown
// away by the next in-place declare anyway. Hysteresis without memory: enter at
// Corruption ≥ 4 (the existing heal-declare threshold); once here with no
// Progress banked (i.e. we rested last turn) keep resting down to 2, then leave.
export type FellowshipPlan = 'HEAL' | null;
export function fellowshipPlan(state: GameState): FellowshipPlan {
  const fs = state.fellowship;
  if (fs.mordor !== null || !isHealSettlement(state, fs.location)) return null;
  if (fs.corruption >= 4) return 'HEAL';
  // Exit threshold: rest all the way down to 1 (measured: exiting at 2 lifted
  // Ring wins +8% pooled over two seed families but the healed Fellowship then
  // died on the Track nearly as often as it won — corruption deaths +8%).
  if (fs.corruption >= 2 && fs.progress === 0) return 'HEAL';
  return null;
}

const HEAL_EVENTS = new Set(['fp-char-09', 'fp-char-10', 'fp-char-12', 'fp-char-13']);
const CORRUPT_EVENTS = new Set(['sh-char-08', 'sh-char-12']);
const ENTS_CARDS = new Set(['fp-char-19', 'fp-char-20', 'fp-char-21']); // The Ents Awake: Treebeard, Huorns, Entmoot
const HUNT_TILE_CARDS = new Set(['sh-char-05', 'sh-char-06', 'sh-char-07', 'sh-char-08b', 'sh-char-09']);
/** The Fellowship stands in, or its road within the Progress banked runs through, an
 *  unconquered Shadow Stronghold (Moria, Minas Morgul, the Morannon). */
function revealHitsShadowStronghold(state: GameState): boolean {
  const fs = state.fellowship;
  const exit = MORDOR_ENTRANCES.reduce((b, e) => (dist(fs.location, e) < dist(fs.location, b) ? e : b), MORDOR_ENTRANCES[0]!);
  return (['moria', 'minas-morgul', 'morannon'] as RegionId[]).some((x) => settlementCtrl(state, x) === 'shadow'
    && dist(fs.location, x) <= fs.progress && dist(fs.location, x) + dist(x, exit) === dist(fs.location, exit));
}
const SPECIAL_TILE_CARDS = new Set(['sh-char-01', 'sh-char-02', 'sh-char-03', 'sh-char-04']); // Shelob's Lair, The Ring is Mine!, On, On They Went, Give it to Uss!
const FP_NATIONS_AI: Nation[] = ['dwarves', 'elves', 'gondor', 'north', 'rohan'];
/** The Free Peoples still hold a die that could advance a passive Nation by Muster. */
function fpCanMusterPassive(state: GameState): boolean {
  if (FP_NATIONS_AI.every((n) => state.nations[n].active)) return false;
  return state.dice.fp.some((d) => d === 'muster' || d === 'armyMuster' || d === 'will');
}
/** The Free Peoples still hold a die that moves the Fellowship this turn. */
function fpCanStillMoveFellowship(state: GameState): boolean {
  return state.dice.fp.some((d) => d === 'character' || d === 'will');
}
/** Some region next to the Fellowship is farther from Mordor than where it stands. */
function cruelWeatherSetsBack(state: GameState): boolean {
  const loc = state.fellowship.location;
  return (REGIONS[loc]!.adjacency as RegionId[]).some((r) => toMordor(r) > toMordor(loc));
}
/** After paying for a Character card now, the Shadow still holds a die that can play one. */
function shadowKeepsCardDie(state: GameState): boolean {
  return state.dice.shadow.filter((d) => d === 'event' || d === 'character').length >= 2;
}
const SHADOW_CHARS = new Set(['witch-king', 'saruman', 'mouth-of-sauron']); // the rest are FP Companions

export function chooseAction(state: GameState, actor: Side, legal: WotrAction[], rng: Rng): WotrAction {
  if (legal.length === 1) return legal[0]!;
  recruitPlaces = new Set(legal.flatMap((a) => (a.kind === 'recruitUnit' && !a.nazgul ? [a.region] : []))).size;

  // --- pending choices (combat / hunt) ---
  if (state.pendingChoice) return resolveChoice(state, legal);

  // --- hunt allocation (Shadow): two dice every turn before Mordor, the Hunt Box maxed
  //     on the Mordor Track. ---
  if (state.phase === 'huntAllocation') {
    const opts = legal.filter((a) => a.kind === 'allocateHunt') as Extract<WotrAction, { kind: 'allocateHunt' }>[];
    if (!opts.length) return legal[0]!;
    const lo = Math.min(...opts.map((a) => a.dice)), hi = Math.max(...opts.map((a) => a.dice));
    const fs = state.fellowship;
    // FLAT TWO before Mordor (2026-10-29, reports 5i1q2c330h0z1367 / 2h56386u064a365t:
    // "if it's good to place more dice in the Hunt box, then presumably it would
    // *always* be good"). It was. The rule it replaced spent 2 only while the hidden
    // Fellowship was on the road within six regions of the Morannon at Progress < 4,
    // and 3 at Progress 4+ — and the Progress rungs never changed a game (dropping
    // them replayed the base games exactly). Measured, 2000 games x 2 families,
    // Shadow wins:
    //   vs the heuristic FP  500 / 530 -> 720 / 729
    //   vs the human-like FP 744 / 795 -> 900 / 887
    // Corruption wins carry it (heuristic 483 -> 694). Also measured: the old rule
    // plus Moria's road (a reveal through a Shadow-held Moria, as the report suggested)
    // — 692 / 659, 834 / 880: better than the old rule, short of a flat two.
    // The old note here ("a flat 2-per-turn baseline gave Shadow 105/300 vs 143/300
    // for spending nothing") was a 300-game self-play test of a far weaker AI; it no
    // longer held.
    // Off the Track only the first success of a Hunt roll counts (Eyes aside), so past
    // three dice the returns collapse (report 4d4w4o4f2h310z5l: 5 dice before Mordor).
    // Once Saruman is in play, three (report 78wwuxxrk1x7ofpf). Measured, 2000 games a
    // family, Shadow wins: vs the heuristic FP 840 / 859 -> 912 / 935; vs the human-like
    // FP 1123 / 1080 / 1125 -> 1103 / 1110 / 1138. The report's fuller plan (one die until
    // Saruman, then three, four past Moria) measured 813 / 841 vs the heuristic FP.
    const raw = fs.mordor !== null ? hi : state.characters.entered.includes('saruman') ? 3 : 2;
    // On the Mordor Track the Ring is the clock, so max out — but only to what a
    // roll can USE. A Hunt roll rolls `Math.min(5, hunt.box)` dice (hunt.ts), so a
    // 6th/7th die is STRICTLY wasted: it cannot help the Hunt, it only disarms us
    // (player report: the AI dumped SEVEN and nearly had no actions). Holding back
    // BELOW 5 in Mordor was also measured and it loses — the Ring gets through.
    // Re-measured 2026-11-23 against today's AI, because the tournament leader (Normal)
    // puts ONE die in on the Mordor Track and 1-2 before it. 2000 games x 2 families,
    // Shadow wins (base 826 / 801 heuristic FP, 1111 / 1093 human-like):
    //   1 die in Mordor    760 / 752, 1072 / 1041 (z -2.4 to -4.5)
    //   1 die before it    706 / 702, 1024 / 1026 (z -2.2 to -4.2)
    // Both lose for our Shadow; the flat two and the Mordor max stand.
    const HUNT_ROLL_CAP = 5;
    const target = Math.min(raw, HUNT_ROLL_CAP);
    const want = Math.max(lo, Math.min(hi, target));
    return opts.reduce((best, a) => (Math.abs(a.dice - want) < Math.abs(best.dice - want) ? a : best), opts[0]!);
  }

  // --- fellowship phase (FP): enter Mordor > declare when advanced > skip ---
  if (state.phase === 'fellowship') {
    const enter = legal.find((a) => a.kind === 'enterMordor');
    // UNCONDITIONAL, and measured to be right (2026-08-24). Player report: "if you
    // are at 6 corruption, no companions, you ought to abandon the ring game and
    // push for a military win" — does the AI weigh its odds before the one-way door?
    // It does not, and gating it does not pay. Two 2000-game A/Bs (2 seed families)
    // against the 1089/2000 baseline:
    //   refuse at Corruption >= 8       : FP 1090 (+1), Ring 1004 (unchanged) — the
    //     gate only relabels the death: corruption deaths -9, Shadow military +9.
    //   refuse at <=1 Companion & Corr>=3: FP 1083 (-6), Ring 1004->986, FP military
    //     85->96. It DOES produce the requested pivot, and the pivot loses: the Ring
    //     wins it forfeits outnumber the military wins it buys.
    // Why: the FP AI's military conversion is only 85/2000 (4.2%) — 92% of its wins
    // are the Ring — so even a grim Mordor run beats what it can do with the board.
    // "Abandon the Ring" cannot be right until FP military play is much stronger;
    // that is the real gap, not the entry decision. Entry telemetry also inverts the
    // report's premise: Corruption is the weaker signal, Companions the stronger one
    // (Corr 7 with 6 Companions = 75% Ring; Corr 3 with <=1 Companion = 0%).
    if (enter) return enter;
    // Declare when advanced. Normally push toward Mordor (the target closest to
    // Morannon). BUT when Corruption is climbing, declaring in an unconquered FP
    // City/Stronghold HEALS 1 Corruption (rulebook p.39) — the FP's main way to
    // survive the Hunt race. Prefer such a heal-spot (closest to Morannon, so we heal
    // AND keep the most ground). Analysis: the FP AI was losing the corruption race
    // even vs a random Shadow because it never healed — it just rushed to Mordor.
    const declares = legal.filter((a): a is Extract<WotrAction, { kind: 'declareFellowship' }> => a.kind === 'declareFellowship');
    // REJECTED 2026-10-27 (player report 5i1q2c330h0z1367: drop the Progress-keyed
    // rules below and declare from first principles). Both proposed replacements were
    // built — each counting the Hunt re-roll sources at the target (Shadow Stronghold,
    // Shadow Army, Nazgûl), keeping the declare at a Mordor entrance and past a
    // Shadow-held Moria — and A/B'd as FP wins vs the heuristic Shadow, 2000 games
    // per family (base 1500 / 1470):
    //   A, sparing: declare only to FEWER re-roll sources, or to heal in place:
    //     1459 / 1417 (-41 / -53)
    //   B, greedy: the target nearest Mordor with no MORE sources, never leaving an
    //     FP settlement for open ground at equal sources: 1436 / 1425 (-64 / -45)
    // Both lose on Corruption (Shadow corruption wins 483/511 -> 515-570): the
    // Progress rules time the declare to the Hunt pool, which a re-roll count alone
    // cannot see. Keep them until a tested replacement wins.
    // Nearest to the Morannon wins; a TIE goes to the target farther from the
    // Shadow's pieces (Armies, Nazgûl, Shadow-held Strongholds — where the Hunt's
    // re-rolls and the next turn's pounce come from), then to one adjacent to a
    // heal spot. Ties used to fall to list order (player report, 2026-09-08:
    // "declared in N Anduin Vale. I'm not sure why it didn't choose Parth
    // Celebrant. It's just as close to Mordor; a reveal won't send you thru Dol
    // Guldur; and you have Lorien and Gondor as healing options").
    const threatDist = (t: RegionId): number => {
      let best = 3; // beyond 3 regions the difference stops mattering
      for (const id of Object.keys(state.regions) as RegionId[]) {
        const r = state.regions[id]!;
        const threat = armyHere(state, id, 'shadow') || r.nazgul > 0
          || (REGIONS[id]?.settlement === 'Stronghold' && settlementCtrl(state, id) === 'shadow');
        if (threat) best = Math.min(best, dist(t, id));
      }
      return best;
    };
    const healAdjacent = (t: RegionId): boolean => (REGIONS[t]?.adjacency ?? []).some((a) => isHealSettlement(state, a));
    const closestToMordor = (cands: typeof declares) => cands.reduce((best, a) => {
      const da = toMordor(a.target), db = toMordor(best.target);
      if (da !== db) return da < db ? a : best;
      const sa = threatDist(a.target), sb = threatDist(best.target);
      if (sa !== sb) return sa > sb ? a : best;
      return healAdjacent(a.target) && !healAdjacent(best.target) ? a : best;
    }, cands[0]!);
    // A declared position feeds the Hunt: ending in a region with a Shadow
    // Stronghold, a Shadow Army, or Nazgûl grants the Shadow a failed-die re-roll
    // on every Hunt there (huntRerollSources) — never end a heal-declare in one
    // (player report: the AI declared in Moria and handed the Shadow a re-roll).
    const noRerolls = (t: RegionId): boolean => huntClean(state, t);
    // NB no Progress requirement. Declaring IN PLACE at Progress 0 is legal precisely
    // so a Fellowship sitting in a friendly City/Stronghold can rest and heal (p.39),
    // and `declares` only ever contains targets already within Progress — so a
    // progress>=2 gate here bought no safety and created a DEADLOCK: high Corruption
    // stopped the pushing, Progress stayed at 0, the gate then refused the rest-heal,
    // Corruption never came down and the Fellowship froze for good. Instrumented over
    // 200 games: 249 legal rest-heals refused, in 50 of them (a quarter of all games).
    // HEAL (fellowshipPlan): keep rest-declaring down to Corruption 2, not just
    // while ≥ 4 — the hysteresis half of the plan's heal state.
    // In an unconquered Free Peoples City or Stronghold with no Progress banked, declaring
    // in place costs nothing — the figure doesn't move — and heals 1 Corruption (or rouses
    // a passive Nation), even under siege (report 7pr4b83n282x62sh: a besieged Lórien, where
    // the re-roll test below turned the heal down).
    if (state.fellowship.progress === 0 && isHealSettlement(state, state.fellowship.location)) {
      const loc = state.fellowship.location, nat = REGIONS[loc]!.nation as Nation;
      const here = declares.find((a) => a.target === loc);
      if (here && (state.fellowship.corruption > 0 || !state.nations[nat].active)) return here;
    }
    // …but never by throwing away two or more steps of banked Progress: with Progress 2 and
    // Corruption 5 it declared back in Rivendell to heal one (report 8yyk8jwcqx6hf1v0).
    // Measured, FP wins: 1055/1062 -> 1052/1066 of 2000 per seed family (z -0.26, +0.35).
    if (declares.length && (state.fellowship.corruption >= 4 || fellowshipPlan(state) === 'HEAL')) {
      const heals = declares.filter((a) => isHealSettlement(state, a.target) && noRerolls(a.target)
        && declareWaste(state, a.target) <= 1);
      if (heals.length) return closestToMordor(heals);
    }
    // The entrances (Morannon / Minas Morgul) are always worth declaring at —
    // entering Mordor requires the declared figure to stand there.
    const entries = declares.filter((a) => MORDOR_ENTRANCES.includes(a.target));
    if (entries.length) return closestToMordor(entries);
    // ESCAPE a re-roll region: the Hunt re-rolls against the Fellowship's LAST
    // KNOWN position, so a figure left standing with a Shadow Army / Nazgûl (e.g.
    // after a reveal there) feeds every Hunt until it declares somewhere clean. Any
    // clean target within Progress that loses no ground toward Mordor is worth it
    // (player report: Progress 3, sat in a region with a Shadow Army and Nazgûl,
    // "should've declared somewhere empty so it could move without hunt re-rolls").
    if (!noRerolls(state.fellowship.location) && state.fellowship.progress >= 1) {
      // …and only where it costs no ground. Declaring spends the Progress banked, so the
      // hidden Fellowship already stands, in effect, `progress` regions nearer Mordor than
      // its figure: a sideways declare from Hollin into North Dunland threw a move away
      // (report 2y286d0n141g4q45).
      const here = toMordor(state.fellowship.location) - state.fellowship.progress;
      const clean = declares.filter((a) => a.target !== state.fellowship.location && noRerolls(a.target) && toMordor(a.target) <= here);
      if (clean.length) return closestToMordor(clean);
    }
    // Fellowship-plan BANK (stage 3, tried and REVERTED 2026-08-16): suppress this
    // distance declare while Corruption <= 3 and the gates are > 2 steps beyond
    // the bank — "travel hidden, accumulate". Two seed families x 2000 games on
    // top of the shipped HEAL: Ring 1466 -> 1353 (-7.7%), Mordor entries -6%,
    // military +14.5%, FP 46.3% -> 45.6%; push-declares halved, so it fired as
    // designed. Same finding as b845127 (the blanket version), now with the
    // Corruption gate: these declares are not a leak, they are the WALK — each
    // moves the figure a heal-spot closer, and hoarding Progress means fewer
    // Mordor entries, not safer ones. Record in docs/ai-fellowship-plan.md.
    // Mid-journey declares are held to a high bar: a full bank (Progress 4+), a
    // safe target, AND ≥3 regions actually gained toward Morannon — a short hop
    // (Old Ford, player report) gifts the Shadow its "Play if the Fellowship is
    // not in a FP Settlement…" cards and burns Progress that also extends
    // separated-Companion movement. But declaring NEVER mid-journey tested worse
    // (2000-game A/B: corruption deaths 318→519, FP 46.9%→43.7% — the figure sat
    // too far back and the Ring died in transit), so distance-buying declares stay.
    // NOT held back in a safe Free Peoples Stronghold. Report 4v5k54173r2s462a argued
    // that declaring out of Rivendell (into Parth Celebrant) exposes the Fellowship to
    // the "not in a Free Peoples Settlement" cards, Cruel Weather and Nazgûl. Tried
    // 2026-10-13 — no distance declare out of an unbesieged FP Stronghold: FP wins
    // 1303->1249, 1269->1227, 1262->1220 against ea944c0 (-138); re-run against 334a4f7
    // 1484->1439, 1503->1494, 1472->1452 (-74). NOT because it is slower — the reporter's
    // follow-up (1o1t4t721z3f4u07) was right that Progress, not the figure, sets the pace:
    // Mordor entries 1974 vs 1972 and the mean entry turn 7.9 in both. The cost is
    // Corruption (Ring-bearers corrupted 498 -> 543 per 2000), the extra Stronghold tile
    // a reveal out of Rivendell draws through Moria among it. Its gains — the Shadow's
    // "not in a Free Peoples Settlement" cards, Cruel Weather and Nazgûl hunts denied —
    // are ones the heuristic Shadow barely exploits, so self-play cannot price them; a
    // human Shadow may. (A suspected cause, the HEAL plan reading a figure left in
    // Rivendell as "resting", was tested too: gating HEAL on Progress < 2 changed no game.)
    // The 4 and the 3 swept 2026-10-29 (report 1i3j6q042e515x3i: "where is that '4'
    // magic number coming from?"), FP wins vs the heuristic Shadow, base 1500 / 1470:
    //   Progress >= 3: 1497 / 1468 (flat)   Progress >= 5: 1477 / 1448 (-45)
    //   a gain of 2 regions instead of 3: the base games exactly (never decides one)
    // A broad optimum, not a tuned edge: Progress 3 or 4 alike, waiting for 5 loses.
    // Shadow pieces in or beside the Fellowship's region: declare toward Mordor into a
    // region clear of them and their neighbours, so the next Shadow move can't bring
    // the Hunt's re-rolls (report si7lu8rdr28mxa3s: Progress 1 in Parth Celebrant, a
    // Shadow Army and three Nazgûl next door, Eastemnet in reach).
    if (state.fellowship.progress >= 1) {
      const hunter = (r: RegionId): boolean => { const g = state.regions[r]!; return armyHere(state, r, 'shadow') || g.nazgul > 0 || g.characters.includes('witch-king'); };
      const near = (r: RegionId): boolean => hunter(r) || (REGIONS[r]!.adjacency as RegionId[]).some(hunter);
      const loc = state.fellowship.location;
      if (near(loc)) {
        const away = declares.filter((a) => noRerolls(a.target) && !near(a.target) && toMordor(a.target) < toMordor(loc));
        if (away.length) return closestToMordor(away);
      }
    }
    // Past a Shadow Stronghold on the road: when the Progress banked carries the figure
    // beyond Moria (or Dol Guldur, Mount Gundabad), declare there, so a reveal can't set it
    // down in the Stronghold (report c9fcvvwlkh391rf2: Progress 2 in Hollin, no declare).
    if (state.fellowship.progress >= 1) {
      const loc = state.fellowship.location;
      const x = (['moria', 'dol-guldur', 'mount-gundabad'] as RegionId[]).find((r) => settlementCtrl(state, r) === 'shadow' && dist(loc, r) <= state.fellowship.progress && dist(loc, r) + toMordor(r) === toMordor(loc));
      if (x) {
        const past = declares.filter((a) => noRerolls(a.target) && dist(loc, a.target) > dist(loc, x) && dist(loc, x) + dist(x, a.target) === dist(loc, a.target) && toMordor(a.target) < toMordor(loc));
        if (past.length) return closestToMordor(past);
      }
    }
    if (state.fellowship.progress >= 4) {
      const here = toMordor(state.fellowship.location);
      const gains = declares.filter((a) => noRerolls(a.target) && here - toMordor(a.target) >= 3);
      if (gains.length) return closestToMordor(gains);
    }
    return legal.find((a) => a.kind === 'skipFellowshipPhase') ?? legal[0]!;
  }

  // --- action resolution: score and pick the best ---
  const target = campaignTarget(state, actor); // an enemy Settlement to march on
  let best = legal[0]!, bestScore = -Infinity;
  let card: WotrAction | null = null, cardScore = -Infinity;
  const scoredAll: Array<[WotrAction, number]> = [];
  for (const a of legal) {
    const s = score(state, actor, a, target) + rng.next() * 0.5; // tiny noise for tie-breaks
    scoredAll.push([a, s]);
    if (s > bestScore) { bestScore = s; best = a; }
    if (a.kind === 'playEvent' && s > cardScore) { cardScore = s; card = a; }
  }
  // A Shadow straggler (one or two units) gives way to a move by an Army of five or more
  // that scores nearly as well: the Army die marched single Isengard units to Moria while
  // the Morannon's ten sat still (reports bokhvoic9ovd79i9, abwcw73gb0i4r4vg). A blanket
  // ban on straggler moves stranded every fresh muster at home (2026-12-11, not shipped).
  // Measured, Shadow wins: vs heuristic FP 959/962 -> 935/977 (z -0.84, +0.51), vs human-like FP 1055/1061 -> 1058/1096 (z +0.10, +1.16).
  if (actor === 'shadow' && best.kind === 'moveArmy' && isStraggler(state, best)) {
    let alt: WotrAction | null = null, altScore = -Infinity;
    for (const [a, s2] of scoredAll) {
      if ((a.kind === 'moveArmy' || a.kind === 'attack') && a.from !== a.to && unitCount(state, a.from) >= 5
        && s2 >= bestScore - 15 && s2 > altScore) { alt = a; altScore = s2; }
    }
    if (alt) best = alt;
  }
  // While Gandalf the Grey guides, every card paid with an Event die draws another, so
  // the Free Peoples pay with the Event die, and a useful card goes down before the
  // Fellowship moves into a Hunt that may cost Gandalf (report y178o0xgvemqli34).
  // Measured, FP wins, 2000 games x 2 families: 1054 / 1045 -> 1057 / 1018 (flat, z -0.7; shipped because it cures the reported play).
  if (actor === 'fp' && state.fellowship.guide === 'gandalf-grey' && state.dice.fp.includes('event')) {
    if (best.kind === 'moveFellowship' && state.fellowship.mordor === null && card && cardScore >= 20) best = card;
    if (best.kind === 'playEvent' && !best.die && best.cardId !== 'fp-char-13') best = { ...best, die: 'event' };
  }
  return refinePick(state, actor, best);
}

/** A Shadow Army-die move of one or two units, no Nazgûl or Minion with them, not into a
 *  Free Peoples Settlement: a straggler. */
function isStraggler(state: GameState, a: Extract<WotrAction, { kind: 'moveArmy' }>): boolean {
  const r = state.regions[a.from]!;
  const units = a.move ? Object.values(a.move.units ?? {}).reduce((t, u) => t + ((u as any)?.regular ?? 0) + ((u as any)?.elite ?? 0), 0) : unitCount(state, a.from);
  const naz = a.move ? (a.move.nazgul ?? 0) : r.nazgul;
  const chars = a.move ? (a.move.characters ?? []).length : r.characters.filter((c) => characterSide(c as never) === 'shadow').length;
  return units <= 2 && naz === 0 && chars === 0 && settlementCtrl(state, a.to) !== 'fp';
}

/** The refinements every picked action goes through: hold a threatened origin, don't
 *  overstack, keep a rearguard, pay with an Event die, send one Wraith. */
function refinePick(state: GameState, actor: Side, a: WotrAction): WotrAction {
  // Strider hides the Fellowship with ANY die: spend the cheapest, never the Will of the
  // West while another will do (report sc9wydjtdm4mpdya). Measured, FP wins: 1041/1038 -> 1046/1040 of 2000 per seed family (z +0.28, +0.12).
  if (actor === 'fp' && a.kind === 'hideFellowship' && !a.die && state.fellowship.guide === 'strider') {
    const face = (['muster', 'armyMuster', 'event', 'character', 'will'] as const).find((f) => state.dice.fp.includes(f));
    if (face) a = { ...a, die: face };
  }
  return oneWraith(state, actor, payWithEventDie(state, actor, maybeAttackRearguard(state, actor, maybeFitStack(state, actor, maybeSplitGarrison(state, actor, a)))));
}

/** The search's candidate list (src/ai/search.ts): for an action-resolution decision,
 *  the `k` best-scored actions, each refined exactly as `chooseAction` refines its
 *  pick, best first, with `chooseAction`'s own pick always first. Null when the
 *  decision is not one `score` ranks (a pending choice, the Hunt allocation, the
 *  Fellowship phase): the search leaves those to the heuristic. */
export function topCandidates(state: GameState, actor: Side, legal: WotrAction[], rng: Rng, k: number): WotrAction[] | null {
  if (legal.length <= 1 || state.pendingChoice || state.phase === 'huntAllocation' || state.phase === 'fellowship') return null;
  const target = campaignTarget(state, actor);
  const scored = legal.map((a) => ({ a, s: score(state, actor, a, target) + rng.next() * 0.5 }));
  scored.sort((x, y) => y.s - x.s);
  const out: WotrAction[] = [];
  const seen = new Set<string>();
  for (const { a } of scored) {
    if (out.length >= k) break;
    const r = refinePick(state, actor, a);
    const key = JSON.stringify(r);
    if (seen.has(key)) continue;
    seen.add(key); out.push(r);
  }
  return out;
}

/** Is `from` a VP Settlement of ours that a departing Army must not simply abandon?
 *  ONE shared test: `maybeSplitGarrison` uses it to leave a garrison behind, and
 *  `armyMoveScore` uses it to price the move — they must never disagree, or the score
 *  charges for abandoning ground the split actually holds (or vice versa). The reach
 *  is deliberately wider than one region's march: the Shadow closes fast, and a
 *  Stronghold left open two moves away is a free capture (player report: "they
 *  abandoned Minas Tirith to hold….nothing"). */
/** The Shadow recruit cards whose regions are printed on the card: [region, units]. */
const FIXED_RECRUITS: Record<string, [RegionId, number][]> = {
  'sh-str-23': [['gorgoroth', 5], ['nurn', 5]],                                   // Musterings of Long-planned War
  'sh-str-16': [['north-dunland', 2], ['south-dunland', 2], ['orthanc', 2]],      // A New Power is Rising
};
const ISENGARD_SETTLEMENTS = (Object.keys(REGIONS) as RegionId[]).filter((r) => REGIONS[r]!.nation === 'isengard' && !!REGIONS[r]!.settlement);
function garrisonWorthy(state: GameState, actor: Side, from: RegionId): boolean {
  const def = REGIONS[from];
  if (!def?.settlement || def.vp <= 0 || settlementCtrl(state, from) !== actor) return false;
  return enemyNear(state, from, actor === 'fp' ? 'shadow' : 'fp', 4);
}

/** The Free Peoples' advance out of a VP Settlement after a win, holding back the hits the
 *  biggest Shadow Army next door (not the one just beaten) calls for — see 'advanceChoice'.
 *  'stay' when nobody can be spared, null when there is no such Army or everyone may go. */
function advanceKeepingHome(state: GameState, from: RegionId, to: RegionId): WotrAction | 'stay' | null {
  const hits = (id: RegionId) => Object.values(state.regions[id]!.units).reduce((t, u) => t + (u?.regular ?? 0) + 2 * (u?.elite ?? 0), 0);
  let threat = 0;
  for (const a of REGIONS[from]!.adjacency as RegionId[]) if (a !== to && armyThreatens(state, a, 'shadow', from, true)) threat = Math.max(threat, hits(a));
  if (threat === 0) return null;
  let need = Math.ceil(threat / ((REGIONS[from]!.settlement === 'Stronghold' ? 2 : 1) * 2));
  const r = state.regions[from]!;
  const nations = (Object.keys(r.units) as Nation[]).filter((n) => FP.has(n) && (r.units[n]!.regular + r.units[n]!.elite) > 0);
  const left = new Map(nations.map((n) => [n, { regular: r.units[n]!.regular, elite: r.units[n]!.elite }]));
  for (const u of left.values()) while (need > 0 && u.elite > 0) { u.elite--; need -= 2; }
  for (const u of left.values()) while (need > 0 && u.regular > 0) { u.regular--; need -= 1; }
  const units: NonNullable<MoveSel['units']> = {};
  let moving = 0, total = 0;
  for (const n of nations) {
    const u = left.get(n)!;
    total += r.units[n]!.regular + r.units[n]!.elite;
    moving += u.regular + u.elite;
    const m: { regular?: number; elite?: number } = {};
    if (u.regular > 0) m.regular = u.regular;
    if (u.elite > 0) m.elite = u.elite;
    if (m.regular || m.elite) units[n] = m;
  }
  if (moving === 0) return 'stay';
  if (moving === total) return null;
  const move: MoveSel = { units };
  if (r.leaders) move.leaders = r.leaders;
  const mine = r.characters.filter((c) => !SHADOW_CHARS.has(c));
  if (mine.length) move.characters = mine;
  return { kind: 'advanceChoice', advance: true, move };
}

/** Split a chosen whole-army move so it leaves a one-unit garrison behind when the
 *  origin is a VP Settlement we control with an enemy army within reach — otherwise
 *  vacating it hands the enemy a free capture. Conservative: only plain moveArmy
 *  (never weakens an attack), only when the stack can spare a unit, and the split
 *  is always legal where the whole move was (it moves a strict subset to the same
 *  region). Leaders/Nazgûl/Characters advance with the army; a Regular (else an
 *  Elite) holds. */
/** Would this move take the last Nazgûl (or the Witch-king) off the Fellowship's
 *  region? One there gives every Hunt roll its re-roll, hidden or not. Seen in a probe
 *  for report 4w6d6l484k5v0f5d: the pressing Nazgûl flew home to Minas Morgul. */
function unpressesFellowship(state: GameState, a: Extract<WotrAction, { kind: 'moveCharacter' }>): boolean {
  if (!pressPays(state) || a.from !== fellowshipRegion(state)) return false;
  const src = state.regions[a.from]!;
  const wk = src.characters.includes('witch-king');
  if (a.char === 'nazgul') return !wk && src.nazgul - (a.count ?? src.nazgul) <= 0;
  if (a.char === 'witch-king') return src.nazgul === 0;
  return false;
}

/** Does a Nazgûl in the Fellowship's region still buy a Hunt re-roll? Not on the Mordor
 *  Track (it is in no region), not at an entrance (it enters Mordor next), and not once
 *  an entrance is within the Progress the hidden Fellowship has banked: it declares there
 *  next Fellowship phase and goes in without moving through the region again — the Free
 *  Peoples AI makes the same call (score → 'moveFellowship'). Report a0n0nqq2ahfk33c2: a
 *  Nazgûl flew to South Ithilien, Progress 1, one region from Minas Morgul. */
function pressPays(state: GameState): boolean {
  const fs = state.fellowship;
  if (fs.mordor !== null || MORDOR_ENTRANCES.includes(fs.location)) return false;
  return !(fs.hidden && toMordor(fs.location) <= fs.progress);
}

/** Pressing the Fellowship, hidden or not, takes ONE Nazgûl: the Hunt re-roll is presence-gated,
 *  so a second wraith adds nothing there (report 3g4w2o173k4h3061: "2 Nazgûl move North
 *  Ithilien → Eastern Brown Lands … One Nazgul is enough"). A whole-stack move keeps
 *  the rest where they are. */
function oneWraith(state: GameState, actor: Side, action: WotrAction): WotrAction {
  if (actor !== 'shadow' || action.kind !== 'moveCharacter' || action.char !== 'nazgul' || action.count != null) return action;
  if (action.to !== fellowshipRegion(state) || state.regions[action.from]!.nazgul < 2) return action;
  return { ...action, count: 1 };
}

/** Play an Event card with an EVENT die when one is left. Left to itself the engine
 *  pays with the card's own icon die (Army, Muster, Character) — but that die can still
 *  move, attack or muster, while an Event die can only play or draw cards; and only an
 *  Event die triggers Gandalf the Grey's Guide draw or the Palantír (report
 *  1m2s5r0z6j5v3a3p: Wisdom of Elrond on an Army/Muster die with two Event dice left).
 *  Not the Will of the West — the most flexible die of all. Mirror of Galadriel keeps
 *  the engine's own choice (it needs a Character die left to convert). */
//  SHADOW ONLY, measured 2026-10-14 against 9fa5313 (FP wins over 3 x 2000, base 1506,
//  1501, 1480): Shadow only 1505, 1492, 1492 (neutral); Free Peoples only 1494, 1484,
//  1455 (-54) — the FP AI leans on its cards, and the Event die it keeps plays a second
//  card later in the turn. So the Free Peoples keep the engine's icon-die-first payment.
function payWithEventDie(state: GameState, actor: Side, action: WotrAction): WotrAction {
  if (actor !== 'shadow' || action.kind !== 'playEvent' || action.die || action.cardId === 'fp-char-13') return action;
  // The Palantír of Orthanc itself goes down with a Character die when one is free: it
  // draws a card for every later play with an Event die, so that die is worth keeping
  // for the turn it first pays off (report bxa5j7lysb5l9c80).
  if (action.cardId === 'sh-char-21' && state.dice[actor].includes('character')) return { ...action, die: 'character' };
  return state.dice[actor].includes('event') ? { ...action, die: 'event' } : action;
}

// NOT shipped, 2026-11-04 (report azuww06qg8zqnk1l): a Shadow attack led by a Leader paid
// with a Character die whenever an Army die is also in hand, keeping the Army die for
// marching. Shadow wins against e9e3f7b: heuristic 721 / 715 vs 730 / 727 (measured at
// cfde5fe), human-like 1063 / 1066 vs 1093 / 1066 — slightly down both times.

/** A Shadow whole-Army move that would overstack the destination moves only what fits
 *  (Elites first; the Nazgûl and Minions go along) — anything past the limit is removed
 *  on arrival, and the AI was throwing away whole Armies' worth of Regulars marching
 *  into a full Helm's Deep or Minas Tirith (report 3t5w710l563l4s4t). Shadow only. */
function maybeFitStack(state: GameState, actor: Side, action: WotrAction): WotrAction {
  if (actor !== 'shadow' || (action.kind !== 'moveArmy' && action.kind !== 'armyMove2')) return action;
  const from = action.from, to = action.to;
  if (!from || !to) return action;
  const r = state.regions[from]!;
  // A split already chosen (maybeSplitGarrison leaves a garrison behind) is trimmed
  // too: it skipped this step and marched 9 units onto 5 (probe-ai-1023).
  const chosen = action.move?.units;
  const avail = (n: Nation, kind: 'regular' | 'elite'): number => (chosen ? (chosen[n]?.[kind] ?? 0) : r.units[n]![kind]);
  const mineN = (Object.keys(r.units) as Nation[]).filter((n) => sideOfNation(n) === 'shadow' && (avail(n, 'regular') + avail(n, 'elite')) > 0);
  const moving = mineN.reduce((t, n) => t + avail(n, 'regular') + avail(n, 'elite'), 0);
  const there = unitCount(state, to);
  if (moving + there <= STACKING_LIMIT) return action;
  let room = STACKING_LIMIT - there;
  if (room <= 0) return action; // nothing fits: the score already priced the loss
  const units: NonNullable<MoveSel['units']> = {};
  for (const kind of ['elite', 'regular'] as const) {
    for (const n of mineN) {
      const take = Math.min(room, avail(n, kind));
      if (take <= 0) continue;
      units[n] = { ...units[n], [kind]: take };
      room -= take;
    }
  }
  const move: MoveSel = { units };
  const naz = action.move ? (action.move.nazgul ?? 0) : r.nazgul;
  if (naz) move.nazgul = naz;
  const chars = action.move ? (action.move.characters ?? []) : r.characters.filter((c) => SHADOW_CHARS.has(c) && c !== 'saruman');
  if (chars.length) move.characters = chars;
  // A Character die pays when no Army-type die is left (the second move rides the
  // first move's die); the engine's own validator decides, At-War borders included.
  const viaChar = action.kind === 'armyMove2' ? state.pendingChoice?.die === 'character'
    : action.die ? action.die === 'character' : !state.dice.shadow.some((f) => f === 'army' || f === 'armyMuster');
  const sel = { units: move.units ?? {}, leaders: 0, nazgul: move.nazgul ?? 0, characters: move.characters ?? [] };
  if (splitBlockReason(state, from, to, 'shadow', sel, viaChar) !== null) return action;
  return { ...action, move };
}

function maybeSplitGarrison(state: GameState, actor: Side, action: WotrAction): WotrAction {
  // Both army-move kinds: the Army die's FIRST move and its optional SECOND
  // (armyMove2, p.27). The second move used to skip this entirely, and
  // armyMoveScore only charges the vacate penalty when the stack is too small to
  // split (`unitCount < 2`) — it assumes THIS function will garrison anything
  // bigger. So a 2+ stack could march out of a threatened Stronghold on the second
  // move with neither a garrison nor a penalty: measured over 250 self-play games,
  // every one of the Shadow's VP Settlements captured while standing empty had
  // marched its garrison out, with an FP Army already inside the 4-region warning
  // radius (player report: "the ai is completely unprepared for the free ppl to
  // push for a military attack").
  if ((action.kind !== 'moveArmy' && action.kind !== 'armyMove2') || action.move) return action;
  // armyMove2's from/to are optional (its "done" variant carries neither).
  const from = action.from, to = action.to;
  if (!from || !to) return action;
  if (!garrisonWorthy(state, actor, from)) return action;
  const r = state.regions[from];
  if (unitCount(state, from) < 2) return action;                                // need ≥2: leave 1, move ≥1
  const nations = (Object.keys(r.units) as Nation[]).filter((n) => (r.units[n]!.regular + r.units[n]!.elite) > 0);
  // Only the mover's OWN Leader figures: FP Leaders for the Free Peoples, Nazgûl for
  // the Shadow. Packing both pools named the ENEMY's figures whenever any were sharing
  // the region (a lone Nazgûl under an FP Army, a stranded FP Leader under a Shadow
  // one), which moveArmySplit now refuses outright — the garrison split would simply
  // fail and the AI would march the whole stack out, the very thing it is avoiding.
  // Only the MOVING side's own characters travel with the army — never the enemy's
  // (e.g. FP Companions who separated into a besieged Shadow Stronghold this Army holds).
  const mine = r.characters.filter((c) => (actor === 'shadow') === SHADOW_CHARS.has(c) && c !== 'saruman'); // Saruman can't leave Orthanc
  const buildSplit = (garN: Nation, useReg: boolean): MoveSel => {
    const units: NonNullable<MoveSel['units']> = {};
    for (const n of nations) {
      const reg = r.units[n]!.regular - (n === garN && useReg ? 1 : 0);
      const eli = r.units[n]!.elite - (n === garN && !useReg ? 1 : 0);
      const u: { regular?: number; elite?: number } = {};
      if (reg > 0) u.regular = reg;
      if (eli > 0) u.elite = eli;
      if (u.regular || u.elite) units[n] = u;
    }
    const move: MoveSel = { units };
    if (actor === 'fp' && r.leaders) move.leaders = r.leaders;
    if (actor === 'shadow' && r.nazgul) move.nazgul = r.nazgul;
    if (mine.length) move.characters = mine;
    return move;
  };
  // With no Army-type die left the adapter will spend a CHARACTER die, and a
  // Character-die split must keep a Leader/Nazgûl/Character among the MOVERS
  // (moveArmySplit refuses otherwise). Garrisoning the army's only qualifying
  // figure — an Isengard Elite while Saruman is in play — built exactly such an
  // illegal split (the 2000-game soak caught 3 refusals: e.g. Minas Tirith held
  // by {Isengard 1E, Southrons 3E} garrisoned the Isengard Elite and marched the
  // leaderless Southrons). Try each garrison candidate (Regulars first, as
  // before) and take the first whose movers stay legal; if none do, march the
  // whole stack rather than propose an action the engine must refuse.
  // Each candidate is checked with the engine's own split validator, not a partial
  // copy of it: an explicit split must also respect the At-War border rule, which the
  // whole-army move handles by holding the non-belligerent units back itself. The
  // garrison split listed EVERY nation among the movers, so a mixed Dwarf/North stack
  // in Erebor sent its not-yet-At-War Dwarves into Dale — refused, and on the server
  // a refused AI move leaves the human waiting on the AI forever (player report
  // yzb5la09aq34yd70, "Waiting for other player").
  const armyDieLeft = state.dice[actor].some((f) => f === 'army' || f === 'armyMuster' || f === 'will');
  const candidates: Array<{ n: Nation; useReg: boolean }> = [
    ...nations.filter((n) => r.units[n]!.regular > 0).map((n) => ({ n, useReg: true })),
    ...nations.filter((n) => r.units[n]!.elite > 0).map((n) => ({ n, useReg: false })),
  ];
  for (const c of candidates) {
    const move = buildSplit(c.n, c.useReg);
    const sel = { units: move.units ?? {}, leaders: move.leaders ?? 0, nazgul: move.nazgul ?? 0, characters: move.characters ?? [] };
    if (splitBlockReason(state, from, to, actor, sel, !armyDieLeft) === null) {
      return { ...action, from, to, move };
    }
  }
  return action;
}

/** Leave a one-unit rearguard on an attack so a decisive win (which forces the
 *  attackers to advance, vacating the origin) doesn't strand a VP Settlement we
 *  control with a DIFFERENT enemy army next to it. Safe only when the rearguard
 *  comes out of the 5-dice surplus: ≥6 attackers (so ≥5 still attack — full dice)
 *  AND an overwhelming margin (≥ defender + 3), so it never weakens a close fight.
 *  Restricted to all-At-War stacks — the engine already force-holds non-belligerent
 *  units as a rearguard, so there's nothing to add (and no double-counting). */
function maybeAttackRearguard(state: GameState, actor: Side, action: WotrAction): WotrAction {
  if (action.kind !== 'attack' || action.rearguard) return action;
  // from === to is an assault or a sortie: the region's units belong to the OTHER side of
  // that battle, so a rearguard built from them would be nonsense. (RAW does let a sortie
  // leave a rearguard in the Stronghold — the AI just declines to, an AI-strength gap.)
  if (action.from === action.to) return action;
  const from = action.from, to = action.to, def = REGIONS[from];
  if (!def?.settlement || def.vp <= 0 || settlementCtrl(state, from) !== actor) return action;
  const enemy: Side = actor === 'fp' ? 'shadow' : 'fp';
  if (!def.adjacency.some((adj) => adj !== to && armyHere(state, adj, enemy))) return action; // origin not threatened
  const r = state.regions[from];
  const nations = (Object.keys(r.units) as Nation[]).filter((n) => (r.units[n]!.regular + r.units[n]!.elite) > 0);
  if (!nations.every((n) => state.nations[n].step === 0)) return action;                       // all attackers At War
  if (unitCount(state, from) < 6 || unitCount(state, from) < unitCount(state, to) + 3) return action; // surplus + margin
  const garN = nations.find((n) => r.units[n]!.regular > 0) ?? nations[0]!;
  const rearguard: MoveSel = { units: { [garN]: r.units[garN]!.regular > 0 ? { regular: 1 } : { elite: 1 } } };
  return { kind: 'attack', from, to, rearguard };
}

const FP = new Set(['dwarves', 'elves', 'gondor', 'north', 'rohan']);
export const settlementCtrl = (state: GameState, id: RegionId): Side | null => {
  const def = REGIONS[id]!;
  if (!def.settlement) return null;
  return state.regions[id]!.control ?? (def.nation ? (FP.has(def.nation) ? 'fp' : 'shadow') : null);
};
// A region where declaring the Fellowship HEALS 1 Corruption: an unconquered FP
// City or Stronghold (rulebook p.39).
const isHealSettlement = (state: GameState, id: RegionId): boolean => {
  const def = REGIONS[id]!;
  return (def.settlement === 'City' || def.settlement === 'Stronghold')
    && !!def.nation && FP.has(def.nation) && settlementCtrl(state, id) !== 'shadow';
};
/** The units in `id` whose Nation is At War — the only ones that may attack (rulebook, 'Entering War'):
 *  an Army's other units stay behind. */
const atWarUnits = (state: GameState, id: RegionId): number => {
  const r = state.regions[id]!;
  return (Object.keys(r.units) as Nation[]).filter((n) => state.nations[n].step === 0).reduce((t, n) => t + r.units[n]!.regular + r.units[n]!.elite, 0);
};
export const armyHere = (state: GameState, id: RegionId, side: Side): boolean => {
  const r = state.regions[id]!;
  return (Object.keys(r.units) as Nation[]).some((n) => FP.has(n) === (side === 'fp') && (r.units[n]!.regular + r.units[n]!.elite) > 0);
};
/** The enemy garrison `side` holds under siege in `id` (its field Army besieging the
 *  Stronghold), as a unit count — 0 when `side` is not besieging there. */
const besiegedGarrison = (state: GameState, id: RegionId, side: Side): number => {
  const r = state.regions[id]!;
  if (!r.besieged || !r.siegeBox || !armyHere(state, id, side)) return 0;
  const n = forceUnitCount(r.siegeBox);
  return (Object.keys(r.siegeBox.units) as Nation[]).some((k) => FP.has(k) !== (side === 'fp')) ? Math.max(1, n) : 0;
};

/** Nothing in `id` feeds the Hunt: a Shadow-controlled Stronghold, a Shadow Army and a
 *  Nazgûl each grant the Shadow one failed-die re-roll on EVERY Hunt while the
 *  Ring-bearers' figure stands there (huntRerollSources, rules-spec §10). Shared by the
 *  declare logic and by the reveal move — both put the figure down for several turns. */
const huntClean = (state: GameState, id: RegionId): boolean => {
  const r = state.regions[id]!;
  return !(REGIONS[id]!.settlement === 'Stronghold' && settlementCtrl(state, id) === 'shadow')
    && !armyHere(state, id, 'shadow')
    && r.nazgul === 0 && !r.characters.includes('witch-king');
};
/** How many neighbours of `id` hold a re-roll source that could simply WALK IN. A region
 *  that is clean today but sits next door to a Shadow Stronghold's garrison is a re-roll
 *  region as soon as the Shadow spends one move on it. */
const huntThreat = (state: GameState, id: RegionId): number =>
  (REGIONS[id]!.adjacency as RegionId[]).filter((a) => state.regions[a] && !huntClean(state, a)).length;
/** Lexicographic "is a better rank than" over an ordered list of tie-breakers. */
const lexLess = (a: number[], b: number[]): boolean => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
  return false;
};

/** Is an enemy Army within `n` regions of `id`? Bounded outward walk rather than a
 *  dist() call per region — this runs inside the per-action scoring loop. */
/** Could the enemy Army in `from` take `id` at all? An Army none of whose Nations is
 *  At War cannot cross into another Nation's borders, nor attack (report
 *  1t050h581v614b73: the Elves at Rivendell, not At War, kept an empty Angmar
 *  "threatened", so the Shadow garrisoned it instead of bringing Saruman). */
function armyThreatens(state: GameState, from: RegionId, enemy: Side, id: RegionId, attack: boolean): boolean {
  if (!armyHere(state, from, enemy)) return false;
  const dn = REGIONS[id]?.nation;
  return ownNationsIn(state, from, enemy).some((n) => state.nations[n].step === 0 || (!attack && (!dn || dn === n)));
}
function enemyNearOpen(state: GameState, id: RegionId, enemy: Side, own: Side, n: number): boolean {
  const seen = new Set<RegionId>([id]);
  let layer: RegionId[] = [id];
  for (let d = 0; d < n; d++) {
    const next: RegionId[] = [];
    for (const r of layer) for (const a of REGIONS[r]?.adjacency ?? []) {
      if (seen.has(a)) continue;
      seen.add(a);
      if (armyThreatens(state, a, enemy, id, false)) return true;
      if (!armyHere(state, a, own)) next.push(a); // our own Army bars the road
    }
    layer = next;
  }
  return false;
}
/** A Free Peoples Army is "vulnerable" when a Shadow Army within two regions that could
 *  attack it has at least twice its hits (Regular 1, Elite 2; an FP Stronghold's walls
 *  count double). Destroyed, it takes its Companions with it; a Companion with no Army
 *  cannot be attacked. Report usbyp13ftve00rym: Gandalf the White was flown to a lone
 *  Regular in the Carrock and killed there by five Regulars from the Eyrie. */
function armyVulnerable(state: GameState, id: RegionId): boolean {
  const hp = (r: RegionId) => Object.values(state.regions[r]!.units).reduce((t, u) => t + (u?.regular ?? 0) + 2 * (u?.elite ?? 0), 0);
  if (!armyHere(state, id, 'fp')) return false;
  const own = hp(id) * (REGIONS[id]!.settlement === 'Stronghold' && settlementCtrl(state, id) === 'fp' ? 2 : 1);
  const near = new Set<RegionId>();
  for (const a of REGIONS[id]!.adjacency as RegionId[]) { near.add(a); for (const b of REGIONS[a]!.adjacency as RegionId[]) near.add(b); }
  near.delete(id);
  for (const r of near) if (armyThreatens(state, r, 'shadow', id, true) && hp(r) >= 2 * own) return true;
  return false;
}
/** Would moving `chars` out of Fangorn leave it without a Companion while The Ents Awake
 *  can still be played (Gandalf the White in play, a card left, Orthanc worth hitting)
 *  and the destination doesn't need him? Report dh6ymj47dwu9p1to: Gwaihir flew Gandalf
 *  the White from Fangorn to an Edoras no Shadow Army threatened. Measured, FP wins,
 *  2000 games x 2 families: 1054 / 1045 -> 1049 / 1047 (flat). */
function leavesFangorn(state: GameState, from: RegionId | undefined, to: RegionId, chars: string[]): boolean {
  if (from !== 'fangorn') return false;
  const ch = state.characters;
  if (!ch.entered.includes('gandalf-white') || ch.eliminated.includes('gandalf-white')) return false;
  if (!state.regions.fangorn!.characters.filter((c) => characterSide(c) === 'fp').every((c) => chars.includes(c))) return false;
  if (![...ENTS_CARDS].some((c) => !state.cards.fp.discard.character.includes(c))) return false;
  const o = state.regions['orthanc']!;
  if (settlementCtrl(state, 'orthanc') === 'fp' || (unitCount(state, 'orthanc') === 0 && !o.characters.includes('saruman'))) return false;
  if (chars.some((c) => separationActivates(state, c as never, to))) return false;
  const needed = armyHere(state, to, 'fp') && (REGIONS[to]!.adjacency as RegionId[]).some((r) => armyThreatens(state, r, 'shadow', to, true));
  return !needed;
}
/** The Companions worth moving out of a vulnerable Army (above). */
const PRIZED_COMPANIONS = new Set(['gandalf-white', 'aragorn']);
function enemyNear(state: GameState, id: RegionId, enemy: Side, n: number): boolean {
  const seen = new Set<RegionId>([id]);
  let layer: RegionId[] = [id];
  for (let d = 0; d < n; d++) {
    const next: RegionId[] = [];
    for (const r of layer) for (const a of REGIONS[r]?.adjacency ?? []) {
      if (seen.has(a)) continue;
      seen.add(a); next.push(a);
      if (armyHere(state, a, enemy)) return true;
    }
    layer = next;
  }
  return false;
}

/** A VP Settlement we hold that is standing EMPTY with an enemy Army close enough to
 *  walk in. Measured over 30 self-play games, this is how most Settlements actually
 *  change hands — 59% of the FP's losses and 78% of the Shadow's were captured with
 *  zero defenders present, not stormed. Plugging these is worth more than any
 *  battlefield tuning. */
/** How badly a VP Settlement we hold wants a defender, 0..1: 1 when it stands
 *  EMPTY with an enemy Army within `reach` (the walk-in case the term was built
 *  for), 0.5 when ONE unit holds it and an enemy Army of 3+ units is ADJACENT.
 *  The one-unit case is from the uploaded games (2026-08-25..09-07, 44 human
 *  military wins over the Shadow AI): the garrison split stopped the free
 *  walk-ins, and then the human simply stormed the lone figure — Dol Guldur 22x
 *  '1R', Orthanc, Minas Morgul, Gundabad, Morannon all '1R'/'1E'. Behind walls a
 *  besieger hits only on 6s, so a second unit is the cheapest defence there is.
 *  MEASURED AND REVERTED (2000 games x 2 families at 239f96a): the wide version —
 *  0.6 for one unit, 0.3 for two, any enemy within TWO regions — cost the Shadow
 *  558->498 and 601->505: the muster dice drained into garrisons every turn an FP
 *  Army wandered within reach, and both the military and the Hunt game paid for
 *  it. Hence the narrow trigger: an Army that can attack NEXT action, and only a
 *  lone defender. */
// Tried 2026-10-20: an empty Settlement threatened only by an ADJACENT enemy (reach 1) —
// an Army two away needs two actions to arrive (report 1m2g470z0a5k6k45). Shadow −17
// (heuristic) and −27 (human-like) per 4000: the early garrison pays. Kept at 2.
function garrisonGap(state: GameState, id: RegionId, actor: Side, reach = 2): number {
  const def = REGIONS[id];
  if (!def || (def.vp ?? 0) <= 0) return 0;
  if (settlementCtrl(state, id) !== actor) return 0;
  const n = unitCount(state, id);
  const enemy: Side = actor === 'fp' ? 'shadow' : 'fp';
  // The threat needs an open road: an enemy whose only way in runs through a region our
  // own Army holds is not a walk-in (report 2y283y1v616g0j3b: an FP Army in Westemnet
  // pulled the Shadow back into Orthanc though the Fords of Isen, held by a Shadow
  // Army, was its only road).
  if (n === 0) return enemyNearOpen(state, id, enemy, actor, reach) ? 1 : 0;
  if (n > 1) return 0;
  return loneDefenderGap(state, id, actor);
}
/** A lone defender beside an enemy Army of 3+ that can storm it is half a gap. */
function loneDefenderGap(state: GameState, id: RegionId, actor: Side): number {
  const enemy: Side = actor === 'fp' ? 'shadow' : 'fp';
  const stormer = (REGIONS[id]!.adjacency ?? []).some((a) => armyThreatens(state, a, enemy, id, true) && unitCount(state, a) >= 3);
  return stormer ? 0.5 : 0;
}

/** BFS distance between two regions over adjacency (Infinity if unreachable).
 *  Memoised: region adjacency is a static property of the map, never of the game
 *  state, so a pair's distance is fixed for the whole process. Without the cache the
 *  per-army targeting below would re-walk the map on every candidate action. */
const distMemo = new Map<string, number>();
/** Could the Fellowship's road still run through Moria? False once it is on the
 *  Mordor track, far off Moria's approaches, or already nearer Mordor than Moria is. */
function moriaAhead(fs: GameState['fellowship']): boolean {
  if (fs.mordor !== null) return false;
  if (dist(fs.location, 'moria') > 3) return false;
  return dist(fs.location, 'morannon') > dist('moria', 'morannon');
}
/** Steps to the nearer Mordor entrance. Minas Morgul is as good a door as the Morannon
 *  (p.43), but every Fellowship distance used to be measured to the Morannon alone, so
 *  from North Ithilien the AI revealed into Dagorlad rather than straight into Minas
 *  Morgul — a whole turn slower (report 50184k4453066d3n). */
function toMordor(t: RegionId): number {
  return Math.min(dist(t, 'morannon'), dist(t, 'minas-morgul'));
}
export function dist(from: RegionId, to: RegionId): number {
  if (from === to) return 0;
  const key = `${from}>${to}`;
  const hit = distMemo.get(key);
  if (hit !== undefined) return hit;
  const seen = new Set([from]); let frontier = [from], d = 0, found = Infinity;
  outer: while (frontier.length) {
    d++; const next: RegionId[] = [];
    for (const r of frontier) for (const a of REGIONS[r]?.adjacency ?? []) {
      if (seen.has(a)) continue;
      if (a === to) { found = d; break outer; }
      seen.add(a); next.push(a);
    }
    frontier = next;
  }
  distMemo.set(key, found);
  return found;
}

/** How close the enemy is to their Military victory, 0..1. The thresholds are
 *  asymmetric (p.44): the Free Peoples win on 4 VP, the Shadow on 10. Used to make
 *  defence urgent once the enemy is genuinely closing — a player reported the Shadow
 *  "needs to recognize a free people military push. i was able to get 8 victory points
 *  as free people. that cant happen." At 0 this multiplies out to exactly the
 *  previously-measured weights, so early-game behaviour is unchanged. */
/** Is the Fellowship PARKED — sitting in an unconquered Free Peoples City/Stronghold
 *  healing rather than advancing? p.39 lets it heal one Corruption there every turn,
 *  so while it does, the Ring clock has stopped and the Shadow's military clock is the
 *  only one still running: the answer is to press, hard.
 *  Reads nothing hidden — the Fellowship figure's declared position and its Progress
 *  are both on the board and public (see redact.ts), so this is the same read a human
 *  Shadow makes. */
function fellowshipStalled(state: GameState): boolean {
  const fs = state.fellowship;
  if (fs.mordor !== null) return false;            // on the Track the Ring clock runs fast
  if (fs.progress >= 1) return false;              // it is travelling, not resting (report 0q4n45606d4j6x01)
  const d = REGIONS[fs.location];
  return !!d && (d.settlement === 'City' || d.settlement === 'Stronghold')
    && !!d.nation && FP.has(d.nation) && settlementCtrl(state, fs.location) !== 'shadow';
}

function enemyPressure(state: GameState, actor: Side): number {
  const enemy: Side = actor === 'fp' ? 'shadow' : 'fp';
  const need = enemy === 'fp' ? 4 : 10;
  return Math.max(0, Math.min(1, (state.victoryPoints?.[enemy] ?? 0) / need));
}

/** The POLITICAL price of hitting `id` right now, in "reinforcement figures the enemy
 *  Nation would unlock", discounted by how many steps it still is from At War. Zero once
 *  the Nation IS At War — by then there is nothing left to wake.
 *
 *  Capturing a Settlement advances (and activates) the Nation that owns it, and attacking
 *  an Army advances every Nation with units in the region — politics.ts
 *  onSettlementCaptured / onArmyAttacked. A Nation that reaches At War may finally recruit
 *  its whole reinforcement pool, and its Armies may finally march and attack (armies.ts).
 *  So a cheap prize taken off a sleeping Nation is bought with that Nation's entire war
 *  effort, and the scorer had NO term for it at all: a 1-VP City read as a free 1 VP.
 *
 *  Player report: "the ai seems obsessed with taking pelgair. It marched in an army from
 *  mordor. this wakes up gondor and lets you muster in the strongholds. But it wont muster
 *  up enough leadership before it leaves to TAKE gondor. Its a losing strategy." Exactly
 *  right. Charging ONE FLAT price per Nation does the discrimination by itself: the same
 *  subtraction swamps a 1-VP City and still leaves a 2-VP Stronghold worth waking them
 *  for — which is the human rule of thumb, don't rouse Gondor for anything less than
 *  Minas Tirith.
 *
 *  MEASURED, two seed families x 1000 games per arm (4000 games in all), heuristic v
 *  heuristic. Shadow wins 794/2000 (39.7%) -> 890/2000 (44.5%), the same direction in
 *  both families (+64, +32); Shadow military victories 444 -> 531. Free Peoples military
 *  victories fall 154 -> 111 even though the FP scorer is UNTOUCHED — a Free Peoples
 *  Nation cannot march or attack until it is At War (armies.ts), so the Shadow had been
 *  handing the FP the very army it was then beaten with. That is the other standing
 *  player report ("the ai is completely unprepared for the free ppl to push for a
 *  military attack") answered at its root rather than by defending harder.
 *
 *  The rule is symmetric — taking a Shadow Settlement advances that Shadow Nation toward
 *  At War the same way — and the symmetric version was built and measured FIRST: Shadow
 *  839/2000 (42.0%), i.e. worse than charging the Shadow alone, because the FP arm cost
 *  the Free Peoples 49 military victories to buy back only 4 Ring wins. The positions are
 *  not symmetric even though the rule is: the Shadow chooses when its own Nations go to
 *  War and advances them with Muster dice regardless, so the FP is mostly paying a price
 *  for something that was going to happen anyway. Hence the Shadow-only guard below. */
// TRIED AND REVERTED (2026-08-31): waiving this price for the campaign plan's
// current objective Nation ("waking the objective IS the plan"). It was aimed at
// a real reported exploit — a fully passive FP board is permanently attack-proof
// (Luke Martens: "if you don't bring any of your factions to war the AI won't
// attack you"; the fix measured +24% Shadow attacks vs a passive-FP policy). But
// always-on it LOSES: two seed families x 2000 games vs e92900e, FP 1398->1467
// and 1400->1438, Shadow corruption wins 541->480 and 543->489. Mechanism:
// attacking a passive Nation ACTIVATES it (onArmyAttacked), so the exemption
// hands the FP its mobilization early and diverts Shadow dice from the Hunt to
// armies — the Ring game pays for the military game. A retry should be a
// narrow anti-turtle TRIGGER (waive only when no FP Nation is At War by
// mid-game, i.e. the opponent is provably turtling), not a standing exemption.
function wakePrice(state: GameState, actor: Side, id: RegionId, attacking = false): number {
  // SHADOW ONLY — measured, see the note above. The rule is symmetric but the two
  // sides' positions are not, and charging the Free Peoples for it cost them more
  // than it saved.
  if (actor !== 'shadow') return 0;
  const theirs = (n: Nation): boolean => FP.has(n); // actor is the Shadow, so "theirs" is any FP Nation
  const priceOf = (n: Nation): number => {
    const ns = state.nations[n];
    if (!ns || ns.step === 0) return 0;
    const p = state.reinforcements[n];
    // An ACTIVE Nation goes to War on the Free Peoples' own dice, one Muster die a step;
    // the attack only spares them that die. A passive one cannot leave step 1 without
    // being woken, so waking it costs the whole pool (report 63hl89a35stuc7as: the
    // Orthanc Army threw its die away rather than attack Fords of Isen).
    return ((p?.regular ?? 0) + (p?.elite ?? 0) + (p?.leader ?? 0)) / ns.step * (ns.active ? 0.25 : 1);
  };
  const woken = new Set<Nation>();
  const def = REGIONS[id];
  // A Fortification (Osgiliath) belongs to no Nation and rouses nobody (armies.ts).
  if (def?.nation && def.settlement && def.settlement !== 'Fortification' && theirs(def.nation)) woken.add(def.nation);
  if (attacking) {
    const r = state.regions[id];
    for (const f of [r?.units, r?.siegeBox?.units]) {
      for (const n of Object.keys(f ?? {}) as Nation[]) {
        const u = f![n];
        if (u && u.regular + u.elite > 0 && theirs(n)) woken.add(n);
      }
    }
  }
  let total = 0;
  for (const n of woken) total += priceOf(n);
  return total;
}
// Weights for `wakePrice` at the two scales it is charged on: the action scorer
// (capture ~vp*30+25, attack ~vp*25+25) and the campaign-target ranking (~vp*4).
const WAKE_W_ACTION = 8;
const WAKE_W_TARGET = 0.8;

/** The enemy Settlement (vp>0) worth marching on: nearest to one of our armies,
 *  weighted by VP. Cached per state object (one campaign target per decision). */
const targetCache = new WeakMap<object, RegionId | null>();
// ————— Shadow campaign plans (Luke Martens, 2026-08-30) ————————————————————
// "You need 10 points... instead of running an optimization algorithm, hard
// code a few routes... a shopping list: if a die can fit in place, use it for
// Rohan; if you can't, use it for your next task." Each plan is an ordered
// 10-VP route; the current objective is the first target not yet held, and an
// army much closer to a LATER objective serves that one instead (his plan-B
// fall-through). The roll is fixed at setup (state.shadowPlanRoll) so the
// opening varies game to game but every decision stays a pure function of the
// state; no roll (old save) -> null -> the planless targeting below.
const SHADOW_PLANS: RegionId[][] = [
  // A (roll 0-39): Rohan (3) -> Gondor (5) -> an Elven Stronghold (2).
  ['helms-deep', 'edoras', 'minas-tirith', 'pelargir', 'dol-amroth', 'lorien'],
  // B (roll 40-74): Gondor first, then Rohan, then Lorien.
  ['minas-tirith', 'pelargir', 'dol-amroth', 'helms-deep', 'edoras', 'lorien'],
  // C (roll 75-99): the northern "DEW line" — Dale, Erebor, Woodland Realm — then south.
  ['dale', 'erebor', 'woodland-realm', 'lorien', 'rivendell'],
  // D: Gondor, then the North, finishing in the Elven Strongholds — Rohan never
  // touched. From a BGG session report (Shadow won 10 VP holding Minas Tirith,
  // Pelargir, Woodland Realm, Dale, Rivendell, Lórien): the Mordor/Southron stacks
  // take Gondor while the Dol Guldur/Gundabad stacks serve the northern objectives
  // through the fall-through rule, so two fronts form without a Rohan detour.
  ['minas-tirith', 'pelargir', 'dol-amroth', 'dale', 'erebor', 'woodland-realm', 'rivendell', 'lorien'],
];
/** Roll bands: A 0-39, B 40-74, C 75-86, D 87-99. D was measured against C on
 *  C's whole band (2000 games x 2 families at 47cd21a, the other 75% of games
 *  byte-identical): Shadow 539->543 and 597->614, military wins 43->51 and
 *  45->51. Not a large edge, so the northern band is shared rather than handed
 *  over — the roll exists for variety, and both routes earn their place. */
function shadowPlan(state: GameState): RegionId[] | null {
  const roll = state.shadowPlanRoll;
  if (roll == null) return null;
  return SHADOW_PLANS[roll < 40 ? 0 : roll < 75 ? 1 : roll < 87 ? 2 : 3]!;
}
/** The plan's live objectives: targets not yet Shadow-held, in plan order. */
export function planObjectives(state: GameState): RegionId[] {
  const plan = shadowPlan(state);
  return plan ? plan.filter((t) => settlementCtrl(state, t) !== 'shadow') : [];
}
/** Luke's fall-through: this army serves the FIRST objective unless a later one
 *  is decisively closer (>=4 regions), so a second front forms naturally. */
export function planTargetFor(state: GameState, from: RegionId, primary: RegionId | null): RegionId | null {
  if (!primary) return primary;
  const objs = planObjectives(state);
  if (objs.length < 2 || objs[0] !== primary) return primary;
  for (const later of objs.slice(1, 3)) {
    if (dist(from, later) + 4 <= dist(from, primary)) return later;
  }
  return primary;
}

/** The defenders the Shadow must beat to take `id`: the Free Peoples Army in the region,
 *  or the garrison in its siege box. */
function defendersAt(state: GameState, id: RegionId): number {
  if (armyHere(state, id, 'fp')) return unitCount(state, id);
  const box = state.regions[id]!.siegeBox;
  return box && armySide(state, id) !== 'fp' ? forceUnitCount(box) : 0;
}
/** Can the Shadow actually take `id`? Not while a card bars it and the hand cannot pay to
 *  lift it (the decks run dry in long games), and not while a City or Stronghold holds
 *  more defenders than the attack rule lets one stack storm (2:1, at most ten to a stack).
 *  AI-vs-AI games ran 800-1400 turns with the plan aimed at such a target while Strongholds
 *  held by a single unit stood untouched. Measured, Shadow wins, 2000 games x 2 families:
 *  vs the heuristic FP 926 / 940 -> 959 / 962 (z +2.25); vs the human-like FP
 *  1049 / 1023 -> 1055 / 1061 (z +1.88); games past turn 60: 3 -> 0 of 8000.
 *  Also tried: letting a full stack storm without 2:1 when the stacks around it make 2:1
 *  ("grind"); on top of this it added nothing (z +1.70 / +1.79). */
function shadowCanTake(state: GameState, id: RegionId): boolean {
  for (const [card, regs] of Object.entries(SH_FORCE_DISCARD_UNLOCKS)) {
    if (!state.cards.fp.table.includes(card) || !regs.includes(id)) continue;
    const h = state.cards.shadow.hand;
    const pay = h.some((c) => EVENT_BY_ID[c]?.deck === 'Strategy' && EVENT_BY_ID[c]?.playableVia === 'army')
      && h.some((c) => EVENT_BY_ID[c]?.deck === 'Character');
    if (!pay) return false;
  }
  const st = REGIONS[id]!.settlement;
  if (st !== 'City' && st !== 'Stronghold') return true;
  return defendersAt(state, id) * 2 <= STACKING_LIMIT;
}

export function campaignTarget(state: GameState, actor: Side): RegionId | null {
  if (targetCache.has(state)) return targetCache.get(state)!;
  const enemy: Side = actor === 'fp' ? 'shadow' : 'fp';
  const myArmies = Object.keys(state.regions).filter((id) => armyHere(state, id, actor));
  let best: RegionId | null = null, bestScore = -Infinity;
  for (const id of Object.keys(state.regions)) {
    const def = REGIONS[id]!;
    if (def.vp <= 0 || settlementCtrl(state, id) !== enemy) continue;
    if (actor === 'shadow' && !shadowCanTake(state, id)) continue; // see shadowCanTake
    const d = myArmies.reduce((m, a) => Math.min(m, dist(a, id)), Infinity);
    if (d === Infinity) continue;
    // An enemy Settlement standing EMPTY is a walk-in: VP for no battle and no
    // losses. Rank it above a defended one of the same worth so the AI actually
    // takes the opening rather than massing next to it (player report: six armies
    // sat in Lórien while Dol Guldur and Moria stood undefended).
    // ...minus the political price of waking its Nation (wakePrice), so the campaign
    // aims at ground whose Nation is already At War before it aims at a sleeping one.
    const s = def.vp * 4 - d + (armyHere(state, id, enemy) ? 0 : def.vp * 3)
      - wakePrice(state, actor, id) * WAKE_W_TARGET;
    if (s > bestScore) { bestScore = s; best = id; }
  }
  // Shadow campaign plan: the plan's first live objective replaces the greedy
  // pick — EXCEPT a walk-in (an empty enemy VP Settlement within 2 of one of our
  // armies) is free points now and always worth the detour.
  if (actor === 'shadow') {
    // Objectives the Shadow cannot take are passed over; when none is left, the greedy
    // pick above (which skips them too) leads, and the plan stands only if nothing is open.
    const all = planObjectives(state), open = all.filter((t) => shadowCanTake(state, t));
    const objs = open.length ? open : best ? [] : all;
    if (objs.length) {
      const walkIn = best && !armyHere(state, best, enemy)
        && myArmies.some((a) => dist(a, best!) <= 2);
      targetCache.set(state, walkIn ? best : objs[0]!);
      return walkIn ? best : objs[0]!;
    }
  }
  targetCache.set(state, best);
  return best;
}

/** Saruman would be the first Minion, Gandalf the Grey is out of the Fellowship and the
 *  White not yet come, and the Free Peoples still hold an unused Will of the West: bring
 *  Saruman now and they bring the White straight in. */
function whiteCouldAnswerSaruman(state: GameState): boolean {
  const firstMinion = !['witch-king', 'mouth-of-sauron'].some((m) => state.characters.entered.includes(m));
  const fp = state.dice.fp;
  if (!firstMinion || !fp.includes('will') || state.characters.entered.includes('gandalf-white')) return false;
  if (!state.fellowship.companions.includes('gandalf-grey')) return true;
  // Still in the Fellowship, Gandalf can leave it THIS turn — separated, or lost to the
  // Hunt as the Fellowship moves — given a Character die: a second Will die, a Character
  // die, or one an Elven Ring makes. The Will die then brings the White (report
  // 0o284w65081k1l24).
  const ring = state.elvenRings.includes('fp') && !state.flags.fpUsedElvenRingThisTurn;
  return fp.filter((f) => f === 'will').length >= 2 || fp.includes('character') || (ring && fp.length >= 2);
}

/** While Saruman waits for the Free Peoples' Will die to be spent, the Shadow keeps its
 *  LAST Muster-capable die for him — spending it elsewhere left nothing to bring him with
 *  once they ran out (report 474g716s1p4e6j4l: "should have saved their last Army/Muster
 *  die to bring Saruman into play on their final Action"). */
function spendsSarumansDie(state: GameState, a: WotrAction): boolean {
  if (!whiteCouldAnswerSaruman(state)) return false;
  if (state.characters.entered.includes('saruman') || state.characters.eliminated.includes('saruman') || state.nations.isengard.step !== 0) return false;
  const dice = state.dice.shadow;
  if (dice.filter((f) => f === 'muster' || f === 'armyMuster').length !== 1) return false;
  if (a.kind === 'recruitUnit' || a.kind === 'diplomaticAction' || a.kind === 'sarumanMuster') return true;
  if (a.kind === 'bringMinion') return a.minion !== 'saruman';
  // With no plain Army die the engine pays an Army move with the Army/Muster die even
  // when a Character die is in hand (report 6r6u185y1f516i25: the reserve leaked here).
  if (a.kind === 'moveArmy' || a.kind === 'attack') return a.die === 'armyMuster' || (!a.die && !dice.includes('army'));
  return false;
}

function score(state: GameState, actor: Side, a: WotrAction, target: RegionId | null): number {
  const fs = state.fellowship;
  if (actor === 'shadow' && spendsSarumansDie(state, a)) return -20;
  switch (a.kind) {
    case 'moveFellowship':
      // On the Mordor Track, NOT moving costs +1 Corruption/turn — push every turn.
      // …but only one step a turn while the Shadow is far from a military win (6 VP or
      // fewer): the turn's first step already spares the +1 Corruption, and every further
      // step adds a die to the Hunt Box, so each Eye bites harder. With the Shadow at 3 VP
      // a second step at Corruption 8 drew an Eye for 4 and lost the game (report
      // cgghf3wg9ugfy8ku). The last step to the Crack of Doom is always taken.
      // Measured, FP wins: 1128/1118 -> 1274/1270 of 2000 per seed family (z +6.00, +6.03); Corruption deaths 1635 -> 1297 and Ring wins 2162 -> 2429 per 4000, Shadow military wins 119 -> 159; a 4-VP threshold gained less (1229/1244).
      if (fs.mordor !== null && fs.mordor < 4 && state.flags.fellowshipDeclaredOrMovedThisTurn
        && (state.victoryPoints?.shadow ?? 0) <= 6) return 12;
      if (fs.mordor !== null) return fs.corruption >= 11 ? 40 : 95;
      // At a Mordor entrance the only way on is to enter Mordor in the next Fellowship
      // phase, which zeroes Progress anyway: a move from here banks nothing and draws a
      // Hunt. (Reports 5m626h2p5p42263l, 1s5v3a38234y721v: it moved on from the Morannon,
      // was revealed, and the figure stepped back into Dagorlad.)
      if (MORDOR_ENTRANCES.includes(fs.location)) return 1;
      // Likewise once an entrance is within the Progress already banked: the next
      // Fellowship phase declares there and goes in, so another move is a Hunt roll for
      // ground it does not need (report 4v503t4g6f496w49: Progress 1 in Dagorlad).
      if (fs.hidden && toMordor(fs.location) <= fs.progress) return 1;
      // NOT shipped, 2026-11-07 (report uakpnuvmgalut9f7): the same hold once the Progress
      // banked reaches past a Shadow-held Moria. Flat alone (FP wins 1267 / 1260 vs 1270 /
      // 1273), and part of a Free Peoples set that lost ~130 per 4000 together.
      // Pre-Mordor each move triggers a Hunt, so the push eases as Corruption climbs
      // and leans on declare-to-heal to bring it back down. But the old curve
      // (72 - 9x, floor 8) fell off a cliff: by Corruption 5 the Fellowship move lost
      // to almost any army action, so the FP banked no more Progress — and Progress is
      // the ONLY way to reach a Mordor entrance and declare there. The Ring simply
      // stopped moving (player report: "in the beginning it makes quite a lot of
      // regions but then it drops the ball… it has no realistic chance to win
      // non-military"). His diagnosis is right — past Corruption ~5 this score loses
      // to almost any army action and the Fellowship stops banking the Progress that
      // is the ONLY way to reach a Mordor entrance. But reweighting THIS action does
      // not fix it. Two 2000-game A/Bs against the 48.3% / 671-Ring baseline:
      //   78 - 4x, floor 38 : Ring 814, but Corruption deaths 330->1156, military wins
      //                       999->30, FP 40.7% — the FP stops playing the board and
      //                       just sprints into the Hunt.
      //   72 - 9x, floor 25 : Ring 683 (+12, noise), Corruption 388, FP 46.7% — pays
      //                       1.6 points for nothing.
      // Left at the measured-best curve. The real gap is that the AI cannot PLAN the
      // Mordor run (bank Progress, time heal-declares, spend Companions deliberately);
      // it weighs one action at a time, and no single weight buys foresight.
      //   Hunt-box aware (free move on an empty box, ease as it fills): tried and
      //     REVERTED. 2000 games on top of the heal fix — Ring 761->1071 but Corruption
      //     658, military wins across both sides 849->271, FP 50.0%->56.1%, median 15
      //     ->13 turns. Reading the box is sound (it is public, and an empty box really
      //     does skip the roll), but rating a free move at 92 let the push dominate
      //     whenever the box was empty, and 86% of games collapsed into a Ring race.
      //     The lesson repeats: anything that lifts this score's CEILING unbalances the
      //     game, because it competes globally against every other FP action.
      //
      //   Per-turn QUOTA (guarantee the Ring one die per turn at 82, then fall back to
      //     the curve): tried and REVERTED, and it failed hardest of the three —
      //     military wins 849->66, Corruption 390->847, FP 50.0%->54.5%, median 15->11
      //     turns. The reasoning that it was safe ("only one die, so it cannot starve
      //     the board") was simply wrong: one die EVERY turn, in a game that lasts
      //     11-15 turns, is a large share of the FP's dice, and the game ends in a Ring
      //     race before armies matter.
      //
      // Three attempts, one conclusion: every intervention that makes the Fellowship
      // move MORE OFTEN collapses the game into a Ring race, whether it raises the
      // ceiling, flattens the curve, or reserves a die. The heal fix (above) worked
      // because it removed a DEADLOCK — it unsticks a specific frozen state without
      // changing how often the Fellowship moves in a healthy game. The remaining gap is
      // planning (bank Progress -> heal -> make the run), which no per-action number
      // can express.
      //
      //   Fellowship-plan RUN state (docs/ai-fellowship-plan.md, stage 1): a pure
      //     function of public state — "within 2 steps of a Mordor entrance after
      //     banked Progress" — that lifted THIS score to 88, let an Elven Ring buy the
      //     Character die, traded Companions from Corruption 6, and let an entrance
      //     declare beat a rest-heal. Tried and REVERTED (2 x 2000 games vs the
      //     d1795a1 baseline, FP 876 / Ring 630 / military 810 / median 15):
      //       ungated:              Ring 752, corruption 851, military 397, median 11
      //       gated Corruption<=6:  Ring 760, corruption 815, military 425, median 11
      //     The machine did what it was built to do (Mordor entries 1225->1598, mean
      //     entry turn 11.2->9.0) and the game became a Ring race decided by turn 11.
      //     The window is not narrow: Minas Tirith is 3 from Minas Morgul, so RUN was
      //     on for most of the mid-game. Same lesson, fifth time — the bias must be
      //     narrower still, or attach to something other than move frequency.
      //
      // HEAL (fellowshipPlan, stage 2): while resting in a heal-spot, do not move
      // — a move is a Hunt roll that undoes the rest, and the next in-place declare
      // discards the Progress anyway. This LOWERS move frequency, the opposite of
      // every reverted experiment.
      if (fellowshipPlan(state) === 'HEAL') return 5;
      // Not into a Hunt that hits 85% of the time or more: four Hunt dice, three moves, the
      // last at 94% (report qr31l4dxryaozzyw). This only LOWERS move frequency.
      // Measured, FP wins: 1055/1062 -> 1119/1110 (z +2.33, +1.68).
      if (huntHitChance(state) >= 0.85) return 6;
      return Math.max(8, 72 - fs.corruption * 9);
    case 'hideFellowship': return 85;                                  // must hide to keep moving
    case 'separateCompanion': {                                        // rouse a passive nation
      const passiveFp = (['dwarves', 'gondor', 'north', 'rohan'] as Nation[]).some((n) => state.nations[n].step > 0 && !state.nations[n].active);
      // Every Companion who leaves is one less body to absorb Hunt damage (p.42), so
      // the Fellowship keeps a core of four. Without this the AI stripped it turn
      // after turn while any Nation stayed passive (player report: "they take a bunch
      // of guys out of the fellowship… it doesn't help the cause").
      if (fs.companions.length <= 4) return 2;
      // At the gates of Mordor a Companion is worth far more INSIDE the Fellowship:
      // the Mordor Track's Hunt is relentless and Companions are the bodies that
      // absorb it (p.42). Separation is impossible once on the Track (beginSeparation
      // refuses), so what a player sees as "it separated everyone as soon as they got
      // to Mordor" is the AI emptying the Fellowship on the doorstep — the worst
      // possible moment (player report).
      // …and on the doorstep too, once an entrance is within the Progress banked.
      if (fs.mordor !== null || MORDOR_ENTRANCES.includes(fs.location) || (fs.hidden && toMordor(fs.location) <= fs.progress)) return 1;
      // Only to WAKE a Nation: a Companion who can reach a passive Free Peoples City or
      // Stronghold he would rouse. Otherwise separating spends a die and a body the
      // Fellowship still needs (report 3v0c235u2k271235: Merry and Pippin sent to Lórien,
      // the Elves already active, on a Will of the West).
      const rouses = passiveFp && separationDestinations(state, fs.location, separationRange(state, a.companion as never))
        .some((r) => separationActivates(state, a.companion as never, r));
      return rouses && fs.corruption < 6 ? 40 : 2;
    }
    case 'attack': {
      // SORTIE (p.32): we're the boxed garrison attacking the besiegers, so from === to
      // and the REGION's units are theirs, not ours — unitCount(a.from) would measure the
      // enemy. Sallying out forfeits the Stronghold's 6-to-hit protection, and if the
      // whole garrison dies the Stronghold falls outright, so only go when clearly
      // stronger; breaking the siege is worth the Stronghold's VP.
      const sortieBox = sortieForce(state, a.from, actor);
      if (sortieBox) {
        const mine = forceUnitCount(sortieBox), theirs = unitCount(state, a.to);
        if (theirs === 0 || mine < theirs * 2) return -60;
        return (mine - theirs) * 8 + REGIONS[a.to]!.vp * 20 + 10;
      }
      // Only the units At War go in (report y8goiziqkbfoa995: four Dwarves not At War
      // were counted, and one North Regular attacked two Southrons alone).
      const fromU = atWarUnits(state, a.from), toU = unitCount(state, a.to);
      if (fromU < toU) return -50;                                     // don't attack uphill
      // An attack needs a purpose: a City or Stronghold to take, or the Witch-king or
      // the Mouth of Sauron to catch. Trading dice in open country with an Army the
      // Shadow can refill only wears down the side that can't (report vwqtzhmmsqntyknl).
      // Measured, FP wins, 2000 games x 3 families: 1160 / 1141 / 1131 -> 1134 / 1168 / 1154.
      if (actor === 'fp' && a.from !== a.to && REGIONS[a.to]!.settlement !== 'City' && REGIONS[a.to]!.settlement !== 'Stronghold'
        && !state.regions[a.to]!.characters.some((c) => c === 'witch-king' || c === 'mouth-of-sauron')) return -45;
      // Fortified targets (City first round, Stronghold siege every round) mean the
      // attacker hits on 6s while the defender hits on 5s — a near-even force just
      // bleeds. Require a real margin before assaulting a defended fortification.
      const fortified = a.from !== a.to && !!REGIONS[a.to]!.settlement && REGIONS[a.to]!.settlement !== 'Town' && toU > 0;
      if (fortified && fromU < toU * 2) return -40;
      // Assault (from===to): the garrison is in the SIEGE BOX (toU counts ourselves);
      // storming also hits on 6s vs the defender's 5s — same margin rule.
      if (a.from === a.to) {
        const box = state.regions[a.to]!.siegeBox;
        const gar = box ? Object.values(box.units).reduce((s2, u) => s2 + (u?.regular ?? 0) + (u?.elite ?? 0), 0) : 0;
        if (gar > 0 && fromU < gar * 2) return -40;
      }
      let atk = (fromU - toU) * 8 + REGIONS[a.to]!.vp * 25 + 25 - wakePrice(state, actor, a.to, true) * WAKE_W_ACTION;
      // Stage the Ringwraiths first (player report): a big fortified fight with thin
      // Leadership, a Character die still in hand, and Nazgûl elsewhere to bring —
      // ease THIS attack below the fly-in scores so the wraiths arrive before the
      // dice are rolled. Tightly gated; the attack fires as normal next activation.
      if (actor === 'shadow' && (fortified || a.from === a.to) && state.dice.shadow.includes('character')) {
        const r = state.regions[a.from]!;
        const lead = r.nazgul + (r.characters.includes('witch-king') ? 2 : 0);
        const wraithsElsewhere = Object.entries(state.regions)
          .some(([id, rr]) => id !== a.from && (rr.nazgul > 0 || rr.characters.includes('witch-king')));
        if (lead < 3 && wraithsElsewhere) atk -= 30;
      }
      return atk;
    }
    // Aragorn / Gandalf the White: +1 FP Action die, permanently — worth more than
    // any single action, so it outranks even the Fellowship push (72 at Corruption
    // 0), which previously stole the Will die whenever it was the last one left
    // (player feedback: "your two Prime Directives should be getting GtW and
    // Aragorn out ASAP for the extra dice").
    case 'bringUpgrade': return 90;
    case 'bringMinion': {
      let v = 55 - (target ? Math.min(10, dist(a.region, target)) : 0); // +1 die and a strong leader — placed toward the front
      // Saruman sooner: his Action die, his abilities and the cards that need him are
      // worth more than the next step on the Political Track, which can wait (report
      // 1q112f1z0d6x262j). But the first Minion in play is what lets Gandalf the White
      // come — so while the Free Peoples hold an unused Will of the West and the White
      // could come this turn, hold him back (he waits for their last die).
      // Held back firmly, not just discounted: at −30 he still came whenever nothing else
      // scored higher (report k90pu3ftiq97aevx).
      if (a.minion === 'saruman') v += whiteCouldAnswerSaruman(state) ? -60 : 25;
      // The Witch-king and the Mouth of Sauron are Leaders: they belong with an Army
      // (report 2jgxdumh7qp76nzf: the Mouth arrived in an empty Dol Guldur while two
      // Regulars stood in Minas Morgul).
      if (a.minion !== 'saruman') v += armyHere(state, a.region, 'shadow') ? Math.min(8, unitCount(state, a.region)) : -12;
      return v;
    }
    case 'recruitUnit': return recruitScore(state, actor, a, target); // build the war stacks WHERE THEY MATTER
    case 'moveArmy': return armyMoveScore(state, actor, a.from, a.to, target);
    case 'moveCharacter': return moveCharacterScore(state, actor, a, target); // reposition Nazgûl/Companions
    case 'diplomaticAction': return diplomaticScore(state, actor, a.nation); // mobilize toward At War
    case 'companionMuster': // a Companion advances its Nation toward War (any die) — mobilization
      return state.nations[a.nation].step > 0 ? 28 : 6;                // worth it only while the Nation isn't yet At War
    case 'sarumanMuster': {                                              // Voice of Saruman: a big Isengard build / Elite upgrade
      // Worth more than a plain muster with the same die: three Regulars (one in each
      // Isengard Settlement) against two, or two Orthanc Regulars made Elites — each a
      // Leader too while Saruman stands (reports 504m0n0r2o0m4h4w, 5i2d2w166c672j1p:
      // the Shadow kept mustering in North Dunland and Orthanc instead).
      // Priced by what it actually yields: with a single Elite left in the pool the
      // upgrade promotes ONE Regular, and with a single Regular left the recruit places
      // ONE — both worse than a plain muster of an Elite (reports 290o72523h2w0o0g,
      // 2w4n2f1y1y4o5j59).
      // HALF WEIGHT (2026-11-23). The tournament leader (Normal) almost never uses the
      // Voice: in 2,973 decisions where it was on offer it plain-recruited instead, mostly
      // an Elite in Orthanc. Measured, 2000 games x 2 families, Shadow wins:
      //   vs the heuristic FP  826 / 801 -> 847 / 867
      //   vs the human-like FP 1111 / 1093 -> 1134 / 1121   (+138 of 8000, up in all four)
      // Never using it scored +131 but dipped once (human-like f1 -3). Against CWOTR
      // (local, 90 Shadow games) it was neutral: 63 -> 60, z -0.48.
      const VOICE_WEIGHT = 0.5;
      const pool = state.reinforcements.isengard;
      if (a.mode !== 'recruit') {
        const n = Math.min(2, state.regions['orthanc']!.units.isengard?.regular ?? 0, pool.elite);
        return VOICE_WEIGHT * (n >= 2 ? 62 : 10);
      }
      // A Regular in EVERY Isengard Settlement — one landing on a full stack is lost (report 3t5w710l563l4s4t).
      const held = ISENGARD_SETTLEMENTS.filter((r) => settlementCtrl(state, r) === 'shadow');
      const full = held.filter((r) => unitCount(state, r) >= STACKING_LIMIT).length;
      const placed = Math.min(held.length - full, pool.regular);
      return VOICE_WEIGHT * (placed <= 1 ? 10 : 40 + placed * 9 - full * 12);
    }
    case 'useElvenRing': return elvenRingScore(state, actor, a);       // change a die's face (conservatively)
    case 'playEvent': {
      // A heal card at ZERO Corruption heals nothing — playing it burns a card and a
      // die for literally no effect (player report: "why did they play a card that
      // didn't do anything? they had no corruption"). 25 was low but still won the
      // argmax on a quiet turn 1. Below every real option, so it is never chosen.
      if (actor === 'fp' && HEAL_EVENTS.has(a.cardId)) {
        if (fs.corruption === 0) return -5;
        // Mirror of Galadriel heals only in Lórien; elsewhere its Will die is worth a card and
        // a die only to bring Aragorn or Gandalf the White (report rr3kg73d54o3suty: played at
        // Corruption 9 on the Mordor Track for nothing). Measured, FP wins: 1055/1062 -> 1057/1059 (z +0.22, -0.27).
        if (a.cardId === 'fp-char-13' && !mirrorWorth(state)) return 3;
        // A revealed Fellowship hides first: the Character or Will die that could hide it
        // goes there (report pjpt6fwls55eeqgo: Athelas while revealed). Measured, FP wins: 1055/1062 -> 1033/1070 (z -1.67, +0.58).
        if (!fs.hidden && state.dice.fp.some((f) => f === 'character' || f === 'will')) return Math.min(80, fs.corruption >= 6 ? 95 : 25);
        return fs.corruption >= 6 ? 95 : 25;
      }
      // The Power of Tom Bombadil is the Shire's card; once the Shire has fallen or a
      // Shadow Army stands in it, hold it for its Combat half, Advantageous Position
      // (report vvy5q3p4ep6nm0b1).
      if (actor === 'fp' && a.cardId === 'fp-str-03'
        && (settlementCtrl(state, 'the-shire') === 'shadow' || armyHere(state, 'the-shire', 'shadow'))) return 3;
      // Olog-hai and Half-orcs and Goblin-men add a single unit: worth an Event die, not
      // the Army die that could march an Army instead (report e3b5fsxvcnghmirn).
      // Measured, Shadow wins: vs the heuristic FP 946 / 955 -> 932 / 948; vs the human-like FP 1089 / 1022 -> 1072 / 1036 (flat on both).
      if (actor === 'shadow' && (a.cardId === 'sh-str-13' || a.cardId === 'sh-str-14') && !state.dice.shadow.includes('event')) return 8;
      if (actor === 'shadow' && CORRUPT_EVENTS.has(a.cardId)) return 70;
      // Gwaihir / We Prove the Swifter wait for a use: a separation that wakes a Nation (the
      // Character-die rule), or a separated Companion to move somewhere useful. Played
      // anyway, they flew a Hobbit out of the Fellowship to an Edoras nobody threatened
      // (report f9c0wf21kf34mol9). Measured, FP wins: 1041/1038 -> 1059/1041 (z +1.02, +0.17).
      if (actor === 'fp' && (a.cardId === 'fp-char-15' || a.cardId === 'fp-char-16')
        && !fpSeparationWorth(state) && !separatedMoveWorth(state, a.cardId)) return 3;
      // Book of Mazarbul / Fear! Fire! Foes! only when a Companion can take its Nation to War
      // (report 012rs8spg5ovmr9j: played with nobody able to reach Erebor), and King Brand's
      // Men, with Dale lost, is a card draw that costs a card: below a plain draw, so the
      // Muster die recruits (report iegsle0p8xu2huxz). Measured, FP wins: 1041/1038 -> 1079/1037 (z +1.93, -0.05).
      if (actor === 'fp' && (a.cardId === 'fp-str-04' || a.cardId === 'fp-str-07') && !companionCardRouses(state, a.cardId)) return 3;
      if (actor === 'fp' && a.cardId === 'fp-str-19'
        && (settlementCtrl(state, 'dale') === 'shadow' || armyHere(state, 'dale', 'shadow') || state.reinforcements.north.regular === 0)) return 5;
      // Wisdom of Elrond's edge over a Muster die is waking a passive Nation; with every one
      // it could move already active, the die does the same and the card is kept (report
      // d4l5baybv9btblcv). Measured, FP wins: 1285/1270 -> 1303/1250 of 2000 per seed family (z +1.42, -1.54).
      if (actor === 'fp' && a.cardId === 'fp-str-08'
        && (['dwarves', 'elves', 'gondor', 'north', 'rohan'] as Nation[]).every((n) => state.nations[n].step === 0 || state.nations[n].active)
        && state.dice.fp.some((f) => f === 'muster' || f === 'armyMuster')) return 5;
      // A two-part recruit card with one part dead does no more than a Muster die, so the
      // die recruits and the card is kept (report 0aqj1046zd6zn79b: Imrahil of Dol Amroth
      // with no Gondor Leader left). Measured, FP wins: 1128/1118 -> 1145/1120 of 2000 per seed family (z +1.76, +0.22).
      if (actor === 'fp' && recruitCardHalfDead(state, a.cardId)) return 5;
      // The Ents Awake (Treebeard, Huorns, Entmoot) roll three dice at 4+ against the Shadow
      // Army in Orthanc, and eliminate Saruman outright when he is there without one. Scored
      // as an ordinary Event card, the Free Peoples never took either chance (report
      // xwtcu1kv2lrk63a8: Gandalf the White in Fangorn, Saruman alone in Orthanc). Measured
      // 2026-11-28 against 2e542a1, FP wins vs the heuristic Shadow over 3 x 2000:
      // 1133 / 1101 / 1123 -> 1134 / 1135 / 1152 (+64, flips +315 -251, z 2.7). The
      // Saruman clause alone was flat (it rarely arises in self-play); the gain is the small
      // garrison, which three dice can clear.
      if (actor === 'fp' && ENTS_CARDS.has(a.cardId)) {
        const o = state.regions['orthanc']!;
        const units = Object.values(o.units).reduce((n, u) => n + (u?.regular ?? 0) + (u?.elite ?? 0), 0);
        if (units === 0 && o.characters.includes('saruman')) return 90;
        if (units > 0 && units <= 2) return 60;
      }
      // On the Mordor Track a special Hunt tile is in the pool for the Free Peoples' very
      // next step, so it goes in before anything else (report jwmzip9icferu71a: Give it to
      // Uss! came after recruiting the Mouth of Sauron).
      if (actor === 'shadow' && SPECIAL_TILE_CARDS.has(a.cardId) && fs.mordor !== null) return 92;
      // Threats and Promises bars a Muster die from advancing a passive Nation, so it goes
      // down while the Free Peoples still hold one to spend (report ogkqsw8p1k3ygah3: played
      // as the last action of the turn, after their Muster dice were gone).
      if (actor === 'shadow' && a.cardId === 'sh-str-05' && fpCanMusterPassive(state)) return 66;
      // Cruel Weather sets the Fellowship back one region; played while the Free Peoples can
      // still move it this turn, they simply walk the region back (report qrfbl7pj707a7w0e:
      // a Will of the West was still in hand). Held while they have a die that moves it and
      // the Shadow keeps a die that can play the card later.
      if (actor === 'shadow' && a.cardId === 'sh-char-10' && fpCanStillMoveFellowship(state) && shadowKeepsCardDie(state)) return 3;
      // …and never played where every neighbour is nearer Mordor: from Rivendell, a dead end,
      // both roads lead toward Mordor, so the card handed the Free Peoples a free step
      // (report qvbtrxo6p0jag62o).
      if (actor === 'shadow' && a.cardId === 'sh-char-10' && !cruelWeatherSetsBack(state)) return 0;
      // The Day Without Dawn discards the Free Peoples' unused Will of the West dice, so it
      // goes down while they still hold them, and waits while they hold none (report
      // xy4mcfzfpp6ut5i6: played late, it caught one of two).
      if (actor === 'shadow' && a.cardId === 'sh-str-04') {
        const wills = state.dice.fp.filter((d) => d === 'will').length;
        return wills ? 50 + wills * 20 : 1;
      }
      // Tried 2026-10-25: holding the special Hunt-tile cards (Shelob's Lair, The Ring is
      // Mine!, On, On They Went, Give it to Uss!) while the Fellowship is more than four
      // regions from Mordor, drawing a card instead and discarding them first at the hand
      // limit (report 4rkhynhht4wkl4cn). Shadow −102 (heuristic) and −122 (human-like)
      // per 4000: played early, the tile is waiting when the Fellowship arrives.
      // The Hunt-tile and Nazgûl-search cards are at their best while the Fellowship is
      // hidden and a reveal would land it in, or drag it through, a Shadow Stronghold on
      // its road — Moria, Minas Morgul, the Morannon — for the extra tile it draws there
      // (report 3i6v0h5m4a4t0b3v, the narrower version of 5x6y452a4o4s210z).
      if (actor === 'shadow' && HUNT_TILE_CARDS.has(a.cardId) && fs.hidden && fs.mordor === null && revealHitsShadowStronghold(state)) return 72;
      // NOT held back while the Fellowship is revealed: the Hunt-tile and Nazgûl-search
      // cards (Orc Patrol, Isildur's Bane, Foul Thing from the Deep, Nazgûl Search, The
      // Nazgûl Strike!) can reveal it, so report 5x6y452a4o4s210z asked for them to wait
      // until it hides. Tried 2026-10-15 (score 8 while revealed): Shadow wins against
      // bdd9558 499->491, 508->494 (heuristic FP), 616->604, 604->583 (human-like), -55.
      // A tile drawn now still deals its damage; the AI holding the card loses more than
      // the reveal it might later buy.
      // Dreadful Spells rolls one die per Nazgûl: with one or two it is a fraction of the
      // card, so it waits for a gathering of three or more (report 1z006a1e11730v2p).
      if (a.cardId === 'sh-char-19' && dreadfulSpellsBestDice(state) < 3) return 8;
      // Flocks of Crebain buys +1 on a Hunt ROLL, and on the Mordor Track no Hunt roll
      // ever happens (p.43: the tile is drawn automatically) — so on the table there it
      // is simply dead. Keep it for its combat half instead (player report: "SP played
      // Flocks of Crebain while I was in Mordor (no effect)").
      if (a.cardId === 'sh-char-16' && fs.mordor !== null) return 1;
      // The Lidless Eye trades the die that plays it, plus up to three more, for Eyes in
      // the Hunt Box that only bite if the Free Peoples go on to move the Fellowship this
      // turn — and they may have no Character die left to do it. A human holds it for its
      // combat half (player report 0p0317323p0h3v66: "ban the AI from playing it").
      // Below every real option, so it is never chosen as an Event. Measured 2026-10-13
      // against 07df9c2, Shadow wins over 3 x 2000: heuristic FP 471/476/521 ->
      // 516/497/528 (+73), human-like FP 642/600/601 -> 660/640/626 (+83).
      if (a.cardId === 'sh-char-18') return -5;
      // Paths of the Woses may be played even when the Army will not all fit at Minas
      // Tirith (the stacking limit is settled after the move, report u4sk4hbvc4vjzrz3) —
      // but the AI moves the whole Army, so it would only be removing its own units. It
      // plays the card exactly when it could before: when the whole Army fits.
      if (a.cardId === 'fp-str-11' && !wosesFitsWhole(state)) return -5;
      // Worn with Sorrow and Toil only bites "if a Companion IN THE FELLOWSHIP is taken
      // as a casualty" — and a Companion can never rejoin the Fellowship, so with the
      // Fellowship down to the Ring-bearers the trigger can never fire again for the
      // rest of the game. Keep it for its combat half (Words of Power) instead (player
      // report: "SP played Worn with Sorrow & Toil when there were no Companions in the
      // Fellowship. No effect.").
      if (a.cardId === 'sh-char-15' && fs.companions.length === 0) return 1;
      // Balrog of Moria only fires when the Fellowship moves into/out of/through
      // Moria. Once Moria is BEHIND the Fellowship (or it is on the Mordor track)
      // the table half is dead and the card's combat half (Durin's Bane) is its
      // remaining value — keep it (player report: "AI played Balrog of Moria when I
      // was well past Moria... removed the ability to play it for combat effect").
      if (a.cardId === 'sh-char-17' && !moriaAhead(fs)) return 1;
      // Threats and Promises only bars the FP from advancing a PASSIVE Nation with a
      // Muster die — once every FP Nation is active it's a dead table card; keep it
      // for its combat half (Devilry of Orthanc). Same trap as Wormtongue (player
      // report: "played Threats & Promises after the Witch-King activated all FP nations").
      if (a.cardId === 'sh-str-05' && (['dwarves', 'elves', 'gondor', 'north', 'rohan'] as Nation[]).every((n) => state.nations[n].active)) return 1;
      // Stormcrow's real prize is setting a Nation back on the Political Track; a Nation
      // already at its farthest step only loses a unit (report fy8fvfwd0jgqrrom: the Elves
      // at step 3 on turn 1). Kept for its combat half until a target can be set back.
      if (actor === 'shadow' && a.cardId === 'sh-str-06' && stormcrowNations(state).every((n) => state.nations[n].step >= 3)) return 1;
      // A card with a strong COMBAT box (Deadly Strife etc.) is usually worth more
      // held for battle than played as its event — burning it is weak play (player
      // report: "Return to Valinor for the top half is VERY weak").
      // A recruit card with FIXED regions must recruit to the full extent (p.21), so a
      // region already at the stacking limit throws the surplus straight away — the
      // Shadow played Musterings of Long-planned War into a full Gorgoroth and removed
      // the five Southrons it had just recruited (player report 3t5w710l563l4s4t).
      const waste = actor === 'shadow' ? (FIXED_RECRUITS[a.cardId] ?? []).reduce((w, [r, n]) => w + Math.max(0, unitCount(state, r) + n - STACKING_LIMIT), 0) : 0;
      // …and units the pool cannot supply are units the card never places: A New Power is
      // Rising with three Isengard figures left recruited three of its six, where an attack
      // first would have refilled the pool (report ceohaqegxw9j8mr9).
      const fixed = actor === 'shadow' ? FIXED_RECRUITS[a.cardId] : undefined;
      if (fixed) {
        const pool = state.reinforcements[REGIONS[fixed[0]![0]]!.nation as Nation];
        const short = Math.max(0, fixed.reduce((t, [, n]) => t + n, 0) - pool.regular - pool.elite);
        if (short > 0) return 35 - combatCardValue(combatModsFor(a.cardId)) * 3 - waste * 8 - short * 8;
      }
      // A card that is nothing but an attack, every one of them outmatched, is held: once
      // played the attack must be made (report 33cvnu5qx834ecl2: Help Unlooked For sent
      // one Regular against ten units).
      const ts = getHandler(a.cardId)?.targets?.(state, actor) ?? [];
      if (ts.length && ts.every((t) => t.mode === 'attack' && t.from && t.to && cardAttackOutmatched(state, t.from as RegionId, t.to as RegionId))) return 1;
      return 35 - combatCardValue(combatModsFor(a.cardId)) * 3 - waste * 8;
    }
    case 'forceDiscardCard':
      // Shadow: burning a die + two hand cards to lift A Power too Great / Tom
      // Bombadil is worth it ONLY when the ban actually blocks the campaign —
      // i.e. our current march target is one of the barred regions.
      if (actor === 'shadow' && a.via === 'cards') {
        return target && (SH_FORCE_DISCARD_UNLOCKS[a.cardId] ?? []).includes(target) ? 45 : 1;
      }
      // FP: lifting the Palantír / Denethor's Folly. Tried 2026-11-28 (report
      // 6j5q27p4x7i2hvcr: "never gets rid of the Palantír"): the Palantír at 45 by Will of
      // the West, and also at 40 by die + Elven Ring. FP wins vs the heuristic Shadow
      // 1133 / 1101 -> 1126 / 1102 and 1128 / 1100: flat, so the die is worth more kept.
      return 20;
    // The Free Peoples draw from the Character deck: its heals and moves are what the
    // Fellowship needs (report 3pc3txl1h69xdpws). Measured, FP wins: 1055/1062 -> 1084/1059 (z +1.68, -0.17).
    case 'drawEvent': return actor === 'fp' && a.deck === 'character' ? 13 : 12;
    case 'skipDie': return 1;
    // The Free Peoples pass rather than spend a die on a weak action while nothing presses
    // them — a human holds dice back to answer the Shadow's moves (report cgvz3xaorxeczwjb).
    // Measured 2026-11-08 against 2665e98: FP wins 1170 / 1191 -> 1188 / 1177 (heuristic
    // Shadow); against the human-like FP the Shadow 1096 / 1096 -> 1072 / 1093.
    case 'pass': return actor === 'fp' && !fpPressed(state) ? 25 : 0;
    default: return 2;
  }
}

/** Total Army figures a Nation has on the board — the weight waiting behind its
 *  Political Track position, unlocked for offense once it goes At War. */
function nationArmy(state: GameState, nation: Nation): number {
  let n = 0;
  for (const r of Object.values(state.regions)) {
    const u = r.units[nation]; if (u) n += u.regular + u.elite;
    if (r.siegeBox) { const su = r.siegeBox.units[nation]; if (su) n += su.regular + su.elite; }
  }
  return n;
}

/** Advancing a Nation on the Political Track (rulebook p.35). Going At War unlocks
 *  that Nation's Army for attack, so weight by proximity-to-War AND the size of the
 *  Army waiting behind it — finishing a big Nation's march to War is a far bigger
 *  tempo swing than mustering one more unit. A passive Nation can't pass step 1
 *  until activated, so nudging it is worth little. Replaces a flat score that let
 *  tie-break noise advance (e.g.) a stuck passive Nation over Sauron-one-from-War. */
function diplomaticScore(state: GameState, actor: Side, nation: Nation): number {
  const ns = state.nations[nation];
  if (actor === 'shadow') {
    if (!ns.active) return 12;                                          // can't reach War yet — barely worth a die
    const army = Math.min(nationArmy(state, nation), 10);
    const proximity = ns.step === 1 ? 46 : ns.step === 2 ? 30 : 20;     // one step from War is the decisive unlock
    // NOT a "blocked at the gate" bonus. Report ql63eqcko4i5n20v ("over-musters…
    // should attack somewhere") led to a measurement: musters almost never fire into an
    // empty pool (low on 6% of turns, still placing units), but a stack held back only by
    // the Political Track does park — nine Southrons in West Harondor beside a Pelargir
    // held by one to three, still two steps from War, in 5 of 100 games against the
    // human-like yardstick, while the Muster dice went on Minions and recruits. Tried
    // 2026-10-12: +20 here when 5+ of the Nation's units stand next to an FP Settlement.
    // Shadow attacks rose 572 -> 714 per 100 games, but wins against 8292a8f did not:
    // heuristic FP 835->860, 883->893, 909->857; human-like 915->958, 910->865, 933->921
    // (-31 over 12000 games, noise). Reverted.
    // Isengard's War is also the door for Saruman (his Action die, his abilities, the
    // cards that need him), so it goes first while he is still to come — Sauron's bigger
    // Army otherwise always won the die, and the "Saruman sooner" bonus never got its
    // chance (report 412b503z4a554d3w: Sauron to War, then an Elite in Angmar).
    const saruman = nation === 'isengard' && !state.characters.entered.includes('saruman') && !state.characters.eliminated.includes('saruman') ? 25 : 0;
    return proximity + army * 2 + saruman;
  }
  if (!ns.active) return 8;                                             // FP advances toward War reactively
  // NOT shipped, 2026-11-07 (report y4e51heiq8055xok): holding back the first Free Peoples
  // Nation to reach War, the Witch-king's door. Flat alone (1269 / 1274 vs 1270 / 1273);
  // with the Moria hold, the Elven Ring and the muster rule below, ~130 per 4000 worse.
  // Finish one Nation before starting the next: a step only pays once the Nation is At
  // War, and North then Elves left both two steps short (report 334n152r4u1p2h3o).
  // The last step waits while a Shadow Army stands beside one of the Nation's Settlements:
  // its attack takes the step for free (report 48d7czzsil8wnkgy: Gondor to War with a die
  // just before Minas Tirith was attacked). Measured, FP wins: 1285/1270 -> 1310/1273 of 2000 per seed family (z +1.20, +0.13).
  if (ns.step === 1 && nationUnderThreat(state, nation)) return -1;
  return ns.step === 1 ? 30 : ns.step === 2 ? 24 : 20;
}

/** A Shadow Army stands in or beside a Free Peoples-held Settlement of this Nation. */
function nationUnderThreat(state: GameState, nation: Nation): boolean {
  return (Object.keys(REGIONS) as RegionId[]).some((id) => REGIONS[id]!.nation === nation && !!REGIONS[id]!.settlement
    && settlementCtrl(state, id) === 'fp' && (armyHere(state, id, 'shadow') || enemyNear(state, id, 'shadow', 1)));
}

/** A Shadow Army stands beside a Free Peoples Settlement worth Victory Points. */
function fpPressed(state: GameState): boolean {
  return (Object.keys(REGIONS) as RegionId[]).some((id) => (REGIONS[id]!.vp ?? 0) > 0 && settlementCtrl(state, id) === 'fp' && enemyNear(state, id, 'shadow', 1));
}

// NOT shipped, 2026-11-07 (report yibbe17joi301d6x): +40 / +45 for a Free Peoples recruit
// into a City or Stronghold with a Shadow Army next door while a Muster die is in hand.
// Flat alone (FP wins 1186 / 1194 vs 1176 / 1213); in the combined set, worse.
/** Muster where it matters: into/near an existing army or near the campaign target —
 *  not a lone Nazgûl in an empty rear Stronghold (player report: "spent musters on
 *  nazgul in barad-dur (with no army) and angmar"). */
/** Settlements the current decision's Muster options cover (set by chooseAction). */
let recruitPlaces = 0;
function recruitScore(state: GameState, actor: Side, a: Extract<WotrAction, { kind: 'recruitUnit' }>, target: RegionId | null): number {
  // A full region is a legal muster target (p.26 checks the limit after the action), but
  // the AI stays out of it: the excess goes straight back to reinforcements. (A human may
  // use it to swap an Elite in for a Regular; unmeasured for the AI, so not offered to it.)
  if (unitCount(state, a.region) + a.regular + a.elite > STACKING_LIMIT) return -50;
  let s = actor === 'shadow' ? 30 : 16;
  if (armyHere(state, a.region, actor)) s += 10;                       // reinforce a real stack
  if (target) s += Math.max(0, 12 - dist(a.region, target) * 2);       // near the front
  // The Shadow's Muster dice go to the Political Track, Minions, the Voice of Saruman and
  // Nazgûl first; a plain recruit is the fallback (reports oqwst19crttqrf4p,
  // 7yzh545b34c0eflm). A garrison for a threatened Settlement still comes first.
  // Measured 2026-11-02, 2000 games x 2 families, Shadow wins: heuristic FP 730 / 727 ->
  // 780 / 757, human-like FP 916 / 919 -> 1003 / 1003.
  // NOT shipped: the last Muster die held back while the Witch-king waits and the Free
  // Peoples hold a Muster die (report fvwx4i603yvyggw5) — 825 / 779, 1049 / 1064 against
  // 824 / 787, 1093 / 1066: the held die mostly went unused.
  const gap = garrisonGap(state, a.region, actor);
  if (actor === 'shadow' && gap === 0) return Math.min(s, 14);
  // GARRISON. Mustering into an empty VP Settlement we hold is the cheapest possible
  // defence — it conjures a defender on the spot, so no army has to leave the front to
  // cover it. Weighted above the march-toward-the-target term, because losing a
  // Stronghold hands the enemy 2 VP outright while a slightly slower advance costs
  // nothing so concrete.
  // Scaled by how close the enemy is to their VP threshold: with the board quiet this
  // is exactly the weight measured when the term was introduced, but once they are
  // genuinely closing, covering our own Settlements outranks pressing the attack.
  s += gap * ((REGIONS[a.region]!.vp ?? 0) * 20 + 30) * (1 + 1.5 * enemyPressure(state, actor));
  // One Settlement to muster in: the second figure of a pair has nowhere to go, so the
  // choice is one figure, and an Elite is the strongest. The three used to tie, so a
  // lone Leader came up a third of the time (report rascx2kwdb4i7oed: Dol Amroth).
  if (actor === 'fp' && recruitPlaces <= 1) s += a.elite ? 4 : a.leader ? -4 : 0;
  // A Leader leads an Army; one mustered beside a lone Regular leads nothing (report 416f0yisc0k6sh3x).
  if (actor === 'fp' && a.leader && unitCount(state, a.region) < 3) s -= 12;
  // A siege holds five units, so a sixth mustered into a Stronghold is lost when it is
  // besieged; put it in another Settlement, where it slows the Shadow (report
  // bjaorj7zt5c8g0h0).
  if (actor === 'fp' && recruitPlaces >= 2 && REGIONS[a.region]!.settlement === 'Stronghold' && unitCount(state, a.region) >= 5) s -= 25;
  // NOT a Free Peoples "muster where the Shadow is about to strike" term. Reports
  // 40736j3x5z665456, 1m4j350n0t1x0u6o, 6c502v5f6d1e6t5z (Gondor, the Woodland Realm,
  // Edoras) asked the FP to muster before the Fellowship moves when a Shadow Army is
  // near. Tried 2026-10-13: +35 here with a Shadow Army within two regions. FP wins
  // 1166->1134, 1119->1111 against bef53ae (-40): the extra musters came out of the
  // Fellowship's dice. The narrower version — +25 only with a Shadow Army ADJACENT to a
  // City or Stronghold — measured 1303->1259, 1269->1269, 1262->1280 against ea944c0
  // (-26). Not shipped either. The reporter's conservative version (3f5j4h20071i6y3x) —
  // +25 only when a Muster or Army/Muster die pays and Strider is not the Guide, so no
  // die the Fellowship could use goes to it — measured 1506->1497, 1501->1488,
  // 1480->1457 against 9fa5313 (-45). Not shipped. Self-play's slow Shadow rarely makes
  // the threat real (the reporter's own reading), so this stays open for a better test.
  return s;
}

/** March toward the campaign target, capture undefended enemy Settlements
 *  outright, and concentrate stacks. */
function armyMoveScore(state: GameState, actor: Side, from: RegionId, to: RegionId, target: RegionId | null): number {
  const enemy: Side = actor === 'fp' ? 'shadow' : 'fp';
  // Luke's fall-through: an army decisively closer to a LATER plan objective
  // marches on that one instead of trekking across the map to objective #1.
  if (actor === 'shadow') target = planTargetFor(state, from, target);
  let s = actor === 'shadow' ? 16 : 8;
  // While the Ring is parked the Shadow is racing an opponent who has stopped racing:
  // lean into captures and marching, which is how a human punishes a resting Fellowship.
  // MEASURED NEUTRAL in self-play (2000 games): Shadow military wins 609->617, FP
  // 50.0%->49.7% — noise. Kept anyway, with the reason stated so it is not mistaken
  // for a validated win: the condition is live (it fires on 5.0% of Shadow decisions,
  // in 187 of 200 games), but self-play cannot really exercise it, because the FP AI
  // leaves as soon as Corruption drops under 4 while a HUMAN parks for as long as the
  // rest is worth it. Against a human this should bite considerably harder than the
  // numbers here suggest. If a later measurement shows it doing nothing against human
  // play either, delete it — an unearned multiplier is a liability.
  const pressing = actor === 'shadow' && fellowshipStalled(state);
  // A Stronghold we already besiege reads as an empty Settlement — its garrison is in
  // the siege box, out of `armyHere`'s sight — so joining the siege scored as a capture.
  // That is a fair pull while the reinforcement fits; once the stack is at the limit it
  // drew Army after Army in to be removed on arrival (report 3t5w710l563l4s4t). Shadow
  // only: no capture credit for a siege the newcomers would overflow.
  const overflowsSiege = (id: RegionId) => actor === 'shadow' && besiegedGarrison(state, id, actor) > 0
    && unitCount(state, id) + unitCount(state, from) > STACKING_LIMIT;
  const held = (id: RegionId) => armyHere(state, id, enemy) || overflowsSiege(id);
  // A Fortification (Osgiliath, the Fords of Isen) is never captured and is worth nothing
  // (p.10; the engine's captureIfEnemySettlement skips it), but it still read as an enemy
  // Settlement, so walking an Army back onto an empty one scored a 25-point capture: the
  // Shadow marched Fords of Isen -> Fangorn -> Fords of Isen, a die each way (seen in the
  // snapshot of report xy4mcfzfpp6ut5i6, Westemnet <-> Fords of Isen).
  if (settlementCtrl(state, to) === enemy && !held(to) && REGIONS[to]!.settlement !== 'Fortification') {
    s += (REGIONS[to]!.vp * 30 + 25) * (pressing ? 1.4 : 1);                                // capture
    s -= wakePrice(state, actor, to) * WAKE_W_ACTION;                                       // ...at the political price of it
  }
  if (armyHere(state, to, actor)) s += 10;                                                                // concentrate
  // Re-garrison one of our own VP Settlements that is sitting empty within an enemy's
  // reach. Scored BELOW the equivalent capture so the AI still prefers taking ground to
  // sitting on it — this is meant to stop free walk-ins, not to turn the AI turtle.
  s += garrisonGap(state, to, actor) * (REGIONS[to]!.vp * 18 + 12) * (1 + 1.5 * enemyPressure(state, actor));
  // VACATING a VP Settlement we hold is a cost, not a free move — the score used to
  // weigh only the destination, so a whole-army march out of a Stronghold read as
  // pure profit and the AI walked away from ground it was winning on (player report:
  // "they abandoned Minas Tirith to hold….nothing"). Charged only when the region is
  // ACTUALLY left open: a stack of 2+ keeps the Settlement via the garrison split
  // (same `garrisonWorthy` test, so score and split can't disagree), while a lone
  // unit marching off really does hand it over.
  if (garrisonWorthy(state, actor, from) && unitCount(state, from) < 2) {
    s -= (REGIONS[from]!.vp * 14 + 10) * (1 + 1.5 * enemyPressure(state, actor));
  }
  // …and the one unit that split leaves is itself only half a garrison beside an enemy
  // Army that can storm it, which garrisonGap pays to top up. Charged here at the same
  // rate, or the Shadow walked out of Angmar leaving one unit and straight back in to
  // fill it, three Army dice in a row (self-play seed 3, turn 14).
  if (actor === 'shadow' && garrisonWorthy(state, actor, from) && unitCount(state, from) === 2) {
    s -= loneDefenderGap(state, from, actor) * (REGIONS[from]!.vp * 18 + 12) * (1 + 1.5 * enemyPressure(state, actor));
  }
  // The Free Peoples walking their Army out of a Stronghold with a Shadow Army within
  // two regions: the garrison split leaves one unit, which reads as "held" above but
  // falls to the first assault. Erebor -> Dale and -> Iron Hills, Minas Tirith ->
  // Osgiliath, Woodland Realm with a Shadow Army on the Old Forest Road (reports
  // 52180q19226b5i5j, 2k100f5d3a1d5l6m, 6p5h6c4v0x0v5u3m, 686j2r6o26631e4o).
  if (actor === 'fp' && REGIONS[from]!.settlement === 'Stronghold' && settlementCtrl(state, from) === 'fp'
    && enemyNear(state, from, 'shadow', 2) && !armyHere(state, to, 'shadow')) {
    s -= 45;
  }
  // A Free Peoples Army whose Nation is not yet At War stays home in its Stronghold or
  // City: it cannot attack anything, and walking it out only thins the garrison (report
  // 1b6t691n0q3m360v: Erebor's Army wandered to the Vale of the Carnen with the Dwarves
  // passive; Minas Tirith to Osgiliath with Gondor not At War).
  if (actor === 'fp' && (REGIONS[from]!.settlement === 'Stronghold' || REGIONS[from]!.settlement === 'City')
    && settlementCtrl(state, from) === 'fp' && !armyHere(state, to, 'shadow')) {
    const nations = (Object.keys(state.regions[from]!.units) as Nation[]).filter((n) => FP.has(n) && (state.regions[from]!.units[n]!.regular + state.regions[from]!.units[n]!.elite) > 0);
    if (nations.length && nations.every((n) => state.nations[n].step > 0)) s -= 60;
  } else if (actor === 'fp' && !armyHere(state, to, 'shadow')) {
    // …and one standing anywhere else goes home, if anywhere: the Iron Hills Army
    // wandered to the Vale of the Carnen on turn 1 (report 385r451t3j5q0j0f — "humans
    // would move the Iron Hills unit into Erebor for protection").
    const u = state.regions[from]!.units;
    const nations = (Object.keys(u) as Nation[]).filter((n) => FP.has(n) && (u[n]!.regular + u[n]!.elite) > 0);
    const home = (REGIONS[to]!.settlement === 'Stronghold' || REGIONS[to]!.settlement === 'City') && settlementCtrl(state, to) === 'fp';
    if (nations.length && nations.every((n) => state.nations[n].step > 0) && !home) s -= 40;
  }
  // Walking the field Army out of a siege we hold LIFTS it: the garrison is free again
  // and the next action is spent besieging it back. The Shadow did exactly that, in and
  // out of an FP-held Orthanc, never assaulting (player report q0vopcx9p3bcejso).
  if (actor === 'shadow' && besiegedGarrison(state, from, actor) > 0) {
    s -= REGIONS[from]!.vp * 25 + 20 + (from === target ? 30 : 0);
  }
  // March toward the campaign target — and press harder when that target is standing
  // OPEN, so closing on a free capture outweighs the odds and ends the AI's habit of
  // parking next to an undefended Stronghold (player reports of both sides going quiet).
  // A Free Peoples Army of three or fewer cannot take a Shadow Stronghold, so a lone
  // Regular inching toward the campaign target is a die spent for nothing (report
  // 5h3n20602m3l6h5o: "Carrock → Old Ford… inscrutable").
  // Refined (report 4c5e6k0n373s0a05: "a bit too blunt"): what decides is the garrison
  // it marches on, and Companions — Captains of the West — count as strength.
  const fpStrength = actor === 'fp' ? unitCount(state, from) + state.regions[from]!.characters.filter((c) => FP_COMPANIONS.has(c)).length : 0;
  // …and only within six regions of it: an Army that far away will not get there in this
  // game, and the pull only moved it for nothing. The Grey Havens' Elite and Leader
  // stepped to Harlindon, "one region closer" to an empty Minas Morgul twelve away (report
  // ovvqr38c2w4nls4k). A/B on aff7339, FP wins vs the heuristic Shadow, f1 / f2 / f3:
  // 1120 -> 1158, 1150 -> 1145, 1135 -> 1161; +639 -580 of 6000 (z 1.7).
  // An Army of one or two units feels no pull past three regions: one Elite and a Leader
  // stepped from the Grey Havens toward an empty Orthanc exactly six away (report
  // lxe2cxztqzybbwwj). Measured, FP wins: 1285/1270 -> 1291/1251 of 2000 per seed family (z +0.31, -0.95).
  const farOff = actor === 'fp' && !!target && (dist(from, target) > 6 || (fpStrength <= 2 && dist(from, target) > 3));
  // The Grey Havens garrison stays home: nothing it could reach matters, and it is
  // rarely attacked (report lxe2cxztqzybbwwj). Measured, FP wins: 1285/1270 -> 1288/1260 of 2000 per seed family (z +0.19, -0.62).
  if (actor === 'fp' && from === 'grey-havens' && !armyHere(state, to, 'shadow')) s -= 60;
  if (target && !farOff && !(actor === 'fp' && settlementCtrl(state, target) === enemy && held(target) && fpStrength < unitCount(state, target))) {
    const open = settlementCtrl(state, target) === enemy && !held(target);
    s += -(dist(to, target) - dist(from, target)) * (open ? 20 : 12) * (pressing ? 1.5 : 1);
    if (to === target) s += 30;
  }
  // NOT shipped, 2026-11-04 (2000 games x 2 families against e9e3f7b; base Shadow wins
  // 824 / 787 heuristic, 1093 / 1066 human-like; FP wins 1176 / 1213):
  //  - no Shadow move carrying a single unit unless it captures (reports lwfzbpo5mi536dj7,
  //    e6vw06s9p5c7fkgc, e70gksrzc98iwyjo): 802 / 818, 1080 / 1075 — even, and one
  //    heuristic game ran to the action cap.
  //  - Orthanc's Army stays home while Saruman can still build it, and the Voice stops
  //    recruiting once 3+ Isengard units stand in the field (ka9zuc2c4ogqbc6y,
  //    xlhaqs110nl0dqyc): 816 / 806, 1076 / 1053 — even, slightly down human-like.
  //  - a Free Peoples Army under 5 units doesn't march to a non-Settlement more than two
  //    regions from its target unless joining an Army (3u0wjxt92deb58ra): FP wins 1168 /
  //    1156, -65.
  //  - Minas Morgul's Army leaves by South Ithilien, not North, so it doesn't block the
  //    Morannon's road (ku36pb4rjb7160eh, e70gksrzc98iwyjo): 833 / 810, but 1082 / 1032
  //    human-like (-45).
  // Never march units into a stack that's already full: anything over the 10-unit
  // limit is removed (lost to reinforcements). Penalise per lost unit so the AI
  // would rather not move than over-stack and bleed its own army (player report).
  // …but a Shadow move with room at the far end is trimmed to what fits before it is
  // sent (maybeFitStack), so nothing is lost: charging it anyway froze the Shadow one
  // unit short of a Stronghold assault — 5 in Lamedon beside Dol Amroth, 10 in Pelargir
  // unable to join — and the game never ended (a soak timeout found while measuring
  // report 63hl89a35stuc7as).
  // Don't walk an Army into open ground beside a Shadow Army of four or more that is at
  // least twice its size: it is attacked next turn on the Shadow's terms (report
  // j0trjdk30of313yu: four units beside Minas Morgul's ten). Measured, FP wins,
  // 2000 games x 3 families: 1160 / 1141 / 1131 -> 1144 / 1152 / 1143.
  if (actor === 'fp' && !armyHere(state, to, 'shadow') && settlementCtrl(state, to) !== 'shadow'
    && !(REGIONS[to]!.settlement === 'Stronghold' && settlementCtrl(state, to) === 'fp')) {
    const arrive = unitCount(state, to) + unitCount(state, from);
    const worst = Math.max(0, ...(REGIONS[to]!.adjacency as RegionId[]).filter((r) => armyThreatens(state, r, 'shadow', to, true)).map((r) => unitCount(state, r)));
    if (worst >= 4 && worst >= 2 * arrive) s -= 40;
  }
  const trimmed = actor === 'shadow' && unitCount(state, to) < STACKING_LIMIT;
  const over = trimmed ? 0 : Math.max(0, unitCount(state, to) + unitCount(state, from) - STACKING_LIMIT);
  if (over > 0) s -= 30 + over * 25;
  return s;
}

/** Whether to spend an Elven Ring (a scarce, side-shifting resource). Deliberately
 *  conservative: the FP only converts toward a Character die it LACKS — and only
 *  when keeping the Fellowship moving is worth handing the Ring to the Shadow (on
 *  the Mordor Track, where standing still costs +1 Corruption/turn, or when
 *  revealed and needing to hide). The Shadow only burns its Ring (gone for good)
 *  for an Eye when the Hunt is decisive (Fellowship in Mordor). Otherwise: don't. */
/** A Shadow-held Stronghold with no Shadow Army in it, beside a Free Peoples Army that
 *  is At War: an Army die takes it. */
function ringCapture(state: GameState): boolean {
  for (const id of Object.keys(state.regions) as RegionId[]) {
    if (REGIONS[id]!.settlement !== 'Stronghold' || settlementCtrl(state, id) !== 'shadow') continue;
    if (armyHere(state, id, 'shadow') || state.regions[id]!.besieged) continue;
    if ((REGIONS[id]!.adjacency as RegionId[]).some((r) => armyHere(state, r, 'fp') && atWarUnits(state, r) > 0)) return true;
  }
  return false;
}

function elvenRingScore(state: GameState, actor: Side, a: Extract<WotrAction, { kind: 'useElvenRing' }>): number {
  const fs = state.fellowship;
  if (actor === 'fp') {
    // …or toward an Army die, when an Army can then walk into an empty Shadow-held
    // Stronghold (report 0fzsftnvb7ub1iud: Gondor beside an empty Minas Morgul mustered
    // instead).
    if ((a.to === 'army' || a.to === 'armyMuster') && a.from !== 'character' && a.from !== 'will'
      && !state.dice.fp.includes('army') && !state.dice.fp.includes('armyMuster') && ringCapture(state)) return 70;
    if (a.to !== 'character') return -5;                              // FP only converts toward a Character die
    const faces = state.dice.fp;
    if (faces.includes('character') || faces.includes('will')) return -5; // already have one — don't pass a Ring to Shadow for free
    if (fs.mordor !== null) return 90;                                // Mordor Track: MUST keep moving
    // NOT shipped, 2026-11-07 (report yurin5vxdq8j6zkt): an Elven Ring for a Character die
    // whenever the Fellowship is hidden. Flat alone (FP wins 1202 / 1185 vs 1176 / 1213),
    // but it hurried the Fellowship into Mordor (turn 7.3 vs 8.6) and was the worst piece of
    // the combined Free Peoples set (leaving it out recovered 107 of the 130 lost).
    // Not merely to hide: re-hiding after a reveal buys little (the Shadow has acted by
    // then) and a hidden Fellowship feeds its tile cards (report 04291r2i296h5w1n).
    return -5;
  }
  // …and only while the Free Peoples can still move the Fellowship this turn: a Hunt
  // Box Eye bites only on a move. Revealed on the Track it must hide first, so it needs
  // two Character-capable dice (report 214722232j396x52: the Eye after their last one).
  // NOT shipped: the Ring turned to a Muster die to bring the Witch-king (report
  // 0ov3z4onhjfdrdnp) — 816 / 793, 1078 / 1056 against 824 / 787, 1093 / 1066: the Ring is
  // then gone when the Hunt wants it.
  const fpRing = state.elvenRings.includes('fp') && !state.flags.fpUsedElvenRingThisTurn;
  const movers = state.dice.fp.filter((f) => f === 'character' || f === 'will').length
    + (fpRing && state.dice.fp.some((f) => f !== 'character' && f !== 'will') ? 1 : 0);
  const canMove = movers >= (fs.hidden ? 1 : 2);
  return (a.to === 'eye' && fs.mordor !== null && canMove) ? 35 : -5;  // Shadow: an Eye only when the Hunt is decisive
}

/** Initiating an independent-character move with a Character die. The big win is
 *  the Shadow pouncing a Nazgûl onto a REVEALED Fellowship (Hunt pressure); other
 *  repositioning is modest so it doesn't crowd out higher-value Character-die uses. */
/** How much a Shadow Ringwraith gains by flying INTO the army staged against the
 *  campaign target before the attack goes in (player report: "the AI should have
 *  used [C] to move all the nazgul to the siege before attacking Minas Tirith —
 *  re-rolls, plus extra cards with the Witch-king"). Nazgûl fly any distance on a
 *  Character die, each adds a Leader re-roll die (cap 5, p.30), and the
 *  Witch-king adds Leadership 2. 0 when it wouldn't help: not our army, not the
 *  target's doorstep, or the re-roll cap is already met. */
function nazgulStagingBonus(state: GameState, char: string, to: RegionId, target: RegionId | null): number {
  if (!target || (char !== 'nazgul' && char !== 'witch-king')) return 0;
  if (!armyHere(state, to, 'shadow')) return 0;
  // The staging army: besieging the target (assaults launch from the target region
  // itself) or standing adjacent, ready to attack into it.
  const atDoor = to === target ? !!state.regions[to]!.siegeBox : (REGIONS[to]!.adjacency as RegionId[]).includes(target);
  if (!atDoor) return 0;
  // The re-roll cap is the Army's Combat dice (at most five), and its own Leadership
  // counts toward it — Isengard Elites under Saruman, Nazgûl and Minions already there.
  // Counting only the wraiths sent every Nazgûl to an 8-unit siege of one Regular at
  // Helm's Deep, and none to the hidden Fellowship beside two of them (report
  // 0z730r2v731u1k3a).
  if (forceLeadership(state, state.regions[to]!, 'shadow') >= Math.min(5, unitCount(state, to))) return 0;
  return char === 'witch-king' ? 62 : 56;         // WK: Leadership 2 + his card strength
}

function moveCharacterScore(state: GameState, actor: Side, a: Extract<WotrAction, { kind: 'moveCharacter' }>, target: RegionId | null): number {
  const fs = state.fellowship;
  if (actor === 'shadow') {
    if (unpressesFellowship(state, a)) return -5;
    const staging = nazgulStagingBonus(state, a.char, a.to, target);
    if (staging > 0) return staging;
    // Not onto a Fellowship standing at a Mordor entrance: it goes onto the Track next,
    // where no Hunt is rolled and a Nazgûl's presence buys nothing (report
    // 2i1u3w2d3x5g1j3z). The Nazgûl cards' own moves are a different matter.
    // …and only if no Nazgûl stands there yet: one gives the Hunt its re-roll, a second
    // adds nothing (report 4w6d6l484k5v0f5d: six Nazgûl stacked onto Osgiliath).
    // Hidden or revealed: the re-roll comes from a Nazgûl in the Fellowship's region,
    // the figure's last-known spot (report 5d063j1g3f6s2w6x).
    const pressed = state.regions[a.to]!.nazgul > 0 || state.regions[a.to]!.characters.includes('witch-king');
    if (a.char === 'nazgul') return (a.to === fellowshipRegion(state) && pressPays(state) && !pressed) ? 42 : 6; // never on the Mordor Track
    return 4; // Minions: situational
  }
  // A separated Companion used to score a flat 4 for every destination, so it never
  // went anywhere worth going and simply stood where it was dropped (player report:
  // the FP "take a bunch of guys out of the fellowship anddddd forgot about them").
  // Give the two things a loose Companion is actually FOR real weight:
  //  1. walking into a friendly City/Stronghold of a PASSIVE Nation he can rouse
  //     activates it — the whole point of separating.
  //  2. joining one of our Armies adds its Leadership to every battle it fights.
  // Each counts only if the move GAINS it. Entering an already-active Nation's City,
  // or walking from one Army to another, scored the same, so Gandalf the White
  // wandered for nothing (report 0a3n2s6h3m2p2d3x: "moved Gandalf the White three
  // times in a row").
  if ((a.chars ?? [a.char]).some((c) => separationActivates(state, c, a.to))) return 34;
  // Gandalf the White or Aragorn leaves a vulnerable Army for safer ground, and nobody
  // joins one (report usbyp13ftve00rym). Paired A/B on e368d09, 4000 games vs the
  // heuristic Shadow: FP wins 2271 -> 2268 (flat), Gandalf the White killed 566 -> 405.
  // Shipped for the human opponent, who hunts heroes on purpose (John, 2026-12-04).
  const chars = a.chars ?? [a.char];
  if (chars.some((c) => PRIZED_COMPANIONS.has(c)) && armyVulnerable(state, a.from) && settlementCtrl(state, a.to) !== 'shadow'
    && !armyHere(state, a.to, 'shadow') && !armyVulnerable(state, a.to)) return 30 + (armyHere(state, a.to, 'fp') ? 5 : 0);
  if (leavesFangorn(state, a.from, a.to, chars)) return 1;
  if (armyHere(state, a.to, 'fp') && !armyHere(state, a.from, 'fp') && !armyVulnerable(state, a.to)) return 18;
  return 2;
}

/** Hits scored by `n` Combat dice hitting on `t`+, with up to `lead` misses re-rolled
 *  on `rt`+ (a 1 always misses, a 6 always hits), as a distribution over 0..n. */
function hitDistribution(n: number, t: number, lead: number, rt: number): number[] {
  const p = (7 - Math.min(6, Math.max(2, t))) / 6, pr = (7 - Math.min(6, Math.max(2, rt))) / 6;
  const binom = (k: number, q: number) => {
    const d = [1];
    for (let i = 0; i < k; i++) { d.push(0); for (let j = d.length - 1; j >= 0; j--) d[j] = d[j]! * (1 - q) + (j ? d[j - 1]! * q : 0); }
    return d;
  };
  const out = new Array<number>(n + 1).fill(0), first = binom(n, p);
  first.forEach((ph, h) => binom(Math.min(lead, n - h), pr).forEach((pr2, r) => { out[h + r]! += ph * pr2; }));
  return out;
}

/** What a "both Armies add N" card (Deadly Strife, Desperate Battle) is worth to `side`
 *  this round: the extra hits it lands on the enemy minus the extra hits it lets the
 *  enemy land, each capped by what the other Army can absorb. The player who reported
 *  the old "only with more dice" rule pointed out why both caps matter (report
 *  3w0r36515c5d2q6w): a small Army's losses are bounded, so the bigger side's extra hits
 *  go to waste while the small side's land in full; and the attacker hitting on 6
 *  (a siege, or a City/Fortification's first round) gains more from the bonus than a
 *  defender hitting on 5 once Leader re-rolls are counted. */
function sharedBonusEdge(state: GameState, side: Side, mods: CombatMods): number {
  const pc = state.pendingCombat!;
  const force = (s: Side): Force => {
    const region = s === pc.attacker ? pc.from : pc.to;
    return pc.boxed === s ? state.regions[region]!.siegeBox! : state.regions[region]!;
  };
  const hp = (f: Force) => Object.values(f.units).reduce((t, u) => t + u!.regular + 2 * u!.elite, 0);
  const landed = (s: Side, bonus: number) => {
    const f = force(s), foe = force(s === 'fp' ? 'shadow' : 'fp');
    const captains = s === 'fp' ? f.characters.filter((c) => SHARED_BONUS_CAPTAINS.has(c)).length : 0;
    const n = Math.min(5, forceUnitCount(f) + captains);
    const t = (s === pc.attacker && (pc.siege || (pc.fortified && pc.round === 0)) ? 6 : 5) - bonus;
    const cap = hp(foe);
    return hitDistribution(n, t, Math.min(5, forceLeadership(state, f, s)), t).reduce((e, ph, h) => e + ph * Math.min(h, cap), 0);
  };
  const b = mods.rollBonus ?? 0, foe: Side = side === 'fp' ? 'shadow' : 'fp';
  return (landed(side, b) - landed(side, 0)) - (landed(foe, b) - landed(foe, 0));
}
/** Dice-arithmetic Combat cards — those whose whole effect is a change to how many dice
 *  each side rolls and what they hit on. Valued by the hits they actually swing in THIS
 *  round, not by a flat score (report 2dmygxizop2powe2: Devilry of Orthanc played on a
 *  single die is a fifth of the card; +1 doubles an attacker's hits in a siege, where it
 *  hits on 6s, but adds half again in the field). */
const DICE_MATH_KEYS = new Set(['rollBonus', 'rerollBonus', 'enemyRollPenalty', 'maxDiceEnemy', 'enemyDiceReduction', 'ownLeadershipPenalty']);
function isDiceMathCard(m: CombatMods | null): m is CombatMods {
  return !!m && !m.symmetricBonus && Object.keys(m).length > 0 && Object.keys(m).every((k) => DICE_MATH_KEYS.has(k));
}
/** Expected hits a side lands, capped by what the target can absorb. */
function expectedHits(n: number, t: number, lead: number, rt: number, cap: number): number {
  return hitDistribution(n, t, Math.min(n, Math.max(0, lead)), rt).reduce((e, ph, h) => e + ph * Math.min(h, cap), 0);
}
/** Hits a dice-arithmetic card swings this round: the extra hits `side` lands plus the
 *  enemy hits it prevents; and the same card's swing at its best (five dice on each side,
 *  the card's owner hitting on 6s as a siege attacker), for the reserve test. */
function diceCardSwing(state: GameState, side: Side, m: CombatMods): { now: number; best: number } {
  const pc = state.pendingCombat!;
  const force = (s: Side): Force => {
    const region = s === pc.attacker ? pc.from : pc.to;
    return pc.boxed === s ? state.regions[region]!.siegeBox! : state.regions[region]!;
  };
  const hp = (f: Force) => Object.values(f.units).reduce((t, u) => t + u!.regular + 2 * u!.elite, 0);
  const dice = (s: Side) => {
    const f = force(s);
    const captains = s === 'fp' ? f.characters.filter((c) => SHARED_BONUS_CAPTAINS.has(c)).length : 0;
    return Math.min(5, forceUnitCount(f) + captains);
  };
  const target = (s: Side) => (s === pc.attacker && (pc.siege || (pc.fortified && pc.round === 0)) ? 6 : 5);
  const foe: Side = side === 'fp' ? 'shadow' : 'fp';
  const swing = (n: number, t: number, lead: number, cap: number, en: number, et: number, elead: number, ecap: number) => {
    const mine = expectedHits(n, t - (m.rollBonus ?? 0), lead - (m.ownLeadershipPenalty ?? 0), t - (m.rerollBonus ?? 0), cap)
      - expectedHits(n, t, lead, t, cap);
    let en2 = en;
    if (m.maxDiceEnemy != null) en2 = Math.min(en2, m.maxDiceEnemy);
    if (m.enemyDiceReduction) en2 = Math.max(1, en2 - m.enemyDiceReduction);
    const theirs = expectedHits(en, et, elead, et, ecap) - expectedHits(en2, et + (m.enemyRollPenalty ?? 0), elead, et, ecap);
    return mine + theirs;
  };
  const me = force(side), them = force(foe);
  const now = swing(dice(side), target(side), forceLeadership(state, me, side), hp(them),
    dice(foe), target(foe), forceLeadership(state, them, foe), hp(me));
  const best = Math.max(swing(5, 6, 0, 10, 5, 5, 0, 10), swing(5, 5, 0, 10, 5, 5, 0, 10));
  return { now, best };
}
const FP_COMPANIONS = new Set(['gandalf-grey', 'strider', 'boromir', 'legolas', 'gimli', 'meriadoc', 'peregrin', 'aragorn', 'gandalf-white']);
// "Captain of the West" Companions add a Combat die to a Free Peoples Army (combat.ts).
const SHARED_BONUS_CAPTAINS = new Set(['gandalf-grey', 'strider', 'boromir', 'legolas', 'gimli', 'aragorn']);

/** Hits a side's force in the current battle can take: a Regular 1, an Elite 2. */
function battleHp(state: GameState, side: Side): number {
  const pc = state.pendingCombat!;
  const region = side === pc.attacker ? pc.from : pc.to;
  const f: Force = pc.boxed === side ? state.regions[region]!.siegeBox! : state.regions[region]!;
  return Object.entries(f.units).reduce((t, [n, u]) => t + (sideOfNation(n as Nation) === side ? u!.regular + 2 * u!.elite : 0), 0);
}

const MINION_IDS = new Set(['saruman', 'witch-king', 'mouth-of-sauron']);
/** The numbers the Combat-card rankings read (reports keo4yyhygo466vhv, 4vfehfgsv94igkct).
 *  Measured, 2000 games a family: the Free Peoples ranking alone, FP wins 1160 / 1141 ->
 *  1161 / 1158; the Shadow ranking with three Hunt dice after Saruman, Shadow wins vs the
 *  heuristic FP 840 / 859 -> 935 / 925, vs the human-like FP 1123 / 1080 -> 1146 / 1218. */
function battleNumbers(state: GameState, owner: Side) {
  const pc = state.pendingCombat!;
  const foe: Side = owner === 'fp' ? 'shadow' : 'fp';
  const forceOf = (s: Side): Force => {
    const region = s === pc.attacker ? pc.from : pc.to;
    return pc.boxed === s ? state.regions[region]!.siegeBox! : state.regions[region]!;
  };
  const me = forceOf(owner), them = forceOf(foe);
  const sum = (f: Force, s: Side, g: (u: { regular: number; elite: number }) => number) =>
    Object.entries(f.units).reduce((t, [n, u]) => t + (sideOfNation(n as Nation) === s ? g(u!) : 0), 0);
  const myU = sum(me, owner, (u) => u.regular + u.elite), foeU = sum(them, foe, (u) => u.regular + u.elite);
  const myHp = sum(me, owner, (u) => u.regular + 2 * u.elite), foeHp = sum(them, foe, (u) => u.regular + 2 * u.elite);
  const elites = sum(me, owner, (u) => u.elite);
  const myLead = forceLeadership(state, me, owner);
  const capt = (f: Force, s: Side) => (s === 'fp' ? f.characters.filter((c) => SHARED_BONUS_CAPTAINS.has(c)).length : 0);
  const myDice = Math.min(5, myU + capt(me, owner)), foeDice = Math.min(5, foeU + capt(them, foe));
  const attacking = owner === pc.attacker;
  const st = REGIONS[pc.to]!.settlement;
  const fortSite = st === 'Stronghold' || st === 'City';
  return { pc, me, them, myU, foeU, myHp, foeHp, elites, myLead, myDice, foeDice, myRolls: myDice + Math.min(myDice, myLead), attacking, st, fortSite };
}
/** Combat cards by the reporter's rankings, each with its condition; −1 = don't play. */
function cardTier(state: GameState, owner: Side, title: string, cardId: string): number {
  const b = battleNumbers(state, owner);
  if (owner === 'fp') {
    const up = b.attacking ? 12 : 0;
    switch (title) {
      case 'Nameless Wood': return b.myRolls >= 3 ? 100 : -1;
      case 'Huorn-dark': return b.foeU >= 5 && !b.attacking && b.fortSite ? 96 : -1;
      case "Ents' Rage": return b.myU >= 4 ? 92 : -1;
      // Not in a first round the attacker already fights on 6s, in a City or a Fortification:
      // the −1 cannot push a 6 any higher. The Fords of Isen, a Fortification, used to slip
      // through (report bpm3d8v1tgt8biok). Measured, FP wins: 1296/1287 -> 1298/1276 of 2000
      // per seed family (z +0.17, -0.86); never at the Fords, 1299/1277 (z +0.25, -0.78).
      case 'Advantageous Position':
        if (!b.attacking && b.pc.fortified && b.pc.round === 0) return -1;
        return b.attacking || !b.fortSite || (b.st === 'City' && b.pc.round >= 1) ? 88 : -1;
      case 'Scouts': {
        const from = b.attacking ? b.pc.from : b.pc.to;
        return (REGIONS[from]!.adjacency as RegionId[]).some((r) => (REGIONS[r]!.settlement === 'City' || REGIONS[r]!.settlement === 'Stronghold')
          && settlementCtrl(state, r) === 'fp' && !armyHere(state, r, 'shadow') && unitCount(state, r) + b.myU <= 5) ? 84 : -1;
      }
      case 'Servant of the Secret Fire': return b.myU >= 3 ? 80 : -1;
      case 'Brave Stand': {
        const comps = b.me.characters.filter((c) => FP_COMPANIONS.has(c)).length;
        return b.foeDice - Math.max(1, b.foeDice - comps) >= 3 ? 76 : 50;
      }
      case 'Blade of Westernesse': return b.myLead >= 3 && b.them.characters.some((c) => MINION_IDS.has(c)) ? 72 : -1;
      case 'Andúril': return 68;
      case 'Daring Defiance': return 64;
      case 'Daylight': return b.foeU >= 5 ? 60 : -1;
      case 'Shield-wall': return !b.attacking && b.myU >= 2 && b.foeU >= 3 ? 56 : -1;
      case 'Confusion': return b.foeU >= 5 ? 52 : -1;
      case 'Heroic Death': return 48;
      case 'Mighty Attack': return b.me.characters.some((c) => FP_COMPANIONS.has(c) && !['aragorn', 'strider', 'gandalf-grey', 'gandalf-white'].includes(c)) ? 44 : -1;
      case 'Sudden Strike': return b.myLead >= 3 ? 40 + up : -1;
      case 'No Quarter': return b.myRolls >= 3 ? 36 + up : -1;
      case 'Charge': return b.elites >= 3 ? 32 + up : -1;
      case 'Valour': return 28 + up;
      default: return -1; // Fateful Strike, It Is a Gift: never
    }
  }
  const fs = state.fellowship;
  const nazLead = b.me.nazgul + (b.me.characters.includes('witch-king') ? 2 : 0);
  switch (title) {
    case 'Words of Power': return b.them.characters.some((c) => c === 'gandalf-grey' || c === 'gandalf-white' || c === 'aragorn') ? 100 : -1;
    case "Durin's Bane": return fs.mordor !== null || toMordor(fs.location) < toMordor('moria') ? 96 : -1;
    case 'Swarm of Bats': return b.myLead >= 3 ? 92 : -1;
    // +1 to each die: not on fewer than three dice (report 2dmygxizop2powe2).
    case 'Devilry of Orthanc': return b.myDice >= 3 ? 88 : -1;
    case 'Mûmakil': return b.fortSite ? 84 : -1;
    case 'We Come to Kill': return b.elites >= 3 ? 80 : -1;
    case 'Great Host': return b.myU >= 2 * b.foeU + 2 ? 76 : -1;
    // The two "both Armies add" cards keep the hit-counting rule of report 3w0r36515c5d2q6w
    // (sharedBonusEdge), never from inside a besieged Stronghold (m60xvxgtri6gz1ux).
    case 'Deadly Strife': case 'Desperate Battle': {
      const m = combatModsFor(cardId);
      if (!m?.symmetricBonus || b.pc.boxed === 'shadow' || sharedBonusEdge(state, 'shadow', m) <= 0) return -1;
      return title === 'Deadly Strife' ? 72 : 68;
    }
    case 'They Are Terrible': return b.myLead >= 6 && b.attacking && b.fortSite ? 64 : -1;
    case 'Dread and Despair': return Math.min(b.foeDice - 1, nazLead, 4) >= 3 ? 60 : -1;
    case 'Relentless Assault': return b.myHp >= 7 && b.foeU >= 3 ? 56 : -1;
    case 'Onslaught': return b.myHp >= 9 && b.foeHp < 5 ? 52 : -1;
    case 'Black Breath': return !b.attacking && (b.them.leaders > 0 || b.them.characters.some((c) => FP_COMPANIONS.has(c))) && b.myLead >= 3 ? 48 : -1;
    default: return -1; // Cruel as Death, Foul Stench, One for the Dark Lord: never
  }
}
/** Junk value of a card for the Witch-king's Sorcerer draw: the never-play cards first
 *  (the harmless one before the ones that cost Leadership), then the lowest-ranked. */
const SORCERER_JUNK: Record<string, number> = { 'Foul Stench': 300, 'One for the Dark Lord': 290, 'Cruel as Death': 280 };
const SH_RANK: Record<string, number> = { 'Words of Power': 100, "Durin's Bane": 96, 'Swarm of Bats': 92, 'Devilry of Orthanc': 88, 'Mûmakil': 84,
  'We Come to Kill': 80, 'Great Host': 76, 'Deadly Strife': 72, 'Desperate Battle': 68, 'They Are Terrible': 64, 'Dread and Despair': 60,
  'Relentless Assault': 56, 'Onslaught': 52, 'Black Breath': 48 };
function tierCard(state: GameState, owner: Side, legal: WotrAction[]): WotrAction {
  let best: WotrAction = { kind: 'playCombatCard', cardId: null }, bestVal = 0;
  const cards = legal.filter((a): a is Extract<WotrAction, { kind: 'playCombatCard' }> => a.kind === 'playCombatCard' && a.cardId != null
    && !(state.cards.shadow.table.includes(a.cardId) && !state.cards.shadow.hand.includes(a.cardId)));
  for (const a of cards) {
    const v = cardTier(state, owner, EVENT_BY_ID[a.cardId!]?.combat?.title ?? '', a.cardId!);
    if (v > bestVal) { bestVal = v; best = a; }
  }
  if (bestVal > 0 || owner !== 'shadow') return best;
  // The Witch-king's Sorcerer: a Combat card played in the first round of his battle
  // draws an Event card, so play one even when none helps — a card that never will.
  const pc = state.pendingCombat!;
  const mine = pc.attacker === 'shadow' ? pc.from : pc.to;
  const f = pc.boxed === 'shadow' ? state.regions[mine]!.siegeBox! : state.regions[mine]!;
  if (pc.round !== 0 || !f.characters.includes('witch-king')) return best;
  let junk = -1;
  for (const a of cards) {
    const t = EVENT_BY_ID[a.cardId!]?.combat?.title ?? '';
    const v = SORCERER_JUNK[t] ?? (200 - (SH_RANK[t] ?? 0));
    if (v > junk) { junk = v; best = a; }
  }
  return best;
}

function combatCardValue(m: CombatMods | null): number {
  if (!m) return 0;
  // NB the additional-attack cards (Sudden Strike / Charge / We Come to Kill) carry no
  // term here: this used to read the long-dead `extraAttackDice`, which no card ever
  // set, so they already scored 0. Giving them a real weight changes play, so it needs
  // the two-gate A/B in docs/ai-humanlike-yardstick.md, not a guess (report 162o1y5e).
  return (m.rollBonus ?? 0) * 2 + (m.bonusHitsIfAny ?? 0) * 2
    + (m.bonusHitsIfOutnumber ?? 0) + (m.enemyRollPenalty ?? 0) * 2 + (m.maxDiceEnemy != null ? 2 : 0)
    + (m.enemyDiceReduction ?? 0) * 2
    + (m.cancelEnemyCard ? 3 : 0) + (m.negateEnemyReroll ? 2 : 0) + (m.cancelHits ?? 0) * 2;
  // Heroic Death (sacrificeLeaderToCancelHit) scores 0, so the AI never plays it. Valuing
  // it like a cancelled hit (x2) was tried 2026-10-12 on top of the new sacrifice rule
  // (resolveChoice 'heroicDeath'): Free Peoples wins 1165->1122, 1117->1097, 1091->1095
  // over 3 x 2000 games (-59). A body is worth more than the hit it cancels as a rule;
  // playing it well needs a battle-length judgement this function cannot make.
}

function resolveChoice(state: GameState, legal: WotrAction[]): WotrAction {
  const pc = state.pendingCombat;
  switch (state.pendingChoice!.kind) {
    case 'removeExcess':
      // Shed over-stacked units cheaply: drop a Regular before an Elite.
      return legal.find((a) => a.kind === 'removeExcess' && a.figure === 'regular') ?? legal[0]!;
    case 'separateMove': {
      // Land the separated Companion in a friendly City/Stronghold (rouses its
      // Nation) if one is in range; otherwise the farthest reachable region.
      // Nearest reachable friendly City/Stronghold whose Nation isn't yet At War
      // (rousing it is the point); otherwise stay at the Fellowship's region (moves[0]),
      // matching the old auto-separate — don't scatter the Companion uselessly.
      const moves = legal.filter((a) => a.kind === 'separateMove' && a.target != null) as Extract<WotrAction, { kind: 'separateMove' }>[];
      // RAW p.39: ONE action separates a whole GROUP. The AI used to ignore the
      // group-add options (companion set, no target) and place a single Companion,
      // so sending two to the same place cost two Character dice (player report:
      // Merry, then Pippin, both to the Woodland Realm). Add a travelling companion
      // while the Fellowship can still spare one — four must remain to absorb Hunt
      // damage, the same core the separateCompanion score protects.
      const adds = legal.filter((a) => a.kind === 'separateMove' && a.companion && a.target == null) as Extract<WotrAction, { kind: 'separateMove' }>[];
      if (adds.length && state.fellowship.companions.length > 4) {
        // Send the LOWEST-Level companion along: high-Level Companions are worth more
        // in the Fellowship (they absorb more Hunt damage) and as separate agents.
        return adds.reduce((best, a) => (levelOf(a.companion!) < levelOf(best.companion!) ? a : best), adds[0]!);
      }
      // The rouse-target filter must demand a FREE PEOPLES Settlement. It only
      // checked "Stronghold + nation not At War", which was harmless while Shadow
      // Strongholds were unreachable — the moment the p.24 fix made them legal
      // landing spots, the AI began separating Companions INTO Dol Guldur and Moria
      // (measured: 4 of 19 placements over 100 games), mistaking them for targets.
      const settle = moves.find((a) => { const d = REGIONS[a.target!]!; return (d.settlement === 'City' || d.settlement === 'Stronghold') && !!d.nation && FP.has(d.nation) && settlementCtrl(state, a.target!) !== 'shadow' && state.nations[d.nation as Nation]?.step > 0; });
      return settle ?? moves[0] ?? legal[0]!;
    }
    case 'combatCard': {
      // Play the most valuable combat card, or none if nothing helps enough.
      let best: WotrAction = { kind: 'playCombatCard', cardId: null }, bestVal = 1.5;
      // "Both Armies add N" (Deadly Strife, Desperate Battle) helps the enemy too, so the
      // Shadow plays one only when it gains more hits than it gives (sharedBonusEdge).
      const owner: Side = state.pendingChoice!.owner;
      // Combat cards by a strong player's ranking, each with the condition that makes it
      // worth playing (reports keo4yyhygo466vhv for the Free Peoples, 4vfehfgsv94igkct for
      // the Shadow): see cardTier.
      if (pc && (owner === 'fp' || owner === 'shadow')) return tierCard(state, owner, legal);
      for (const a of legal) {
        if (a.kind !== 'playCombatCard' || a.cardId == null) continue;
        // Balrog of Moria may also be discarded from the table for Durin's Bane. The AI
        // keeps it there for its Hunt use until that trade-off is measured (A/B).
        if (state.cards.shadow.table.includes(a.cardId) && !state.cards.shadow.hand.includes(a.cardId)) continue;
        const mods = combatModsFor(a.cardId);
        // Shield-wall cancels a hit only when two or more land, so an Army with one hit
        // left falls anyway; the card (Faramir's Rangers, there) was thrown away (report
        // q0ljwtmibwy798vp: "never play shield wall unless they have at least 2 units").
        if (pc && mods?.cancelHitsMinEnemyHits && battleHp(state, owner) <= 1) continue;
        if (owner === 'shadow' && pc && mods?.symmetricBonus && sharedBonusEdge(state, owner, mods) <= 0) continue;
        // Never from inside a besieged Stronghold: the attacker's 6s become 4s or 3s, and
        // the card is spent on a fight the garrison has nearly always lost already
        // (report m60xvxgtri6gz1ux: "eagerly plays Deadly Strife and Desperate Battle when
        // besieged"). A minimum edge instead also refused the 2-against-6 field battle
        // the earlier report 3w0r36515c5d2q6w asked for, so it is this narrower rule.
        if (owner === 'shadow' && pc && mods?.symmetricBonus && pc.boxed === 'shadow') continue;
        let v = combatCardValue(mods);
        if (pc && isDiceMathCard(mods)) {
          // Held back for a better battle unless it does at least half what it could.
          const { now, best: top } = diceCardSwing(state, owner, mods);
          if (now < top * 0.5) continue;
          v = now * 2.4;
        }
        // A to-hit penalty is wasted on an enemy who already hits only on 6s (an attacker
        // in a siege, or in a City/Fortification's first round): a 6 still hits
        // (report 591g3k3a234p0321, Advantageous Position).
        const enemyOn6 = pc && owner === pc.defender && (pc.siege || (pc.fortified && pc.round === 0));
        if (enemyOn6 && mods?.enemyRollPenalty) v -= mods.enemyRollPenalty * 2;
        if (v > bestVal) { bestVal = v; best = a; }
      }
      return best;
    }
    case 'huntDamage': {
      const damage = (state.pendingChoice!.data as { damage: number }).damage;
      const wouldCorrupt = state.fellowship.corruption + damage;
      // LETHAL DAMAGE: take EVERY reduction on offer before conceding the game. At 12
      // Corruption the Free Peoples lose outright (p.44), so a reduction whose only
      // price is the Fellowship's hiding place — Gollum revealing, a Hobbit Guide
      // stepping out — is free by comparison. Each reduction re-prompts, so this keeps
      // firing until the hit is survivable and then hands back to the normal policy.
      // (Player report, from the SHADOW seat: "I think the FP cheated itself out of a
      // win… Gollum could've used his guide ability to reveal F&S and reduce the damage
      // by 1, thus giving the FP a ring victory." It was on Mordor step 4 with an empty
      // Fellowship, so every casualty branch below was inapplicable and the AI walked
      // into 12 Corruption with a live out in hand.)
      if (wouldCorrupt >= 12) {
        const lifeline = legal.find((a) => a.kind === 'huntDamage' && a.mode === 'reduceCard')
          ?? legal.find((a) => a.kind === 'huntDamage' && a.mode === 'reduceReveal')
          ?? legal.find((a) => a.kind === 'huntDamage' && a.mode === 'reduceSeparate');
        if (lifeline) return lifeline;
      }
      // Spend a cheap −1 reduction (discard an on-table card) once Corruption is
      // climbing — it costs no Companion and lowers the hit before we absorb it.
      // Tried 2026-12-14 (report 6rpemtiaou6g6kpt): keeping the card under Foul Thing from the
      // Deep's forced random casualty when that Companion would cover most of the hit. Rare,
      // and never ahead: 19 changed games in 6000, 6 won and 13 lost (z -1.61). Left out.
      if (wouldCorrupt >= 7) {
        const reduceCard = legal.find((a) => a.kind === 'huntDamage' && a.mode === 'reduceCard');
        if (reduceCard) return reduceCard;
      }
      // GOLLUM'S −1. With Gollum as Guide the Free Peoples may reveal the Fellowship to
      // take 1 off a hit — speed for safety (report 5y710h445c4l222i: "you would want to
      // use Gollum's Guide ability to reveal to reduce the Hunt damage"). It was used
      // only to stave off a lethal hit. Measured 2026-10-13 against 4ddc80c, FP wins over
      // 3 x 2000 (base 1298, 1288, 1256), revealing once the hit would bring Corruption to:
      //   >= 8 with Shadow VP <= 4: 1384, 1406, 1354 (+302)
      //   >= 6 with Shadow VP <= 4: 1440, 1449, 1405 (+452);  >= 6, any VP: +524
      //   >= 4 with Shadow VP <= 4: 1481, 1481, 1445 (+565)
      //   >= 3, any VP            : 1529, 1524, 1479 (+690)  <- shipped
      //   >= 1 (always)           : 1525, 1525, 1484 — the curve is flat below 3
      // Cut at 3, where Companions start being spent instead of Corruption (below), and
      // not lower: the heuristic Shadow may punish a revealed Fellowship less than a
      // human does, so the curve's low end is the part self-play is least able to judge.
      // Open refinement (report 703q682j6q2i0z1z): a human weighs the Ring race against
      // the Shadow's military clock and skips the reveal when pressed for time — e.g.
      // Shadow at 9+ VP and the dice for the remaining Mordor steps only just in hand,
      // where the dice spent re-hiding would cost the finish. Self-play's slower Shadow
      // never creates that squeeze, so it is unmeasured here, not ruled out.
      if (wouldCorrupt >= 3) {
        const reveal = legal.find((a) => a.kind === 'huntDamage' && a.mode === 'reduceReveal');
        if (reveal) return reveal;
      }
      // Gandalf gambit (playtester suggestion): on a meaty hit, sacrifice Gandalf
      // the Grey as the casualty — it absorbs the damage AND unlocks Gandalf the
      // White (a stronger piece + the die he brings). Only while Corruption is not
      // yet critical (the sacrifice covers the whole hit regardless of his Level).
      // On a 1 too when a Will of the West die is in hand and a Minion is in play: Gandalf
      // the White can then come at once, with his Action die, and Strider takes over as
      // Guide (reports 6i5t4m4t5g3w5o4y, 4m2o4b5x323q1i14, 0b6o1772366f0i44).
      // Tested 2026-12-14 at report oif2n4hrqqerpknx's request, FP wins per 2000 x 2 seed
      // families against this rule's 1285/1270: always on a 1, 1255/1272 (z -1.59, +0.11);
      // never on a 1, 1292/1270 (z +0.75, 0.00). Kept as is.
      const whiteAtOnce = state.dice.fp.includes('will')
        && ['saruman', 'witch-king', 'mouth-of-sauron'].some((m) => state.characters.entered.includes(m));
      // Not while the Wizard's Staff is on the table: it leaves with him, unused (report
      // u9n5tlpyfxsvmy41: "Wizards staff should always be utilized prior to Gandalf being
      // sacrificed"). It can only stop a tile before the draw, so it can't be spent first.
      if ((damage >= 2 || (damage >= 1 && whiteAtOnce)) && state.fellowship.guide === 'gandalf-grey' && wouldCorrupt < 10
        && !state.cards.fp.table.includes('fp-char-08')) {
        const guide = legal.find((a) => a.kind === 'huntDamage' && a.mode === 'guide');
        if (guide) return guide;
      }
      // ON THE MORDOR TRACK, SPEND THE BODIES. A Companion inside the Fellowship can
      // never be separated again once it enters Mordor (p.43), so from here on their
      // ONLY remaining use is soaking Hunt damage — hoarding them just means dying with
      // them in hand while Corruption (the 12-step death clock) runs. Take the casualty
      // on every hit; on a big one spend the GUIDE, who is the highest-Level Companion
      // left (the engine re-assigns the Guide down the Levels) and so is the only body
      // that can cover a 3 without spilling the excess into Corruption.
      // (Player report: "why enter Mordor with all those companions if you're not going
      // to use them? I would've used Strider to cancel the damage.")
      // WHICH body to spend: RAW gives exactly two options (p.42) — take the GUIDE, or
      // draw a RANDOM Companion. The Guide is always the highest-Level Companion left
      // (the engine re-assigns down the Levels), so he absorbs the most; a random draw
      // can come back a Level-1 Hobbit. Take him whenever the hit is at least as big as
      // his Level (no absorption is wasted, and it is the largest reduction on offer) —
      // or whenever a random draw could still leave the Ring-bearers dead at 12.
      // Otherwise spend a cheap body and keep the big one for a bigger hit.
      // (Player report: 6 damage at 7 Corruption drew Merry for −1 and lost the game;
      // Strider, the Guide, would have absorbed 3 and the Fellowship would have lived.)
      const guideIn = state.fellowship.companions.includes(state.fellowship.guide);
      const guideLevel = guideIn ? levelOf(state.fellowship.guide) : 0;
      const randomMightKill = wouldCorrupt - 1 >= 12; // a random Companion absorbs as little as 1
      // NOT sparing Strider off the Track. Report 415m002c653z0n5m ("Strider is
      // eliminated to absorb 3 Hunt damage" on turn 3) argues he is worth more alive —
      // his Guide ability, and the crowning of Aragorn. Tried 2026-10-12: draw a random
      // Companion instead unless that could leave the Ring-bearers dead. Free Peoples
      // wins over 3 x 2000 games against f6bbe6b: 1124->1058, 1078->1076, 1070->1070
      // (-68). The AI does not yet USE a living Strider enough to repay the Corruption a
      // random Hobbit leaves behind; revisit once it plans the crowning. Re-tried
      // 2026-10-13 against 07df9c2 (report s62i9vajpqaq09pi, after the Gollum −1 and
      // the Mordor-approach changes): 1529->1492, 1524->1462, 1479->1462 (-116). Still no.
      // Read with care (report 0r1v2t3w4o153250): the heuristic Shadow is slow to press
      // its military clock, so a faster Ring buys little in self-play while a Corruption
      // point always costs. Against a human Shadow, Strider's speed should count for more
      // — the mirror image of the Gollum −1's caveat (above).
      const takeGuide = guideIn && (damage >= guideLevel || randomMightKill);
      // A random casualty is a gamble: a Companion whose Level is above the damage is
      // wasted on it. Unless at least two in three of those it could draw are fully used
      // (Level <= damage), take the damage as Corruption instead, if that stays short of
      // twelve (reports wtcflb16kqhtq566, uzr8ufwp1vcd6awl).
      // Measured, FP wins, 2000 games x 2 families: 1160 / 1141 -> 1142 / 1131.
      const comps = state.fellowship.companions;
      const fitShare = comps.length ? comps.filter((c) => levelOf(c) <= damage).length / comps.length : 0;
      const eatIt = !takeGuide && wouldCorrupt < 12 && fitShare < 2 / 3
        ? legal.find((a) => a.kind === 'huntDamage' && a.mode === 'corruption') : undefined;
      const casualty = (): WotrAction | undefined => (takeGuide
        ? legal.find((a) => a.kind === 'huntDamage' && a.mode === 'guide')
        : legal.find((a) => a.kind === 'huntDamage' && a.mode === 'random'))
        ?? legal.find((a) => a.kind === 'huntDamage' && (a.mode === 'guide' || a.mode === 'random'));
      // A Hobbit Guide can SEPARATE to take 1 off the hit instead of falling to it: the
      // same reduction for the same body, but he lives on (off the Track), it is no
      // casualty for Worn with Sorrow and Toil, and the next Hobbit — then Gollum — takes
      // over as Guide (reports 5w0j532f3c4x4p6w, 0p5c0p1n2b6y0f4r). Wherever a body is
      // about to be spent, that comes first.
      const hobbitSteps = legal.find((a) => a.kind === 'huntDamage' && a.mode === 'reduceSeparate');
      const spendBody = state.fellowship.companions.length > 0 && (state.fellowship.mordor !== null || wouldCorrupt >= 3);
      if (hobbitSteps && spendBody) return hobbitSteps;
      if (state.fellowship.mordor !== null && state.fellowship.companions.length > 0) {
        if (eatIt) return eatIt;
        const cas = casualty();
        if (cas) return cas;
      }
      // OFF THE TRACK, SPEND THE BODIES TOO. The old policy hoarded Companions until
      // Corruption reached 8 on the theory that they are worth more alive (separations
      // rouse Nations, Aragorn is still crownable). Measured, that theory is wrong: the
      // Corruption it banks has to be paid back by DECLARING in a friendly City to heal,
      // and that detour is what stalls the Ring run. (Player report: "isn't it always
      // better to take a companion than damage — unless you are planning to heal?")
      //
      // A/B over 400 games per arm, two seed families, both sides heuristic —
      // Free Peoples win rate by the Corruption level at which bodies start being spent:
      //   >= 8 (old) 54.8%  |  >= 5  58.3%  |  >= 3  66.3%  |  >= 2  65.5%  |  always 66.8%
      // Everything from 3 down is tied inside the noise, and the mechanism is visible in
      // the telemetry: heal-declares 486 -> 198, stalled pre-Mordor turns 45% -> 13%,
      // mean Mordor entry turn 10.6 -> 8.0, Mordor entries 282/400 -> 390/400.
      //
      // Take 3 rather than "always": at 0-2 Corruption a single point is cheap and the
      // Companion still has a job (a separation that rouses a Nation is the Free Peoples'
      // only military path), which is the reporter's own caveat — "unless it's planning
      // on using them in the war effort". Above that, the body is the cheaper currency.
      if (wouldCorrupt >= 3 && state.fellowship.companions.length > 0) {
        if (eatIt) return eatIt;
        return casualty() ?? legal[0]!;
      }
      return legal.find((a) => a.kind === 'huntDamage' && a.mode === 'corruption') ?? legal[0]!;
    }
    case 'combatCasualties': // keep Elites (strength): spend Regulars first
    case 'eventCasualties': { // direct-damage Event card: same preference
      // Casualties are now allocated one hit at a time (p.30). Keep the old policy —
      // Elites are worth more than Regulars, so shed a Regular whenever one is left,
      // and only then reduce an Elite. Never take the two-hits-for-one-Elite option:
      // it costs an extra hit AND the unit, which is only ever worth it for a human
      // playing around a siege requirement.
      const steps = legal.filter((a) => a.kind === 'casualtyStep') as Extract<WotrAction, { kind: 'casualtyStep' }>[];
      // In a battle an Army of five or fewer units rolls a die per unit, so removing
      // a Regular costs a die every round to come while reducing an Elite costs none —
      // reduce the Elite (player report 0r0z4m1t2b260556 for the Shadow, which also
      // notes it dodges Great Host's 2:1 hit; xxonzrpfvr2daycy for the Free Peoples,
      // whose 5 Regulars and 2 Elites took 5 hits as five Regulars and went into the
      // siege on 2 dice, not 4). Above five the dice are capped anyway, so shed
      // Regulars as before; and a siege attacker keeps its Elites, which it spends
      // to press the assault round after round.
      if (steps.length && state.pendingChoice?.kind === 'combatCasualties' && pc) {
        const owner = state.pendingChoice.owner;
        const d = state.pendingChoice.data as { region: RegionId; boxed?: boolean };
        const box = d.boxed ? state.regions[d.region]?.siegeBox : null;
        const units = box ? forceUnitCount(box) : unitCount(state, d.region);
        const pressingSiege = pc.siege && pc.attacker === owner;
        if (units <= 5 && !pressingSiege) {
          const reduce = steps.find((a) => a.step === 'reduceElite');
          if (reduce) return reduce;
        }
      }
      if (steps.length) {
        return steps.find((a) => a.step === 'removeRegular')
          ?? steps.find((a) => a.step === 'reduceElite')
          ?? steps[0]!;
      }
      return legal.find((a) => a.kind === 'chooseCasualties' && a.plan === 'regularsFirst') ?? legal[0]!;
    }
    case 'valinorCasualties': // Return to Valinor: keep Elves' Elites → remove Regulars first
      return legal.find((a) => a.kind === 'chooseCasualties' && a.plan === 'regularsFirst') ?? legal[0]!;
    case 'combatContinue': {
      const cont = !!pc && unitCount(state, pc.from) >= unitCount(state, pc.to);
      return legal.find((a) => a.kind === 'combatContinue' && a.cont === cont) ?? legal[0]!;
    }
    case 'combatRetreat': {
      // Never walk out of our own unbesieged Stronghold: standing lets the next round
      // open with the offer to withdraw into it (p.31), which keeps the Stronghold and
      // its VP. Retreating hands both over (report uf3c8hviij917ygq: the Shadow left Dol
      // Guldur for the Eastern Brown Lands).
      const me: Side = state.pendingChoice!.owner;
      if (pc && !pc.boxed && !pc.siege && REGIONS[pc.to]!.settlement === 'Stronghold' && settlementCtrl(state, pc.to) === me
        && !state.regions[pc.to]!.besieged && !state.regions[pc.to]!.siegeBox) {
        return legal.find((a) => a.kind === 'combatRetreat' && !a.retreat) ?? legal[0]!;
      }
      // Never walk out of a Settlement whose capture gives the attacker the game:
      // retreating is then a certain loss, and standing keeps whatever chance the dice
      // leave (report bo4wlikxvrrttazl: the Shadow sat on 9 VP, attacked Dale, and the
      // Free Peoples retreated to Erebor after one round, handing over the tenth).
      if (pc && !pc.boxed && !pc.siege && settlementCtrl(state, pc.to) === me) {
        const enemy: Side = me === 'fp' ? 'shadow' : 'fp';
        const vp = REGIONS[pc.to]!.vp ?? 0;
        if (vp > 0 && (state.victoryPoints?.[enemy] ?? 0) + vp >= (enemy === 'fp' ? 4 : 10)) {
          return legal.find((a) => a.kind === 'combatRetreat' && !a.retreat) ?? legal[0]!;
        }
      }
      const losing = !!pc && unitCount(state, pc.to) < unitCount(state, pc.from);
      const want = legal.find((a) => a.kind === 'combatRetreat' && a.retreat === losing);
      return want ?? legal[0]!;
    }
    case 'siegeWithdraw': {
      // Defender: withdraw into the Stronghold (deny the capture / VP, force a siege)
      // unless we strongly outnumber the attacker and can win in the open — OR the
      // siege cap would eat the difference. The box holds 5 Army units (p.31);
      // withdrawing a bigger stack sacrifices the excess outright, and the AI paid
      // it every time (Andreas, forum: 'AI pulls its troops back into the fortress
      // even if the army limit forces him to sacrifice 1-5 Units. Here it should
      // definitely consider fighting the first round in the open.'). Fight outside
      // while the cap-loss is worse than a round's likely casualties (~2), or when
      // we clearly outnumber; withdrawing stays right for a small garrison.
      if (!pc) return legal[0]!;
      const mine = unitCount(state, pc.to), theirs = unitCount(state, pc.from);
      const capLoss = Math.max(0, mine - 5);
      const hold = mine < theirs + 2 && capLoss < 2;
      return legal.find((a) => a.kind === 'siegeWithdraw' && a.withdraw === hold) ?? legal[0]!;
    }
    case 'siegeExtend': {
      // Attacker: press the assault (spend an Elite step) while clearly winning —
      // when we still outnumber the boxed garrison by ≥2 the extra round is worth
      // more than the Elite; otherwise stop and let the siege hold. (In an assault
      // from === to: the attacker holds the field, the garrison is in the siege box.)
      const box = pc ? state.regions[pc.to]!.siegeBox : null;
      const garrison = box ? Object.values(box.units).reduce((s, u) => s + (u?.regular ?? 0) + (u?.elite ?? 0), 0) : 0;
      const press = !!pc && !!box && unitCount(state, pc.from) >= garrison + 2;
      return legal.find((a) => a.kind === 'siegeExtend' && a.extend === press) ?? legal[0]!;
    }
    case 'besiegerAdvance': {
      // Advancing is what turns a repelled attack into a siege — decline and the
      // garrison simply walks back out and nothing was gained. Always advance.
      return legal.find((a2) => a2.kind === 'besiegerAdvance' && a2.advance) ?? legal[0]!;
    }
    case 'combatCardCost': {
      // Sizing a variable-cost combat card. Forfeiting Nazgûl Leadership (Dread and
      // Despair) costs re-roll dice we may not be using, so spend freely; self-inflicted
      // hits (Relentless Assault, Onslaught) cost real units, so only buy them when the
      // army is big enough that a couple of losses will not decide the battle.
      const d = state.pendingChoice!.data as { kind: 'selfHits' | 'nazgulLeadership'; min: number; max: number; postCasualty?: boolean };
      const me: Side = state.pendingChoice!.owner;
      const mine = pc ? unitCount(state, me === pc.attacker ? pc.from : pc.to) : 0;
      let want: number;
      if (d.kind === 'nazgulLeadership') {
        want = d.max;                                  // the forfeit buys enemy dice off; take it all
      } else {
        // SELF-HITS (Relentless Assault, Onslaught). A Combat roll is min(5, units)
        // dice, so a hit paid out of a stack of 5 or fewer BUYS A BONUS BY THROWING
        // AWAY A DIE — and the unit is gone for the rest of the game either way.
        // Only spend what sits ABOVE the 5-dice cap, where the figure costs no dice.
        // (Until the cardCost step became reachable this branch never ran; the first
        // soak that exercised it swung 2000 games by ~140 FP wins, the Shadow bleeding
        // 2 units a battle for a one-round edge.)
        want = Math.max(0, Math.min(d.max, mine - 5));
      }
      // The Shadow pays for Relentless Assault and Onslaught in full when its Army is
      // big enough to afford it, else nothing (report 4vfehfgsv94igkct).
      if (me === 'shadow' && pc && d.kind === 'selfHits') {
        const card = me === pc.attacker ? pc.attackerCard : pc.defenderCard;
        const t = card ? EVENT_BY_ID[card]?.combat?.title : undefined;
        const b = battleNumbers(state, 'shadow');
        if (t === 'Relentless Assault') want = b.myHp >= 7 && b.foeU >= 3 ? 2 : 0;
        if (t === 'Onslaught') want = b.myHp >= 9 && b.foeHp < 5 ? 4 : 0;
      }
      want = Math.max(d.min, Math.min(d.max, want));
      return legal.find((a2) => a2.kind === 'combatCardCost' && a2.amount === want) ?? legal[0]!;
    }
    case 'nazgulStrike': {
      // Tear down a Hunt-defence card when one is on the table — those blunt every
      // FUTURE Hunt, worth more than one roll now — otherwise take the roll.
      const guards = new Set(['fp-char-06', 'fp-char-07', 'fp-char-08']); // Axe and Bow / Horn of Gondor / Wizard's Staff
      const rip = legal.find((a) => a.kind === 'nazgulStrike' && a.discard && guards.has(a.discard));
      return rip ?? legal.find((a) => a.kind === 'nazgulStrike' && !a.discard && !a.decline) ?? legal[0]!;
    }
    case 'advanceChoice': {
      const adv = legal.find((a) => a.kind === 'advanceChoice' && a.advance) ?? legal[0]!;
      // Advance the force — but leave ONE unit when marching out would hand the
      // enemy the origin. Log mining (530 uploaded games, 2026-08-30) found the
      // single biggest human exploit was exactly this seam: attack FROM a VP
      // Stronghold, win, advance everything, and the human walks into the empty
      // origin. 81 of 83 empty-Orthanc captures in human-FP military wins came
      // this way (Saruman still inside for 77); the FP AI mirrors it at Helm's
      // Deep / Pelargir / Lórien. maybeSplitGarrison can't help — it guards MOVES,
      // and this vacating happens inside the battle's advance step.
      const d = state.pendingChoice!.data as { from: RegionId; to: RegionId };
      const owner: Side = state.pendingChoice!.owner;
      // A Shadow Army that struck OUT of a siege it holds: advancing everyone lifts the
      // siege (report q0vopcx9p3bcejso). Stay unless the ground ahead is an enemy
      // Settlement worth taking, and then leave the garrison's size plus one behind so
      // the siege holds and a sortie doesn't simply walk over the rearguard.
      const garrison = owner === 'shadow' ? besiegedGarrison(state, d.from, owner) : 0;
      if (garrison > 0) {
        const stay = legal.find((a) => a.kind === 'advanceChoice' && !a.advance) ?? adv;
        if (settlementCtrl(state, d.to) !== 'fp') return stay;
        const r = state.regions[d.from]!;
        const nations = (Object.keys(r.units) as Nation[]).filter((n) => sideOfNation(n) === 'shadow' && (r.units[n]!.regular + r.units[n]!.elite) > 0);
        let keep = garrison + 1;
        const units: NonNullable<MoveSel['units']> = {};
        for (const n of nations) {
          // Regulars hold the line; Elites go forward to take the Settlement.
          let reg = r.units[n]!.regular, eli = r.units[n]!.elite;
          const holdR = Math.min(reg, keep); reg -= holdR; keep -= holdR;
          const holdE = Math.min(eli, keep); eli -= holdE; keep -= holdE;
          const u: { regular?: number; elite?: number } = {};
          if (reg > 0) u.regular = reg;
          if (eli > 0) u.elite = eli;
          if (u.regular || u.elite) units[n] = u;
        }
        if (!Object.keys(units).length) return stay;
        return { kind: 'advanceChoice', advance: true, move: { units } };
      }
      // The Free Peoples never march the last unit out of their own City or Stronghold
      // after a win: Rivendell's Army struck at the Trollshaws, lost an Elite and walked
      // its last one out, leaving Rivendell empty (report 0p4o6k63604e2m6s).
      if (owner === 'fp' && adv.kind === 'advanceChoice' && adv.advance && (REGIONS[d.from]!.vp ?? 0) > 0 && settlementCtrl(state, d.from) === 'fp'
        && (Object.keys(state.regions[d.from]!.units) as Nation[]).reduce((t, n) => t + (FP.has(n) ? state.regions[d.from]!.units[n]!.regular + state.regions[d.from]!.units[n]!.elite : 0), 0) <= 1) {
        return legal.find((a) => a.kind === 'advanceChoice' && !a.advance) ?? adv;
      }
      // …and keep enough at home to face the biggest Shadow Army next door: home hits
      // (Regular 1, Elite 2) times the walls (a Stronghold doubles) at least half its hits.
      // Elites hold first. Report 1zp3b5jd1fucxkkx: Minas Tirith won at Lossarnach and
      // marched all but one Regular out with ten Shadow units and the Witch-king in
      // Osgiliath. A/B on b3d70df, 4000 games vs the heuristic Shadow: FP wins 2268 -> 2270
      // (flat; the whole threat, 2267). Shipped for the human opponent, who walks into an
      // emptied Stronghold (John, 2026-12-05).
      if (owner === 'fp' && adv.kind === 'advanceChoice' && adv.advance && garrisonWorthy(state, owner, d.from)) {
        const hold = advanceKeepingHome(state, d.from, d.to);
        if (hold === 'stay') return legal.find((a) => a.kind === 'advanceChoice' && !a.advance) ?? adv;
        if (hold) return hold;
      }
      if (adv.kind === 'advanceChoice' && adv.advance && garrisonWorthy(state, owner, d.from)) {
        const r = state.regions[d.from]!;
        // Own side only: the advance moves the winner's figures, never anyone else's.
        const nations = (Object.keys(r.units) as Nation[]).filter((n) => sideOfNation(n) === owner && (r.units[n]!.regular + r.units[n]!.elite) > 0);
        const total = nations.reduce((s2, n) => s2 + r.units[n]!.regular + r.units[n]!.elite, 0);
        if (total >= 2) {
          const garN = nations.find((n) => r.units[n]!.regular > 0) ?? nations[0]!;
          const useReg = r.units[garN]!.regular > 0;
          const units: NonNullable<MoveSel['units']> = {};
          for (const n of nations) {
            const reg = r.units[n]!.regular - (n === garN && useReg ? 1 : 0);
            const eli = r.units[n]!.elite - (n === garN && !useReg ? 1 : 0);
            const u: { regular?: number; elite?: number } = {};
            if (reg > 0) u.regular = reg;
            if (eli > 0) u.elite = eli;
            if (u.regular || u.elite) units[n] = u;
          }
          const move: MoveSel = { units };
          if (owner === 'fp' && r.leaders) move.leaders = r.leaders;
          if (owner === 'shadow' && r.nazgul) move.nazgul = r.nazgul;
          const mine = r.characters.filter((c) => (owner === 'shadow') === SHADOW_CHARS.has(c) && c !== 'saruman'); // Saruman never leaves Orthanc
          if (mine.length) move.characters = mine;
          return { kind: 'advanceChoice', advance: true, move };
        }
      }
      return adv;
    }
    case 'advanceHoldBack':
      // Keep the whole Army forward — the ground was just taken and holding it is
      // what wins the game. (Garrisoning the ORIGIN is maybeSplitGarrison's job, on
      // the move that vacates it.)
      return legal.find((a) => a.kind === 'advanceHoldBack') ?? legal[0]!;
    case 'relieveAdvance': {
      // Reliever: march into the Stronghold we just freed, so the two forces defend as
      // one behind its walls — but not if the combined stack would breach the 10-unit
      // limit, since the excess is destroyed outright for no gain (nothing is captured
      // here; the region was friendly all along).
      const d = state.pendingChoice!.data as { from: RegionId; to: RegionId };
      const join = unitCount(state, d.from) + unitCount(state, d.to) <= STACKING_LIMIT;
      return legal.find((a) => a.kind === 'relieveAdvance' && a.advance === join) ?? legal[0]!;
    }
    case 'lureChoice': {
      // FP: the tempted Companion goes. Paying his Level in Corruption to keep him buys
      // a body worth about that much Hunt damage later, at a permanent cost now (report
      // 115d3354331s686d: 2 Corruption to keep Legolas).
      return legal.find((a) => a.kind === 'lureChoice' && a.mode === 'eliminate') ?? legal[0]!;
    }
    case 'huntPreventDraw': // FP Wizard's Staff: spend it to skip the draw when Corruption is dangerous
      return legal.find((a) => a.kind === 'huntPreventDraw' && a.prevent === (state.fellowship.corruption >= 7)) ?? legal[0]!;
    case 'huntRedraw': { // FP Mithril Coat: redraw a heavy tile
      const tile = (state.pendingChoice!.data as { tile: { value: number | string } }).tile;
      const heavy = typeof tile.value === 'number' ? tile.value >= 2 : true; // eye/die ⇒ redraw
      return legal.find((a) => a.kind === 'huntRedraw' && a.redraw === heavy) ?? legal[0]!;
    }
    case 'wornDiscard': // Worn with Sorrow and Toil: a known tabled card over a random hand card
      return legal.find((a) => a.kind === 'wornDiscard' && a.card) ?? legal[0]!;
    case 'bonusDraw': // Shadow Palantír: take a Strategy card (army-building)
      return legal.find((a) => a.kind === 'bonusDraw' && a.deck === 'strategy') ?? legal[0]!;
    case 'freeCharEvent': { // The Ents Awake: a free Character card — play the best one worth playing
      const plays = legal.filter((a): a is Extract<WotrAction, { kind: 'playEvent' }> => a.kind === 'playEvent');
      const tgt = campaignTarget(state, 'fp');
      let best: WotrAction | null = null, bestS = 0;
      for (const a of plays) { const sc = score(state, 'fp', a, tgt); if (sc > bestS) { bestS = sc; best = a; } }
      return best ?? legal.find((a) => a.kind === 'freeCharEvent') ?? legal[0]!;
    }
    case 'guideChoice': // the Fellowship changed: keep the Guide who already stepped in
      return legal.find((a) => a.kind === 'guideChoice' && a.companion === state.fellowship.guide) ?? legal[0]!;
    case 'guideDraw': // Gandalf the Grey: take the free card
      return legal.find((a) => a.kind === 'guideDraw' && a.draw) ?? legal[0]!;
    case 'sorcererDraw': // Witch-king: take the free card
      return legal.find((a) => a.kind === 'sorcererDraw' && a.draw) ?? legal[0]!;
    case 'eaglesRefuge': { // The Eagles are Coming!: fly the survivors where they can hunt — nearest the Fellowship
      const refuges = legal.filter((a): a is Extract<WotrAction, { kind: 'eaglesRefuge' }> => a.kind === 'eaglesRefuge');
      return refuges.reduce((b, a) => (dist(a.region, state.fellowship.location) < dist(b.region, state.fellowship.location) ? a : b), refuges[0]!) ?? legal[0]!;
    }
    // Blade of Westernesse / Fateful Strike / Black Breath: the options come with the
    // strongest pick first (a Minion before a Nazgûl; the highest-Level Companion
    // before a Leader), which is what both AIs did when the engine chose for them.
    case 'combatKill': return legal[0]!;
    case 'cardRetreat': { // a card's forced retreat: toward a friendly Settlement if possible
      const me: Side = state.pendingChoice!.owner;
      return legal.find((a) => a.kind === 'cardRetreat' && settlementCtrl(state, a.region) === me) ?? legal[0]!;
    }
    case 'retreatTo': { // retreat toward a friendly Settlement if possible
      const me: Side = state.pendingChoice!.owner;
      // The Free Peoples fall back to a Fortification (Osgiliath, the Fords of Isen) when
      // they can: the Shadow has to fight through it again (report blbi9p5wanbknz6d).
      // First, though, beside an empty Shadow Stronghold: the next action takes it
      // (report o2tevpm955gaxud7: beaten at Osgiliath, fall back into Ithilien and take an
      // unguarded Minas Morgul). Measured, FP wins, 2000 games x 2 families: 1054 / 1045 -> 1057 / 1059 (z +1.4).
      if (me === 'fp') {
        const raid = legal.find((a) => a.kind === 'retreatTo' && (REGIONS[a.region]!.adjacency as RegionId[]).some((x) =>
          REGIONS[x]!.settlement === 'Stronghold' && settlementCtrl(state, x) === 'shadow' && !armyHere(state, x, 'shadow')));
        if (raid) return raid;
      }
      const fort = me === 'fp' && legal.find((a) => a.kind === 'retreatTo' && REGIONS[a.region]!.settlement === 'Fortification');
      if (fort) return fort;
      // Among friendly Settlements the Free Peoples fall back into a Stronghold the Army
      // will fit in under siege (five units or fewer), then a City, then a Town: beaten at
      // Osgiliath it went to Lossarnach, not Minas Tirith (report 1oo2s3i1ujr4lmqp).
      // Measured, FP wins: 1055/1062 -> 1060/1053 (z +0.35, -0.61).
      if (me === 'fp') {
        const moving = state.pendingCombat ? unitCount(state, state.pendingCombat.to) : 0;
        const rank = (r: RegionId): number => {
          const kind = REGIONS[r]!.settlement;
          if (kind === 'Stronghold') return unitCount(state, r) + moving <= 5 ? 3 : 1;
          return kind === 'City' ? 2 : 1;
        };
        const fr = legal.filter((a): a is Extract<WotrAction, { kind: 'retreatTo' }> => a.kind === 'retreatTo' && settlementCtrl(state, a.region) === me);
        if (fr.length) return fr.reduce((b, a) => (rank(a.region) > rank(b.region) ? a : b), fr[0]!);
      }
      const friendly = legal.find((a) => a.kind === 'retreatTo' && settlementCtrl(state, a.region) === me);
      if (friendly) return friendly;
      // Otherwise, not simply the first region listed: join a friendly Army, stay
      // next to the side's own Victory-point Settlements, and keep away from enemy
      // Armies (report ovvqr38c2w4nls4k: the North fled the Shire to Evendim rather
      // than Tower Hills, beside the Grey Havens).
      const foe: Side = me === 'fp' ? 'shadow' : 'fp';
      const opts = legal.filter((a): a is Extract<WotrAction, { kind: 'retreatTo' }> => a.kind === 'retreatTo');
      const score = (r: RegionId) => {
        let v = armyHere(state, r, me) ? 20 : 0;
        for (const a of REGIONS[r]!.adjacency as RegionId[]) {
          if (settlementCtrl(state, a) === me && (REGIONS[a]!.vp ?? 0) > 0) v += 5 * REGIONS[a]!.vp;
          if (armyHere(state, a, foe)) v -= 5;
        }
        return v;
      };
      return opts.length ? opts.reduce((b, a) => (score(a.region) > score(b.region) ? a : b), opts[0]!) : legal[0]!;
    }
    case 'preCombatRetreat': { // Scouts: retreat toward a friendly Settlement if possible
      const me: Side = state.pendingChoice!.owner;
      // The battle region itself is "withdraw into the Stronghold" — only when there
      // is no region to fall back to (keeps the choice it made before that was offered).
      const here = state.pendingCombat?.to;
      const away = legal.filter((a) => a.kind === 'preCombatRetreat' && a.region !== here);
      const friendly = away.find((a) => a.kind === 'preCombatRetreat' && settlementCtrl(state, a.region) === me);
      return friendly ?? away[0] ?? legal[0]!;
    }
    case 'heroicDeath': {
      // If the hits would destroy the Army, sacrifice whoever saves it (a Leader
      // first, else the lowest-Level Companion that suffices) — everyone in it dies
      // with it otherwise. Short of that, a Level-2 Companion on two or more hits
      // (he cancels two; Captain of the West is worth one die, which a unit also is,
      // and the unit keeps the Army alive), else a Leader, else a Hobbit — but never
      // the Level-3 figures, whose Guide ability, Action die or crowning is worth more
      // than the hits (report 6o494h2s1b105k71; it used to spend only Leaders).
      const d = state.pendingChoice!.data as { hits: number; leaders: number; companions: string[] };
      const f = heroicDeathForce(state);
      const hp = f ? Object.values(f.units).reduce((n, u) => n + (u?.regular ?? 0) + 2 * (u?.elite ?? 0), 0) : Infinity;
      const pick = (sac: string) => legal.find((a) => a.kind === 'heroicDeath' && a.sacrifice === sac);
      const decline = legal.find((a) => a.kind === 'heroicDeath' && !a.sacrifice) ?? legal[0]!;
      if (d.hits >= hp) {
        if (d.leaders > 0 && d.hits - 1 < hp) return pick('leader') ?? decline;
        const saver = d.companions.filter((c) => d.hits - levelOf(c) < hp).sort((a, b) => levelOf(a) - levelOf(b))[0];
        return (saver && pick(saver)) || decline;
      }
      const levelTwo = d.hits >= 2 ? d.companions.find((c) => levelOf(c) === 2) : undefined;
      if (levelTwo) return pick(levelTwo) ?? decline;
      if (d.leaders > 0) return pick('leader') ?? decline;
      const hobbit = d.companions.find((c) => levelOf(c) === 1);
      return (hobbit && pick(hobbit)) || decline;
    }
    case 'wordsOfPower': {
      // Silencing Gandalf the White while The White Rider is in use gives back ALL the
      // Nazgûl Leadership for the round; otherwise take the most Leadership (+ a
      // Captain of the West die) off the Free Peoples.
      const pc = state.pendingCombat;
      const worth = (c: string) => (c === 'gandalf-white' && pc?.whiteRiderForfeit ? 10 : 0)
        + (characterDef(c)?.leadership ?? 0) * 2 + (['gandalf-grey', 'strider', 'boromir', 'legolas', 'gimli', 'aragorn'].includes(c) ? 1 : 0);
      const opts = legal.filter((a): a is Extract<WotrAction, { kind: 'wordsOfPower' }> => a.kind === 'wordsOfPower');
      // Words of Power silences the strongest Companion: Gandalf, then Aragorn.
      for (const c of ['gandalf-white', 'gandalf-grey', 'aragorn']) { const o = opts.find((x) => x.companion === c); if (o) return o; }
      return opts.sort((x, y) => worth(y.companion) - worth(x.companion))[0] ?? legal[0]!;
    }
    case 'whiteRider': // only offered when there's Nazgûl Leadership to negate → forfeit
      return legal.find((a) => a.kind === 'whiteRider' && a.forfeit) ?? legal[0]!;
    case 'balrog': // extra Hunt pressure now is worth it
      return legal.find((a) => a.kind === 'balrog' && a.use) ?? legal[0]!;
    case 'crebain': { // spend the one-shot only on a hunt big enough to matter
      const level = (state.pendingChoice!.data as { level: number }).level;
      return legal.find((a) => a.kind === 'crebain' && a.use === (level >= 2)) ?? legal[0]!;
    }
    case 'revealMove': {
      // The figure goes toward Mordor — but the reveal PARKS it, and the Hunt re-rolls
      // against wherever it stands until the Fellowship declares again. So among targets
      // EQUALLY close to Morannon the neighbourhood decides the next few Hunts: prefer a
      // region with no re-roll source standing in it, then one with nothing next door
      // that can walk in, then one near an unconquered FP City/Stronghold to rest-heal in.
      // (Player report: revealed at Dimrill Dale, the AI stepped into North Anduin Vale —
      // the same 5 regions from Morannon as Parth Celebrant, but hard against Dol Guldur's
      // army and Nazgûl and facing away from Lorien's rest-heal.)
      const moves = legal.filter((a): a is Extract<WotrAction, { kind: 'revealMove' }> => a.kind === 'revealMove');
      if (!moves.length) return legal[0]!;
      const healSpots = (Object.keys(state.regions) as RegionId[]).filter((id) => isHealSettlement(state, id));
      const healDist = (t: RegionId): number => healSpots.reduce((m, h) => Math.min(m, dist(t, h)), Infinity);
      // Re-roll sources COUNTED, not just present: Nazgûl alone beat Nazgûl and a Shadow
      // Army (report 0s2c4f454g1g2i6e: North Ithilien chosen over South Ithilien).
      const sources = (t: RegionId): number => {
        const r = state.regions[t]!;
        return (REGIONS[t]!.settlement === 'Stronghold' && settlementCtrl(state, t) === 'shadow' ? 1 : 0)
          + (armyHere(state, t, 'shadow') ? 1 : 0) + (r.nazgul > 0 || r.characters.includes('witch-king') ? 1 : 0);
      };
      const rank = (t: RegionId): number[] => [toMordor(t), sources(t), huntThreat(state, t), healDist(t)];
      let best = moves[0]!, bestRank = rank(best.target);
      for (const a of moves.slice(1)) {
        const r = rank(a.target);
        if (lexLess(r, bestRank)) { best = a; bestRank = r; }
      }
      return best;
    }
    case 'eventTarget': return chooseEventTarget(state, legal);
    case 'musterSecond': // place the second figure of a two-figure muster (fuller build)
      // Scored like a first figure; it used to go to the first region listed, which put a
      // Regular in the Grey Havens (report 416f0yisc0k6sh3x). Measured, FP wins: 1041/1038 -> 1060/1064 (z +0.84, +1.15).
      if (state.pendingChoice!.owner === 'fp') {
        const tgt = campaignTarget(state, 'fp');
        let pick: WotrAction | null = null, ps = -Infinity;
        for (const a of legal) {
          if (a.kind !== 'recruitSecond' || a.done || !a.region || !a.nation) continue;
          const v = a.figure === 'leader'
            ? unitCount(state, a.region) * 3 + ((REGIONS[a.region]!.adjacency as RegionId[]).some((r) => armyHere(state, r, 'shadow')) ? 10 : 0) - (unitCount(state, a.region) < 3 ? 12 : 0)
            : recruitScore(state, 'fp', { kind: 'recruitUnit', nation: a.nation, region: a.region, regular: 1, elite: 0 }, tgt);
          if (v > ps) { ps = v; pick = a; }
        }
        if (pick && ps > -50) return pick;
      }
      // Not into a full region (a Regular there would go straight back to reinforcements).
      return legal.find((a) => a.kind === 'recruitSecond' && !a.done && (a.figure !== 'regular' || unitCount(state, a.region!) < STACKING_LIMIT))
        ?? legal.find((a) => a.kind === 'recruitSecond' && a.done) ?? legal[0]!;
    case 'armyMove2': return chooseArmyMove2(state, legal);
    case 'charMove2': return chooseCharMove(state, legal);
    case 'stormcrowLoss': // forced loss: shed a Regular, then an Elite, keep Leaders
      return legal.find((a) => a.kind === 'stormcrowLoss' && a.figure === 'regular')
        ?? legal.find((a) => a.kind === 'stormcrowLoss' && a.figure === 'elite') ?? legal[0]!;
    case 'breakingSep': { // forced separation: keep the Guide, give up the lowest-Level Companion
      const seps = legal.filter((a): a is Extract<WotrAction, { kind: 'breakingSep' }> => a.kind === 'breakingSep');
      const pool = seps.filter((a) => a.companion !== state.fellowship.guide);
      const choose = (pool.length ? pool : seps);
      return choose.reduce((best, a) => (levelOf(a.companion) < levelOf(best.companion) ? a : best), choose[0]!) ?? legal[0]!;
    }
    case 'discardCard': { // over hand-limit: drop a card that isn't one of our key heal/corruption events
      const keep = (id: string) => HEAL_EVENTS.has(id) || CORRUPT_EVENTS.has(id);
      return legal.find((a) => a.kind === 'discardCard' && !keep(a.card)) ?? legal[0]!;
    }
    default: return legal[0]!;
  }
}

/** Use the Army die's optional SECOND move (rulebook p.27) when a different army
 *  can make real progress — march toward the campaign target, capture, or
 *  concentrate. Scored exactly like a first move; only taken when it beats the
 *  flat base value (i.e. it does something), else stop. */
function chooseArmyMove2(state: GameState, legal: WotrAction[]): WotrAction {
  const owner: Side = state.pendingChoice!.owner;
  const done = legal.find((a) => a.kind === 'armyMove2' && a.done) ?? legal[0]!;
  const moves = legal.filter((a): a is Extract<WotrAction, { kind: 'armyMove2' }> => a.kind === 'armyMove2' && !a.done && !!a.from && !!a.to);
  if (!moves.length) return done;
  const target = campaignTarget(state, owner);
  const base = owner === 'shadow' ? 16 : 8; // armyMoveScore's flat base — only move if we beat it
  let best: WotrAction | null = null, bestS = base;
  for (const m of moves) { const s = armyMoveScore(state, owner, m.from!, m.to!, target); if (s > bestS) { bestS = s; best = m; } }
  // Same garrison split the first move gets — armyMoveScore's vacate penalty is
  // written on the assumption that it runs.
  return best ? maybeFitStack(state, owner, maybeSplitGarrison(state, owner, best)) : done;
}

/** Resolve the Character-die move chain (RAW: one die moves all eligible
 *  characters). Move figures one at a time while it clearly helps — Nazgûl onto a
 *  revealed Fellowship, anyone drifting toward the campaign target — else stop. */
function chooseCharMove(state: GameState, legal: WotrAction[]): WotrAction {
  const owner: Side = state.pendingChoice!.owner;
  const moves = legal.filter((a): a is Extract<WotrAction, { kind: 'moveCharacter' }> => a.kind === 'moveCharacter');
  const target = campaignTarget(state, owner);
  const fs = state.fellowship;
  const scoreMove = (a: Extract<WotrAction, { kind: 'moveCharacter' }>): number => {
    let s = 0;
    if (owner === 'shadow' && a.char === 'nazgul' && a.to === fellowshipRegion(state) && pressPays(state)) {
      // Press the Fellowship, hidden or not — with ONE Ringwraith. The Hunt re-roll is
      // presence-gated, so the second wraith adds nothing; the die-driven chain
      // used to pile all five on (player report: 'spent [C] to move 5(!) Nazgul
      // to F&S (including the 1 besieging WR)'). Same gate the card path got.
      const dest = state.regions[a.to]!;
      if (dest.nazgul === 0 && !dest.characters.includes('witch-king')) s += 30;
    }
    // Never strip a SIEGE of its Leadership to go pouncing: a Nazgûl standing with
    // our besieging Army is the re-roll dice for the assault.
    if (owner === 'shadow' && a.char === 'nazgul') {
      const src = state.regions[a.from]!;
      if (src.siegeBox && armyHere(state, a.from, 'shadow')) s -= 25;
    }
    if (owner === 'shadow' && unpressesFellowship(state, a)) s -= 30;                             // keep the Hunt's re-roll
    if (owner === 'shadow') s += nazgulStagingBonus(state, a.char, a.to, target);                 // join the army staged on the target
    // No drifting onto a Fellowship already pressed: the Hunt re-roll needs ONE Nazgûl
    // (report 4w6d6l484k5v0f5d).
    const piled = owner === 'shadow' && (a.char === 'nazgul' || a.char === 'witch-king') && a.to === fellowshipRegion(state)
      && (state.regions[a.to]!.nazgul > 0 || state.regions[a.to]!.characters.includes('witch-king'));
    if (target && !piled) s += -(dist(a.to, target) - dist(a.from, target)) * 4;                 // drift toward the target
    return s;
  };
  let best: WotrAction | null = null, bestS = 0; // only move when strictly positive; otherwise stop
  for (const m of moves) { const s = scoreMove(m); if (s > bestS) { bestS = s; best = m; } }
  return best ? oneWraith(state, owner, best) : (legal.find((a) => a.kind === 'charMove2' && a.done) ?? legal[0]!);
}

/** Pick an interactive event-card target: prefer an attack/move toward the campaign
 *  target; for a Companion separation keep the strong ones (separate the lowest Level). */
/** An Event card's attack the die-driven rules (score → 'attack') would never make:
 *  outnumbered, short of twice a City's or Stronghold's defenders, or a sortie or
 *  assault without twice the other side. */
function cardAttackOutmatched(state: GameState, from: RegionId, to: RegionId): boolean {
  const sortieBox = sortieForce(state, from, 'shadow') ?? sortieForce(state, from, 'fp');
  if (sortieBox) return forceUnitCount(sortieBox) < unitCount(state, to) * 2;
  const fromU = atWarUnits(state, from), toU = unitCount(state, to);
  if (from === to) {
    const box = state.regions[to]!.siegeBox;
    const gar = box ? forceUnitCount(box) : 0;
    return gar > 0 && fromU < gar * 2;
  }
  if (fromU < toU) return true;
  const fortified = !!REGIONS[to]!.settlement && REGIONS[to]!.settlement !== 'Town' && toU > 0;
  return fortified && fromU < toU * 2;
}

/** Would separating a Companion from the Fellowship do what a Character-die separation
 *  is allowed to (score case 'separateCompanion'): wake a passive Nation, with a core of
 *  four left, away from Mordor's doorstep and at low Corruption. */
function fpSeparationWorth(state: GameState): boolean {
  const fs = state.fellowship;
  if (fs.mordor !== null || fs.companions.length <= 4 || fs.corruption >= 6) return false;
  if (MORDOR_ENTRANCES.includes(fs.location) || (fs.hidden && toMordor(fs.location) <= fs.progress)) return false;
  const passiveFp = (['dwarves', 'gondor', 'north', 'rohan'] as Nation[]).some((n) => state.nations[n].step > 0 && !state.nations[n].active);
  return passiveFp && fs.companions.some((c) => separationDestinations(state, fs.location, separationRange(state, c as never) + 2)
    .some((r) => separationActivates(state, c as never, r) && settlementCtrl(state, r) !== 'shadow'));
}
/** A separated Companion this card could move somewhere useful: to wake a Nation or to
 *  join an Army he isn't with (the same purposes the target scorer credits). */
function separatedMoveWorth(state: GameState, cardId: string): boolean {
  const opts = CARD_COMPANION_MOVE_OPTS[cardId] ?? {};
  for (const [c, from] of Object.entries(state.characters.inPlay) as [string, RegionId][]) {
    if (characterSide(c as never) !== 'fp' || state.fellowship.companions.includes(c)) continue;
    for (const d of companionGroupDestinations(state, 'fp', from, [c], opts)) {
      const rouse = separationActivates(state, c as never, d) && settlementCtrl(state, d) !== 'shadow';
      const join = armyHere(state, d, 'fp') && !armyVulnerable(state, d) && !armyHere(state, from, 'fp');
      if ((rouse || join) && !leavesFangorn(state, from, d, [c])) return true;
    }
  }
  return false;
}
/** Book of Mazarbul / Fear! Fire! Foes!: worth playing only when it takes its Nation to War. */
function companionCardRouses(state: GameState, cardId: string): boolean {
  const [nation, trig] = cardId === 'fp-str-04' ? ['dwarves', ['erebor', 'ered-luin']] as const : ['north', ['the-shire', 'bree']] as const;
  if (state.nations[nation].step === 0) return false;
  const open = (r: RegionId) => settlementCtrl(state, r) !== 'shadow';
  if (trig.some((r) => open(r) && state.regions[r]!.characters.some((c) => characterSide(c as never) === 'fp' && c !== 'gollum'))) return true;
  const opts = CARD_COMPANION_MOVE_OPTS[cardId] ?? {};
  return (Object.entries(state.characters.inPlay) as [string, RegionId][]).some(([c, from]) => characterSide(c as never) === 'fp'
    && !state.fellowship.companions.includes(c) && companionGroupDestinations(state, 'fp', from, [c], opts).some((d) => (trig as readonly string[]).includes(d) && open(d)));
}

/** Steps of banked Progress a declaration at `t` throws away: the hidden Fellowship
 *  already stands `progress` steps on from its figure. */
function declareWaste(state: GameState, t: RegionId): number {
  const fs = state.fellowship;
  return fs.progress - Math.max(0, toMordor(fs.location) - toMordor(t));
}
/** Chance that the next pre-Mordor Fellowship move is hit by the Hunt roll. */
function huntHitChance(state: GameState): number {
  const h = state.hunt, level = Math.min(5, h.box);
  if (level <= 0) return 0;
  const need = Math.max(2, 6 - h.fpDiceInBox), p = (7 - need) / 6;
  const src = huntRerollSources(state), rr = Math.min(level, (src.stronghold ? 1 : 0) + (src.army ? 1 : 0) + (src.nazgul ? 1 : 0));
  return 1 - Math.pow(1 - p, level + rr);
}
/** Mirror of Galadriel earns its die: it heals in Lórien, or its Will die brings Aragorn
 *  or Gandalf the White, and no Will die is already in hand for that. */
function mirrorWorth(state: GameState): boolean {
  if (state.fellowship.location === 'lorien' && settlementCtrl(state, 'lorien') !== 'shadow' && state.fellowship.corruption > 0) return true;
  return !state.dice.fp.includes('will') && (canBringAragorn(state) || canBringGandalfWhite(state));
}

// Free Peoples recruit cards with a second part: a Leader in the same region, or a Strategy draw.
const FP_TWO_PART_RECRUITS: Record<string, { region: RegionId; nation: Nation; second: 'leader' | 'draw' }> = {
  'fp-str-14': { region: 'minas-tirith', nation: 'gondor', second: 'leader' }, // Guards of the Citadel
  'fp-str-17': { region: 'carrock', nation: 'north', second: 'leader' }, // Grimbeorn the Old
  'fp-str-18': { region: 'dol-amroth', nation: 'gondor', second: 'leader' }, // Imrahil of Dol Amroth
  'fp-str-22': { region: 'erebor', nation: 'dwarves', second: 'leader' }, // Dáin Ironfoot's Guard
  'fp-str-15': { region: 'lorien', nation: 'elves', second: 'draw' }, // Celeborn's Galadhrim
  'fp-str-24': { region: 'woodland-realm', nation: 'elves', second: 'draw' }, // Thranduil's Archers
  'fp-str-21': { region: 'rivendell', nation: 'elves', second: 'draw' },
};
// One part of the card can no longer happen, the Nation is at war, and a Muster die is in
// hand: the card then does no more than that die would, so it is kept.
function recruitCardHalfDead(state: GameState, cardId: string): boolean {
  const c = FP_TWO_PART_RECRUITS[cardId];
  if (!c) return false;
  if (state.nations[c.nation].step !== 0) return false;
  if (!state.dice.fp.some((f) => f === 'muster' || f === 'armyMuster')) return false;
  const held = settlementCtrl(state, c.region) === 'fp';
  const pool = state.reinforcements[c.nation] as { regular: number; elite: number; leader?: number };
  const unitsLive = held && pool.regular + pool.elite > 0;
  const secondLive = c.second === 'leader' ? held && (pool.leader ?? 0) > 0 : state.cards.fp.draw.strategy.length > 0;
  return unitsLive !== secondLive;
}

function chooseEventTarget(state: GameState, legal: WotrAction[]): WotrAction {
  const ets = legal.filter((a) => a.kind === 'eventTarget') as Extract<WotrAction, { kind: 'eventTarget' }>[];
  if (ets.length === 0) return legal[0]!;
  const owner: Side = state.pendingChoice!.owner;
  const target = campaignTarget(state, owner);
  const score = (a: typeof ets[number]): number => {
    if (a.done) return -1;                                            // stop multi-move only if nothing better
    // Wisdom of Elrond: Gondor, Rohan, the North, then the Dwarves. Every Nation scored
    // the same, so the first one listed, the Dwarves, always won (report
    // dzsllgpjerggwvvr: "Gondor is the biggest target and has a lot of reinforcements").
    if (a.card === 'fp-str-08' && a.nation) {
      if (state.nations[a.nation].step === 0) return 0;
      return 10 + (({ gondor: 5, rohan: 4, north: 3, dwarves: 2, elves: 1 } as Record<string, number>)[a.nation] ?? 0);
    }
    // There Is Another Way (Gollum): hide is a safe benefit; moving pushes but risks the Hunt.
    if (a.mode === 'hide') return 50;
    if (a.mode === 'none') return 5;
    if (a.mode === 'move' && !a.to && !a.region) return 25;
    // The Lidless Eye: the Shadow now picks WHICH dice become Eyes — give up the
    // least flexible faces first (an Event die before an Army/Muster one).
    if (a.eye && a.face) return 10 + ({ event: 4, muster: 3, character: 2, army: 1, armyMuster: 0 } as Record<string, number>)[a.face]!;
    // Nazgûl-move cards (Nazgûl Search / The Nazgûl Strike!): the whole POINT is
    // landing on the Fellowship (reveal / extra Hunt fires only if a Nazgûl shares
    // its region) — aim there, not at the army campaign target (player report:
    // "put 4 Nazgûl in Dimrill Dale" after a declare in Parth Celebrant).
    if (a.companion === 'nazgul' && a.region) {
      // ONE Nazgûl on the Fellowship is the whole prize — the Hunt re-roll and the
      // reveal/extra-Hunt triggers are all presence-gated, so a second Ringwraith
      // in the region adds nothing, and every one sent is an Army somewhere losing
      // its Leadership and its Character-die move. Score below 'done' (-1) once the
      // target already holds a Nazgûl / the Witch-king, so the chain STOPS instead
      // of piling all five onto the same square (player report: 'moved all 5 Nazgul
      // to fords of bruin... counterproductive', with the reasons itemised).
      const r = state.regions[a.region]!;
      const occupied = r.nazgul > 0 || r.characters.includes('witch-king');
      // Only a Nazgûl IN the Fellowship's region does anything there (the re-roll, the
      // reveal): one per region near it used to fan a stack out into every neighbouring
      // region, most of them off the Fellowship's road (player reports 2e1j445d0m3s5g4b,
      // lkr5oqkt18zy6twe) — and on the Mordor Track, where it is in no region at all,
      // around its entrance (report 1s2m3o0a0s6k232v). Now: the Fellowship's region;
      // else a region ON its road to Mordor, within its next move, to meet it there;
      // else join the Army staged on the campaign target; else stop.
      const loc = fellowshipRegion(state);
      if (loc && a.region === loc) return occupied ? -5 : 120;
      if (loc && !occupied) {
        const exit = MORDOR_ENTRANCES.reduce((b, e) => (dist(loc, e) < dist(loc, b) ? e : b), MORDOR_ENTRANCES[0]!);
        const d = dist(loc, a.region);
        // Where the Fellowship will END its next declare or reveal: on its road, at the
        // full Progress it has banked (or the entrance, if nearer) — stopping short
        // throws Progress away, which the Free Peoples never do. From Rivendell with
        // Progress 3 that is Moria (report 6p6o0b22046d346i); with Progress 2 it is
        // Hollin, not the Fords of Bruinen or the Trollshaws (report kz0zb6v5xhdvy7my).
        const reach = Math.min(dist(loc, exit), Math.max(1, state.fellowship.hidden ? state.fellowship.progress : 1));
        if (d === reach && d + dist(a.region, exit) === dist(loc, exit)) return 20 + d * 10;
      }
      const staging = nazgulStagingBonus(state, 'nazgul', a.region as RegionId, target);
      if (staging > 0) return staging / 2;
      return -3;
    }
    // Place the (group of) Companion(s) — do this rather than piling the whole
    // Fellowship in. A landing spot that ACTIVATES a passive FP Nation outranks
    // mere proximity to the campaign target: that is what a long Companion move
    // is for (player report: We Prove the Swifter carried Merry 7 regions to Dol
    // Guldur when Dale was in reach and would have woken the North).
    if (a.companion && a.region) {
      const rouse = owner === 'fp' && a.companion !== 'nazgul' && separationActivates(state, a.companion as never, a.region)
        && settlementCtrl(state, a.region) !== 'shadow' ? 40 : 0;
      // A Free Peoples Companion goes where he DOES something — wakes a Nation, joins an
      // Army he wasn't with — never toward the Shadow Stronghold the Armies aim at: a
      // card flew Gandalf the White from Fangorn into Dol Guldur, and into Moria (reports
      // 0y5m180z6t5y3u5c, 5k6k235w6a1d1v70). Same purposes as a Character-die move.
      if (owner === 'fp' && a.companion !== 'nazgul') {
        // Never into a vulnerable Army; Gandalf the White or Aragorn leaving one counts as
        // joining (report usbyp13ftve00rym, as for a Character-die move).
        const join = armyHere(state, a.region, 'fp') && !armyVulnerable(state, a.region as RegionId)
          && !(a.from && armyHere(state, a.from, 'fp') && !(PRIZED_COMPANIONS.has(a.companion) && armyVulnerable(state, a.from as RegionId))) ? 18 : 0;
        const danger = settlementCtrl(state, a.region) === 'shadow' || armyHere(state, a.region, 'shadow') ? 40 : 0;
        // No purpose, no move: "any or all" cards let them stay, and Merry and Pippin
        // walked from Lórien to the Dimrill Dale for nothing (report 166z0y4r2k44421s).
        if (rouse + join === 0) return -2;
        // A Companion taken out of the Fellowship goes only to wake a Nation: joining an
        // Army is not worth a body that absorbs Hunt damage (report f9c0wf21kf34mol9).
        if (!a.from && state.fellowship.companions.includes(a.companion) && rouse === 0) return -2.5;
        if (leavesFangorn(state, a.from as RegionId | undefined, a.region as RegionId, [a.companion])) return -2;
        return 110 + rouse + join - danger;
      }
      return 110 + rouse - (target ? dist(a.region, target) : 0);
    }
    // Cruel Weather blows the Fellowship one region: AWAY from Mordor, so its next
    // moves are spent walking back. It used to fall through to the recruit scoring
    // below (closest to the army campaign target) and pushed it from Hollin into
    // Moria (player report 4t142j4z4p205c20). A Nazgûl / Shadow Army already there
    // breaks ties (the Hunt re-roll).
    // Stormcrow sets back the Nation nearest war, never one already at its farthest step.
    if (a.card === 'sh-str-06' && a.nation) return 50 + (3 - state.nations[a.nation].step) * 15;
    if (a.card === 'sh-char-10' && a.region) {
      const away = Math.min(...MORDOR_ENTRANCES.map((e) => dist(a.region!, e)));
      const r = state.regions[a.region]!;
      const hunters = r.nazgul > 0 || r.characters.includes('witch-king') || armySide(state, a.region as RegionId) === 'shadow' ? 0.5 : 0;
      return 50 + away + hunters;
    }
    // Picking a Nazgûl to fly is only worth it if some landing beats stopping. On the
    // Mordor Track no landing scores above 'done', so the AI picked a Nazgûl, then
    // stopped at the destination step and The Black Captain Commands did nothing at
    // all — no recruit, no attack (player report 706o116h4g4f6j3x).
    if (a.companion === 'nazgul' && a.from && !a.region) {
      const best = Math.max(-Infinity, ...characterDestinations(state, 'shadow', 'nazgul', a.from as RegionId)
        .filter((r) => r !== a.from).map((region) => score({ ...a, region })));
      return best > -1 ? 100 : -2;
    }
    // The Black Captain Commands: the two free Nazgûl come BEFORE the Army's move or
    // attack (the card allows both, and either one first forfeits them), so they outrank
    // even a Stronghold attack (60 + 2 VP × 20).
    if (a.card === 'sh-char-24' && a.mode === 'recruit') return 101;
    // A card that must separate or move: move an already-separated Companion before
    // taking another out of the Fellowship for no purpose (report f9c0wf21kf34mol9).
    if (owner === 'fp' && a.companion && !a.from && !a.region && state.fellowship.companions.includes(a.companion)
      && !fpSeparationWorth(state)) return -3 - levelOf(a.companion);
    if (a.companion) return 100 - levelOf(a.companion) * 10;          // separate the lowest-Level Companion
    // …but not into a fight it loses. The card's attack is a die attack's: the same
    // uphill and fortification margins apply (report cca118k2smx6lk2j: The Black Captain
    // Commands sent 2 Elites and the Witch-king against 6 units in Edoras). Below 'done',
    // so the card keeps its Nazgûl and skips the attack.
    if (a.mode === 'attack' && a.to && a.from && cardAttackOutmatched(state, a.from as RegionId, a.to as RegionId)) return -10;
    if (a.mode === 'attack' && a.to) return 60 + REGIONS[a.to]!.vp * 20;
    // A card move may overstack (the excess is removed afterwards), so every unit past
    // the limit is simply thrown away. The Shadow used The Shadow Lengthens to pile two
    // Armies into South Ithilien and then removed eleven of its own Regulars (player
    // report 3ykowo95on5omwd6, "The Shadow Lengthens massacre again"). A card move may
    // split the Army (p.28), so send only what fits (cardMoveFit); price whatever still
    // spills over well above any distance gain, and the leftovers a little, so a full
    // move to a roomier destination wins. Shadow only: the FP AI is the other session's.
    if (a.to && a.from && owner === 'shadow' && a.mode !== 'attack') {
      const fit = cardMoveFit(state, a, owner);
      return 30 - (target ? dist(a.to, target) : 0) - fit.excess * 12 - fit.left * 0.5;
    }
    // A card move is a move like any other: walking the Free Peoples out of a Settlement
    // they hold, with a Shadow Army within two, hands it over (report 4n5m5v425p1x445v:
    // Through a Day and a Night left Moria empty beside the North Dunland Army).
    if (a.to && a.from && owner === 'fp' && a.mode !== 'attack' && REGIONS[a.from]!.settlement
      && settlementCtrl(state, a.from) === 'fp' && enemyNear(state, a.from, 'shadow', 2)) return 5 - (target ? dist(a.to, target) : 0);
    // …and a small Army does not walk out of its City or Stronghold on a card at all
    // (report 2n496g3b4d6n3p54: Through a Day and a Night took one Elite and Gandalf the
    // White from Edoras to the Folde).
    if (a.to && a.from && owner === 'fp' && a.mode !== 'attack' && (REGIONS[a.from]!.settlement === 'City' || REGIONS[a.from]!.settlement === 'Stronghold')
      && settlementCtrl(state, a.from) === 'fp' && unitCount(state, a.from) <= 2) return 5 - (target ? dist(a.to, target) : 0);
    // Paths of the Woses offers every Rohan Army, including one too big to fit at Minas
    // Tirith whole (report u4sk4hbvc4vjzrz3); the AI takes one that fits, as before.
    if (a.card === 'fp-str-11' && a.from && a.to && !wosesMoveFits(state, a.from as RegionId, a.to as RegionId)) return -20;
    if (a.to) return 30 - (target ? dist(a.to, target) : 0);          // move toward the target
    // Recruit placements: same region, Regular-or-Elite — take the Elite (two
    // player reports: Riders of Rohan / Dain's Ironfoot Guard mustered Regulars).
    // A half-point tiebreak, so WHERE to recruit still outranks WHAT to recruit.
    if (a.region) {
      // Recruit where the units FIT: every unit past the stacking limit is removed at
      // once (Many Kings to the Service of Mordor into a full Far Harad, Pits of Mordor
      // into a full Morannon — report 3t5w710l563l4s4t). Shadow only.
      const room = owner === 'shadow' ? STACKING_LIMIT - unitCount(state, a.region as RegionId) : 99;
      const spill = room <= 0 ? 40 : room < 2 ? 6 : 0;
      // Riders of Théoden and Éomer recruit at Helm's Deep, then Edoras, while they have
      // room: Rohan's Stronghold and City, not the region nearest the campaign target
      // (report w97su37y6buah38k: Éomer's Elite and Leader went to the Folde).
      const seat = (a.card === 'fp-str-16' || a.card === 'fp-str-23') && unitCount(state, a.region as RegionId) < STACKING_LIMIT
        ? (({ 'helms-deep': 30, edoras: 25 } as Record<string, number>)[a.region] ?? 0) : 0;
      // …and that unit joins a field Army rather than a Settlement, where Muster dice can
      // recruit anyway (same report).
      const field = (a.card === 'sh-str-13' || a.card === 'sh-str-14') && !REGIONS[a.region]!.settlement ? 3 : 0;
      return 20 - (target ? dist(a.region, target) : 0) + (a.figure === 'elite' ? 0.5 : 0) - spill + seat + field;
    }
    return 10;
  };
  const best = ets.reduce((b, a) => (score(a) > score(b) ? a : b), ets[0]!);
  if (best.to && best.from && owner === 'shadow' && best.mode !== 'attack') {
    const fit = cardMoveFit(state, best, owner);
    if (fit.move) return { ...best, move: fit.move };
  }
  return best;
}

/** How a Shadow card move lands against the stacking limit: the units that would spill
 *  over, the units it leaves behind, and — when the whole Army would overstack — the
 *  split that moves only what fits (Elites first, the Nazgûl and Minions along with
 *  them; at least one unit, so a move into a full region still spills one). */
function cardMoveFit(state: GameState, a: Extract<WotrAction, { kind: 'eventTarget' }>, owner: Side): { excess: number; left: number; move?: MoveSel } {
  const from = state.regions[a.from!]!;
  const own = (r: string) => Object.entries(state.regions[r]!.units).reduce((t, [n, u]) => t + (sideOfNation(n as Nation) === owner ? u!.regular + u!.elite : 0), 0);
  const avail = a.movable?.units ?? Object.fromEntries(Object.entries(from.units).filter(([n]) => sideOfNation(n as Nation) === owner));
  const moving = Object.values(avail).reduce((t, u) => t + (u?.regular ?? 0) + (u?.elite ?? 0), 0);
  const there = a.to === a.from ? 0 : own(a.to!);
  if (moving + there <= STACKING_LIMIT || a.to === a.from || moving === 0) return { excess: Math.max(0, moving + there - STACKING_LIMIT), left: 0 };
  let room = Math.max(1, STACKING_LIMIT - there);
  const units: NonNullable<MoveSel['units']> = {};
  for (const kind of ['elite', 'regular'] as const) {
    for (const [n, u] of Object.entries(avail)) {
      const take = Math.min(room, u?.[kind] ?? 0);
      if (take <= 0) continue;
      units[n as Nation] = { regular: 0, elite: 0, ...units[n as Nation], [kind]: take };
      room -= take;
    }
  }
  const goes = Object.values(units).reduce((t, u) => t + (u?.regular ?? 0) + (u?.elite ?? 0), 0);
  const move: MoveSel = {
    units,
    nazgul: a.movable ? a.movable.nazgul ?? 0 : from.nazgul,
    characters: a.movable ? a.movable.characters ?? [] : from.characters.filter((c) => characterSide(c) === owner),
  };
  if (cardSplitBlockReason(state, a.from!, owner, move)) return { excess: moving + there - STACKING_LIMIT, left: 0 };
  return { excess: Math.max(0, goes + there - STACKING_LIMIT), left: moving - goes, move };
}
