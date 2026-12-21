// Registered Event-card handlers — a representative subset of mechanically simple
// cards (heal/Corruption, political, recruit, dice). Each cites its card id from
// assets/event-cards.json. Cards not registered here stay unimplemented (not
// offered) until added. Effects modify the standard rules per the card text.
import type { GameState, Side, Nation, RegionId, CharacterId, DieFace } from '../types';
import { FP_NATIONS, SHADOW_NATIONS } from '../types';
import { withRng } from '../rng';
import { register, type EventTarget, type EventHandler } from './registry';
import { recruit, settlementController, armySide, armyForceOf, unitCount, STACKING_LIMIT, captureIfEnemySettlement, freeForMovement, canMoveArmy, forceUnitCount, moveOwnLeaders, characterWithArmy, eventRecruitTarget, liftSiegeIfAbandoned, cardPathBlockReason, quietCardPath, cardMoveReach, ownNationsIn, freeRegion, forceSide, figureForce, fellowshipRegion, activateOnCompanionLand, type MoveSelection, type Force, armySelectionReason, cardAttackFighters, characterInPlay } from '../armies';
import { applyCasualties, startBattle, queueOrApplyEventCasualties, runEventStrikes, hasAtWarUnit, sortieForce, canSortie, attackError, type CasualtyThen, type EventStrike } from '../combat';
import { shadowBarredFromRegion } from '../persistent';
import { extraHunt, resolveHunt, drawHuntTileNumber, challengeOfTheKing, beginReveal } from '../hunt';
import { activateNation, advancePolitical, isAtWar, nationSubject, onArmyAttacked } from '../politics';
import { REGIONS, levelOf, characterSide, sideOfNation, EVENT_BY_ID, characterDef, theNation, nationsArePlural, followOptions } from '../data';
import { moveFellowship, hideFellowship, findCharacterRegion, beginSeparation, placeSeparatedGroup, separationRange, separationDestinations, removeCompanionOnMordorTrack } from '../fellowship';
import { moveCharacter, moveCompanionGroup, characterDestinations, companionGroupDestinations, companionGroupBlockReason, CARD_COMPANION_MOVE_OPTS, type RangeOpts } from '../charMove';
import { log, logCardDraw, notify, sideDoes, sideName, sufferCorruption, shedCorruption, andList } from '../log';

const FACE_LABEL: Record<string, string> = { character: 'a Character', army: 'an Army', muster: 'a Muster', armyMuster: 'an Army/Muster', event: 'an Event', will: 'a Will of the West' };
const COMPANION_SET = new Set(['gandalf-grey', 'strider', 'boromir', 'legolas', 'gimli', 'meriadoc', 'peregrin', 'aragorn', 'gandalf-white']);
/** Roll min(5, count) dice; count hits on `target`+. */
const rollDiceFaces = (state: GameState, count: number, target: number): { hits: number; dice: number[] } =>
  withRng(state, 'eventDice', (rng) => { const dice: number[] = []; for (let i = 0; i < Math.min(5, count); i++) dice.push(rng.rollDie(6)); return { hits: dice.filter((d) => d >= target).length, dice }; });
/** "<card> scores 3 hits on <target> [5 6 5]" — every Event-card roll is logged with
 *  its faces, so a roll that scores nothing still shows what came up (player report
 *  1v3t0v4f3i0q484r). */
const rollLine = (subject: string, r: { hits: number; dice: number[] }, target: string): string =>
  `${subject} ${r.hits} hit${r.hits === 1 ? '' : 's'} on ${target} [${r.dice.join(' ')}]`;
/** The roll's popup, as Athelas and Candles of Corpses have always shown — every card
 *  that rolls dice at an Army shows both players the faces and what they did (player
 *  reports 070f5x2t003i394j, 3d5q0g6q6r460b5z). */
const rollNotice = (state: GameState, card: string, r: { hits: number; dice: number[] }, need: number, target: string): void =>
  notify(state, `Rolled [${r.dice.join(' ')}], hitting on ${need}+: ${r.hits === 0 ? 'no hits' : `${r.hits} hit${r.hits === 1 ? '' : 's'}`} on ${target}.`, card);
const rName = (id: string): string => REGIONS[id]?.name ?? id;
/** [FP-army region, Shadow-Nazgûl region] pairs that are the same or adjacent.
 *  A BESIEGED Army — either side's — is still in its region (p.31), so both ends
 *  read the region's Force for that side rather than the open field: a Gondor
 *  garrison boxed in Minas Tirith is "a Free Peoples Army in the region", and
 *  Nazgûl boxed inside a besieged Shadow Stronghold still count as present
 *  (Almanac, "Dreadful Spells" C 19). */
/** `includeWk`: the FAQ rules the Witch-king IS a Nazgûl for every event-card
 *  reference unless the card says "Minion" — so Dreadful Spells counts (and is
 *  enabled by) him. The Eagles are Coming! keeps the figure-only count for now:
 *  extending it would let the Eagles ELIMINATE the Witch-king, a materially
 *  bigger ruling recorded as a residual in the spec rather than changed unverified. */
function fpArmyNearNazgul(state: GameState, includeWk = false): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const fp of Object.keys(state.regions)) {
    if (!armyForceOf(state, fp, 'fp')) continue;
    for (const sh of [fp, ...REGIONS[fp]!.adjacency]) {
      if (!state.regions[sh]) continue;
      const f = armyForceOf(state, sh, 'shadow');
      if (f && (f.nazgul > 0 || (includeWk && f.characters.includes('witch-king')))) out.push([fp, sh]);
    }
  }
  return out;
}
/** The Free Peoples Force at `fp` (open field or boxed garrison) if a Companion
 *  stands with it — The Eagles are Coming!'s precondition. */
const eaglesArmy = (state: GameState, fp: string) => {
  const f = armyForceOf(state, fp, 'fp');
  return f && f.characters.some((c) => COMPANION_SET.has(c)) ? f : null;
};
function eliminateNazgul(state: GameState, region: string, n: number): void {
  const f = armyForceOf(state, region, 'shadow') ?? state.regions[region]!;
  const k = Math.min(n, f.nazgul);
  f.nazgul -= k; state.reinforcements.sauron.nazgul = (state.reinforcements.sauron.nazgul ?? 0) + k;
}
// The five Sauron Strongholds (for Nazgûl relocation effects).
const SAURON_STRONGHOLDS = Object.keys(REGIONS).filter((id) => REGIONS[id]!.nation === 'sauron' && REGIONS[id]!.settlement === 'Stronghold');
const MINIONS = ['witch-king', 'saruman', 'mouth-of-sauron'];
const allAtWar = (state: GameState, nations: Nation[]): boolean => nations.every((n) => state.nations[n].step === 0);
const isFpNation = (n: string): boolean => (FP_NATIONS as string[]).includes(n);
/** Draw one card from a deck into `side`'s hand (hand max 6). */
function drawCard(state: GameState, side: Side, deck: 'character' | 'strategy'): void {
  const p = state.cards[side]; const top = p.draw[deck].shift();
  if (top) p.hand.push(top);
  // No reason on the line: the card that ordered the draw is named on the line above.
  // The placeholder used to print verbatim — "Free Peoples draw a Strategy Event card
  // (card text)" (player report 2r3b6i6s1h2b4w0v).
  logCardDraw(state, side, deck, !!top);
  // Over-limit is resolved by the player's discard choice (engine enforceHandLimit).
}
/** Is there a Free Peoples Strategy card left to draw? A card whose draw is its only
 *  live clause needs one — an empty deck is not reshuffled (p.22), so the draw does
 *  nothing (player report 4p541q1s710v204k). */
const fpStrategyLeft = (state: GameState): boolean => state.cards.fp.draw.strategy.length > 0;
/** Region-step distance (BFS), or Infinity. */
function regionDist(from: string, to: string): number {
  if (from === to) return 0;
  const seen = new Set([from]); let layer = [from], d = 0;
  while (layer.length) { d++; const next: string[] = [];
    for (const r of layer) for (const a of REGIONS[r]?.adjacency ?? []) { if (a === to) return d; if (!seen.has(a)) { seen.add(a); next.push(a); } }
    layer = next; }
  return Infinity;
}
export type CardMoveSel = { units?: Partial<Record<Nation, { regular?: number; elite?: number }>>; leaders?: number; nazgul?: number; characters?: string[] };
/** The clamped figure counts a card-move selection actually takes out of `from`.
 *  Shared by the validator and the mover so the picker's answer and the engine's are
 *  the same arithmetic. */
function clampCardSel(state: GameState, from: string, side: Side, sel: CardMoveSel): { take: Array<[Nation, number, number]>; moved: number; chars: string[] } {
  const src = figureForce(state, from as RegionId, side); // the boxed garrison when `side` is the one under siege here
  const take: Array<[Nation, number, number]> = [];
  let moved = 0;
  for (const [n, u] of Object.entries(sel.units ?? {}) as [Nation, { regular?: number; elite?: number }][]) {
    if (sideOfNation(n) !== side) continue;
    const have = src.units[n]; if (!have) continue;
    const mr = Math.max(0, Math.min(u.regular ?? 0, have.regular));
    const me = Math.max(0, Math.min(u.elite ?? 0, have.elite));
    if (mr + me > 0) { take.push([n, mr, me]); moved += mr + me; }
  }
  const chars = (sel.characters ?? []).filter((c) => src.characters.includes(c) && characterSide(c) === side && c !== 'saruman');
  return { take, moved, chars };
}
/** Why this card-move split cannot be made, or null. A card move splits under the same
 *  composition rules as any other Army move (p.27-28): at least one unit goes, and Free
 *  Peoples Leaders are never left standing in a region with no combat units. The engine
 *  used to answer an impossible selection by quietly moving the WHOLE Army instead, and
 *  to drag the Leaders along regardless of the tick-boxes — so the player's selection
 *  was silently overruled with no message at all (player report 2w0k3j4k1q026q3r).
 *  Exported so the picker can say it BEFORE the click, exactly as it does for a
 *  die-driven move (splitBlockReason). */
export function cardSplitBlockReason(state: GameState, from: string, side: Side, sel: CardMoveSel): string | null {
  const src = figureForce(state, from as RegionId, side);
  // A card move clamps an over-generous selection to what is there (the picker may
  // carry a stale count), then the shared rules judge the goers. No `to`: the route is
  // checked step by step (cardPathBlockReason), destination included.
  const { take, chars } = clampCardSel(state, from, side, sel);
  const units: NonNullable<MoveSelection['units']> = {};
  for (const [n, mr, me] of take) units[n] = { regular: mr, elite: me };
  return armySelectionReason(state, { kind: 'move', side, force: src }, {
    units,
    leaders: side === 'fp' ? Math.max(0, Math.min(sel.leaders ?? 0, src.leaders)) : 0,
    nazgul: side === 'shadow' ? Math.max(0, Math.min(sel.nazgul ?? 0, src.nazgul)) : 0,
    characters: chars,
  });
}
/** Move an Army (units + Leaders + Nazgûl + characters) from→to, capturing for
 *  `side` (default Shadow). With `sel`, only the selected figures move — p.28,
 *  "Using an Event Card to Move Armies": "it is possible to split the Army before
 *  moving" (deviation D15, now closed). The selection is sanitized against the
 *  region (clamped to available own-side figures) and then checked against the split
 *  rules — an impossible selection is refused, not quietly widened to the whole Army
 *  (cardSplitBlockReason). */
function moveAllUnits(state: GameState, from: string, to: string, side: Side = 'shadow', sel?: CardMoveSel, path?: readonly RegionId[], maxSteps?: number, direct = false): CardMoveSel {
  // The figures that leave are the ones THIS side has in `from` — the boxed garrison
  // when it is the one under siege there, the open field otherwise. Paths of the Woses
  // marches out of "a Stronghold under siege" by name, and reading the region instead
  // of the box found no Army at all (player report 36323l0a702k6m17).
  const src = figureForce(state, from as RegionId, side), dst = state.regions[to]!;
  // THE ROUTE MATTERS. A card move "through more than one region" enters each region
  // on the way, and entering an enemy Settlement free of enemy units captures it —
  // which wakes its Nation (p.27, p.32). A route through Dale takes Dale and rouses
  // the North; one through the Old Forest Road does neither (player report
  // 384n5a5y63480b3g). The move used to jump straight from origin to destination, so
  // nothing en route ever happened.
  //
  // `path` is the route the player traced (validated here — an illegal one is
  // refused rather than quietly straightened). With none given, the QUIET route is
  // taken: the way round that captures nothing, so no Nation is ever woken by a
  // choice nobody made. Only a journey with no alternative captures on the way.
  //
  // `direct` marks the cards that do not travel at all. Paths of the Woses moves an
  // Army "DIRECTLY to Minas Tirith"; Corsairs of Umbar moves one "from Umbar TO a
  // Gondor coastal region"; Rage of the Dunlendings moves units "TO this region";
  // Dead Men of Dunharrow moves Companions "to Erech, Lamedon or Pelargir". None of
  // them names a range or a traversal clause, so there is no route: the Army leaves
  // one region and arrives in the other, and nothing in between is entered, captured
  // or roused. Inventing a route for them both woke Nations nobody marched through
  // and made the UI demand a walkable path to a destination the card reaches by
  // fiat (player report 1u1f45154m472g67). The restrictions that DO still bind such a
  // move are the ones at its two ends, and each card's own enumerator states them.
  // Only Nations with units actually travelling: a units map can carry a zero entry
  // (a Nation whose last unit fell here), and counting it barred routes for a Nation
  // that is not even moving — the offer (ownNationsIn) skips it, so the move was
  // offered and then refused (soak: Through a Day and a Night, Dale → Southern
  // Mirkwood, with an empty North entry in Dale).
  const travelling = (sel?.units ?? src.units) as Partial<Record<Nation, { regular?: number; elite?: number }>>;
  const movingNations = (Object.keys(travelling) as Nation[]).filter((n) => sideOfNation(n) === side && ((travelling[n]?.regular ?? 0) + (travelling[n]?.elite ?? 0)) > 0);
  const route = direct ? [to as RegionId]
    : path?.length ? [...path]
    : quietCardPath(state, from as RegionId, to as RegionId, side, movingNations, regionDist(from, to) + 2);
  if (!direct && path?.length) {
    const bad = cardPathBlockReason(state, from as RegionId, route, side, movingNations, maxSteps);
    if (bad) throw new Error(bad);
    if (route[route.length - 1] !== to) throw new Error('That route does not end where the move does.');
  }
  // A RANGED card move with no route at all is not a move the card can make. The
  // quiet-route search comes back empty when every way round is walled off, and the
  // move used to go through anyway — the Army simply appeared at the far end, which is
  // how a Free Peoples Army crossed a Shadow Army to reach Moria (player report
  // y1hvvsejg6wgibm0). The enumerators no longer offer such a pair; refuse it here too,
  // so a hand-built action cannot walk through an Army either.
  if (!direct && maxSteps !== undefined && !route.length) {
    throw new Error(`There is no route from ${REGIONS[from]?.name ?? from} to ${REGIONS[to]?.name ?? to} that this card can take — every way round is held by an enemy Army.`);
  }
  // Every card-driven Army move logs in the die-move format, here at the one seam they
  // all go through, before anything it captures or rouses on the way: "Shadow Army
  // moves A → B", with the unit count when only part of the Army goes. Each card used
  // to write its own "<card>: A → B (split)" line (player reports 0r3b1z3b5l4w1i4k,
  // 236b25494w2z3s68, 1e36350n6l21072d, 5w6i3n6s2u5g654l, 6u180a1q4h6r1z0e); the card
  // itself is already named by the play line above it.
  if (sel) {
    const bad = cardSplitBlockReason(state, from, side, sel);
    if (bad) throw new Error(bad);
    const n = clampCardSel(state, from, side, sel).moved;
    log(state, null, 'army', `${sideName(side)} Army moves ${from} → ${to} (${n} unit${n === 1 ? '' : 's'})`);
  } else log(state, null, 'army', `${sideName(side)} Army moves ${from} → ${to}`);
  // Everything entered BEFORE the destination is passed through: it is captured (and
  // its Nation roused) but the Army does not stop, so no stacking check applies.
  for (const r of route.slice(0, -1)) {
    if (settlementController(state, r) !== side) {
      captureIfEnemySettlement(state, r, side);
      if (settlementController(state, r) === side) log(state, null, 'army', `${REGIONS[r]?.name ?? r} is taken in passing`);
    }
  }
  // A ROUND TRIP (Through a Day and a Night, out and back) ends where it began: its
  // captures on the way have happened above, and no figure changes region. Moving a
  // region "into itself" would add the units to the same stack and then delete them.
  if (from === to) {
    const { take, chars } = clampCardSel(state, from, side, sel ?? { units: Object.fromEntries((Object.keys(src.units) as Nation[]).filter((n) => sideOfNation(n) === side).map((n) => [n, { regular: src.units[n]!.regular, elite: src.units[n]!.elite }])), characters: src.characters });
    log(state, null, 'army', `${side === 'fp' ? 'Free Peoples' : 'Shadow'} Army goes out and back to ${REGIONS[from]?.name ?? from}`);
    return { units: Object.fromEntries(take.map(([n, mr, me]) => [n, { regular: mr, elite: me }])), leaders: 0, nazgul: 0, characters: chars };
  }
  if (sel) {
    const { take, chars } = clampCardSel(state, from, side, sel);
    const goers: CardMoveSel = { units: Object.fromEntries(take.map(([n, mr, me]) => [n, { regular: mr, elite: me }])),
      leaders: side === 'fp' ? Math.max(0, Math.min(sel.leaders ?? 0, src.leaders)) : 0,
      nazgul: side === 'shadow' ? Math.max(0, Math.min(sel.nazgul ?? 0, src.nazgul)) : 0, characters: chars };
    moveSelectedUnits(state, from, to, side, sel); liftSiegeIfAbandoned(state, from);
    return goers;
  }
  // The whole Army goes: record it before it leaves (see cardMovable).
  const whole: CardMoveSel = {
    units: Object.fromEntries((Object.keys(src.units) as Nation[]).filter((n) => sideOfNation(n) === side).map((n) => [n, { regular: src.units[n]!.regular, elite: src.units[n]!.elite }])),
    leaders: side === 'fp' ? src.leaders : 0, nazgul: side === 'shadow' ? src.nazgul : 0,
    characters: src.characters.filter((c) => characterSide(c) === side && c !== 'saruman'),
  };
  // Only `side`'s Nations travel — if enemy units ever share the region (an illegal
  // state a card bug once produced), a card-driven move must not kidnap them (report:
  // "Gondor has stolen my Southron Army").
  for (const n of Object.keys(src.units) as Nation[]) {
    if (sideOfNation(n) !== side) continue;
    const u = src.units[n]!; const d = dst.units[n] ?? { regular: 0, elite: 0 };
    d.regular += u.regular; d.elite += u.elite; dst.units[n] = d;
    delete src.units[n];
  }
  // Only this side's Characters move with its Army; an enemy Character sharing the
  // region stays behind. Saruman never leaves Orthanc (character card) — a card-
  // driven army move (Shadows Gather etc.) previously carried him out (report).
  const movingChars = src.characters.filter((c) => characterSide(c) === side && c !== 'saruman');
  moveOwnLeaders(side, src, dst); dst.characters.push(...movingChars);
  src.characters = src.characters.filter((c) => !movingChars.includes(c));
  for (const c of movingChars) if (state.characters.inPlay[c]) state.characters.inPlay[c] = to; // keep the roster index honest
  captureIfEnemySettlement(state, to, side);
  activateOnCompanionLand(state, side, movingChars, to); // a Companion moving with the Army ends his movement here
  // A card-driven move may empty a BESIEGER's field (Shadows Gather / The Shadow
  // Lengthens can now start from a besieging Army). The siege ends the moment the
  // besieger leaves (p.51), exactly as it does after a plain Army move.
  liftSiegeIfAbandoned(state, from);
  return whole;
}
/** The split half of moveAllUnits: apply a sanitized subset selection. Mirrors
 *  moveArmySplit's apply rules minus adjacency (card moves may cross several
 *  regions): own-side Nations only, own Leader pool only, own Characters only
 *  (never Saruman), and FP Leaders are never stranded unitless. */
function moveSelectedUnits(state: GameState, from: string, to: string, side: Side, sel: CardMoveSel): void {
  const src = figureForce(state, from as RegionId, side), dst = state.regions[to]!;
  // The split rules are a refusal, not a silent correction: an empty selection used to
  // move the whole Army and a stranded-Leader selection used to drag the Leaders along
  // anyway, both without a word to the player (report 2w0k3j4k1q026q3r). The picker
  // asks the same question before the click, so a refusal here means a hand-built
  // action, not a click the player could have made.
  const bad = cardSplitBlockReason(state, from, side, sel);
  if (bad) throw new Error(bad);
  const { take, chars: movingChars } = clampCardSel(state, from, side, sel);
  for (const [n, mr, me] of take) {
    const have = src.units[n]!; const d = dst.units[n] ?? { regular: 0, elite: 0 };
    have.regular -= mr; have.elite -= me; d.regular += mr; d.elite += me; dst.units[n] = d;
    if (have.regular === 0 && have.elite === 0) delete src.units[n];
  }
  if (side === 'fp') {
    // A selection that would strand Leaders was refused above, so the tick-boxes are
    // taken at their word here.
    const ml = Math.max(0, Math.min(sel.leaders ?? 0, src.leaders));
    src.leaders -= ml; dst.leaders += ml;
  } else {
    const mn = Math.max(0, Math.min(sel.nazgul ?? 0, src.nazgul));
    src.nazgul -= mn; dst.nazgul += mn;
  }
  dst.characters.push(...movingChars);
  src.characters = src.characters.filter((c) => !movingChars.includes(c));
  for (const c of movingChars) if (state.characters.inPlay[c]) state.characters.inPlay[c] = to;
  captureIfEnemySettlement(state, to, side);
  activateOnCompanionLand(state, side, movingChars, to);
}
/** Force-place units into a region (a card that recruits in a NAMED region,
 *  bypassing the settlement/control checks recruit() applies). Capped by
 *  reinforcements only. Under a siege the figures join the stack that belongs to the
 *  recruiting side — the boxed garrison or the besieger in the open field — per
 *  eventRecruitTarget.
 *
 *  NOT by the stacking limit: a card recruits in full and the excess comes off
 *  afterwards, the owner choosing which (p.26: "if, at the end of any action … more
 *  than 10 units are in the same region, the excess units must be removed … by the
 *  controlling player"; Almanac, Points common to all Free Peoples recruitment cards:
 *  "first, fully perform the recruitment … and then remove units (from any Nation in
 *  that Stronghold) … to meet the stacking limit of 5"). The adapter's end-of-action
 *  sweep raises that removeExcess prompt. Capping here instead cost the player the
 *  Regular-for-Elite swap the rule allows (reports 4v3e2q1x564f0c3c, 9lksjgviw4ui2d3z). */
// Every placement logs what actually landed, in the public Muster format, here at the
// one seam all card recruits go through: Many Kings, Pits of Mordor, Musterings of
// Long-planned War, Orcs Multiplying Again, House of the Stewards … recruited in
// silence because each card was left to log for itself (player reports
// 5w212u3f3z2h5z2q, 1q1l0052184n2w0v, 0b6k4s40345o5t3u, 18696p1a3o082d1j,
// 535f44733o564r5v).
const logCardRecruit = (state: GameState, nation: Nation, region: string, reg: number, el: number, lead: number): void => {
  if (reg + el + lead <= 0) return;
  log(state, null, 'muster', `${sideDoes(sideOfNation(nation), 'muster')} ${reg}R/${el}E${lead ? `/${lead}L` : ''} ${nation} in ${region}`);
};
function placeUnits(state: GameState, nation: Nation, region: string, regular: number, elite: number, quiet = false): number {
  const pool = state.reinforcements[nation];
  const dest = eventRecruitTarget(state, region, sideOfNation(nation));
  // An empty Settlement the enemy has captured has no enemy Army in it, so the seam above
  // lets it through; the Almanac forbids it by name: "never permitted ... to recruit into a
  // captured Shadow Settlement (e.g., see Monsters Roused)" (player report l2qbeep3olo04yjh).
  if (!dest || !recruitable(state, sideOfNation(nation), region)) return 0;
  const reg = Math.max(0, Math.min(regular, pool.regular));
  const el = Math.max(0, Math.min(elite, pool.elite));
  if (reg + el === 0) return 0;
  pool.regular -= reg; pool.elite -= el;
  const u = dest.force.units[nation] ?? { regular: 0, elite: 0 };
  u.regular += reg; u.elite += el; dest.force.units[nation] = u;
  if (!quiet) logCardRecruit(state, nation, region, reg, el, 0);
  return reg + el;
}

// Force-place units + a Leader into a NAMED region for an event recruit (bypasses the
// At-War gate; capped by reinforcements + stacking). Leaders only go where the units do.
function placeForce(state: GameState, nation: Nation, region: string, opts: { regular?: number; elite?: number; leader?: number }): void {
  const pool = state.reinforcements[nation] as { regular: number; elite: number; leader?: number };
  const r0 = pool.regular, e0 = pool.elite;
  placeUnits(state, nation, region, opts.regular ?? 0, opts.elite ?? 0, true);
  const lead = opts.leader ?? 0;
  let k = 0;
  if (lead > 0) {
    const dest = recruitable(state, sideOfNation(nation), region) ? eventRecruitTarget(state, region, sideOfNation(nation)) : null;
    k = dest ? Math.min(lead, pool.leader ?? 0) : 0;
    if (dest && k > 0) { dest.force.leaders += k; pool.leader = (pool.leader ?? 0) - k; }
  }
  logCardRecruit(state, nation, region, r0 - pool.regular, e0 - pool.elite, Math.max(0, k));
}
/** A region containing a true Settlement — Town, City, or Stronghold. A
 *  Fortification (Osgiliath, Fords of Isen) is NOT a Settlement (rulebook p.10),
 *  so card text reading "…containing a Settlement" must exclude it (player report:
 *  Éomer's reinforcements were placed at the Fords of Isen). */
const isSettlementRegion = (region: string): boolean => {
  const s = REGIONS[region]?.settlement;
  return !!s && s !== 'Fortification';
};
/** A region an event may recruit into: not controlled or occupied by the enemy — except
 *  at a besieged Stronghold, which rulebook p.28 explicitly opens to Event-card
 *  recruits for BOTH the boxed garrison and the besieger holding the open field
 *  (p.33: the region "is considered free for the besieging player, while the Stronghold
 *  itself remain[s] controlled by the player under siege"). */
const recruitable = (state: GameState, side: Side, region: string): boolean => {
  const enemy: Side = side === 'fp' ? 'shadow' : 'fp';
  if (state.regions[region]?.besieged) return !!eventRecruitTarget(state, region, side);
  return settlementController(state, region) !== enemy && armySide(state, region) !== enemy;
};

/** Whether an event-recruit destination exists here. A FULL stack still counts: card
 *  recruits overstack and trim afterwards (see placeUnits). */
const hasEventRoom = (state: GameState, region: string, side: Side): boolean => !!eventRecruitTarget(state, region, side);

/** Place up to `n` Nazgûl at `region` for a card recruit, and say how many landed.
 *
 *  A Nazgûl is a recruited figure like any other, so the ordinary recruiting
 *  restrictions apply to it: "All newly recruited figures … can only be placed in a
 *  FREE City, Town, or Stronghold" and "you cannot muster or recruit troops in a
 *  Settlement controlled by the enemy" (rulebook p.26). The card handlers used to drop
 *  the figure straight into `region.nazgul`, so The King is Revealed conjured a Nazgûl
 *  inside a Minas Morgul the Free Peoples had captured (player report 33010827).
 *  Under a siege it also joins the RIGHT stack — the garrison in the box, or the
 *  besieger in the open field (eventRecruitTarget, Almanac "Points common to all
 *  recruitment cards"). Nazgûl are Leaders, so no stacking room is needed. */
const cardRecruitNazgul = (state: GameState, region: string, n: number): number => {
  const pool = state.reinforcements.sauron as { nazgul?: number };
  const want = Math.min(n, pool.nazgul ?? 0);
  if (want <= 0 || !recruitable(state, 'shadow', region)) return 0;
  const dest = eventRecruitTarget(state, region, 'shadow');
  if (!dest) return 0;
  pool.nazgul = (pool.nazgul ?? 0) - want;
  dest.force.nazgul += want;
  // Logged here, in the Muster-die format, so every card Nazgûl reads the same — The
  // King is Revealed's used to land in silence (player report 4b1j6j591j6i5e53).
  log(state, null, 'muster', `${sideDoes('shadow', 'muster')} ${want === 1 ? 'a Nazgûl' : `${want} Nazgûl`} in ${region}`);
  return want;
};

type RecruitSlot = { nation: Nation; region: string };
/** Build a handler for a card that recruits one or more units "(Regular or Elite)"
 *  in NAMED regions, PROMPTING the player to choose Regular vs Elite for each unit
 *  (rulebook: the choice is the player's). `apply` runs the immediate part (before the
 *  choices); `leaders` are auto-placed (no R/E choice); `then` runs after all units
 *  (card draws etc.). Un-recruitable slots (no reinforcements / no room / enemy-held)
 *  are skipped. */
function recruitChoiceCard(side: Side, slots: RecruitSlot[], opts: {
  apply?: (s: GameState) => void;
  leaders?: RecruitSlot[];
  then?: (s: GameState) => void;
  /** Can `then` still do anything? (A draw needs a card left in the deck.) */
  thenLive?: (s: GameState) => boolean;
  canPlay?: (s: GameState) => boolean;
} = {}): EventHandler {
  const slotOptions = (state: GameState, i: number): EventTarget[] => {
    const sl = slots[i]!;
    if (!recruitable(state, side, sl.region)) return [];
    const pool = state.reinforcements[sl.nation];
    const room = eventRecruitTarget(state, sl.region, side) ? 1 : 0; // a full stack still recruits (see placeUnits)
    const o: EventTarget[] = [];
    if (room > 0 && pool.regular > 0) o.push({ nation: sl.nation, region: sl.region, figure: 'regular', slot: i });
    if (room > 0 && pool.elite > 0) o.push({ nation: sl.nation, region: sl.region, figure: 'elite', slot: i });
    return o;
  };
  // Can the card's Leader half still land? Leaders don't take stacking room, so a full
  // (or unit-less) stack doesn't stop one — but an enemy-held region does.
  const leaderPlaceable = (state: GameState): boolean => (opts.leaders ?? []).some((l) =>
    recruitable(state, side, l.region) && !!eventRecruitTarget(state, l.region, side)
    && ((state.reinforcements[l.nation] as { leader?: number }).leader ?? 0) > 0);
  return {
    // Almanac, "Points common to all Free Peoples recruitment cards": "These cards may
    // still be played if recruitment is impossible (e.g., if the required Settlement has
    // been captured or if no units are left in reinforcements); just follow the other
    // instructions on the card in that case (such as the card draw for 'King Brand's
    // Men')." So a card that also draws (`then`) is playable for the draw alone, and a
    // unit+Leader card is playable for whichever half can still happen — the same
    // "maximum extent possible" rule the Imrahil example states (p.23). The reporter of
    // 550r3w1c6s3v3b28 had Kindred of Glorfindel stuck in hand with Rivendell besieged
    // and the Elven reinforcements empty. The draw only counts while the deck holds a
    // card to draw (`thenLive`; player report 4p541q1s710v204k).
    canPlay: opts.canPlay ?? ((state) => slots.some((_, i) => slotOptions(state, i).length > 0)
      || leaderPlaceable(state) || (!!opts.then && (opts.thenLive?.(state) ?? true)) || !!opts.apply),
    apply: opts.apply,
    repeat: slots.length,
    // "Recruit …" is mandatory, to the maximum extent possible (p.23; Almanac: partial
    // recruitment "is not permitted when playing an Event card") — no stopping early.
    // The loop still ends on its own when no slot is recruitable any more.
    noDone: true,
    targets(state, _side, applied = []) {
      const done = new Set(applied.map((t) => t.slot));
      for (let i = 0; i < slots.length; i++) {
        if (done.has(i)) continue;
        const o = slotOptions(state, i);
        if (o.length) return o; // first not-yet-chosen, still-recruitable slot
      }
      return [];
    },
    applyTarget(state, _side, t) {
      // placeUnits logs the recruit (a missing log read as "the unit wasn't recruited").
      placeUnits(state, t.nation!, t.region!, t.figure === 'elite' ? 0 : 1, t.figure === 'elite' ? 1 : 0);
    },
    finalize(state) {
      for (const l of opts.leaders ?? []) {
        // The region gate the unit half already goes through: `eventRecruitTarget` alone
        // would happily drop a Leader into an empty Settlement the enemy has captured.
        if (!recruitable(state, side, l.region)) continue;
        placeForce(state, l.nation, l.region, { leader: 1 }); // logs what landed
      }
      opts.then?.(state);
    },
  };
}

// Every Corruption change is logged (player report 5540322n1d113g2o).
const heal = (state: GameState, n: number): void => { shedCorruption(state, n); };
const corrupt = (state: GameState, n: number): void => { sufferCorruption(state, n); };
const isGollumGuide = (state: GameState): boolean => state.fellowship.guide === 'gollum';

/** Recruit via an Event card (may ignore At War): place into the first friendly,
 *  free, unfull Settlement of `nation`. Returns whether anything was placed. */
function eventRecruit(state: GameState, side: Side, nation: Nation, regular: number, elite: number): boolean {
  for (const id of Object.keys(state.regions)) {
    const def = REGIONS[id]!;
    if (def.nation !== nation || !def.settlement) continue;
    if (settlementController(state, id) !== side) continue;
    if (armySide(state, id) === (side === 'fp' ? 'shadow' : 'fp')) continue;
    if (recruit(state, nation, id, regular, elite, { ignoreAtWar: true })) return true;
  }
  return false;
}
const canEventRecruit = (state: GameState, nation: Nation, n = 1): boolean =>
  state.reinforcements[nation].regular + state.reinforcements[nation].elite >= n
  && Object.keys(state.regions).some((id) => {
    const def = REGIONS[id]!;
    return def.nation === nation && def.settlement
      && settlementController(state, id) === (FP_NATIONS.includes(nation) ? 'fp' : 'shadow');
  });

// --- Free Peoples: heal / Corruption -------------------------------------
register('fp-char-09', { // Athelas
  // No play condition, so playable at zero Corruption (it heals nothing then). That was
  // refused for a while (player report 0k6e6n2c6m6g153q), but the Almanac rules both
  // sibling heals playable at 0 (Bilbo's Song, There Is Another Way), and a card that
  // does nothing is a legal way to spend a die when you may not pass (p.20). The screen
  // asks before playing it to no effect; the AI never does (HEAL_EVENTS).
  apply(state) {
    const guideIsStrider = state.fellowship.guide === 'strider';
    const need = guideIsStrider ? 3 : 5;
    const dice = withRng(state, 'eventDice', (rng) => [rng.rollDie(6), rng.rollDie(6), rng.rollDie(6)]);
    const healed = dice.filter((d) => d >= need).length;
    log(state, null, 'event', `Athelas roll [${dice.join(' ')}] — each ${need}+ sheds 1 Corruption`);
    heal(state, healed);
    // Surface the roll (the report: "Athelas should show the rolls in a popup").
    notify(state, `Rolled [${dice.join(' ')}], healing on ${need}+${guideIsStrider ? ' (Strider guides)' : ''}: healed ${healed} Corruption (now ${state.fellowship.corruption}/12).`, 'Athelas');
  },
});
// There Is Another Way: heal 1; then, if Gollum is the Guide, the Fellowship MAY
// also hide (if revealed) or move (if hidden, following normal movement rules — the
// move triggers a Hunt, run via `finalize` so its follow-up choice survives), or
// decline. A real player choice (RAW).
register('fp-char-10', {
  // Almanac: "Can be played if on 0 Corruption but cannot heal to below 0." It was
  // refused with neither half live (report 476n3s6q0c1i2c2w); the screen now asks first.
  apply: (state) => { heal(state, 1); },
  targets: (state) => {
    if (!isGollumGuide(state)) return [];
    return state.fellowship.hidden ? [{ mode: 'move' }, { mode: 'none' }] : [{ mode: 'hide' }, { mode: 'none' }];
  },
  applyTarget: (state, _side, t) => {
    // Through hideFellowship, like every other hide: it also marks the turn as one the
    // Fellowship acted in, which the Mordor Track's end-of-turn Corruption reads (player
    // reports 2h071a3f5o12180m, 1n731y0v682u2d3v).
    if (t.mode === 'hide') hideFellowship(state);
    // 'move' is deferred to finalize (it raises a Hunt choice); 'none' does nothing.
  },
  finalize: (state, _side, applied) => { if (applied.some((t) => t.mode === 'move')) moveFellowship(state, true); },
});
// Bilbo's Song. Almanac: "Can be played if on 0 or 1 Corruption but can only heal to 0".
register('fp-char-12', { apply(state) { heal(state, isGollumGuide(state) ? 2 : 1); } });

// --- Free Peoples: political ---------------------------------------------
register('fp-str-08', { // Wisdom of Elrond: activate + advance an FP Nation OF YOUR CHOICE
  canPlay: (state) => FP_NATIONS.some((n) => state.nations[n].step > 0),
  // The player chooses which Free Peoples Nation (one that can still advance).
  // (While following, also a Nation At War already, as the followed game offers every choice: no effect then;
  // followOptions.noEffectChoices.)
  targets: (state) => FP_NATIONS.filter((n) => followOptions.noEffectChoices || state.nations[n].step > 0).map((n) => ({ nation: n })),
  applyTarget(state, _side, t) {
    const n = t.nation!;
    // No card-level line: the activation and the advance log themselves (player
    // report 5j4k274u3726514c).
    activateNation(state, n); advancePolitical(state, n, 1);
  },
});

// --- Free Peoples: recruit (Event recruit, may ignore At War) -------------
// Fixed-region FP recruit cards (place in a named region, with Leaders / draws).
// Each "(Regular or Elite)" card prompts the player to choose the figure per unit.
register('fp-str-14', recruitChoiceCard('fp', [{ nation: 'gondor', region: 'minas-tirith' }], { leaders: [{ nation: 'gondor', region: 'minas-tirith' }] })); // Guards of the Citadel
register('fp-str-15', recruitChoiceCard('fp', [{ nation: 'elves', region: 'lorien' }], { then: (s) => drawCard(s, 'fp', 'strategy'), thenLive: fpStrategyLeft })); // Celeborn's Galadhrim
register('fp-str-17', recruitChoiceCard('fp', [{ nation: 'north', region: 'carrock' }], { leaders: [{ nation: 'north', region: 'carrock' }] })); // Grimbeorn the Old
register('fp-str-18', recruitChoiceCard('fp', [{ nation: 'gondor', region: 'dol-amroth' }], { leaders: [{ nation: 'gondor', region: 'dol-amroth' }] })); // Imrahil of Dol Amroth
// King Brand's Men (2 Regulars — no choice — then draw). The Almanac names THIS card
// when it says a recruitment card "may still be played if recruitment is impossible …
// just follow the other instructions on the card in that case (such as the card draw
// for 'King Brand's Men')", so the draw alone is a legal reason to play it; the recruit
// still needs Dale free of the enemy. With Dale lost (or no North Regular left) and the
// Strategy deck empty, though, nothing at all would happen (report 4p541q1s710v204k).
register('fp-str-19', { canPlay: (s) => (recruitable(s, 'fp', 'dale') && s.reinforcements.north.regular > 0) || fpStrategyLeft(s), apply: (s) => { if (recruitable(s, 'fp', 'dale')) placeForce(s, 'north', 'dale', { regular: 2 }); drawCard(s, 'fp', 'strategy'); } });
register('fp-str-22', recruitChoiceCard('fp', [{ nation: 'dwarves', region: 'erebor' }], { leaders: [{ nation: 'dwarves', region: 'erebor' }] })); // Dáin Ironfoot's Guard
register('fp-str-24', recruitChoiceCard('fp', [{ nation: 'elves', region: 'woodland-realm' }], { then: (s) => drawCard(s, 'fp', 'strategy'), thenLive: fpStrategyLeft })); // Thranduil's Archers

// (Interactive FP recruit cards — Círdan / Riders / Éomer — are registered below with
// region-accurate targets.)
const fpRecruits: Array<[string, Nation]> = [];

// "Book of Mazarbul" — move any/all separated Companions; if one is then in Erebor or
// Ered Luin, rouse the Dwarves to War.
register('fp-str-04', moveCompanionsCard('fp-str-04', ['erebor', 'ered-luin'], 'dwarves'));
// "Fear! Fire! Foes!" — move any/all separated Companions; if one is then in The Shire
// or Bree, rouse the North to War.
register('fp-str-07', moveCompanionsCard('fp-str-07', ['the-shire', 'bree'], 'north'));
for (const [id, nation] of fpRecruits) {
  register(id, {
    canPlay: (state) => canEventRecruit(state, nation),
    apply(state, side) { eventRecruit(state, side, nation, 1, 0); },
  });
}

// --- Shadow: Corruption --------------------------------------------------
/** "Play if the Fellowship is not in a region containing a Free Peoples Settlement" —
 *  the shared precondition of Orc Patrol / Isildur's Bane / Foul Thing from the Deep /
 *  Candles of Corpses (sh-char-05/06/07/08).
 *
 *  A "Free Peoples Settlement" is one belonging to a Free Peoples NATION, not one the
 *  Free Peoples currently controls. The Almanac is explicit both ways: the restriction
 *  "applies even if the Settlement has been captured by the Shadow player (the remnant
 *  of that captured Settlement offers the Fellowship some ability to hide from effects
 *  like this)", and "a captured Shadow Stronghold offers no protection from this card
 *  as it is not a Free Peoples Settlement". Keying off the control marker got both of
 *  those backwards (player report). */
const fellowshipInFpSettlement = (state: GameState): boolean => {
  const loc = state.fellowship.location;
  const n = REGIONS[loc]?.nation as Nation | undefined;
  return isSettlementRegion(loc) && !!n && sideOfNation(n) === 'fp';
};

register('sh-char-08', { // Candles of Corpses: +1 corruption per die 4+ (6 if Gollum guides)
  canPlay: (state) => !fellowshipInFpSettlement(state),
  apply(state) {
    const t = isGollumGuide(state) ? 6 : 4;
    const dice = withRng(state, 'eventDice', (rng) => [rng.rollDie(6), rng.rollDie(6), rng.rollDie(6)]);
    const c = dice.filter((d) => d >= t).length;
    // Log the roll itself, so a roll that scores nothing still leaves a line (player
    // report 1h130h255q0g483c: "doesn't log anything if it rolls zero").
    log(state, null, 'event', `Candles of Corpses roll [${dice.join(' ')}] — each ${t}+ adds 1 Corruption${c === 0 ? ': no Corruption' : ''}`);
    corrupt(state, c);
    notify(state, `Rolled [${dice.join(' ')}], scoring on ${t}+${t === 6 ? ' (Gollum guides)' : ''}: ${c} Corruption (now ${state.fellowship.corruption}/12).`, 'Candles of Corpses');
  },
});
register('sh-char-12', { // Morgul Wound: +2 if corruption ≤3 else +1; requires revealed
  canPlay: (state) => !state.fellowship.hidden,
  apply(state) { corrupt(state, state.fellowship.corruption <= 3 ? 2 : 1); },
});

// --- Shadow: dice --------------------------------------------------------
// The Lidless Eye: "Change up to three unused Shadow Action dice results into 'Eye'
// results" — the Shadow player chooses WHICH dice (player reports h0udzn1tyv34r81e,
// 090q0d2o3a3n480u: it used to convert the last dice silently). One step per die,
// one option per distinct face (two Army dice are the same choice); stop early with
// "done".
register('sh-char-18', {
  canPlay: (state) => state.dice.shadow.some((f) => f !== 'eye'),
  repeat: 3,
  // "Up to three": none at all too, while following (the followed game offers it; followOptions.noEffectChoices).
  optionalFromStart: () => followOptions.noEffectChoices,
  targets: (state, _side, applied = []) => {
    if (applied.length >= 3) return [];
    const faces = [...new Set(state.dice.shadow.filter((f) => f !== 'eye'))];
    return faces.map((face) => ({ eye: true, face }));
  },
  applyTarget(state, _side, target) {
    const i = target.face ? state.dice.shadow.indexOf(target.face) : state.dice.shadow.findIndex((f) => f !== 'eye');
    if (i < 0 || state.dice.shadow[i] === 'eye') return;
    state.dice.shadow.splice(i, 1); state.hunt.box += 1;
    // Says who does it, as the other die-changing lines do (player report 4z24585l244k375p).
    log(state, null, 'event', `Shadow turns ${FACE_LABEL[target.face ?? 'event'] ?? 'a'} die to an Eye`);
  },
});

// --- Shadow: recruit -----------------------------------------------------
// Fixed-region Shadow recruit cards (named regions / counts).
// A named-region recruit with no other clause needs a figure it can actually place:
// a free region AND that figure type left in reinforcements. With only the region
// checked, Monsters Roused, Orcs Multiplying Again and A New Power is Rising spent a
// die and the card on an empty pool (player report 396x4h564l1y1h4c). The FP cards are different — the
// Almanac lets them be played for their other text when recruitment is impossible.
const canPlaceIn = (s: GameState, nation: Nation, region: string, figure: 'regular' | 'elite'): boolean =>
  s.reinforcements[nation][figure] > 0 && recruitable(s, sideOfNation(nation), region);
// A New Power is Rising: 2 Isengard Regulars in each Dunland (no choice) + 2 in Orthanc (R or E each).
register('sh-str-16', recruitChoiceCard('shadow', [{ nation: 'isengard', region: 'orthanc' }, { nation: 'isengard', region: 'orthanc' }], {
  // Printed precondition: "Play if Saruman is in play" — it was missing, so the card
  // could be played with Saruman still off the board (player report).
  canPlay: (s) => characterInPlay(s, 'saruman')
    && (canPlaceIn(s, 'isengard', 'orthanc', 'regular') || canPlaceIn(s, 'isengard', 'orthanc', 'elite')
      || canPlaceIn(s, 'isengard', 'north-dunland', 'regular') || canPlaceIn(s, 'isengard', 'south-dunland', 'regular')),
  apply: (s) => { placeForce(s, 'isengard', 'north-dunland', { regular: 2 }); placeForce(s, 'isengard', 'south-dunland', { regular: 2 }); },
}));
register('sh-str-20', { // Orcs Multiplying Again: 3 Sauron Regulars in Dol Guldur + 3 in Mount Gundabad
  canPlay: (s) => canPlaceIn(s, 'sauron', 'dol-guldur', 'regular') || canPlaceIn(s, 'sauron', 'mount-gundabad', 'regular'),
  apply: (s) => { placeForce(s, 'sauron', 'dol-guldur', { regular: 3 }); placeForce(s, 'sauron', 'mount-gundabad', { regular: 3 }); },
});
register('sh-str-22', { // Monsters Roused: 1 Sauron Regular each in Angmar/Ettenmoors/Weather Hills + 1 Elite in Trollshaws
  canPlay: (s) => ['angmar', 'ettenmoors', 'weather-hills'].some((r) => canPlaceIn(s, 'sauron', r, 'regular'))
    || canPlaceIn(s, 'sauron', 'trollshaws', 'elite'),
  apply: (s) => { for (const r of ['angmar', 'ettenmoors', 'weather-hills']) placeForce(s, 'sauron', r, { regular: 1 }); placeForce(s, 'sauron', 'trollshaws', { elite: 1 }); },
});

// (Interactive Shadow recruit cards are registered below with region-accurate targets.)
const shRecruits: Array<[string, Nation]> = [];
for (const [id, nation] of shRecruits) {
  register(id, {
    canPlay: (state) => canEventRecruit(state, nation),
    apply(state, side) { eventRecruit(state, side, nation, 1, 0); },
  });
}

// --- Interactive recruit cards: the player picks the legal region(s) -----------
// Coastal regions — Player Aid glossary: "a region adjacent to the sea on the left
// side of the board". This used to be eyeballed, and it was wrong at both ends of the
// map: it listed Lossarnach and Tower Hills (both landlocked) and omitted Lamedon,
// Minhiriath and Umbar (player report 6r6b3v: "Lamedon is coastal and Lossarnach is
// not"). The list below is derived from the board polygons in
// `assets/region-geometry.json` — a region is coastal when its outline touches the sea
// area rather than another region — and cross-checks against the Almanac twice: the
// Corsairs entry names the settlements a landing can capture, "a Settlement (Lamedon),
// City (Pelargir), or Stronghold (Dol Amroth)", and the Círdan's Ships entry names the
// coastal Strongholds, "Grey Havens, Dol Amroth, or Umbar".
const COASTAL = ['north-ered-luin', 'south-ered-luin', 'forlindon', 'harlindon', 'grey-havens', 'minhiriath', 'enedwaith', 'druwaith-iaur', 'andrast', 'anfalas', 'dol-amroth', 'lamedon', 'pelargir', 'west-harondor', 'umbar', 'near-harad', 'far-harad'];
// "a region where a Shadow Army is present" — armyForceOf, not armySide, so a Shadow
// garrison boxed inside a Stronghold the FP is besieging still counts (Almanac: a card
// may recruit "when a Shadow Army is inside a Stronghold that is besieged by a Free
// Peoples Army"), as does a Shadow Army besieging an FP Stronghold (player report:
// Olog-hai was refused at a besieged Minas Tirith).
const regionsWithShadowArmy = (s: GameState): EventTarget[] =>
  Object.keys(s.regions).filter((id) => {
    const f = armyForceOf(s, id, 'shadow');
    return !!f && forceUnitCount(f) > 0 && recruitable(s, 'shadow', id);
  }).map((region) => ({ region }));
const ROHAN_REGIONS = Object.keys(REGIONS).filter((id) => REGIONS[id]!.nation === 'rohan');

/** A "recruit N <Nation> unit(s) (Regular OR Elite) [+ Leader] in one of these
 *  regions" card: the player picks the region AND each figure's type. Covers
 *  "Regular or Elite" cards we were silently resolving to Regular (Riders of
 *  Théoden, Éomer, Half-orcs, Olog-hai) and the 2-unit Círdan's Ships. For N>1 the
 *  region is locked after the first pick (all units land together). The Leader
 *  (count-1 cards) is added with the first unit. */
function placeChoiceCard(nation: Nation, regions: (s: GameState) => string[], opts: { leader?: boolean; count?: number } = {}): EventHandler {
  const count = opts.count ?? 1;
  const pool = (s: GameState) => s.reinforcements[nation] as { regular: number; elite: number };
  const hasRoom = (s: GameState, region: string): boolean => {
    const dest = eventRecruitTarget(s, region, sideOfNation(nation));
    return !!dest && forceUnitCount(dest.force) < dest.limit;
  };
  return {
    canPlay: (s) => (pool(s).regular > 0 || pool(s).elite > 0) && regions(s).some((r) => hasRoom(s, r)),
    repeat: count,
    noDone: count > 1, // "recruit two" is mandatory (up to what's available)
    targets: (s, _side, applied = []) => {
      const locked = applied.find((a) => a.region)?.region; // all units of this card go to one region
      const out: EventTarget[] = [];
      for (const region of (locked ? [locked] : regions(s))) {
        if (!hasRoom(s, region)) continue;
        if (pool(s).regular > 0) out.push({ region, figure: 'regular', nation });
        if (pool(s).elite > 0) out.push({ region, figure: 'elite', nation });
      }
      return out;
    },
    applyTarget: (s, _side, t) => {
      if (!t.region || !t.figure) return;
      // placeForce logs the placement (a player report had to guess where Éomer's
      // reinforcements landed).
      placeForce(s, nation, t.region, { regular: t.figure === 'regular' ? 1 : 0, elite: t.figure === 'elite' ? 1 : 0, leader: opts.leader ? 1 : 0 });
    },
  };
}
// Riders of Théoden: Edoras, or any Rohan region holding a Companion. A besieged
// garrison's Companions live in the siege box, and the Almanac allows the recruit
// there ("this card could recruit to a Free Peoples Army besieged inside Helm's Deep,
// but only if a Companion is present"), so look in the box too.
const companionPresent = (s: GameState, r: string): boolean => {
  const reg = s.regions[r]!;
  return reg.characters.some((c) => COMPANION_SET.has(c))
    || !!reg.siegeBox?.characters.some((c) => COMPANION_SET.has(c));
};
const ridersRegions = (s: GameState): string[] => {
  const set = new Set<string>();
  if (recruitable(s, 'fp', 'edoras')) set.add('edoras');
  for (const r of ROHAN_REGIONS) if (companionPresent(s, r) && recruitable(s, 'fp', r)) set.add(r);
  return [...set];
};

// Círdan's Ships: TWO Elven units (each Regular OR Elite) in a coastal FP-Army region.
// Círdan's Ships: printed precondition — 'Play if the Elves are "At War"'.
const cirdans = placeChoiceCard('elves', (s) => COASTAL.filter((r) => !!armyForceOf(s, r, 'fp')), { count: 2 });
register('fp-str-13', { ...cirdans, canPlay: (s, side) => isAtWar(s, 'elves') && cirdans.canPlay!(s, side) });
// Riders of Théoden / Éomer: 1 Rohan unit (Regular OR Elite) + a Rohan Leader.
register('fp-str-16', placeChoiceCard('rohan', ridersRegions, { leader: true }));
// Éomer's printed text requires a FREE region, which the Almanac calls out as the one
// exception to the besieged-Stronghold recruit allowance: "a Free Peoples Army besieged
// inside Helm's Deep cannot recruit with this card … but may recruit to Helm's Deep if
// a Free Peoples Army has besieged a Shadow Army inside that Stronghold".
const eomerRegions = (s: GameState): string[] => ROHAN_REGIONS.filter((r) =>
  isSettlementRegion(r) && recruitable(s, 'fp', r) && armySide(s, r) !== 'shadow');
register('fp-str-23', placeChoiceCard('rohan', eomerRegions, { leader: true }));
// Half-orcs and Goblin-men / Olog-hai: 1 Isengard / Sauron unit (Regular OR Elite)
// in a region with a Shadow Army.
const shadowArmyRegionIds = (s: GameState): string[] => regionsWithShadowArmy(s).map((t) => t.region!);
// Half-orcs and Goblin-men / Olog-hai: printed "Play if Isengard/Sauron is At War".
// placeChoiceCard builds its own canPlay (is there anywhere to place?), which silently
// dropped the At-War requirement — caught by scripts/audit-preconditions.mjs.
const atWarGate = (h: EventHandler, nation: Nation): EventHandler => {
  const inner = h.canPlay;
  return { ...h, canPlay: (s, side) => isAtWar(s, nation) && (inner ? inner(s, side) : true) };
};
register('sh-str-13', atWarGate(placeChoiceCard('isengard', shadowArmyRegionIds), 'isengard'));
register('sh-str-14', atWarGate(placeChoiceCard('sauron', shadowArmyRegionIds), 'sauron'));
// Rage of the Dunlendings: recruit 2 Isengard Regulars in a free region adjacent to a
// Dunland, then OPTIONALLY move up to 4 Isengard units there from N/S Dunland (RAW).
const RAGE_SOURCES = ['north-dunland', 'south-dunland'];
const rageHasIsengard = (s: GameState, d: string): boolean => ((s.regions[d]?.units.isengard?.regular ?? 0) + (s.regions[d]?.units.isengard?.elite ?? 0)) > 0;
const RAGE_MAX_MOVED = 4; // "up to four Isengard units … from North Dunland and/or South Dunland"
/** How many units this card has already walked into the recruit region. `count` on an
 *  applied target is what `applyTarget` actually moved (it writes the number back). */
const rageMoved = (applied: readonly EventTarget[]): number => applied.reduce((n, a) => n + (a.from ? a.count ?? 0 : 0), 0);
register('sh-str-11', {
  canPlay: (s) => isAtWar(s, 'isengard') && s.reinforcements.isengard.regular > 0 && rageTargets(s).length > 0, // printed: Isengard At War
  repeat: 3, // the recruit, then one consolidation move out of each Dunland
  targets: (s, _side, applied = []) => {
    if (applied.length === 0) return rageTargets(s); // choose the recruit region
    const to = applied[0]!.region!;
    // While following: the stacking limit is checked after the card (the excess removed then; followOptions.rageStacksAfter).
    const room = Math.min(RAGE_MAX_MOVED - rageMoved(applied), followOptions.rageStacksAfter ? RAGE_MAX_MOVED : STACKING_LIMIT - unitCount(s, to));
    if (room <= 0) return []; // moved the max / no room
    const used = new Set(applied.slice(1).map((a) => a.from));
    // `to` (not `region`) makes this a real card ARMY MOVE, so the board runs it the way
    // it runs every other one — click the Dunland Army, then the lit destination — with
    // `nation`/`count` telling the picker that only Isengard units travel and how many
    // are still allowed (player reports 0g40604w245d6w3q, 4z4d6h18592c546r). `direct`:
    // the card names both ends, so nothing is entered on the way.
    return RAGE_SOURCES.filter((d) => d !== to && !used.has(d) && rageHasIsengard(s, d))
      .map((from) => ({ from, to, mode: 'move' as const, direct: true, nation: 'isengard' as const, count: room }));
  },
  applyTarget: (s, _side, t, applied = []) => {
    if (!t.from) { placeForce(s, 'isengard', t.region!, { regular: 2 }); return; }
    // A consolidation move: only Isengard units, only out of a Dunland, only into the
    // region this card just recruited in, and never more than the card's four.
    const to = t.to ?? t.region;
    t.count = 0; // what actually moved — read back by `targets`/`rageMoved`
    const first = applied[0]?.region;
    if (!to || !first || to !== first || !RAGE_SOURCES.includes(t.from)) return;
    const src = s.regions[t.from]!.units.isengard;
    if (!src) return;
    let room = Math.min(RAGE_MAX_MOVED - rageMoved(applied), followOptions.rageStacksAfter ? RAGE_MAX_MOVED : STACKING_LIMIT - unitCount(s, to));
    if (room <= 0) return;
    // The picker's selection says WHICH figures go (Regular vs Elite is a real choice);
    // with none, the card takes as many as it may, Regulars first.
    const sel = t.move?.units?.isengard;
    const takeR = Math.min(Math.max(0, sel?.regular ?? src.regular), src.regular, room);
    room -= takeR;
    const takeE = Math.min(Math.max(0, sel?.elite ?? src.elite), src.elite, room);
    if (takeR + takeE <= 0) return;
    const dst = s.regions[to]!;
    const du = dst.units.isengard ?? { regular: 0, elite: 0 };
    src.regular -= takeR; du.regular += takeR;
    src.elite -= takeE; du.elite += takeE;
    dst.units.isengard = du;
    if (src.regular === 0 && src.elite === 0) delete s.regions[t.from]!.units.isengard;
    t.count = takeR + takeE;
    // The player moves them, not the card (player report 3q264331136q2272).
    log(s, null, 'event', `Shadow moves ${takeR + takeE} Isengard unit${takeR + takeE === 1 ? '' : 's'} from ${REGIONS[t.from]?.name ?? t.from} to ${REGIONS[to]?.name ?? to}`);
  },
});
// Shadows on the Misty Mountains: "Recruit two Sauron units (Regular or Elite) and one
// Nazgûl either in Mount Gram or in Moria." Each unit is the player's Regular/Elite
// pick (the card used to place two Regulars — player report a5qi63pq43cqj3sm); the
// first pick fixes the region, and the Nazgûl joins them there. With no unit left to
// recruit (empty pool / full stacks) the region is chosen for the Nazgûl alone.
const MISTY = ['mount-gram', 'moria'];
const mistyRegions = (s: GameState): string[] => MISTY.filter((r) => recruitable(s, 'shadow', r));
const mistyUnits = placeChoiceCard('sauron', mistyRegions, { count: 2 });
const mistyNazgulLeft = (s: GameState): boolean => (s.reinforcements.sauron.nazgul ?? 0) > 0;
const placeMistyNazgul = (s: GameState, region: string): void => {
  cardRecruitNazgul(s, region, 1);
};
register('sh-str-19', {
  canPlay: (s, side) => mistyUnits.canPlay!(s, side) || (mistyNazgulLeft(s) && mistyRegions(s).length > 0),
  repeat: 2,
  noDone: true,
  targets: (s, side, applied = []) => {
    const unitPicks = applied.filter((a) => a.figure);
    if (unitPicks.length < 2) {
      const units = mistyUnits.targets!(s, side, applied);
      if (units.length) return units;
    }
    // No unit could be recruited at all: choose the region for the Nazgûl itself.
    if (applied.length === 0 && mistyNazgulLeft(s)) return mistyRegions(s).map((region) => ({ region, mode: 'recruit' as const }));
    return [];
  },
  applyTarget: (s, side, t, applied = []) => {
    if (t.figure) { mistyUnits.applyTarget!(s, side, t, applied); return; }
    if (t.region) placeMistyNazgul(s, t.region);
  },
  finalize: (s, _side, applied) => {
    const unitRegion = applied.find((a) => a.figure)?.region;
    if (unitRegion) placeMistyNazgul(s, unitRegion);
  },
});
register('sh-str-17', { // Many Kings: 2 S&E Regulars in each of three different S&E Settlements
  repeat: 3,
  noDone: true, // mandatory to the maximum extent — Almanac (player report 4f0y2f2r4k315b68)
  canPlay: (s) => s.reinforcements.southrons.regular > 0 && seSettlements(s).length > 0,
  // Offer only picks that place something: once the pool is empty (or no Settlement has
  // room) the list is empty and the card resolves, instead of forcing no-op picks.
  targets: (s, _side, applied = []) => {
    if (s.reinforcements.southrons.regular <= 0) return [];
    const used = new Set(applied.map((a) => a.region));
    return seSettlements(s).filter((r) => !used.has(r) && hasEventRoom(s, r, 'shadow')).map((region) => ({ region, mode: 'recruit' as const }));
  },
  applyTarget: (s, _side, t) => placeForce(s, 'southrons', t.region!, { regular: followOptions.countedRecruits && t.count ? t.count : 2 }),
});
// "Recruit two Isengard Regular units in a FREE REGION adjacent to North or South
// Dunland." A free region (p.10) is stricter than the general Event-card recruit test:
// no enemy Army in it and no Settlement the enemy controls. `recruitable` allowed a
// besieged Stronghold, which p.33 makes free for the BESIEGING player — so with a Free
// Peoples Army camped outside Moria the card recruited into the boxed Isengard garrison
// and then walked the Dunland units into the open field, where they joined the besiegers
// (player report 1q2j5e5y0c2l5q4q). Moria is adjacent to South Dunland, so this was
// reachable in an ordinary game. A besieged Stronghold is never a free region for the
// side inside it, and that single test closes both halves of the report.
function rageTargets(s: GameState): EventTarget[] {
  const adj = new Set([...REGIONS['north-dunland']!.adjacency, ...REGIONS['south-dunland']!.adjacency]);
  // `mode: 'recruit'` puts the pick on the MAP (the highlighted Settlement's muster
  // menu), like every other card recruit — it used to be a bare panel button
  // (player reports 0g40604w245d6w3q, 4z4d6h18592c546r).
  return [...adj].filter((r) => freeRegion(s, r as RegionId, 'shadow')).map((region) => ({ region, mode: 'recruit' as const }));
}
function seSettlements(s: GameState): string[] {
  return Object.keys(REGIONS).filter((id) => REGIONS[id]!.nation === 'southrons' && isSettlementRegion(id) && recruitable(s, 'shadow', id));
}

// --- Interactive movement cards (the player picks a target after playing) -----
// Cruel Weather: the Shadow moves the Fellowship to an adjacent region.
register('sh-char-10', {
  // "Cannot be played on the Mordor Track" (Almanac) — the Fellowship is on no region
  // there. Progress is always 0 on the Track, so the Progress check already enforces
  // it; the Mordor check is kept to say so out loud, as on the two Nazgûl cards.
  canPlay: (state) => state.fellowship.mordor === null && state.fellowship.progress >= 1 && (REGIONS[state.fellowship.location]?.adjacency.length ?? 0) > 0,
  targets: (state) => (REGIONS[state.fellowship.location]?.adjacency ?? []).map((region) => ({ region })),
  applyTarget(state, _side, t) { state.fellowship.location = t.region!; log(state, null, 'event', `Cruel Weather moves the Fellowship to ${t.region}`); },
});
// Corsairs of Umbar: move the Umbar Army to a Gondor coastal region. Card text: "If
// there is a Free Peoples Army in the region, a battle starts" (the attack can't be
// ceased) — it previously just merged the two Armies into one region with no battle
// (report: Pelargir "is not attacked", and the mixed stack then moved as one). The
// stacking check applies only when merging with a friendly Army; an attack advances
// via the normal end-of-battle rules. The destination set is now the Gondor slice of
// the board's coastal regions (Anfalas, Dol Amroth, Lamedon, Pelargir) instead of a
// hand-written guess that offered landlocked Lossarnach and Osgiliath and left out
// Lamedon (player report 6r6b3v).
const GONDOR_COASTAL = COASTAL.filter((r) => REGIONS[r]?.nation === 'gondor');
/** What stays in Umbar when only part of the Army lands: the Shadow figures in Umbar
 *  that the landing selection leaves out. A selection that lands no Army unit at all
 *  degrades to the whole Army (undefined) — the card needs units to land for its
 *  battle, so an empty pick must not quietly waste it. */
function corsairsStayBehind(state: GameState, from: RegionId, move: MoveSelection): MoveSelection | undefined {
  const src = state.regions[from]!;
  const units: NonNullable<MoveSelection['units']> = {};
  let landing = 0, staying = 0;
  for (const [n, u] of Object.entries(src.units) as [Nation, { regular: number; elite: number }][]) {
    if (sideOfNation(n) !== 'shadow') continue;
    const mr = Math.max(0, Math.min(move.units?.[n]?.regular ?? 0, u.regular));
    const me = Math.max(0, Math.min(move.units?.[n]?.elite ?? 0, u.elite));
    landing += mr + me;
    const sr = u.regular - mr, se = u.elite - me;
    if (sr + se > 0) { units[n] = { regular: sr, elite: se }; staying += sr + se; }
  }
  if (landing === 0) return undefined;
  const nazgul = src.nazgul - Math.max(0, Math.min(move.nazgul ?? 0, src.nazgul));
  const characters = src.characters.filter((c) => !(move.characters ?? []).includes(c));
  if (staying === 0 && nazgul === 0 && characters.length === 0) return undefined;
  return { units, leaders: 0, nazgul, characters };
}
register('sh-str-10', {
  canPlay: (state) => isAtWar(state, 'southrons') && armySide(state, 'umbar') === 'shadow',
  targets: (state) => GONDOR_COASTAL
    // An enemy-held coast is an ATTACK and needs an At-War unit in Umbar (the
    // Southrons are At War by canPlay, but the Army there could be all-Isengard).
    .filter((to) => (armySide(state, to) === 'fp' && hasAtWarUnit(state, 'umbar', 'shadow'))
      || (armySide(state, to) !== 'fp' && unitCount(state, 'umbar') + unitCount(state, to) <= STACKING_LIMIT))
    // Tag enemy-held destinations as attacks so the UI doesn't offer the p.28
    // split picker for what resolves as a battle (applyTarget re-checks armySide).
    .map((to): EventTarget => ({ from: 'umbar', to, mode: armySide(state, to) === 'fp' ? 'attack' : 'move', direct: true })),
  applyTarget(state, _side, t) {
    // THE ARMY MOVES, THEN FIGHTS — the card says so, and it matters (player report
    // 5l014y5s1w3p1c1k, John's call 2026-09-13). Two consequences the old
    // "attack out of Umbar" reading could not produce: the whole force is committed
    // before the dice, so on victory it simply stays (no advance-or-hold question);
    // and landing where a Shadow Army already BESIEGES a Stronghold merges with it,
    // so the combined force assaults the garrison.
    //
    // Neither needs two Armies sharing an open field — the board model has no room
    // for that, and advance() actively repairs it. A besieged Stronghold already
    // keeps the sides apart (garrison boxed, besieger in the field), so that case is
    // a plain move followed by a plain assault; and on a DEFENDED coast the landing
    // and the battle are one indivisible act, so committing everything and forcing
    // the advance reaches the same board without the illegal moment in between.
    if (armySide(state, t.to!) === 'fp') {
      // "Move all or some of the Army in Umbar (… plus any Nazgûl/Minions in Umbar as
      // desired)" — Almanac. The player picks who lands (player report 133q1o3448182t2l:
      // the landing used to take everyone). Whoever stays behind is held out of the
      // battle as a rearguard, returns to Umbar, and never advances — the combat driver
      // restores a rearguard only after the forced advance.
      const rearguard = t.move ? corsairsStayBehind(state, t.from!, t.move) : undefined;
      // The die-move format, like every card move (player report 5k04685w425w1y6o); the
      // battle logs its own line, so the card no longer narrates the landing.
      const stay = rearguard ? Object.values(rearguard.units ?? {}).reduce((t, u) => t + (u?.regular ?? 0) + (u?.elite ?? 0), 0) : 0;
      const landing = unitCount(state, t.from!) - stay;
      log(state, null, 'army', `Shadow Army moves ${t.from} → ${t.to}${rearguard ? ` (${landing} unit${landing === 1 ? '' : 's'})` : ''}`);
      startBattle(state, 'shadow', t.from!, t.to!, { noCease: true, mustAdvance: true, rearguard });
      return;
    }
    moveAllUnits(state, t.from!, t.to!, 'shadow', t.move, t.path, undefined, true); // "from Umbar TO a Gondor coastal region" — a landing, not a march
    // "If there is a Free Peoples Army in the region, a battle starts" — a boxed
    // garrison IS a Free Peoples Army in the region (p.31), so landing alongside the
    // besiegers presses the assault. But the card's "cannot cease the attack, unless
    // the Free Peoples Army was already under siege" frees exactly this case: the
    // combined Army must attack, yet may cease after any round (Almanac A 10 (iii);
    // player report 5u60495o5d6q5w5o).
    const box = state.regions[t.to!]!.siegeBox;
    if (box && forceUnitCount(box) > 0 && forceSide(box) === 'fp') {
      log(state, null, 'event', `Corsairs of Umbar: the landing joins the siege of ${t.to} and assaults`);
      startBattle(state, 'shadow', t.to!, t.to!);
    }
  },
});
// Shadows Gather: move one Shadow Army ≤3 regions, ending where another Shadow
// Army stands (not besieged). (Path-free-traversal nuance simplified to distance.)
//
// "(that must not be under siege)" bars a DESTINATION Army that is itself the boxed
// garrison — not one standing in the open field of a Stronghold IT is besieging. In
// this engine's RAW siege model the garrison lives in `siegeBox` and the open field
// holds the besieger, and `armySide` reads the open field only — so a region listed
// here as a Shadow Army in a besieged region always names the BESIEGER, and a Shadow
// Army that is genuinely under siege never appears in the list at all (its field is
// held by the Free Peoples besieger). Testing `regions[to].besieged` therefore banned
// exactly the legal case and could never catch the illegal one (player report,
// 2026-09-06: "I cannot use it to move an army from Moria to Lorien. I have an army in
// Lorien besieging the elves. I am not under siege myself, so it should be legal").
// Joining a besieger is a normal merge — `moveBlockReason` already allows it for a
// plain Army move.
//
// STACKING IS NOT A GATE ON WHAT IS OFFERED. p.28 ("Using an Event Card to Move
// Armies"): "If an Army moves through regions containing other friendly Armies,
// stacking limits are checked only after all the multiple movements have been
// completed", and the Almanac spells out the resolution - over-stacking goes back to
// 10 by returning units (any units in the stack, not only the arrivals) to
// reinforcements. Pre-filtering pairs on `from + to <= 10` therefore hid legal moves,
// and it hid them SYMMETRICALLY: a full 10-unit stack could neither be moved nor be
// moved to, so two big southern Armies vanished from the card entirely (player report
// 57650y0x71235d5f: "I cannot move to or move from the Shadow Armies in West Harondor
// and South Ithilien"). The over-stack is caught once the card finishes by the
// adapter's end-of-action sweep, which raises the normal "remove excess" prompt.
//
// REACH, NOT DISTANCE. The card ends with "the traversed regions must be free for the
// purposes of Army movement", so what matters is whether a legal route exists — not how
// far apart two Armies sit on the bare map. Measuring plain distance offered moves that
// could not be made: Helm's Deep, whose only exits are the Fords of Isen and Westemnet,
// was listed as an origin for a three-region hop to Orthanc while a Rohan Army held the
// Fords (player report 4e6f6u1a5y3q381q, which reports Mount Gundabad the same way).
const SHADOWS_GATHER_RANGE = 3;
function shadowsGatherMoves(state: GameState): EventTarget[] {
  const out: EventTarget[] = [];
  const shadowRegions = Object.keys(state.regions).filter((id) => armySide(state, id) === 'shadow');
  for (const from of shadowRegions) {
    // STRICT (`anyNation: false`): every Nation in the stack must be able to walk the
    // route, because this target is submitted as a WHOLE-Army move — `move` (the split)
    // is an optional decoration the player adds afterwards, and the picker's "move
    // everything" is the bare action. Asking the permissive question here offered a
    // destination only the stack's At-War half could reach, and the engine then refused
    // the very move it had just offered ("there is no route … that this card can take"),
    // for the AI and for a player who clicked it alike (soak 2026-09-20: Trollshaws →
    // North Dunland). See the note on `cardStepBlocked`'s `anyNation`.
    const reach = cardMoveReach(state, from as RegionId, 'shadow', ownNationsIn(state, from as RegionId, 'shadow'), SHADOWS_GATHER_RANGE, false);
    for (const to of shadowRegions) {
      if (out.length >= 120) return out; // high cap: list ALL legal card-moves (never hide a legal move)
      if (from === to) continue;
      if (reach.has(to as RegionId)) out.push({ from, to, range: SHADOWS_GATHER_RANGE });
    }
  }
  return out;
}
register('sh-str-07', {
  canPlay: (state) => shadowsGatherMoves(state).length > 0,
  targets: shadowsGatherMoves,
  applyTarget(state, _side, t) { moveAllUnits(state, t.from!, t.to!, 'shadow', t.move, t.path, SHADOWS_GATHER_RANGE); },
});
// The Shadow Lengthens: move TWO (different) Shadow Armies up to two regions each,
// every move ending where another Shadow Army stands (not besieged). `applied`
// excludes a just-moved army (now sitting at a prior move's destination).
const SHADOW_LENGTHENS_RANGE = 2;
// ---- Card multi-moves: the same Army cannot move twice (p.27) ----------------------
// The Shadow Lengthens, The Shadow is Moving and The Ringwraiths Are Abroad move
// several Armies under one card. The rule is the Army die's: the figures that ARRIVED
// in an earlier move under this card may not move again, but what already stood in that
// region may (player reports 242i0j4s115l5w33, 126p4f6l1i036u68). The first two used to
// bar the whole destination region; The Ringwraiths Are Abroad barred only origins, so
// one Army could move twice. Each move records what it took (`arrived`); what may still
// move from a region is what stands there now minus those arrivals.

/** What may still move out of `from` under this card: null when nothing arrived there
 *  (everyone may), else the figures standing there minus the arrivals. */
function cardMovable(state: GameState, from: string, side: Side, applied: EventTarget[]): CardMoveSel | null {
  const arrivals = applied.filter((a) => a.to === from && a.arrived);
  if (!arrivals.length) return null;
  const src = figureForce(state, from as RegionId, side);
  const units: NonNullable<CardMoveSel['units']> = {};
  for (const n of Object.keys(src.units) as Nation[]) {
    if (sideOfNation(n) !== side) continue;
    let reg = src.units[n]!.regular, eli = src.units[n]!.elite;
    for (const a of arrivals) { reg -= a.arrived!.units?.[n]?.regular ?? 0; eli -= a.arrived!.units?.[n]?.elite ?? 0; }
    if (reg > 0 || eli > 0) units[n] = { regular: Math.max(0, reg), elite: Math.max(0, eli) };
  }
  const sum = (k: 'leaders' | 'nazgul') => arrivals.reduce((t, a) => t + (a.arrived![k] ?? 0), 0);
  const gone = new Set(arrivals.flatMap((a) => a.arrived!.characters ?? []));
  return {
    units,
    leaders: side === 'fp' ? Math.max(0, src.leaders - sum('leaders')) : 0,
    nazgul: side === 'shadow' ? Math.max(0, src.nazgul - sum('nazgul')) : 0,
    characters: src.characters.filter((c) => characterSide(c) === side && !gone.has(c)),
  };
}
const movableUnits = (m: CardMoveSel): number => Object.values(m.units ?? {}).reduce((t, u) => t + (u?.regular ?? 0) + (u?.elite ?? 0), 0);

/** The selection a card move takes, checked against what may still move: a bare click
 *  takes exactly the movable figures; a split must fit inside them (the shared rules
 *  say why not). Returns `t.move` untouched when nothing arrived there. */
function cardMoveSelection(state: GameState, t: EventTarget, side: Side, applied: EventTarget[]): CardMoveSel | undefined {
  const movable = cardMovable(state, t.from!, side, applied);
  if (!movable) return t.move;
  if (!t.move) return movable;
  const bad = armySelectionReason(state, { kind: 'move', side, force: figureForce(state, t.from! as RegionId, side), movable }, t.move);
  if (bad) throw new Error(bad);
  return t.move;
}

function shadowLengthensMoves(state: GameState, applied: EventTarget[] = []): EventTarget[] {
  const out: EventTarget[] = [];
  const shadowRegions = Object.keys(state.regions).filter((id) => armySide(state, id) === 'shadow');
  for (const from of shadowRegions) {
    // Only figures that have not moved under this card may go (see cardMovable).
    const movable = cardMovable(state, from, 'shadow', applied);
    if (movable && movableUnits(movable) < 1) continue;
    const nations = movable ? Object.keys(movable.units ?? {}) as Nation[] : ownNationsIn(state, from as RegionId, 'shadow');
    // Reach, not distance — same clause and same reason as shadowsGatherMoves, and
    // strict for the same reason (the target is a whole-Army move).
    const reach = cardMoveReach(state, from as RegionId, 'shadow', nations, SHADOW_LENGTHENS_RANGE, false);
    for (const to of shadowRegions) {
      if (out.length >= 120) return out; // high cap: list ALL legal card-moves (never hide a legal move)
      // No `besieged` test on the destination — see shadowsGatherMoves for why an
      // open-field Shadow Army in a besieged region is the besieger, not the besieged.
      if (from === to) continue;
      // No stacking pre-filter either - see shadowsGatherMoves.
      if (reach.has(to as RegionId)) out.push({ from, to, range: SHADOW_LENGTHENS_RANGE, ...(movable ? { movable } : {}) });
    }
  }
  return out;
}
register('sh-str-08', {
  repeat: 2,
  canPlay: (state) => shadowLengthensMoves(state).length > 0,
  targets: (state, _side, applied) => shadowLengthensMoves(state, applied),
  applyTarget(state, _side, t, applied = []) { t.arrived = moveAllUnits(state, t.from!, t.to!, 'shadow', cardMoveSelection(state, t, 'shadow', applied), t.path, SHADOW_LENGTHENS_RANGE); },
});
// The Shadow is Moving (all Shadow Nations At War): move up to four DIFFERENT Shadow
// Armies one region each (to an adjacent region free for movement, merges allowed).
function shadowMovingMoves(state: GameState, applied: EventTarget[] = []): EventTarget[] {
  const out: EventTarget[] = [];
  for (const from of Object.keys(state.regions)) {
    if (armySide(state, from) !== 'shadow') continue;
    // "Four DIFFERENT Armies": figures that moved under this card may not move again,
    // but what already stood in their new region may (see cardMovable).
    const movable = cardMovable(state, from, 'shadow', applied);
    if (movable && movableUnits(movable) < 1) continue;
    for (const to of REGIONS[from]!.adjacency) {
      if (out.length >= 120) return out; // high cap: list ALL legal card-moves (never hide a legal move)
      // Adjacent-only, so `range: 1` tells the UI there is no route to walk: this card
      // is a plain one-region Army move (player report 6124175c5o6r2f1r). No stacking
      // pre-filter - see shadowsGatherMoves.
      // Not into a region a card bars to the Shadow (A Power too Great, Tom Bombadil): the move
      // itself refuses it, so offering it was an offered-then-refused move (soak 2026-11-23:
      // Parth Celebrant -> Lórien under A Power too Great).
      if (freeForMovement(state, to, 'shadow') && !shadowBarredFromRegion(state, to as RegionId)) out.push({ from, to, range: 1, ...(movable ? { movable } : {}) });
    }
  }
  return out;
}
register('sh-str-09', {
  repeat: 4,
  canPlay: (state) => allAtWar(state, SHADOW_NATIONS) && shadowMovingMoves(state).length > 0,
  targets: (state, _side, applied) => shadowMovingMoves(state, applied),
  applyTarget(state, _side, t, applied = []) { t.arrived = moveAllUnits(state, t.from!, t.to!, 'shadow', cardMoveSelection(state, t, 'shadow', applied), t.path, 1); },
});

// Dead Men of Dunharrow: move Strider/Aragorn (+ any number of Companions in the same
// region) from a Rohan region to Erech, Lamedon or Pelargir.
const ROHAN = ['eastemnet', 'edoras', 'folde', 'fords-of-isen', 'helms-deep', 'westemnet'];
const DEAD_MEN_DESTS: RegionId[] = ['erech', 'lamedon', 'pelargir'];
/** Where Strider/Aragorn stands in Rohan, and the figures standing WITH him. The card
 *  is playable "including a Stronghold under siege" (Card Text Reference; Almanac: "this
 *  group may even move from inside Helm's Deep under siege"), and a besieged garrison's
 *  figures live in the siege box — which this used to skip, so the card sat dead in hand
 *  with Aragorn inside Helm's Deep (player report 0k5q531m3c4d3x5z). */
function aragornRohanOrigin(state: GameState): { from: RegionId; ranger: string; force: { characters: string[] } } | null {
  for (const id of ROHAN) {
    const r = state.regions[id]!;
    for (const force of [r, r.siegeBox]) {
      const ranger = force?.characters.find((c) => c === 'aragorn' || c === 'strider');
      if (force && ranger) return { from: id as RegionId, ranger, force };
    }
  }
  return null;
}
/** Move the Shadow army (units + Nazgûl + Minions) out of `from` into `to`,
 *  leaving any Free Peoples figures behind (Dead Men retreat). */
function retreatShadowStack(state: GameState, from: RegionId, to: RegionId): void {
  const src = state.regions[from]!, dst = state.regions[to]!;
  for (const n of SHADOW_NATIONS) {
    const u = src.units[n]; if (!u || (u.regular + u.elite) === 0) continue;
    const d = dst.units[n] ?? { regular: 0, elite: 0 }; d.regular += u.regular; d.elite += u.elite; dst.units[n] = d; delete src.units[n];
  }
  dst.nazgul += src.nazgul; src.nazgul = 0;
  const minions = src.characters.filter((c) => !COMPANION_SET.has(c));
  src.characters = src.characters.filter((c) => COMPANION_SET.has(c));
  dst.characters.push(...minions);
  for (const c of minions) if (state.characters.inPlay[c]) state.characters.inPlay[c] = to;
  captureIfEnemySettlement(state, to, 'shadow'); // a retreat that ENTERS an undefended enemy Settlement captures it (p.32)
}
/** The Dead Men's forced retreat, once its destination is known. */
export function deadMenRetreat(state: GameState, from: string, to: string): void {
  retreatShadowStack(state, from, to);
  log(state, null, 'event', `Shadow retreats to ${to}`);
}
/** Destroy the Shadow army at `region` — units recycle to reinforcements, Nazgûl
 *  return to the Sauron pool, Minions are eliminated (Dead Men's "if it cannot
 *  retreat, it is destroyed, along with any Nazgûl and Minions"). */
function destroyShadowStack(state: GameState, region: RegionId): void {
  const r = state.regions[region]!;
  for (const n of SHADOW_NATIONS) {
    const u = r.units[n]; if (!u) continue;
    state.reinforcements[n].regular += u.regular; state.reinforcements[n].elite += u.elite; delete r.units[n];
  }
  if (r.nazgul > 0) { state.reinforcements.sauron.nazgul = (state.reinforcements.sauron.nazgul ?? 0) + r.nazgul; r.nazgul = 0; }
  for (const c of r.characters.filter((c) => !COMPANION_SET.has(c))) { state.characters.eliminated.push(c); delete state.characters.inPlay[c]; }
  r.characters = r.characters.filter((c) => COMPANION_SET.has(c));
}
// The card is three steps, each the player's own call (player reports 4r2y2p2l2e3g3p1h,
// 6d31266k0u535r11, 2s1q5z4f2d0j2y16):
//  1. WHO goes: Strider/Aragorn must; each other Companion standing with him MAY
//     ("and any number of Companions") — picked on the map from his region's menu.
//  2. WHERE: Erech, Lamedon or Pelargir, clicked on the map. The move is direct (no
//     route). A Shadow Army there is ATTACKED — the Political Track reacts (Almanac) —
//     takes a die's worth of hits and must retreat, or is destroyed with its Nazgûl
//     and Minions.
//  3. HOW MANY: "You MAY then recruit UP TO three Gondor Regulars" — 0 to 3, after the
//     die is seen. Recruiting none takes no control of a Shadow-held Settlement there
//     (Almanac: control comes with the recruit).
const deadMenDest = (applied: EventTarget[]) => applied.find((a) => a.region)?.region;
register('fp-char-22', {
  // After the Shadow has taken the Dead Men's hits: the Army "must then retreat. If the
  // Army cannot retreat, it is destroyed", with its Nazgûl and Minions.
  afterEventCasualties(state, data) {
    const region = data.region as RegionId;
    if (armySide(state, region) !== 'shadow' && !state.regions[region]!.nazgul && !state.regions[region]!.characters.some((c) => !COMPANION_SET.has(c))) return;
    // "As per normal rules, an Army may not retreat into Settlement regions that are
    // enemy controlled (even if empty)" (Almanac) — a FREE region, not merely one free
    // for movement. WHERE is the Shadow's choice when there is more than one.
    // Nor into a region A Power too Great / The Power of Tom Bombadil wards (Almanac).
    const dests = REGIONS[region]!.adjacency.filter((a) => freeRegion(state, a as RegionId, 'shadow') && !shadowBarredFromRegion(state, a as RegionId)) as RegionId[];
    if (unitCount(state, region) > 0 && dests.length > 1) {
      state.pendingChoice = { owner: 'shadow', kind: 'cardRetreat', data: { from: region, dests, card: 'fp-char-22' } };
      return;
    }
    if (unitCount(state, region) > 0 && dests.length === 1) deadMenRetreat(state, region, dests[0]!);
    else { destroyShadowStack(state, region); log(state, null, 'event', `The Shadow Army in ${region} is destroyed by the Dead Men`); }
  },
  canPlay: (state) => aragornRohanOrigin(state) !== null,
  repeat: 12,
  noDone: true,
  targets(state, _side, applied = []) {
    if (applied.some((a) => a.count !== undefined)) return [];
    const dest = deadMenDest(applied);
    if (dest) {
      const max = Math.min(3, state.reinforcements.gondor.regular); // overstack trims afterwards (placeUnits)
      return Array.from({ length: max + 1 }, (_, count) => ({ count }));
    }
    const o = aragornRohanOrigin(state); if (!o) return [];
    const going = new Set(applied.map((a) => a.companion));
    const out: EventTarget[] = o.force.characters
      .filter((c) => COMPANION_SET.has(c) && c !== o.ranger && !going.has(c))
      .map((companion) => ({ companion, from: o.from }));
    for (const region of DEAD_MEN_DESTS) out.push({ companion: o.ranger, from: o.from, region, direct: true });
    return out;
  },
  applyTarget(state, _side, t, applied = []) {
    if (t.count !== undefined) {
      // 3. Recruit — and only a real recruit takes control of the Settlement.
      const region = deadMenDest(applied); if (!region || t.count <= 0) return;
      const n = Math.min(t.count, 3, state.reinforcements.gondor.regular);
      if (n <= 0) return;
      captureIfEnemySettlement(state, region, 'fp');
      const dst = state.regions[region]!;
      const u = dst.units.gondor ?? { regular: 0, elite: 0 }; u.regular += n; dst.units.gondor = u;
      state.reinforcements.gondor.regular -= n;
      log(state, null, 'event', `${sideDoes('fp', 'muster')} ${n} Gondor Regular${n === 1 ? '' : 's'} in ${region}`);
      return;
    }
    if (!t.region) return; // a "goes with him" pick: recorded, nothing moves yet
    const o = aragornRohanOrigin(state); if (!o) return;
    const region = t.region, dst = state.regions[region]!;
    // 1. Move Strider/Aragorn + the Companions chosen to go with him — picked one at a
    //    time beforehand, or named all at once as the move's `group` (the map's
    //    Companion picker, player report m6mk0a18j9oksjwf).
    for (const c of t.group ?? []) {
      if (!COMPANION_SET.has(c) || !o.force.characters.includes(c)) throw new Error(`${characterDef(c)?.name ?? c} is not standing with ${characterDef(o.ranger)?.name ?? o.ranger}.`);
    }
    const chosen = new Set([o.ranger, ...(t.group ?? []), ...applied.filter((a) => a.companion && !a.region).map((a) => a.companion!)]);
    const moving = o.force.characters.filter((c) => chosen.has(c));
    o.force.characters = o.force.characters.filter((c) => !chosen.has(c));
    dst.characters.push(...moving);
    for (const c of moving) if (state.characters.inPlay[c]) state.characters.inPlay[c] = region;
    log(state, null, 'event', `${andList(moving)} ${moving.length === 1 ? 'moves' : 'move'} ${o.from} → ${region}`);
    // 2. A Shadow Army there is attacked: a die's worth of hits, then it must retreat —
    //    destroyed (with its Nazgûl/Minions) if it cannot.
    if (armySide(state, region) === 'shadow') {
      for (const n of SHADOW_NATIONS) { const u = dst.units[n]; if (u && u.regular + u.elite > 0) onArmyAttacked(state, n, region); }
      const die = withRng(state, 'eventDice', (rng) => rng.rollDie(6));
      // The hits are logged BEFORE the casualties they cause (player report
      // 5a2d6z5y7037406d), and the Shadow chooses which units take them, like every
      // other card that rolls at an Army; the retreat follows once they are taken.
      log(state, null, 'event', `The Dead Men score ${die} hit${die === 1 ? '' : 's'} on the Shadow Army in ${region} [${die}]`);
      notify(state, `Rolled [${die}]: ${die} hit${die === 1 ? '' : 's'} on the Shadow Army in ${rName(region)}, which must then retreat — or is destroyed, with its Nazgûl and Minions, if it cannot.`, 'Dead Men of Dunharrow');
      activateOnCompanionLand(state, 'fp', moving, region);
      queueOrApplyEventCasualties(state, 'shadow', region, die, { kind: 'card', card: 'fp-char-22', data: { region } }, { card: 'fp-char-22' });
      return;
    }
    // A Companion ending his move in a friendly City wakes its Nation, as on any move.
    activateOnCompanionLand(state, 'fp', moving, region);
  },
});
// Paths of the Woses: a Rohan FP Army marches secretly to Minas Tirith — BUT "If the
// Shadow player controls or is besieging Minas Tirith, move the Army to a region
// adjacent to Minas Tirith instead. The destination region must be free for the
// purposes of army movement" (no enemy Army present, and within the stacking limit).
const wosesDestinations = (state: GameState): string[] => {
  const shadowHoldsMT = settlementController(state, 'minas-tirith') === 'shadow' || !!state.regions['minas-tirith']!.besieged;
  const dests = shadowHoldsMT ? (REGIONS['minas-tirith']!.adjacency as string[]) : ['minas-tirith'];
  return dests.filter((to) => freeForMovement(state, to, 'fp'));
};
// The origin may be "a Stronghold under siege" (printed on the card): the boxed Rohan
// garrison marches out, the siege ends behind it and the besieger takes the empty
// Stronghold. We used to offer open-field Armies only, so a garrison shut inside Helm's
// Deep — the exact position the clause is written for — had no move at all (player
// report 36323l0a702k6m17).
const wosesForce = (state: GameState, from: RegionId): Force | null => {
  const f = armyForceOf(state, from, 'fp');
  return f && forceUnitCount(f) > 0 ? f : null;
};
const wosesMoves = (state: GameState): EventTarget[] => {
  const out: EventTarget[] = [];
  const dests = wosesDestinations(state);
  for (const from of ROHAN) {
    const force = wosesForce(state, from as RegionId);
    if (!force) continue;
    for (const to of dests) {
      // `direct: true` — the card says "DIRECTLY to Minas Tirith": no route, nothing
      // entered on the way, and no path for the player to trace on the map.
      // No stacking test here. "Free for the purposes of army movement" is about enemy
      // Armies (p.10), and the stacking limit is settled at the END of the action (p.26)
      // — as it is for an Army die and for every other card move. We used to require the
      // WHOLE Rohan Army to fit beside the garrison, so with a well-held Minas Tirith the
      // card could not be played at all, not even to send the part that fits (p.28: a
      // card move may split the Army) — player report u4sk4hbvc4vjzrz3.
      if (to !== from) out.push({ from, to, direct: true });
    }
  }
  return out;
};
/** Whether some Paths of the Woses move lands the WHOLE Rohan Army inside the stacking
 *  limit. The card is playable either way; the AI only plays it when this holds, so it
 *  never marches units in just to remove them. */
export const wosesMoveFits = (state: GameState, from: RegionId, to: RegionId): boolean => {
  const force = wosesForce(state, from);
  return !!force && forceUnitCount(force) + unitCount(state, to) <= STACKING_LIMIT;
};
export const wosesFitsWhole = (state: GameState): boolean => wosesMoves(state).some((t) => wosesMoveFits(state, t.from!, t.to!));
register('fp-str-11', {
  canPlay: (state) => isAtWar(state, 'rohan') && wosesMoves(state).length > 0,
  targets: (state) => wosesMoves(state),
  applyTarget(state, _side, t) {
    // No Companion clause: this card moves "a Free Peoples Army from any one Rohan
    // region", full stop — the Companion requirement belongs to Through a Day and a
    // Night ("the Army containing the Companion(s)"), and was wrongly copied onto this
    // card, refusing perfectly legal splits with the OTHER card's name on the message
    // (player report 1b1c5q54732v1a22).
    const wasBesieged = !!state.regions[t.from!]!.besieged;
    moveAllUnits(state, t.from!, t.to!, 'fp', t.move, t.path, undefined, true); // "DIRECTLY to Minas Tirith"
    // A garrison that marches out leaves the Stronghold undefended with the besieging
    // Army already standing in the region, so it falls to the besieger. A split that
    // leaves units behind keeps the siege on: captureIfEnemySettlement checks for a
    // live garrison and does nothing then.
    if (wasBesieged) captureIfEnemySettlement(state, t.from! as RegionId, 'shadow'); },
});
// Through a Day and a Night: move an FP Army containing a Companion up to 2 regions.
const DAY_NIGHT_RANGE = 2;
function dayNightMoves(state: GameState): EventTarget[] {
  const out: EventTarget[] = [];
  for (const from of Object.keys(state.regions)) {
    if (armySide(state, from) !== 'fp' || !state.regions[from]!.characters.some((c) => COMPANION_SET.has(c))) continue;
    // "The regions must be free for the purposes of Army movement" — every region on
    // the way, not just the landing. Plain distance let this Army walk THROUGH a Shadow
    // Army: Lórien → Moria with Shadow units standing in between (player report
    // y1hvvsejg6wgibm0).
    // Strict, as for the Shadow move cards: this target is a whole-Army move.
    const reach = cardMoveReach(state, from as RegionId, 'fp', ownNationsIn(state, from as RegionId, 'fp'), DAY_NIGHT_RANGE, false);
    for (const to of reach.keys()) {
      if (out.length >= 120) return out; // high cap: list ALL legal card-moves (never hide a legal move)
      // No stacking pre-filter - the Almanac gives this card the same "merge over the
      // limit, resolve after the movement" allowance as the Shadow move cards.
      if (freeForMovement(state, to, 'fp')) out.push({ from, to, range: DAY_NIGHT_RANGE });
    }
    // Out and BACK. The Almanac's "cannot end movement in the region that it started
    // from" belongs to The Shadow Lengthens and Shadows Gather, whose destination must
    // hold another Shadow Army; this card "does not require the presence of an Army in
    // the destination region", and a round trip still takes the empty Settlement it
    // passes through (player report 6z2m220l620p5r0g). Offered when there is a first
    // step to take AND a way back in — the same quiet-route search the move itself runs:
    // a passive North Regular in a besieging Army outside Dol Guldur could step out but
    // never re-enter Sauron's region, so the round trip was offered and then refused
    // (soak: seed 101423, human-like FP).
    if (reach.size > 0 && out.length < 120
      && quietCardPath(state, from as RegionId, from as RegionId, 'fp', ownNationsIn(state, from as RegionId, 'fp'), DAY_NIGHT_RANGE).length > 0) {
      out.push({ from, to: from, range: DAY_NIGHT_RANGE });
    }
  }
  return out;
}
register('fp-str-12', {
  canPlay: (state) => dayNightMoves(state).length > 0,
  targets: dayNightMoves,
  applyTarget(state, _side, t) {
    // "Move the Army containing the Companion(s)": a split may leave units behind, but
    // "at least one Companion must move along with the Army" (Almanac) — this card let
    // the Army march off and leave them all at home (player report 0c2d6s4y07386h19).
    // The clause is this card's alone.
    // The escort is a rule of the shared Army-movement rules (escortCompanion), the one
    // the picker asks before the click.
    if (t.move) {
      const escort = armySelectionReason(state, { kind: 'move', side: 'fp', force: figureForce(state, t.from! as RegionId, 'fp'), escortCompanion: 'Through a Day and a Night' }, t.move);
      if (escort) throw new Error(escort);
    }
    moveAllUnits(state, t.from!, t.to!, 'fp', t.move, t.path, DAY_NIGHT_RANGE); },
});

// --- Recruit / muster cards in named or chosen regions -----------------------
// Pits of Mordor: recruit 2 Sauron Regulars in each of three Sauron Strongholds.
// Pits of Mordor: 2 Sauron Regulars in each of three DIFFERENT Sauron Strongholds —
// the player CHOOSES which three (there are 6), rather than the first three found.
const pitsStrongholds = (state: GameState): string[] => Object.keys(state.regions).filter((id) => {
  const def = REGIONS[id]!;
  return def.nation === 'sauron' && def.settlement === 'Stronghold' && settlementController(state, id) === 'shadow' && hasEventRoom(state, id, 'shadow');
});
register('sh-str-24', {
  repeat: 3,
  noDone: true, // mandatory to the maximum extent — Almanac (player report 4f0y2f2r4k315b68)
  canPlay: (state) => isAtWar(state, 'sauron') && (state.reinforcements.sauron as { regular: number }).regular > 0 && pitsStrongholds(state).length > 0,
  targets: (state, _side, applied = []) => {
    if (state.reinforcements.sauron.regular <= 0) return []; // pool spent: the card resolves
    const used = new Set(applied.map((a) => a.region));
    return pitsStrongholds(state).filter((r) => !used.has(r)).map((region) => ({ region, mode: 'recruit' as const }));
  },
  // placeForce, not recruit(): recruit() refuses the whole pair when only one Regular
  // (or one space) is left, but the card recruits to the maximum extent possible (p.23).
  applyTarget: (state, _side, t) => placeForce(state, 'sauron', t.region!, { regular: followOptions.countedRecruits && t.count ? t.count : 2 }),
});
// Musterings of Long-planned War: 5 Southrons in Gorgoroth + 5 Sauron in Nurn.
register('sh-str-23', {
  // Like the other named-region Shadow recruits, it needs a Regular it can actually
  // place — otherwise it spent a die and the card on empty pools (player report 0n0p2x0n3u6o0b6i).
  canPlay: (state) => allAtWar(state, SHADOW_NATIONS)
    && (canPlaceIn(state, 'southrons', 'gorgoroth', 'regular') || canPlaceIn(state, 'sauron', 'nurn', 'regular')),
  apply(state) {
    placeUnits(state, 'southrons', 'gorgoroth', 5, 0);
    placeUnits(state, 'sauron', 'nurn', 5, 0);
  },
});
// Return of the Witch-king: move the Witch-king to Angmar + recruit there.
register('sh-str-12', {
  canPlay: (state) => characterInPlay(state, 'witch-king'),
  apply(state) {
    // Take him from wherever he stands — a besieged Shadow Stronghold keeps him in its
    // siege box, and searching the open field alone left him there while a second
    // Witch-king appeared in Angmar (player report 3y2y1w091o1c3o57).
    const from = findCharacterRegion(state, 'witch-king');
    if (from) {
      const f = figureForce(state, from, 'shadow');
      const i = f.characters.indexOf('witch-king');
      if (i >= 0) f.characters.splice(i, 1);
    }
    figureForce(state, 'angmar', 'shadow').characters.push('witch-king');
    if (state.characters.inPlay['witch-king']) state.characters.inPlay['witch-king'] = 'angmar';
    // The move and the recruit log on their own lines, in the die formats (player
    // report 5k4d0l51525y1m45); placeUnits logs the muster.
    if (from && from !== 'angmar') log(state, null, 'army', `witch-king moves ${from} → angmar`);
    placeUnits(state, 'sauron', 'angmar', 2, 1);
  },
});

// --- Recruit + draw / upgrade cards ------------------------------------------
// House of the Stewards: recruit a Gondor unit (R or E) with Boromir + draw 2 Strategy.
const stewardsTargets = (state: GameState): EventTarget[] => {
  const r = findCharacterRegion(state, 'boromir'); if (!r) return [];
  // Room is measured where the unit would actually land: the boxed garrison (5) when
  // Boromir is shut inside a besieged Stronghold, the open field (10) otherwise —
  // the same seam placeUnits recruits through (p.28 opens Event-card recruiting to
  // a besieged Stronghold).
  const dest = eventRecruitTarget(state, r as RegionId, 'fp'); if (!dest) return [];
  const pool = state.reinforcements.gondor; const room = dest.limit - forceUnitCount(dest.force);
  const o: EventTarget[] = [];
  if (room > 0 && pool.regular > 0) o.push({ nation: 'gondor', region: r, figure: 'regular', slot: 0 });
  if (room > 0 && pool.elite > 0) o.push({ nation: 'gondor', region: r, figure: 'elite', slot: 0 });
  return o;
};
register('fp-char-23', {
  // Printed precondition: "Play if Boromir is in a GONDOR region" — anywhere else
  // (Rohan, Rivendell, …) doesn't qualify.
  // Nothing else gates it: with no Gondor unit left to recruit (or no room) the card
  // still plays for its two Strategy cards — effects apply "to the maximum extent
  // possible" (p.22; player report 2h042a1d0k5z4p23, Boromir in Osgiliath with the
  // Gondor reinforcements spent). The recruit step simply offers nothing.
  // The draw is only a reason while the Strategy deck holds a card (report
  // 4p541q1s710v204k); with it empty the recruit has to be live.
  canPlay(state) {
    const r = findCharacterRegion(state, 'boromir');
    return !!r && REGIONS[r]!.nation === 'gondor' && (fpStrategyLeft(state) || stewardsTargets(state).length > 0);
  },
  targets: (state) => stewardsTargets(state),
  applyTarget(state, _s, t) { placeUnits(state, 'gondor', t.region!, t.figure === 'elite' ? 0 : 1, t.figure === 'elite' ? 1 : 0); },
  finalize(state) { drawCard(state, 'fp', 'strategy'); drawCard(state, 'fp', 'strategy'); },
});
// Kindred of Glorfindel: recruit an Elven unit (R or E) in Rivendell + draw 1 Strategy.
register('fp-str-21', recruitChoiceCard('fp', [{ nation: 'elves', region: 'rivendell' }], { then: (s) => drawCard(s, 'fp', 'strategy'), thenLive: fpStrategyLeft }));
// Swords in Eriador: a North unit (R or E) in the Shire + a Dwarven unit (R or E) in Ered Luin, then draw.
register('fp-str-20', recruitChoiceCard('fp', [{ nation: 'north', region: 'the-shire' }, { nation: 'dwarves', region: 'ered-luin' }], { then: (s) => drawCard(s, 'fp', 'strategy'), thenLive: fpStrategyLeft }));
// The Grey Company: in Strider's Army, upgrade one Regular to an Elite.
// The Grey Company: in Strider/Aragorn's Army, upgrade one Regular to an Elite of the
// SAME Nation — the player CHOOSES which Nation (his Army can hold several).
const greyCompanyRegion = (state: GameState): string | null => findCharacterRegion(state, 'strider') ?? findCharacterRegion(state, 'aragorn');
// His Army is wherever he stands in the region: the siege box when he is shut inside a
// besieged Stronghold, the open field otherwise (player report 4a643h5l3p664m23 — the
// card found no Regulars to upgrade while Strider was besieged).
const greyCompanyForce = (state: GameState, r: string): Force | null => armyForceOf(state, r as RegionId, 'fp');
const greyCompanyNations = (state: GameState, r: string): Nation[] =>
  (Object.entries(greyCompanyForce(state, r)?.units ?? {}) as [string, { regular: number; elite: number }][])
    .filter(([n, u]) => isFpNation(n) && u.regular > 0 && state.reinforcements[n as Nation].elite > 0)
    .map(([n]) => n as Nation);
register('fp-char-24', {
  // The card's PRINTED condition is "Play if Strider/Aragorn is with a Free Peoples
  // Army" — and its second clause, "Then, draw two Strategy Event cards", stands alone.
  // Requiring an upgradeable Regular as well refused the card in a position where the
  // draw was still a perfectly good reason to play it (p.23: effects apply "to the
  // maximum extent possible"; the Almanac says the same of King Brand's Men's draw).
  // Report 476n3s6q0c1i2c2w. The draw needs a card left in the Strategy deck, though;
  // with it empty the upgrade has to be live (report 4p541q1s710v204k).
  canPlay: (state) => { const r = greyCompanyRegion(state); const f = r ? armyForceOf(state, r as RegionId, 'fp') : null;
    return !!f && forceUnitCount(f) > 0 && (fpStrategyLeft(state) || greyCompanyNations(state, r!).length > 0); },
  targets: (state) => { const r = greyCompanyRegion(state); return r ? greyCompanyNations(state, r).map((nation) => ({ nation, region: r, figure: 'elite' as const })) : []; },
  applyTarget(state, _side, t) {
    const u = greyCompanyForce(state, t.region!)?.units[t.nation!];
    if (!u || u.regular <= 0) return;
    u.regular--; u.elite++;
    // The card says ELIMINATE the Regular, and a Free Peoples unit that is eliminated
    // is a casualty — it leaves the game rather than returning to reinforcements.
    // (Almanac, "The Grey Company": "it goes into casualties, and not into
    // reinforcements"; player report 06295o08124a2l57 — we were handing the Regular
    // back to be recruited again.)
    state.reinforcements[t.nation!].elite--;
  },
  finalize(state) { drawCard(state, 'fp', 'strategy'); drawCard(state, 'fp', 'strategy'); }, // "Then, draw two Strategy Event cards."
});

// --- Action-die manipulation --------------------------------------------------
// Mirror of Galadriel: turn an unused FP Character die into a Will of the West.
// Strengthened play condition (the card prints none): playable when either clause can
// do something — a Character die will still be unused after paying for the card (the
// last one can't pay AND be converted; the adapter pays with an Event/Will die then),
// or the Fellowship is in an unconquered Lórien with Corruption to heal (player
// report 1254046v376z4x4o: it used to demand a Character die even for the heal).
const mirrorHeals = (state: GameState): boolean =>
  state.fellowship.location === 'lorien' && settlementController(state, 'lorien') !== 'shadow' && state.fellowship.corruption > 0;
/** The dice that may pay for Mirror of Galadriel: a Character, Event or Will die that
 *  leaves a Character die behind to convert — or any of them when the Lórien heal
 *  alone makes the card worth playing. Paying with the LAST Character die used to be
 *  accepted (and the card did nothing), and the die picker offered it (player reports
 *  3r1l6z5k6v3s3o23, 52056m29415s3q6f). In the order the engine prefers them. */
export function mirrorPayFaces(state: GameState): DieFace[] {
  const pool = state.dice.fp;
  const chars = pool.filter((f) => f === 'character').length;
  return (['character', 'event', 'will'] as DieFace[]).filter((f) => pool.includes(f)
    && (mirrorHeals(state) || chars - (f === 'character' ? 1 : 0) >= 1));
}
register('fp-char-13', {
  canPlay: (state) => mirrorPayFaces(state).length > 0
    // The Ents Awake's free play spends no die, so any Character die is convertible.
    || (!!state.flags.fpFreeCharEventThisTurn && (state.dice.fp.includes('character') || mirrorHeals(state))),
  apply(state) {
    const i = state.dice.fp.indexOf('character');
    if (i >= 0) state.dice.fp[i] = 'will';
    if (state.fellowship.location === 'lorien' && settlementController(state, 'lorien') !== 'shadow') heal(state, 1);
  },
});
// The Day Without Dawn: discard all unused FP Will-of-the-West dice.
register('sh-str-04', {
  canPlay: (state) => allAtWar(state, SHADOW_NATIONS) && state.dice.fp.includes('will'),
  apply(state) {
    const kept = state.dice.fp.filter((f) => f !== 'will');
    const removed = state.dice.fp.length - kept.length;
    state.dice.fp = kept;
    // Immediate card effects carry no card-name prefix, in the present tense (player
    // report 2p395t5k565r5o61).
    // The card as the subject (player report dhn5yj4qhap86d26).
    log(state, null, 'event', `The Day Without Dawn discards ${removed} Free Peoples Will of the West ${removed === 1 ? 'die' : 'dice'}`);
  },
});

// --- Direct-damage event cards (roll dice -> hits on an Army) ----------------
// The Ents Awake (Treebeard/Huorns/Entmoot): hit the Shadow Army in Orthanc.
// Printed precondition is ONLY "Gandalf the White is in play and a Companion is in
// Fangorn" — playable with Orthanc empty too (report: "it won't let me play the
// card"), where the card text's other clause fires instead: "If Saruman is in
// Orthanc without a Shadow Army, eliminate him."
for (const id of ['fp-char-19', 'fp-char-20', 'fp-char-21']) {
  register(id, {
    canPlay: (state) => {
      if (!characterInPlay(state, 'gandalf-white')) return false; // "Gandalf the White is in play"
      if (!state.regions['fangorn']!.characters.some((c) => COMPANION_SET.has(c))) return false;
      // Strengthened play condition: the printed precondition can be met with nothing
      // for the Ents to do — no Shadow Army in Orthanc, no Saruman there, and Gandalf
      // the White too far away to grant the free card. Played then, it rolls three dice
      // at an empty Stronghold and burns an Action die and the card (player report
      // 0o183f33230m5g4v). Any ONE of the three live clauses is enough; in particular
      // Saruman alone in Orthanc still makes it playable (report 4u10).
      const force = armyForceOf(state, 'orthanc', 'shadow');
      if (force && forceUnitCount(force) > 0) return true;
      const orthanc = state.regions['orthanc']!;
      if (orthanc.characters.includes('saruman') || !!orthanc.siegeBox?.characters.includes('saruman')) return true;
      const gw = findCharacterRegion(state, 'gandalf-white');
      if (!gw || !(gw === 'fangorn' || REGIONS[gw]!.nation === 'rohan')) return false;
      // The free-card clause is only worth a die if there IS another Character card to
      // play with it.
      return state.cards.fp.hand.some((c) => c !== id && EVENT_BY_ID[c]?.deck === 'Character');
    },
    apply(state) {
      const orthanc = state.regions['orthanc']!;
      const freeChar = () => {
        // If Gandalf the White is in Fangorn or a Rohan region, the FP may play one more
        // Character Event card without an Action die (consumed in the next playEvent).
        const gw = findCharacterRegion(state, 'gandalf-white');
        if (gw && (gw === 'fangorn' || REGIONS[gw]!.nation === 'rohan')) {
          state.flags.fpFreeCharEventThisTurn = true;
          // "...you may IMMEDIATELY play another Character Event card" — the prompt is
          // raised by advance() once the card's own casualty choice (if any) is
          // settled, BEFORE the Shadow acts (player report 3n1e6o226t0f541b: the
          // follow-up used to wait for the FP's next action, handing the Shadow a turn
          // in between).
          state.flags.fpFreeCharEventPrompt = true;
          // No log line of its own for the OFFER — nothing has happened yet (player
          // report 44356n1p2p07390m). The free play (or the decline) is logged when it
          // happens, and it is THAT line which names Gandalf the White, not this card's
          // own play (player report 4m295f1w2253720d).
        }
      };
      // A BESIEGED Army is still IN its region (p.31) — only its units sit in the
      // Stronghold Box. Reading the open field alone made the card a dead letter
      // exactly when the Ents matter most: with the Free Peoples besieging Orthanc,
      // the Isengard garrison and Saruman were in the box, so the card reported
      // "Orthanc holds no Shadow Army" and burned a die plus the card (player report
      // 4u10: "0r, 1e, Saruman didn't count"). Same fix as Dreadful Spells.
      const force = armyForceOf(state, 'orthanc', 'shadow');
      if (!force) {
        // No Shadow Army: Saruman alone in Orthanc is eliminated (card text) —
        // whether he stands in the open field or sits alone inside the Stronghold.
        const box = orthanc.siegeBox;
        const holder = orthanc.characters.includes('saruman') ? orthanc
          : (box?.characters.includes('saruman') ? box : null);
        if (holder) {
          holder.characters.splice(holder.characters.indexOf('saruman'), 1);
          state.characters.eliminated.push('saruman');
          delete state.characters.inPlay['saruman'];
          log(state, null, 'event', 'Saruman falls before the Ents'); // active voice, like the other card kills (report 3p4i5t375f5d5w2n)
        } else {
          log(state, null, 'event', 'The Ents march on Orthanc but find it empty');
        }
        freeChar();
        return;
      }
      // Snapshot Nazgûl + Minions before casualties: when the Army is destroyed the
      // card wants them eliminated with it — carried into the casualty follow-up.
      const boxed = force !== orthanc;
      const naz0 = force.nazgul;
      const minionsHere = force.characters.filter((c) => MINIONS.includes(c));
      // With a Shadow Army in Orthanc each of these cards is an "attack" and so
      // affects the Political Track (Almanac, "The Ents Awake"; p.35) — same as Dead
      // Men of Dunharrow. With no Army (Saruman alone) it is not.
      for (const n of SHADOW_NATIONS) { const u = force.units[n]; if (u && u.regular + u.elite > 0) onArmyAttacked(state, n, 'orthanc'); }
      const roll = rollDiceFaces(state, 3, 4);
      const hits = roll.hits;
      log(state, null, 'event', rollLine('The Ents score', roll, 'the Shadow Army in Orthanc'));
      rollNotice(state, EVENT_BY_ID[id]?.name ?? 'The Ents Awake', roll, 4, 'the Shadow Army in Orthanc');
      freeChar();
      // Shadow chooses how the Orthanc Army absorbs the hits (Regulars vs Elites);
      // if the Army is wiped, its Nazgûl recycle and its Minions are eliminated.
      queueOrApplyEventCasualties(state, 'shadow', 'orthanc', hits, { kind: 'entsAwake', region: 'orthanc', naz0, minions: minionsHere, boxed }, { card: id });
    },
  });
}
// Faramir's Rangers: CHOOSE a Shadow Army in Osgiliath/N./S. Ithilien, roll 3 dice
// (hit on 5+); then, if an FP Army is in Osgiliath, recruit one Gondor unit (R or E)
// AND one Gondor Leader there.
// The two halves stand alone. The card carries no "Play if" line, and the rulebook
// (p.23) says a card whose effects "cannot be fully applied ... can still be played,
// and its effects are applied to the maximum extent possible"; the Almanac spells it
// out for this card — "may be used if no Shadow Army is in North Ithilien or South
// Ithilien just to perform the final recruitment action, but only if a Free Peoples
// Army is currently standing in Osgiliath". Player report: with no Shadow Army in
// Ithilien the card was locked out of the hand entirely.
const FARAMIR_REGIONS = ['osgiliath', 'south-ithilien', 'north-ithilien'];
const faramirStrikes = (state: GameState): string[] => FARAMIR_REGIONS.filter((r) => armySide(state, r) === 'shadow');
/** The Osgiliath half: one Gondor unit (R or E) — only while an FP Army holds it. */
const faramirRecruits = (state: GameState): EventTarget[] => {
  if (armySide(state, 'osgiliath') !== 'fp' || !recruitable(state, 'fp', 'osgiliath')) return [];
  const pool = state.reinforcements.gondor, room = 1; // a full stack still recruits (see placeUnits)
  const o: EventTarget[] = [];
  if (room > 0 && pool.regular > 0) o.push({ nation: 'gondor', region: 'osgiliath', figure: 'regular', slot: 1 });
  if (room > 0 && pool.elite > 0) o.push({ nation: 'gondor', region: 'osgiliath', figure: 'elite', slot: 1 });
  return o;
};
/** ...and one Gondor Leader with it (no choice to make, so it isn't a target step).
 *  Leaders don't count against stacking, so this can land even when the unit can't. */
const faramirLeader = (state: GameState): void => {
  if (armySide(state, 'osgiliath') !== 'fp' || !recruitable(state, 'fp', 'osgiliath')) return;
  placeForce(state, 'gondor', 'osgiliath', { leader: 1 }); // logs what landed
};
register('fp-str-06', {
  canPlay: (state) => faramirStrikes(state).length > 0
    || (faramirRecruits(state).length > 0
      || (armySide(state, 'osgiliath') === 'fp' && recruitable(state, 'fp', 'osgiliath') && state.reinforcements.gondor.leader > 0)),
  repeat: 2, // the attack target, then the Gondor recruit
  noDone: true, // "Then … recruit" is not optional — no stopping after the strike
  targets(state, _side, applied = []) {
    // The strike, when there is something in Ithilien/Osgiliath to shoot at...
    if (applied.length === 0 && faramirStrikes(state).length > 0) return faramirStrikes(state).map((region) => ({ region }));
    // ...then the Osgiliath recruit, once.
    if (applied.some((t) => t.figure)) return [];
    return faramirRecruits(state);
  },
  applyTarget(state, _side, t) {
    if (t.figure) {
      placeUnits(state, 'gondor', t.region!, t.figure === 'elite' ? 0 : 1, t.figure === 'elite' ? 1 : 0); // logs
      return;
    }
    const roll = rollDiceFaces(state, 3, 5);
    // The roll is logged before the casualties it causes.
    log(state, null, 'event', rollLine("Faramir's Rangers score", roll, `the Shadow Army in ${t.region}`));
    rollNotice(state, "Faramir's Rangers", roll, 5, `the Shadow Army in ${rName(t.region!)}`);
    // The Shadow chooses which units absorb the hits, as with Dreadful Spells (report
    // 29395e6o1y6r4y5e). Not an "attack": the Nazgûl and Minions with the Army are
    // untouched even if every unit falls (Almanac). No siege case here.
    queueOrApplyEventCasualties(state, 'shadow', t.region!, roll.hits, undefined, { spare: true, card: 'fp-str-06' });
  },
  // Leader-only case: nothing to strike and no Gondor unit placeable leaves no target to
  // choose. That used to skip `finalize` entirely (it only ran off the eventTarget path)
  // and the Leader was placed from `apply` instead; playEvent now finalizes a card that
  // resolves with no targets, so the one call covers both routes.
  finalize(state) { faramirLeader(state); },
});
// The Eagles are Coming!: eliminate Nazgûl near an FP Army containing a Companion.
// Two choices, each its owner's (player reports 0q032a5d3o2s0l49, 3e624i0y1v4p2o2c):
// WHICH Nazgûl the Eagles strike is the Free Peoples' (the card names no target — it
// used to take the first qualifying pair), and WHERE the survivors fly is the
// Shadow's: they "must all be moved together (by the Shadow player) to another
// uncaptured Sauron Stronghold" (Almanac) — it used to be the first one in the list.
const eaglesTargets = (state: GameState): RegionId[] =>
  [...new Set(fpArmyNearNazgul(state).filter(([fp]) => eaglesArmy(state, fp)).map(([, sh]) => sh as RegionId))];
/** Where the survivors may go: an uncaptured Sauron Stronghold — besieged by the Free
 *  Peoples or not — other than the region struck (Almanac). */
const eaglesRefuges = (state: GameState, struck: string): RegionId[] =>
  SAURON_STRONGHOLDS.filter((r) => r !== struck && settlementController(state, r) === 'shadow') as RegionId[];
/** Fly the surviving Nazgûl from `from` to `dest` (a besieged refuge's garrison box). */
export function eaglesFlee(state: GameState, from: string, dest: string): void {
  const f = armyForceOf(state, from as RegionId, 'shadow') ?? state.regions[from]!;
  const n = f.nazgul;
  if (n <= 0) return;
  figureForce(state, dest as RegionId, 'shadow').nazgul += n; f.nazgul = 0;
  log(state, null, 'event', `The Eagles drive ${n} Nazgûl ${from} → ${dest}`);
}
register('fp-char-18', {
  canPlay: (state) => eaglesTargets(state).length > 0,
  targets: (state, _side, applied = []) => (applied.length ? [] : eaglesTargets(state).map((region) => ({ region }))),
  applyTarget(state, _side, t) {
    const sh = t.region!;
    if (!eaglesTargets(state).includes(sh as RegionId)) throw new Error('The Eagles can strike only Nazgûl with a Shadow Army next to, or with, a Free Peoples Army that has a Companion.');
    const shf = armyForceOf(state, sh, 'shadow') ?? state.regions[sh]!; // may be a boxed garrison
    // The Witch-king is not a Nazgûl for this card: no die for him, and he stays put.
    const eagleRoll = rollDiceFaces(state, shf.nazgul, 5);
    const kills = eagleRoll.hits;
    eliminateNazgul(state, sh, kills);
    const survivors = shf.nazgul;
    const refuges = eaglesRefuges(state, sh);
    // Active voice, like the other ranged-attack cards (player report 6b495o0r1x585s35).
    log(state, null, 'event', `The Eagles strike down ${kills} Nazgûl in ${sh} [${eagleRoll.dice.join(' ')}]`);
    notify(state, `Rolled [${eagleRoll.dice.join(' ')}], hitting on 5+: ${kills === 0 ? 'no Nazgûl' : `${kills} Nazgûl`} struck down in ${rName(sh)}${survivors > 0 && refuges.length ? `; the ${survivors} left must fly to a Sauron Stronghold` : ''}.`, 'The Eagles are Coming!');
    if (survivors <= 0 || !refuges.length) return;
    if (refuges.length === 1) { eaglesFlee(state, sh, refuges[0]!); return; }
    state.pendingChoice = { owner: 'shadow', kind: 'eaglesRefuge', data: { from: sh, count: survivors, refuges } };
  },
});
// Dreadful Spells (Shadow): hit an FP Army adjacent to/with a Nazgûl force.
// WHICH Free Peoples Army is the Shadow player's call — the card names no target, so
// the engine used to fire at whichever qualifying Army came first in region order
// (a besieging force at Minas Tirith could find itself hitting Lórien instead).
// The Nazgûl force behind the spell is NOT a choice: more Nazgûl is strictly more
// dice at the chosen target, so the fullest adjacent stack is picked mechanically.
const dreadfulSpellsTargets = (state: GameState): string[] =>
  [...new Set(fpArmyNearNazgul(state, true).map(([fp]) => fp))];
// The Witch-king counts toward (and can alone supply) the dice: the FAQ makes him
// a Nazgûl for card references unless the text says 'Minion' (player report: '2N
// there (I had 3, counting the WK)' — the reporter was right, we rolled one short).
const dreadfulSpellsCaster = (state: GameState, fp: string): { region: string; nazgul: number; wk: boolean } | null =>
  fpArmyNearNazgul(state, true)
    .filter(([f]) => f === fp)
    .map(([, sh]) => {
      const force = armyForceOf(state, sh, 'shadow') ?? state.regions[sh]!;
      const wk = force.characters.includes('witch-king');
      return { region: sh, nazgul: force.nazgul + (wk ? 1 : 0), wk };
    })
    .sort((a, b) => b.nazgul - a.nazgul)[0] ?? null;
/** The most Nazgûl (the Witch-king counting) any Dreadful Spells target would roll for
 *  — for the AI, which holds the card while that is small. */
export const dreadfulSpellsBestDice = (state: GameState): number =>
  Math.max(0, ...dreadfulSpellsTargets(state).map((fp) => Math.min(5, dreadfulSpellsCaster(state, fp)?.nazgul ?? 0)));
register('sh-char-19', {
  canPlay: (state) => dreadfulSpellsTargets(state).length > 0,
  targets: (state) => dreadfulSpellsTargets(state).map((region) => ({ region })),
  applyTarget(state, _side, t) {
    const fp = t.region!;
    // While following: the casting Army the followed game's player chose (t.from; followOptions.dreadfulFrom).
    const chosen = followOptions.dreadfulFrom && t.from ? fpArmyNearNazgul(state, true).find(([f, sh]) => f === fp && sh === t.from) : undefined;
    const caster = chosen ? (() => {
      const force = armyForceOf(state, t.from!, 'shadow') ?? state.regions[t.from!]!;
      const wk = force.characters.includes('witch-king');
      return { region: t.from!, nazgul: force.nazgul + (wk ? 1 : 0), wk };
    })() : dreadfulSpellsCaster(state, fp);
    if (!caster) return;
    const roll = rollDiceFaces(state, Math.min(5, caster.nazgul), 5);
    const hits = roll.hits;
    log(state, null, 'event', rollLine('Dreadful Spells scores', roll, `the Free Peoples Army in ${fp}`));
    rollNotice(state, 'Dreadful Spells', roll, 5, `the Free Peoples Army in ${rName(fp)}`);
    // A besieged garrison is a legal target (Almanac, "Dreadful Spells" C 19), but the
    // card is NOT an "attack": Companions are unaffected even if the Army around them
    // is wiped out — in the open field or inside the Stronghold, which then falls to
    // the besiegers with the Companions stepping out (the shared `spare` strike).
    // The Free Peoples choose which units absorb the hits.
    queueOrApplyEventCasualties(state, 'fp', fp, hits, undefined, { spare: true, card: 'sh-char-19' });
  },
});

// --- Shadow: extra Hunt cards (draw a tile; skip Eye / FP-special) -----------
for (const id of ['sh-char-05', 'sh-char-06', 'sh-char-07']) { // Orc Patrol / Isildur's Bane / Foul Thing
  register(id, {
    canPlay: (state) => !fellowshipInFpSettlement(state),
    // Name the card in the FP's damage prompt (a no-roll tile draw is otherwise
    // indistinguishable from a normal Hunt — player report). Isildur's Bane
    // additionally bars all damage reduction ("may not be reduced in any way");
    // Foul Thing from the Deep forces a RANDOM Companion casualty first (card text;
    // player report: it resolved as a plain extra Hunt).
    apply(state) { extraHunt(state, { source: EVENT_BY_ID[id]?.name ?? id, noReduce: id === 'sh-char-06', forceRandomCasualty: id === 'sh-char-07' }); },
  });
}

// --- Stormcrow: set back an FP Nation (with the Fellowship/a Companion) + a loss.
// When more than one Nation qualifies, the SHADOW player chooses which (Almanac:
// "the Shadow Player chooses the Nation that will be moved back"); it used to take the
// first match silently (player report 2r3060480g063o5c). The Free Peoples then choose
// the Leader or unit to lose — raised in finalize so that choice survives the card's
// own cleanup.
register('sh-str-06', {
  canPlay: (state) => stormcrowNations(state).length > 0,
  targets: (state, _side, applied) => (applied?.length ? [] : stormcrowNations(state).map((nation) => ({ nation }))),
  applyTarget(state, _side, t) {
    const n = t.nation!;
    // No card prefix on an immediate effect (report 5x412l1p0k3t4l3o); worded like an
    // advance, "Rohan withdraws one step from war (1 → 2)" (report 2x5b19454s6e0c69).
    const was = state.nations[n].step;
    state.nations[n].step = Math.min(3, was + 1); // move back one step
    const ns = nationSubject(n);
    log(state, null, 'event', `${ns.name} ${ns.plural ? 'withdraw' : 'withdraws'} one step from war (${was} → ${state.nations[n].step})`);
  },
  finalize(state, _side, applied) {
    const n = applied[0]?.nation; if (!n) return;
    const hasUnit = Object.keys(state.regions).some((id) => { const u = figureForce(state, id, 'fp').units[n]; return !!u && (u.regular > 0 || u.elite > 0); });
    // A Palantír of Orthanc draw is owed only at the end of the Action, so it comes
    // after this loss by itself (advance).
    if (hasUnit) state.pendingChoice = { owner: 'fp', kind: 'stormcrowLoss', data: { nation: n } };
  },
});
/** Every FP Nation, not yet At War, whose borders hold the Fellowship or a Companion. */
export function stormcrowNations(state: GameState): Nation[] {
  const inRegion = (id: string): Nation | null => {
    const def = REGIONS[id]!; const n = def.nation as Nation | null;
    return n && isFpNation(n) && state.nations[n].step > 0 ? n : null;
  };
  const out = new Set<Nation>();
  const fellow = inRegion(state.fellowship.location);
  if (fellow) out.add(fellow);
  // A Companion shut inside a besieged Stronghold is still inside that Nation's
  // borders (player report 1u162l3949361146), so the siege box counts too.
  for (const id of Object.keys(state.regions)) {
    const r = state.regions[id]!;
    if ([...r.characters, ...(r.siegeBox?.characters ?? [])].some((c) => COMPANION_SET.has(c))) { const n = inRegion(id); if (n) out.add(n); }
  }
  return [...out];
}

// --- Special Hunt tiles: the card brings a tile "into play"; it joins the Hunt
//     Pool only once the Fellowship is on the Mordor Track (rules-spec §11). ---
for (const id of ['fp-char-01', 'fp-char-02', 'fp-char-03', 'fp-char-04', 'sh-char-01', 'sh-char-02', 'sh-char-03', 'sh-char-04']) {
  register(id, {
    apply(state) {
      const h = state.hunt;
      if (h.specialsInPlay.includes(id) || h.specialsInPool.includes(id) || (h.specialsDrawn ?? []).includes(id)) return;
      // Said only when the tile actually joins the Hunt Pool — here on the Mordor
      // Track, otherwise when the Fellowship enters Mordor (enterMordor). "now in
      // play" read as if it could already be drawn (player report 18484h0l522h542m).
      if (state.fellowship.mordor !== null) {
        h.specialsInPool.push(id);
        log(state, null, 'event', `The special Hunt tile ${EVENT_BY_ID[id]?.name ?? id} is added to the Hunt Pool`);
      } else h.specialsInPlay.push(id);
    },
  });
}

// --- On-table hunt-defense cards: discard during the Hunt to reduce damage by 1
//     (the discard-for-reduction itself is the reduceCard huntDamage option). ---
register('fp-char-06', { // Axe and Bow — Gimli or Legolas in the Fellowship
  onTable: true,
  canPlay: (state) => state.fellowship.companions.includes('gimli') || state.fellowship.companions.includes('legolas'),
  apply() { /* persists on the table */ },
});
register('fp-char-07', { // Horn of Gondor — Boromir in the Fellowship
  onTable: true,
  canPlay: (state) => state.fellowship.companions.includes('boromir'),
  apply() { /* persists on the table */ },
});
register('fp-char-05', { // Mithril Coat and Sting — discard to redraw a Hunt tile
  onTable: true,
  apply() { /* persists on the table */ },
});
register('fp-char-08', { // Wizard's Staff — Gandalf the Grey in the Fellowship
  onTable: true,
  canPlay: (state) => state.fellowship.companions.includes('gandalf-grey'),
  apply() { /* persists on the table */ },
});

// --- Persistent "while in play" cards: played to the table; their ongoing rule
//     change is enforced at the relevant seam via src/engine/persistent.ts. The
//     handler applies only the immediate part and lets the card persist. ---------
register('fp-str-01', { // The Last Battle — see hunt.ts (fpDiceInBox)
  onTable: true,
  // Printed precondition: "Play on the table if Aragorn is with a Free Peoples Army
  // in a region outside of a Free Peoples Nation." Without this gate the card could
  // be played any time and pruneTableCards swept it straight to the discard pile
  // (player report: the FP AI "played it, condition unmet, discarded"). Mirrors the
  // TABLE_CONDITIONS check in persistent.ts.
  canPlay: (state) => {
    // The printed discard clause ("as soon as the Fellowship is declared or revealed")
    // makes a play onto a REVEALED Fellowship self-defeating: the card would hit the
    // table and be swept straight off it again by pruneTableCards, for nothing. So the
    // reveal state is a play condition too (player report 29253u), exactly as the
    // Aragorn clause below already is.
    if (!state.fellowship.hidden) return false;
    // characterWithArmy, not armySide: Aragorn besieged inside a Stronghold is still
    // "with a Free Peoples Army" even though the open field belongs to the besieger
    // (player report: refused with Aragorn holding Minas Morgul under siege).
    const r = characterWithArmy(state, 'aragorn', 'fp');
    if (!r) return false;
    const n = REGIONS[r]?.nation;
    return !n || sideOfNation(n) !== 'fp';
  },
  apply() { /* persists on the table */ },
});
register('fp-str-02', { // A Power too Great — advance Elves; bar Shadow from Lórien/Rivendell/Grey Havens
  onTable: true,
  // The advance logs itself ("Elves advance to step N"), and only if the Elves moved;
  // the bar is its own line (player reports 5v5j5i1u2e5f310l, 303g641l5f1i2s6p).
  apply(state) { advancePolitical(state, 'elves', 1); log(state, null, 'event', 'A Power too Great bars the Shadow from Lórien, Rivendell, and Grey Havens'); },
});
register('fp-str-03', { // The Power of Tom Bombadil — advance North; bar Shadow from Old Forest/Shire/Buckland
  onTable: true,
  apply(state) { advancePolitical(state, 'north', 1); log(state, null, 'event', 'The Power of Tom Bombadil bars the Shadow from Old Forest, The Shire, and Buckland'); },
});
register('sh-str-05', { onTable: true, apply() { /* Threats and Promises — see politics.ts (advanceableNations) */ } });
// Palantír of Orthanc: printed precondition "Play on the table if Saruman is in play"
// — ungated, a Saruman-less play was legal and the card went straight to the discard
// (player report: "played it before mustering Saruman; it was discarded").
register('sh-char-21', { onTable: true, canPlay: (state) => characterInPlay(state, 'saruman'), apply() { /* The Palantír of Orthanc — bonus draw, see wotrAdapter playEvent */ } });
register('sh-char-15', { onTable: true, apply() { /* Worn with Sorrow and Toil — see hunt.ts (companion casualty) */ } });
// Wormtongue: printed precondition "Play on the table if Saruman is in play", plus its
// printed discard clause "as soon as Rohan is activated" — so playing it onto an
// already-active Rohan buys nothing but an immediate discard, and is not offered
// (player report 29253u, same reasoning as The Last Battle above).
register('sh-char-22', { onTable: true, canPlay: (state) => characterInPlay(state, 'saruman') && !state.nations.rohan.active, apply() { /* Wormtongue — see politics.ts (activateNation) */ } });
register('sh-char-16', { onTable: true, apply() { /* Flocks of Crebain — +1 Hunt dice, see hunt.ts resolveHunt */ } });
register('sh-char-17', { onTable: true, apply() { /* Balrog of Moria — extra Hunt tile on a Moria declaration, see wotrAdapter declareFellowship */ } });

// --- Card-granted Army actions with a Nazgûl. A "Shadow Army containing a Nazgûl"
//     is a region with Shadow units and ≥1 Nazgûl. The card grants a real prompt to
//     move and/or attack with such an Army (move = whole stack; attack = startBattle).
// The Witch-king IS a Nazgûl for every Event-card reference to "Nazgûl" (rulebook
// p.25) unless the card names him or the "Minion" title — so an Army containing
// only the Witch-king still counts as Nazgûl-led (player report).
/** The Shadow's Nazgûl in `region`, wherever they stand in it: the open field, or the
 *  siege box of a besieged Shadow Stronghold — the same Force `moveCharacter` takes
 *  them from. Reading `region.nazgul` alone hid every boxed Nazgûl from the "move any
 *  or all of the Nazgûl" cards, though p.25 lets a Nazgûl fly out of a besieged
 *  Stronghold (player reports 1e14645k, 286a6b6x, 372s1b69, 6w0e4122). */
const shadowNazgulAt = (state: GameState, region: RegionId): number => figureForce(state, region, 'shadow').nazgul;
const nazgulArmies = (state: GameState): string[] =>
  Object.keys(state.regions).filter((id) => armySide(state, id) === 'shadow'
    && (state.regions[id]!.nazgul > 0 || state.regions[id]!.characters.includes('witch-king'))
    && unitCount(state, id) > 0);
/** A figure that a card's "move the Nazgûl" clause may fly: a region's Nazgûl
 *  group, or the Witch-king (himself a Nazgûl — rulebook p.25). */
const isNazgulFigure = (c: string | undefined): boolean => c === 'nazgul' || c === 'witch-king';
/** Destination targets for flying a picked Nazgûl figure. "Move any or ALL of the
 *  Nazgûl" means a stack of three may send 1, 2 or 3 — so a Nazgûl group fans out to
 *  one target PER COUNT (the Witch-king is one figure, so no count). Both "move any
 *  or all" cards took the whole stack; the Character-die path and the other Nazgûl
 *  cards have always asked (player report: wanted to move only one of the Nazgûl out
 *  of Minas Tirith). */
/** Nazgûl at `region` that have NOT yet flown on this card: the stack minus those that
 *  landed there from an earlier pick. "Move any or all of the Nazgûl" moves each figure
 *  at most once, but a stack may split (two to one region, one to another) and a
 *  region's own Nazgûl stay free to fly after the Witch-king (or another group) left
 *  or arrived. Blocking whole regions instead meant flying the Witch-king out of Mount
 *  Gundabad pinned the Nazgûl he left behind (player report 2m6j6f1z5w07390y). */
function unmovedNazgul(state: GameState, applied: EventTarget[], region: RegionId): number {
  const arrived = applied.filter((a) => a.companion === 'nazgul' && a.region === region).reduce((n, a) => n + (a.count ?? 1), 0);
  return shadowNazgulAt(state, region) - arrived;
}
function nazgulFlyTargets(state: GameState, companion: string, from: RegionId, applied: EventTarget[] = []): EventTarget[] {
  const dests = characterDestinations(state, 'shadow', companion, from).filter((r) => r !== from);
  if (companion !== 'nazgul') return dests.map((region) => ({ companion, from, region }));
  const avail = Math.max(1, unmovedNazgul(state, applied, from));
  return dests.flatMap((region) => Array.from({ length: avail }, (_, i) => ({ companion, from, region, count: i + 1 })));
}
/** Legal move/attack EventTargets for Nazgûl-led Armies. `allowAttack` gates the
 *  attack option (Ringwraiths: only as the sole action); `exclude` skips Armies that
 *  have already moved this card. */
function nazgulArmyActions(state: GameState, allowAttack: boolean, applied: EventTarget[] = []): EventTarget[] {
  const out: EventTarget[] = [];
  // "Move two Armies": an Army that moved under this card may not move again, but what
  // already stood in its new region may (cardMovable) — the card used to bar only the
  // ORIGINS of earlier moves, so one Army could move twice by moving on from where it
  // landed. The movers must still include a Nazgûl (or the Witch-king) that has not moved.
  const exclude = new Set<string>();
  for (const from of nazgulArmies(state)) {
    const movable = cardMovable(state, from, 'shadow', applied);
    if (movable && (movableUnits(movable) < 1 || ((movable.nazgul ?? 0) < 1 && !(movable.characters ?? []).includes('witch-king')))) { exclude.add(from); continue; }
    // Attacks (field or assault) need a unit of a Nation At War, exactly like a
    // die-driven attack (attackTargets) — Nazgûl alone are not an Army.
    const canAttack = allowAttack && hasAtWarUnit(state, from, 'shadow');
    for (const to of REGIONS[from]!.adjacency) {
      const movable = cardMovable(state, from, 'shadow', applied);
      if (canMoveArmy(state, from, to, 'shadow')) out.push({ from, to, mode: 'move', ...(movable ? { movable } : {}) });
      else if (canAttack && armySide(state, to) === 'fp' && !shadowBarredFromRegion(state, to)) out.push({ from, to, mode: 'attack' });
    }
    // ASSAULT: this Nazgûl-led Army occupies a besieged Stronghold's open field and
    // may storm the boxed garrison (attack from===to), same gate as a normal attack.
    const box = state.regions[from]!.siegeBox;
    if (canAttack && box && forceUnitCount(box) > 0 && !shadowBarredFromRegion(state, from)) out.push({ from, to: from, mode: 'attack' });
  }
  // SORTIE (p.32): a besieged Shadow garrison holding a Nazgûl attacks the besiegers in
  // its own region — an attack like any other, so the card's "attack with one" covers it
  // (player report 531h4p6p29375a1m).
  if (allowAttack) for (const from of Object.keys(state.regions)) {
    if (exclude.has(from)) continue;
    const sb = sortieForce(state, from, 'shadow');
    if (sb && (sb.nazgul > 0 || sb.characters.includes('witch-king')) && canSortie(state, from, 'shadow')) out.push({ from, to: from, mode: 'attack' });
  }
  return out;
}
/** A card attack's rearguard, checked like any attack's (p.28) — the attack picker asks
 *  the same shared rules before the click (player reports 1o6s51234u6u4m30,
 *  1w2k3i631m5c5a4z: card attacks had no picker and always sent the whole Army).
 *  `mustFight` names what the card says the attacking Army contains, which therefore
 *  may not be left behind. */
function cardAttackRearguard(state: GameState, t: EventTarget, side: Side, mustFight?: { nazgulOrWitchKing?: boolean; character?: string }): MoveSelection | undefined {
  const rg = t.rearguard as MoveSelection | undefined;
  if (!rg) return undefined;
  // The same shared attack rules the picker asks, with the card's own "who fights".
  const bad = attackError(state, t.from! as RegionId, side, rg, false, mustFight);
  if (bad) throw new Error(bad);
  return rg;
}

function applyNazgulArmyAction(state: GameState, t: EventTarget, applied: EventTarget[] = [], mustFight = cardAttackFighters('sh-char-23')): void {
  if (t.mode === 'attack') {
    const rearguard = cardAttackRearguard(state, t, 'shadow', mustFight);
    // No card-level line: the battle's own "Shadow attacks …" line already says it
    // (player report 5f5m4v322e1r1122).
    startBattle(state, 'shadow', t.from!, t.to!, { rearguard });
  }
  else {
    // A split of a Nazgûl-led Army must keep the card's qualifying figure with the
    // movers: a Nazgûl if the region holds one, otherwise the Witch-king, who is
    // himself a Nazgûl (p.25) and can be an Army's only qualifying figure. Forcing a
    // Nazgûl unconditionally asked for a figure that was not there, so a Witch-king-led
    // Army could split and march off leaving him behind.
    const src = state.regions[t.from!]!;
    // Only figures that have not moved under this card (cardMoveSelection) …
    const chosen = cardMoveSelection(state, t, 'shadow', applied);
    const sel = !chosen ? undefined
      : src.nazgul > 0 ? { ...chosen, nazgul: Math.max(1, chosen.nazgul ?? 0) }
      : src.characters.includes('witch-king') && !(chosen.characters ?? []).includes('witch-king')
        ? { ...chosen, characters: [...(chosen.characters ?? []), 'witch-king'] }
        : { ...chosen };
    t.arrived = moveAllUnits(state, t.from!, t.to!, 'shadow', sel, t.path);
  }
}

register('sh-char-23', { // The Ringwraiths Are Abroad
  // RAW: "Move any or all of the Nazgûl" (each FLIES anywhere) — THEN you may move two
  // Armies each containing a Nazgûl, or attack with one. Was missing the fly-move part
  // (player report: couldn't fly a Nazgûl to the Fords of Isen).
  repeat: 24,
  optionalFromStart: true, // "any or ALL" + the army clause is optional
  canPlay: (state) => nazgulFigureOnMap(state) || nazgulArmyActions(state, true).length > 0,
  targets(state, _side, applied = []) {
    const last = applied[applied.length - 1];
    // Destination step of a Nazgûl figure-move (fly anywhere it can land). The
    // Witch-king flies on this card too — he is a Nazgûl (rulebook p.25).
    if (last && isNazgulFigure(last.companion) && last.from && !last.region) return nazgulFlyTargets(state, last.companion!, last.from, applied);
    const armyActs = applied.filter((a) => a.mode === 'move' || a.mode === 'attack');
    if (armyActs.some((a) => a.mode === 'attack') || armyActs.length >= 2) return []; // army clause spent (1 attack, or 2 moves)
    const out: EventTarget[] = [];
    if (armyActs.length === 0) {
      // Phase 1 still open: pick Nazgûl that have not flown yet on this card.
      for (const from of Object.keys(state.regions)) if (unmovedNazgul(state, applied, from) > 0) out.push({ companion: 'nazgul', from });
      const wk = findCharacterRegion(state, 'witch-king');
      if (wk && !applied.some((a) => a.companion === 'witch-king')) out.push({ companion: 'witch-king', from: wk });
    }
    // Phase 2: move a Nazgûl-led Army (≤2, different armies) or attack with one (first action only).
    out.push(...nazgulArmyActions(state, armyActs.length === 0, applied));
    return out;
  },
  applyTarget(state, _side, t, applied = []) {
    if (isNazgulFigure(t.companion)) { if (t.region && t.from) moveCharacter(state, 'shadow', t.companion!, t.from, t.region, t.count); return; }
    applyNazgulArmyAction(state, t, applied);
  },
});

/** Move / attack / ASSAULT EventTargets for the single Army containing the Witch-king. */
function wkArmyActions(state: GameState, wk: RegionId): EventTarget[] {
  const out: EventTarget[] = [];
  // SORTIE (p.32): the Witch-king shut inside a besieged Shadow Stronghold may lead its
  // garrison out against the besiegers (player report 531h4p6p29375a1m).
  const sb = sortieForce(state, wk, 'shadow');
  if (sb && sb.characters.includes('witch-king')) return canSortie(state, wk, 'shadow') ? [{ from: wk, to: wk, mode: 'attack' }] : out;
  if (armySide(state, wk) !== 'shadow') return out; // WK must be with a Shadow Army
  const canAttack = hasAtWarUnit(state, wk, 'shadow'); // same At-War gate as a die-driven attack
  for (const to of REGIONS[wk]!.adjacency) {
    if (canMoveArmy(state, wk, to, 'shadow')) out.push({ from: wk, to, mode: 'move' });
    else if (canAttack && armySide(state, to) === 'fp' && !shadowBarredFromRegion(state, to)) out.push({ from: wk, to, mode: 'attack' });
  }
  const box = state.regions[wk]!.siegeBox; // assault a Stronghold the WK's Army is besieging
  if (canAttack && box && forceUnitCount(box) > 0 && !shadowBarredFromRegion(state, wk)) out.push({ from: wk, to: wk, mode: 'attack' });
  return out;
}

register('sh-char-24', { // The Black Captain Commands
  // RAW: EITHER recruit two Nazgûl in the Witch-king's region OR move any/all of the
  // Nazgûl (each flies). THEN move OR attack with the Army containing the Witch-king
  // (one action — includes ASSAULTING a Stronghold that Army is besieging). Was:
  // auto-recruited and offered only adjacent moves/attacks — no fly, no assault.
  repeat: 24,
  optionalFromStart: true, // the recruit/fly clause and the army clause are both optional
  canPlay: (state) => characterInPlay(state, 'witch-king'),
  targets(state, _side, applied = []) {
    const wk = findCharacterRegion(state, 'witch-king');
    const last = applied[applied.length - 1];
    // Destination step of a Nazgûl figure-fly (the Witch-king flies too — p.25).
    if (last && isNazgulFigure(last.companion) && last.from && !last.region) return nazgulFlyTargets(state, last.companion!, last.from, applied);
    const recruited = applied.some((a) => a.mode === 'recruit');
    const flies = applied.filter((a) => isNazgulFigure(a.companion));
    const armyActs = applied.filter((a) => a.mode === 'move' || a.mode === 'attack');
    const out: EventTarget[] = [];
    // Phase 1 — recruit XOR fly — only before any army action and before recruiting.
    if (armyActs.length === 0 && !recruited) {
      if (flies.length === 0 && wk && (state.reinforcements.sauron.nazgul ?? 0) > 0) out.push({ mode: 'recruit', region: wk });
      for (const id of Object.keys(state.regions)) if (unmovedNazgul(state, applied, id) > 0) out.push({ companion: 'nazgul', from: id });
      if (wk && !flies.some((a) => a.companion === 'witch-king')) out.push({ companion: 'witch-king', from: wk });
    }
    // Phase 2 — ONE move/attack with the Army containing the Witch-king.
    if (armyActs.length === 0 && wk) out.push(...wkArmyActions(state, wk));
    return out;
  },
  applyTarget(state, _side, t) {
    if (t.mode === 'recruit' && t.region) {
      cardRecruitNazgul(state, t.region, 2);
      return;
    }
    if (isNazgulFigure(t.companion)) { if (t.region && t.from) moveCharacter(state, 'shadow', t.companion!, t.from, t.region, t.count); return; }
    applyNazgulArmyAction(state, t, [], cardAttackFighters('sh-char-24')); // "the Army containing the Witch-king"
  },
});
// The Breaking of the Fellowship — the FREE PEOPLES player chooses which N Companions
// to separate (to the Fellowship's region). On the Mordor Track the card still
// plays: p.43 says a Companion separated there "as the effect of special abilities
// or Event cards" is removed from play instead of placed — exactly as the FP's own
// separation cards (I Will Go Alone etc.) already work. The card used to be refused
// outright on the Track (player report, 2026-09-08: revealed on Mordor step 1 with
// a Character die, "it won't let me play 'breaking of the fellowship'").
// With no Companions left (i.e. Gollum is the Guide — the same thing) there is no
// tile draw: "directly add 1 Corruption and ignore other text" (Almanac, C14). So
// any revealed Fellowship is a target, with or without Companions.
register('sh-char-14', {
  canPlay: (state) => !state.fellowship.hidden && (isGollumGuide(state) || state.fellowship.companions.some((c) => COMPANION_SET.has(c))),
  apply(state) {
    if (isGollumGuide(state)) { sufferCorruption(state, 1, 'with Gollum as the Guide'); return; }
    const avail = state.fellowship.companions.filter((c) => COMPANION_SET.has(c)).length;
    const n = drawHuntTileNumber(state, 'The Breaking of the Fellowship', (num) => num === null
      ? 'No number on this tile — it is discarded without effect, and no Companions separate.'
      : Math.min(num, avail) > 0
        ? `${Math.min(num, avail)} Companion${Math.min(num, avail) === 1 ? '' : 's'} must separate — the Free Peoples choose which.`
        : 'No Companions separate.');
    if (n === null) return; // the draw line says so
    // A 0 tile legitimately separates nobody; the draw line above shows the number, so
    // it no longer reads as the card doing nothing (player report: 'doesn't give you
    // options to separate and does nothing').
    const k = Math.min(n, avail);
    if (k > 0) state.pendingChoice = { owner: 'fp', kind: 'breakingSep', data: { left: k } };
  },
});

// --- Grond / The Fighting Uruk-hai: a 3-round siege assault on a besieged FP
//     Stronghold (siege mechanic in combat.ts). The besieging army must be adjacent
//     to the besieged Stronghold and contain the required figure/unit. -----------
// Strongholds the Shadow is currently BESIEGING (siege model: the besieger occupies
// the Stronghold region, the FP garrison sits in its siegeBox), filtered by a
// per-region predicate (an Isengard unit, the Witch-king, …). The assault is an
// attack from===to, since the besieger is in-region — NOT adjacent (that was the
// pre-siege-rewrite model, which left Grond / Fighting Uruk-hai unplayable).
function siegeAssaultTargets(state: GameState, qualifies: (from: string) => boolean): EventTarget[] {
  const out: EventTarget[] = [];
  for (const id of Object.keys(state.regions)) {
    const def = REGIONS[id]!;
    const r = state.regions[id]!;
    if (def.settlement !== 'Stronghold' || !r.besieged) continue;
    // A LIVE garrison is required, same gate as an ordinary assault: without a box
    // there is nothing to storm, and startBattle would resolve the "assault" against
    // the besieger's own units (player report: the 3-round siege ended early).
    if (!r.siegeBox || forceUnitCount(r.siegeBox) === 0) continue;
    if (settlementController(state, id) !== 'fp') continue; // garrison (in the box) still holds it
    // The besieger must hold a unit of a Nation At War to storm (same gate as a
    // die-driven assault in attackTargets).
    // mode:'attack' — this is an ASSAULT, not a move. Untagged, the UI routed it
    // through the p.28 split-move picker, which greeted the player with
    // 'move Lorien -> Lorien; you'll have to remove 4 excess' instead of starting
    // Grond's 3-round siege (player report).
    if (armySide(state, id) === 'shadow' && hasAtWarUnit(state, id, 'shadow') && qualifies(id)) out.push({ from: id, to: id, mode: 'attack' });
  }
  return out;
}
register('sh-char-20', { // Grond, Hammer of the Underworld — Witch-king with the besieging Army
  canPlay: (state) => siegeAssaultTargets(state, (from) => state.regions[from]!.characters.includes('witch-king')).length > 0,
  targets: (state) => siegeAssaultTargets(state, (from) => state.regions[from]!.characters.includes('witch-king')),
  applyTarget(state, _side, t) { startBattle(state, 'shadow', t.from!, t.to!, { siegeRounds: 3, fpCardLock: true, rearguard: cardAttackRearguard(state, t, 'shadow', cardAttackFighters('sh-char-20')) }); log(state, null, 'event', `Grond assaults ${t.to} (3-round siege)`); },
});
const hasIsengardUnit = (state: GameState, from: string): boolean => {
  const u = state.regions[from]!.units.isengard;
  return !!u && (u.regular > 0 || u.elite > 0);
};
register('sh-str-02', { // The Fighting Uruk-hai — Saruman in play + an Isengard unit besieging
  canPlay: (state) => characterInPlay(state, 'saruman') && siegeAssaultTargets(state, (from) => hasIsengardUnit(state, from)).length > 0,
  targets: (state) => siegeAssaultTargets(state, (from) => hasIsengardUnit(state, from)),
  applyTarget(state, _side, t) { startBattle(state, 'shadow', t.from!, t.to!, { siegeRounds: 3, fpCardLock: true, rearguard: cardAttackRearguard(state, t, 'shadow') }); log(state, null, 'event', `The Fighting Uruk-hai assault ${t.to} (3-round siege)`); },
});
register('sh-str-03', { // Denethor's Folly — eliminate an FP Leader in Minas Tirith; bar FP Combat cards there
  onTable: true,
  // Printed precondition: "Play on the table if Minas Tirith is under siege by a
  // Shadow Army" — same missing gate as The Last Battle / Palantír of Orthanc.
  canPlay: (state) => !!state.regions['minas-tirith']?.besieged,
  apply(state) {
    // The card only plays while Minas Tirith is besieged, and under siege the Free
    // Peoples' figures are in the siege box — the open region holds the besieger.
    // Reading `mt.leaders` alone never found a Leader (player reports xycytl2o,
    // 9vhwbo79: "Denethor's Folly did not kill a Leader in Minas Tirith").
    const mt = state.regions['minas-tirith']!;
    const holder = mt.siegeBox ?? mt;
    if (holder.leaders > 0) { holder.leaders -= 1; log(state, null, 'event', "Denethor's Folly claims a Free Peoples Leader in Minas Tirith"); }
  },
});

// --- Companion-separation event cards: separate one Companion (with bonus
//     movement) plus a secondary effect. Interactive — the player picks which.
//     (The cards' alternative "or move an already-separated Companion" is folded
//     into the existing Character-die moveCharacter action.) ---------------------
const fellowCompanions = (state: GameState): EventTarget[] =>
  state.fellowship.companions.filter((c) => COMPANION_SET.has(c)).map((companion) => ({ companion }));
const canSeparate = (state: GameState): boolean =>
  state.fellowship.mordor === null && state.fellowship.companions.some((c) => COMPANION_SET.has(c));
/** On the Mordor Track a separation card still plays — the Companions are removed from
 *  play instead of being placed (rulebook p.44 + the Almanac's per-card notes), so the
 *  card has no destination step. See removeCompanionOnMordorTrack. */
const canSeparateOnMordorTrack = (state: GameState): boolean =>
  state.fellowship.mordor !== null && state.fellowship.companions.some((c) => COMPANION_SET.has(c));

// ---- Card moves of Companions already on the map: the shared group rules --------
// Fear! Fire! Foes!, Book of Mazarbul, and the "or move" branch of We Prove the
// Swifter and Gwaihir the Windlord. Each is one step per group: the offered target is
// a single Companion's move (`companion`, `from`, `region`), and the action may name
// the whole group travelling with him (`group`). Judged by charMove's companionGroup*
// rules — the same ones the Character die and the picker use.
const companionGroupOf = (t: EventTarget): string[] => [...new Set(t.group?.length ? t.group : t.companion ? [t.companion] : [])];
/** Companions already moved by this card (each moves once). */
const cardMovedCompanions = (applied: EventTarget[]): Set<string> =>
  new Set(applied.filter((t) => t.from && t.region).flatMap(companionGroupOf));
/** Every Companion on the map that may still move, each alone, to each place he may go. */
function companionMoveTemplates(state: GameState, moved: Set<string>, opts: RangeOpts): EventTarget[] {
  const out: EventTarget[] = [];
  for (const [c, from] of Object.entries(state.characters.inPlay) as Array<[string, RegionId]>) {
    if (!COMPANION_SET.has(c) || moved.has(c)) continue;
    for (const region of companionGroupDestinations(state, 'fp', from, [c], opts)) out.push({ companion: c, from, region });
  }
  return out;
}
/** Why this card move may not happen, or null. */
function companionGroupTargetError(state: GameState, t: EventTarget, moved: Set<string>, opts: RangeOpts): string | null {
  if (!t.from || !t.region || !t.companion) return 'Choose the Companions to move and their destination.';
  const group = companionGroupOf(t);
  if (!group.includes(t.companion)) return 'The group must include the Companion it is moving.';
  const where = REGIONS[t.from]?.name ?? t.from;
  for (const c of group) {
    const nm = characterDef(c)?.name ?? c;
    if (!COMPANION_SET.has(c) || state.characters.inPlay[c] !== t.from) return `${nm} is not on the map in ${where}.`;
    if (moved.has(c)) return `${nm} has already moved with this card.`;
  }
  if (companionGroupDestinations(state, 'fp', t.from, group, opts).includes(t.region)) return null;
  return companionGroupBlockReason(state, 'fp', t.from, t.region, group, opts) ?? `That group cannot move to ${REGIONS[t.region]?.name ?? t.region}.`;
}
function applyCompanionGroupTarget(state: GameState, t: EventTarget, moved: Set<string>, opts: RangeOpts): void {
  const bad = companionGroupTargetError(state, t, moved, opts);
  if (bad) throw new Error(bad);
  if (!moveCompanionGroup(state, 'fp', t.from!, t.region!, companionGroupOf(t), opts)) throw new Error('That group cannot move there.');
}

/** A card that may MOVE any or all already-separated Companions, then (if a Companion
 *  ends in a `trigger` region) rouses `nation` to war. Interactive: repeatedly pick a
 *  Companion (button) then its destination (board-click), or stop. The rouse is
 *  checked both before (already-positioned) and after the moves (idempotent via the
 *  not-At-War guard). */
function moveCompanionsCard(card: string, trigger: RegionId[], nation: Nation): EventHandler {
  // Only an UNCAPTURED trigger region rouses the Nation: the Almanac, on both cards —
  // "Does not permit advancing the Political Track or activating the … Nation if the
  // Companion ends movement at a captured (i.e., Shadow controlled) region" (player
  // report 3a3e73174f1m1s4b).
  const rousing = (state: GameState): boolean => trigger.some((r) => settlementController(state, r) !== 'shadow'
    && (state.regions[r]?.characters ?? []).some((c) => COMPANION_SET.has(c)));
  const seps = (state: GameState): [string, RegionId][] => Object.entries(state.characters.inPlay).filter(([c]) => COMPANION_SET.has(c)) as [string, RegionId][];
  const canMove = (state: GameState, c: string, from: RegionId): boolean => companionGroupDestinations(state, 'fp', from, [c], CARD_COMPANION_MOVE_OPTS[card] ?? {}).length > 0;
  const checkRouse = (state: GameState): void => {
    if (isAtWar(state, nation)) return;
    if (rousing(state)) {
      // This card really does take the Nation to War, so its popup says so (and covers
      // the activation too). No card-level log line: the activation and the advance
      // log themselves (player report 2l302f3d2s3x0i2x).
      const wasPassive = !state.nations[nation].active;
      activateNation(state, nation, { viaCompanion: true, quiet: true }); advancePolitical(state, nation, 99);
      if (isAtWar(state, nation)) {
        const nm = nation === 'north' ? 'the North' : theNation(nation);
        notify(state, `A Companion in ${trigger.map((r) => REGIONS[r]?.name ?? r).join(' / ')} ${wasPassive ? 'activates' : 'rouses'} ${nm}, and ${nationsArePlural([nation]) ? 'they go' : 'it goes'} to War.`, 'A Nation Goes to War');
      }
    }
  };
  // ONE step per group: the target names a Companion, where he stands and where he
  // goes; the action may widen it to everyone travelling with him (`group`, p.24 — the
  // group moves at its highest Level). The picker and the engine share the group rules
  // (companionGroup*), so this card moves Companions exactly as a Character die does.
  // It used to be a button per Companion worded as a "separation", then a destination
  // (player reports 674b1i0u5719635k, 4v3a6q5i3f0y2b69, 186w6s0a051h4534, 231u2i4l5p19426w).
  const opts = CARD_COMPANION_MOVE_OPTS[card] ?? {};
  return {
    canPlay: (state) => seps(state).some(([c, from]) => canMove(state, c, from)) || (!isAtWar(state, nation) && rousing(state)),
    apply: (state) => checkRouse(state),     // rouse from an already-positioned Companion
    repeat: 24,
    optionalFromStart: true,                  // "any or ALL" — moving zero is allowed
    targets(state, _side, applied = []) {
      return companionMoveTemplates(state, cardMovedCompanions(applied), opts);
    },
    applyTarget(state, _side, t, applied = []) {
      applyCompanionGroupTarget(state, t, cardMovedCompanions(applied), opts);
    },
    finalize: (state) => checkRouse(state),  // rouse from a Companion moved into the trigger region
  };
}

/** A card that may MOVE any or all Nazgûl groups (each region's Nazgûl fly together),
 *  then runs `after` (reveal / Hunt if a Nazgûl ends with the Fellowship). Interactive:
 *  pick a Nazgûl group (button), board-click its destination, repeat, or stop. Each
 *  Nazgûl flies at most once (`unmovedNazgul`). */
/** Is there a Nazgûl FIGURE on the map at all — counting the Witch-king, who is one
 *  (p.25)? The "move any or all of the Nazgûl" cards used to look for plain Nazgûl
 *  only, so a board where the Witch-king was the last Ringwraith standing refused the
 *  card outright. */
function nazgulFigureOnMap(state: GameState): boolean {
  return Object.keys(state.regions).some((id) => shadowNazgulAt(state, id) > 0) || !!findCharacterRegion(state, 'witch-king');
}
function moveNazgulCard(after: (state: GameState) => void): EventHandler {
  return {
    canPlay: (state) => nazgulFigureOnMap(state),
    // Two steps a move (pick, destination): 16 lets all eight figures (seven Nazgûl and
    // the Witch-king) fly to eight different regions. At 12 the seventh and eighth could
    // not move apart, though the card says "any or ALL".
    repeat: 16,
    everyNazgul: true,                         // "any or ALL": room for every figure when following (followOptions)
    optionalFromStart: true,                   // "any or ALL" — moving zero is allowed
    targets(state, _side, applied = []) {
      const last = applied[applied.length - 1];
      if (last && isNazgulFigure(last.companion) && last.from && !last.region) {
        // destination step for the Nazgûl group at last.from
        // One option PER COUNT: a stack of three offers "move 1", "move 2", "move 3".
        // The action-die path has always asked how many (moveCharacter takes a count);
        // the CARD path took the whole stack, so the same figures obeyed two different
        // rules depending on how you moved them (reported independently by two players).
        return nazgulFlyTargets(state, last.companion!, last.from, applied);
      }
      // pick step: regions holding Nazgûl that have not flown yet on this card
      const out: EventTarget[] = Object.keys(state.regions)
        .filter((r) => unmovedNazgul(state, applied, r) > 0)
        .map((from) => ({ companion: 'nazgul', from }));
      // "Move any or all of the NAZGÛL" — and the Witch-king is one (p.25), which this
      // card's own reveal clause already assumes when it checks his region for the
      // Fellowship. He was the one figure the card could not move, while the other
      // Nazgûl cards (The Black Captain Commands, The Ringwraiths Are Abroad) have
      // always flown him (player report 5vw7t8btxx0r2dq7).
      const wk = findCharacterRegion(state, 'witch-king');
      if (wk && !applied.some((a) => a.companion === 'witch-king')) out.push({ companion: 'witch-king', from: wk as RegionId });
      return out;
    },
    applyTarget(state, _side, t) {
      if (t.region && t.from && isNazgulFigure(t.companion)) moveCharacter(state, 'shadow', t.companion!, t.from, t.region, t.count);
      // pick step (no region): records the source group; no mutation
    },
    // The effect runs ONCE, after all moves (a Nazgûl already on the Fellowship still
    // triggers it via the "move none" path → finalize). NOT in apply (extraHunt etc.
    // are not idempotent).
    finalize: after,
  };
}

/** A card that separates ONE Companion: step 1 pick the Companion, step 2 pick where
 *  it goes (the player's CHOICE, within Progress + Level + the card's bonus). `after`
 *  runs the card's post-placement effect (heal, extra rouse). */
function separateViaCard(opts: { extraMove?: number; levelOverride?: number; siegeOk?: boolean; mapMove?: boolean; after?: (state: GameState, companions: string[], dest: RegionId) => void;
  /** A "Then, …" clause that does not depend on the separation. It runs EXACTLY ONCE,
   *  on every exit from finalize (including the fizzle paths), and `extraPlay` makes it
   *  its own reason to play the card when nobody can be separated at all. */
  always?: (state: GameState) => void; extraPlay?: (state: GameState) => boolean } = {}): EventHandler {
  // RAW: these cards separate "one Companion OR one group of Companions". The player
  // picks one or more Companions (each a companion-only target → a panel button), then
  // a destination (a companion+region target → a board click) that places the whole
  // group together. Nothing mutates until the destination is chosen (no stranded
  // separated-but-unplaced Companions); placement happens in finalize from `applied`.
  //
  // `mapMove` adds the SECOND printed branch of Gwaihir / We Prove the Swifter:
  // "Separate from the Fellowship, OR MOVE, one Companion or one group of Companions".
  // That branch used to be treated as already covered by the Character-die move — but
  // it isn't: it costs an Event die instead, it carries the card's range bonus, and
  // with an empty Fellowship it is the ONLY way to play the card at all. (Player
  // report: Gwaihir sat unplayable in hand on turn 8 with five Companions on the map
  // and none in the Fellowship.) A map-branch target is tagged with `from` — the
  // Companion's current region — which is also how `finalize` tells the branches apart.
  const chosenOf = (applied: EventTarget[]) => [...new Set(applied.filter((a) => a.companion).map((a) => a.companion!))];
  const onMap = (state: GameState): Array<[string, RegionId]> =>
    Object.entries(state.characters.inPlay).filter(([c]) => COMPANION_SET.has(c)) as Array<[string, RegionId]>;
  // The "or move" branch is one step per group under the shared group rules — the
  // same as Fear! Fire! Foes! and a Character die (companionMoveTemplates): a target
  // per Companion's own move, which the action may widen to his whole group.
  const mapDests = (state: GameState, group: string[], from: RegionId): RegionId[] =>
    companionGroupDestinations(state, 'fp', from, group, opts);
  const canMapMove = (state: GameState): boolean =>
    !!opts.mapMove && onMap(state).some(([c, from]) => mapDests(state, [c], from).length > 0);
  /** The separation itself (the card's first clause). May legitimately do nothing. */
  const resolve = (state: GameState, applied: EventTarget[]): void => {
    const dest = applied.find((a) => a.region);
    if (dest?.from && dest.region) { // "or move" branch: Companions already on the map travel together
      const group = companionGroupOf(dest);
      moveCompanionGroup(state, 'fp', dest.from, dest.region, group, opts);
      opts.after?.(state, group, dest.region);
      return;
    }
    const companions = chosenOf(applied);
    if (state.fellowship.mordor !== null && !dest?.region) {
      // Mordor Track: the Companions are removed from play; the card's own effect
      // (e.g. "I Will Go Alone" healing one Corruption) still takes effect.
      if (companions.length === 0) return; // nobody separated → the card does nothing
      for (const c of companions) removeCompanionOnMordorTrack(state, c as CharacterId);
      opts.after?.(state, companions, state.fellowship.location);
      return;
    }
    if (!dest?.region || companions.length === 0) return; // fizzle (no destination reachable)
    for (const c of companions) beginSeparation(state, c);
    placeSeparatedGroup(state, companions, dest.region);
    opts.after?.(state, companions, dest.region);
  };
  return {
    canPlay: (state) => canSeparate(state) || canSeparateOnMordorTrack(state) || canMapMove(state) || !!opts.extraPlay?.(state),
    repeat: 24,   // pick any number of Companions, then a destination
    // Off the Mordor Track you can't stop without placing — the destination ends it.
    // ON the track there is no destination step (the Companions are removed from play),
    // so "done" is how the card resolves — but only after at least one pick: the
    // separation is what the card costs, so stopping with nobody chosen is not a legal
    // way to collect "I Will Go Alone"'s free Corruption heal.
    noDone: (state: GameState) => state.fellowship.mordor === null,
    targets(state, _side, applied = []) {
      if (applied.some((a) => a.region)) return []; // destination chosen → done
      const chosen = chosenOf(applied);
      const inGroup = new Set(chosen);
      // Mordor Track: pick which Companion(s) leave the Fellowship (and are removed
      // from play). There is nowhere to place them, so the picks alone resolve the
      // card. The "or move" branch (Gwaihir / We Prove the Swifter) still works on
      // already-separated Companions, so it is offered alongside until one is picked.
      if (state.fellowship.mordor !== null) {
        const out: EventTarget[] = fellowCompanions(state).filter((t) => !inGroup.has(t.companion!));
        if (chosen.length === 0 && opts.mapMove) out.push(...companionMoveTemplates(state, new Set(), opts));
        return out;
      }
      // Add more Companions to the travelling group (panel buttons).
      const out: EventTarget[] = fellowCompanions(state).filter((t) => !inGroup.has(t.companion!));
      // Once ≥1 is chosen, offer destinations (range = Progress + the highest Level in
      // the group + the card's bonus). Tagged with chosen[0] so it's a board-click target.
      if (chosen.length > 0) {
        const range = Math.max(...chosen.map((c) => separationRange(state, c, opts)));
        for (const region of separationDestinations(state, state.fellowship.location, range, opts)) out.push({ companion: chosen[0], region });
      } else if (opts.mapMove) {
        // Nothing picked yet: the "or move" branch is offered alongside the separation.
        out.push(...companionMoveTemplates(state, new Set(), opts));
      }
      return out;
    },
    // No mutation per step; the group is placed in finalize from `applied`. An "or
    // move" step is judged here, though, so an illegal group is refused at the click.
    applyTarget(state, _side, t) {
      if (t.from && t.region) { const bad = companionGroupTargetError(state, t, new Set(), opts); if (bad) throw new Error(bad); }
    },
    finalize(state, _side, applied) {
      resolve(state, applied);
      // The independent "Then, …" clause fires once, whichever way the separation went
      // (or didn't) — it is not conditional on anyone actually moving.
      opts.always?.(state);
    },
  };
}
// I Will Go Alone — separate a Companion (you choose where; +1 region), then heal 1.
// Separate-only: the card's own text has no "or move" clause.
register('fp-char-11', separateViaCard({ extraMove: 1, after: (s) => heal(s, 1) }));
// Gwaihir the Windlord — separate OR move a Companion/group as if their Level were 4.
register('fp-char-15', separateViaCard({ ...CARD_COMPANION_MOVE_OPTS['fp-char-15'], mapMove: true }));
// We Prove the Swifter — separate OR move a Companion/group, +2 regions.
register('fp-char-16', separateViaCard({ ...CARD_COMPANION_MOVE_OPTS['fp-char-16'], mapMove: true }));
// There and Back Again — separate a Companion (+1, you choose where); if Gimli/Legolas
// is then in Dale/Erebor/Woodland Realm, rouse the Dwarves, Elves & North.
// …and only while that region is uncaptured (Almanac: "this card does not permit
// activating Nations or advancing them … if the region they are standing at is
// captured"; player report 3a3e73174f1m1s4b).
const THERE_AND_BACK_REGIONS: RegionId[] = ['dale', 'erebor', 'woodland-realm'];
const thereAndBackRousing = (state: GameState): boolean =>
  ['gimli', 'legolas'].some((c) => { const r = findCharacterRegion(state, c); return !!r && THERE_AND_BACK_REGIONS.includes(r as RegionId) && settlementController(state, r as RegionId) !== 'shadow'; });
register('fp-char-17', separateViaCard({
  extraMove: 1,
  // The "Then, …" clause stands on its own: it reads where Gimli and Legolas ARE, not
  // where this card put them, so it fires once at the end of the card whether or not
  // anyone separated — and with Gimli or Legolas already standing in Dale, Erebor or
  // the Woodland Realm it is reason enough to play the card with an empty Fellowship
  // (report 476n3s6q0c1i2c2w).
  always: (state) => {
    if (!thereAndBackRousing(state)) return;
    // It ACTIVATES the Dwarves and the North and advances all three one step — nobody
    // goes to War unless a Nation was already one step away. The activation popups
    // come from activateNation, the rest is in the log; the card used to add its own
    // log line and a "roused to war" popup on top (player reports 2l302f3d2s3x0i2x,
    // 11153d5u314b0h27).
    activateNation(state, 'dwarves', { viaCompanion: true, by: 'There and Back Again' }); activateNation(state, 'north', { viaCompanion: true, by: 'There and Back Again' });
    advancePolitical(state, 'dwarves', 1); advancePolitical(state, 'elves', 1); advancePolitical(state, 'north', 1);
  },
  // …but only while one of those three Nations can still be moved by it.
  extraPlay: (state) => thereAndBackRousing(state)
    && (['dwarves', 'elves', 'north'] as Nation[]).some((n) => state.nations[n].step > 0 || !state.nations[n].active),
}));

// --- Nazgûl converge on the Fellowship. "Move any or all of the Nazgûl" is
//     auto-resolved to the decisive move — one Nazgûl flown to the Fellowship's
//     region — since that is the play that arms the card's secondary effect. ------
// Both Nazgûl cards print ONE condition — "Play if the Fellowship is on step 1 or
// higher on the Fellowship Track" — and nothing else. The reveal/Hunt half is an
// EFFECT, not a requirement: "it can happen that the effects of an Event card cannot
// be fully applied. In this case, the card can still be played, and its effects are
// applied to the maximum extent possible" (p.22). So the only extra guard is that
// there is a Nazgûl to move at all. (Report 3i1v1v: the card was additionally gated on
// the Nazgûl being able to REACH the Fellowship, which blocked the very common play of
// using it purely to reposition the Nazgûl.)
const nazgulOnMap = (state: GameState): boolean => nazgulFigureOnMap(state); // the Witch-king counts (p.25)
/** Is a Nazgûl figure (the Witch-king included) in the Fellowship's region — boxed
 *  inside a besieged Shadow Stronghold there counts too, since that is where a Nazgûl
 *  flying into that region lands. */
const nazgulWithFellowship = (state: GameState): boolean => {
  const loc = fellowshipRegion(state);
  if (!loc) return false; // on the Mordor Track no Nazgûl is "with" the Fellowship
  const f = figureForce(state, loc, 'shadow');
  return f.nazgul > 0 || f.characters.includes('witch-king');
};
// Nazgûl Search — move any/all Nazgûl; if one is then with the Fellowship, reveal it.
register('sh-char-09', {
  ...moveNazgulCard((state) => {
    if (state.fellowship.hidden && nazgulWithFellowship(state)) {
      log(state, null, 'event', 'Nazgûl Search reveals the Fellowship');
      // A reveal is never just a flag flip: the Free Peoples must move the figure up
      // to its Progress and reset Progress to 0 (p.39). beginReveal raises that
      // choice — it survives because finalize runs after the resolver clears the
      // card's own pending choice. (Report 3k733e: the Fellowship stayed put with its
      // Progress intact when this card revealed it.)
      beginReveal(state);
    }
  }),
  // Progress is always 0 on the Mordor Track, so the Mordor check only says out loud
  // what the Progress check already enforces — spelled the same on all three
  // Progress-gated cards (player report 270p173z086z1i3d).
  canPlay: (state) => state.fellowship.mordor === null && state.fellowship.progress >= 1 && nazgulOnMap(state),
});
// The Nazgûl Strike! — move any/all Nazgûl; then, if one is with the Fellowship,
// the card offers its printed CHOICE: "discard one Free Peoples Character Event
// card from the table OR roll for the Hunt" (John's call D — the discard branch was
// the last D13 residual). It is always asked, with "neither" as a third answer
// (2026-11-23, John's call on the Almanac note below).
register('sh-char-08b', {
  ...moveNazgulCard((state) => {
    if (nazgulWithFellowship(state)) {
      const tableFpChar = state.cards.fp.table.filter((id) => EVENT_BY_ID[id]?.deck === 'Character');
      // "You MAY either discard … or roll for the Hunt": always a question, with "neither"
      // among the answers. The Almanac: "it is almost always beneficial to the Shadow
      // player to roll for the Hunt, but there can be situations where he may not want
      // to (such as to avoid a reveal that would prevent his use of 'Cruel Weather' …)".
      state.pendingChoice = { owner: 'shadow', kind: 'nazgulStrike', data: { cards: tableFpChar } };
    }
  }),
  canPlay: (state) => state.fellowship.mordor === null && state.fellowship.progress >= 1 && nazgulOnMap(state),
});
/** Resolve the Nazgûl Strike choice: discard the named FP Character table card, or
 *  (discard omitted) roll for the Hunt. Public either way — table cards are open. */
export function resolveNazgulStrike(state: GameState, discard?: string, decline = false): void {
  const d = state.pendingChoice!.data as { cards: string[] };
  state.pendingChoice = null;
  if (decline) { log(state, null, 'event', 'The Nazgûl Strike! — neither a discard nor a Hunt roll'); return; }
  if (discard && d.cards.includes(discard)) {
    const t = state.cards.fp.table;
    const i = t.indexOf(discard);
    if (i >= 0) {
      t.splice(i, 1);
      state.cards.fp.discard.character.push(discard);
      log(state, null, 'event', `The Nazgûl Strike! — ${EVENT_BY_ID[discard]?.name ?? discard} is discarded from the table (no Hunt roll)`);
      return;
    }
  }
  log(state, null, 'event', 'The Nazgûl Strike! — Hunt roll');
  nazgulStrikeHunt(state);
}
/** "Roll for the Hunt (as if the Free Peoples player had moved the Fellowship)" — a
 *  real Hunt roll, not a bare tile draw: the Hunt Box dice (max 5) with the usual
 *  re-rolls and FP-dice bonus, a tile only on a success, and an Eye worth the number
 *  of successes (Almanac C 11: "a normal Hunt is triggered for all purposes"). No die
 *  enters the Hunt Box, since no Action die moved the Fellowship. It used to draw a
 *  tile straight away and throw an Eye out (player report yp4qcv008k4z6k7g). */
function nazgulStrikeHunt(state: GameState): void {
  resolveHunt(state, false);
}

// Return to Valinor: each non-besieged Elven Stronghold with Elven units takes a
// Hunt-style roll (1 die per unit, max 5; hit on 6). Playable only per the printed
// precondition — "Play if you control at least one Elven Stronghold", i.e. the
// SHADOW has captured one (player report: it was wrongly playable from turn 1).
function elvenStrongholds(state: GameState): string[] {
  return Object.keys(state.regions).filter((id) => REGIONS[id]!.nation === 'elves' && REGIONS[id]!.settlement === 'Stronghold'
    && !state.regions[id]!.besieged && (state.regions[id]!.units.elves?.regular ?? 0) + (state.regions[id]!.units.elves?.elite ?? 0) > 0);
}
const shadowControlsElvenStronghold = (state: GameState): boolean =>
  Object.keys(state.regions).some((id) => REGIONS[id]!.nation === 'elves' && REGIONS[id]!.settlement === 'Stronghold'
    && settlementController(state, id) === 'shadow');
register('sh-str-01', {
  canPlay: (state) => shadowControlsElvenStronghold(state) && elvenStrongholds(state).length > 0,
  apply(state) {
    // One strike per Elven Stronghold not under siege, through the same casualty prompt
    // as every other card that rolls at an Army (player reports 6f4a631y3j0w2x2n,
    // 29395e6o1y6r4y5e): "the Free People player may only select Elven units in those
    // regions to resolve any damage", and it is not an "attack", so Companions are
    // unaffected while Leaders fall with a destroyed Army (Almanac, "Return to Valinor").
    // It used to ask one "Regulars first or Elites first" question for every region at
    // once, and could take Gondor or Dwarf units standing with the Elves.
    const strikes: EventStrike[] = [];
    const lines: string[] = [];
    for (const id of elvenStrongholds(state)) {
      const u = state.regions[id]!.units.elves!;
      const roll = rollDiceFaces(state, Math.min(u.regular + u.elite, 5), 6); // card: max 5 dice
      const hits = roll.hits;
      if (hits > 0) strikes.push({ side: 'fp', region: id, hits, nation: 'elves', spare: true, card: 'sh-str-01' });
      // The standard Event-card roll line; the losses themselves "sail for Valinor"
      // (player report 0h4i6f5l6l2u6d00).
      log(state, null, 'event', rollLine('Return to Valinor scores', roll, rName(id)));
      lines.push(`${rName(id)}: rolled [${roll.dice.join(' ')}], ${hits === 0 ? 'no hits' : `${hits} hit${hits === 1 ? '' : 's'}`}`);
    }
    notify(state, `Hitting on 6 — ${lines.join('; ')}.`, 'Return to Valinor');
    runEventStrikes(state, strikes);
  },
});

// Lure of the Ring: a random Companion; the FP chooses Corruption=Level or to
// eliminate him. "If Gollum is the Guide" and "no Companions are left in the
// Fellowship" are the same situation (Gollum becomes the Guide exactly when the last
// Companion leaves), and then the card simply adds 1 Corruption (Almanac, C13) — so
// any revealed Fellowship is a target, with or without Companions (player report
// 2l3i6v046f3h241i: Gollum alone with the Ring-bearers, card refused).
register('sh-char-13', {
  canPlay: (state) => !state.fellowship.hidden && (isGollumGuide(state) || state.fellowship.companions.some((c) => COMPANION_SET.has(c))),
  apply(state) {
    if (isGollumGuide(state)) { sufferCorruption(state, 1, 'with Gollum as the Guide'); return; }
    const pool = state.fellowship.companions.filter((c) => COMPANION_SET.has(c));
    const companion = withRng(state, 'randomCompanion', (rng) => rng.pick(pool));
    state.pendingChoice = { owner: 'fp', kind: 'lureChoice', data: { companion, level: levelOf(companion) } };
    log(state, null, 'event', `Lure of the Ring tempts ${characterDef(companion)?.name ?? companion} (Level ${levelOf(companion)})`);
  },
});

// Challenge of the King: with Strider/Aragorn in a Gondor/Rohan Army, draw 3 Hunt
// tiles — all 3 Eyes eliminates him; otherwise the drawn Eye tiles leave the game.
function striderAragornArmy(state: GameState): { id: string; char: string } | null {
  for (const char of ['aragorn', 'strider']) {
    const id = findCharacterRegion(state, char);
    // "With a Free Peoples Army" — a garrison besieged in a Gondor or Rohan Stronghold
    // is one (p.31), with him inside it; the open field there is the besieger's, so
    // asking who holds the field refused the card (player report 043e6x3t254g264z).
    const army = id ? armyForceOf(state, id, 'fp') : null;
    if (id && (REGIONS[id]!.nation === 'gondor' || REGIONS[id]!.nation === 'rohan') && army?.characters.includes(char)) return { id, char };
  }
  return null;
}
register('fp-char-14', {
  canPlay: (state) => striderAragornArmy(state) !== null,
  apply(state) {
    const who = striderAragornArmy(state);
    if (challengeOfTheKing(state, who ? characterDef(who.char)?.name ?? who.char : undefined)) {
      if (who) {
        const r = figureForce(state, who.id, 'fp');
        r.characters = r.characters.filter((c) => c !== who.char);
        delete state.characters.inPlay[who.char];
        if (!state.characters.eliminated.includes(who.char)) state.characters.eliminated.push(who.char);
        log(state, null, 'event', `${characterDef(who.char)?.name ?? who.char} falls before the gaze of Sauron`); // player report 5h2q1r5r0c510k6q
      }
    }
  },
});

// Hordes From the East: recruit five S&E Regulars in a free S&E region adjacent to the
// eastern map edge. The list is the Almanac's, verbatim — "the recruitment may only
// occur in the following regions: East Rhûn, South Rhûn, Khand, or Far Harad". It used
// to be read off region geometry and came out one region short: East Rhûn touches the
// eastern edge and was never offered (player report 5j6e5a5o5d403m6f).
const EAST_EDGE_SE = ['east-rhun', 'south-rhun', 'khand', 'far-harad'];
// "Free" as every Shadow recruitment card means it (Almanac): a non-Settlement region
// with no Free Peoples Army in it, or a Settlement the Free Peoples have not captured.
const hordeRegionFree = (state: GameState, id: string): boolean =>
  armySide(state, id) !== 'fp' && (!REGIONS[id]?.settlement || settlementController(state, id) !== 'fp');
register('sh-str-21', {
  canPlay: (state) => isAtWar(state, 'southrons') && state.reinforcements.southrons.regular > 0
    && EAST_EDGE_SE.some((id) => hordeRegionFree(state, id)),
  targets: (state) => EAST_EDGE_SE.filter((id) => hordeRegionFree(state, id)).map((region) => ({ region, mode: 'recruit' as const })),
  applyTarget(state, _side, t) { placeUnits(state, 'southrons', t.region!, 5, 0); },
});

// Help Unlooked For: an FP Army relieves a besieged Stronghold — a relief attack
// INTO the Stronghold the Shadow is besieging (siege model: the besieger occupies
// the Stronghold region; the FP garrison sits in its siegeBox). The Shadow rolls one
// die less per FP unit in the box (min 1). (Pre-siege-rewrite this looked for the
// besieger ADJACENT to the Stronghold and counted the region's units as the garrison.)
function besiegedFpStronghold(state: GameState, id: string): boolean {
  return REGIONS[id]!.settlement === 'Stronghold' && state.regions[id]!.besieged
    && settlementController(state, id) === 'fp' && armySide(state, id) === 'shadow';
}
function helpUnlookedForTargets(state: GameState): EventTarget[] {
  const out: EventTarget[] = [];
  for (const sh of Object.keys(state.regions)) {
    if (!besiegedFpStronghold(state, sh)) continue;
    // The relieving Army must be ABLE to attack: at least one unit of a Nation At
    // War (player report: a not-At-War North Regular + Leader in Dale — the Regular
    // was forced to stay, the Leader "attacked" alone with 0 dice and died).
    for (const from of REGIONS[sh]!.adjacency) if (armySide(state, from) === 'fp' && hasAtWarUnit(state, from, 'fp')) out.push({ from, to: sh, mode: 'attack' });
  }
  return out;
}
register('fp-str-10', {
  canPlay: (state) => helpUnlookedForTargets(state).length > 0,
  targets: helpUnlookedForTargets,
  applyTarget(state, _side, t) {
    const box = state.regions[t.to!]!.siegeBox; // the boxed FP garrison
    const garrison = box ? forceUnitCount(box) : 0;
    // No card-level line: the battle's own opening line says the same (player
    // report 3c5w2n493z1y3t4b).
    startBattle(state, 'fp', t.from!, t.to!, { defenderDicePenalty: garrison, rearguard: cardAttackRearguard(state, t, 'fp') });
  },
});

// The Spirit of Mordor: choose a Shadow Army of ≥2 Nations, roll 5 dice, hit on 5+.
function multiNationShadowArmies(state: GameState): EventTarget[] {
  const out: EventTarget[] = [];
  for (const id of Object.keys(state.regions)) {
    // "A Shadow Army anywhere on the board" — a garrison besieged inside a Shadow
    // Stronghold is one too (p.31); reading the open field alone skipped it (player
    // report 526j5e3b1q335v6l).
    const f = armyForceOf(state, id, 'shadow');
    if (!f) continue;
    const nations = (Object.keys(f.units) as Nation[]).filter((n) => { const u = f.units[n]!; return u.regular > 0 || u.elite > 0; });
    if (nations.length >= 2) out.push({ region: id });
  }
  return out;
}
register('fp-str-05', {
  canPlay: (state) => multiNationShadowArmies(state).length > 0,
  targets: multiNationShadowArmies,
  applyTarget(state, _side, t) {
    const roll = rollDiceFaces(state, 5, 5);
    log(state, null, 'event', rollLine('The Spirit of Mordor scores', roll, `the Shadow Army in ${t.region}`));
    rollNotice(state, 'The Spirit of Mordor', roll, 5, `the Shadow Army in ${rName(t.region!)}`);
    // The Shadow chooses which units absorb the hits, as with Dreadful Spells (report
    // 29395e6o1y6r4y5e). Not an "attack": it "cannot affect or eliminate any Nazgûl or
    // Minions in the targeted region" (Almanac). A besieged garrison wiped out leaves
    // its Stronghold to the besieger (the shared `spare` strike handles both).
    queueOrApplyEventCasualties(state, 'shadow', t.region!, roll.hits, undefined, { spare: true, card: 'fp-str-05' });
  },
});

// --- The Red Arrow: advance Rohan + recruit a Rohan unit (R or E) & Leader in Edoras ----
register('fp-str-09', recruitChoiceCard('fp', [{ nation: 'rohan', region: 'edoras' }], {
  // Printed precondition is "Gondor is active", but an explicit canPlay REPLACES
  // recruitChoiceCard's default "some slot is recruitable" guard, so the card could be
  // played with Rohan already At War and Edoras captured — advancing nothing and
  // recruiting nowhere (player report). Effects still apply "to the max extent
  // possible" (p.22), so a partial effect is fine; only a wholly empty play is barred.
  canPlay: (state) => state.nations.gondor.active
    && (state.nations.rohan.step > 0 || recruitable(state, 'fp', 'edoras')),
  apply: (state) => advancePolitical(state, 'rohan', 1),
  leaders: [{ nation: 'rohan', region: 'edoras' }],
}));

// --- Hill-Trolls: replace two Sauron Regulars on the board with Elites ------------
// The card says "Replace two", not "up to two": Event effects are mandatory and apply
// to the maximum extent possible (p.22), so there is no stop-early "done" — the card
// ends on its own once no Regular (or no Elite in reinforcements) is left (player
// report 3b156u441e4m3i6a). A garrison besieged in its Stronghold is still on the
// board, so its Regulars count too (player report 3n4q1b5m6n5y4d2g: Dol Guldur under
// siege could not be picked).
const sauronRegularsAt = (state: GameState, id: RegionId): number =>
  figureForce(state, id, 'shadow').units.sauron?.regular ?? 0;
register('sh-str-15', {
  canPlay: (state) => isAtWar(state, 'sauron') && state.reinforcements.sauron.elite > 0
    && Object.keys(state.regions).some((id) => sauronRegularsAt(state, id) > 0),
  // The player chooses WHICH Regulars (board-click a region with one), not an
  // arbitrary first-found pair.
  repeat: 2, noDone: true,
  targets(state) {
    if (state.reinforcements.sauron.elite <= 0) return [];
    return Object.keys(state.regions)
      .filter((id) => sauronRegularsAt(state, id) > 0)
      .map((region) => ({ region, figure: 'elite' as const }));
  },
  applyTarget(state, _side, t) {
    if (!t.region) return;
    const u = figureForce(state, t.region, 'shadow').units.sauron;
    if (!u || u.regular <= 0 || state.reinforcements.sauron.elite <= 0) return;
    u.regular--; u.elite++; state.reinforcements.sauron.regular++; state.reinforcements.sauron.elite--;
    log(state, null, 'event', `Shadow replaces a Sauron Regular with an Elite in ${t.region}`);
  },
});

// --- The King is Revealed: recruit 5 Sauron Regulars + a Nazgûl in Minas Morgul -
register('sh-str-18', {
  // It also needs something to place in Minas Morgul: a Sauron Regular or a Nazgûl left
  // in reinforcements, and a Minas Morgul the Shadow can recruit into (player report 632u6l2z0v0w5669).
  canPlay: (state) => characterInPlay(state, 'aragorn') // "Play if Aragorn is in play"
    && (canPlaceIn(state, 'sauron', 'minas-morgul', 'regular')
      || (((state.reinforcements.sauron as { nazgul?: number }).nazgul ?? 0) > 0 && recruitable(state, 'shadow', 'minas-morgul'))),
  apply(state) {
    // Room is read from the stack the recruit would actually JOIN — under a siege that
    // is the garrison's box (five units), not the region's open field, which holds the
    // besieger. Reading the region made the whole recruit fail silently there.
    // A full stack still recruits in full; the excess is trimmed afterwards (placeUnits).
    const dest = eventRecruitTarget(state, 'minas-morgul', 'shadow');
    const n = dest ? Math.max(0, Math.min(5, state.reinforcements.sauron.regular)) : 0;
    if (n > 0) recruit(state, 'sauron', 'minas-morgul', n, 0, { ignoreAtWar: true });
    // Nazgûl don't count toward the Army stacking limit, but they DO obey the
    // recruiting restrictions — nothing musters into an enemy-held Minas Morgul.
    cardRecruitNazgul(state, 'minas-morgul', 1);
  },
});
