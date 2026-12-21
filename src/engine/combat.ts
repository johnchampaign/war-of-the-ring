// Interactive battle resolution (rules-spec §7). Combat is a resumable
// sub-machine: it pauses with a PendingChoice for each side's combat-card play
// EVERY round (gated by the card's "Play if…" precondition), casualty selection
// (when the choice is meaningful), the attacker's cease/continue decision, and
// the defender's retreat decision — honoring the prompt-for-every-choice fidelity
// decision. Still deferred: initiative-ordered resolution of competing effects
// (a card's initiative only matters when both sides' effects collide — see D5)
// and a few intricate per-effect cards (e.g. Mûmakil's two timings).
import type { GameState, Nation, RegionId, Side, PendingCombat, CardRoll, BattleRecord } from './types';
import { REGIONS, REGION_IDS, NATIONS_DEF, sideOfNation, EVENT_BY_ID, COMPANIONS, UPGRADES, levelOf, characterSide, characterDef, nationName, followOptions } from './data';
import { withRng } from './rng';
import { unitCount, captureIfEnemySettlement, armySide, freeForMovement, fellowshipRegion, armyForceOf, freeRegion, settlementController, forceUnitCount, forceLeadership, charDieLeaders, liftSiegeIfAbandoned, mergeForceInto, moveOwnLeaders, activateOnCompanionLand, type Force, type MoveSelection, armySelectionReason, type ArmyMoveRules } from './armies';
import { onArmyAttacked, activateNation } from './politics';
import { shadowBarredFromRegion, shadowBarringCard, fpCombatCardsBarredAt, wormtongueRousedByAttackAt } from './persistent';
import { combatModsFor, variableCostFor, hasCombatEffect, EMPTY_MODS, COMPANION_SET, type CombatMods, type VariableCost } from './combatCards';
import { log, sideDoes, andList } from './log';
import { getHandler } from './handlers/registry';

// Safety backstop only — a real field battle terminates when the attacker ceases
// or one side is wiped (always, since every round removes units). Set well above
// any legitimate battle's length (grinding a full 10-unit stack takes ~6 rounds at
// ~1.7 hits/round, more with leadership re-rolls) so the cap never cuts a genuine
// fight short; it exists purely to guarantee the sub-machine can't loop forever.
const MAX_ROUNDS = 15;
/** The one card that caps the DEFENDER's dice for a whole battle (its attack). */
const DEF_DICE_PENALTY_CARD = 'fp-str-10';
const clamp = (lo: number, hi: number, v: number): number => Math.max(lo, Math.min(hi, v));
const other = (s: Side): Side => (s === 'fp' ? 'shadow' : 'fp');
// A side's NAME for the log. The side ids ('fp'/'shadow') are engine data and must
// never reach the player's eye — "shadow attacks Minas Tirith" reads like a typo
// (player reports 0l0v3t532p700f17, 5v2p4r3a5s1i5o5z). Payloads keep the raw id.
const sideLabel = (s: Side): string => (s === 'fp' ? 'Free Peoples' : 'Shadow');

/** A combat card's initiative for resolution order (lower resolves first). For a
 *  ranged/multi-effect card ("3-5") use its earliest effect (the min). Unknown
 *  initiative resolves last. */
function cardInitiative(cardId: string): number {
  const ini = EVENT_BY_ID[cardId]?.initiative;
  if (typeof ini === 'number') return ini;
  if (typeof ini === 'string') { const m = ini.match(/\d+/); return m ? Number(m[0]) : 99; }
  return 99;
}

/** Is `target` within `n` region-steps of `from` (inclusive)? Bounded BFS. */
function withinRegions(from: RegionId, target: RegionId, n: number): boolean {
  const seen = new Set([from]);
  let layer = [from];
  for (let d = 0; d < n; d++) {
    const next: RegionId[] = [];
    for (const r of layer) for (const adj of REGIONS[r]?.adjacency ?? []) if (!seen.has(adj)) { seen.add(adj); next.push(adj); }
    layer = next;
  }
  return seen.has(target);
}

/** All free adjacent regions a `side` army could retreat into. A retreat needs a
 *  FREE REGION (p.10) — not merely one free for the purposes of Army movement — so an
 *  enemy-controlled Settlement is out even when empty (Almanac, "Appendix: Moving and
 *  Retreating"; player report 5u4q1y0m5o1y6l4m offered Westemnet). The Almanac says the
 *  same examples "apply to the 'Scouts' Combat card", so the pre-combat retreat uses
 *  this too. A Shadow Army also cannot retreat into a region warded by A Power too Great
 *  or The Power of Tom Bombadil (Almanac, Tom Bombadil: "moving (or retreating) from The
 *  Shire to Buckland is not permitted"; player report 4l46195y4i6u6x73). */
function freeAdjacentRegions(state: GameState, regionId: RegionId, side: Side): RegionId[] {
  return REGIONS[regionId]!.adjacency.filter((adj) => freeRegion(state, adj, side)
    && !(side === 'shadow' && shadowBarredFromRegion(state, adj)));
}
/** The first such region, or null (used for "can retreat?" / pre-combat retreats). */
const nationsWithUnits = (state: GameState, id: RegionId): Nation[] =>
  (Object.keys(state.regions[id]!.units) as Nation[]).filter((n) => (state.regions[id]!.units[n]!.regular + state.regions[id]!.units[n]!.elite) > 0);

/** Hits for one side's roll, applying that side's combat-card mods and the
 *  enemy's penalty mods. */
/** A combat roll's faces, for the battle popup: the main dice, any leadership
 *  re-rolls, and the to-hit target so the UI can colour the hits. */
// Following another rules engine (protocol/wotr-protocol-bot.mjs): the switches are in data.ts (followOptions).
export { followOptions };

export interface CombatRoll { dice: number[]; rerolls: number[]; target: number; rerollTarget?: number;
  /** Automatic hits granted by a card with no die behind them (Great Host's 2:1
   *  free hit, Shield Wall-style "+1 if you scored any"). */
  auto?: number;
  /** Confusion: unmodified '1's in THIS roll, each one a hit against the roller's
   *  OWN Army (and barred from the Leader re-roll). Scored by the enemy's card, so
   *  it is not part of `hits` — the round machine adds it to the other side's total. */
  backfire?: number;
  /** The enemy's card cancelled this roll's Leader re-roll (Foul Stench, when the
   *  Nazgûl Leadership is high enough) — and with it every effect paid for or scored
   *  on that re-roll: Mighty Attack, Andúril, Blade of Westernesse, Fateful Strike. */
  rerollCancelled?: boolean;
  /** Hits scored by the Leader re-roll dice alone — what Blade of Westernesse, Fateful
   *  Strike and Black Breath key off ("If your Leader re-roll scores…", Card Text
   *  Reference; Almanac: "Only a hit from a Leader re-roll can trigger this"). */
  rerollHits?: number }
/** Mûmakil's initiative-5 bonus hit for each side: +N if, right after the Leader
 *  re-roll, that side has scored more hits than the enemy so far (Almanac, Mûmakil).
 *  `atkHits`/`defHits` are the rolled totals including each side's own automatic card
 *  hits (`roll.auto`, No Quarter / Nameless Wood, also initiative 5). Tied initiatives
 *  resolve the defender's card first, so a DEFENDING Mûmakil does not yet see the
 *  attacker's automatic hits, while an attacking one does see the defender's. Each
 *  side's Confusion '1's (`roll.backfire`) are hits for the enemy, whose card scored them. */
export function outscoreBonusHits(aMods: CombatMods, dMods: CombatMods, atkHits: number, defHits: number,
  aRoll: CombatRoll, dRoll: CombatRoll): { atk: number; def: number } {
  const atkScored = atkHits + (dRoll.backfire ?? 0);
  const defScored = defHits + (aRoll.backfire ?? 0);
  return {
    atk: aMods.bonusHitIfOutscore && atkScored > defScored ? aMods.bonusHitIfOutscore : 0,
    def: dMods.bonusHitIfOutscore && defScored > atkScored - (aRoll.auto ?? 0) ? dMods.bonusHitIfOutscore : 0,
  };
}

function rollHits(state: GameState, ownRegion: RegionId, enemyRegion: RegionId, side: Side,
  baseTarget: number, ownMods: CombatMods, enemyMods: CombatMods, whiteRiderForfeit = false, roll?: CombatRoll, force?: Force,
  enemyForce?: Force): number {
  // `force` (a siege box) overrides where this side's figures are read from — used
  // for the boxed DEFENDER in a siege assault (they're in to.siegeBox, not the region).
  const own: Force = force ?? state.regions[ownRegion]!;
  // Captain of the West: "Adds 1 to the Combat Strength of a Free Peoples Army with
  // this Companion (CUMULATIVE if more Captains of the West are in the battle) up to a
  // maximum of 5 Combat dice" (Almanac, the Companion entries). It used to be a flat
  // +1 for "any Captain present", so Aragorn and Gimli together bought what Gimli
  // alone did (player report 3m4h5z). Words of Power cancels the abilities of the ONE
  // Companion its owner named, so only a named Captain comes off the count.
  const silenced = silencedCompanion(own, side, enemyMods);
  let captains = side === 'fp' ? own.characters.filter((c) => CAPTAINS.has(c) && c !== silenced).length : 0;
  let count = Math.min(5, forceUnitCount(own) + captains);
  if (enemyMods.maxDiceEnemy != null) count = Math.min(count, enemyMods.maxDiceEnemy);
  // Dread and Despair: "rolls one Combat die less (to a minimum of one)".
  if (enemyMods.enemyDiceReduction) count = Math.max(1, count - enemyMods.enemyDiceReduction);
  // "Both Armies add N…" (Deadly Strife, Desperate Battle) also lifts THIS side's dice.
  const shared = enemyMods.symmetricBonus ? enemyMods : null;
  const rollBonus = (ownMods.rollBonus ?? 0) + (shared?.rollBonus ?? 0);
  const rerollBonus = (ownMods.rerollBonus ?? 0) + (shared?.rerollBonus ?? 0);
  // Two targets: the cards bonus the Combat roll and the Leader re-roll separately.
  // Enemy to-hit penalties (Advantageous Position, Confusion) name the Combat roll only.
  const target = clamp(2, 6, baseTarget - rollBonus + (enemyMods.enemyRollPenalty ?? 0));
  const rerollTarget = clamp(2, 6, baseTarget - rerollBonus);
  // Forfeiting a Companion's Leadership (Mighty Attack) costs re-roll dice.
  let leadVal = forceLeadership(state, own, side);
  // Gandalf the White "The White Rider": when the FP chose (at battle start) to forfeit
  // his Leadership, all Nazgûl Leadership (incl. the Witch-king) is negated this battle.
  if (whiteRiderForfeit) {
    leadVal = Math.max(0, leadVal - (side === 'shadow' ? nazgulLeadership(own) : 1));
  }
  // Words of Power: the named Companion's Leadership is cancelled this round. (When he
  // is Gandalf the White with The White Rider in use, the caller has already switched
  // the ability off for the round, so his Leadership comes off here exactly once.)
  if (silenced) leadVal = Math.max(0, leadVal - (characterDef(silenced)?.leadership ?? 0));
  // The five-dice cap (p.28) bites only here, after every forfeit and penalty.
  // While following (followOptions.forfeitedLeadership): Mighty Attack's forfeit is the chosen Companion's Leadership.
  const forfeited = ownMods.guaranteedHits && followOptions.forfeitedLeadership?.side === side ? followOptions.forfeitedLeadership.n : null;
  const lead = Math.min(5, Math.max(0, leadVal - (forfeited ?? ownMods.ownLeadershipPenalty ?? 0)));
  // Foul Stench cancels the FP Leader re-roll only "if the Nazgûl Leadership equals or
  // exceeds the total Free Peoples Leadership" (p. card text). `side` here is the side
  // ROLLING, so this fires while the FP rolls and the Shadow holds the card. NAZGÛL
  // Leadership only — the Mouth of Sauron's and Saruman's used to count (player
  // report 1q195n1v414a1u27) — and the FP total is after any White Rider forfeit.
  let conditionalNegate = false;
  if (enemyMods.negateEnemyRerollIfNazgulDominant && side === 'fp') {
    const shadow = enemyForce ?? state.regions[enemyRegion]!;
    conditionalNegate = nazgulLeadership(shadow, whiteRiderForfeit) >= leadVal;
  }
  const allowReroll = !enemyMods.negateEnemyReroll && !conditionalNegate;
  // Mighty Attack and Andúril forfeit a Leadership "before rolling the dice for your
  // Leader re-roll"; with the re-roll cancelled there is nothing to forfeit it for, so
  // the card is negated outright (Almanac, Foul Stench: it "completely negates
  // Andúril, Blade of Westernesse, Mighty Attack, and Fateful Strike").
  const guaranteed = allowReroll ? (ownMods.guaranteedHits ?? 0) : 0;
  if (roll) { roll.dice = []; roll.rerolls = []; roll.target = target; roll.rerollTarget = rerollTarget; }
  if (roll && !allowReroll) roll.rerollCancelled = true;
  // Confusion (held by the ENEMY): our unmodified '1's hit our own Army and may not
  // be re-rolled. Counted from the RAW face, which is what "unmodified" means — a
  // roll bonus never rescues a 1.
  const onesBackfire = !!enemyMods.enemyOnesBackfire;
  let backfire = 0;
  let hits = withRng(state, 'combatRoll', (rng) => {
    let h = 0, failed = 0;
    for (let i = 0; i < count; i++) {
      const d = rng.rollDie(6); roll?.dice.push(d);
      if (d === 6 || (d !== 1 && d >= target)) h++;
      else if (d === 1 && onesBackfire) backfire++; // a miss that cannot be re-rolled
      else failed++;
    }
    // The re-roll ALLOWANCE is fixed before any die is thrown (p.30: re-roll one die
    // per Leadership point, up to the number of misses). It must not be the loop
    // condition — `failed--` below mutates it, so a re-roll that HIT used to steal a
    // re-roll die from the ones still owed (player report: 3 misses with Leadership
    // 5 got only 2 re-rolls, because the first re-roll hit).
    // Mighty Attack / Andúril's "before rolling the dice for your Leader re-roll … change one missed die roll to a
    // hit": the miss becomes a hit BEFORE the re-roll and is not re-rolled. (It used to be turned after the
    // re-roll, which let that die be re-rolled first: a free extra re-roll whenever Leadership covered every miss.)
    const early = Math.min(guaranteed, failed);
    h += early; failed -= early;
    const rerollDice = allowReroll ? Math.min(lead, failed) : 0;
    let rh = 0;
    for (let i = 0; i < rerollDice; i++) { const d = rng.rollDie(6); roll?.rerolls.push(d); if (d === 6 || (d !== 1 && d >= rerollTarget)) { h++; rh++; failed--; } }
    if (roll) roll.rerollHits = rh;
    return h;
  });
  // AUTOMATIC hits, which no die shows. Record them, or the line reads "[5 6 1 1 6]
  // on 6+ re-roll [6 4 2] -> 4 hits" when the dice justify only three, and a player
  // reasonably reports the count as broken.
  // NB Great Host (bonusHitsIfOutnumber) does NOT belong here: its text times the
  // 2:1 comparison "after removing casualties from the Combat roll and Leader
  // re-roll", so it resolves in the round machine's post-casualty step. Evaluating
  // it mid-roll was wrong in BOTH directions (own casualties can drop the owner
  // below 2:1; enemy casualties can bring them within it) — the earlier spec note
  // claiming the mid-roll timing was "strictly conservative" was mistaken.
  let auto = 0;
  if ((ownMods.bonusHitsIfAny ?? 0) > 0 && hits > 0) auto += ownMods.bonusHitsIfAny!;
  if (auto > 0 && roll) roll.auto = (roll.auto ?? 0) + auto;
  if (backfire > 0 && roll) roll.backfire = backfire;
  return hits + auto;
}

const MINION_SET = new Set(['witch-king', 'saruman', 'mouth-of-sauron']);

/** Apply a combat card's enemy-figure eliminations after the rolls. Returns the
 *  owner's remaining hits (Blade of Westernesse spends a hit per Minion killed).
 *  Eliminated Nazgûl return to the Sauron reinforcements; Minions are removed for
 *  good. All three cards trigger on hits scored by the LEADER RE-ROLL (`rerollHits`),
 *  not the round's total — they used to fire on any hit, so a Blade of Westernesse
 *  whose re-roll missed still killed Saruman (player report 2x5x0a1b3f4g2j4t).
 *  The lines are returned rather than logged: the cards resolve at initiative 6, after
 *  the dice, so the caller logs them after the round's dice line (same report).
 *  `e` is the TARGET side's Force — it differs from the region whenever one side is in
 *  the siege box (assault or sortie), where the region's own `units`/`characters`
 *  belong to the OTHER side. */
function applyCombatEliminations(state: GameState, e: Force, mods: CombatMods, ownHits: number,
  rerollHits: number, lines: string[], ask?: { chooser: Side; card: string | null; target: 'attacker' | 'defender'; queue: NonNullable<PendingCombat['pendingKills']> }): number {
  let hits = ownHits;
  // WHICH figure falls is the card owner's choice whenever there is more than one
  // (player report 5p331i3s2a5j100w): the kill is queued for the 'combatKills' step,
  // which asks. With a single candidate it happens here, as before. The options are
  // listed with the old automatic pick first, so an AI that takes the first keeps
  // playing as it did.
  const settle = (options: string[], cardName: string): void => {
    if (!options.length) return;
    if (options.length === 1 || !ask) { lines.push(combatKill(state, e, options[0]!, cardName)); return; }
    ask.queue.push({ chooser: ask.chooser, card: ask.card, target: ask.target, options });
  };
  // Fateful Strike: "If your Leader re-roll scores one hit, additionally eliminate a
  // Nazgûl. If the re-roll scores two or more hits, you can eliminate a Minion instead
  // of a Nazgûl." No hit is spent ("additionally"). The Witch-king is a Minion, so he
  // needs the two hits (Almanac).
  if (mods.eliminateNazgulIfHit && rerollHits > 0) {
    const minions = rerollHits >= 2 ? e.characters.filter((c) => MINION_SET.has(c)) : [];
    settle([...minions, ...(e.nazgul > 0 ? ['nazgul'] : [])], 'the Fateful Strike');
  }
  // Blade of Westernesse: "Use one hit during the Leader re-roll to eliminate one
  // Minion" — the hit is spent on the kill (Almanac: it must be, if a Minion is there).
  if ((mods.eliminateMinion ?? 0) > 0 && rerollHits > 0 && hits > 0) {
    const minions = e.characters.filter((c) => MINION_SET.has(c));
    if (minions.length) { hits -= 1; settle(minions, 'the Blade of Westernesse'); }
  }
  // Black Breath: "If your Leader re-roll scores at least one hit, you may additionally
  // eliminate one Free Peoples Leader … or a Companion, if the number of hits equals or
  // exceeds the Companion's Level" — re-roll hits, and no hit spent. The Shadow picks;
  // the highest-Level Companion within reach is offered first.
  if (mods.blackBreath && rerollHits > 0) {
    const comps = e.characters.filter((c) => COMPANION_IDS.has(c) && levelOf(c) <= rerollHits).sort((a, b) => levelOf(b) - levelOf(a));
    settle([...comps, ...(e.leaders > 0 ? ['leader'] : [])], 'the Black Breath');
  }
  return hits;
}

/** Eliminate one figure a combat card struck (a Character id, 'nazgul' or 'leader')
 *  from `e`; returns its log line. Nazgûl return to the reinforcements; Characters and
 *  Free Peoples Leaders are gone for good. */
function combatKill(state: GameState, e: Force, who: string, cardName: string): string {
  if (who === 'nazgul') {
    e.nazgul = Math.max(0, e.nazgul - 1);
    state.reinforcements.sauron.nazgul = (state.reinforcements.sauron.nazgul ?? 0) + 1;
    return `a Nazgûl falls to ${cardName}`;
  }
  if (who === 'leader') { e.leaders = Math.max(0, e.leaders - 1); return `a Free Peoples Leader falls to ${cardName}`; }
  const i = e.characters.indexOf(who);
  if (i >= 0) e.characters.splice(i, 1);
  if (!state.characters.eliminated.includes(who)) state.characters.eliminated.push(who);
  delete state.characters.inPlay[who];
  return `${characterDef(who)?.name ?? who} falls to ${cardName}`;
}
const KILL_CARD_NAME = (card: string | null, mods: { eliminateNazgulIfHit?: number; eliminateMinion?: number; blackBreath?: boolean }): string =>
  mods.eliminateNazgulIfHit ? 'the Fateful Strike' : mods.eliminateMinion ? 'the Blade of Westernesse' : mods.blackBreath ? 'the Black Breath' : (card ? EVENT_BY_ID[card]?.combat?.title ?? 'the card' : 'the card');

/** Answer a pending combat-card elimination ('combatKill'): `who` falls. */
export function resolveCombatKill(state: GameState, who: string): void {
  const pc = state.pendingCombat!;
  const k = pc.pendingKills?.[0];
  if (!k || !k.options.includes(who)) throw new Error('That figure cannot be eliminated by this card.');
  pc.pendingKills!.shift();
  if (!pc.pendingKills!.length) pc.pendingKills = undefined;
  state.pendingChoice = null;
  const e = k.target === 'attacker' ? atkForce(state, pc) : defForce(state, pc);
  const mods = (k.card ? combatModsFor(k.card) : null) ?? {};
  log(state, null, 'combat', combatKill(state, e, who, KILL_CARD_NAME(k.card, mods)));
  if (k.card) state.log[state.log.length - 1]!.card = k.card;
}

// --- Per-casualty allocation (rulebook p.30) ---------------------------------
// "For each hit, remove one Regular, OR replace one Elite with a Regular.
//  Alternatively, for every TWO hits, you may remove one Elite."
// This used to be a single regularsFirst/elitesFirst PLAN applied to the whole
// batch, which cannot express the mixed allocations the rules allow — a besieged
// {3R,3E} taking 3 hits could only become {3E} (siege kept, 3 dice) or {6R} (5
// dice, no Elite left to press the assault), never the 1R+1E the player wanted
// (player report). Each hit is now its own choice, and the "two hits for one
// Elite" option exists at all for the first time.
export type CasualtyStepKind = 'removeRegular' | 'reduceElite' | 'removeElite';
export interface CasualtyOption { step: CasualtyStepKind; nation: Nation; cost: number }

/** Every legal way to absorb the next hit(s) from this Force. The nation is part of
 *  the choice: which Nation loses a figure is the owner's call (p.30), and it matters
 *  (a Nation's pool, and whether its Elites survive to press a siege). */
export function casualtyOptions(f: Force, hits: number, owner?: { state: GameState; side: Side; nation?: Nation }): CasualtyOption[] {
  const out: CasualtyOption[] = [];
  if (hits <= 0) return out;
  for (const n of Object.keys(f.units) as Nation[]) {
    // A card that may only take ONE Nation's units (Return to Valinor: "the Free
    // People player may only select Elven units", Almanac).
    if (owner?.nation && n !== owner.nation) continue;
    const u = f.units[n]; if (!u) continue;
    if (u.regular > 0) out.push({ step: 'removeRegular', nation: n, cost: 1 });
    // NB this hides "Reduce" ONLY in the no-replacement case — whenever a Regular is
    // available the Elite really does become a Regular, so the option stands at any
    // number of hits, and the unit count it leaves behind is exactly why (report
    // 5b2o1o374u5i436p asked us to re-check that, and it holds).
    // With no Regular anywhere to replace it, "reducing" an Elite eliminates it
    // outright (p.30), so the two offers end in the same place — the Elite gone — and
    // differ only in price: 1 hit for the reduction, 2 for the removal. With 2+ hits
    // still to assign, paying the cheaper price just leaves a hit to fall on ANOTHER
    // unit, so the reduction is strictly the worse buy and is not offered as a
    // separate — and mislabelled — option (player report 6q6h2i1o102a2m6k). With one
    // hit it stays: it is then the only way to take the hit on that Elite.
    // (While following, offered whatever the hits: the followed game's player may take it so; followOptions.reduceAlways.)
    if (u.elite > 0 && (followOptions.reduceAlways || !(hits >= 2 && owner && !eliteHasReplacement(owner.state, n, owner.side)))) out.push({ step: 'reduceElite', nation: n, cost: 1 });
    if (u.elite > 0 && hits >= 2) out.push({ step: 'removeElite', nation: n, cost: 2 });
  }
  return out;
}

/** Reduce one Elite of `nation` in `f` to a Regular (p.30). The Elite FIGURE comes
 *  off the board — back to the reinforcements for the Shadow, among the casualties for
 *  the Free Peoples — and every reduction path (casualty choice, batch plan, pressing a
 *  siege assault) goes through here so the figure count is conserved. (It once swapped
 *  only the board figures, and four siege-extensions left the Shadow with 40 Sauron
 *  Regulars out of 36 — player report: "where are all my trolls!")
 *  Where the replacement Regular comes from, p.30: "the Regular unit can be taken from
 *  the previous casualties (if any). Otherwise, the player takes the replacement from
 *  the available reinforcements, if able. … If no Regular units are available in
 *  either the casualties or the reinforcements, the Elite unit cannot be replaced and
 *  is eliminated without further effect." Shadow casualties ARE the reinforcements, so
 *  only the Free Peoples have a separate pile to draw on first (player report
 *  2b0l0z6j322n2m2x: the FP replacement always came out of the reinforcements). */
/** Whether an Elite of `nation` reduced now would get a replacement Regular (from the
 *  Free Peoples casualties or the reinforcements — see reduceElite). When it
 *  wouldn't, the "reduction" eliminates the Elite outright. */
export function eliteHasReplacement(state: GameState, nation: Nation, side: Side): boolean {
  if (state.reinforcements[nation].regular > 0) return true;
  return side === 'fp' && fpRegularCasualties(state, nation) > 0;
}

export function reduceElite(state: GameState, f: Force, nation: Nation, side: Side): void {
  const u = f.units[nation]!;
  const pool = state.reinforcements[nation];
  const fromCasualties = side === 'fp' && fpRegularCasualties(state, nation) > 0;
  u.elite -= 1;
  if (side === 'shadow') pool.elite += 1;
  if (fromCasualties) u.regular += 1;
  else if (pool.regular > 0) { pool.regular -= 1; u.regular += 1; }
  // else: no Regular anywhere — the Elite is simply eliminated.
}

/** Free Peoples Regulars of `nation` among the casualties. The game never keeps that
 *  pile as its own field; it doesn't need to, because FP figures never leave the game
 *  any other way: every Regular that is neither on the board (open field, siege box,
 *  a battle's stashed rearguard) nor in the reinforcements is a casualty. */
export function fpRegularCasualties(state: GameState, nation: Nation): number {
  let total = NATIONS_DEF[nation]!.reinforcements.regular;
  for (const id of REGION_IDS) {
    const def = REGIONS[id]!;
    if ((def.setupNation ?? def.nation) === nation) total += def.setup?.regular ?? 0;
  }
  let present = state.reinforcements[nation].regular;
  for (const id of REGION_IDS) {
    const r = state.regions[id]!;
    present += (r.units[nation]?.regular ?? 0) + (r.siegeBox?.units[nation]?.regular ?? 0);
  }
  present += state.pendingCombat?.rearguard?.units[nation]?.regular ?? 0;
  // While following another rules engine's game: less the Regulars that game does not count as casualties (its own
  // count, at the last position taken from it: followOptions.fpCasualtyOffset).
  return Math.max(0, total - present - (followOptions.fpCasualtyOffset?.[nation] ?? 0));
}

/** Apply ONE allocation. Returns the hits it consumed (0 if it was illegal).
 *  Shadow figures recycle to reinforcements; FP losses are permanent (p.30). */
function applyCasualtyOption(state: GameState, f: Force, side: Side, opt: CasualtyOption): number {
  const u = f.units[opt.nation]; if (!u) return 0;
  if (opt.step === 'removeRegular' && u.regular > 0) {
    u.regular -= 1; if (side === 'shadow') state.reinforcements[opt.nation].regular += 1;
  } else if (opt.step === 'reduceElite' && u.elite > 0) {
    reduceElite(state, f, opt.nation, side);
  } else if (opt.step === 'removeElite' && u.elite > 0) {
    u.elite -= 1; if (side === 'shadow') state.reinforcements[opt.nation].elite += 1;
  } else return 0;
  if (u.regular === 0 && u.elite === 0) delete f.units[opt.nation];
  return opt.cost;
}

/** Absorb every hit whose allocation is FORCED (exactly one legal option), so the
 *  player is never asked to "choose" a non-choice. Returns the hits still open. */
function absorbForced(state: GameState, f: Force, side: Side, hits: number, nation?: Nation, card?: string): number {
  let left = hits;
  const taken: string[] = [];
  // Enough hits to destroy every unit there (a Regular takes one, an Elite two) leaves
  // nothing to choose: whatever the order, all of them fall. Asking anyway made the
  // other player wait — online, for him to log on (player report 82pv41soao2luug6).
  const capacity = (Object.keys(f.units) as Nation[]).filter((n) => !nation || n === nation)
    .reduce((t, n) => t + (f.units[n]?.regular ?? 0) + 2 * (f.units[n]?.elite ?? 0), 0);
  const overwhelmed = left >= capacity && capacity > 0;
  for (;;) {
    const opts = casualtyOptions(f, left, { state, side, nation });
    if (left <= 0 || opts.length === 0 || (opts.length !== 1 && !overwhelmed)) break;
    // When everything falls anyway, take each Elite off with its two hits rather than
    // reducing it first: for the Free Peoples a reduction would also spend a Regular
    // from their reinforcements, only for it to die too — the strictly worse order, so
    // nobody would pick it (rules-spec D5). For the Shadow the two orders are identical.
    const o = overwhelmed ? (opts.find((x) => x.step === 'removeRegular') ?? opts.find((x) => x.step === 'removeElite') ?? opts[0]!) : opts[0]!;
    const what = casualtyPhrase(state, side, o); // before the Regular is taken
    const spent = applyCasualtyOption(state, f, side, o);
    if (spent <= 0) break; // defensive: never spin
    left -= spent;
    taken.push(what);
  }
  // Forced allocations skip the prompt (there is no decision), but they must NOT
  // skip the log: an invisible casualty reads as a broken battle. Two reports in
  // one day — '2E took my hit and I concluded Shield Wall cancelled it', and 'the
  // log didn't say that' on an Elite reduction — were both this silence.
  // One line per unit, the same as a chosen casualty — forced losses used to share one
  // line while chosen ones each had their own (player report 692l2005000t3z4m).
  // No "(forced)" tag: whether a loss was forced or chosen does not matter in the log
  // (player report 016j5h5h2f1v1t21).
  for (const what of taken) log(state, null, casualtyLogKind(state), cardVoice(what, card));
  return left;
}
/** A card that takes its losses in its own words: Return to Valinor's Elves do not
 *  fall, they "sail for Valinor" (player report 0h4i6f5l6l2u6d00). */
function cardVoice(what: string, card?: string): string {
  return card === 'sh-str-01' ? what.replace(/ falls$/, ' sails for Valinor') : what;
}
/** "a Sauron Regular is eliminated" — read BEFORE the option is applied (whether an
 *  Elite is reduced or eliminated depends on a Regular being available to replace it). */
function casualtyPhrase(state: GameState, side: Side, o: CasualtyOption): string {
  // A whole active sentence, "An Isengard Regular falls" — it used to read "Shadow
  // casualties: a Isengard Regular is eliminated" (player report 2n6w635t62462r1c).
  const u = unitAdjective(o.nation);
  return o.step === 'removeRegular' ? `${u} Regular falls`
    : o.step === 'reduceElite' && eliteHasReplacement(state, o.nation, side) ? `${u} Elite is reduced to a Regular`
      : `${u} Elite falls`;
}
/** "An Elven", "A Southron", "An Isengard" — a unit's Nation as an adjective, with its article. */
function unitAdjective(n: Nation): string {
  const adj = ({ elves: 'Elven', dwarves: 'Dwarven', southrons: 'Southron' } as Record<string, string>)[n] ?? nationName(n);
  return `${/^[AEIOU]/.test(adj) ? 'An' : 'A'} ${adj}`;
}
// Casualties dealt by an Event card outside a battle (Dreadful Spells, The Ents
// Awake, …) were tagged COMBAT in the log (player report 153x114o2d4a0u73).
const casualtyLogKind = (state: GameState): string => (state.pendingCombat ? 'combat' : 'event');

/** True when the owner still has a real decision to make about these hits. */
function meaningfulForceCasualty(state: GameState, f: Force, side: Side, hits: number, nation?: Nation): boolean {
  return casualtyOptions(f, hits, { state, side, nation }).length > 1;
}

/** Apply `hits` steps to a region's army. regularsFirst removes Regulars before
 *  downgrading Elites; elitesFirst downgrades Elites first (preserving unit
 *  count). Shadow casualties recycle to reinforcements; FP casualties are gone. */
export function applyCasualties(state: GameState, id: RegionId, side: Side, hits: number, plan: 'regularsFirst' | 'elitesFirst'): void {
  // The target may be a garrison boxed inside a besieged Stronghold — it is still an
  // Army in that region (p.31) — so hit `side`'s own Force, never the open field the
  // enemy besieger holds. Every caller is an Event card naming an Army by region
  // (The Spirit of Mordor could not see a besieged Army at all — report 526j5e3b).
  const f = armyForceOf(state, id, side) ?? state.regions[id]!;
  applyForceCasualties(state, f, side, hits, plan);
  // A garrison wiped out this way leaves its Stronghold to the besieger (p.32), the
  // same ending as a card that destroys a boxed garrison through the prompt path.
  if (f !== state.regions[id] && forceUnitCount(f) === 0) runCasualtyThen(state, { kind: 'siegeFall', region: id, besieger: side === 'fp' ? 'shadow' : 'fp', spare: [] });
}
/** Apply casualties to a Force (a region or a siege box). */
function applyForceCasualties(state: GameState, f: Force, side: Side, hits: number, plan: 'regularsFirst' | 'elitesFirst'): void {
  // Named like the per-hit path: Return to Valinor, Dead Men of Dunharrow and the
  // pre-combat additional attacks said how many hits landed but not which units fell
  // (report 3i5z6d36724x115m).
  const taken: string[] = [];
  for (let h = 0; h < hits; h++) {
    const nations = (Object.keys(f.units) as Nation[]).filter((n) => (f.units[n]!.regular + f.units[n]!.elite) > 0);
    if (!nations.length) break;
    if (plan === 'regularsFirst') {
      const wr = nations.find((n) => f.units[n]!.regular > 0);
      if (wr) { taken.push(casualtyPhrase(state, side, { step: 'removeRegular', nation: wr, cost: 1 })); f.units[wr]!.regular -= 1; if (side === 'shadow') state.reinforcements[wr].regular += 1; }
      else { taken.push(casualtyPhrase(state, side, { step: 'reduceElite', nation: nations[0]!, cost: 1 })); reduceElite(state, f, nations[0]!, side); }
    } else {
      const we = nations.find((n) => f.units[n]!.elite > 0);
      if (we) { taken.push(casualtyPhrase(state, side, { step: 'reduceElite', nation: we, cost: 1 })); reduceElite(state, f, we, side); }
      else { const n = nations[0]!; taken.push(casualtyPhrase(state, side, { step: 'removeRegular', nation: n, cost: 1 })); f.units[n]!.regular -= 1; if (side === 'shadow') state.reinforcements[n].regular += 1; }
    }
  }
  for (const what of taken) log(state, null, casualtyLogKind(state), what);
  finishForceCasualties(state, f, side);
}

/** Run once the last hit has landed: if the Army is gone, its Leaders/Nazgûl and
 *  Characters go with it. Per rulebook p.30 every Character that was part of a
 *  destroyed Army is permanently removed — Companions AND Shadow Minions (Saruman,
 *  the Witch-king, the Mouth of Sauron). Recording the elimination is what drops the
 *  bonus Action die (dice.poolSize reads entered && !eliminated) and clears the
 *  on-map roster; without it a besieged Saruman survived the fall of Orthanc and kept
 *  his die (player report). Idempotent — the event-casualty follow-up (The Ents
 *  Awake) re-checks `eliminated` — so the per-hit path may call it after each step. */
function finishForceCasualties(state: GameState, f: Force, side: Side, spare = false): void {
  if (forceUnitCount(f) !== 0) return;
  // A card that is not an "attack" (Dreadful Spells, Faramir's Rangers, The Spirit of
  // Mordor, Return to Valinor) destroys units only: Companions, Minions and Nazgûl are
  // unaffected "even if all units they accompany are eliminated" (Almanac). Free
  // Peoples Leaders still fall — "Leaders cannot be outside of an Army".
  if (spare) {
    if (side === 'fp' && f.leaders > 0) {
      log(state, null, casualtyLogKind(state), `${f.leaders === 1 ? 'A Free Peoples Leader falls' : `${f.leaders} Free Peoples Leaders fall`} with the destroyed Army`);
      f.leaders = 0;
    }
    return;
  }
  // Only the DESTROYED side's figures fall with the Army. Nazgûl are not Army
  // units, so a Shadow Nazgûl legally shares a region with a Free Peoples Army —
  // and this function used to wipe the region's nazgul/leaders/characters
  // wholesale, so destroying the FP defenders destroyed the Shadow's own Nazgûl
  // standing there (Andreas, forum: 'The Nazgul were counted as part of the FP
  // army and therefore destroyed with it'), and in mirror a separated Companion
  // died with a Shadow Army. Nazgûl that DO fall recycle to reinforcements
  // (p.30) — the old wholesale zero also leaked them out of the pool for good.
  const mine = f.characters.filter((c) => characterSide(c) === side);
  for (const c of mine) {
    if (!state.characters.eliminated.includes(c)) state.characters.eliminated.push(c);
    delete state.characters.inPlay[c];
  }
  const kind = casualtyLogKind(state);
  f.characters = f.characters.filter((c) => characterSide(c) !== side);
  // The Leaders / Nazgûl that fall with the Army were removed without a log line
  // (player report 704v015z0b68545p: Dreadful Spells took Osgiliath's last unit and
  // its Leader silently). Characters and Leaders/Nazgûl share ONE line — two lines
  // for the same event read as two separate losses (report 5j234w1m2r370a5k).
  const lost = side === 'fp' ? f.leaders : f.nazgul;
  const fallen = [...mine];
  if (lost > 0) fallen.push(`${lost === 1 ? 'a' : lost} ${side === 'fp' ? `Free Peoples Leader${lost === 1 ? '' : 's'}` : 'Nazgûl'}`);
  if (fallen.length) log(state, null, kind, `${andList(fallen)} ${fallen.length === 1 && (mine.length === 1 || lost === 1) ? 'falls' : 'fall'} with the destroyed Army`);
  if (side === 'fp') {
    f.leaders = 0;                              // FP Leaders are permanent losses
  } else {
    state.reinforcements.sauron.nazgul = (state.reinforcements.sauron.nazgul ?? 0) + f.nazgul;
    f.nazgul = 0;
  }
}

/** The Force a pending casualty choice is allocating from (region, or the siege box
 *  when the side taking the hits is the boxed one). */
function pendingCasualtyForce(state: GameState): Force | null {
  const ch = state.pendingChoice;
  if (!ch || (ch.kind !== 'combatCasualties' && ch.kind !== 'eventCasualties')) return null;
  const d = ch.data as { region: RegionId; boxed?: boolean };
  const box = state.regions[d.region]?.siegeBox;
  // `boxed` is set by both paths: a siege battle's boxed combatant, and an Event
  // card whose target Army is the besieged garrison rather than the open field.
  return (d.boxed && box) ? box : state.regions[d.region] ?? null;
}

/** The allocations currently on offer (for the adapter's legalActions). */
export function pendingCasualtyOptions(state: GameState): CasualtyOption[] {
  const f = pendingCasualtyForce(state);
  if (!f) return [];
  const d = state.pendingChoice!.data as { hits: number; side: Side; nation?: Nation };
  return casualtyOptions(f, d.hits, { state, side: d.side, nation: d.nation });
}

/** Apply ONE chosen allocation, then either re-prompt for the next hit or finish
 *  (advancing the battle sub-machine / running the event follow-up). Forced
 *  allocations in between are absorbed silently. */
export function resolveCasualtyStep(state: GameState, step: CasualtyStepKind, nation: Nation): void {
  const ch = state.pendingChoice!;
  const isEvent = ch.kind === 'eventCasualties';
  const d = ch.data as { region: RegionId; side: Side; hits: number; next?: PendingCombat['step']; boxed?: boolean; then?: CasualtyThen | null; nation?: Nation; spare?: boolean; card?: string };
  const f = pendingCasualtyForce(state)!;
  const opts = casualtyOptions(f, d.hits, { state, side: d.side, nation: d.nation });
  const chosen = opts.find((o) => o.step === step && o.nation === nation) ?? opts[0];
  let left = d.hits;
  if (chosen) {
    // The chosen losses are logged like the forced ones — a card's hits used to say
    // how many landed but never which units fell (report 3i5z6d36724x115m).
    const what = casualtyPhrase(state, d.side, chosen);
    const spent = applyCasualtyOption(state, f, d.side, chosen);
    if (spent > 0) { left -= spent; log(state, null, casualtyLogKind(state), cardVoice(what, d.card)); }
  }
  left = absorbForced(state, f, d.side, left, d.nation, d.card);
  if (meaningfulForceCasualty(state, f, d.side, left, d.nation)) {
    state.pendingChoice = { ...ch, data: { ...d, hits: left } };
    return;
  }
  finishForceCasualties(state, f, d.side, !!d.spare);
  state.pendingChoice = null;
  if (isEvent) { finishEventStrike(state, d.region, d.side, !!d.boxed, !!d.spare, d.then ?? null); resumeQueuedChoice(state, d as { thenChoice?: GameState['pendingChoice'] }); }
  else state.pendingCombat!.step = d.next!;
}

// --- Event-inflicted casualties: the OWNER chooses absorption -----------------
// Direct-damage Event cards (The Ents Awake, Dreadful Spells, …) eliminate Army
// units. Per the casualty rules the OWNING player chooses which units are lost
// (Regulars removed vs Elites reduced), exactly like combat casualties — so we
// defer to an `eventCasualties` PendingChoice whenever the choice is meaningful,
// then run any card-specific follow-up. `then` is plain data (serializable), not
// a closure, so the choice survives a save/reload.
export type CasualtyThen =
  // `boxed` marks that the hits landed on the BESIEGED garrison in the Stronghold
  // Box rather than on an Army in the open field — the follow-up has to look in the
  // same place the units died, or it reads the besieger's Army instead.
  | { kind: 'entsAwake'; region: RegionId; naz0: number; minions: string[]; boxed?: boolean }
  // A card aimed at a BESIEGED garrison. `spare` holds the Characters lifted out of
  // the Stronghold Box before the hits landed: a card that is not an "attack" cannot
  // eliminate them with the Army (Almanac, "Dreadful Spells" C 19), so they go back
  // into the box if the garrison held, or out into the region if the Stronghold fell.
  | { kind: 'siegeFall'; region: RegionId; besieger: Side; spare: string[]; spareNazgul?: number }
  // Several strikes from ONE card, taken in turn — Return to Valinor rolls for every
  // Elven Stronghold, and each region's losses are their own question.
  | { kind: 'strikes'; list: EventStrike[] }
  // The card picks up again once its hits are taken (Dead Men of Dunharrow's retreat).
  | { kind: 'card'; card: string; data?: Record<string, unknown> };

/** One Event card's hits on one Army — the shared shape of every card that rolls dice
 *  at an Army (Dreadful Spells, Faramir's Rangers, The Spirit of Mordor, Return to
 *  Valinor, The Ents Awake, Dead Men of Dunharrow). `spare`: the card is not an
 *  "attack", so the Army's Characters and Nazgûl survive it (Almanac). `nation`: only
 *  that Nation's units may be lost. `card`: the Event card dealing the hits, carried
 *  on the casualty question so the prompt can show it (player report 5n6s1s281a4k4g65). */
export interface EventStrike { side: Side; region: RegionId; hits: number; nation?: Nation; spare?: boolean; card?: string }

/** Take several strikes in turn (each may stop to ask the owner which units fall). */
export function runEventStrikes(state: GameState, list: EventStrike[]): void {
  const [first, ...rest] = list;
  if (!first) return;
  queueOrApplyEventCasualties(state, first.side, first.region, first.hits, rest.length ? { kind: 'strikes', list: rest } : undefined, first);
}

function runCasualtyThen(state: GameState, then?: CasualtyThen | null): void {
  if (!then) return;
  if (then.kind === 'strikes') { runEventStrikes(state, then.list); return; }
  if (then.kind === 'card') { getHandler(then.card)?.afterEventCasualties?.(state, then.data ?? {}); return; }
  if (then.kind === 'siegeFall') {
    const r = state.regions[then.region]!;
    const box = r.siegeBox;
    if (box && forceUnitCount(box) > 0) { box.characters.push(...then.spare); return; } // the garrison held
    // Every unit defending the Stronghold is gone, so it falls to the Army standing
    // in the region around it (p.32's second capture trigger). The Characters that
    // were inside are untouched and simply find themselves in the open region.
    delete r.siegeBox; r.besieged = false;
    for (const c of then.spare) {
      if (!r.characters.includes(c)) r.characters.push(c);
      state.characters.inPlay[c] = then.region;
    }
    if (then.spareNazgul) r.nazgul += then.spareNazgul;
    if (armySide(state, then.region) === then.besieger) {
      // The garrison's end first, then the capture line, which already says who took it —
      // the same two lines as the Ents' ending below (player report 0b2x0l6j1x2k2p1u).
      log(state, null, 'army', `The garrison of ${then.region} is destroyed`);
      captureIfEnemySettlement(state, then.region, then.besieger); // not an "attack": no attack-activation
    }
    return;
  }
  if (then.kind === 'entsAwake') {
    const r = state.regions[then.region]!;
    const f = then.boxed ? r.siegeBox : r;
    if (!f || forceUnitCount(f) === 0) {
      state.reinforcements.sauron.nazgul = (state.reinforcements.sauron.nazgul ?? 0) + then.naz0; // recycle Nazgûl
      const gone: string[] = [];
      for (const m of then.minions) if (!state.characters.eliminated.includes(m)) { state.characters.eliminated.push(m); delete state.characters.inPlay[m]; gone.push(m); }
      // Worded like a battle's ending, with the Ents named in the sentence rather than
      // as a card prefix (report 176h5o1z082o5h16).
      log(state, null, 'event', then.boxed ? `The garrison of ${then.region} is destroyed by the Ents` : `The Shadow Army in ${then.region} is destroyed by the Ents`);
      if (gone.length) log(state, null, 'event', `${gone.join(', ')} ${gone.length === 1 ? 'falls' : 'fall'} with the destroyed Army`);
      // The Ents wiped out a BESIEGED garrison: every unit defending the Stronghold
      // is gone, so it falls to the Army standing in the region around it (p.32's
      // second capture trigger) — the same ending as `siegeFall`.
      if (then.boxed) {
        delete r.siegeBox; r.besieged = false;
        // The capture line says who took it; "The besieging Army takes X" repeated it
        // (player report 0b2x0l6j1x2k2p1u).
        if (armySide(state, then.region) === 'fp') captureIfEnemySettlement(state, then.region, 'fp'); // not an "attack": no attack-activation
      }
    }
  }
}

/** A besieged garrison has just lost its last unit to something that is not a battle
 *  (a card's "eliminate one unit"): the Stronghold falls to the besieger (p.32) and
 *  the Characters inside, untouched, find themselves in the open region — the same
 *  ending `siegeFall` gives the card-casualty paths. No-op while a unit remains. */
export function garrisonFalls(state: GameState, region: RegionId, besieger: Side): void {
  const box = state.regions[region]?.siegeBox;
  if (!box || forceUnitCount(box) > 0) return;
  const spare = [...box.characters];
  box.characters = [];
  runCasualtyThen(state, { kind: 'siegeFall', region, besieger, spare });
}

/** Apply event-inflicted `hits` to a region's Army, prompting the owner for the
 *  absorption plan when the choice is meaningful; otherwise auto-resolve and run
 *  the follow-up immediately. */
export function queueOrApplyEventCasualties(state: GameState, side: Side, region: RegionId, hits: number, then?: CasualtyThen, opts: { nation?: Nation; spare?: boolean; card?: string } = {}): void {
  if (hits <= 0) { runCasualtyThen(state, then); return; }
  // The target Army may be a garrison in the Stronghold Box, not the open field —
  // the besieger holds the field there, and hitting it would have wounded the WRONG
  // side (and leaked Shadow units past the reinforcement pool).
  const f = armyForceOf(state, region, side) ?? state.regions[region]!;
  const boxed = f !== state.regions[region];
  const left = absorbForced(state, f, side, hits, opts.nation, opts.card); // forced losses need no prompt
  if (meaningfulForceCasualty(state, f, side, left, opts.nation)) {
    state.pendingChoice = { owner: side, kind: 'eventCasualties', data: { region, side, hits: left, boxed, then: then ?? null,
      ...(opts.nation ? { nation: opts.nation } : {}), ...(opts.spare ? { spare: true } : {}), ...(opts.card ? { card: opts.card } : {}) } };
    return;
  }
  finishForceCasualties(state, f, side, !!opts.spare);
  finishEventStrike(state, region, side, boxed, !!opts.spare, then ?? null);
}

/** After a card's hits are all taken: a not-an-attack card that emptied a BESIEGED
 *  garrison leaves its Stronghold to the besieger (p.32), and the figures it spared
 *  step out into the region (Almanac, "Dreadful Spells"). Then the card's follow-up. */
function finishEventStrike(state: GameState, region: RegionId, side: Side, boxed: boolean, spare: boolean, then: CasualtyThen | null): void {
  const box = state.regions[region]?.siegeBox;
  if (spare && boxed && box && forceUnitCount(box) === 0) {
    const chars = [...box.characters], naz = box.nazgul;
    box.characters = []; box.nazgul = 0;
    runCasualtyThen(state, { kind: 'siegeFall', region, besieger: side === 'fp' ? 'shadow' : 'fp', spare: chars, spareNazgul: naz });
  }
  runCasualtyThen(state, then);
}

/** Resolve a pending `eventCasualties` choice with the owner's chosen plan. */
export function resolveEventCasualties(state: GameState, plan: 'regularsFirst' | 'elitesFirst'): void {
  const d = state.pendingChoice!.data as { region: RegionId; side: Side; hits: number; then: CasualtyThen | null; thenChoice?: GameState['pendingChoice'] };
  applyForceCasualties(state, pendingCasualtyForce(state)!, d.side, d.hits, plan); // honours `boxed`
  state.pendingChoice = null;
  runCasualtyThen(state, d.then);
  resumeQueuedChoice(state, d);
}
/** A choice queued behind an event's casualty question (see the adapter's eventTarget
 *  case) comes up once the casualties are taken. */
function resumeQueuedChoice(state: GameState, d: { thenChoice?: GameState['pendingChoice'] }): void {
  if (!d.thenChoice) return;
  if (!state.pendingChoice) { state.pendingChoice = d.thenChoice; return; }
  // The follow-up itself asked something (Dead Men's retreat destination): the queued
  // choice waits behind THAT one instead of being dropped.
  const nd = state.pendingChoice.data as { thenChoice?: unknown } | undefined;
  if (nd && !nd.thenChoice) nd.thenChoice = d.thenChoice;
}

// --- Attack split: the rearguard (rulebook p.28) -----------------------------
const nationAtWar = (state: GameState, n: Nation): boolean => state.nations[n].step === 0;

/** The figures that must be left out of the battle: the player's explicit rearguard
 *  selection, plus ALL units of the attacker's not-At-War Nations (which may never
 *  join a battle — a split is mandatory when such units are present). */
type Rearguard = NonNullable<PendingCombat['rearguard']>;
function fullRearguard(state: GameState, from: RegionId, side: Side, explicit?: MoveSelection, force?: Force): Rearguard {
  const r = force ?? state.regions[from]!; // a sortie's army is the siege box, not the region
  const units: Record<string, { regular: number; elite: number }> = {};
  for (const [n, u] of Object.entries(explicit?.units ?? {})) units[n] = { regular: u?.regular ?? 0, elite: u?.elite ?? 0 };
  for (const n of Object.keys(r.units) as Nation[]) {
    if (sideOfNation(n) === side && !nationAtWar(state, n) && (r.units[n]!.regular + r.units[n]!.elite) > 0) {
      units[n] = { regular: r.units[n]!.regular, elite: r.units[n]!.elite }; // all not-At-War units stay
    }
  }
  return { units, leaders: explicit?.leaders ?? 0, nazgul: explicit?.nazgul ?? 0, characters: explicit?.characters ?? [] };
}

/** The side whose Army units occupy a Force (a region or a siege box), or null. */
function forceSide(f: Force): Side | null {
  for (const n of Object.keys(f.units) as Nation[]) if ((f.units[n]!.regular + f.units[n]!.elite) > 0) return sideOfNation(n);
  return null;
}
/** `id`'s siege box when it is `side`'s besieged garrison with an enemy Army standing in
 *  the open field — i.e. the force that could mount a SORTIE from that Stronghold (p.32).
 *  Null when `side` is the besieger instead, or there is no live siege. */
export function sortieForce(state: GameState, id: RegionId, side: Side): Force | null {
  const r = state.regions[id]!, box = r.siegeBox;
  if (!box || !r.besieged || forceUnitCount(box) === 0) return null;
  if (armySide(state, id) !== other(side)) return null; // no besieger in the open field to attack
  return forceSide(box) === side ? box : null;
}

/** Validate an attack's (optional) rearguard split. Returns an error string, or null. */
export function attackError(state: GameState, from: RegionId, side: Side, explicit?: MoveSelection, viaCharacterDie = false, mustFight?: ArmyMoveRules['mustFight']): string | null {
  // A SORTIE attacks out of the siege box, so the attacking "army" is the box, not the
  // region — the region holds the besieger (p.32).
  const sortieBox = sortieForce(state, from, side);
  if (!sortieBox && armySide(state, from) !== side) return 'No attacking Army';
  const r = sortieBox ?? state.regions[from]!;
  const rg = fullRearguard(state, from, side, explicit, sortieBox ?? undefined);
  // The rearguard is what STAYS; the shared rules judge what GOES — the rest.
  const units: NonNullable<MoveSelection['units']> = {};
  for (const n of Object.keys(r.units) as Nation[]) {
    if (sideOfNation(n) !== side) continue;
    const have = r.units[n]!, stay = rg.units[n] ?? { regular: 0, elite: 0 };
    units[n] = { regular: have.regular - stay.regular, elite: have.elite - stay.elite };
  }
  for (const [n, u] of Object.entries(rg.units)) {
    const have = r.units[n as Nation] ?? { regular: 0, elite: 0 };
    if (u.regular < 0 || u.elite < 0 || u.regular > have.regular || u.elite > have.elite) return 'Rearguard exceeds the Army';
  }
  if (rg.leaders > r.leaders || rg.nazgul > r.nazgul) return 'Rearguard exceeds the Army';
  for (const c of rg.characters) if (!r.characters.includes(c)) return 'Rearguard figure not present';
  const goers: MoveSelection = {
    units,
    leaders: side === 'fp' ? r.leaders - rg.leaders : 0,
    nazgul: side === 'shadow' ? r.nazgul - rg.nazgul : 0,
    // Saruman DOES count here (unlike a move): the attacking units never leave their
    // region (p.28), so his "cannot leave Orthanc" is no obstacle.
    characters: r.characters.filter((c) => characterSide(c) === side && !rg.characters.includes(c)),
  };
  return armySelectionReason(state, { kind: 'attack', side, force: r, viaCharacterDie, mustFight }, goers);
}

/** Remove the rearguard figures from `from`, returning the stash (held in the
 *  PendingCombat for the battle's duration). */
function stashRearguard(state: GameState, from: RegionId, rg: Rearguard, force?: Force): PendingCombat['rearguard'] {
  const r = force ?? state.regions[from]!; // a sortie splits its rearguard out of the siege box
  const stash = { units: {} as Record<string, { regular: number; elite: number }>, leaders: rg.leaders, nazgul: rg.nazgul, characters: [...rg.characters] };
  for (const [n, u] of Object.entries(rg.units)) {
    if (u.regular + u.elite === 0) continue;
    r.units[n as Nation]!.regular -= u.regular; r.units[n as Nation]!.elite -= u.elite;
    stash.units[n] = { regular: u.regular, elite: u.elite };
    if (r.units[n as Nation]!.regular === 0 && r.units[n as Nation]!.elite === 0) delete r.units[n as Nation];
  }
  r.leaders -= rg.leaders; r.nazgul -= rg.nazgul;
  for (const c of rg.characters) r.characters.splice(r.characters.indexOf(c), 1);
  return stash;
}

/** Put a stashed rearguard back into a region (when the battle ends). */
function restoreRearguard(state: GameState, region: RegionId, stash: NonNullable<PendingCombat['rearguard']>): void {
  restoreRearguardInto(state.regions[region]!, stash);
}
/** As above, but into an arbitrary Force — a sortie's rearguard stays in the siege box
 *  ("A rearguard may be formed and left behind in the Stronghold", p.32). */
function restoreRearguardInto(r: Force, stash: NonNullable<PendingCombat['rearguard']>): void {
  for (const [n, u] of Object.entries(stash.units)) {
    const d = r.units[n as Nation] ?? { regular: 0, elite: 0 };
    d.regular += u.regular; d.elite += u.elite; r.units[n as Nation] = d;
  }
  r.leaders += stash.leaders; r.nazgul += stash.nazgul; r.characters.push(...stash.characters);
}

/** The DEFENDER's figures during a battle: the siege box when the defender is
 *  boxed (RAW siege assault — besieger occupies the region, defenders in the box),
 *  otherwise the region itself. */
function defForce(state: GameState, pc: PendingCombat): Force {
  const box = state.regions[pc.to]!.siegeBox;
  return pc.boxed === pc.defender && box ? box : state.regions[pc.to]!;
}
/** The ATTACKER's figures during a battle: the siege box in a SORTIE (p.32 — the
 *  besieged Army attacks the besiegers, and in this model never physically leaves the
 *  box, which is also why ceasing puts it back in the Stronghold for free), otherwise
 *  the region. In a sortie `from === to`, so the region itself holds the BESIEGER. */
function atkForce(state: GameState, pc: PendingCombat): Force {
  const box = state.regions[pc.from]!.siegeBox;
  return pc.boxed === pc.attacker && box ? box : state.regions[pc.from]!;
}
const atkCount = (state: GameState, pc: PendingCombat): number => forceUnitCount(atkForce(state, pc));
const defCount = (state: GameState, pc: PendingCombat): number => forceUnitCount(defForce(state, pc));

/** How much a side could actually pay for its variable-cost card right now: the card's
 *  own cap, limited by what that side has to spend. Self-hits cannot exceed the units
 *  present (spending your last unit would wipe your own army mid-round); a Nazgûl
 *  Leadership forfeit cannot exceed the Leadership you have. */
function costRange(state: GameState, pc: PendingCombat, side: Side, vc: VariableCost): { min: number; max: number } {
  const own = side === pc.attacker ? atkForce(state, pc) : defForce(state, pc);
  const have = vc.kind === 'selfHits'
    // Up to every unit of the Army: the Almanac allows it for both Relentless Assault ("possible … but completely
    // counterproductive") and Onslaught ("may eliminate all units in the Shadow Army"; it can finish the enemy too).
    ? forceUnitCount(own)
    : nazgulLeadership(own, pc.whiteRiderForfeit);  // not the Mouth's or Saruman's
  const max = Math.min(vc.cap, have);
  return { min: Math.min(vc.min, max), max };
}

/** The card `side` played this round, if it has a cost of the given timing that has not
 *  been paid yet. */
function unpaidCost(state: GameState, pc: PendingCombat, side: Side, timing: VariableCost['timing']):
  { card: string; vc: VariableCost; range: { min: number; max: number } } | null {
  const card = side === pc.attacker ? pc.attackerCard : pc.defenderCard;
  const paid = side === pc.attacker ? pc.atkCardCost : pc.defCardCost;
  if (!card || paid !== undefined) return null;
  const vc = variableCostFor(card);
  if (!vc || vc.timing !== timing) return null;
  const range = costRange(state, pc, side, vc);
  return { card, vc, range };
}

/** Charge the chosen cost. Self-hits are applied to the payer's own Force; a Leadership
 *  forfeit is charged through ownLeadershipPenalty at roll time, so nothing to do here. */
function payCardCost(state: GameState, pc: PendingCombat, side: Side, vc: VariableCost, amount: number): void {
  if (amount <= 0) return;
  if (vc.kind === 'selfHits') {
    const own = side === pc.attacker ? atkForce(state, pc) : defForce(state, pc);
    log(state, null, 'combat', `${sideDoes(side, 'inflict')} ${amount} hit${amount === 1 ? '' : 's'} on their own units to power the card`);
    // The card's own hits are casualties like any others: the OWNER chooses how to
    // absorb them (Regulars removed vs Elites reduced). They used to be applied
    // Regulars-first with no prompt (player report 384n4g074t2k4d01: "I cannot choose
    // how to apply casualties for Relentless Assault and Onslaught"). Re-entering the
    // same step afterwards is safe: the cost is already marked paid.
    const left = absorbForced(state, own, side, amount);
    if (meaningfulForceCasualty(state, own, side, left)) {
      state.pendingChoice = { owner: side, kind: 'combatCasualties',
        data: { region: side === pc.attacker ? pc.from : pc.to, side, hits: left, next: pc.step, boxed: pc.boxed === side } };
      return;
    }
    finishForceCasualties(state, own, side);
  } else {
    log(state, null, 'combat', `${sideDoes(side, 'forfeit')} ${amount} point${amount === 1 ? '' : 's'} of Nazgûl Leadership`);
  }
}

/** RAW p.31: "before every combat round, the defender must choose to either fight a
 *  field battle or retreat into a siege" — an Army defending a region containing a
 *  FRIENDLY Stronghold may fall back into it "at the beginning of any Combat round",
 *  not merely the first. Unavailable once the battle is already a siege battle: a
 *  besieged Army cannot retreat (p.31), and in an assault or a sortie one side is
 *  already boxed. */
function strongholdWithdrawAvailable(state: GameState, pc: PendingCombat): boolean {
  if (pc.boxed || pc.siege) return false;                       // assault / sortie / forced multi-round assault
  const r = state.regions[pc.to]!;
  if (r.besieged || r.siegeBox) return false;                   // already under siege
  if (REGIONS[pc.to]!.settlement !== 'Stronghold') return false;
  if (settlementController(state, pc.to) !== pc.defender) return false; // must be THEIR Stronghold
  return unitCount(state, pc.to) > 0;                           // somebody left to fall back
}

/** Where a pre-combat retreat (Scouts) can take `side`'s Army: the free adjacent
 *  regions and — for a defender standing in the open before its own unbesieged
 *  Stronghold — that Stronghold itself, listed as the battle region. The card reads
 *  "retreat your Army to an adjacent free region or withdraw into a siege" (Card Text
 *  Reference); Almanac, Scouts: "The Free Peoples Army may play this card to retreat
 *  into a Stronghold instead of to a different region." The siege half used to be
 *  missing (found on report ngqb3corp8eecwqf). */
function preCombatRetreatOptions(state: GameState, pc: PendingCombat, side: Side): RegionId[] {
  const own = side === pc.attacker ? pc.from : pc.to;
  const dests = freeAdjacentRegions(state, own, side);
  if (side === pc.defender && strongholdWithdrawAvailable(state, pc)) dests.push(own);
  return dests;
}

/** True when `side` has a battle on and a pre-combat retreat card (Scouts) would find
 *  nowhere to go — no free adjacent region and no Stronghold to fall back into. The
 *  card may still be played (its "Play if" is met), so the UI says so on the button
 *  instead of hiding it (report ngqb3corp8eecwqf). */
export function preCombatRetreatBlocked(state: GameState, side: Side): boolean {
  const pc = state.pendingCombat;
  return !!pc && preCombatRetreatOptions(state, pc, side).length === 0;
}

/** Begin a battle: political reactions, then set up the sub-machine. The driver
 *  (combatStep, run from advance) takes it from here. */
export function startBattle(state: GameState, attacker: Side, from: RegionId, to: RegionId,
  opts: { siegeRounds?: number; fpCardLock?: boolean; defenderDicePenalty?: number; rearguard?: MoveSelection; noCease?: boolean; mustAdvance?: boolean } = {}): void {
  const dReg = REGIONS[to]!;
  const defender = other(attacker);
  const box = state.regions[to]!.siegeBox;
  // ASSAULT: the besieger occupies the besieged region (from===to) and attacks the
  // boxed defenders. RELIEF (from≠to into a besieged region) is a normal field
  // battle vs the besieger in the open — not an assault.
  // Both an ASSAULT and a SORTIE happen inside one region (from===to) with a live siege;
  // which one it is depends on who is acting. The besieger occupies the open field, so
  // if the region's Army is the attacker's it's an assault on the box; if the BOX is the
  // attacker's it's a sortie (p.32). RELIEF (from≠to into a besieged region) is neither —
  // it's a normal field battle against the besieger in the open.
  const inSiegeRegion = from === to && !!box && state.regions[to]!.besieged;
  const sortie = inSiegeRegion && armySide(state, to) !== attacker;
  const assault = inSiegeRegion && !sortie;
  // Political reaction lands on the army actually attacked: the box in an assault, the
  // besieger standing in the open field in a sortie. Run AFTER the attack is logged, so
  // the Political Track steps and the cards they discard read as consequences of the
  // attack rather than coming before it (player report 2i2n4m2k1x1b293x). It touches only
  // the DEFENDER's Nations, so the attacker's rearguard split below is unaffected.
  const attackedNations = assault
    ? (Object.keys(box!.units) as Nation[]).filter((n) => (box!.units[n]!.regular + box!.units[n]!.elite) > 0)
    : nationsWithUnits(state, to);
  const react = (): void => {
    for (const n of attackedNations) onArmyAttacked(state, n, to);
    // …and Wormtongue's own exception is region-keyed, so an attack on Edoras or Helm's
    // Deep rouses Rohan even if no Rohan unit stood in the battle (see persistent.ts).
    if (attacker === 'shadow' && wormtongueRousedByAttackAt(state, to)) activateNation(state, 'rohan', { region: to, viaAttack: true });
  };
  const pc: PendingCombat = {
    attacker, defender, from, to, round: 0,
    // `fortified` means ONLY "this Settlement grants the first-round 6-to-hit", which
    // RAW p.31 gives to a City or Fortification and NOT to a Stronghold: "Attacking a
    // Stronghold … Fighting a Field Battle — a field battle is resolved normally as
    // described before." A Stronghold's protection is the retreat-into-siege option,
    // not a to-hit penalty. (The siege battle's own every-round 6+ is p.32 and comes
    // from `pc.siege`; a sortie forfeits everything and is neither.)
    fortified: !sortie && (dReg.settlement === 'City' || dReg.settlement === 'Fortification'),
    step: 'attackerCard', attackerCard: null, defenderCard: null, atkHits: 0, defHits: 0,
    defDicePenalty: opts.defenderDicePenalty,
    noCease: opts.noCease,
    mustAdvance: opts.mustAdvance,
    atkUnits0: sortie ? forceUnitCount(box!) : unitCount(state, from),
    defUnits0: assault ? forceUnitCount(box!) : unitCount(state, to),
  };
  if (sortie) {
    // A field battle, not a siege battle: no 6-to-hit, no round cap, and the besieging
    // defender may retreat as usual. `boxed` just says whose figures are in the box.
    pc.boxed = attacker;
  } else if (assault) {
    pc.siege = true; pc.siegeRoundsLeft = opts.siegeRounds ?? 1; pc.boxed = defender; pc.fpCardLock = !!opts.fpCardLock;
  } else if (opts.siegeRounds && box) {
    // Grond / The Fighting Uruk-hai force a multi-round assault on a besieged Stronghold.
    // `boxed` MUST be set with `siege`, or defForce() resolves the assault against the
    // besieger's own units in the region and the battle ends after a round or two.
    pc.siege = true; pc.siegeRoundsLeft = opts.siegeRounds; pc.boxed = defender; pc.fpCardLock = !!opts.fpCardLock;
  }
  // NB the retreat-into-siege offer is NOT set up here: RAW p.31 puts it before EVERY
  // combat round, so combatStep inserts it ahead of each round's 'attackerCard' step
  // (see strongholdWithdrawAvailable) rather than only at battle start.
  // Split off the rearguard (explicit + forced not-At-War units) before the battle — for
  // an ASSAULT too. It used to be refused there ("the besieger assaults with its whole
  // force"), so figures held back still fought (player reports 6f5g141x533t3i4e,
  // 591e3v2k0l5v4o0y). The Almanac allows it: Grond's Witch-king "may be kept in a
  // rearguard … and not participate", The Fighting Uruk-hai's Isengard units likewise,
  // and "if dual elimination in a Stronghold siege/sortie, a rearguard takes/retains
  // control of that Stronghold". An assault's rearguard waits in the region's open field.
  {
    // A sortie splits its rearguard out of the siege box and leaves it in the Stronghold.
    const rg = fullRearguard(state, from, attacker, opts.rearguard, sortie ? box : undefined);
    const rgHasFigure = Object.values(rg.units).some((u) => u.regular + u.elite > 0) || rg.leaders > 0 || rg.nazgul > 0 || rg.characters.length > 0;
    if (rgHasFigure) pc.rearguard = stashRearguard(state, from, rg, sortie ? box : undefined);
  }
  pc.atkUnits0 = atkCount(state, pc); // attacking force after the rearguard is held aside
  // Defensive: an Army whose every unit was forced into the rearguard (none At
  // War) has nothing left to fight with — Leaders/Nazgûl alone are not an Army
  // (p.26) and cannot attack. Offers are gated on hasAtWarUnit so this should be
  // unreachable; if it ever is, put the rearguard back and start no battle rather
  // than roll 0 dice and lose the Leaders (player report).
  if (pc.atkUnits0 === 0) {
    if (pc.rearguard) { if (sortie) restoreRearguardInto(box!, pc.rearguard); else restoreRearguard(state, from, pc.rearguard); }
    log(state, null, 'combat', `${sideLabel(attacker)} cannot attack ${to} from ${from}: no unit of a Nation At War`);
    react();
    return;
  }
  state.pendingCombat = pc;
  // Name BOTH forces as they stand at the first roll (player report: "I always lose
  // track of the original forces and they're not listed in the log… that way the
  // resolution could be checked for accuracy"). Read after the rearguard split, so
  // the attacker shown is the force that actually fights.
  const atkDesc = describeForce(state, atkForce(state, pc), attacker);
  const defDesc = describeForce(state, defForce(state, pc), defender);
  log(state, null, 'combat',
    `${sideDoes(attacker, 'attack')} ${to} from ${from}${pc.siege ? ' (siege assault)' : ''}${sortie ? ' (sortie)' : ''}${pc.rearguard ? ' (rearguard left behind)' : ''}`
    + ` — ${atkDesc} vs ${defDesc}`,
    { from, to, attacker, attackerForce: atkDesc, defenderForce: defDesc, siege: !!pc.siege, sortie });
  react();
}

function retreatRegion(state: GameState, pc: PendingCombat): RegionId | null {
  return retreatOptions(state, pc)[0] ?? null; // same exclusions as the offer (p.31)
}

/** A Force's composition for the battle log — "2R, 5E, Saruman (Leadership 5)".
 *  Armies on the board are open information, so this is a public log line. Players
 *  asked for it so a battle's resolution can be checked against the rules: the
 *  Leadership total is exactly what sets the Leader re-roll count (p.30), and the
 *  unit count sets the Combat dice (both capped at 5). */
function describeForce(state: GameState, f: Force, side: Side): string {
  let reg = 0, eli = 0;
  for (const n of Object.keys(f.units) as Nation[]) { const u = f.units[n]!; reg += u.regular; eli += u.elite; }
  // Spelled out — "5 Regulars, 3 Elites" rather than "5R, 3E" (player report 6c5u0r0v130d1021).
  const parts: string[] = [];
  const n = (k: number, one: string, many: string): string => `${k} ${k === 1 ? one : many}`;
  if (reg) parts.push(n(reg, 'Regular', 'Regulars'));
  if (eli) parts.push(n(eli, 'Elite', 'Elites'));
  const figs = side === 'fp' ? f.leaders : f.nazgul;
  if (figs) parts.push(side === 'fp' ? n(figs, 'Leader', 'Leaders') : `${figs} Nazgûl`);
  for (const c of f.characters) if (characterSide(c) === side) parts.push(characterDef(c)?.name ?? c);
  if (!parts.length) return 'empty';
  // Each Captain of the West adds a die, as the roll itself counts them (player
  // report 5p305o524a5n5r5s: "3 dice" announced, 5 rolled).
  const captains = side === 'fp' ? f.characters.filter((c) => CAPTAINS.has(c)).length : 0;
  return `${parts.join(', ')} (${Math.min(5, forceUnitCount(f) + captains)} dice, Leadership ${forceLeadership(state, f, side)})`;
}

/** True when `side`'s Combat card is OUTRUN by a pre-combat retreat printed on the
 *  OPPONENT's card: the enemy card resolves first (lower initiative; the defender wins
 *  ties) and its retreat empties the battle region before anybody rolls, so `side`'s
 *  card never resolves at all — it is revealed and discarded, but grants nothing and
 *  costs nothing. The rulebook gives this exact shape as its own initiative example
 *  (Scouts at 1 beats Durin's Bane at 2, and the Free Peoples Army escapes). Player
 *  report, 2026-09-06: "Scouts resolves at initiative 1. This immediately ends the
 *  battle … thus the Shadow player doesn't get a chance to resolve the effects of
 *  their Combat card. That's the expected behavior, but now Dread and Despair
 *  resolved first" — Dread and Despair (initiative 3) was being SIZED, announced and
 *  applied in the `cardCost` step, which runs before the pre-combat pipeline. */
function outrunByPreCombatRetreat(state: GameState, pc: PendingCombat, side: Side): boolean {
  const own = side === pc.attacker ? pc.attackerCard : pc.defenderCard;
  const foeCard = side === pc.attacker ? pc.defenderCard : pc.attackerCard;
  if (!own || !foeCard) return false;
  const foeSide: Side = side === pc.attacker ? pc.defender : pc.attacker;
  const foeIsAttacker = foeSide === pc.attacker;
  const foeMods = combatModsFor(foeCard, {
    ownCharacters: (foeIsAttacker ? atkForce(state, pc) : defForce(state, pc)).characters,
    cost: foeIsAttacker ? pc.atkCardCost : pc.defCardCost,
  });
  if (!foeMods?.retreatBeforeCombat) return false;
  // Only a retreat that can actually happen ends the battle: with no free adjacent
  // region (and no Stronghold to withdraw into) the card does nothing and the round
  // is fought out as normal.
  if (preCombatRetreatOptions(state, pc, foeSide).length === 0) return false;
  const ini = cardInitiative(own), foeIni = cardInitiative(foeCard);
  return foeIni < ini || (foeIni === ini && foeSide === pc.defender);
}

/** Resolve pre-combat-timing card effects (Scouts retreat, Durin's Bane special
 *  attack) in initiative order — lower first, defender wins ties (rules p.29).
 *  A retreat empties the owner's region; a pre-attack damages the enemy. Returns
 *  true when paused for a choice (the retreat destination, or the casualties the
 *  hit side picks); 'beginRound' re-enters and `pc.preCombatDone` skips what ran. */
function resolvePreCombat(state: GameState, pc: PendingCombat, aMods: CombatMods, dMods: CombatMods, whiteRider = false): boolean {
  const effects: Array<{ side: Side; ini: number; mods: CombatMods }> = [];
  if (pc.attackerCard && (aMods.retreatBeforeCombat || aMods.preCombatAttackDice || aMods.preCombatAttackFrom)) effects.push({ side: pc.attacker, ini: cardInitiative(pc.attackerCard), mods: aMods });
  if (pc.defenderCard && (dMods.retreatBeforeCombat || dMods.preCombatAttackDice || dMods.preCombatAttackFrom)) effects.push({ side: pc.defender, ini: cardInitiative(pc.defenderCard), mods: dMods });
  if (!effects.length) return false;
  effects.sort((x, y) => x.ini - y.ini || (x.side === pc.defender ? -1 : 1)); // lower first; tie -> defender
  // The side taking a pre-combat attack's hits chooses its casualties, as with any
  // other hits (p.30; player report jxel9rth2n7t2ll3: Sudden Strike "just
  // automatically kills regs"). That pauses here; 'beginRound' re-enters and resumes
  // after the effects already resolved.
  const askCasualties = (foe: Force, foeSide: Side, hits: number): boolean => {
    const left = absorbForced(state, foe, foeSide, hits);
    if (meaningfulForceCasualty(state, foe, foeSide, left)) {
      state.pendingChoice = { owner: foeSide, kind: 'combatCasualties',
        data: { region: foeSide === pc.attacker ? pc.from : pc.to, side: foeSide, hits: left, next: 'beginRound', boxed: pc.boxed === foeSide } };
      return true;
    }
    finishForceCasualties(state, foe, foeSide);
    return false;
  };
  // The extra attack is named by its card — "Sudden Strike: [4 3 4 5 1] on 5+ → 1 hit"
  // (player report 320u4k1a390g5e1t; it read "Free Peoples additional attack (before
  // the Combat roll): …").
  const preCardTitle = (sd: Side): string => {
    const id = sd === pc.attacker ? pc.attackerCard : pc.defenderCard;
    return id ? (EVENT_BY_ID[id]?.combat?.title ?? EVENT_BY_ID[id]?.name ?? id) : `${sd === 'fp' ? 'Free Peoples' : 'Shadow'} additional attack`;
  };
  for (let i = pc.preCombatDone ?? 0; i < effects.length; i++) {
    const ef = effects[i]!;
    pc.preCombatDone = i + 1;
    const own = ef.side === pc.attacker ? pc.from : pc.to;
    // The OWNER's force is likewise the box when the owner is the boxed side.
    const ownForce = ef.side === pc.attacker ? atkForce(state, pc) : defForce(state, pc);
    if (forceUnitCount(ownForce) === 0) continue; // owner already left/wiped by an earlier pre-effect
    if (ef.mods.retreatBeforeCombat) {
      const dests = preCombatRetreatOptions(state, pc, ef.side);
      // Let the owner CHOOSE the destination (rulebook: retreat is the retreating
      // player's choice) — a click even for a single one (report 364t5b2j0o3h3h16).
      // Only the simple single-effect case is interactive; a rare retreat+pre-attack
      // combo keeps the auto-pick.
      if (dests.length > 0 && effects.length === 1) {
        pc.preCombatRetreatFrom = own;
        state.pendingChoice = { owner: ef.side, kind: 'preCombatRetreat' };
        return true; // pause; resolvePreCombatRetreat resumes
      }
      const dest = dests[0] ?? null;
      // Nowhere but the Stronghold: withdraw into the siege (the attacker then decides
      // whether to advance and besiege — resolveSiegeWithdraw asks).
      if (dest === own) { log(state, null, 'combat', `${preCardTitle(ef.side)}: ${sideDoes(ef.side, 'withdraw')} into the Stronghold before combat`); resolveSiegeWithdraw(state, true); return true; }
      if (dest) { noteWithdrawal(state, pc, ef.side); moveStack(state, own, dest, ef.side, true, true); log(state, null, 'combat', `${sideDoes(ef.side, 'retreat')} ${own}→${dest} before combat`); }
      // Say so when there is nowhere to go, where the retreat line would have been
      // (player report 1nsn7gf4r95r03t8).
      else log(state, null, 'combat', `${preCardTitle(ef.side)}: ${sideDoes(ef.side, 'find')} no free region to retreat to — the battle goes on`);
    } else if (ef.mods.preCombatAttackDice) {
      // Aim at the enemy FORCE, not the enemy REGION. In a siege assault (and a
      // sortie) one side stands in the region while the other is in the siege box —
      // and in an assault `pc.to === pc.from`, so reading the region pointed the
      // pre-combat attack at the ATTACKER'S OWN army and the boxed garrison never
      // took the hits (player report: a besieged Lórien garrison absorbed only 2 of
      // 3 hits after Durin's Bane).
      const foeSide: Side = ef.side === pc.attacker ? pc.defender : pc.attacker;
      const foe = ef.side === pc.attacker ? defForce(state, pc) : atkForce(state, pc);
      if (forceUnitCount(foe) === 0) continue;
      const dice = ef.mods.preCombatAttackDice;
      // Logged in the same shape as Sudden Strike / Charge (player report 2t4s0c6p4q2f3f2q).
      const faces: number[] = [];
      const hits = withRng(state, 'combatCardDice', (rng) => { let h = 0; for (let i = 0; i < dice; i++) { const d = rng.rollDie(6); faces.push(d); if (d >= 4) h++; } return h; });
      log(state, null, 'combat', `${preCardTitle(ef.side)}: [${faces.join(' ')}] on 4+ → ${hits} hit${hits === 1 ? '' : 's'}`, { side: ef.side, dice: faces });
      noteCardRoll(pc, ef.side, 'before', faces, 4, hits);
      if (hits > 0 && askCasualties(foe, foeSide, hits)) return true;
    } else if (ef.mods.preCombatAttackFrom) {
      // Sudden Strike / Charge: "BEFORE the Combat roll, roll an additional attack
      // using [Leadership | Elite] dice (max 5) and apply the result immediately."
      // The card names no special to-hit, so the additional attack hits on what the
      // owner's Combat roll would: the attacker needs 6s against a Stronghold siege
      // or a Fortification/City's first round, 5s otherwise; the defender always 5s.
      // Applied BEFORE anyone rolls — thinning the enemy is the point of the card
      // (player report: 'Please let Sudden Strike hit before combat!' — it used to
      // be pooled into the round as a simultaneous extra attack).
      const foeSide: Side = ef.side === pc.attacker ? pc.defender : pc.attacker;
      const foe = ef.side === pc.attacker ? defForce(state, pc) : atkForce(state, pc);
      if (forceUnitCount(foe) === 0) continue;
      let ownElites = 0;
      for (const n of Object.keys(ownForce.units) as Nation[]) ownElites += ownForce.units[n]!.elite;
      // Words of Power (initiative 1) resolves before Sudden Strike (2), so a named
      // Companion's Leadership is already gone when these dice are counted (Almanac).
      const foeMods = ef.side === pc.attacker ? dMods : aMods;
      const silenced = silencedCompanion(ownForce, ef.side, foeMods);
      // The White Rider's forfeit counts here too, as in the Combat roll: Gandalf's
      // Leadership is gone for the FP, every Nazgûl's for the Shadow (player report
      // 542d4c6j3o1z5o3n: three dice were rolled for a two-Leadership Army).
      const forfeited = whiteRider ? (ef.side === 'shadow' ? nazgulLeadership(ownForce) : 1) : 0;
      const dice = Math.min(5, ef.mods.preCombatAttackFrom === 'leadership'
        ? Math.max(0, forceLeadership(state, ownForce, ef.side) - (silenced ? characterDef(silenced)?.leadership ?? 0 : 0) - forfeited) : ownElites);
      if (dice <= 0) continue;
      const target = ef.side === pc.attacker && (pc.siege || (pc.fortified && pc.round === 0)) ? 6 : 5;
      const faces: number[] = [];
      const hits = withRng(state, 'combatCardDice', (rng) => { let h = 0; for (let i = 0; i < dice; i++) { const d = rng.rollDie(6); faces.push(d); if (d >= target) h++; } return h; });
      log(state, null, 'combat', `${preCardTitle(ef.side)}: [${faces.join(' ')}] on ${target}+ → ${hits} hit${hits === 1 ? '' : 's'}`, { side: ef.side, dice: faces });
      noteCardRoll(pc, ef.side, 'before', faces, target, hits);
      if (hits > 0 && askCasualties(foe, foeSide, hits)) return true;
    }
  }
  return false;
}

/** Free regions the pre-combat retreater (Scouts) may withdraw to. */
export const preCombatRetreatDestinations = (state: GameState): RegionId[] => {
  const pc = state.pendingCombat;
  if (!pc?.preCombatRetreatFrom) return [];
  const side = armySide(state, pc.preCombatRetreatFrom);
  return side ? preCombatRetreatOptions(state, pc, side) : [];
};

/** Resolve the chosen pre-combat retreat destination. Moves the whole Army there;
 *  combatStep's top-of-loop empty-region check then ends the battle (no combat). */
export function resolvePreCombatRetreat(state: GameState, region: RegionId): void {
  const pc = state.pendingCombat!;
  state.pendingChoice = null;
  const from = pc.preCombatRetreatFrom;
  delete pc.preCombatRetreatFrom;
  if (!from) return;
  const side = armySide(state, from);
  const dests = preCombatRetreatOptions(state, pc, side!);
  const dest = dests.includes(region) ? region : dests[0];
  // The battle region itself = "withdraw into a siege": the Army goes into its
  // Stronghold and the attacker decides whether to advance and besiege (p.31).
  if (dest === from) {
    const title = pc.defenderCard ? (EVENT_BY_ID[pc.defenderCard]?.combat?.title ?? 'Scouts') : 'Scouts';
    log(state, null, 'combat', `${title}: ${sideDoes(side!, 'withdraw')} into the Stronghold before combat`);
    resolveSiegeWithdraw(state, true);
    return;
  }
  if (dest) { noteWithdrawal(state, pc, side!); moveStack(state, from, dest, side!, true, true); log(state, null, 'combat', `${sideDoes(side!, 'retreat')} ${from}→${dest} before combat`); }
}

/** Move the whole army at `from` into `to` (defender gone), capturing. */
function advanceInto(state: GameState, attacker: Side, from: RegionId, to: RegionId, lift = true): void {
  const src = state.regions[from]!, dst = state.regions[to]!;
  // Only the attacker's Nations advance (defensive side filter — see moveStack).
  for (const n of Object.keys(src.units) as Nation[]) {
    if (sideOfNation(n) !== attacker) continue;
    const u = src.units[n]!; const d = dst.units[n] ?? { regular: 0, elite: 0 };
    d.regular += u.regular; d.elite += u.elite; dst.units[n] = d;
    delete src.units[n];
  }
  // Only the attacker's own Characters advance; an enemy Character in `from` stays.
  // Saruman never leaves Orthanc (character card), so he holds even on an advance.
  const movingChars = src.characters.filter((c) => characterSide(c) === attacker && c !== 'saruman');
  moveOwnLeaders(attacker, src, dst); dst.characters.push(...movingChars);
  src.characters = src.characters.filter((c) => !movingChars.includes(c));
  captureIfEnemySettlement(state, to, attacker);
  activateOnCompanionLand(state, attacker, movingChars, to); // an advancing Companion ends his movement here
  // If the advancing army was besieging `from`, vacating its field lifts that siege
  // (the boxed garrison returns to the field) — e.g. a besieger that wins a field
  // battle in an adjacent region and advances out (player report).
  // `lift: false` when a rearguard has yet to rejoin `from` — the caller checks after.
  if (lift) liftSiegeIfAbandoned(state, from);
}

/** Move the boxed garrison back into the region's open field (siege lifted). */
function liftSiege(state: GameState, id: RegionId): void {
  const r = state.regions[id]!, box = r.siegeBox; if (!box) return;
  // MERGE, never assign — see mergeForceInto: the open field can already hold friendly
  // figures, and overwriting `r.units` deletes them outright.
  mergeForceInto(state, id, box);
  delete r.siegeBox; r.besieged = false;
}

function finishCombat(state: GameState, advance: boolean): void {
  const pc = state.pendingCombat!;
  const r = state.regions[pc.to]!, box = r.siegeBox;
  const assault = pc.boxed === pc.defender && !!box; // besieger (in the region) storms the box
  const sortie = pc.boxed === pc.attacker && !!box;  // boxed garrison attacks the besiegers (p.32)
  // Losses snapshot BEFORE any move, read from whichever side sits in the box.
  const atkSurv = atkCount(state, pc);
  const defSurv = defCount(state, pc);
  // Survivors for the LOSS TALLY include anyone who marched away alive. `*Surv` is
  // what still stands on the battlefield and stays the basis for who took the ground;
  // `*Alive` is what the side still owns, and only that may be diffed against the
  // start count. A retreat empties the region without killing a single figure.
  const atkAlive = atkSurv + (pc.atkWithdrew ?? 0);
  const defAlive = defSurv + (pc.defWithdrew ?? 0);
  const retreated = (pc.atkWithdrew ?? 0) > 0 || (pc.defWithdrew ?? 0) > 0;
  const name = REGIONS[pc.to]!.name ?? pc.to;
  const side = (s: Side) => (s === 'fp' ? 'Free Peoples' : 'Shadow');
  // A wipe-out takes no ground. RAW p.32 ("Capturing a Settlement") gives the two
  // capture triggers, and BOTH require a surviving attacker: an enemy Army "enters
  // a region" (a dead Army enters nothing), or the Stronghold's defenders are
  // eliminated "and the besieging Army still has at least one unit remaining in the
  // region". A mutual wipe therefore captures nothing — it just ends the battle,
  // and (p.31) ends any siege, since an Army was completely eliminated.
  // An Army that WITHDREW is not a wipe: an empty region either side of a retreat
  // means "marched off", not "destroyed", and must not be announced as a mutual kill.
  const mutualWipe = atkSurv === 0 && defSurv === 0 && !retreated;
  let captured = false, outcome: string;
  // Who came out ahead — for colouring the result from each player's side (player
  // reports 036q6t2x10101p28, 5j0r5a4k5b2t4q1l: "I stormed Moria as Free Peoples and got
  // the text in red"). null: nobody (a mutual wipe, a sortie that withdrew).
  let victor: Side | null = null;
  // Set when a relieving Army has earned the right to march into the freed region
  // (asked once the battle is fully wrapped up — see the end of this function).
  let reliefAdvance: { from: RegionId; to: RegionId; owner: Side } | null = null;
  // Set when a winning attacker must now CHOOSE what advances (possibly nothing).
  let advanceOffer: { from: RegionId; to: RegionId; owner: Side } | null = null;
  if (sortie) {
    // The rearguard never left the Stronghold (p.32), so put it back BEFORE judging
    // whether the Stronghold stands undefended — a surviving rearguard still defends it.
    if (pc.rearguard) restoreRearguardInto(box!, pc.rearguard);
    const garrison = forceUnitCount(box!);
    if (defSurv === 0 && garrison > 0) {
      // Besiegers destroyed or retreated: the siege is over and the garrison returns to
      // the open field. p.32: a winning sortie "cannot advance outside of the region" —
      // it is already in its own region, so there is simply nothing further to move.
      liftSiege(state, pc.to);
      outcome = `The sortie from ${name} breaks the siege`; victor = pc.attacker;
    } else if (garrison === 0 && defSurv > 0) {
      // Every unit defending the Stronghold is gone and the besieger still holds the
      // region — p.32's second capture trigger, from the DEFENDER's side of this battle.
      delete r.siegeBox; r.besieged = false;
      captured = true; captureIfEnemySettlement(state, pc.to, pc.defender);
      // The capture logs itself just above (player report a3cmfhu7m8jl39dz).
      outcome = `The sortie from ${name} is destroyed`; victor = pc.defender;
    } else if (garrison === 0 && defSurv === 0) {
      delete r.siegeBox; r.besieged = false;
      outcome = `Both Armies are destroyed at ${name}`;
    } else if (atkSurv === 0) {
      // The sortieing force died but a rearguard still holds the Stronghold, so the
      // Settlement does not fall — p.32 needs ALL its defenders eliminated.
      outcome = `The sortie from ${name} is destroyed — the Stronghold holds`; victor = pc.defender;
    } else {
      // The attacker ceased: RAW moves the sortie back into the Stronghold. It never
      // left the box in this model, so the siege simply carries on.
      outcome = `The sortie from ${name} withdraws into the Stronghold`;
    }
  } else if (assault) {
    if (advance && defSurv === 0 && atkSurv > 0) { // garrison destroyed — the besieger (already here) takes the Stronghold
      captured = true; delete r.siegeBox; r.besieged = false; captureIfEnemySettlement(state, pc.to, pc.attacker);
      outcome = `${sideDoes(pc.attacker, 'storm')} ${name}`; victor = pc.attacker;
    } else if (atkSurv === 0 && pc.rearguard && Object.values(pc.rearguard.units).some((u) => u.regular + u.elite > 0)) {
      // The assaulting force is gone but its rearguard still stands in the field: the
      // siege goes on — and if the garrison died too, the rearguard takes the
      // Stronghold (Almanac, Battle resolution steps).
      restoreRearguard(state, pc.from, pc.rearguard); pc.rearguard = undefined;
      if (defSurv === 0) {
        captured = true; delete r.siegeBox; r.besieged = false; captureIfEnemySettlement(state, pc.to, pc.attacker);
        outcome = `Both Armies are destroyed at ${name} — the rearguard takes the Stronghold`; victor = pc.attacker;
      } else { outcome = `The assault on ${name} is thrown back — the rearguard keeps up the siege`; victor = pc.defender; }
    } else if (atkSurv === 0) {
      liftSiege(state, pc.to); // an empty box on a mutual wipe: the region simply ends up empty, control unchanged
      outcome = mutualWipe ? `Both Armies are destroyed at ${name} — siege lifted` : `The assault on ${name} is thrown back — siege lifted`;
      victor = mutualWipe ? null : pc.defender;
    }
    // The attacker ceased: no one won, so the battle popup shows it in neutral grey,
    // not as the defender's victory (player report 656z2m6k333r4o5z).
    else { outcome = `The siege of ${name} holds`; victor = null; }
  } else if (box && advance && defSurv === 0) { // RELIEF: the besieger (defender here) is wiped → garrison reoccupies
    liftSiege(state, pc.to); outcome = `The siege of ${name} is lifted`; victor = pc.attacker;
    // p.32: a relieving Army "cannot advance into the region containing the Stronghold
    // unless the besieging Army is destroyed or retreats" — it just was, so the advance
    // is open, and p.31 makes it optional ("may immediately move"). It's a real choice:
    // the region is already friendly, so there's nothing to capture, and piling onto the
    // freed garrison can push the stack over the 10-unit limit. Ask, don't assume.
    if (atkSurv > 0) reliefAdvance = { from: pc.from, to: pc.to, owner: pc.attacker };
  } else { // normal field battle
    // The advance is now a real CHOICE (p.31 "may move all or part"; FFG FAQ:
    // "advance after combat is always optional" — John's call C), so the capture is
    // NOT settled here: a region no one enters is not captured (p.32). The battle-end
    // line reports the military result; the capture logs itself if units enter.
    const won = advance && defSurv === 0 && atkSurv > 0;
    outcome = won
      ? ((pc.defWithdrew ?? 0) > 0
        ? (pc.defRetreatTo ? `${sideDoes(pc.defender, 'retreat')} to ${REGIONS[pc.defRetreatTo]?.name ?? pc.defRetreatTo}` : `${sideDoes(pc.defender, 'retreat')} from ${name}`)
        : `${side(pc.defender)} ${pc.defender === 'fp' ? 'are' : 'is'} destroyed at ${name}`)
      : mutualWipe ? `Both Armies are destroyed at ${name}`
      : (pc.atkWithdrew ?? 0) > 0 ? `${sideDoes(pc.attacker, 'withdraw')} from ${name}`
      : pc.siege ? `The siege of ${name} holds` : `The attack on ${name} is repulsed`;
    // An attacker that simply ceased has lost nothing decisive — neutral, like a siege
    // that holds (player report 656z2m6k333r4o5z).
    const ceased = !won && !mutualWipe && atkSurv > 0 && !((pc.atkWithdrew ?? 0) > 0);
    victor = won ? pc.attacker : mutualWipe || ceased ? null : pc.defender;
    if (won) { advanceOffer = { from: pc.from, to: pc.to, owner: pc.attacker }; r.besieged = false; }
    if (pc.siege && atkSurv === 0) r.besieged = false; // attacker gone
  }
  log(state, null, 'combat', `The battle at ${pc.to} ended — ${outcome}`, {
    from: pc.from, to: pc.to, attacker: pc.attacker, rounds: pc.round + 1,
    atkLosses: Math.max(0, (pc.atkUnits0 ?? atkAlive) - atkAlive),
    defLosses: Math.max(0, (pc.defUnits0 ?? defAlive) - defAlive),
    captured, siege: !!pc.siege, outcome,
  });
  // The rearguard takes no part in the battle and never advances (p.28). When a relief
  // advance is still to be answered it must therefore stay held aside — restoring it
  // into `from` now would let advanceInto sweep it along. resolveRelieveAdvance puts it
  // back once the advance has (or hasn't) happened, matching the field battle's ordering.
  if (pc.rearguard && !reliefAdvance && !advanceOffer && !sortie) restoreRearguard(state, pc.from, pc.rearguard);
  recordBattle(state, {
    from: pc.from, to: pc.to, attacker: pc.attacker, rounds: pc.round + 1,
    atkLosses: Math.max(0, (pc.atkUnits0 ?? atkAlive) - atkAlive), defLosses: Math.max(0, (pc.defUnits0 ?? defAlive) - defAlive),
    captured, siege: !!pc.siege, outcome, victor, atkRoll: pc.atkRoll, defRoll: pc.defRoll,
    ...(pc.cardRolls?.length ? { cardRolls: pc.cardRolls } : {}),
  });
  const opp = other(pc.attacker);
  state.currentPlayer = state.dice[opp].length > 0 ? opp : pc.attacker;
  state.pendingCombat = null;
  // Asked after the battle is fully wrapped up — the advance is an End of Battle step
  // (p.31), so pendingCombat is already clear; currentActor follows pendingChoice.owner.
  if (reliefAdvance) {
    state.pendingChoice = {
      owner: reliefAdvance.owner, kind: 'relieveAdvance',
      data: { from: reliefAdvance.from, to: reliefAdvance.to, rearguard: pc.rearguard ?? null },
    };
  } else if (advanceOffer && pc.mustAdvance) {
    // The Army was already IN the region before the battle (Corsairs of Umbar moves
    // first, then fights), so there is nothing to decide: it cannot hold back what it
    // never held back, and it does not withdraw to where it came from. The choice is
    // raised and answered in the same breath — resolveAdvanceChoice reads it from
    // pendingChoice, and going through it keeps the capture and logging identical to
    // every other advance.
    state.pendingChoice = { owner: advanceOffer.owner, kind: 'advanceChoice',
      data: { from: advanceOffer.from, to: advanceOffer.to, rearguard: pc.rearguard ?? null } };
    resolveAdvanceChoice(state, { advance: true });
  } else if (advanceOffer) {
    state.pendingChoice = { owner: advanceOffer.owner, kind: 'advanceChoice',
      data: { from: advanceOffer.from, to: advanceOffer.to, rearguard: pc.rearguard ?? null } };
  }
  // A battle that ended in its first round still owes the Sorcerer draw. The Almanac
  // puts it after cease/retreat but BEFORE the advance, so the Shadow may read the card
  // before deciding whether to advance: ask it first and park the advance behind it.
  if (sorcererDue(state, pc)) {
    const then = state.pendingChoice;
    state.pendingChoice = { owner: 'shadow', kind: 'sorcererDraw', data: { deck: pc.sorcererDeck, then } };
  }
}

/** The Witch-king's "Sorcerer": the Shadow played a Combat card in the first round of
 *  a battle he fought in, so may draw an Event card of that deck. RAW timing (Almanac,
 *  the Witch-king): Combat cards are discarded "as soon as the Combat round is over"
 *  (p.29), so the draw comes only after every step of that round — casualties, a
 *  siege's Elite reduction to press on, the cease/retreat decision and any retreat —
 *  and before the advance after combat. It used to be offered the moment the card was
 *  played (report 295c2a6x452j1573). If he was eliminated in that round, no draw. */
function sorcererDue(state: GameState, pc: PendingCombat): boolean {
  return !!pc.sorcererDeck && !pc.sorcererAsked && !state.characters.eliminated.includes('witch-king');
}

/** Resolve the winner's End of Battle advance (p.31 "may move all or part"; the FFG
 *  FAQ makes the advance itself optional). `sel.advance` false declines outright —
 *  the army holds its ground and, since no one enters, NOTHING is captured (p.32).
 *  With `sel.move` a chosen subset advances; without it the whole force does. The
 *  rearguard held aside for the battle is restored to the origin either way and
 *  never advances (p.28). */
/** Every advance after a battle is an Army MOVE whose destination is already decided
 *  (player reports 4f0z2o2y1t2d3y6v, 405e1k232p3h3j4m, 382m030i1j5w3d57): the field
 *  battle's advance, the advance after the enemy falls back into its Stronghold (laying
 *  siege), and the advance that relieves a siege. They take "all or part" of the Army
 *  (p.31) under the same rules as any move, so they ask the shared rules — the picker
 *  asks the same function before the click.
 *
 *  The rearguard is held aside during the battle and rejoins `from` afterwards, so who
 *  is LEFT is judged against what stands there plus the rearguard (a Leader staying
 *  with the rearguard's units is not stranded), while only the figures that fought may
 *  go (the `movable` limit). */
export function advanceRules(state: GameState, owner: Side, from: RegionId, to: RegionId, rearguard?: PendingCombat['rearguard'] | null): ArmyMoveRules {
  const src = state.regions[from]!;
  const units: Force['units'] = {};
  const movableUnits: NonNullable<MoveSelection['units']> = {};
  for (const n of Object.keys(src.units) as Nation[]) {
    if (sideOfNation(n) !== owner) continue;
    const u = src.units[n]!;
    units[n] = { regular: u.regular, elite: u.elite };
    movableUnits[n] = { regular: u.regular, elite: u.elite };
  }
  for (const [n, u] of Object.entries(rearguard?.units ?? {})) {
    const cur = units[n as Nation] ?? { regular: 0, elite: 0 };
    units[n as Nation] = { regular: cur.regular + u.regular, elite: cur.elite + u.elite };
  }
  const force: Force = {
    units,
    leaders: src.leaders + (rearguard?.leaders ?? 0),
    nazgul: src.nazgul + (rearguard?.nazgul ?? 0),
    characters: [...src.characters, ...(rearguard?.characters ?? [])],
  };
  const movable: MoveSelection = {
    units: movableUnits,
    leaders: owner === 'fp' ? src.leaders : 0,
    nazgul: owner === 'shadow' ? src.nazgul : 0,
    characters: src.characters.filter((c) => characterSide(c) === owner),
  };
  return { kind: 'move', side: owner, force, to, movable };
}

/** Advance the selected figures: validated by the shared rules (refused, not quietly
 *  trimmed), logged before what they cause, then the usual consequences of entering —
 *  a capture (unless the garrison still holds the Settlement), a Companion rousing a
 *  Nation, and lifting a siege the Army leaves behind. */
function advanceSelected(state: GameState, owner: Side, from: RegionId, to: RegionId, sel: MoveSelection, rearguard: PendingCombat['rearguard'] | null, opts: { capture: boolean; verb: string; lift?: boolean }): void {
  const bad = armySelectionReason(state, advanceRules(state, owner, from, to, rearguard), sel);
  if (bad) throw new Error(bad);
  let moved = 0;
  for (const u of Object.values(sel.units ?? {})) moved += (u?.regular ?? 0) + (u?.elite ?? 0);
  log(state, null, 'combat', `${sideDoes(owner, opts.verb)} ${moved} unit${moved === 1 ? '' : 's'} into ${REGIONS[to]!.name ?? to}`);
  const goers: MoveSelection = { ...sel, units: Object.fromEntries(Object.entries(sel.units ?? {}).map(([n, u]) => [n, { regular: u?.regular ?? 0, elite: u?.elite ?? 0 }])) };
  moveSelectedBack(state, from, to, owner, goers);
  if (opts.capture) captureIfEnemySettlement(state, to, owner);
  activateOnCompanionLand(state, owner, (sel.characters ?? []).filter((c) => c !== 'saruman'), to);
  if (opts.lift !== false) liftSiegeIfAbandoned(state, from);
}

/** After an advance AND its rearguard's return: is the siege `from` held still manned?
 *  The check has to wait for the rearguard. A besieging Army that attacked out and
 *  advanced with its fighters still holds the siege with the figures it left behind;
 *  asked before they rejoined, the field looked empty, the siege was lifted, and the
 *  rearguard then landed beside the freed garrison (soak: Dwarves beside a Sauron
 *  Elite in Erebor). */
function settleAdvanceOrigin(state: GameState, from: RegionId, rearguard: PendingCombat['rearguard'] | null | undefined): void {
  if (rearguard) restoreRearguard(state, from, rearguard);
  liftSiegeIfAbandoned(state, from);
}

export function resolveAdvanceChoice(state: GameState, sel: { advance: boolean; move?: MoveSelection }): RegionId | null {
  const d = state.pendingChoice!.data as { from: RegionId; to: RegionId; rearguard: PendingCombat['rearguard'] | null };
  const owner = state.pendingChoice!.owner;
  state.pendingChoice = null;
  let advancedTo: RegionId | null = null;
  if (!sel.advance) {
    log(state, null, 'combat', `${sideDoes(owner, 'hold')} at ${REGIONS[d.from]!.name ?? d.from} rather than advancing into ${REGIONS[d.to]!.name ?? d.to}`);
  } else if (sel.move) {
    // A partial advance is an Army move (see advanceRules): an illegal selection is
    // refused with the rule's reason. It used to be trimmed silently, an empty one
    // became the whole Army, and a Leader left alone was dragged along unasked.
    advanceSelected(state, owner, d.from, d.to, sel.move, d.rearguard, { capture: true, verb: 'advance', lift: false });
    advancedTo = d.to;
  } else {
    log(state, null, 'combat', `${sideDoes(owner, 'advance')} into ${REGIONS[d.to]!.name ?? d.to}`); // before the capture it causes
    advanceInto(state, owner, d.from, d.to, false);                // whole force; advanceInto captures
    advancedTo = d.to;
  }
  // Only now — restoring earlier would let the advance sweep the rearguard along (p.28).
  settleAdvanceOrigin(state, d.from, d.rearguard);
  return advancedTo;
}

/** Is there anything to decide about holding part of an advanced Army back? p.31: the
 *  winner "may immediately move all or part of the attacking Army into the embattled
 *  region" — so declining entirely is legal, and the whole force may stay put (player
 *  report: the only offer was to keep everyone forward). The one exception is a
 *  Settlement the advance just put a Control marker on: the capture is already applied,
 *  and an empty captured Settlement is a different rules situation than never having
 *  advanced — so one unit stays and holds it. */
export function advanceHoldBackAvailable(state: GameState, to: RegionId, owner: Side): boolean {
  const r = state.regions[to];
  return !!r && armySide(state, to) === owner && unitCount(state, to) >= holdBackMinimum(state, to, owner) + 1;
}
/** Units that must remain in the region the winner advanced into (see above). */
const holdBackMinimum = (state: GameState, to: RegionId, owner: Side): number =>
  state.regions[to]!.control === owner ? 1 : 0;

/** Move figures the winner chose NOT to keep forward back to the region it attacked
 *  from (p.31 "all or part"). At least one unit must remain in the captured region, so
 *  the selection is clamped; anything unselected simply stays where it advanced to. */
export function resolveAdvanceHoldBack(state: GameState, back: MoveSelection | null): RegionId | null {
  const d = state.pendingChoice!.data as { from: RegionId; to: RegionId };
  const owner = state.pendingChoice!.owner;
  state.pendingChoice = null;
  if (!back) return null;
  const src = state.regions[d.to]!;
  // A Settlement this advance put under our Control keeps one unit to hold it;
  // everywhere else the whole force may come back — p.31 makes the advance optional
  // ("MAY move all or part"), and the reporter's case was exactly that: an open
  // region they would rather not have occupied.
  const keep = holdBackMinimum(state, d.to, owner);
  const sel: MoveSelection = { units: {}, leaders: 0, nazgul: 0, characters: back.characters ? [...back.characters] : [] };
  let moved = 0;
  const room = Math.max(0, unitCount(state, d.to) - keep);
  for (const [n, u] of Object.entries(back.units ?? {}) as [Nation, { regular?: number; elite?: number }][]) {
    if (sideOfNation(n) !== owner) continue;
    const have = src.units[n]; if (!have) continue;
    let mr = Math.max(0, Math.min(u.regular ?? 0, have.regular));
    let me = Math.max(0, Math.min(u.elite ?? 0, have.elite));
    if (moved + mr + me > room) { const allow = Math.max(0, room - moved); mr = Math.min(mr, allow); me = Math.min(me, Math.max(0, allow - mr)); }
    if (mr + me > 0) { sel.units![n] = { regular: mr, elite: me }; moved += mr + me; }
  }
  if (moved === 0) return null;
  if (owner === 'fp') sel.leaders = Math.max(0, Math.min(back.leaders ?? 0, src.leaders));
  else sel.nazgul = Math.max(0, Math.min(back.nazgul ?? 0, src.nazgul));
  // Pulling the whole Army back takes every Leader and Character with it — a Leader
  // left in an empty region is illegal (p.26) and would just be swept off the board.
  if (moved === unitCount(state, d.to)) {
    if (owner === 'fp') sel.leaders = src.leaders; else sel.nazgul = src.nazgul;
    for (const c of src.characters) if (characterSide(c) === owner && !sel.characters!.includes(c)) sel.characters!.push(c);
  }
  moveSelectedBack(state, d.to, d.from, owner, sel);
  log(state, null, 'combat', `${sideDoes(owner, 'keep')} ${moved} unit${moved === 1 ? '' : 's'} back in ${REGIONS[d.from]!.name ?? d.from}`);
  return d.from;
}

/** Move a chosen subset between two regions we already control (the hold-back). */
function moveSelectedBack(state: GameState, from: RegionId, to: RegionId, side: Side, sel: MoveSelection): void {
  const src = state.regions[from]!, dst = state.regions[to]!;
  for (const [n, u] of Object.entries(sel.units ?? {}) as [Nation, { regular: number; elite: number }][]) {
    const have = src.units[n]; if (!have) continue;
    const d = dst.units[n] ?? { regular: 0, elite: 0 };
    have.regular -= u.regular; have.elite -= u.elite; d.regular += u.regular; d.elite += u.elite; dst.units[n] = d;
    if (have.regular === 0 && have.elite === 0) delete src.units[n];
  }
  if (side === 'fp') { const k = Math.min(sel.leaders ?? 0, src.leaders); src.leaders -= k; dst.leaders += k; }
  else { const k = Math.min(sel.nazgul ?? 0, src.nazgul); src.nazgul -= k; dst.nazgul += k; }
  for (const c of sel.characters ?? []) {
    if (c === 'saruman' || !src.characters.includes(c) || characterSide(c) !== side) continue;
    src.characters.splice(src.characters.indexOf(c), 1); dst.characters.push(c);
    if (state.characters.inPlay[c]) state.characters.inPlay[c] = to;
  }
}

/** Resolve the relieving Army's optional End of Battle advance into the region whose
 *  siege it just broke (p.31 "may immediately move"; p.32 permits it once the besieging
 *  Army is destroyed or retreats). Returns the region advanced into, so the caller can
 *  run the over-stack check — the freed garrison is back on the field, so the combined
 *  stack can exceed 10 (p.26). Returns null when the Army holds its ground.
 *  "All or part" of the Army (p.31): `move` selects who goes, judged by the shared
 *  advance rules (advanceRules); omitted, everyone advances. */
export function resolveRelieveAdvance(state: GameState, advance: boolean, move?: MoveSelection): RegionId | null {
  const d = state.pendingChoice!.data as { from: RegionId; to: RegionId; rearguard: PendingCombat['rearguard'] | null };
  const owner = state.pendingChoice!.owner;
  state.pendingChoice = null;
  log(state, null, 'combat', advance
    ? `${sideDoes(owner, 'advance')} into ${REGIONS[d.to]!.name ?? d.to}, relieving the siege`
    : `${sideDoes(owner, 'hold')} at ${REGIONS[d.from]!.name ?? d.from} rather than advancing into ${REGIONS[d.to]!.name ?? d.to}`);
  if (advance && move) advanceSelected(state, owner, d.from, d.to, move, d.rearguard, { capture: true, verb: 'advance', lift: false });
  else if (advance) advanceInto(state, owner, d.from, d.to, false); // after its log line, like the field advance
  // Only now — the rearguard must not be swept along by the advance (p.28).
  settleAdvanceOrigin(state, d.from, d.rearguard);
  return advance ? d.to : null;
}

/** Drive the combat sub-machine until it needs a decision (sets pendingChoice)
 *  or the battle ends (clears pendingCombat). Called from advance(). */
export function combatStep(state: GameState): void {
  const pc = state.pendingCombat;
  if (!pc) return;
  for (;;) {
    // A wiped Army ends the battle — but NEVER between the two halves of the
    // casualty step. RAW p.29: the five Combat-round steps are "resolved
    // simultaneously by the players"; p.30 fixes only the DECISION order ("the
    // attacker decides first how to remove his units"). So when the attacker's
    // removal wipes him, the defender must STILL take the attacker's hits — p.31
    // names "one or BOTH Armies are completely eliminated" as an End of Battle
    // outcome. Skipping this guard for that one transition is what makes hits
    // simultaneous rather than attacker-first-resolved (a defender used to survive
    // a mutual wipe because pc.atkHits were silently discarded).
    if (pc.step !== 'defenderCasualties' && (atkCount(state, pc) === 0 || defCount(state, pc) === 0)) { finishCombat(state, true); return; }
    // The White Rider: once per battle, if Gandalf the White is in the FP Army and the
    // Shadow has Nazgûl Leadership to negate, ask the FP whether to forfeit his Leadership.
    if (!pc.whiteRiderAsked && whiteRiderApplicable(state, pc)) {
      pc.whiteRiderAsked = true;
      state.pendingChoice = { owner: 'fp', kind: 'whiteRider' }; // FP is always a participant
      return;
    }
    // Witch-king "Sorcerer": offered once the FIRST Combat round is completely over —
    // i.e. when the second one begins (the battle-ending case is in finishCombat).
    if (pc.round >= 1 && sorcererDue(state, pc)) {
      pc.sorcererAsked = true;
      state.pendingChoice = { owner: 'shadow', kind: 'sorcererDraw', data: { deck: pc.sorcererDeck } };
      return;
    }
    switch (pc.step) {
      case 'attackerCard': {
        // p.31 asks the Stronghold's defender "field battle or retreat into a siege?"
        // at the START of every round — including the first — so the offer is inserted
        // here rather than once at battle start. The latch is per-round: declining in
        // round 0 does not waive the choice in round 1.
        // A new round: the previous round's cards and costs expire now (not at the
        // roll — the post-casualty 'onslaught' step reads them; see the note there).
        pc.attackerCard = null; pc.defenderCard = null;
        pc.atkCardCost = undefined; pc.defCardCost = undefined;
        pc.wordsOfPowerTarget = undefined;
        pc.greatHostDone = false; pc.postAtkDone = false; // fresh cards -> fresh post-casualty evaluation
        pc.cardRolls = undefined;
        pc.atkCardVoid = undefined; pc.defCardVoid = undefined;
        if (pc.siegeWithdrawAsked !== pc.round && strongholdWithdrawAvailable(state, pc)) {
          pc.step = 'siegeWithdraw'; continue;
        }
        if (asksCombatCard(state, pc.attacker)) { state.pendingChoice = { owner: pc.attacker, kind: 'combatCard' }; return; }
        pc.step = 'defenderCard'; continue;
      }
      case 'defenderCard': {
        if (asksCombatCard(state, pc.defender)) { state.pendingChoice = { owner: pc.defender, kind: 'combatCard' }; return; }
        pc.step = 'cardCost'; continue;
      }
      case 'cardCost': {
        // "Up to two hits against your units", "forfeit one or more points of Nazgûl
        // Leadership" — the owner sizes the card before the roll. Attacker first, so the
        // order matches the rest of the round. A side with nothing to spend is charged 0
        // rather than prompted with a single dead option.
        for (const side of [pc.attacker, pc.defender]) {
          const due = unpaidCost(state, pc, side, 'preRoll');
          if (!due) continue;
          // Nothing to spend — or the card is outrun by the opponent's pre-combat
          // retreat and will never resolve, so its owner is not asked to pay for it.
          // …nor when the opponent's card cancels it first (it will never resolve).
          if (due.range.max <= 0 || outrunByPreCombatRetreat(state, pc, side) || cancelledThisRound(pc, side)) {
            if (side === pc.attacker) pc.atkCardCost = 0; else pc.defCardCost = 0;
            continue;
          }
          state.pendingChoice = { owner: side, kind: 'combatCardCost',
            data: { card: due.card, kind: due.vc.kind, min: due.range.min, max: due.range.max } };
          return;
        }
        // Words of Power: "Choose a Companion." Its owner names him before the roll. With
        // exactly one Companion in the enemy force there is nothing to choose, so he is
        // named automatically; with none the card has nothing to cancel.
        if (pc.wordsOfPowerTarget === undefined) {
          const wop = wordsOfPowerSide(pc);
          // Cancelled by Daring Defiance before it resolves (initiative 1 vs 0): nobody
          // is named, and the Shadow is not asked (player report 3u1q184s3d1d0v70).
          if (wop && cancelledThisRound(pc, wop)) pc.wordsOfPowerTarget = null;
          else if (wop) {
            const options = wordsOfPowerCandidates(state, pc, wop);
            if (options.length > 1 && !outrunByPreCombatRetreat(state, pc, wop)) {
              state.pendingChoice = { owner: wop, kind: 'wordsOfPower', data: { card: wop === pc.attacker ? pc.attackerCard : pc.defenderCard, companions: options } };
              return;
            }
            pc.wordsOfPowerTarget = options[0] ?? null;
            // Named by default (one Companion there): say so, as the prompt does — the
            // card's play line no longer describes its effect (report 311c6j09002y6b2v).
            if (options[0] && !outrunByPreCombatRetreat(state, pc, wop)) logWordsOfPower(state, options[0]);
          } else pc.wordsOfPowerTarget = null;
        }
        pc.step = 'beginRound'; continue;
      }
      case 'beginRound': {
        if (pc.round >= MAX_ROUNDS) { finishCombat(state, false); return; }
        // Both cards are now committed — announce them PUBLICLY (they're revealed
        // simultaneously per RAW; a "none" is stated explicitly so the opponent can
        // tell "no card" apart from "a card I didn't see" — player report). One entry
        // per side, tagged with the card id, so the OPPONENT's revealed combat card is
        // hoverable in the log and sorts by play order in the discard browser (the
        // owner's own earlier side-tagged play entry is hidden from the other seat).
        // Name BOTH halves — the combat title ('Desperate Battle') and the card it's
        // printed on ('Monsters Roused') — so the log entry correlates with the same
        // card's appearance in the discard browser, which lists the EVENT name
        // (player report: found "Monsters Roused" in the discard, couldn't find it
        // in the log — it was announced only by its combat title).
        const cardName = (id: string | null) => {
          if (!id) return 'no Combat card';
          const def = EVENT_BY_ID[id];
          const combat = def?.combat?.title, event = def?.name;
          // No quotes around the name — the log quotes nothing else (player report 1e465d1d6m4e3j1f).
          return combat && event && combat !== event ? `${combat} (${event})` : `${combat ?? event ?? id}`;
        };
        // Each side's combat card (if any) applies THIS round, then is spent —
        // a fresh card may be played next round (rules-spec §7, p.29).
        const aCtx = { ownCharacters: atkForce(state, pc).characters, cost: pc.atkCardCost, target: pc.wordsOfPowerTarget };
        const dCtx = { ownCharacters: defForce(state, pc).characters, cost: pc.defCardCost, target: pc.wordsOfPowerTarget };
        let aMods = pc.attackerCard ? (combatModsFor(pc.attackerCard, aCtx) ?? EMPTY_MODS) : EMPTY_MODS;
        let dMods = pc.defenderCard ? (combatModsFor(pc.defenderCard, dCtx) ?? EMPTY_MODS) : EMPTY_MODS;
        // Cancels resolve in initiative order (lower first; tie -> defender). A
        // cancel removes the opponent's card only if it resolves first — the
        // attacker (never the tie-winner) needs strictly lower initiative; the
        // defender wins ties.
        // Who cancels whom — the one rule (combatCardCancellations), also read before the
        // roll so a cancelled card asks no questions.
        const cx = combatCardCancellations(pc);
        const fpDefiance = cx.fpDefiance;
        if (cx.defianceVoid) { if (pc.attacker === 'fp') aMods = EMPTY_MODS; else dMods = EMPTY_MODS; }
        const aCancelled = cx.atk, dCancelled = cx.def;
        if (dCancelled) dMods = EMPTY_MODS;
        if (aCancelled) aMods = EMPTY_MODS;
        // …and when it does cancel, every Companion's Leadership is gone for this round,
        // so the Leader re-roll shrinks by all of it (player report n6r8a72c42xokefc: it
        // used to cancel for free). With no Shadow card to cancel nothing is forfeited.
        if (fpDefiance && (pc.attacker === 'fp' ? dCancelled : aCancelled)) {
          const fpChars = (pc.attacker === 'fp' ? atkForce(state, pc) : defForce(state, pc)).characters;
          const forfeit = fpChars.filter((c) => COMPANION_SET.has(c)).reduce((n, c) => n + (characterDef(c)?.leadership ?? 0), 0);
          if (forfeit > 0) {
            if (pc.attacker === 'fp') aMods = { ...aMods, ownLeadershipPenalty: forfeit };
            else dMods = { ...dMods, ownLeadershipPenalty: forfeit };
          }
        }
        // Swarm of Bats: "If the Free Peoples player did not play a card, add 1 to all dice
        // on your Leader re-roll" (Card Text Reference). Only the cancel half was modelled
        // (player report 3f4x1u484q2c0z12).
        {
          const shCard = pc.attacker === 'shadow' ? pc.attackerCard : pc.defenderCard;
          const fpCard = pc.attacker === 'fp' ? pc.attackerCard : pc.defenderCard;
          if (shCard && !fpCard && EVENT_BY_ID[shCard]?.combat?.title === 'Swarm of Bats') {
            if (pc.attacker === 'shadow') aMods = { ...aMods, rerollBonus: (aMods.rerollBonus ?? 0) + 1 };
            else dMods = { ...dMods, rerollBonus: (dMods.rerollBonus ?? 0) + 1 };
          }
        }
        // A pre-combat retreat resolves first and ends the battle before the roll, so
        // the slower card never resolves — same "revealed but does nothing" treatment
        // as a cancelled card (player report: Scouts@1 vs Dread and Despair@3).
        let aOutrun = false, dOutrun = false;
        if (!aCancelled && outrunByPreCombatRetreat(state, pc, pc.attacker)) { aMods = EMPTY_MODS; aOutrun = true; }
        if (!dCancelled && outrunByPreCombatRetreat(state, pc, pc.defender)) { dMods = EMPTY_MODS; dOutrun = true; }
        // Words of Power on Strider/Aragorn negates Andúril, which is paid for with his
        // Leadership — now cancelled (Almanac, Words of Power).
        const shMods = pc.attacker === 'shadow' ? aMods : dMods;
        const silencedNow = typeof shMods.cancelCompanion === 'string' ? shMods.cancelCompanion : null;
        const fpCard = pc.attacker === 'fp' ? pc.attackerCard : pc.defenderCard;
        let fpSilencedCard = false;
        if (fpCard && (silencedNow === 'strider' || silencedNow === 'aragorn') && EVENT_BY_ID[fpCard]?.combat?.title === 'Andúril') {
          if (pc.attacker === 'fp') aMods = EMPTY_MODS; else dMods = EMPTY_MODS;
          fpSilencedCard = true;
        }
        // Mighty Attack forfeits "the Leadership of one Companion participating in the
        // battle", so it fails only when the named Companion is the ONLY one there; with
        // another present, he pays instead (Almanac, Mighty Attack; report 5q3i090h581p042m).
        if (fpCard && silencedNow && EVENT_BY_ID[fpCard]?.combat?.title === 'Mighty Attack') {
          const fpForce = pc.attacker === 'fp' ? atkForce(state, pc) : defForce(state, pc);
          if (!fpForce.characters.some((c) => COMPANION_SET.has(c) && c !== silencedNow)) {
            if (pc.attacker === 'fp') aMods = EMPTY_MODS; else dMods = EMPTY_MODS;
            fpSilencedCard = true;
          }
        }
        // …and on Gandalf the White it switches The White Rider off for THIS round only:
        // the Nazgûl Leadership returns until the next round (Almanac, Words of Power).
        const whiteRider = !!pc.whiteRiderForfeit && silencedNow !== 'gandalf-white';
        // Remember which card came to nothing, for the after-casualties step.
        const fpVoid = cx.defianceVoid || fpSilencedCard;
        pc.atkCardVoid = aCancelled || aOutrun || (pc.attacker === 'fp' && fpVoid);
        pc.defCardVoid = dCancelled || dOutrun || (pc.defender === 'fp' && fpVoid);
        // Announce each card played (player report: a card was played "for an effect
        // without telling me what it did" — what it did is now named on the dice line
        // below, where it happens). Logged after the cancel check so a cancelled card
        // reads as cancelled.
        const played = (card: string | null, cancelled: boolean, outrun = false) => {
          if (!card) return cardName(card);
          // A cancelled card is named plainly; the cancel gets its own line below, and
          // the cancelling card doesn't restate it (player report 3m5w464l281a6i5o).
          if (cancelled) return cardName(card);
          if (card === fpCard && cx.defianceVoid) return `${cardName(card)} — NO EFFECT: The White Rider has already forfeited Gandalf's Leadership, so the Companions cannot forfeit all of theirs`;
          if (card === fpCard && fpSilencedCard) return `${cardName(card)} — NO EFFECT: Words of Power has cancelled ${characterDef(silencedNow!)?.name ?? silencedNow}'s Leadership`;
          if (outrun) return `${cardName(card)} — TOO SLOW: the opposing card retreats its Army first, so this one never resolves`;
          // The card is only NAMED here. What it does is said where it does it — the
          // dice line names it beside the number it changed ("on 4+ (+1 'Desperate
          // Battle')", "+ 2 automatic hits from 'Nameless Wood'", "2 after 'Shield-wall'
          // cancels 1"), and its full text is a hover away. Describing it here too said
          // everything twice (player reports 722j600u2v6q3062, 311c6j09002y6b2v).
          return cardName(card);
        };
        // Already announced when resuming after a pre-combat attack's casualty choice.
        if (pc.preCombatDone === undefined) {
          log(state, null, 'combat', `Round ${pc.round + 1}: ${sideLabel(pc.attacker)} (attacker) ${pc.attacker === 'fp' ? 'play' : 'plays'} ${played(pc.attackerCard, aCancelled, aOutrun)}`);
          if (pc.attackerCard) state.log[state.log.length - 1]!.card = pc.attackerCard;
          log(state, null, 'combat', `Round ${pc.round + 1}: ${sideLabel(pc.defender)} (defender) ${pc.defender === 'fp' ? 'play' : 'plays'} ${played(pc.defenderCard, dCancelled, dOutrun)}`);
          if (pc.defenderCard) state.log[state.log.length - 1]!.card = pc.defenderCard;
          // Active voice, the canceller first (player report 53485w6n0q6q1h0i).
          const title = (id: string) => `'${EVENT_BY_ID[id]?.combat?.title ?? EVENT_BY_ID[id]?.name ?? id}'`;
          if (dCancelled) log(state, null, 'combat', `Round ${pc.round + 1}: ${title(pc.attackerCard!)} cancels ${title(pc.defenderCard!)}`);
          if (aCancelled) log(state, null, 'combat', `Round ${pc.round + 1}: ${title(pc.defenderCard!)} cancels ${title(pc.attackerCard!)}`);
        }
        // Pre-combat timing effects (Scouts retreat / Durin's Bane pre-attack)
        // resolve in initiative order before the normal roll; either can end the
        // battle (a retreat empties a region, a pre-attack can wipe one).
        if (resolvePreCombat(state, pc, aMods, dMods, whiteRider)) return; // paused: a retreat destination or pre-combat casualties to choose
        delete pc.preCombatDone;
        if (atkCount(state, pc) === 0 || defCount(state, pc) === 0) { finishCombat(state, true); return; }
        // Stronghold gives the attacker a 6-to-hit: the first round of a field
        // battle, and EVERY round of a siege assault. A sortie forfeits the
        // Stronghold's protection entirely (p.32: "both Armies scoring hits on a
        // '5' or higher"), which `fortified: false` already encodes.
        const atkTarget = (pc.siege || (pc.fortified && pc.round === 0)) ? 6 : 5;
        const aRoll: CombatRoll = { dice: [], rerolls: [], target: atkTarget };
        const atkHits = rollHits(state, pc.from, pc.to, pc.attacker, atkTarget, aMods, dMods, whiteRider, aRoll,
          pc.boxed === pc.attacker ? state.regions[pc.from]!.siegeBox : undefined, defForce(state, pc));
        // Help Unlooked For: cap the defender's dice (min 1) via the existing maxDiceEnemy mod.
        const defEnemyMods = pc.defDicePenalty
          ? { ...aMods, maxDiceEnemy: Math.max(1, Math.min(5, forceUnitCount(defForce(state, pc))) - pc.defDicePenalty) }
          : aMods;
        const dRoll: CombatRoll = { dice: [], rerolls: [], target: 5 };
        const defHits = rollHits(state, pc.to, pc.from, pc.defender, 5, dMods, defEnemyMods, whiteRider, dRoll,
          pc.boxed === pc.defender ? state.regions[pc.to]!.siegeBox : undefined, atkForce(state, pc));
        pc.atkRoll = aRoll; pc.defRoll = dRoll; pc.rollRound = pc.round;
        // Hit cancellation: Shield-wall. Shield-wall only fires "if your opponent
        // scored two or more hits", so a cancel is gated on the ENEMY's rolled hits
        // clearing cancelHitsMinEnemyHits. (Heroic Death is the owner's CHOICE — whom
        // to sacrifice, or no one — so it pauses at the 'heroicDeath' step below.)
        const cancelFor = (m: CombatMods, enemyHits: number) =>
          (enemyHits >= (m.cancelHitsMinEnemyHits ?? 1) ? (m.cancelHits ?? 0) : 0);
        // Mûmakil's later effect resolves at initiative 5, right after the Leader
        // re-roll, so it compares the hits scored AT THAT POINT in the sequence
        // (Almanac, Mûmakil; player report 4i562s26251v1y26):
        //  - the enemy's Confusion '1's count for the enemy (its card scored them);
        //  - the enemy's own initiative-5 bonus (No Quarter / Nameless Wood) counts only
        //    when the enemy DEFENDS — tied initiatives resolve the defender's card first;
        //  - Shield-wall / Heroic Death cancel at initiative 6, so they never matter here.
        // The bonus hit is then part of what the enemy's initiative-6 cards see.
        //  - and the card's own "(including hits from any Free Peoples pre-Combat attack from a
        //    Combat card)": Charge / Sudden Strike hits this round count (Almanac, Mûmakil).
        const preHits = (side: Side) => (pc.cardRolls ?? []).filter((r) => r.side === side && r.when === 'before' && r.round === pc.round).reduce((n, r) => n + r.hits, 0);
        const { atk: aMum, def: dMum } = outscoreBonusHits(aMods, dMods, atkHits + preHits(pc.attacker), defHits + preHits(pc.defender), aRoll, dRoll);
        const dCancel = cancelFor(dMods, atkHits + aMum);
        const aCancel = cancelFor(aMods, defHits + dMum);
        let atk = Math.max(0, atkHits + aMum - dCancel);
        let def = Math.max(0, defHits + dMum - aCancel);
        // Enemy-figure eliminations (Blade of Westernesse / Fateful Strike): the
        // attacker's card targets the defender's army (pc.to), and vice versa.
        // (Force-keyed, not region-keyed: when either side is boxed the region's figures
        // belong to its opponent, so the region form used to strike the caster's OWN army.)
        // Blade of Westernesse and Fateful Strike trigger on a Leader re-roll hit; if
        // Foul Stench cancelled that re-roll they never fire (Almanac, Foul Stench), and
        // the forfeit cards did nothing either — say so, since the card line above
        // announced their effect before the roll.
        const fpRoll = pc.attacker === 'fp' ? aRoll : dRoll;
        const fpMods = pc.attacker === 'fp' ? aMods : dMods;
        if (fpRoll.rerollCancelled && fpCard && (fpMods.guaranteedHits || fpMods.eliminateMinion || fpMods.eliminateNazgulIfHit)) {
          const stripped = { ...fpMods, eliminateMinion: undefined, eliminateNazgulIfHit: undefined };
          if (pc.attacker === 'fp') aMods = stripped; else dMods = stripped;
          log(state, null, 'combat', `Round ${pc.round + 1}: the Free Peoples Leader re-roll is cancelled, so ${cardName(fpCard)} has no effect`);
          state.log[state.log.length - 1]!.card = fpCard;
        }
        // Tied initiative 6: the defender's card resolves first. Logged after the dice.
        const kills: { line: string; card: string | null }[] = [];
        const dLines: string[] = [], aLines: string[] = [];
        const queue: NonNullable<PendingCombat['pendingKills']> = [];
        def = applyCombatEliminations(state, atkForce(state, pc), dMods, def, dRoll.rerollHits ?? 0, dLines, { chooser: pc.defender, card: pc.defenderCard, target: 'attacker', queue });
        atk = applyCombatEliminations(state, defForce(state, pc), aMods, atk, aRoll.rerollHits ?? 0, aLines, { chooser: pc.attacker, card: pc.attackerCard, target: 'defender', queue });
        pc.pendingKills = queue.length ? queue : undefined;
        for (const line of dLines) kills.push({ line, card: pc.defenderCard });
        for (const line of aLines) kills.push({ line, card: pc.attackerCard });
        // Heroic Death: "you MAY eliminate one of your Leaders to cancel one hit, or
        // eliminate one Companion to cancel [up to its Level]" — asked below, once the
        // dice are on the table. It used to be applied silently: a Leader was always
        // spent (player report rfibkew6mp9hi2fi: "it should be optional"), a Companion
        // could never be, and with only a Companion present the hit was cancelled for
        // free (report 0m181w0r2w4b2z25). Capped here, before Confusion's '1's join the
        // total — those are the roller's own dice, not the opponent's Combat roll.
        pc.heroicDeath = undefined;
        if ((aMods.sacrificeLeaderToCancelHit ?? 0) > 0 && def > 0 && heroicDeathCandidates(atkForce(state, pc)).length) pc.heroicDeath = { side: pc.attacker, max: def };
        else if ((dMods.sacrificeLeaderToCancelHit ?? 0) > 0 && atk > 0 && heroicDeathCandidates(defForce(state, pc)).length) pc.heroicDeath = { side: pc.defender, max: atk };
        // Confusion: a roller's unmodified '1's hit that roller's OWN Army. They are
        // scored by the opponent's card, not by the opponent's dice, so they are added
        // AFTER cancellation (Shield Wall cancels hits the enemy SCORED) and land in
        // the other side's total, which is what the casualty steps apply.
        def += aRoll.backfire ?? 0;   // the attacker's 1s wound the attacker
        atk += dRoll.backfire ?? 0;   // the defender's 1s wound the defender
        pc.atkHits = atk; pc.defHits = def;
        // Announce the round's dice PUBLICLY so both players can audit the resolution
        // (player report: "the log should display the combat dice rolls").
        // `rolled` is what the dice scored; `hits` is what survives card effects.
        // Show both when they differ, so a cancelled hit doesn't read as a bad
        // dice count (player report: "Shield Wall reduced the hits — did it?").
        // Each card is named beside the number it changed: the to-hit it moved, the
        // dice it took away, the re-roll it cancelled, the hits it added or cancelled.
        const t = (id: string | null) => (id ? `'${EVENT_BY_ID[id]?.combat?.title ?? EVENT_BY_ID[id]?.name ?? id}'` : 'the card');
        type Seg = { roll: CombatRoll; rolled: number; hits: number; card: string | null; mods: CombatMods; foeCard: string | null; foeMods: CombatMods;
          extra: number; cancelled: number; foeBackfire: number; diceCap?: string };
        const fmt = ({ roll, rolled, hits, card, mods, foeCard, foeMods, extra, cancelled, foeBackfire, diceCap }: Seg) => {
          const toHit: string[] = [];
          if (mods.rollBonus) toHit.push(`+${mods.rollBonus} ${t(card)}`);
          if (foeMods.symmetricBonus && foeMods.rollBonus) toHit.push(`+${foeMods.rollBonus} ${t(foeCard)}`);
          if (foeMods.enemyRollPenalty) toHit.push(`−${foeMods.enemyRollPenalty} ${t(foeCard)}`);
          const reToHit: string[] = [];
          if (mods.rerollBonus && !mods.rollBonus) reToHit.push(`+${mods.rerollBonus} ${t(card)}`);
          const notes: string[] = [];
          if (foeMods.maxDiceEnemy != null) notes.push(`at most ${foeMods.maxDiceEnemy} ${foeMods.maxDiceEnemy === 1 ? 'die' : 'dice'}: ${t(foeCard)}`);
          if (foeMods.enemyDiceReduction) notes.push(`${foeMods.enemyDiceReduction} fewer ${foeMods.enemyDiceReduction === 1 ? 'die' : 'dice'}: ${t(foeCard)}`);
          if (diceCap) notes.push(diceCap);
          if (roll.rerollCancelled) notes.push(`no Leader re-roll: ${t(foeCard)}`);
          if (mods.ownLeadershipPenalty) notes.push(`${mods.ownLeadershipPenalty} Leadership forfeited: ${t(card)}`);
          if (mods.guaranteedHits && !roll.rerollCancelled) notes.push(`${t(card)} turns up to ${mods.guaranteedHits} miss${mods.guaranteedHits === 1 ? '' : 'es'} into ${mods.guaranteedHits === 1 ? 'a hit' : 'hits'}`);
          const after: string[] = [];
          if (extra) after.push(`${t(card)} adds ${extra}`);
          if (cancelled) after.push(`${t(foeCard)} cancels ${cancelled}`);
          if (foeBackfire) after.push(`${t(card)} adds ${foeBackfire} from their '1's`);
          return `[${roll.dice.join(' ')}] on ${roll.target}+${toHit.length ? ` (${toHit.join(', ')})` : ''}`
            // The re-roll can have its OWN to-hit (cards bonus the two rolls separately).
            + (roll.rerolls.length ? ` re-roll [${roll.rerolls.join(' ')}]${roll.rerollTarget != null && roll.rerollTarget !== roll.target ? ` on ${roll.rerollTarget}+${reToHit.length ? ` (${reToHit.join(', ')})` : ''}` : ''}` : '')
            // "+ 2 hits from 'Nameless Wood' → 6 hits" (player report 2x130m4a00716h3r).
            + (roll.auto ? ` + ${roll.auto} hit${roll.auto === 1 ? '' : 's'} from ${t(card)}` : '')
            // Confusion's backfire is a hit AGAINST this roller, so it is named on their
            // own segment rather than silently inflating the opponent's total.
            + (roll.backfire ? ` + ${roll.backfire} unmodified '1'${roll.backfire === 1 ? '' : 's'} wounding their own Army (${t(foeCard)}, no re-roll)` : '')
            + (notes.length ? ` · ${notes.join(' · ')}` : '')
            + ` → ${rolled} hit${rolled === 1 ? '' : 's'}`
            + (hits !== rolled ? ` (${hits} after ${after.length ? after.join(', ') : 'card effects'})` : '');
        };
        const atkSeg: Seg = { roll: aRoll, rolled: atkHits, hits: atk, card: pc.attackerCard, mods: aMods, foeCard: pc.defenderCard, foeMods: dMods,
          extra: aMum, cancelled: dCancel, foeBackfire: dRoll.backfire ?? 0 };
        const defSeg: Seg = { roll: dRoll, rolled: defHits, hits: def, card: pc.defenderCard, mods: dMods, foeCard: pc.attackerCard, foeMods: aMods,
          extra: dMum, cancelled: aCancel, foeBackfire: aRoll.backfire ?? 0,
          diceCap: pc.defDicePenalty ? `${pc.defDicePenalty} fewer ${pc.defDicePenalty === 1 ? 'die' : 'dice'}: ${t(DEF_DICE_PENALTY_CARD)}` : undefined };
        // One line per side (player report tkcy5pileap30bhk); the round's dice record
        // rides on the attacker's line only, so the dice statistics count it once.
        log(state, null, 'combat', `Round ${pc.round + 1} dice — attacker ${fmt(atkSeg)}`,
          { round: pc.round + 1, region: pc.to, attackerSide: pc.attacker, attacker: { ...aRoll, hits: atk, rolled: atkHits }, defender: { ...dRoll, hits: def, rolled: defHits } });
        log(state, null, 'combat', `Round ${pc.round + 1} dice — defender ${fmt(defSeg)}`);
        for (const k of kills) {
          log(state, null, 'combat', k.line);
          if (k.card) state.log[state.log.length - 1]!.card = k.card;
        }
        // NB the round's cards are NOT cleared here: the 'onslaught' step still
        // needs them AFTER casualties — Onslaught's own post-casualty cost prompt
        // (unpaidCost reads pc.attackerCard/defenderCard) and Great Host's 2:1
        // automatic hit both read the played card. Clearing them here meant both
        // effects silently never fired in a real battle (player report: 'I played
        // Onslaught... It never asked' — twice). They are cleared when the NEXT
        // round begins ('attackerCard') or the battle ends.
        pc.step = 'combatKills'; continue;
      }
      case 'combatKills': {
        // The card's owner picks which figure falls (see applyCombatEliminations).
        const k = pc.pendingKills?.[0];
        if (k) {
          state.pendingChoice = { owner: k.chooser, kind: 'combatKill', data: { card: k.card, options: k.options } };
          return;
        }
        pc.step = 'heroicDeath'; continue;
      }
      case 'heroicDeath': {
        if (pc.heroicDeath) {
          const hd = pc.heroicDeath;
          const f = hd.side === pc.attacker ? atkForce(state, pc) : defForce(state, pc);
          const hits = Math.min(hd.max, hd.side === pc.attacker ? pc.defHits : pc.atkHits);
          const options = heroicDeathCandidates(f);
          if (hits > 0 && options.length) {
            state.pendingChoice = { owner: hd.side, kind: 'heroicDeath', data: { hits, leaders: f.leaders, companions: options.filter((o) => o !== 'leader') } };
            return;
          }
          pc.heroicDeath = undefined;
        }
        pc.step = 'attackerCasualties'; continue;
      }
      case 'attackerCasualties': {
        if (pc.defHits > 0) {
          const boxedAtk = pc.boxed === pc.attacker; // sortie: the attacker's figures are in the box
          const f = atkForce(state, pc);
          // Forced hits land silently; the owner is asked only about the rest (p.30).
          const left = absorbForced(state, f, pc.attacker, pc.defHits);
          if (meaningfulForceCasualty(state, f, pc.attacker, left)) {
            state.pendingChoice = { owner: pc.attacker, kind: 'combatCasualties', data: { region: pc.from, side: pc.attacker, hits: left, next: 'defenderCasualties', boxed: boxedAtk } };
            return;
          }
          finishForceCasualties(state, f, pc.attacker);
        }
        pc.step = 'defenderCasualties'; continue;
      }
      case 'defenderCasualties': {
        if (pc.atkHits > 0) {
          const boxedDef = pc.boxed === pc.defender;
          const f = defForce(state, pc);
          const left = absorbForced(state, f, pc.defender, pc.atkHits);
          if (meaningfulForceCasualty(state, f, pc.defender, left)) {
            state.pendingChoice = { owner: pc.defender, kind: 'combatCasualties', data: { region: pc.to, side: pc.defender, hits: left, next: 'onslaught', boxed: boxedDef } };
            return;
          }
          finishForceCasualties(state, f, pc.defender);
        }
        pc.step = 'onslaught'; continue;
      }
      case 'onslaught': {
        // The deferred Onslaught counter-attack (see resolveCombatCardCost): roll one
        // die per hit inflicted on your own units, each 4+ scoring a hit on the enemy —
        // and let the VICTIM choose how to absorb them, like any other casualties.
        if (pc.onslaughtAttack) {
          const { side: oSide, hits: paid } = pc.onslaughtAttack;
          pc.onslaughtAttack = undefined;
          const dice: number[] = [];
          let oHits = 0;
          withRng(state, 'combatCardDice', (rng) => { for (let i = 0; i < paid; i++) { const r = rng.rollDie(6); dice.push(r); if (r >= 4) oHits++; } });
          const enemy = other(oSide);
          const target = oSide === pc.attacker ? defForce(state, pc) : atkForce(state, pc);
          log(state, null, 'combat', `Onslaught counter-attack: [${dice.join(' ')}] on 4+ → ${oHits} hit${oHits === 1 ? '' : 's'}`);
          noteCardRoll(pc, oSide, 'after', dice, 4, oHits);
          if (oHits > 0) {
            const left = absorbForced(state, target, enemy, oHits);
            if (meaningfulForceCasualty(state, target, enemy, left)) {
              state.pendingChoice = { owner: enemy, kind: 'combatCasualties',
                data: { region: enemy === pc.attacker ? pc.from : pc.to, side: enemy, hits: left, next: 'onslaught', boxed: pc.boxed === enemy } };
              return;
            }
            finishForceCasualties(state, target, enemy);
          }
          continue;
        }
        // "AFTER removing casualties from the Combat roll and Leader re-roll, you may
        // inflict and apply up to four additional hits against your units. Roll one die
        // for each hit you inflicted … and score one hit against the enemy on each
        // result of 4+." Its own step because it is the only card paid after casualties.
        for (const side of [pc.attacker, pc.defender]) {
          if (side === pc.attacker ? pc.atkCardVoid : pc.defCardVoid) continue; // cancelled at the roll: nothing to pay for
          const due = unpaidCost(state, pc, side, 'postCasualty');
          if (!due) continue;
          if (due.range.max <= 0) {
            if (side === pc.attacker) pc.atkCardCost = 0; else pc.defCardCost = 0;
            continue;
          }
          state.pendingChoice = { owner: side, kind: 'combatCardCost',
            data: { card: due.card, kind: due.vc.kind, min: due.range.min, max: due.range.max, postCasualty: true } };
          return;
        }
        // Great Host ("score one automatic hit if, AFTER removing casualties from the
        // Combat roll and Leader re-roll, your Army units are at least twice as many
        // as the enemy Army units"): the comparison uses the post-casualty counts on
        // both sides, and the hit is absorbed like any other (per-casualty choice).
        // greatHostDone latches per round so a casualty prompt's return trip through
        // this step cannot award it twice.
        // We Come to Kill: "AFTER removing casualties from the Combat roll and
        // Leader re-roll, roll an additional attack using only the [surviving]
        // Elite units (max 5)". It was pooled into the round's roll as a
        // simultaneous extra attack — wrong timing AND wrong count (pre-casualty
        // Elites). Latched like Great Host against casualty-prompt re-entry.
        if (!pc.postAtkDone) {
          pc.postAtkDone = true;
          for (const side of [pc.attacker, pc.defender] as const) {
            const card = side === pc.attacker ? pc.attackerCard : pc.defenderCard;
            if (!card || (side === pc.attacker ? pc.atkCardVoid : pc.defCardVoid)) continue;
            const mods = combatModsFor(card, { cost: side === pc.attacker ? pc.atkCardCost : pc.defCardCost }) ?? EMPTY_MODS;
            if (!mods.postCasualtyAttackFrom) continue;
            const own = side === pc.attacker ? atkForce(state, pc) : defForce(state, pc);
            const foe = side === pc.attacker ? defForce(state, pc) : atkForce(state, pc);
            const foeSide = side === pc.attacker ? pc.defender : pc.attacker;
            if (forceUnitCount(foe) === 0 || forceUnitCount(own) === 0) continue;
            let elites = 0;
            for (const n of Object.keys(own.units) as Nation[]) elites += own.units[n]!.elite;
            const dice = Math.min(5, elites);
            if (dice <= 0) continue;
            // The card prints its own odds ("score one hit for each result of 5+"),
            // so a siege or a City/Fortification does NOT push it to 6+ (Almanac
            // p.45: "Hits are scored only on 5 or more") — unlike Charge / Sudden
            // Strike, which roll at the normal odds (player report pdr0p7utegolu4dw).
            const target = 5;
            const faces: number[] = [];
            const hits = withRng(state, 'combatCardDice', (rng) => { let h = 0; for (let i = 0; i < dice; i++) { const d = rng.rollDie(6); faces.push(d); if (d >= target) h++; } return h; });
            log(state, null, 'combat', `${side === 'fp' ? 'Free Peoples' : 'Shadow'} additional attack (after casualties): [${faces.join(' ')}] on ${target}+ → ${hits} hit${hits === 1 ? '' : 's'}`);
            noteCardRoll(pc, side, 'after', faces, target, hits);
            if (hits > 0) {
              const left = absorbForced(state, foe, foeSide, hits);
              if (meaningfulForceCasualty(state, foe, foeSide, left)) {
                state.pendingChoice = { owner: foeSide, kind: 'combatCasualties',
                  data: { region: foeSide === pc.attacker ? pc.from : pc.to, side: foeSide, hits: left, next: 'onslaught', boxed: pc.boxed === foeSide } };
                return;
              }
              finishForceCasualties(state, foe, foeSide);
            }
          }
        }
        if (!pc.greatHostDone) {
          pc.greatHostDone = true;
          for (const side of [pc.attacker, pc.defender] as const) {
            const card = side === pc.attacker ? pc.attackerCard : pc.defenderCard;
            if (!card || (side === pc.attacker ? pc.atkCardVoid : pc.defCardVoid)) continue;
            const ctx = { ownCharacters: (side === pc.attacker ? atkForce(state, pc) : defForce(state, pc)).characters, cost: side === pc.attacker ? pc.atkCardCost : pc.defCardCost };
            const mods = combatModsFor(card, ctx) ?? EMPTY_MODS;
            if (!(mods.bonusHitsIfOutnumber ?? 0)) continue;
            const own = side === pc.attacker ? atkForce(state, pc) : defForce(state, pc);
            const foe = side === pc.attacker ? defForce(state, pc) : atkForce(state, pc);
            const foeSide = side === pc.attacker ? pc.defender : pc.attacker;
            if (forceUnitCount(foe) === 0) continue;
            if (forceUnitCount(own) >= 2 * Math.max(1, forceUnitCount(foe))) {
              log(state, null, 'combat', `Great Host: outnumbering 2:1 after casualties — one automatic hit`);
              noteCardRoll(pc, side, 'after', [], 0, mods.bonusHitsIfOutnumber!);
              const left = absorbForced(state, foe, foeSide, mods.bonusHitsIfOutnumber!);
              if (meaningfulForceCasualty(state, foe, foeSide, left)) {
                const boxedFoe = pc.boxed === foeSide;
                state.pendingChoice = { owner: foeSide, kind: 'combatCasualties',
                  data: { region: foeSide === pc.attacker ? pc.from : pc.to, side: foeSide, hits: left, next: 'onslaught', boxed: boxedFoe } };
                return;
              }
              finishForceCasualties(state, foe, foeSide);
            }
          }
        }
        pc.step = pc.siege ? 'siegeAdvance' : 'continueDecision'; continue;
      }
      case 'siegeWithdraw': {
        // The defender chooses: withdraw into the Stronghold (siege box) or fight in the open.
        state.pendingChoice = { owner: pc.defender, kind: 'siegeWithdraw' };
        return;
      }
      case 'siegeAdvance': {
        // A siege round resolved: capture if the garrison is gone, else count down
        // the assault's rounds (the attacker can't be made to continue past them).
        if (forceUnitCount(defForce(state, pc)) === 0) { finishCombat(state, true); return; }
        pc.siegeRoundsLeft = (pc.siegeRoundsLeft ?? 1) - 1;
        if (pc.siegeRoundsLeft > 0 && atkCount(state, pc) > 0) { pc.round += 1; pc.step = 'attackerCard'; continue; }
        // Out of rounds: the attacker MAY extend the assault one more round by
        // reducing one of his Elite units to a Regular (rulebook p.32) — a real
        // choice, not an auto-decline (player report).
        if (attackerHasElite(state, pc)) { state.pendingChoice = { owner: pc.attacker, kind: 'siegeExtend' }; return; }
        finishCombat(state, false); return; // the siege holds; attacker remains besieging
      }
      case 'continueDecision': {
        if (defCount(state, pc) === 0 || atkCount(state, pc) === 0) { finishCombat(state, true); return; }
        // Corsairs of Umbar: the attacker "cannot cease the attack" — press on.
        if (pc.noCease) { pc.step = 'retreatDecision'; continue; }
        state.pendingChoice = { owner: pc.attacker, kind: 'combatContinue' };
        return;
      }
      case 'retreatDecision': {
        // "Retreat or stand?" is only a question with somewhere to go: with no free region
        // to retreat into the Army stands, and its owner is not kept waiting — online, the
        // whole game used to wait for him to log on (player report 82pv41soao2luug6).
        if (!canRetreat(state)) {
          log(state, null, 'combat', `${sideDoes(pc.defender, 'stand')} — there is no free region to retreat into`);
          pc.round += 1; pc.step = 'attackerCard'; continue;
        }
        state.pendingChoice = { owner: pc.defender, kind: 'combatRetreat' };
        return;
      }
    }
  }
}

// --- resolvers for the combat PendingChoices (called from the adapter) ----
export function resolveCasualties(state: GameState, plan: 'regularsFirst' | 'elitesFirst'): void {
  const d = state.pendingChoice!.data as { region: RegionId; side: Side; hits: number; next: PendingCombat['step']; boxed?: boolean };
  const box = state.regions[d.region]!.siegeBox;
  applyForceCasualties(state, d.boxed && box ? box : state.regions[d.region]!, d.side, d.hits, plan);
  state.pendingCombat!.step = d.next;
  state.pendingChoice = null;
}
/** Whether the assaulting army still has an Elite unit to reduce (the currency for
 *  extending an assault past its rounds — rulebook p.32). */
function attackerHasElite(state: GameState, pc: PendingCombat): boolean {
  if (unitCount(state, pc.from) === 0) return false;
  return Object.values(state.regions[pc.from]!.units).some((u) => (u?.elite ?? 0) > 0);
}
/** Resolve the attacker's press-the-assault choice: reduce one Elite to a Regular to
 *  fight one more siege round (rulebook p.32), or stop (the siege holds). */
export function resolveSiegeExtend(state: GameState, extend: boolean): void {
  const pc = state.pendingCombat!;
  state.pendingChoice = null;
  if (!extend) { finishCombat(state, false); return; }
  const r = state.regions[pc.from]!;
  const n = (Object.keys(r.units) as Nation[]).find((k) => (r.units[k]?.elite ?? 0) > 0);
  if (!n) { finishCombat(state, false); return; } // no Elite left to spend (shouldn't happen — gated on offer)
  reduceElite(state, r, n, pc.attacker); // Elite figure back to the pool (Shadow) / gone (FP), Regular taken from it
  // "…presses the assault by reducing an Isengard Elite to a Regular" (player report 6x430w036961105u).
  log(state, null, 'combat', `${sideDoes(pc.attacker, 'press')} the assault by reducing ${unitAdjective(n).replace(/^A/, 'a')} Elite to a Regular`);
  pc.siegeRoundsLeft = 1;
  pc.round += 1;
  pc.step = 'attackerCard'; // advance() re-drives the battle sub-machine
}
/** How many finished battles the state keeps for the outcome popup to work through. */
const RECENT_BATTLES = 4;
/** A battle has finished: it becomes lastBattle, and joins the few kept for the popup. */
function recordBattle(state: GameState, b: Omit<BattleRecord, 'seq'>): void {
  const rec: BattleRecord = { seq: (state.lastBattle?.seq ?? 0) + 1, ...b };
  state.lastBattle = rec;
  state.recentBattles = [...(state.recentBattles ?? []), rec].slice(-RECENT_BATTLES);
}
/** Record a Combat card's extra attack (or Great Host's automatic hit) for the battle
 *  modal and popup to draw as dice — the card is the side's card this round. */
function noteCardRoll(pc: PendingCombat, side: Side, when: CardRoll['when'], dice: number[], target: number, hits: number): void {
  const card = (side === pc.attacker ? pc.attackerCard : pc.defenderCard) ?? '';
  (pc.cardRolls ??= []).push({ side, card, when, round: pc.round, dice, target, hits });
}

/** Resolve a variable-size combat card's cost: charge it, and for Onslaught roll the
 *  counter-attack it buys (one die per self-inflicted hit, a hit on 4+) and apply those
 *  hits to the enemy. The casualty allocation for BOTH sides of this exchange is
 *  auto-resolved Regulars-first — a documented deviation, matching the other
 *  card-driven eliminations. */
export function resolveCombatCardCost(state: GameState, amount: number): void {
  const pc = state.pendingCombat!;
  const d = state.pendingChoice!.data as { card: string; kind: VariableCost['kind']; min: number; max: number; postCasualty?: boolean };
  const side = state.pendingChoice!.owner;
  state.pendingChoice = null;
  const paid = Math.max(d.min, Math.min(d.max, Math.floor(amount)));
  if (side === pc.attacker) pc.atkCardCost = paid; else pc.defCardCost = paid;
  const vc = variableCostFor(d.card)!;
  payCardCost(state, pc, side, vc, paid);

  // Onslaught's counter-attack is DEFERRED to the 'onslaught' step: paying for it may
  // have opened a casualty prompt of its own (above), and the roll must not happen
  // while that prompt is open.
  if (d.postCasualty && paid > 0) pc.onslaughtAttack = { side, hits: paid };
  // Re-enter the same step so the OTHER side's cost (if any) is asked before moving on.
}

/** Resolve the defender's siege-withdraw choice: retreat into the Stronghold (the
 *  region becomes besieged, no battle this action) or stand and fight a field battle. */
export function resolveSiegeWithdraw(state: GameState, withdraw: boolean): void {
  const pc = state.pendingCombat!;
  state.pendingChoice = null;
  if (withdraw) {
    const r = state.regions[pc.to]!;
    // RAW p.31: the defenders go into the Stronghold Box, and "the region around the
    // Stronghold is left open to the enemy, WHO MAY immediately advance into the
    // region. IF the attacking Army chooses to advance, the Stronghold is now
    // considered under siege and the battle is over." So the advance — and with it
    // whether a siege exists at all — is the attacker's call, not automatic.
    // Only the DEFENDER's figures withdraw. The other side's Characters standing in
    // the region (Companions passing through a Shadow Stronghold's region) are not part
    // of that Army and stay outside, with the attackers (player report 362s69475d0h3835).
    const defSide = pc.attacker === 'fp' ? 'shadow' : 'fp';
    const inside = r.characters.filter((c) => characterSide(c) === defSide);
    r.siegeBox = { units: r.units, leaders: r.leaders, nazgul: r.nazgul, characters: inside };
    r.units = {}; r.leaders = 0; r.nazgul = 0; r.characters = r.characters.filter((c) => !inside.includes(c));
    // NB the 5-unit garrison cap is NOT applied yet: it bites when a Stronghold "comes
    // under siege", and no siege exists until the besieger actually advances.
    // Corsairs of Umbar has already landed the Army (mustAdvance): it is committed, so
    // there is no "advance, and with whom?" to ask — it besieges with the whole landing
    // (player report i2jq0rnb9zy3giqv: the troop picker came up after the attack began).
    if (pc.mustAdvance) { resolveBesiegerAdvance(state, true); return; }
    state.pendingChoice = { owner: pc.attacker, kind: 'besiegerAdvance' };
    return;
  }
  // Fight in the open THIS round. The latch is per-round, so p.31 offers the choice
  // again at the start of the next one.
  pc.siegeWithdrawAsked = pc.round;
  pc.step = 'attackerCard';
}

/** Resolve the attacker's "advance into the vacated region?" call after a defender has
 *  retreated into the Stronghold (p.31). Advancing establishes the siege and ends the
 *  battle; declining leaves nobody besieging, so per p.32 ("if no Army units are left
 *  behind, the Stronghold is no longer under siege") the garrison simply comes back out
 *  and the battle ends with the ground unchanged. */
export function resolveBesiegerAdvance(state: GameState, advance: boolean, move?: MoveSelection): void {
  const pc = state.pendingCombat!;
  const r = state.regions[pc.to]!;
  state.pendingChoice = null;
  if (!advance) {
    // No besieger, no siege: the garrison returns to the open field it just left.
    if (r.siegeBox) mergeForceInto(state, pc.to, r.siegeBox);
    delete r.siegeBox; r.besieged = false;
    log(state, null, 'combat', `${sideDoes(pc.defender, 'fall')} back into ${REGIONS[pc.to]!.name ?? pc.to}, but ${sideLabel(pc.attacker)} ${pc.attacker === 'fp' ? 'do' : 'does'} not advance — no siege`);
    if (pc.rearguard) restoreRearguard(state, pc.from, pc.rearguard);
    recordBattle(state, {
      from: pc.from, to: pc.to, attacker: pc.attacker, rounds: pc.round,
      atkLosses: Math.max(0, (pc.atkUnits0 ?? 0) - unitCount(state, pc.from)),
      defLosses: Math.max(0, (pc.defUnits0 ?? 0) - unitCount(state, pc.to)), captured: false, siege: false,
      outcome: `${sideDoes(pc.attacker, 'decline')} to besiege ${REGIONS[pc.to]!.name ?? pc.to}`,
    });
    const opp0 = other(pc.attacker);
    state.currentPlayer = state.dice[opp0].length > 0 ? opp0 : pc.attacker;
    state.pendingCombat = null;
    return;
  }
  {
    // NOW it comes under siege, and the garrison is capped at 5 units (p.31). The excess
    // is the OWNER's to pick — p.26: "the excess units must be removed from the game by
    // the controlling player" — so nothing is trimmed here: the adapter's end-of-action
    // sweep raises the boxed removeExcess prompt. This used to drop Regulars silently
    // (player report 1a734v6p0b484w16: "I wasn't prompted how to disband").
    // The besieger occupies the open field (NO capture — the boxed garrison holds the
    // Settlement). "All or part" of the Army, like every advance (report 405e1k232p3h3j4m).
    if (move) advanceSelected(state, pc.attacker, pc.from, pc.to, move, pc.rearguard ?? null, { capture: false, verb: 'advance', lift: false });
    else moveStack(state, pc.from, pc.to, pc.attacker, false);
    r.besieged = true;
    log(state, null, 'combat', `${sideDoes(pc.defender, 'withdraw')} into the siege at ${pc.to}; ${sideDoes(pc.attacker, 'besiege')}`);
    // The rearguard rejoins `from`; record the siege as established; resume the turn.
    settleAdvanceOrigin(state, pc.from, pc.rearguard);
    // `pc.round` is 0-based and counts the rounds ALREADY fought, so it is exactly the
    // round count for a mid-battle withdrawal (0 when they fall back before fighting).
    // Both sides can have real losses by then, so neither total is hard-coded any more.
    recordBattle(state, {
      from: pc.from, to: pc.to, attacker: pc.attacker, rounds: pc.round,
      atkLosses: Math.max(0, (pc.atkUnits0 ?? 0) - unitCount(state, pc.to)), // the besieger has just moved from -> to
      defLosses: Math.max(0, (pc.defUnits0 ?? 0) - (r.siegeBox ? forceUnitCount(r.siegeBox) : 0)), captured: false, siege: true,
      outcome: `${sideDoes(pc.defender, 'withdraw')} into the siege at ${REGIONS[pc.to]!.name ?? pc.to}`
        + (pc.round > 0 ? ` after ${pc.round} round${pc.round === 1 ? '' : 's'}` : ''),
    });
    const opp = other(pc.attacker);
    state.currentPlayer = state.dice[opp].length > 0 ? opp : pc.attacker;
    state.pendingCombat = null;
  }
}
export function resolveContinue(state: GameState, cont: boolean): void {
  state.pendingChoice = null;
  if (cont) state.pendingCombat!.step = 'retreatDecision';
  else finishCombat(state, false); // attacker ceases; stays in place
}
export function resolveRetreat(state: GameState, retreat: boolean): void {
  const pc = state.pendingCombat!;
  state.pendingChoice = null;
  if (retreat) {
    const dests = retreatOptions(state, pc);
    // The defender clicks the destination even when there is only one, like every
    // other map pick (player report 364t5b2j0o3h3h16).
    if (dests.length > 0) { state.pendingChoice = { owner: pc.defender, kind: 'retreatTo' }; return; } // defender picks where
    // none available -> stand
  }
  // Next round re-opens combat-card play (cards are per-round now).
  pc.round += 1; pc.step = 'attackerCard';
}

/** Resolve the defender's chosen retreat destination ('retreatTo' choice). */
export function resolveRetreatTo(state: GameState, region: RegionId): void {
  const pc = state.pendingCombat!;
  state.pendingChoice = null;
  const dests = retreatOptions(state, pc);
  const dest = dests.includes(region) ? region : dests[0];
  if (dest) { noteWithdrawal(state, pc, pc.defender); pc.defRetreatTo = dest; moveStack(state, pc.to, dest, pc.defender, true, true); finishCombat(state, true); return; }
  pc.round += 1; pc.step = 'attackerCard'; // shouldn't happen; stand as a fallback
}

/** Book an Army out of the battle ALIVE (a retreat, or a Scouts pre-combat
 *  withdrawal) so finishCombat's end-of-battle tally counts casualties rather than
 *  everyone who marched away. Call it BEFORE the stack moves — it reads the force
 *  that is about to leave. */
function noteWithdrawal(state: GameState, pc: PendingCombat, who: Side): void {
  const n = who === pc.attacker ? atkCount(state, pc) : defCount(state, pc);
  if (who === pc.attacker) pc.atkWithdrew = (pc.atkWithdrew ?? 0) + n;
  else pc.defWithdrew = (pc.defWithdrew ?? 0) + n;
}

/** Free regions the defender may retreat into (for the 'retreatTo' choice). A
 *  retreat never runs INTO the attack (p.31): the region the attackers came from is
 *  excluded explicitly. In practice the attacking Army stays there for the battle's
 *  duration, so `freeRegion` already rules it out — but a player reported a
 *  retreat onto the attack's origin, and the guarantee should not rest on the
 *  attacker happening to still have units on the square. */
function retreatOptions(state: GameState, pc: PendingCombat): RegionId[] {
  return freeAdjacentRegions(state, pc.to, pc.defender).filter((r) => r !== pc.from);
}

/** Why a region is not on the retreat list — the map's answer to a click on a region
 *  that is not highlighted while a retreat destination is being picked (player report
 *  6z172r5s4x731j62). Mirrors retreatOptions / preCombatRetreatDestinations rule by
 *  rule; null when the region IS a destination (or no retreat is being picked). Reads
 *  only public board state, so it runs on the redacted view too. */
export function retreatBlockReason(state: GameState, region: RegionId): string | null {
  const pc = state.pendingCombat;
  const kind = state.pendingChoice?.kind;
  if (!pc || (kind !== 'retreatTo' && kind !== 'preCombatRetreat')) return null;
  const origin = kind === 'preCombatRetreat' ? pc.preCombatRetreatFrom : pc.to;
  const side = kind === 'preCombatRetreat' ? (origin ? armySide(state, origin) : null) : pc.defender;
  if (!origin || !side) return null;
  const name = (r: RegionId) => REGIONS[r]!.name ?? r;
  if (region === origin) return `Your Army is retreating out of ${name(origin)} — click one of the highlighted neighbouring regions.`;
  if (!REGIONS[origin]!.adjacency.includes(region)) return `A retreat moves one region — into a free region next to ${name(origin)} (p.31).`;
  if (kind === 'retreatTo' && region === pc.from) return `The attack came from ${name(region)} — a retreat never moves into the attackers (p.31).`;
  if (!freeForMovement(state, region, side)) return `There is an enemy Army in ${name(region)} — a retreat needs a free region (p.31).`;
  const ctrl = settlementController(state, region);
  if (ctrl && ctrl !== side) return `${name(region)} is a Settlement controlled by the enemy — a retreat can't enter it, even when it is empty (p.31).`;
  if (side === 'shadow' && shadowBarredFromRegion(state, region)) return `${shadowBarringCard(state, region)} wards ${name(region)} — a Shadow Army can't retreat into it either.`;
  return null;
}

/** Free regions the defender may retreat into (for the 'retreatTo' choice). */
export const retreatDestinations = (state: GameState): RegionId[] => {
  const pc = state.pendingCombat;
  return pc ? retreatOptions(state, pc) : [];
};
/** `capture`: a retreat that ENTERS an undefended enemy Settlement captures it
 *  (p.32: "captured when an enemy Army enters" — any movement counts; player
 *  report: a Shadow army retreated into Pelargir without taking it). The one
 *  NON-capturing use is siege entry, where the boxed garrison still holds. */
function moveStack(state: GameState, from: RegionId, to: RegionId, side: Side, capture = true, retreat = false): void {
  const src = state.regions[from]!, dst = state.regions[to]!;
  // Only `side`'s Nations travel — enemy units illegally sharing the region (a
  // corrupted state) must not be carried along by a retreat or advance.
  for (const n of Object.keys(src.units) as Nation[]) {
    if (sideOfNation(n) !== side) continue;
    const u = src.units[n]!; const d = dst.units[n] ?? { regular: 0, elite: 0 };
    d.regular += u.regular; d.elite += u.elite; dst.units[n] = d;
    delete src.units[n];
  }
  // Only the moving side's Characters travel; an enemy Character stranded in the
  // region stays behind (it never belonged to this Army). Saruman never leaves Orthanc
  // (character card). On a RETREAT there is a further rule — p.31, Special Exceptions:
  // "If the retreating Army contains a Character of Level 0, that Character is left
  // behind in the region." Level 0 is Saruman and Gollum, so this subsumes the Saruman
  // case on retreats and states the actual rule rather than one figure's name.
  const movingChars = src.characters.filter((c) =>
    characterSide(c) === side && c !== 'saruman' && !(retreat && levelOf(c) === 0));
  moveOwnLeaders(side, src, dst); dst.characters.push(...movingChars);
  src.characters = src.characters.filter((c) => !movingChars.includes(c));
  if (capture) captureIfEnemySettlement(state, to, side);
}

export const canRetreat = (state: GameState): boolean => retreatRegion(state, state.pendingCombat!) !== null;

/** The White Rider choice is offered only when Gandalf the White is in the FP Army and
 *  the Shadow has Nazgûl Leadership worth negating. */
export function whiteRiderApplicable(state: GameState, pc: PendingCombat): boolean {
  const { fp, sh } = battleForces(state, pc);
  if (!fp.characters.includes('gandalf-white')) return false;
  return nazgulLeadership(sh) > 0;
}

/** "Nazgûl Leadership": one per Nazgûl figure plus the Witch-king's two — NOT the
 *  Mouth of Sauron's or Saruman's. Cards gated on it (Foul Stench, Cruel as Death,
 *  Dread and Despair, They Are Terrible) read this, and The White Rider negates all
 *  of it for the battle: the Almanac (Gandalf the White) says the Shadow "cannot play
 *  any card that requires Nazgûl Leadership when this ability is in use". Cards that
 *  ask only for the PRESENCE of Nazgûl (Black Breath, Words of Power) do not. */
export function nazgulLeadership(sh: Force, whiteRiderForfeit = false): number {
  if (whiteRiderForfeit) return 0;
  return sh.nazgul + (sh.characters.includes('witch-king') ? 2 : 0);
}
/** Who Heroic Death can sacrifice from this Force: 'leader' (any Free Peoples
 *  Leader — FAQ: "must be a Free Peoples Leader") and each Companion in it. */
export function heroicDeathCandidates(f: Force): Array<'leader' | string> {
  const out: Array<'leader' | string> = f.leaders > 0 ? ['leader'] : [];
  for (const c of f.characters) if (COMPANION_IDS.has(c)) out.push(c);
  return out;
}
/** The Force whose owner is answering the pending Heroic Death prompt (for the AI). */
export function heroicDeathForce(state: GameState): Force | null {
  const pc = state.pendingCombat;
  if (!pc?.heroicDeath) return null;
  return pc.heroicDeath.side === pc.attacker ? atkForce(state, pc) : defForce(state, pc);
}
/** Resolve Heroic Death: eliminate the chosen Leader/Companion and cancel hits — one
 *  for a Leader, up to the Companion's Level for a Companion (always the most it can,
 *  since cancelling fewer can never help its owner) — or decline (`sacrifice` omitted). */
export function resolveHeroicDeath(state: GameState, sacrifice: 'leader' | string | undefined): void {
  const pc = state.pendingCombat!;
  const hd = pc.heroicDeath!;
  const f = hd.side === pc.attacker ? atkForce(state, pc) : defForce(state, pc);
  const hitsOn = hd.side === pc.attacker ? pc.defHits : pc.atkHits;
  const max = Math.min(hd.max, hitsOn);
  if (sacrifice !== undefined && !heroicDeathCandidates(f).includes(sacrifice)) throw new Error('Heroic Death: that figure is not in the battle');
  let cancel = 0;
  if (sacrifice === 'leader') {
    f.leaders -= 1;
    cancel = Math.min(1, max);
    log(state, null, 'combat', `Heroic Death: a Free Peoples Leader falls to cancel ${cancel} hit${cancel === 1 ? '' : 's'}`);
  } else if (sacrifice) {
    f.characters.splice(f.characters.indexOf(sacrifice), 1);
    if (!state.characters.eliminated.includes(sacrifice)) state.characters.eliminated.push(sacrifice);
    delete state.characters.inPlay[sacrifice];
    cancel = Math.min(levelOf(sacrifice), max);
    log(state, null, 'combat', `Heroic Death: ${characterDef(sacrifice)?.name ?? sacrifice} falls to cancel ${cancel} hit${cancel === 1 ? '' : 's'}`);
  } else {
    log(state, null, 'combat', `Heroic Death: the Free Peoples sacrifice no one`);
  }
  if (hd.side === pc.attacker) pc.defHits -= cancel; else pc.atkHits -= cancel;
  pc.heroicDeath = undefined;
  pc.step = 'attackerCasualties';
  state.pendingChoice = null;
}

/** The side that played Words of Power this round (always the Shadow), or null. */
/** Which of this round's Combat cards are cancelled by the other (Daring Defiance,
 *  Swarm of Bats). Cancels resolve in initiative order (lower first; tie -> defender): a
 *  cancel removes the opponent's card only if it resolves first — the attacker needs
 *  strictly lower initiative, the defender wins ties — and a card cancelled first
 *  cancels nothing. Daring Defiance cancels only by forfeiting "the Leadership of all the
 *  Companions participating in the battle"; once The White Rider has forfeited
 *  Gandalf's that is impossible and no part of it takes effect (Almanac). */
export function combatCardCancellations(pc: PendingCombat): { atk: boolean; def: boolean; fpDefiance: boolean; defianceVoid: boolean } {
  const fpCardNow = pc.attacker === 'fp' ? pc.attackerCard : pc.defenderCard;
  const fpDefiance = !!fpCardNow && EVENT_BY_ID[fpCardNow]?.combat?.title === 'Daring Defiance';
  const defianceVoid = fpDefiance && !!pc.whiteRiderForfeit;
  const cancels = (card: string | null | undefined, side: Side): boolean =>
    !!card && !(defianceVoid && side === 'fp') && !!combatModsFor(card)?.cancelEnemyCard;
  const aIni = pc.attackerCard ? cardInitiative(pc.attackerCard) : 99;
  const dIni = pc.defenderCard ? cardInitiative(pc.defenderCard) : 99;
  const def = cancels(pc.attackerCard, pc.attacker) && !!pc.defenderCard && aIni < dIni;
  const atk = !def && cancels(pc.defenderCard, pc.defender) && !!pc.attackerCard && dIni <= aIni;
  return { atk, def, fpDefiance, defianceVoid };
}
const cancelledThisRound = (pc: PendingCombat, side: Side): boolean => {
  const cx = combatCardCancellations(pc);
  return side === pc.attacker ? cx.atk : cx.def;
};

function wordsOfPowerSide(pc: PendingCombat): Side | null {
  for (const side of [pc.attacker, pc.defender]) {
    const card = side === pc.attacker ? pc.attackerCard : pc.defenderCard;
    if (card && EVENT_BY_ID[card]?.combat?.title === 'Words of Power') return side;
  }
  return null;
}

/** The Companions Words of Power may name: those in the card owner's enemy force. */
export function wordsOfPowerCandidates(state: GameState, pc: PendingCombat, owner: Side): string[] {
  const foe = owner === pc.attacker ? defForce(state, pc) : atkForce(state, pc);
  return foe.characters.filter((c) => COMPANION_SET.has(c));
}

/** Words of Power: the Companion the ENEMY's card cancelled this round, if he is in
 *  `own` (only the Free Peoples have Companions). */
function silencedCompanion(own: Force, side: Side, enemyMods: CombatMods): string | null {
  const t = enemyMods.cancelCompanion;
  return side === 'fp' && typeof t === 'string' && own.characters.includes(t) ? t : null;
}

/** Resolve the Words of Power "choose a Companion" prompt (combat resumes via advance). */
export function resolveWordsOfPower(state: GameState, companion: string): void {
  const pc = state.pendingCombat!;
  const d = state.pendingChoice!.data as { companions: string[] };
  if (!d.companions.includes(companion)) throw new Error(`Words of Power cannot name ${companion}`);
  pc.wordsOfPowerTarget = companion;
  state.pendingChoice = null;
  logWordsOfPower(state, companion);
}
const logWordsOfPower = (state: GameState, companion: string): void =>
  log(state, null, 'combat', `Words of Power names ${characterDef(companion)?.name ?? companion}: his Leadership and special abilities are cancelled this Combat round`);

/** Resolve the White Rider battle-start choice (combat resumes via advance). */
export function resolveWhiteRider(state: GameState, forfeit: boolean): void {
  state.pendingCombat!.whiteRiderForfeit = forfeit;
  // Logged, so the battle record says why the Nazgûl lost their Leadership (player
  // report 542d4c6j3o1z5o3n).
  if (forfeit) log(state, null, 'combat', 'Gandalf the White rides forth as the White Rider', { side: 'fp' });
  state.pendingChoice = null;
}

// Companion ids (separated Companions can be "in the battle"); Hobbits among them.
const COMPANION_IDS = new Set(['gandalf-grey', 'strider', 'boromir', 'legolas', 'gimli', 'meriadoc', 'peregrin', 'aragorn', 'gandalf-white']);
const HOBBIT_IDS = new Set(['meriadoc', 'peregrin']);
// "Captain of the West": +1 Combat Strength to a FP Army these Companions are in.
const CAPTAINS = new Set(['gandalf-grey', 'strider', 'boromir', 'legolas', 'gimli', 'aragorn']);

/** Which FORCE in the battle is the Free Peoples' and which the Shadow's. Forces,
 *  NOT regions: in a siege assault or a sortie one side's figures stand in the siege
 *  box while the region holds the other side — and `from === to`, so both "sides"
 *  resolved to the SAME region and every check ran against the wrong army. The
 *  besieged garrison's Elites, Companions and Leaders were invisible, so their
 *  "Play if…" cards were silently never offered (player report: defending a stormed
 *  Minas Morgul with an Elite in the box, 'We Come to Kill' was never asked for). */
function battleForces(state: GameState, pc: PendingCombat): { fp: Force; sh: Force } {
  const atk = atkForce(state, pc), def = defForce(state, pc);
  return pc.attacker === 'fp' ? { fp: atk, sh: def } : { fp: def, sh: atk };
}

/** Is a Combat card's precondition (the boldface "Play if…" line) met by the
 *  current battle? Covers the patterns the modelled cards use; an unrecognized
 *  precondition returns true (we can't prove it unmet — conservative). */
function combatPrecondMet(state: GameState, pc: PendingCombat, cardId: string): boolean {
  const pre = EVENT_BY_ID[cardId]?.combat?.precondition;
  if (!pre) return true;
  const { fp, sh } = battleForces(state, pc);
  const fpChars = fp.characters;
  const companionInBattle = fpChars.some((c) => COMPANION_IDS.has(c));
  const fpElite = Object.entries(fp.units).some(([n, u]) => sideOfNation(n as Nation) === 'fp' && u!.elite > 0);
  const shElite = Object.entries(sh.units).some(([n, u]) => sideOfNation(n as Nation) === 'shadow' && u!.elite > 0);
  const nazgulLead = nazgulLeadership(sh, pc.whiteRiderForfeit);
  const defNation = REGIONS[pc.to]!.nation;
  const has = (s: string) => pre.includes(s);

  if (has('Nazgûl is in the battle')) return sh.nazgul > 0 || sh.characters.includes('witch-king');
  if (has('same region as the Fellowship')) return pc.to === fellowshipRegion(state); // never on the Mordor Track
  if (has('Leader or a Companion')) return fp.leaders > 0 || companionInBattle;
  if (has('a Companion is in the battle')) return companionInBattle;
  if (has('Free Peoples Elite')) return fpElite;
  if (has('Shadow Elite')) return shElite;
  if (has('Southrons & Easterlings Elite')) return (sh.units.southrons?.elite ?? 0) > 0;
  if (has('Isengard Army unit')) return !!sh.units.isengard && REGIONS[pc.to]!.settlement === 'Stronghold';
  if (has('Leadership is 2')) return nazgulLead >= 2;
  if (has('Leadership is 1')) return nazgulLead >= 1;
  if (has('Rohan region, Fangorn or Orthanc')) return defNation === 'rohan' || pc.to === 'fangorn' || pc.to === 'orthanc';
  if (has('inside the borders of a Free Peoples Nation')) return !!defNation && sideOfNation(defNation) === 'fp';
  if (has('within two regions of Moria')) return withinRegions(pc.to, 'moria', 2);
  if (has('Strider/Aragorn')) return fpChars.includes('strider') || fpChars.includes('aragorn');
  if (has('Gandalf is in the battle')) return fpChars.includes('gandalf-grey') || fpChars.includes('gandalf-white');
  if (has('Hobbit')) return fpChars.some((c) => HOBBIT_IDS.has(c));
  // "Field battle" is RAW's term for any battle that is not a SIEGE battle (p.31 calls
  // the Stronghold's stand-and-fight option exactly that), so this keys on pc.siege —
  // not pc.fortified, which now only marks the City/Fortification to-hit penalty.
  if (has('defending in a field battle')) return pc.defender === 'fp' && !pc.siege;
  return true;
}

/** Hand cards a side could play as a combat card now: a modelled combat effect
 *  AND a satisfied precondition (rules-spec §7). */
const isCompanion = (id: string): boolean => !!(COMPANIONS[id] || UPGRADES[id]);
export function playableCombatCards(state: GameState, side: Side): string[] {
  const pc = state.pendingCombat;
  // Denethor's Folly: the FP may not use Combat cards for a battle in Minas Tirith.
  if (side === 'fp' && pc && fpCombatCardsBarredAt(state, pc.to)) return [];
  // Grond / The Fighting Uruk-hai: no FP Combat card in the first siege round unless
  // a Companion is in the besieged Stronghold. The garrison's Companions live in the
  // siege BOX (the region itself holds the besieger), so ask defForce — reading the
  // region made the exemption unreachable, locking the FP out even with a Companion.
  if (side === 'fp' && pc?.fpCardLock && pc.round === 0
    && !defForce(state, pc).characters.some(isCompanion)) return [];
  const fromHand = state.cards[side].hand.filter((id) => hasCombatEffect(id) && (!pc || combatPrecondMet(state, pc, id)));
  // Balrog of Moria on the table: "Or, you may discard 'Balrog of Moria' to use its
  // Combat card effect as if you were playing the card from your hand" (Card Text
  // Reference; player report 221x631w3b3i4b1j).
  const fromTable = TABLE_COMBAT_CARDS.filter((id) => state.cards[side].table.includes(id) && hasCombatEffect(id) && (!pc || combatPrecondMet(state, pc, id)));
  return [...fromHand, ...fromTable];
}
/** On-table cards whose text lets their owner discard them for their Combat effect. */
const TABLE_COMBAT_CARDS = ['sh-char-17'];
const hasPlayableCombatCard = (state: GameState, side: Side): boolean => playableCombatCards(state, side).length > 0;
/** Ask `side` for a Combat card this round? When it holds one it can play; and every round
 *  when that player chose to be asked anyway (⚙ Settings → state.prefs), as at the table,
 *  where cards are chosen secretly and nobody can tell "none" from "none playable" (p.29). */
const asksCombatCard = (state: GameState, side: Side): boolean =>
  followOptions.askEveryCombatCard || !!state.prefs?.alwaysAskCombatCard?.[side] || hasPlayableCombatCard(state, side);

/** Resolve the 'combatCard' PendingChoice: record the chosen card (or none) for
 *  the side whose step it is, discard it, and advance to the next card/round. */
export function resolvePlayCombatCard(state: GameState, cardId: string | null): void {
  const pc = state.pendingCombat!;
  const owner = pc.step === 'attackerCard' ? pc.attacker : pc.defender;
  if (cardId) {
    // From the hand — or, for Balrog of Moria, discarded from the table.
    const hand = state.cards[owner].hand.includes(cardId) ? state.cards[owner].hand : state.cards[owner].table;
    const i = hand.indexOf(cardId);
    if (i >= 0) {
      hand.splice(i, 1);
      const deck = EVENT_BY_ID[cardId]!.deck === 'Character' ? 'character' : 'strategy';
      state.cards[owner].discard[deck].push(cardId);
    }
    if (pc.step === 'attackerCard') pc.attackerCard = cardId; else pc.defenderCard = cardId;
    // No private "you play combat card X" line: the card is revealed and logged
    // (hoverable) at the start of the round, so the private line only repeated it
    // (player report 736b255m3c6m5m58).
  }
  // -> 'cardCost', NOT straight to 'beginRound': a variable-size card (Relentless
  // Assault, Dread and Despair) is sized by its owner in the cardCost step, and
  // jumping past it meant the card was played, discarded, and did NOTHING. The
  // step was only ever reached through the 'defenderCard' fall-through, i.e. when
  // the defender had NO playable card — so the bug hid whenever the defender
  // actually answered (player report: "it never asked me how many hits I wanted,
  // and therefore never gave me a bonus").
  pc.step = pc.step === 'attackerCard' ? 'defenderCard' : 'cardCost';
  state.pendingChoice = null;
}

/** Regions where `side` has an At-War Army adjacent to an enemy Army. */
export function attackTargets(state: GameState, side: Side): Array<[RegionId, RegionId]> {
  const out: Array<[RegionId, RegionId]> = [];
  const enemy = other(side);
  for (const from of Object.keys(state.regions)) {
    // SORTIE (p.32): a besieged garrison may attack the besiegers in its own region,
    // fighting a field battle out of the Stronghold.
    if (canSortie(state, from, side)) out.push([from, from]);
    if (armySide(state, from) !== side || !hasAtWarUnit(state, from, side)) continue;
    // Every adjacent enemy army is a target (an army may face several); no cap.
    for (const to of REGIONS[from]!.adjacency) if (armySide(state, to) === enemy && !(side === 'shadow' && shadowBarredFromRegion(state, to))) out.push([from, to]);
    // ASSAULT: if we occupy a besieged Stronghold's open field, we may storm its box
    // (unless a card bars the Shadow from the region — same gate as a normal attack).
    const box = state.regions[from]!.siegeBox;
    if (box && forceUnitCount(box) > 0 && !(side === 'shadow' && shadowBarredFromRegion(state, from))) out.push([from, from]);
  }
  return out;
}
/** May `side`'s besieged garrison in `id` SORTIE (p.32) — there is a besieger to hit,
 *  the garrison holds a unit of a Nation At War, and no card bars the Shadow from the
 *  region. Shared by die-driven attacks and the Event cards that grant an attack. */
export function canSortie(state: GameState, id: RegionId, side: Side): boolean {
  const sb = sortieForce(state, id, side);
  return !!sb && hasAtWarUnitInForce(state, sb, side) && !(side === 'shadow' && shadowBarredFromRegion(state, id));
}
/** Does `side`'s Army in `id` hold at least one unit of a Nation At War — i.e. a
 *  unit that may attack? Every attack offer, die-driven OR card-driven, must pass
 *  this: not-At-War units are forced into the rearguard by fullRearguard, so an
 *  Army with none At War would "attack" with its Leaders alone (player report:
 *  Help Unlooked For from Dale with 1 not-At-War North Regular + 1 Leader — the
 *  Regular stayed, the Leader attacked by himself with 0 dice and died). */
export function hasAtWarUnit(state: GameState, id: RegionId, side: Side): boolean {
  return hasAtWarUnitInForce(state, state.regions[id]!, side);
}
function hasAtWarUnitInForce(state: GameState, f: Force, side: Side): boolean {
  for (const n of Object.keys(f.units) as Nation[]) {
    if (sideOfNation(n) === side && (f.units[n]!.regular + f.units[n]!.elite) > 0 && state.nations[n].step === 0) return true;
  }
  return false;
}
