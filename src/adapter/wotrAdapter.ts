// The GameAdapter — the ONLY engine-side file that imports the framework. It maps
// flat (state, action, actor) calls onto the engine: validates + applies actions,
// drives the phase machine, and redacts per-seat views.
import type { GameAdapter } from 'digital-boardgame-framework';
import type { GameState, Side } from '../engine/types';
import type { WotrAction, MoveSel } from './wotrAction';
import { trackStep } from './undo';
import {
  advance, consumeDie, passResolutionTurn, huntAllocationBounds, checkRingVictory,
} from '../engine/phases';
import { forfeit } from '../engine/victory';
import { moveFellowship, hideFellowship, declareFellowship, enterMordor, removeCompanionOnMordorTrack, beginSeparation, placeSeparatedCompanion, placeSeparatedGroup, separationDestinations, separationRange, bringUpgrade, canBringAragorn, canBringGandalfWhite, gandalfWhiteCandidates, resolveLureChoice, eligibleGuides, setGuide, findCharacterRegion, MORDOR_ENTRANCES, fellowshipPath } from '../engine/fellowship';
import { extraHunt, logRevealed, queueTakenAlive, wornWithSorrowOptions, resolveWornWithSorrow, fellowshipInFpCityOrStronghold, gollumMayReveal } from '../engine/hunt';
import { log, logCardDraw, sideDoes } from '../engine/log';
import {
  recruit, moveArmy, moveArmySplit, canMoveSomeArmy, moveBlockReason, splitBlockReason, nationsAllowedInto, armySide, settlementController, heldShadowStronghold, unitCount, STACKING_LIMIT,
  recruitNazgul, canRecruitNazgul, overStack, overStackBox, forceSide, removeStackUnit, charDieLeaders, figureForce, forceUnitCount, characterInPlay,
} from '../engine/armies';
import { resolveCombatKill, startBattle, attackError, attackTargets, sortieForce, resolveCasualties, applyCasualties, pendingCasualtyOptions, resolveCasualtyStep, resolveAdvanceHoldBack, resolveAdvanceChoice, resolveContinue, resolveRetreat, resolveRetreatTo, resolvePreCombatRetreat, preCombatRetreatDestinations, resolveSiegeWithdraw, resolveSiegeExtend, resolveRelieveAdvance, resolveCombatCardCost, resolveBesiegerAdvance, resolveWhiteRider, resolveWordsOfPower, resolveHeroicDeath, retreatDestinations, canRetreat, playableCombatCards, resolvePlayCombatCard, resolveEventCasualties, garrisonFalls } from '../engine/combat';
import { resolveHuntDamage, reduceHuntDamageBySeparate, huntReduceCards, forcedRandomOwed, resolveHuntPreventDraw, resolveHuntRedraw, resolveCrebain, huntResolutionPending, returnSetAsideHuntTiles } from '../engine/hunt';
import { advancePolitical, advanceableNations, isAtWar } from '../engine/politics';
import { shadowBarredFromRegion, threatsAndPromisesActive, palantirActive, fpForceDiscardMethods, FP_FORCE_DISCARD_CARDS, SH_FORCE_DISCARD_CARDS } from '../engine/persistent';
import { canBringMinion, entryRegions, bringMinion, MINION_IDS } from '../engine/minions';
import { moveCharacter, moveCompanionGroup, characterMoveOptions, remainingCharMoves, availableNazgul, type CharMoveState } from '../engine/charMove';
import { REGIONS, sideOfNation, EVENT_BY_ID, playFacesFor, nationName } from '../engine/data';
import type { DieFace, Nation, RegionId } from '../engine/types';
import { getHandler, canPlayCard, flagValue, type EventTarget } from '../engine/handlers/registry';
import { characterDef, followOptions } from '../engine/data';
import { resolveNazgulStrike, mirrorPayFaces, eaglesFlee, deadMenRetreat } from '../engine/handlers/index';
import '../engine/handlers/index'; // registers the handlers (side-effect import)
import { redactStateForViewer } from './redact';

const clone = (s: GameState): GameState => JSON.parse(JSON.stringify(s));
const opp = (s: Side): Side => (s === 'fp' ? 'shadow' : 'fp');

// Mouth of Sauron "Messenger of the Dark Tower": once per turn a Muster die may act as
// an Army die. Available while the Mouth is in play and that hasn't been used yet.
const mouthMessengerAvailable = (state: GameState): boolean =>
  characterInPlay(state, 'mouth-of-sauron') && !state.flags.mouthMusterUsedThisTurn;
/** Consume a die for an Army action, honoring the Mouth's Messenger (Muster→Army). */
function consumeArmyDie(state: GameState, actor: Side): boolean {
  if (consumeOneOf(state, actor, ['army', 'armyMuster', 'will'])) return true;
  if (actor === 'shadow' && mouthMessengerAvailable(state) && consumeDie(state, 'shadow', 'muster')) {
    state.flags.mouthMusterUsedThisTurn = true;
    return true;
  }
  return false;
}

/** Spend the die the player NAMED for an Army move or attack, checking it can pay:
 *  an Army / Army-Muster / Will die always can, a Character die only for an Army with
 *  a Leader or Character (`leaderOk`), and a Muster die only through the Mouth of
 *  Sauron's Messenger, which it then uses up for the turn. Any named face used to be
 *  spent unchecked, so a Muster die moved an Army with the Messenger already used (or
 *  no Mouth at all) — player reports 023j54683q492a41 / 3p6r2o011u3t4t1d. Returns
 *  whether it paid as an Army die (false = Character die). */
function spendNamedArmyDie(state: GameState, actor: Side, die: DieFace, leaderOk: boolean): boolean {
  const muster = die === 'muster' && actor === 'shadow' && mouthMessengerAvailable(state);
  const ok = die === 'army' || die === 'armyMuster' || (die === 'will' && actor === 'fp')
    || (die === 'character' && leaderOk) || muster;
  if (!ok || !consumeDie(state, actor, die)) throw new Error(`That die can't pay for an Army action`);
  if (muster) state.flags.mouthMusterUsedThisTurn = true;
  return die !== 'character';
}

/** Balrog of Moria (sh-char-17, on the table): the Shadow may discard it for an extra
 *  Hunt tile "if the Fellowship moves into, out of, or through Moria while being
 *  declared or revealed" (card text). Both the declare and the reveal path ask.
 *  STANDING STILL in Moria counts too, though the card doesn't say so — the Almanac
 *  spells out both halves: "moves through, from, into or remains stationary in Moria
 *  while being revealed" ("although 'remains stationary' is not mentioned, it also
 *  meets the condition … e.g. if the Fellowship is standing in Moria and a card like
 *  'Orc Patrol' causes the Fellowship to reveal there"), and the same for a
 *  declaration ("if the Ring-bearers figure is standing in Moria, the Free Peoples
 *  player may choose to declare there … allowing the Shadow player to use the in play
 *  'Balrog of Moria' card") — player report 120x4a0f6n4k4m14. `traversed` always
 *  starts with where the Fellowship already stood, so a zero-step declaration or
 *  reveal at Moria still contains 'moria' and fires. Both callers ask before drawing
 *  any tile, so the pendingChoice guard is belt-and-braces: one choice at a time.
 *  The zero-PROGRESS reveal never reaches here at all (there is nothing to place, so
 *  no `revealMove` choice) — `beginReveal` fires the card for that case. */
function balrogFires(state: GameState, traversed: RegionId[]): boolean {
  return !state.pendingChoice
    && state.cards.shadow.table.includes('sh-char-17') && traversed.includes('moria');
}

/** One extra Hunt tile per Shadow Stronghold the revealed Fellowship's traced path
 *  crossed (p.39), in path order. They are queued, not drawn here: `advance` draws
 *  each one as soon as no choice is open, so a tile whose damage the FP must assign
 *  no longer swallows the Strongholds behind it (player report 3o0b353o6j735w53 —
 *  "a maximum of one Stronghold tile is drawn"). */
function drawStrongholdHunts(state: GameState, strongholds: RegionId[]): void {
  if (strongholds.length) state.flags.owedStrongholdTiles = [...(state.flags.owedStrongholdTiles ?? []), ...strongholds];
}

// Companion political abilities (High Warden / Prince of Mirkwood / Dwarf of Erebor):
// while the Companion stands in their own unconquered Settlement, any Action die may
// advance their Nation one step. Returns the legal companionMuster actions.
const COMPANION_POLITICS: { companion: string; nation: Nation; ability: string; at: (r: RegionId) => boolean }[] = [
  { companion: 'boromir', nation: 'gondor', ability: 'High Warden of the White Tower', at: (r) => REGIONS[r]!.nation === 'gondor' && (REGIONS[r]!.settlement === 'City' || REGIONS[r]!.settlement === 'Stronghold') },
  { companion: 'legolas', nation: 'elves', ability: 'Prince of Mirkwood', at: (r) => REGIONS[r]!.nation === 'elves' && REGIONS[r]!.settlement === 'Stronghold' },
  { companion: 'gimli', nation: 'dwarves', ability: 'Dwarf of Erebor', at: (r) => r === 'erebor' },
];
// Voice of Saruman: while Orthanc is Shadow-held + unbesieged and Saruman is in play, a
// Muster die may EITHER recruit one Isengard Regular in every Isengard Settlement, OR
// replace two Regular Isengard units in Orthanc with two Elites.
const isengardSettlements = (): RegionId[] => Object.keys(REGIONS).filter((id) => REGIONS[id]!.nation === 'isengard' && !!REGIONS[id]!.settlement);
const voiceOfSarumanActive = (state: GameState): boolean =>
  characterInPlay(state, 'saruman')
  && settlementController(state, 'orthanc') === 'shadow' && !state.regions['orthanc']!.besieged;
const canSarumanRecruit = (state: GameState): boolean =>
  (followOptions.sarumanRecruitIn?.length ?? 0) > 0 // following: the referee recruited (recruit() still checks the pool)
  || (state.reinforcements.isengard.regular > 0
    && isengardSettlements().some((id) => settlementController(state, id) === 'shadow' && unitCount(state, id) < STACKING_LIMIT));
// Partial upgrades count: a Muster action does as much as it can, exactly like a
// Muster die recruiting into a Nation whose reinforcements have run short, and like
// the recruit half of this same ability (the Almanac's own note: a captured Dunland
// is simply skipped). One Regular in Orthanc and one Elite in the pool is enough to
// use the ability (player report 476j5r1l0m093n25).
const sarumanUpgradeCount = (state: GameState): number =>
  Math.min(2, state.regions['orthanc']!.units.isengard?.regular ?? 0, state.reinforcements.isengard.elite);
const canSarumanUpgrade = (state: GameState): boolean => sarumanUpgradeCount(state) > 0;
function sarumanMusterOptions(state: GameState): WotrAction[] {
  if (!voiceOfSarumanActive(state)) return [];
  const out: WotrAction[] = [];
  if (canSarumanRecruit(state)) out.push({ kind: 'sarumanMuster', mode: 'recruit' });
  if (canSarumanUpgrade(state)) out.push({ kind: 'sarumanMuster', mode: 'upgrade' });
  return out;
}
// Die-face names for the log. The face ids are engine data ('armyMuster', 'will');
// a log line reading "a armyMuster die becomes a character die" is the id leaking
// through (player report 3m1j735y4d6x3i42). The display layer prettifies REGION and
// CARD ids, but a face id is neither, so the name is built here at the source.
const DIE_FACE_NAME: Record<string, string> = {
  character: 'Character', army: 'Army', muster: 'Muster', armyMuster: 'Army/Muster',
  event: 'Event', will: 'Will of the West', eye: 'Eye',
};
const aDieFace = (f: string): string => {
  const n = DIE_FACE_NAME[f] ?? f;
  return `${/^[AEIOU]/.test(n) ? 'an' : 'a'} ${n}`;
};
// Elven Rings (rules p.21): once per turn a player may change one of their unused
// Action dice to another face. FP can't change a die TO Will; SH can't change a die
// that's already an Eye (changing TO an Eye sends that die straight to the Hunt Box).
// FP-use flips a Ring to the Shadow side; SH-use discards it.
const ringAvailable = (state: GameState, side: Side): boolean =>
  !state.flags[side === 'fp' ? 'fpUsedElvenRingThisTurn' : 'shadowUsedElvenRingThisTurn']
  && state.elvenRings.includes(side === 'fp' ? 'fp' : 'shadow');
function elvenRingOptions(state: GameState, side: Side): WotrAction[] {
  if (state.phase !== 'actionResolution' || !ringAvailable(state, side)) return [];
  const present = [...new Set(state.dice[side])] as DieFace[];
  const targets: DieFace[] = side === 'fp'
    ? ['character', 'army', 'muster', 'armyMuster', 'event']           // FP: not Will, not Eye
    : ['character', 'army', 'muster', 'armyMuster', 'event', 'eye'];   // SH: Eye → Hunt Box
  const out: WotrAction[] = [];
  for (const from of present) {
    if (side === 'shadow' && from === 'eye') continue; // can't change a die already showing an Eye
    for (const to of targets) if (to !== from) out.push({ kind: 'useElvenRing', from, to });
  }
  return out;
}
function companionMusterOptions(state: GameState): WotrAction[] {
  const out: WotrAction[] = [];
  for (const pa of COMPANION_POLITICS) {
    const r = findCharacterRegion(state, pa.companion);
    const ns = state.nations[pa.nation];
    const canAdvance = ns.step > (ns.active ? 0 : 1);
    if (r && pa.at(r) && settlementController(state, r) === 'fp' && canAdvance) {
      out.push({ kind: 'companionMuster', companion: pa.companion, nation: pa.nation });
    }
  }
  return out;
}

/** Who must act now, or null at an automatic phase (caller should advance()). */
function currentActor(state: GameState): Side | null {
  if (state.winner) return null;
  if (state.pendingChoice) return state.pendingChoice.owner; // combat / other choices
  switch (state.phase) {
    case 'fellowship': return 'fp';
    case 'huntAllocation': return 'shadow';
    case 'actionResolution': return state.currentPlayer;
    default: return null;
  }
}

/** Regions within `n` adjacency-steps of `from` (excludes `from`). */
function regionsWithin(from: RegionId, n: number): RegionId[] {
  const seen = new Set<RegionId>([from]); let layer: RegionId[] = [from]; const out: RegionId[] = [];
  for (let d = 0; d < n; d++) {
    const next: RegionId[] = [];
    for (const r of layer) for (const a of REGIONS[r]?.adjacency ?? []) if (!seen.has(a)) { seen.add(a); next.push(a); out.push(a); }
    layer = next;
  }
  return out;
}

function legalActions(state: GameState, actor: Side): WotrAction[] {
  if (currentActor(state) !== actor) return [];
  const fs = state.fellowship;
  // Combat / other pending choices take precedence over the phase.
  if (state.pendingChoice) {
    switch (state.pendingChoice.kind) {
      case 'combatCard': {
        const acts: WotrAction[] = [{ kind: 'playCombatCard', cardId: null }];
        for (const id of playableCombatCards(state, actor)) acts.push({ kind: 'playCombatCard', cardId: id });
        return acts;
      }
      case 'combatCasualties':
      case 'eventCasualties': {
        // One hit at a time (p.30). A legacy pending choice saved before this became
        // per-casualty has no options to enumerate; fall back to the batch plan so an
        // in-flight game can still be finished.
        const opts = pendingCasualtyOptions(state).map((o) => ({ kind: 'casualtyStep' as const, step: o.step, nation: o.nation }));
        return opts.length ? opts : [{ kind: 'chooseCasualties', plan: 'regularsFirst' }, { kind: 'chooseCasualties', plan: 'elitesFirst' }];
      }
      case 'combatKill': {
        const d = state.pendingChoice!.data as { options: string[] };
        return d.options.map((target) => ({ kind: 'combatKill' as const, target }));
      }
      case 'cardRetreat': {
        const d = state.pendingChoice!.data as { dests: RegionId[] };
        return d.dests.map((region) => ({ kind: 'cardRetreat' as const, region }));
      }
      case 'eaglesRefuge': {
        const d = state.pendingChoice!.data as { refuges: RegionId[] };
        return d.refuges.map((region) => ({ kind: 'eaglesRefuge' as const, region }));
      }
      case 'valinorCasualties': // Return to Valinor spreads one plan over several regions
        return [{ kind: 'chooseCasualties', plan: 'regularsFirst' }, { kind: 'chooseCasualties', plan: 'elitesFirst' }];
      case 'combatContinue':
        return [{ kind: 'combatContinue', cont: true }, { kind: 'combatContinue', cont: false }];
      case 'siegeWithdraw':
        return [{ kind: 'siegeWithdraw', withdraw: true }, { kind: 'siegeWithdraw', withdraw: false }];
      case 'siegeExtend':
        return [{ kind: 'siegeExtend', extend: true }, { kind: 'siegeExtend', extend: false }];
      case 'nazgulStrike': {
        const d = state.pendingChoice!.data as { cards: string[] };
        return [...d.cards.map((c) => ({ kind: 'nazgulStrike' as const, discard: c })), { kind: 'nazgulStrike' as const },
          { kind: 'nazgulStrike' as const, decline: true }]; // "you MAY": neither (Almanac)
      }
      case 'advanceChoice':
        // "Advance everything" and "hold position" as plain buttons; the UI's split
        // picker decorates the former with a `move` subset when the player wants one.
        return [{ kind: 'advanceChoice', advance: true }, { kind: 'advanceChoice', advance: false }];
      case 'advanceHoldBack':
        // "Keep everyone forward" is the default; the UI's picker supplies a `back`
        // selection for any partial split (p.31 "all or part").
        return [{ kind: 'advanceHoldBack' }];
      case 'relieveAdvance':
        return [{ kind: 'relieveAdvance', advance: true }, { kind: 'relieveAdvance', advance: false }];
      case 'besiegerAdvance':
        return [{ kind: 'besiegerAdvance', advance: true }, { kind: 'besiegerAdvance', advance: false }];
      case 'combatCardCost': {
        const d = state.pendingChoice.data as { min: number; max: number };
        const acts: WotrAction[] = [];
        for (let n = d.min; n <= d.max; n++) acts.push({ kind: 'combatCardCost', amount: n });
        return acts;
      }
      case 'heroicDeath': {
        const d = state.pendingChoice.data as { leaders: number; companions: string[] };
        return [
          ...(d.leaders > 0 ? [{ kind: 'heroicDeath' as const, sacrifice: 'leader' }] : []),
          ...d.companions.map((c) => ({ kind: 'heroicDeath' as const, sacrifice: c })),
          { kind: 'heroicDeath' as const },
        ];
      }
      case 'wordsOfPower': {
        const d = state.pendingChoice.data as { companions: string[] };
        return d.companions.map((c) => ({ kind: 'wordsOfPower' as const, companion: c }));
      }
      case 'whiteRider':
        return [{ kind: 'whiteRider', forfeit: true }, { kind: 'whiteRider', forfeit: false }];
      case 'balrog':
        return [{ kind: 'balrog', use: true }, { kind: 'balrog', use: false }];
      case 'crebain':
        return [{ kind: 'crebain', use: true }, { kind: 'crebain', use: false }];
      case 'combatRetreat':
        return canRetreat(state)
          ? [{ kind: 'combatRetreat', retreat: true }, { kind: 'combatRetreat', retreat: false }]
          : [{ kind: 'combatRetreat', retreat: false }];
      case 'retreatTo':
        return retreatDestinations(state).map((region) => ({ kind: 'retreatTo', region }));
      case 'preCombatRetreat':
        return preCombatRetreatDestinations(state).map((region) => ({ kind: 'preCombatRetreat', region }));
      case 'eventTarget': {
        const data = state.pendingChoice!.data as { card: string; applied: EventTarget[]; repeat: number };
        const h = getHandler(data.card);
        const opts: Extract<WotrAction, { kind: 'eventTarget' }>[] = (h?.targets?.(state, actor, data.applied) ?? []).map((t) => ({ kind: 'eventTarget' as const, card: data.card, from: t.from, to: t.to, ...(t.movable ? { movable: t.movable } : {}), range: t.range, direct: t.direct, region: t.region, nation: t.nation, companion: t.companion, mode: t.mode, figure: t.figure, slot: t.slot, eye: t.eye, face: t.face, count: t.count }));
        // Multi-target cards (repeat>1) may stop early once ≥1 target is applied.
        if ((h?.repeat ?? 1) > 1 && (data.applied.length > 0 || flagValue(h?.optionalFromStart, state)) && !flagValue(h?.noDone, state)) opts.push({ kind: 'eventTarget' as const, card: data.card, done: true });
        // A card resumed after a raised question whose targets have since run out
        // can still finish — never a prompt with nothing to click.
        if (opts.length === 0 && data.applied.length > 0) opts.push({ kind: 'eventTarget' as const, card: data.card, done: true });
        return opts;
      }
      case 'bonusDraw':
        // Only a deck with cards left is offered (player report kf9x31vcjonyswly).
        return [...(['character', 'strategy'] as const).filter((d) => state.cards.shadow.draw[d].length > 0)
          .map((deck) => ({ kind: 'bonusDraw' as const, deck })), { kind: 'bonusDraw', deck: 'none' }];
      case 'guideDraw':
        return [{ kind: 'guideDraw', draw: true }, { kind: 'guideDraw', draw: false }];
      case 'guideChoice': // the Fellowship changed: keep the Guide or name another tied for the highest Level (p.38)
        return [state.fellowship.guide, ...eligibleGuides(state).filter((c) => c !== state.fellowship.guide)]
          .map((companion) => ({ kind: 'guideChoice' as const, companion }));
      case 'freeCharEvent': {
        // The Ents Awake: play one Character Event card NOW without a die, or decline.
        const acts: WotrAction[] = [];
        for (const cardId of state.cards.fp.hand) {
          if (EVENT_BY_ID[cardId]?.deck === 'Character' && canPlayCard(state, cardId, 'fp')) acts.push({ kind: 'playEvent', cardId });
        }
        acts.push({ kind: 'freeCharEvent', decline: true });
        return acts;
      }
      case 'sorcererDraw':
        return [{ kind: 'sorcererDraw', draw: true }, { kind: 'sorcererDraw', draw: false }];
      case 'lureChoice':
        return [{ kind: 'lureChoice', mode: 'corruption' }, { kind: 'lureChoice', mode: 'eliminate' }];
      case 'stormcrowLoss': {
        // FP chooses which unit of the targeted Nation to eliminate (Stormcrow).
        const data = state.pendingChoice!.data as { nation: Nation };
        const acts: WotrAction[] = [];
        for (const id of Object.keys(state.regions)) {
          // The Nation's units may be garrisoned in a besieged Stronghold's box.
          const r = figureForce(state, id, 'fp');
          const u = r.units[data.nation];
          if (u && u.regular > 0) acts.push({ kind: 'stormcrowLoss', region: id, nation: data.nation, figure: 'regular' });
          if (u && u.elite > 0) acts.push({ kind: 'stormcrowLoss', region: id, nation: data.nation, figure: 'elite' });
          // "…one Leader OR Army unit of that Nation": a Leader stacked with that
          // Nation's Army may be eliminated instead (leaders are a generic count).
          if (r.leaders > 0 && u && (u.regular > 0 || u.elite > 0)) acts.push({ kind: 'stormcrowLoss', region: id, nation: data.nation, figure: 'leader' });
        }
        return acts;
      }
      case 'breakingSep': {
        // FP chooses which Companion to separate (The Breaking of the Fellowship).
        return state.fellowship.companions.filter((c) => c !== 'gollum').map((companion) => ({ kind: 'breakingSep', companion }));
      }
      case 'wornDiscard':
        // Worn with Sorrow and Toil (Shadow): a random Character card from the FP hand,
        // or a named tabled one. The hand's cards stay hidden — only "the hand" is offered.
        // (While following, also "no discard": the card's "you may"; followOptions.noEffectChoices.)
        return [...wornWithSorrowOptions(state).map((o) => (o === 'hand' ? { kind: 'wornDiscard' as const } : { kind: 'wornDiscard' as const, card: o })),
          ...(followOptions.noEffectChoices ? [{ kind: 'wornDiscard' as const, decline: true }] : [])];
      case 'discardCard':
        // Over the hand limit: choose which Event card to discard.
        return [...new Set(state.cards[actor].hand)].map((card) => ({ kind: 'discardCard', card }));
      case 'huntDamage': {
        const fs = state.fellowship;
        // Foul Thing from the Deep: until its forced random casualty is taken, the only
        // choices are that pick and the reductions that come before it (Almanac) — no
        // straight Corruption and no Guide casualty.
        const forced = forcedRandomOwed(state, state.pendingChoice!.data as { damage?: number; forceRandom?: boolean; casualty?: boolean });
        const acts: WotrAction[] = forced ? [{ kind: 'huntDamage', mode: 'random' }] : [{ kind: 'huntDamage', mode: 'corruption' }];
        // ONE casualty per Hunt (p.42: "he must eliminate one Companion" — excess damage
        // "must still be taken as Corruption"). Once one has been spent this Hunt, only
        // the reduction abilities below remain (player report: the prompt kept offering
        // the Guide until three Companions were gone).
        const casualtySpent = !!(state.pendingChoice!.data as { casualty?: boolean } | undefined)?.casualty;
        if (fs.companions.length > 0 && !casualtySpent && !forced) {
          acts.push({ kind: 'huntDamage', mode: 'guide' }, { kind: 'huntDamage', mode: 'random' });
        }
        // Guide damage-reduction abilities (−1 each): separate a Hobbit Guide, or
        // Gollum reveals the Fellowship. The Hobbit "separate −1" is NOT available in
        // The Hobbit Guide's ability works on the Mordor Track too — p.44: "Companions
        // in the Fellowship can never be separated, either as a result of using Action
        // dice or AS THE EFFECT OF SPECIAL ABILITIES or Event cards. Anything that would
        // normally separate a Companion removes him from the game instead." Routing the
        // player to a casualty instead is NOT equivalent: only ONE casualty is allowed
        // per Hunt (p.42) while Guide separations chain, so a player with both Hobbits
        // could reduce by 1 where RAW allows 2 (report: "You can separate the 2 Hobbits
        // in a row and negate 2 damage… even if you kill off a level 2 companion").
        // (Isildur's Bane never reaches this prompt — its damage is straight Corruption,
        // applied in the engine.)
        if (fs.guide === 'meriadoc' || fs.guide === 'peregrin') acts.push({ kind: 'huntDamage', mode: 'reduceSeparate' });
        // Gollum reduces damage by REVEALING the Fellowship — impossible when the
        // drawn tile itself already reveals it (his card: only while it would stay
        // hidden; player report from a Mordor Eye+Reveal tile).
        const tileReveals = !!(state.pendingChoice!.data as { reveal?: boolean } | undefined)?.reveal;
        if (gollumMayReveal(state) && !tileReveals) acts.push({ kind: 'huntDamage', mode: 'reduceReveal' });
        // One option PER on-table reducer — Axe and Bow vs Horn of Gondor is a real
        // choice (their keep-conditions differ; player report).
        for (const card of huntReduceCards(state)) acts.push({ kind: 'huntDamage', mode: 'reduceCard', card });
        return acts;
      }
      case 'musterSecond': {
        const data = state.pendingChoice!.data as { figure: 'regular' | 'leader'; first: string };
        return recruitSecondTargets(state, actor, data.figure, data.first);
      }
      case 'removeExcess': {
        const data = state.pendingChoice!.data as { region: RegionId; boxed?: boolean };
        const r = data.boxed ? state.regions[data.region]!.siegeBox! : state.regions[data.region]!;
        const acts: WotrAction[] = [];
        for (const n of Object.keys(r.units) as Nation[]) {
          if (r.units[n]!.regular > 0) acts.push({ kind: 'removeExcess', nation: n, figure: 'regular' });
          if (r.units[n]!.elite > 0) acts.push({ kind: 'removeExcess', nation: n, figure: 'elite' });
        }
        return acts;
      }
      case 'armyMove2': {
        const data = state.pendingChoice!.data as { src: string; dest: string; stayed?: ForceSnapshot };
        const acts: WotrAction[] = [{ kind: 'armyMove2', done: true }];
        for (const [from, to] of moveTargets(state, actor)) {
          // Only the figures that MOVED (now at data.dest) are barred. The stack left in
          // data.src after a SPLIT is a different Army (RAW p.27) and may move; and so
          // may whatever ALREADY stood in data.dest before the arrivals — the second
          // move from there is a split limited to those figures (validated in dispatch).
          if (from === data.dest) {
            // Only what was already there may go, so the offered action carries that
            // selection (the picker may still narrow it — dispatch allows a subset).
            const sel = data.stayed ? snapshotToSel(state, data.dest as RegionId, actor, data.stayed) : null;
            if (!sel) continue;
            // …and of those, only the Nations that may cross into `to` (p.27): the
            // offer carried the WHOLE remainder, so a not-At-War Dwarven contingent was
            // offered a march into the Woodland Realm that dispatch then refused (soak).
            const allowed = new Set(nationsAllowedInto(state, from, to, actor));
            const units = Object.fromEntries(Object.entries(sel.units ?? {}).filter(([n]) => allowed.has(n as Nation)));
            if (!Object.keys(units).length) continue;
            const narrowed: MoveSel = { ...sel, units };
            if (splitBlockReason(state, from, to, actor, narrowed, false)) continue;
            acts.push({ kind: 'armyMove2', from, to, move: narrowed });
            continue;
          }
          acts.push({ kind: 'armyMove2', from, to });
        }
        return acts;
      }
      case 'charMove2': {
        // Continue the Character-die move: any not-yet-moved eligible figure (board
        // submits arbitrary moveCharacter — validated in dispatch), or stop.
        const moved = state.pendingChoice!.data as CharMoveState;
        const acts: WotrAction[] = [{ kind: 'charMove2', done: true }];
        for (const m of characterMoveOptions(state, actor, 18, moved)) acts.push({ kind: 'moveCharacter', ...m });
        return acts;
      }
      case 'revealMove': {
        // The FP chooses where the figure moves (up to Progress); never ending in "a Free
        // Peoples Stronghold or City controlled by the Free Peoples" (rulebook p.39) —
        // an UNCONQUERED Free Peoples one (Almanac). A Shadow Stronghold the Free Peoples
        // have captured, like Moria, is still a Shadow Stronghold, so the Fellowship may
        // reveal into it (player report 51605i2q17082f2s).
        // Staying put is one of the options: the reveal moves the figure "as described
        // in the previous section" — the declaration's "equal to or less than" the
        // Progress, where the FP "may choose to leave the Ring-bearers figure in its
        // current position" (p.38). Only the forbidden FP City/Stronghold rule applies
        // to the spot it is already on (player report 5n1h4h4b3p2b3b32).
        const fs = state.fellowship;
        const acts: WotrAction[] = [];
        for (const r of [fs.location, ...regionsWithin(fs.location, fs.progress)]) {
          const def = REGIONS[r]!;
          if ((def.settlement === 'City' || def.settlement === 'Stronghold') && !!def.nation
            && sideOfNation(def.nation as Nation) === 'fp' && settlementController(state, r) === 'fp') continue;
          acts.push({ kind: 'revealMove', target: r });
        }
        return acts.length ? acts : [{ kind: 'revealMove', target: fs.location }]; // fallback: reveal in place
      }
      case 'separateMove': {
        // The FP board-clicks where the separated GROUP lands (within range), and may
        // first add more Companions to travel together (RAW p.39).
        const data = state.pendingChoice.data as { companions: string[]; from: RegionId; range: number; solo?: boolean };
        const acts: WotrAction[] = separationDestinations(state, data.from, data.range).map((target) => ({ kind: 'separateMove' as const, target }));
        // `solo` = this placement is Meriadoc/Peregrin's "Take Them Alive!", not a
        // Character-die separation: it puts back the Hobbit who was just taken as a
        // Hunt casualty and nothing else, so no Companion may hitch a ride out.
        if (!data.solo) {
          const grp = new Set(data.companions);
          for (const c of state.fellowship.companions) if (c !== 'gollum' && !grp.has(c)) acts.push({ kind: 'separateMove', companion: c });
        }
        return acts;
      }
      case 'placeGandalf': {
        const { regions } = state.pendingChoice.data as { regions: RegionId[] };
        return regions.map((region) => ({ kind: 'placeGandalf' as const, region }));
      }
      case 'huntPreventDraw':
        return [{ kind: 'huntPreventDraw', prevent: true }, { kind: 'huntPreventDraw', prevent: false }];
      case 'huntRedraw':
        return [{ kind: 'huntRedraw', redraw: true }, { kind: 'huntRedraw', redraw: false }];
      default: return [];
    }
  }
  switch (state.phase) {
    case 'fellowship': {
      const acts: WotrAction[] = [{ kind: 'skipFellowshipPhase' }];
      // Declare the Fellowship in ANY region within Progress region-steps of its
      // last-known position (the figure moves there; the player chooses — not a
      // forced march toward Mordor). The hidden Fellowship sneaks through anywhere,
      // including Shadow-Stronghold regions (Moria, Mordor), so no region is excluded.
      // ...but only ONCE per turn: the phase stays open after declaring (Guide change,
      // enter Mordor), and re-declaring in place healed another Corruption every time
      // (report 4r4z: five declarations at Dale in one phase, Corruption 5 -> 0).
      if (fs.hidden && fs.mordor === null && !state.flags.fellowshipDeclaredThisTurn) {
        // Declaring IN PLACE is always legal — even at Progress 0 — and it's how the
        // Fellowship rests: "If the Fellowship remains in a City or Stronghold for
        // several turns, during the Fellowship phase of each turn it is possible to
        // declare them in that region and heal one Corruption each time" (p.39).
        // (Report: couldn't declare-to-heal at Minas Tirith with Progress 0 — the
        // option was gated on Progress > 0 and never offered the current region.)
        acts.push({ kind: 'declareFellowship', target: fs.location });
        // Gorgoroth, Barad-dûr and Nurn are ordinary regions for the figure — the
        // Mordor Track is not part of Gorgoroth, and the figure can always walk back
        // out to an entrance (player report 6v2x723i4d2d6t12).
        for (const r of regionsWithin(fs.location, fs.progress)) {
          acts.push({ kind: 'declareFellowship', target: r });
        }
      }
      if (fs.mordor === null && MORDOR_ENTRANCES.includes(fs.location)) {
        acts.push({ kind: 'enterMordor' });
      }
      // Change the Guide: offer each Companion tied for the highest Level (besides the current Guide).
      for (const c of eligibleGuides(state)) if (c !== fs.guide) acts.push({ kind: 'changeGuide', companion: c });
      return acts;
    }
    case 'huntAllocation': {
      const { min, max } = huntAllocationBounds(state);
      const acts: WotrAction[] = [];
      for (let d = min; d <= max; d++) acts.push({ kind: 'allocateHunt', dice: d });
      return acts.length ? acts : [{ kind: 'allocateHunt', dice: 0 }];
    }
    case 'actionResolution': {
      const faces = new Set(state.dice[actor]);
      const acts: WotrAction[] = [];
      const hasWill = actor === 'fp' && faces.has('will'); // Will of the West = wildcard
      if (actor === 'fp' && (faces.has('character') || hasWill)) {
        if (fs.hidden) acts.push({ kind: 'moveFellowship' });
        else acts.push({ kind: 'hideFellowship' });
        if (fs.mordor === null) for (const c of fs.companions) acts.push({ kind: 'separateCompanion', companion: c });
      }
      // Strider's Guide ability: a revealed Fellowship can be hidden with ANY die.
      if (actor === 'fp' && !fs.hidden && fs.guide === 'strider' && state.dice.fp.length > 0
        && !acts.some((a) => a.kind === 'hideFellowship')) {
        acts.push({ kind: 'hideFellowship' });
      }
      // Move independent characters (Nazgûl/Minions for SH, separated Companions
      // for FP) — a Character die, both sides.
      if (faces.has('character') || hasWill) {
        for (const m of characterMoveOptions(state, actor)) acts.push({ kind: 'moveCharacter', ...m });
      }
      if (hasWill) for (const u of upgradeOptions(state)) acts.push(u);
      // Drawing an Event card needs an Event (Palantír) or Will die.
      if (faces.has('event') || hasWill) {
        if (state.cards[actor].draw.character.length) acts.push({ kind: 'drawEvent', deck: 'character' });
        if (state.cards[actor].draw.strategy.length) acts.push({ kind: 'drawEvent', deck: 'strategy' });
      }
      // Playing an Event card (rulebook p.21-22): an Event/Will die plays ANY card;
      // otherwise the die must match the icon printed on the card — a Character die
      // plays a Character Event card, an Army die an Army Event card, a Muster die a
      // Muster Event card (the Army/Muster face covers either of those two). Player
      // report 1w592n: the Army-vs-Muster split inside the Strategy decks used to be
      // ignored, so a Muster-icon card was playable with an Army die and vice versa.
      for (const cardId of state.cards[actor].hand) {
        const playable = playFacesFor(cardId).some((f) => faces.has(f))
          // The Mouth of Sauron's Messenger: a Muster die may act as an Army die once
          // a turn, which extends to playing an Army-icon Event card.
          || (actor === 'shadow' && faces.has('muster') && mouthMessengerAvailable(state)
            && playFacesFor(cardId).includes('army'));
        if (playable && canPlayCard(state, cardId, actor)) acts.push({ kind: 'playEvent', cardId });
      }
      // The Ents Awake: FP may play one Character Event without an Action die.
      if (actor === 'fp' && state.flags.fpFreeCharEventThisTurn && !(faces.has('event') || hasWill)) {
        for (const cardId of state.cards.fp.hand) {
          if (EVENT_BY_ID[cardId]?.deck === 'Character' && canPlayCard(state, cardId, 'fp')) acts.push({ kind: 'playEvent', cardId });
        }
      }
      const hasMuster = faces.has('muster') || faces.has('armyMuster') || hasWill;
      const hasArmy = faces.has('army') || faces.has('armyMuster') || hasWill
        || (actor === 'shadow' && faces.has('muster') && mouthMessengerAvailable(state)); // Mouth's Messenger
      if (hasMuster) {
        for (const n of advanceableNations(state, actor)) acts.push({ kind: 'diplomaticAction', nation: n });
        acts.push(...recruitTargets(state, actor));
        if (actor === 'shadow') {
          for (const m of MINION_IDS) {
            // One option PER candidate region — placement is the player's choice
            // (the Witch-king: 'any region with a Shadow Army that includes at
            // least one Sauron unit'; report: he auto-appeared in Angmar).
            if (canBringMinion(state, m)) for (const r of entryRegions(state, m)) acts.push({ kind: 'bringMinion', minion: m, region: r });
          }
          acts.push(...sarumanMusterOptions(state));
        }
      }
      if (hasArmy) {
        for (const [from, to] of moveTargets(state, actor)) acts.push({ kind: 'moveArmy', from, to });
        for (const [from, to] of attackTargets(state, actor)) acts.push({ kind: 'attack', from, to });
      } else if (faces.has('character')) {
        // Character die: move OR attack with one army containing THIS side's own
        // Leader/Nazgûl/Character (not an enemy Companion sharing the region).
        // Saruman can't leave Orthanc, so he satisfies an attack (whose units stay
        // put) but not a move; Isengard Elites are Leaders while he is in play.
        // A SORTIE attacks out of the siege box, so the attacking force is the BOX,
        // not the region — the region holds the besieger. Reading the region here
        // measured the ENEMY's Leaders: legalActions offered a Character-die sortie
        // that applyAction then refused with "No Army die" (its own leaderArmy is
        // sortie-aware), which the soak caught as an illegal-accepted. Mirror the
        // apply path exactly, or the two disagree again.
        const leaderArmy = (from: string, forAttack: boolean) => {
          const src = (forAttack ? sortieForce(state, from, actor) : null) ?? state.regions[from]!;
          return charDieLeaders(state, src, actor, forAttack) > 0;
        };
        for (const [from, to] of moveTargets(state, actor)) if (leaderArmy(from, false)) acts.push({ kind: 'moveArmy', from, to });
        for (const [from, to] of attackTargets(state, actor)) if (leaderArmy(from, true)) acts.push({ kind: 'attack', from, to });
      }
      // Companion political abilities: any Action die advances their Nation.
      if (actor === 'fp' && state.dice.fp.length > 0) acts.push(...companionMusterOptions(state));
      acts.push(...elvenRingOptions(state, actor)); // Elven Rings: change a die's face
      // FP may force-discard a Shadow on-table card that carries an FP discard clause
      // (The Palantír of Orthanc, Denethor's Folly) — RAW card text.
      if (actor === 'fp') {
        for (const cardId of FP_FORCE_DISCARD_CARDS) {
          for (const via of fpForceDiscardMethods(state, cardId)) acts.push({ kind: 'forceDiscardCard', cardId, via });
        }
      }
      // Shadow may force-discard A Power too Great / Tom Bombadil per their printed
      // clause: any one Action die + discard one Strategy AND one Character card from
      // hand (card art verbatim; the OCR'd text had dropped the italic clause —
      // player report: "impossible to get rid of when playing shadow"). One option
      // per distinct Strategy×Character pair so the discards are the player's choice.
      if (actor === 'shadow' && state.dice.shadow.length > 0) {
        for (const cardId of SH_FORCE_DISCARD_CARDS) {
          if (!state.cards.fp.table.includes(cardId)) continue;
          const hand = state.cards.shadow.hand;
          // "one Strategy (Army) Event card and one Character Event card" — the Strategy
          // card must carry the ARMY icon; a Muster-icon Strategy card does not pay
          // (player report 4z4q045w3v532027: Musterings of Long-planned War was accepted).
          const strat = [...new Set(hand.filter((c) => EVENT_BY_ID[c]?.deck === 'Strategy' && EVENT_BY_ID[c]?.playableVia === 'army'))];
          const chars = [...new Set(hand.filter((c) => EVENT_BY_ID[c]?.deck === 'Character'))];
          for (const s of strat) for (const c of chars) {
            acts.push({ kind: 'forceDiscardCard', cardId, via: 'cards', discardStrategy: s, discardCharacter: c });
          }
        }
      }

      for (const f of faces) acts.push({ kind: 'skipDie', face: f });
      if (state.dice[actor].length < state.dice[opp(actor)].length) acts.push({ kind: 'pass' });
      return acts;
    }
    default: return [];
  }
}

function dispatch(state: GameState, action: WotrAction, actor: Side): void {
  const must = currentActor(state);
  if (must !== actor) throw new Error(`Not ${actor}'s turn (actor is ${must ?? 'none'}, phase ${state.phase})`);

  // Snapshot so we can tag this action's log entries with the die it spent (Ira #9).
  const usedBefore = state.usedDice?.[actor]?.length ?? 0;
  // ...and the die a still-open choice is carrying, so a continuation step (an Army
  // die's second move) inherits the badge of the die that paid for the whole action.
  const carriedDie = state.pendingChoice?.owner === actor ? state.pendingChoice.die : undefined;
  // seq-based (not index-based): appendGameLog caps the log, which would shift indices.
  const seqBefore = state.log.length ? state.log[state.log.length - 1]!.seq : 0;

  switch (action.kind) {
    case 'skipFellowshipPhase':
      requirePhase(state, 'fellowship');
      // Mark the phase boundary: a player reported a Hunt "during the Fellowship
      // phase", and neither of us could tell from the log whether the phase was still
      // open at the time (report 540i0x). Now it closes on the record.
      log(state, null, 'fellowship', 'Free Peoples end the Fellowship phase');
      state.phase = 'huntAllocation'; break;
    case 'changeGuide':
      requirePhase(state, 'fellowship');
      if (!setGuide(state, action.companion)) throw new Error('Not an eligible Guide');
      // A new Guide is nominated "at the end of each Fellowship phase" (p.38), so
      // naming one closes the phase — after any declaration or Mordor entry, never
      // before them (player report 6d5b4l4o6b4a630x).
      log(state, null, 'fellowship', 'Free Peoples end the Fellowship phase');
      state.phase = 'huntAllocation'; break;
    case 'declareFellowship': {
      requirePhase(state, 'fellowship');
      if (state.flags.fellowshipDeclaredThisTurn) throw new Error('The Fellowship has already been declared this turn');
      const fromLoc = state.fellowship.location;
      // The route is the player's to trace, and nobody walks through a Shadow
      // Stronghold (or Moria under the Balrog) when a way round is the same length —
      // fellowshipPath picks that way (player report 384n5a5y63480b3g).
      const declPath = fellowshipPath(state, fromLoc, action.target, state.fellowship.progress);
      const stepsBefore = Math.min(state.fellowship.progress, declPath.length);
      const traversed = [fromLoc, ...declPath.slice(0, stepsBefore)];
      declareFellowship(state, action.target);
      // Declaring keeps the Fellowship HIDDEN, so it draws NO Hunt tile — not even when
      // its traced path crosses (or ends in) a Shadow-controlled Stronghold. The
      // "one Hunt tile per Shadow Stronghold on the path" rule fires ONLY when the
      // Fellowship is REVEALED by the Shadow (rulebook p.39: "This drawing of a Hunt
      // tile is done only if the Fellowship is revealed by the Shadow player") — that
      // path lives in the revealMove handler, not here. (Reports: declaring into Minas
      // Morgul must NOT trigger a Hunt.) The Fellowship phase stays OPEN after declaring
      // so the FP may still change the Guide, proceed, or — if the figure now sits at
      // Morannon / Minas Morgul — enter Mordor this same phase (rulebook p.43: enter
      // Mordor "after fully resolving the declaration of the Fellowship's position").
      // Balrog of Moria is a CARD-SPECIFIC exception: its own text draws an extra tile
      // when the Fellowship is "declared or revealed" through Moria.
      if (balrogFires(state, traversed)) {
        state.pendingChoice = { owner: 'shadow', kind: 'balrog', data: { declared: true } };
      }
      break;
    }
    case 'enterMordor':
      requirePhase(state, 'fellowship');
      if (!enterMordor(state)) throw new Error('Cannot enter Mordor from here');
      break; // the phase stays open: the Guide may still be changed at its end (p.38)
    case 'allocateHunt': {
      requirePhase(state, 'huntAllocation');
      const { min, max } = huntAllocationBounds(state);
      if (action.dice < min || action.dice > max) throw new Error(`allocateHunt ${action.dice} out of [${min},${max}]`);
      state.hunt.box = action.dice;
      // Allocation is open information at the table, and saying it out loud settles
      // "were those dice in the box already, or did the Shadow just put them there?"
      // (report wg37yx) — the Hunt Box is emptied every turn in phase 1, so anything
      // in it belongs to THIS turn.
      log(state, null, 'hunt', `Shadow allocates ${action.dice} ${action.dice === 1 ? 'die' : 'dice'} to the Hunt`);
      state.phase = 'actionRoll';
      break;
    }
    case 'moveFellowship':
      requirePhase(state, 'actionResolution');
      if (actor !== 'fp') throw new Error('Only FP moves the Fellowship');
      if (!state.fellowship.hidden) throw new Error('Fellowship is revealed');
      if (!consumePreferred(state, 'fp', ['character', 'will'], action.die)) throw new Error('No Character die');
      moveFellowship(state); passResolutionTurn(state, actor); break;
    case 'hideFellowship': {
      requirePhase(state, 'actionResolution');
      if (actor !== 'fp') throw new Error('Only FP hides the Fellowship');
      // Strider's Guide ability lets any die hide; otherwise a Character/Will die.
      const hideFaces = state.fellowship.guide === 'strider' ? [...new Set(state.dice.fp)] : (['character', 'will'] as DieFace[]);
      const hideFace = consumePreferred(state, 'fp', hideFaces, action.die);
      if (!hideFace) throw new Error('No usable die');
      // Spending anything other than a Character/Will result is Strider's Guide
      // ability — say so in the log, or it reads like a rules break (report 5b303u).
      hideFellowship(state, hideFace !== 'character' && hideFace !== 'will');
      passResolutionTurn(state, actor); break;
    }
    case 'separateCompanion': {
      requirePhase(state, 'actionResolution');
      if (actor !== 'fp') throw new Error('Only FP separates Companions');
      if (state.fellowship.mordor !== null) throw new Error('Companions cannot be separated in Mordor');
      if (!state.fellowship.companions.includes(action.companion)) throw new Error('Cannot separate that Companion');
      // Range is fixed at separation time; remove the Companion, then the player
      // board-clicks the destination (Ira Fay #5) via the separateMove choice.
      const range = separationRange(state, action.companion);
      const from = state.fellowship.location;
      if (!consumePreferred(state, 'fp', ['character', 'will'], action.die)) throw new Error('No Character die');
      beginSeparation(state, action.companion);
      // One Character die may separate one OR MORE Companions together (RAW p.39):
      // the player can add more in the separateMove step before choosing a destination.
      state.pendingChoice = { owner: 'fp', kind: 'separateMove', data: { companions: [action.companion], from, range } };
      break;
    }
    case 'separateMove': {
      requireChoice(state, 'separateMove', 'fp');
      const data = state.pendingChoice!.data as { companions: string[]; from: RegionId; range: number; solo?: boolean };
      // Add another Companion to the travelling group (range grows to Progress + the
      // highest Level in the group). Never on a "Take Them Alive!" placement — that
      // one is the Hunt casualty going back on the board, not a Character-die action.
      if (action.companion && action.target == null) {
        if (data.solo) throw new Error('Only the Hobbit taken alive is placed here');
        if (!state.fellowship.companions.includes(action.companion)) throw new Error('Cannot separate that Companion');
        beginSeparation(state, action.companion);
        const companions = [...data.companions, action.companion];
        const range = Math.max(data.range, separationRange(state, action.companion));
        state.pendingChoice = { owner: 'fp', kind: 'separateMove', data: { companions, from: data.from, range } };
        break;
      }
      const dests = separationDestinations(state, data.from, data.range);
      const dest = dests.includes(action.target!) ? action.target! : data.from;
      placeSeparatedGroup(state, data.companions, dest);
      state.pendingChoice = null;
      // Only a Character-die separation is the FP's own Action. A `solo` placement (Take
      // Them Alive!, a Hobbit Guide's −1) finishes a Hunt inside whoever's Action drew
      // the tile, and that Action already passed the turn — passing again here handed
      // the Shadow a second Action in a row after The Nazgûl Strike! (player report
      // hkxieyqcu456p06l).
      if (!data.solo) passResolutionTurn(state, actor);
      break;
    }
    case 'bringUpgrade': {
      requirePhase(state, 'actionResolution');
      if (actor !== 'fp') throw new Error('Only FP upgrades');
      if (!consumeDie(state, 'fp', 'will')) throw new Error('No Will of the West die');
      // Gandalf the White: if Grey isn't on the map, the player CHOOSES Fangorn or an
      // unconquered Elven Stronghold (card text). Replace-in-place / single option auto-resolves.
      if (action.which === 'gandalf-white') {
        const cands = gandalfWhiteCandidates(state);
        if (cands.length > 1) { state.pendingChoice = { owner: 'fp', kind: 'placeGandalf', data: { regions: cands } }; break; }
      }
      if (!bringUpgrade(state, action.which)) throw new Error('Cannot bring that upgrade');
      passResolutionTurn(state, actor); break;
    }
    case 'placeGandalf': {
      requireChoice(state, 'placeGandalf', 'fp');
      const { regions } = state.pendingChoice!.data as { regions: RegionId[] };
      const dest = regions.includes(action.region) ? action.region : regions[0]!;
      state.pendingChoice = null;
      if (!bringUpgrade(state, 'gandalf-white', dest)) throw new Error('Cannot place Gandalf the White');
      passResolutionTurn(state, actor); break;
    }
    case 'drawEvent':
      requirePhase(state, 'actionResolution');
      if (!consumePreferred(state, actor, ['event', 'will'], action.die)) throw new Error('No Event die');
      // No reason on the line: the log row already carries the die that paid for it
      // (player report 2x490j3u6r2z4w20 — "(Event die)" said it twice).
      drawOne(state, actor, action.deck); passResolutionTurn(state, actor); break;
    case 'playEvent': {
      requirePhase(state, 'actionResolution');
      // Answering the Ents Awake prompt with a card: the prompt is consumed here and
      // the play below runs as the free one (fpFreeCharEventThisTurn is still set).
      if (state.pendingChoice?.kind === 'freeCharEvent') {
        if (actor !== 'fp') throw new Error('Not your choice');
        state.pendingChoice = null;
      }
      const hand = state.cards[actor].hand;
      const idx = hand.indexOf(action.cardId);
      if (idx < 0) throw new Error('Card not in hand');
      const h = getHandler(action.cardId);
      // While following: the followed game's referee played it (this engine's stricter conditions, as Athelas at no
      // Corruption, give way; followOptions.playAsPlayed).
      if (!h || (!followOptions.playAsPlayed && !canPlayCard(state, action.cardId, actor))) throw new Error('Card not playable');
      // The Ents Awake free play: an FP Character Event costs no die (consumes the flag).
      const freePlay = actor === 'fp' && state.flags.fpFreeCharEventThisTurn && EVENT_BY_ID[action.cardId]!.deck === 'Character';
      // Which dice can pay for this card: the die whose icon the card prints
      // (Character / Army / Muster, the Army/Muster face covering the latter two),
      // plus the Event (Palantír) and Will wildcards (rulebook p.21-22). The icon die
      // is preferred so the scarce Event die is saved unless the player picks it.
      const playFaces = playFacesFor(action.cardId);
      let playedWithFace: DieFace | null = null;
      // Mirror of Galadriel converts an unused Character die, so it never pays with the
      // last one — only with a die that leaves a Character die to convert (or any, when
      // the Lórien heal alone is the point). A chosen die outside that set is refused
      // rather than silently swapped (player report 3r1l6z5k6v3s3o23).
      const payFaces = action.cardId === 'fp-char-13' && !freePlay ? mirrorPayFaces(state) : playFaces;
      if (action.die && !freePlay && action.cardId === 'fp-char-13' && !payFaces.includes(action.die)) throw new Error('Mirror of Galadriel needs a Character die left to convert');
      if (freePlay) state.flags.fpFreeCharEventThisTurn = false;
      else if (!(playedWithFace = consumePreferred(state, actor, payFaces, action.die))) {
        // The Mouth of Sauron's Messenger: spend a Muster die as an Army die (once a
        // turn) to play an Army-icon card when no Army die is left.
        if (actor === 'shadow' && playFaces.includes('army') && mouthMessengerAvailable(state) && consumeDie(state, 'shadow', 'muster')) {
          state.flags.mouthMusterUsedThisTurn = true;
          playedWithFace = 'muster';
        } else throw new Error('No usable die to play this card');
      }
      // Gandalf the Grey's Guide draw triggers ONLY when an Event die paid for the
      // card ("After you use an Event Action die result to play an Event card…"). A
      // Will of the West used as an Event result counts; the card's own type die
      // (Character / Army / Muster) and free plays do not.
      const guideDrawsNow = playedWithFace === 'event' || playedWithFace === 'will';
      // Palantír of Orthanc grants a bonus draw — captured BEFORE this play so the
      // card doesn't trigger off its own play.
      // The Palantír of Orthanc: "After you use an EVENT Action die result to play an
      // Event card, draw a card" — the icon die (Army / Muster / Character) paying for
      // a card does not trigger it, nor does a free play (player report 1r3s121k4f42131e:
      // Pits of Mordor played with an Army die drew a Palantír card).
      const palantirWasActive = actor === 'shadow' && playedWithFace === 'event' && palantirActive(state);
      // Name the played card in the log (playing an Event reveals it — public info).
      // The Ents Awake's free Character card says why it cost no die.
      log(state, null, 'event', `${sideDoes(actor, 'play')} ${EVENT_BY_ID[action.cardId]?.name ?? action.cardId}${freePlay ? ' (Gandalf the White)' : ''}`);
      state.log[state.log.length - 1]!.card = action.cardId; // make it hoverable in the log
      hand.splice(idx, 1);
      // Run the immediate part FIRST, then check the remaining targets — so the choice
      // offered matches the post-apply state (an apply may consume the very
      // reinforcements a later choice would draw from, e.g. A New Power is Rising).
      h.apply?.(state, actor);
      // Interactive card: pause for the player's target choice; the card is held
      // (out of hand) until the eventTarget resolves.
      const opts = h.targets ? h.targets(state, actor) : null;
      if (opts && opts.length > 0) {
        const repeat = followOptions.everyNazgul && h.everyNazgul ? Math.max(h.repeat ?? 1, 24) : h.repeat ?? 1;
        state.pendingChoice = { owner: actor, kind: 'eventTarget', data: { card: action.cardId, repeat, left: repeat, applied: [], palantir: palantirWasActive, guideDraw: guideDrawsNow } };
        break;
      }
      const deck = EVENT_BY_ID[action.cardId]!.deck === 'Character' ? 'character' : 'strategy';
      if (h.onTable) state.cards[actor].table.push(action.cardId);
      else state.cards[actor].discard[deck].push(action.cardId);
      passResolutionTurn(state, actor);
      // A card whose target list is empty still has to follow its OTHER instructions —
      // "Recruit … then draw one Strategy Event card" with nothing recruitable is still
      // a draw (Almanac, common points on recruitment cards). `finalize` only ever ran
      // off the eventTarget path, so those riders were silently dropped; it goes last
      // here for the same reason it does there (its own PendingChoice must survive).
      h.finalize?.(state, actor, []);
      // The Palantír / Guide draw waits for the END of the Action (see advance).
      owePostActionDraw(state, actor, palantirWasActive, guideDrawsNow, deck);
      break;
    }
    case 'eventTarget': {
      requireChoice(state, 'eventTarget', actor);
      const targetChoice = state.pendingChoice!;
      const data = targetChoice.data as { card: string; left: number; applied: EventTarget[]; palantir?: boolean; guideDraw?: boolean };
      // A follow-up question the target step itself raises — Dreadful Spells asking the
      // Free Peoples which units absorb its hits. The card's cleanup below clears the
      // pending choice, and that used to erase this question too: the hits were never
      // taken, and the Companions the spell lifts out of a besieged Stronghold (to
      // spare them) were never put back (player report fdx2xl3oo40orw9h, replayed from
      // the uploaded game log: five Companions lost from besieged Moria).
      let raised: typeof state.pendingChoice = null;
      const h = getHandler(data.card);
      if (!h?.applyTarget) throw new Error('Not an interactive card');
      if (!action.done) {
        const target: EventTarget = { movable: action.movable, rearguard: action.rearguard, path: action.path, from: action.from, to: action.to, region: action.region, nation: action.nation, companion: action.companion, ...(action.group ? { group: action.group } : {}), mode: action.mode, figure: action.figure, slot: action.slot, eye: action.eye, face: action.face, count: action.count, move: action.move };
        h.applyTarget(state, actor, target, data.applied);
        if (state.pendingChoice !== targetChoice) raised = state.pendingChoice;
        data.applied.push(target);
        data.left -= 1;
        // Multi-target card with moves left and still-legal targets? Re-prompt (hold the
        // card) — unless an attack just started a battle (the combat driver takes over).
        if (!raised && !state.pendingCombat && data.left > 0 && (h.targets?.(state, actor, data.applied)?.length ?? 0) > 0) break;
        // The raised question comes first, then the card picks up where it stopped:
        // Faramir's Rangers' strike asks the Shadow which units fall, and its Osgiliath
        // recruit still follows (report 29395e6o1y6r4y5e). The casualty resolution
        // restores the queued target prompt.
        if (raised && !state.pendingCombat && data.left > 0 && (h.targets?.(state, actor, data.applied)?.length ?? 0) > 0) {
          (raised.data as { thenChoice?: unknown }).thenChoice = targetChoice;
          state.pendingChoice = raised;
          break;
        }
      }
      state.pendingChoice = null;
      const deck = EVENT_BY_ID[data.card]!.deck === 'Character' ? 'character' : 'strategy';
      state.cards[actor].discard[deck].push(data.card);
      // A card that started a battle (Grond / Uruk-hai) hands off to the combat
      // driver, which resumes the turn itself — don't pass it here.
      if (!state.pendingCombat) passResolutionTurn(state, actor);
      // Post-resolution effect that may itself raise a follow-up choice (e.g. a
      // Fellowship move's Hunt) — run last so its PendingChoice isn't cleared above.
      if (!state.pendingCombat) h.finalize?.(state, actor, data.applied);
      // The Palantír of Orthanc / Gandalf the Grey's Guide draw waits for the END of the
      // Action — after finalize's choices, any Hunt, and every round of a battle the card
      // started (Almanac). Gandalf separated by Gwaihir no longer draws, a Companion who
      // became Guide mid-card does (report joug252d7gwnw3ke), and the Palantír no longer
      // draws before Grond's battle is even fought (report 0l2a1m3v0l1p0t3r).
      owePostActionDraw(state, actor, !!data.palantir, !!data.guideDraw, deck);
      // The raised question is answered first, inside this Action (advance() waits on
      // it); anything the cleanup itself asked (finalize) is queued to follow it.
      if (raised) {
        if (state.pendingChoice) (raised.data as { thenChoice?: unknown }).thenChoice = state.pendingChoice;
        state.pendingChoice = raised;
      }
      break;
    }
    case 'combatKill':
      requireChoice(state, 'combatKill', actor);
      resolveCombatKill(state, action.target);
      break;
    case 'cardRetreat': {
      requireChoice(state, 'cardRetreat', actor);
      const d = state.pendingChoice!.data as { from: RegionId; dests: RegionId[]; thenChoice?: GameState['pendingChoice'] };
      if (!d.dests.includes(action.region)) throw new Error('The Army must retreat into a free region next to it — no enemy Army, and no Settlement the enemy controls.');
      state.pendingChoice = d.thenChoice ?? null;
      deadMenRetreat(state, d.from, action.region);
      break;
    }
    case 'eaglesRefuge': {
      requireChoice(state, 'eaglesRefuge', actor);
      const d = state.pendingChoice!.data as { from: RegionId; refuges: RegionId[]; thenChoice?: GameState['pendingChoice'] };
      if (!d.refuges.includes(action.region)) throw new Error('The surviving Nazgûl must fly to an uncaptured Sauron Stronghold.');
      state.pendingChoice = d.thenChoice ?? null;
      eaglesFlee(state, d.from, action.region);
      break;
    }
    case 'lureChoice':
      requireChoice(state, 'lureChoice', actor); resolveLureChoice(state, action.mode); break; // turn already passed
    case 'stormcrowLoss': {
      requireChoice(state, 'stormcrowLoss', actor); // FP eliminates one Leader or unit of the targeted Nation
      const f = figureForce(state, action.region, 'fp'); // open field, or a besieged garrison's box
      // Logged FIRST, naming the card: the loss is the cause of any capture that follows
      // (player report 6b674j562o2h4d17 — it used to read after the Stronghold fell).
      // "An Elven Regular", as the battle casualties say it — not "an Elves Regular".
      const nn = ({ elves: 'Elven', dwarves: 'Dwarven' } as Record<string, string>)[action.nation] ?? nationName(action.nation);
      // The figure lost is the subject, like every other casualty line (player report 012p4v70195e4c55).
      log(state, null, 'event', action.figure === 'leader'
        ? `A Free Peoples Leader perishes in ${action.region}`
        : `${/^[AEIOU]/.test(nn) ? 'An' : 'A'} ${nn} ${action.figure === 'elite' ? 'Elite' : 'Regular'} perishes in ${action.region}`);
      if (action.figure === 'leader') {
        if (f.leaders > 0) f.leaders -= 1; // FP Leaders are permanently removed (not to reinforcements)
      } else {
        const u = f.units[action.nation];
        if (u && u[action.figure] > 0) { u[action.figure] -= 1; state.reinforcements[action.nation][action.figure] += 1; }
        // A garrison's last unit gone: its Leaders cannot stand alone (p.26), and the
        // Stronghold falls to the besieger (p.32) — the same ending as any card loss.
        if (f !== state.regions[action.region] && forceUnitCount(f) === 0) { f.leaders = 0; garrisonFalls(state, action.region, 'shadow'); }
      }
      // A save from before the end-of-Action draw (advance) may still carry the
      // Palantír draw parked behind this choice.
      state.pendingChoice = (state.pendingChoice!.data as { thenBonusDraw?: boolean }).thenBonusDraw
        ? { owner: 'shadow', kind: 'bonusDraw', data: {} } : null;
      break;
    }
    case 'wornDiscard': {
      requireChoice(state, 'wornDiscard', actor); // Worn with Sorrow and Toil: hand (random) or a tabled card
      if (action.decline) { state.pendingChoice = null; break; } // (only while following: noEffectChoices)
      const pick = action.card ?? 'hand';
      if (!wornWithSorrowOptions(state).includes(pick)) throw new Error('Worn with Sorrow and Toil: that card is not on offer');
      resolveWornWithSorrow(state, pick);
      state.pendingChoice = null; break;
    }
    case 'discardCard': {
      requireChoice(state, 'discardCard', actor); // discard down to the 6-card limit (player's choice)
      const p = state.cards[actor];
      const i = p.hand.indexOf(action.card);
      if (i >= 0) {
        p.hand.splice(i, 1);
        // Hand-limit discards are FACE DOWN (RAW p.20): the identity stays hidden
        // from the opponent; only the deck type is public (the card back).
        (p.discardFaceDown ??= []).push(action.card);
        const deckName = EVENT_BY_ID[action.card]?.deck ?? 'Event';
        // Third person like every other line: once the game ends the whole log is
        // revealed, and "You discard" then read as addressed to the opponent (player
        // report 1kmnp4us7hqcv2so).
        log(state, actor, 'event', `${sideDoes(actor, 'discard')} ${EVENT_BY_ID[action.card]?.name ?? action.card} (over the hand limit)`);
        log(state, null, 'event', `${sideDoes(actor, 'discard')} a ${deckName} card (over the hand limit)`);
      }
      state.pendingChoice = null; break; // advance() re-checks and re-prompts if still over 6
    }
    case 'breakingSep': {
      requireChoice(state, 'breakingSep', actor); // FP separates a chosen Companion to the Fellowship's region
      const data = state.pendingChoice!.data as { left: number; picked?: string[] };
      const dest = state.fellowship.location;
      // On the Mordor Track there is no region to place him in: the Companion is
      // removed from play (p.43), the same as the FP's own separation cards there.
      // Off it, each pick leaves the Fellowship now and the whole party is placed
      // together once the last is chosen, so the log reads as one separation: "Strider,
      // Boromir, Legolas separate from the Fellowship and move to …; Gimli becomes the
      // Guide" (player report 4p396o3y0p4o5z45), not one line per Companion.
      if (state.fellowship.mordor !== null) removeCompanionOnMordorTrack(state, action.companion);
      else if (beginSeparation(state, action.companion)) data.picked = [...(data.picked ?? []), action.companion];
      data.left -= 1;
      if (data.left > 0 && state.fellowship.companions.some((c) => c !== 'gollum')) break; // re-prompt for the next
      if (data.picked?.length) placeSeparatedGroup(state, data.picked, dest);
      // A save from before the end-of-Action draw (advance) may still carry the
      // Palantír draw parked behind this choice.
      state.pendingChoice = (state.pendingChoice!.data as { thenBonusDraw?: boolean }).thenBonusDraw
        ? { owner: 'shadow', kind: 'bonusDraw', data: {} } : null;
      break;
    }
    case 'bonusDraw': {
      requireChoice(state, 'bonusDraw', actor); // Palantír of Orthanc bonus draw (or decline)
      if (action.deck !== 'none') drawOne(state, actor, action.deck, 'Palantír of Orthanc');
      // A save from before the end-of-Action draw (advance) may still carry the
      // Palantír draw parked behind this choice.
      state.pendingChoice = (state.pendingChoice!.data as { thenBonusDraw?: boolean }).thenBonusDraw
        ? { owner: 'shadow', kind: 'bonusDraw', data: {} } : null;
      break;
    }
    case 'freeCharEvent': {
      requireChoice(state, 'freeCharEvent', actor); // declined the Ents Awake free play — it is "immediately" or not at all
      state.flags.fpFreeCharEventThisTurn = false;
      log(state, null, 'event', 'Free Peoples decline to play another Character card (Gandalf the White)');
      state.pendingChoice = null; break;
    }
    case 'guideChoice': {
      requireChoice(state, 'guideChoice', actor);
      if (action.companion !== state.fellowship.guide && !setGuide(state, action.companion)) throw new Error('Not an eligible Guide');
      state.pendingChoice = null; break;
    }
    case 'guideDraw': {
      requireChoice(state, 'guideDraw', actor); // Gandalf the Grey Guide draw (or decline)
      if (action.draw) drawOne(state, 'fp', (state.pendingChoice!.data as { deck: 'character' | 'strategy' }).deck, 'Gandalf the Grey, Guide');
      state.pendingChoice = null; break;
    }
    case 'sorcererDraw': {
      requireChoice(state, 'sorcererDraw', actor); // Witch-king Sorcerer draw (or decline) — combat resumes via advance()
      const d = state.pendingChoice!.data as { deck: 'character' | 'strategy'; then?: GameState['pendingChoice'] };
      if (action.draw) drawOne(state, 'shadow', d.deck, 'the Witch-king, Sorcerer');
      // A battle that ended in round one parks its advance choice behind this draw.
      state.pendingChoice = d.then ?? null; break;
    }
    case 'diplomaticAction': {
      requirePhase(state, 'actionResolution');
      if (sideOfNation(action.nation) !== actor) throw new Error('Not your nation');
      if (actor === 'fp' && threatsAndPromisesActive(state) && !state.nations[action.nation].active) throw new Error('Threats and Promises bars advancing a passive Nation');
      if (!consumePreferred(state, actor, ['muster', 'armyMuster', 'will'], action.die)) throw new Error('No Muster die');
      advancePolitical(state, action.nation, 1); passResolutionTurn(state, actor); break;
    }
    case 'companionMuster': {
      requirePhase(state, 'actionResolution');
      if (actor !== 'fp') throw new Error('Not your ability');
      const pa = COMPANION_POLITICS.find((p) => p.companion === action.companion);
      const r = pa && findCharacterRegion(state, pa.companion);
      if (!pa || !r || !pa.at(r) || settlementController(state, r) !== 'fp') throw new Error('Companion ability condition not met');
      if (!consumePreferred(state, 'fp', [...new Set(state.dice.fp)], action.die)) throw new Error('No Action die');
      advancePolitical(state, pa.nation, 1, { viaCompanion: true, ability: pa.ability }); passResolutionTurn(state, actor); break;
    }
    case 'useElvenRing': {
      requirePhase(state, 'actionResolution');
      if (!ringAvailable(state, actor)) throw new Error('No Elven Ring available');
      if (actor === 'fp' && action.to === 'will') throw new Error('Cannot change a die to Will of the West');
      if (actor === 'shadow' && action.from === 'eye') throw new Error('Cannot change a die already showing an Eye');
      const di = state.dice[actor].indexOf(action.from);
      if (di < 0) throw new Error(`No ${action.from} die to change`);
      state.dice[actor].splice(di, 1);
      if (actor === 'shadow' && action.to === 'eye') state.hunt.box += 1; // straight to the Hunt Box (not an action)
      else state.dice[actor].push(action.to);
      // Flip (FP → Shadow) or discard (SH → used) one Ring, and mark the per-turn use.
      const ri = state.elvenRings.indexOf(actor === 'fp' ? 'fp' : 'shadow');
      if (ri >= 0) state.elvenRings[ri] = actor === 'fp' ? 'shadow' : 'used';
      state.flags[actor === 'fp' ? 'fpUsedElvenRingThisTurn' : 'shadowUsedElvenRingThisTurn'] = true;
      // PUBLIC log — the Ring flip and both dice pools are open information, and the
      // opponent otherwise can't reconstruct the swap (player report: "used an elven
      // ring to change the [E] to... something, but nothing is in the log").
      log(state, null, 'event', `${sideDoes(actor, 'use')} an Elven Ring to change ${aDieFace(action.from)} die to ${actor === 'shadow' && action.to === 'eye' ? 'an Eye (into the Hunt Box)' : `${aDieFace(action.to)} die`}`);
      break; // free action — the player still acts this turn (no turn pass)
    }
    case 'forceDiscardCard': {
      requirePhase(state, 'actionResolution');
      // SHADOW clause (A Power too Great / Tom Bombadil, card text verbatim): any
      // one Action die + discard one Strategy and one Character card from hand.
      if (actor === 'shadow') {
        if (action.via !== 'cards' || !SH_FORCE_DISCARD_CARDS.includes(action.cardId)) throw new Error('That discard method is not available');
        if (!state.cards.fp.table.includes(action.cardId)) throw new Error('Card is not on the table');
        const hand = state.cards.shadow.hand;
        const si = hand.indexOf(action.discardStrategy ?? '');
        const ci2 = hand.indexOf(action.discardCharacter ?? '');
        if (si < 0 || ci2 < 0 || EVENT_BY_ID[action.discardStrategy!]?.deck !== 'Strategy' || EVENT_BY_ID[action.discardStrategy!]?.playableVia !== 'army' || EVENT_BY_ID[action.discardCharacter!]?.deck !== 'Character')
          throw new Error('Must discard one Strategy card with the Army icon and one Character card from hand');
        if (!consumePreferred(state, 'shadow', [...new Set(state.dice.shadow)], action.die)) throw new Error('No Action die');
        // The two hand cards are discarded FACE DOWN (p.22: cards discarded from
        // hand are face down) — the Free Peoples learn that a Strategy and a
        // Character card were paid, not which (player report 3i3v4o2a2w5y3e15).
        hand.splice(hand.indexOf(action.discardStrategy!), 1);
        hand.splice(hand.indexOf(action.discardCharacter!), 1);
        (state.cards.shadow.discardFaceDown ??= []).push(action.discardStrategy!, action.discardCharacter!);
        log(state, 'shadow', 'event', `${sideDoes('shadow', 'discard')} ${EVENT_BY_ID[action.discardStrategy!]?.name ?? action.discardStrategy} and ${EVENT_BY_ID[action.discardCharacter!]?.name ?? action.discardCharacter} (to remove ${EVENT_BY_ID[action.cardId]?.name ?? action.cardId})`);
        // The FP table card goes to the FP discard.
        const ft = state.cards.fp.table;
        ft.splice(ft.indexOf(action.cardId), 1);
        state.cards.fp.discard[EVENT_BY_ID[action.cardId]?.deck === 'Character' ? 'character' : 'strategy'].push(action.cardId);
        log(state, null, 'event', `Shadow removes ${EVENT_BY_ID[action.cardId]?.name ?? action.cardId} by discarding one Army Event card and one Character Event card`);
        passResolutionTurn(state, actor); break;
      }
      if (actor !== 'fp') throw new Error('Only the Free Peoples can force-discard a card');
      if (action.via === 'cards' || !fpForceDiscardMethods(state, action.cardId).includes(action.via)) throw new Error('That discard method is not available');
      // Spend the die (the die IS the action, p.22): a Will die for 'will', else any die.
      if (action.via === 'will') {
        if (!consumeDie(state, 'fp', 'will')) throw new Error('No Will of the West die');
      } else if (!consumePreferred(state, 'fp', [...new Set(state.dice.fp)].filter((f) => f !== 'will'), action.die)) {
        // Not the Will die: that clause is the card's own, and spending a Will here
        // would only buy the same discard dearer (see fpForceDiscardMethods).
        throw new Error('No Action die');
      }
      // 'ring': also spend one Elven Ring (flips FP→Shadow; one Ring per turn, p.21).
      if (action.via === 'ring') {
        const ri = state.elvenRings.indexOf('fp');
        if (ri < 0) throw new Error('No Elven Ring available');
        state.elvenRings[ri] = 'shadow';
        state.flags.fpUsedElvenRingThisTurn = true;
      }
      // Move the card from the Shadow table to its deck's discard pile.
      const t = state.cards.shadow.table;
      const ci = t.indexOf(action.cardId);
      if (ci < 0) throw new Error('Card is not on the table');
      t.splice(ci, 1);
      const deck = EVENT_BY_ID[action.cardId]?.deck === 'Character' ? 'character' : 'strategy';
      state.cards.shadow.discard[deck].push(action.cardId);
      // "Remove" is the log's word for discarding the opponent's card, and the line's
      // die prefix already names the die — only an Elven Ring needs saying (report
      // 614y1i2c4s001c1g).
      log(state, null, 'event', `Free Peoples remove ${EVENT_BY_ID[action.cardId]?.name ?? action.cardId}${action.via === 'ring' ? ' with an Elven Ring' : ''}`);
      passResolutionTurn(state, actor); break;
    }
    case 'sarumanMuster': {
      requirePhase(state, 'actionResolution');
      if (actor !== 'shadow' || !voiceOfSarumanActive(state)) throw new Error('Voice of Saruman not available');
      if (action.mode === 'upgrade' ? !canSarumanUpgrade(state) : !canSarumanRecruit(state)) throw new Error('Voice of Saruman option not available');
      if (!consumePreferred(state, 'shadow', ['muster', 'armyMuster', 'will'], action.die)) throw new Error('No Muster die');
      // The ability announces itself on its own line, like the White Rider (player
      // report 2n372n3f3i4f4a24); the recruits / upgrade follow.
      log(state, null, 'muster', 'The Voice of Saruman echoes from Orthanc');
      if (action.mode === 'upgrade') {
        const n = sarumanUpgradeCount(state); // 2 when both are there, else as many as can be done
        const u = state.regions['orthanc']!.units.isengard!; // ≥1 Regular (checked above)
        u.regular -= n; u.elite += n;
        state.reinforcements.isengard.regular += n; state.reinforcements.isengard.elite -= n;
        log(state, null, 'muster', `Shadow replaces ${n === 1 ? 'an Isengard Regular' : `${n} Isengard Regulars`} in Orthanc with ${n === 1 ? 'an Elite' : 'Elites'}`);
      } else {
        // While following another rules engine's game: the Settlements it recruited in, in its order (followOptions).
        for (const id of followOptions.sarumanRecruitIn ?? isengardSettlements()) {
          if (settlementController(state, id) === 'shadow') recruit(state, 'isengard', id, 1, 0, { ignoreAtWar: true });
        }
      }
      passResolutionTurn(state, actor); break;
    }
    case 'recruitUnit': {
      requirePhase(state, 'actionResolution');
      if (sideOfNation(action.nation) !== actor) throw new Error('Not your nation');
      if (!consumePreferred(state, actor, ['muster', 'armyMuster', 'will'], action.die)) throw new Error('No Muster die');
      if (!placeFigure(state, actor, action.nation, action.region, firstFigure(action))) throw new Error('Illegal recruit');
      // A two-figure muster: the second figure goes to a SEPARATE Settlement (RAW p.26).
      // A second figure only when one CAN be placed: with "no second figure" the only
      // option, the Action simply ends (player report vqsir22ho0c54p7w) — a forced
      // single option, resolved without a prompt.
      if (action.then && recruitSecondTargets(state, actor, action.then, action.region).length > 1) state.pendingChoice = { owner: actor, kind: 'musterSecond', data: { figure: action.then, first: action.region } };
      else passResolutionTurn(state, actor);
      break;
    }
    case 'recruitSecond': {
      requireChoice(state, 'musterSecond', actor);
      const data = state.pendingChoice!.data as { figure: 'regular' | 'leader'; first: RegionId };
      state.pendingChoice = null;
      if (!action.done) {
        if (action.region === data.first) throw new Error('Second figure must go to a different Settlement');
        if (action.nation && sideOfNation(action.nation) !== actor) throw new Error('Not your nation');
        // The second figure's TYPE is the player's choice here (2 Regulars, 2 Leaders,
        // or 1 of each — p.26); `data.figure` is only the default the first pick implied.
        if (!placeFigure(state, actor, action.nation ?? 'sauron', action.region!, action.figure ?? data.figure)) throw new Error('Illegal second recruit');
      }
      passResolutionTurn(state, actor);
      break;
    }
    case 'bringMinion':
      requirePhase(state, 'actionResolution');
      if (actor !== 'shadow') throw new Error('Only Shadow brings Minions');
      if (!consumePreferred(state, actor, ['muster', 'armyMuster', 'will'], action.die)) throw new Error('No Muster die');
      if (!bringMinion(state, action.minion, action.region)) throw new Error('Cannot bring that Minion');
      passResolutionTurn(state, actor); break;
    case 'moveArmy': {
      requirePhase(state, 'actionResolution');
      // An Army die moves any army; a Character die may move ONE army that
      // contains a Leader/Nazgûl/Character (rules-spec §6).
      const src = state.regions[action.from]!;
      // Only the ACTOR's own Leader/Nazgûl/Character makes a Character-die move legal —
      // NOT an enemy Companion who happens to share the region (e.g. one who separated
      // into a Stronghold this Army holds). (FP use Leaders; Shadow use Nazgûl.)
      const leaderArmy = charDieLeaders(state, src, actor, false) > 0; // Saruman can't leave Orthanc, so he never leads a move
      let viaArmyDie = false;
      if (action.die) viaArmyDie = spendNamedArmyDie(state, actor, action.die, leaderArmy);
      else if (consumeArmyDie(state, actor)) viaArmyDie = true;
      else if (leaderArmy && consumeDie(state, actor, 'character')) viaArmyDie = false;
      else throw new Error('No Army die');
      // What already stood in the destination BEFORE this move: those figures never
      // moved, so the Army die's second move may still take them (p.27 — "cannot
      // move the same Army twice" bars the units that just arrived, not the region;
      // player reports 0y2o4e3n3f5r6871 / 3u2u3b4z0s212i0g).
      const stayed = ownForceSnapshot(state, action.to, actor);
      const moved = action.move
        ? moveArmySplit(state, action.from, action.to, actor, action.move, !viaArmyDie)
        : moveArmy(state, action.from, action.to, actor);
      if (!moved) {
        // Say only what actually barred the move: a split names the split rule it broke
        // (player reports 61393i6w1p0f1p6o, 5j5j6p09554n1q5s).
        const reason = action.move
          ? splitBlockReason(state, action.from, action.to, actor, action.move, !viaArmyDie)
          : moveBlockReason(state, action.from, action.to, actor);
        throw new Error(reason ?? 'Illegal move.');
      }
      // An Army die may move a SECOND different army (rulebook p.27); a Character die moves only one.
      // Over-stacking (>10) prompts the player to remove the excess first (p.26).
      afterMove(state, actor, action.to, viaArmyDie ? { kind: 'armyMove2', src: action.from, dest: action.to, stayed } : { kind: 'pass' });
      break;
    }
    case 'armyMove2': {
      requireChoice(state, 'armyMove2', actor);
      const data = state.pendingChoice!.data as { src: RegionId; dest: RegionId; stayed?: ForceSnapshot };
      state.pendingChoice = null;
      if (!action.done) {
        // "Cannot move the same Army twice": the figures that MOVED (now at data.dest)
        // are barred, not the region. A split's remainder at data.src is a different
        // army (RAW p.27) and may move; so may the figures that already stood in
        // data.dest — but only those, so a move out of data.dest must be a split
        // that fits inside what was there before the arrivals.
        if (action.from === data.dest) {
          const st = data.stayed;
          if (!st || st.units <= 0) throw new Error('Cannot move the same Army twice');
          if (!action.move || !selectionWithin(action.move, st)) throw new Error(`Only the figures that were already in ${REGIONS[data.dest]?.name ?? data.dest} before this die's first move may move again — the ones that just arrived cannot.`);
        }
        const ok2 = action.move
          ? moveArmySplit(state, action.from!, action.to!, actor, action.move, false)
          : moveArmy(state, action.from!, action.to!, actor);
        if (!ok2) {
          const reason = action.move
            ? splitBlockReason(state, action.from!, action.to!, actor, action.move, false)
            : moveBlockReason(state, action.from!, action.to!, actor, { moveOnly: true });
          throw new Error(reason ?? 'That second move is not legal (check the stacking limit and the moving nation\'s political status).');
        }
        afterMove(state, actor, action.to!, { kind: 'pass' }); // the 2nd move may also over-stack
      } else {
        passResolutionTurn(state, actor);
      }
      break;
    }
    case 'removeExcess': {
      requireChoice(state, 'removeExcess', actor);
      const data = state.pendingChoice!.data as { region: RegionId; next: MoveNext; boxed?: boolean };
      if (!removeStackUnit(state, data.region, action.nation, action.figure, data.boxed)) throw new Error('No such unit to remove');
      if ((data.boxed ? overStackBox(state, data.region) : overStack(state, data.region)) > 0) break; // still over the limit — keep prompting
      state.pendingChoice = null;
      applyMoveNext(state, actor, data.next);
      break;
    }
    case 'attack': {
      requirePhase(state, 'actionResolution');
      // A SORTIE (p.32) attacks out of the siege box, so the actor's Army is the box
      // rather than the region — the region holds the besieger being attacked.
      const sortieBox = sortieForce(state, action.from, actor);
      if (!sortieBox && armySide(state, action.from) !== actor) throw new Error('No attacking Army');
      if (actor === 'shadow' && shadowBarredFromRegion(state, action.to)) throw new Error('Region protected from Shadow');
      // An Army die attacks any army; a Character die may attack with ONE army that
      // contains a Leader/Nazgûl/Character (rulebook p.28).
      const src = sortieBox ?? state.regions[action.from]!;
      // Same test legalActions used to offer the attack, so the two can't disagree:
      // the actor's OWN Leaders/Characters (Saruman included — the attackers stay put)
      // plus Isengard Elites-as-Leaders while Saruman is in play.
      const leaderArmy = charDieLeaders(state, src, actor, true) > 0;
      const faces = new Set(state.dice[actor]);
      const hasArmyDie = faces.has('army') || faces.has('armyMuster') || (actor === 'fp' && faces.has('will'))
        || (actor === 'shadow' && faces.has('muster') && mouthMessengerAvailable(state));
      const viaCharacterDie = action.die ? action.die === 'character' : (!hasArmyDie && leaderArmy && faces.has('character'));
      const aErr = attackError(state, action.from, actor, action.rearguard, viaCharacterDie);
      if (aErr) throw new Error(aErr);
      if (action.die) spendNamedArmyDie(state, actor, action.die, leaderArmy);
      else if (viaCharacterDie) { if (!consumeDie(state, actor, 'character')) throw new Error('No Army die'); }
      else if (!consumeArmyDie(state, actor)) throw new Error('No Army die');
      startBattle(state, actor, action.from, action.to, { rearguard: action.rearguard }); break; // finishCombat resumes the turn
    }
    // --- interactive combat choices (resolving state.pendingChoice) ---
    case 'setPreference': {
      // Changes nothing on the board and leaves the same player to act.
      state.prefs = { ...state.prefs, alwaysAskCombatCard: { ...state.prefs?.alwaysAskCombatCard, [actor]: !!action.alwaysAskCombatCard } };
      break;
    }
    case 'playCombatCard': {
      requireChoice(state, 'combatCard', actor);
      resolvePlayCombatCard(state, action.cardId);
      // Witch-king "Sorcerer": Shadow plays a Combat card in the first round with the
      // Witch-king in the battle → flag an optional matching-deck Event draw, asked once
      // that round is completely over (see sorcererDue in combat.ts).
      const pc = state.pendingCombat;
      if (actor === 'shadow' && action.cardId && pc && pc.round === 0 && !pc.sorcererAsked) {
        const shR = pc.attacker === 'shadow' ? pc.from : pc.to;
        if (state.regions[shR]!.characters.includes('witch-king')) {
          pc.sorcererDeck = EVENT_BY_ID[action.cardId]!.deck === 'Character' ? 'character' : 'strategy';
        }
      }
      break;
    }
    case 'casualtyStep': {
      const k = state.pendingChoice?.kind;
      if (k !== 'combatCasualties' && k !== 'eventCasualties') throw new Error('No casualty choice pending');
      if (state.pendingChoice!.owner !== actor) throw new Error('Not your casualty choice');
      resolveCasualtyStep(state, action.step, action.nation);
      break;
    }
    case 'chooseCasualties':
      if (state.pendingChoice?.kind === 'valinorCasualties') {
        const { results } = state.pendingChoice.data as { results: { region: RegionId; hits: number }[] };
        for (const r of results) applyCasualties(state, r.region, 'fp', r.hits, action.plan);
        state.pendingChoice = null; break;
      }
      if (state.pendingChoice?.kind === 'eventCasualties') { resolveEventCasualties(state, action.plan); break; }
      requireChoice(state, 'combatCasualties', actor); resolveCasualties(state, action.plan); break;
    case 'combatContinue':
      requireChoice(state, 'combatContinue', actor); resolveContinue(state, action.cont); break;
    case 'combatRetreat':
      requireChoice(state, 'combatRetreat', actor); resolveRetreat(state, action.retreat); break;
    case 'siegeWithdraw':
      requireChoice(state, 'siegeWithdraw', actor); resolveSiegeWithdraw(state, action.withdraw); break;
    case 'siegeExtend':
      requireChoice(state, 'siegeExtend', actor); resolveSiegeExtend(state, action.extend); break;
    case 'besiegerAdvance':
      requireChoice(state, 'besiegerAdvance', actor); resolveBesiegerAdvance(state, action.advance, action.move); break;
    case 'combatCardCost': {
      requireChoice(state, 'combatCardCost', actor);
      resolveCombatCardCost(state, action.amount);
      break; // advance() re-drives the sub-machine, which re-enters the same step
    }
    case 'nazgulStrike':
      requireChoice(state, 'nazgulStrike', actor);
      resolveNazgulStrike(state, action.discard, action.decline === true);
      break;
    case 'advanceChoice': {
      requireChoice(state, 'advanceChoice', actor);
      const to = resolveAdvanceChoice(state, { advance: action.advance, move: action.move });
      if (to) afterMove(state, actor, to, { kind: 'none' }); // stacking check where units landed
      break;
    }
    case 'advanceHoldBack': {
      requireChoice(state, 'advanceHoldBack', actor);
      const back = resolveAdvanceHoldBack(state, action.back ?? null);
      // Figures returning to the origin can push it over the stacking limit (p.26).
      if (back) afterMove(state, actor, back, { kind: 'none' });
      break;
    }
    case 'relieveAdvance': {
      requireChoice(state, 'relieveAdvance', actor);
      const to = resolveRelieveAdvance(state, action.advance, action.move);
      // The freed garrison is back on the field, so the advance can breach the 10-unit
      // limit (p.26). `none`: finishCombat already handed the resolution turn over.
      if (to) afterMove(state, actor, to, { kind: 'none' });
      break;
    }
    case 'heroicDeath':
      requireChoice(state, 'heroicDeath', actor); resolveHeroicDeath(state, action.sacrifice); break;
    case 'wordsOfPower':
      requireChoice(state, 'wordsOfPower', actor); resolveWordsOfPower(state, action.companion); break;
    case 'whiteRider':
      requireChoice(state, 'whiteRider', actor); resolveWhiteRider(state, action.forfeit); break;
    case 'crebain':
      requireChoice(state, 'crebain', actor); resolveCrebain(state, action.use); break; // makes the deferred Hunt roll
    case 'balrog': {
      requireChoice(state, 'balrog', actor);
      // A reveal hands its Shadow Strongholds over to this choice so the card is asked
      // first; they draw once the Balrog is answered (see the revealMove handler).
      const balrogData = state.pendingChoice!.data as { strongholds?: RegionId[]; declared?: boolean };
      const owedStrongholds = balrogData.strongholds ?? [];
      state.pendingChoice = null;
      const i = state.cards.shadow.table.indexOf('sh-char-17');
      if (action.use && i >= 0) {
        state.cards.shadow.table.splice(i, 1);
        state.cards.shadow.discard.character.push('sh-char-17');
        // Say WHOSE doing this is. A player declared in Lórien, took 3 Corruption out
        // of nowhere and reported a Hunt that "shouldn't have happened" — it was the
        // Balrog firing on a path that ran through Moria, and nothing in the log said
        // so (report wg37yx). The card is named here and on the Hunt line itself.
        log(state, null, 'event', 'Shadow discards Balrog of Moria to draw an extra Hunt tile as the Fellowship passes through Moria');
        state.log[state.log.length - 1]!.card = 'sh-char-17';
        // "Ignore any 'Reveal' icon on the drawn tile if the Fellowship has been declared
        // in a Free Peoples City or Stronghold" (card text), captured or not (Almanac).
        extraHunt(state, { source: 'Balrog of Moria', ignoreReveal: !!balrogData.declared && fellowshipInFpCityOrStronghold(state) }); // may set a huntDamage choice for the FP
      }
      drawStrongholdHunts(state, owedStrongholds); // no-op on a declaration (none are owed)
      break; // Hunt Allocation phase was already set
    }
    case 'retreatTo':
      requireChoice(state, 'retreatTo', actor); resolveRetreatTo(state, action.region); break;
    case 'preCombatRetreat':
      requireChoice(state, 'preCombatRetreat', actor); resolvePreCombatRetreat(state, action.region); break;
    case 'moveCharacter': {
      requirePhase(state, 'actionResolution');
      // RAW: one Character die moves ALL eligible characters, each once. The first
      // move spends the die; later moves continue from a `charMove2` PendingChoice
      // (no extra die) until the player is done or nothing eligible remains.
      const cont = state.pendingChoice?.kind === 'charMove2' && state.pendingChoice.owner === actor;
      const prev: CharMoveState = cont ? (state.pendingChoice!.data as CharMoveState) : { chars: [], movedNazgul: {} };
      // Cap a Nazgûl move to the UNMOVED remainder of the stack (a moved Nazgûl can't
      // relay onward); a named figure may only move once this die.
      const avail = action.char === 'nazgul' ? availableNazgul(state, action.from, prev) : 0;
      const group = action.chars && action.chars.length > 1 ? action.chars : null; // Companion GROUP move (p.24)
      if (cont) {
        if (action.char === 'nazgul' ? avail <= 0 : (group ?? [action.char]).some((c) => prev.chars.includes(c)))
          throw new Error('That figure already moved with this Character die');
      } else if (!consumePreferred(state, actor, ['character', 'will'], action.die)) {
        throw new Error('No Character die');
      }
      const moveCount = action.char === 'nazgul' ? Math.min(action.count ?? avail, avail) : undefined;
      if (group) {
        if (!group.includes(action.char) || !moveCompanionGroup(state, actor, action.from, action.to, group)) throw new Error('Illegal Character move');
      } else if (!moveCharacter(state, actor, action.char, action.from, action.to, moveCount)) throw new Error('Illegal Character move');
      const moved: CharMoveState = action.char === 'nazgul'
        ? { chars: prev.chars, movedNazgul: { ...prev.movedNazgul, [action.to]: (prev.movedNazgul[action.to] ?? 0) + (moveCount ?? avail) } }
        : { chars: [...prev.chars, ...(group ?? [action.char])], movedNazgul: prev.movedNazgul };
      // Keep moving the rest of the eligible characters on the same die, or finish.
      if (remainingCharMoves(state, actor, moved)) state.pendingChoice = { owner: actor, kind: 'charMove2', data: moved };
      else { state.pendingChoice = null; passResolutionTurn(state, actor); }
      break;
    }
    case 'charMove2': { // the player declines to move any more characters with this die
      requireChoice(state, 'charMove2', actor);
      state.pendingChoice = null;
      passResolutionTurn(state, actor); break;
    }
    case 'huntDamage':
      requireChoice(state, 'huntDamage', actor);
      if (action.mode === 'reduceSeparate') {
        // The Hobbit Guide leaves the Fellowship (separateCompanion reassigns the
        // Guide); hunt damage drops by 1, then re-prompt / finish. On the Mordor Track
        // the same ability removes him from the game instead of placing him (p.44).
        // Either way a Companion must actually leave, or the −1 would be free.
        const guide = state.fellowship.guide;
        const fsNow = state.fellowship;
        let left: boolean;
        if (fsNow.mordor !== null) left = removeCompanionOnMordorTrack(state, guide);
        else {
          // He separates under the normal rules, and the PLAYER places him: up to
          // Progress + Level from the Fellowship's position, chosen on the board once
          // the Hunt has finished resolving — the same deferred placement Take Them
          // Alive uses. separateCompanion() used to pick the region itself (player
          // report 5b38532p240s6o69: "the move was legal but I had no agency").
          const level = characterDef(guide)?.level;
          const range = fsNow.progress + (typeof level === 'number' ? level : 0);
          left = beginSeparation(state, guide);
          if (left) queueTakenAlive(state, { companion: guide, from: fsNow.location, range });
        }
        if (!left) throw new Error('The Guide cannot use that ability here.');
        reduceHuntDamageBySeparate(state, guide);
      } else {
        resolveHuntDamage(state, action.mode, action.card);
      }
      break;
    case 'revealMove': {
      requireChoice(state, 'revealMove', 'fp');
      const fs = state.fellowship;
      const fromLoc = fs.location;
      const path = fellowshipPath(state, fromLoc, action.target, fs.progress);
      const steps = Math.min(fs.progress, path.length);
      const traversed = [fromLoc, ...path.slice(0, steps)];
      if (steps > 0) fs.location = path[steps - 1]!;
      fs.progress = 0;
      fs.hidden = false;
      state.pendingChoice = null;
      logRevealed(state); // its own line, where the figure ends up (player report 1o362m1a3w0e5658)
      // Revealing through a Shadow Stronghold draws a Hunt tile per such Stronghold on
      // the traced path (rulebook p.39), each drawn once the one before it resolves.
      let strongholds = traversed.filter((r) => heldShadowStronghold(state, r));
      // While following: as many Stronghold tiles as the followed game's chosen path passed (its own route, which this
      // engine does not retrace; followOptions.revealStrongholds).
      const n = followOptions.revealStrongholds;
      if (n != null) {
        strongholds = strongholds.slice(0, n);
        while (strongholds.length < n) strongholds.push(action.target);
      }
      // Balrog of Moria fires on a REVEAL through Moria too, not only on a declaration:
      // "if the Fellowship moves into, out of, or through Moria while being declared or
      // revealed" (card text). Only the declare path offered it, so a Fellowship caught
      // crossing Moria never faced the Balrog (player report 3m4a0q4l643g1s2s).
      // It is asked BEFORE the Stronghold tiles and carries them with it, so the card's
      // one-shot is answered before Moria's own Stronghold tile is drawn.
      if (balrogFires(state, traversed)) state.pendingChoice = { owner: 'shadow', kind: 'balrog', data: { strongholds } };
      else drawStrongholdHunts(state, strongholds);
      break; // checkRingVictory + advance run at dispatch end
    }
    case 'huntPreventDraw':
      requireChoice(state, 'huntPreventDraw', actor); resolveHuntPreventDraw(state, action.prevent); break;
    case 'huntRedraw':
      requireChoice(state, 'huntRedraw', actor); resolveHuntRedraw(state, action.redraw); break;
    case 'skipDie':
      requirePhase(state, 'actionResolution');
      if (!consumeDie(state, actor, action.face)) throw new Error(`No ${action.face} die`);
      // Discarding an unusable die left NO trace, so a turn spent doing it read as the
      // game silently skipping the opponent (player report: "FP has 1 die [E] left; if
      // they were passing, the log should mention it"). Passing is already logged; this
      // is its quieter sibling and needs saying just as much. The dispatch tail stamps
      // the die chip, so the message only has to name the act.
      // "an unusable die" overstated it — a die may be discarded whether or not it has
      // a legal use, and in this game a die almost always HAS one (player report
      // 4x501k6r1s450d64). Say what happened, not why we assume it happened.
      log(state, null, 'pass', `${sideDoes(actor, 'discard')} a die without using it`);
      passResolutionTurn(state, actor); break;
    case 'forfeit': {
      // Submitted by the scheduled sweep for the seat that has left a ranked game idle
      // (dispatch has already checked it is that seat's turn). The game ends at once.
      const who = actor === 'fp' ? 'Free Peoples' : 'Shadow';
      forfeit(state, actor, `${who} forfeit — no move${action.days ? ` in ${action.days} days` : ''}`);
      break;
    }
    case 'pass':
      requirePhase(state, 'actionResolution');
      // Log the pass publicly (player report: "a player passing should be listed in
      // the log") — otherwise a yielded turn leaves no trace and the recap looks empty.
      log(state, null, 'pass', `${sideDoes(actor, 'pass')}`);
      passResolutionTurn(state, actor); break; // yield to opponent (who has more dice)
    default: throw new Error(`Unknown action ${(action as { kind: string }).kind}`);
  }
  // The Action is over once nothing is left to answer: the moving Fellowship's die has
  // now joined the Hunt Box for display too (report 5v48363m643y5c06).
  if (!state.pendingChoice && state.hunt.fpDieEntering) delete state.hunt.fpDieEntering;
  // Tag the entries this action just logged with the die it spent, so the UI (turn
  // summary, log) can show "which die" the player used. The last face appended to
  // usedDice this dispatch is the die consumed; nothing appended = a free/phase action.
  const used = state.usedDice?.[actor] ?? [];
  const spent = used.length > usedBefore ? used[used.length - 1] : carriedDie;
  if (spent) {
    for (const e of state.log) {
      if (e.seq > seqBefore && e.die === undefined) e.die = spent;
    }
    // Carry it onto a choice this action leaves open, so the step that answers that
    // choice — and everything it logs — is tagged with the same die.
    if (state.pendingChoice && state.pendingChoice.die === undefined) state.pendingChoice.die = spent;
  }
  // Tag them with the ACTING player too (die or not — free actions included), so the
  // log can lead each line with who acted (player report: the kind tags alone don't
  // say whose action it was). Who acted is public tabletop information.
  for (const e of state.log) {
    if (e.seq > seqBefore && e.actor === undefined) e.actor = actor;
  }
  enforceStackingLimit(state);
  // Ring victory is checked at the END of a Hunt, never in the middle of one. The
  // step onto the last space of the Mordor Track draws its tile FIRST, and that
  // tile's damage is the Free Peoples player's choice to assign — so the win can't
  // be declared while a Hunt-resolution prompt is still open. Two things went wrong
  // when it was: the damage prompt was stranded behind the game-over screen and
  // never rendered (player report), and — because Corruption 12 is Victory
  // condition 1 and the Ring's destruction only condition 2 (p.44) — a final tile
  // that took the Ring-bearers to 12 should hand the game to the SHADOW, but the FP
  // had already been declared the winner.
  if (!huntResolutionPending(state)) checkRingVictory(state);
  // Nothing left open = the Action is over: a tile Mithril Coat set aside rejoins the
  // Hunt Pool now, not before (card text; player report 2l152j1a1s1d583x).
  if (!state.pendingChoice) returnSetAsideHuntTiles(state);
  advance(state);
}

/** No region may hold more than 10 Army units "at the end of any action" (rulebook
 *  p.26), and the controlling player chooses which excess figures return to
 *  reinforcements. Voluntary Army moves already ask via afterMove, but an Army can be
 *  pushed over the limit involuntarily too — most often by RETREATING into a region
 *  that already holds a friendly Army (p.31), and also by card-driven army moves and
 *  by a lifting siege putting its garrison back on the field. None of those routed
 *  through afterMove, so the over-stacked Army simply survived and went on to attack
 *  at full strength (player report: "sometimes enemy attacks with way more than 10
 *  units"). This end-of-action sweep is the backstop for every such path — including
 *  ones added later — and raises the same removeExcess prompt rather than silently
 *  picking the casualties. It no-ops while another choice is outstanding: that one is
 *  answered first and the sweep runs again on the next dispatch. */
function enforceStackingLimit(state: GameState): void {
  if (state.pendingChoice || state.winner) return;
  for (const id of Object.keys(state.regions) as RegionId[]) {
    // A besieged garrison is capped at 5 (p.31). Only an Event-card recruit can push it
    // over, and the Almanac has the owner trim it: "remove units (from any Nation in
    // that Stronghold), placing them back into reinforcements".
    if (overStackBox(state, id) > 0) {
      const owner = forceSide(state.regions[id]!.siegeBox!);
      if (owner) { state.pendingChoice = { owner, kind: 'removeExcess', data: { region: id, next: { kind: 'none' }, boxed: true } }; return; }
    }
    if (overStack(state, id) === 0) continue;
    const owner = armySide(state, id);
    if (!owner) continue; // units define the owner; no units means nothing to over-stack
    state.pendingChoice = { owner, kind: 'removeExcess', data: { region: id, next: { kind: 'none' } } };
    return; // one region at a time; the next dispatch catches any others
  }
}

function requirePhase(state: GameState, phase: GameState['phase']): void {
  if (state.phase !== phase) throw new Error(`Action requires phase ${phase}, in ${state.phase}`);
}

function requireChoice(state: GameState, kind: string, actor: Side): void {
  if (!state.pendingChoice || state.pendingChoice.kind !== kind) throw new Error(`No pending ${kind} choice`);
  if (state.pendingChoice.owner !== actor) throw new Error('Not your choice');
}

/** Spend the first available die among `faces`; returns the face spent, or null. */
function consumeOneOf(state: GameState, side: Side, faces: DieFace[]): DieFace | null {
  for (const f of faces) if (consumeDie(state, side, f)) return f;
  return null;
}
/** Spend the player's explicitly-chosen die (the die-picker) when it's one of the
 *  usable faces and available; otherwise auto-pick (specific die first). Returns the
 *  face actually spent (truthy), or null if no die was available (falsy). */
function consumePreferred(state: GameState, side: Side, faces: DieFace[], preferred?: DieFace): DieFace | null {
  if (preferred && faces.includes(preferred) && consumeDie(state, side, preferred)) return preferred;
  return consumeOneOf(state, side, faces);
}

/** Will-of-the-West upgrade options currently available (FP). */
function upgradeOptions(state: GameState): WotrAction[] {
  const out: WotrAction[] = [];
  if (canBringAragorn(state)) out.push({ kind: 'bringUpgrade', which: 'aragorn' });
  if (canBringGandalfWhite(state)) out.push({ kind: 'bringUpgrade', which: 'gandalf-white' });
  return out;
}

type Figure = 'regular' | 'elite' | 'leader' | 'nazgul';
/** Which single figure a first-figure recruit action places. */
function firstFigure(a: Extract<WotrAction, { kind: 'recruitUnit' }>): Figure {
  if (a.nazgul) return 'nazgul';
  if (a.leader) return 'leader';
  if (a.elite) return 'elite';
  return 'regular';
}
/** Place one muster figure. For the Shadow a 'leader' figure is a Nazgûl, which
 *  goes into a Sauron Stronghold (rules-spec §6). */
function placeFigure(state: GameState, side: Side, nation: Nation, region: string, figure: Figure): boolean {
  switch (figure) {
    case 'regular': return recruit(state, nation, region, 1, 0);
    case 'elite': return recruit(state, nation, region, 0, 1);
    case 'nazgul': return recruitNazgul(state, region);
    case 'leader': return side === 'shadow' ? recruitNazgul(state, region) : recruit(state, nation, region, 0, 0, { leader: 1 });
  }
}

/** Free, friendly, At-War Settlement regions of `nation` (recruit targets). */
function recruitRegions(state: GameState, side: Side, nation: Nation, cap = Infinity): string[] {
  const out: string[] = [];
  for (const id of Object.keys(state.regions)) {
    const def = REGIONS[id]!;
    if (def.nation !== nation || !def.settlement || def.settlement === 'Fortification') continue; // City/Town/Stronghold only (p.26)
    if (settlementController(state, id) !== side || armySide(state, id) === opp(side)) continue;
    if (state.regions[id]!.besieged) continue; // can't muster into a besieged Stronghold (p.26)
    // A full region stays a target: the stacking limit is checked "at the end of any action
    // (for example, after moving or mustering troops)" (p.26), and enforceStackingLimit then
    // has the owner send the excess back to reinforcements (e.g. an Elite in, a Regular out).
    out.push(id);
    if (out.length >= cap) break;
  }
  return out;
}

/** Recruit options for a Muster die — the first figure of each legal bundle
 *  (rules-spec §6): up to 2 Regulars, up to 2 Leaders/Nazgûl, 1 Regular + 1 Leader,
 *  1 Elite. A `then` marks a two-figure bundle whose second figure is placed in a
 *  SEPARATE Settlement (the 'recruitSecond' choice). Declining the second yields
 *  the lesser single-figure muster. Capped to keep the action list tractable. */
function recruitTargets(state: GameState, side: Side): WotrAction[] {
  const out: WotrAction[] = [];
  const naz = (state.reinforcements.sauron as { nazgul?: number }).nazgul ?? 0;
  for (const nation of Object.keys(state.nations) as Nation[]) {
    if (out.length >= 96) break;
    if (sideOfNation(nation) !== side || !isAtWar(state, nation)) continue;
    const pool = state.reinforcements[nation] as { regular: number; elite: number; leader?: number };
    const fpLead = side === 'fp' ? (pool.leader ?? 0) : 0;
    // Offer EVERY eligible settlement of the Nation (not just the first) so you can
    // choose where to muster — e.g. The Shire vs Bree (Ira Fay #10b).
    for (const id of recruitRegions(state, side, nation)) {
      if (out.length >= 96) break;
      // `then` only marks "a second figure follows" — its TYPE is chosen at the
      // 'recruitSecond' step, so Regular-first covers both 2 Regulars and
      // 1 Regular + 1 Leader (and Leader-first covers 2 Leaders and Leader + Regular).
      if (pool.regular >= 1) out.push({ kind: 'recruitUnit', nation, region: id, regular: 1, elite: 0, then: 'regular' });
      if (pool.elite >= 1) out.push({ kind: 'recruitUnit', nation, region: id, regular: 0, elite: 1 });
      // Shadow's "Leader" is a Nazgûl, mustered separately (below) at Sauron Strongholds.
      // A lone FP Leader may not be mustered into a region with no Free Peoples Army
      // units (p.26) — offering it here while recruit() refuses it would be an
      // offered-then-refused action (player report: "leaders can be recruited in
      // regions without units").
      if (side === 'fp' && fpLead >= 1 && unitCount(state, id) > 0) out.push({ kind: 'recruitUnit', nation, region: id, regular: 0, elite: 0, leader: 1, then: 'leader' });
    }
  }
  // Shadow Nazgûl muster (Sauron Strongholds): up to 2 Nazgûl — offered at EVERY
  // eligible Stronghold, not just the first found (player report: clicking Minas
  // Morgul / Morannon showed no Nazgûl option because only Barad-dûr carried it).
  if (side === 'shadow' && naz > 0) {
    for (const sr of Object.keys(state.regions)) {
      if (canRecruitNazgul(state, sr)) out.push({ kind: 'recruitUnit', nation: 'sauron', region: sr, regular: 0, elite: 0, nazgul: 1, then: 'leader' });
    }
  }
  return out;
}

/** Second-figure placements for a two-figure muster, in a Settlement other than
 *  the first (RAW: separate Settlements). One Muster die yields 2 Regulars,
 *  2 Leaders, or 1 Regular + 1 Leader (p.26) — so whichever figure went down
 *  first, the second may be EITHER type (report: placing a Leader first wrongly
 *  locked the muster into a second Leader). */
function recruitSecondTargets(state: GameState, side: Side, _figure: 'regular' | 'leader', first: string): WotrAction[] {
  const out: WotrAction[] = [{ kind: 'recruitSecond', done: true }];
  for (const figure of ['regular', 'leader'] as const) {
    if (figure === 'leader' && side === 'shadow') {
      // EVERY eligible Sauron Stronghold (other than the first), not just one.
      for (const r of Object.keys(state.regions)) if (r !== first && canRecruitNazgul(state, r)) out.push({ kind: 'recruitSecond', nation: 'sauron', region: r, figure });
      continue;
    }
    for (const nation of Object.keys(state.nations) as Nation[]) {
      if (sideOfNation(nation) !== side || !isAtWar(state, nation)) continue;
      const pool = state.reinforcements[nation] as { regular: number; leader?: number };
      if (figure === 'regular' ? pool.regular < 1 : (pool.leader ?? 0) < 1) continue;
      // Offer EVERY eligible Settlement of the Nation (other than the first), so the
      // second figure has the same placement freedom as the first (report: the 2nd
      // recruit was limited to one spot per Nation).
      // A lone FP Leader needs Free Peoples units in the region (p.26) — the same
      // gate as the first figure, or the second step offers what recruit() refuses.
      for (const r of recruitRegions(state, side, nation, 6)) {
        if (r === first) continue;
        if (figure === 'leader' && side === 'fp' && unitCount(state, r) === 0) continue;
        out.push({ kind: 'recruitSecond', nation, region: r, figure });
      }
      if (out.length >= 48) break;
    }
  }
  return out;
}

// What happens once a move (and any over-stack removal) is fully resolved: either
// offer the Army die's optional second move, or pass the resolution turn.
type MoveNext = { kind: 'armyMove2'; src: RegionId; dest: RegionId; stayed?: ForceSnapshot } | { kind: 'pass' } | { kind: 'none' };

/** After a move lands, prompt to remove any units over the 10-stacking limit
 *  (rulebook p.26) before continuing; otherwise continue immediately. */
function afterMove(state: GameState, actor: Side, to: RegionId, next: MoveNext): void {
  if (overStack(state, to) > 0) {
    state.pendingChoice = { owner: actor, kind: 'removeExcess', data: { region: to, next } };
    return;
  }
  applyMoveNext(state, actor, next);
}

/** The actor's own figures in a region — used to freeze what stood in a move's
 *  destination before the arrivals, so the Army die's second move can be limited to
 *  those (per-figure exhaustion, not per-region). */
type ForceSnapshot = { units: number; byNation: Partial<Record<Nation, { regular: number; elite: number }>>; leaders: number; nazgul: number; characters: string[] };
const FP_NATION_SET = new Set<string>(['dwarves', 'elves', 'gondor', 'north', 'rohan']);
const SHADOW_CHAR_SET = new Set<string>(['witch-king', 'saruman', 'mouth-of-sauron']);
function ownForceSnapshot(state: GameState, id: RegionId, side: Side): ForceSnapshot {
  const r = state.regions[id]!;
  const out: ForceSnapshot = { units: 0, byNation: {}, leaders: side === 'fp' ? r.leaders : 0, nazgul: side === 'shadow' ? r.nazgul : 0, characters: r.characters.filter((c) => (side === 'shadow') === SHADOW_CHAR_SET.has(c)) };
  for (const [n, u] of Object.entries(r.units) as [Nation, { regular: number; elite: number } | undefined][]) {
    if (!u || (FP_NATION_SET.has(n) !== (side === 'fp'))) continue;
    out.byNation[n] = { regular: u.regular, elite: u.elite }; out.units += u.regular + u.elite;
  }
  return out;
}
/** The snapshot as a move SELECTION, clamped to what is actually in the region now
 *  (an over-stack removal between the two moves can have thinned it). Used so the
 *  enumerated second move out of the first move's destination is exactly the legal
 *  one — offering the whole stack there would be an action dispatch then refuses. */
function snapshotToSel(state: GameState, id: RegionId, side: Side, st: ForceSnapshot): MoveSel | null {
  const now = ownForceSnapshot(state, id, side);
  const units: NonNullable<MoveSel['units']> = {};
  let total = 0;
  for (const [n, had] of Object.entries(st.byNation) as [Nation, { regular: number; elite: number }][]) {
    const cur = now.byNation[n]; if (!cur) continue;
    const reg = Math.min(had.regular, cur.regular), eli = Math.min(had.elite, cur.elite);
    if (reg > 0 || eli > 0) { units[n] = { ...(reg > 0 ? { regular: reg } : {}), ...(eli > 0 ? { elite: eli } : {}) }; total += reg + eli; }
  }
  if (total <= 0) return null;
  const sel: MoveSel = { units };
  const leaders = Math.min(st.leaders, now.leaders), nazgul = Math.min(st.nazgul, now.nazgul);
  if (leaders > 0) sel.leaders = leaders;
  if (nazgul > 0) sel.nazgul = nazgul;
  const chars = st.characters.filter((c) => now.characters.includes(c));
  if (chars.length) sel.characters = chars;
  return sel;
}
function selectionWithin(sel: MoveSel, st: ForceSnapshot): boolean {
  for (const [n, u] of Object.entries(sel.units ?? {}) as [Nation, { regular?: number; elite?: number } | undefined][]) {
    const had = st.byNation[n]; if (!u) continue; if (!had) return false;
    if ((u.regular ?? 0) > had.regular || (u.elite ?? 0) > had.elite) return false;
  }
  if ((sel.leaders ?? 0) > st.leaders || (sel.nazgul ?? 0) > st.nazgul) return false;
  return (sel.characters ?? []).every((c: string) => st.characters.includes(c));
}

function applyMoveNext(state: GameState, actor: Side, next: MoveNext): void {
  if (next.kind === 'armyMove2') state.pendingChoice = { owner: actor, kind: 'armyMove2', data: { src: next.src, dest: next.dest, stayed: next.stayed } };
  else if (next.kind === 'none') return; // caller already settled whose turn it is (post-battle advance)
  else passResolutionTurn(state, actor);
}

/** Army-move options: every legal adjacent move for each of the side's stacks (so
 *  the AI can steer direction), capped. */
function moveTargets(state: GameState, side: Side): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const from of Object.keys(state.regions)) {
    if (armySide(state, from) !== side) continue;
    for (const to of REGIONS[from]!.adjacency) {
      // The PERMISSIVE question (p.27, "all or some of the units"): a destination that
      // only the stack's At-War half can reach is still a legal Army move — the move
      // takes exactly the figures allowed across and leaves the rest behind. Asking the
      // strict question here left a mixed Army with no lit destination at all (player
      // report 615m5q0t090g205d). No cap — the UI needs them all.
      if (canMoveSomeArmy(state, from, to, side)) out.push([from, to]); // every legal move, incl. merging onto a friendly army
    }
  }
  return out;
}

function drawOne(state: GameState, side: Side, deck: 'character' | 'strategy', reason?: string): void {
  const p = state.cards[side];
  const top = p.draw[deck].shift();
  if (top) p.hand.push(top);
  logCardDraw(state, side, deck, !!top, reason);
  // Over-limit is resolved by the player's discard choice (engine enforceHandLimit).
}

/** Record the draw an Event-die play owes at the end of its Action: The Palantír of
 *  Orthanc (Shadow, either deck) or Gandalf the Grey's Guide ability (FP, the played
 *  card's deck). `advance` offers it once the Action has fully resolved, re-checking
 *  that the Palantír is still on the table / Gandalf is still Guide. */
function owePostActionDraw(state: GameState, actor: Side, palantir: boolean, guide: boolean, deck: 'character' | 'strategy'): void {
  if (actor === 'shadow' && palantir) state.flags.actionEndDraw = { palantir: true };
  else if (actor === 'fp' && guide) state.flags.actionEndDraw = { guideDeck: deck };
}

/** Search playouts only: apply an action IN PLACE (no clone). On a throw the state is
 *  left half-applied, so a caller must discard it — never use this on a live game. */
export function applyActionInPlace(state: GameState, action: WotrAction, actor: Side): void {
  dispatch(state, action, actor);
}

export const wotrAdapter: GameAdapter<GameState, WotrAction, Side> = {
  schemaVersion: 2,
  applyAction(state, action, actor) {
    const next = clone(state);
    dispatch(next, action, actor);
    if (state.undoRule) trackStep(state, next, action, actor);
    return next;
  },
  tryApplyAction(state, action, actor) {
    try {
      return { state: this.applyAction(state, action, actor), ok: true };
    } catch (e) {
      return { state, ok: false, reason: (e as Error).message };
    }
  },
  legalActions,
  currentActor,
  viewFor: redactStateForViewer,
  result(state) {
    return state.winner ? { winners: [state.winner], reason: state.winReason ?? undefined } : null;
  },
  // v1 → v2: log-format v2. Old log entries lack `seq` (stamp index order) and
  // `secret` (the old semantic was "side set = private to that side").
  migrate(rawState, fromVersion) {
    if (fromVersion >= 2) return rawState as GameState;
    const s = rawState as GameState;
    (s.log ?? []).forEach((e, i) => {
      if (e.seq === undefined) e.seq = i + 1;
      if (e.secret === undefined && e.side != null) e.secret = true;
    });
    return s;
  },
};

/** Run automatic phases so a freshly created game rests at its first decision. */
export function startGame(state: GameState): GameState {
  const s = clone(state);
  advance(s);
  return s;
}
