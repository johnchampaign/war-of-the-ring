// Pure helpers shared by the action UI: human-readable action labels and the
// decision-kind predicate. Kept in a non-component module so the component files
// (ActionPanel, DecisionModal) export only components — otherwise React Fast
// Refresh can't hot-update them ("incompatible export") and forces full reloads.
import type { WotrAction } from '../adapter/wotrAction';
import type { GameState, Side, DieFace, Nation } from '../engine/types';
import { charDieLeaders } from '../engine/armies';
import { mirrorPayFaces } from '../engine/handlers';
import { playFacesFor, nationName, levelOf, REGIONS, sideOfNation } from '../engine/data';
import mapData from '../../assets/map.json';
import eventCards from '../../assets/event-cards.json';
import { charName, charDef } from './charInfo';
import { entryRegions } from '../engine/minions';
import { aFace } from './names';

const rName = (id: string): string => (mapData as any).regions[id]?.name ?? id;
const cardName = (id: string): string => (eventCards as any).cards.find((c: any) => c.id === id)?.name ?? id;
// The card's COMBAT half is what a Combat-card button plays — 'Scouts', not the
// Event name 'The Spirit of Mordor' printed on the same card (report 4j520o4i46450w25).
export const combatTitle = (id: string): string => (eventCards as any).cards.find((c: any) => c.id === id)?.combat?.title ?? cardName(id);
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
/** The named special ability behind a Companion's political action — "High Warden of
 *  the White Tower" (Boromir), "Prince of Mirkwood" (Legolas), "Dwarf of Erebor"
 *  (Gimli). Read off the character card rather than hard-coded, so the three stay in
 *  step with the data; falls back to the Companion's name if no such ability is found. */
const politicalAbility = (id: string): string =>
  charDef(id)?.abilities?.find((ab) => /advance the/i.test(ab.text))?.name ?? charName(id);

/** What a region-only "recruit here" card target actually places, by card. These
 *  targets carry no nation/figure — the handler knows the bundle — so the label has to
 *  come from the card. */
const CARD_RECRUITS: Record<string, string> = {
  'sh-char-24': '2 Nazgûl',                          // The Black Captain Commands
  'sh-str-17': '2 Southron & Easterling Regulars',   // Many Kings to the Service of Mordor
  'sh-str-19': 'a Nazgûl',                          // Shadows on the Misty Mountains (units are picked Regular/Elite first)
  'sh-str-21': '5 Southron & Easterling Regulars',   // Hordes From the East
  'sh-str-24': '2 Sauron Regulars',                  // Pits of Mordor
  'sh-str-11': '2 Isengard Regulars',                // Rage of the Dunlendings
};

/** `view`, when the caller has it, lets a label tell apart cases the action itself does not
 *  carry (Gandalf the White revealed in place vs. returning). */
export function describeAction(a: WotrAction, view?: GameState): string {
  switch (a.kind) {
    // "Skip" reads as "nothing happened" — the phase is over either way, and the
    // Fellowship may well have moved in it (player report 454t6b484u0v0k0c).
    case 'skipFellowshipPhase': return 'End the Fellowship phase';
    case 'declareFellowship': return `Declare Fellowship (toward ${rName(a.target)})`;
    case 'enterMordor': return 'Enter Mordor';
    case 'revealMove': return `Move the revealed Fellowship to ${rName(a.target)}`;
    case 'allocateHunt': return `Allocate ${a.dice} Hunt ${a.dice === 1 ? 'die' : 'dice'}`;
    case 'moveFellowship': return 'Move the Fellowship';
    case 'hideFellowship': return 'Hide the Fellowship';
    case 'separateCompanion': return `Separate ${charName(a.companion)}`;
    case 'changeGuide': return `Make ${charName(a.companion)} the Guide`; // ends the phase (p.38) — the label stays short (report 3k3v3o6w0v1l2x6l)
    // The die chip / picker already says which dice can pay (player report 5d682g3j3s4i221d).
    // Named after the Companion's ABILITY, the way the Voice of Saruman action already
    // is — "High Warden of the White Tower: advance Gondor", not "Boromir: advance
    // Gondor" (player report 572t095r1z6q3s31).
    case 'companionMuster': return `${politicalAbility(a.companion)}: advance ${nationName(a.nation)}`;
    // Die FACES have proper names and proper articles: "change an Event die to an
    // Army/Muster die", never "change a Event die to ArmyMuster" (player report
    // 2a2z6u3v703c445v).
    case 'useElvenRing': return `Elven Ring: change ${aFace(a.from)} die to ${a.to === 'eye' ? 'an Eye (→ Hunt Box)' : `${aFace(a.to)} die`}`;
    // Every Action costs an Action die by definition, so naming the die in the
    // parenthetical said nothing — the chip above the button already shows which die
    // is being spent (player reports 240x236w5m3e3b4p, 1n17492q185h4n2q). The
    // parenthetical is left for what the clause costs ON TOP of the die.
    case 'forceDiscardCard': return a.via === 'cards'
      // "Remove", not a second "Discard" — the log says the Shadow removes the card, and
      // two discards in one line read awkwardly (player report 0h190y6n5t302e4r).
      ? `Remove ${cardName(a.cardId)} (discard ${cardName(a.discardStrategy!)} and ${cardName(a.discardCharacter!)})`
      // Every way of getting rid of the OPPONENT's table card says "Remove" (player
      // report 03102x0902160c4r).
      : a.via === 'ring' ? `Remove ${cardName(a.cardId)} (spend one Elven Ring)`
      : `Remove ${cardName(a.cardId)}`;
    // Both labels used to describe the ability in shorthand that reads as something
    // else: "recruit Isengard" is not a thing you recruit, and "Orthanc Regulars" names
    // a Nation that does not exist (player report 3v6m502j4k3z161y). Say what the card
    // actually does — Isengard Regulars, in Isengard Settlements; and the upgrade is a
    // REPLACEMENT of two Regulars standing in Orthanc.
    case 'sarumanMuster': return a.mode === 'upgrade'
      ? 'Voice of Saruman: replace up to 2 Isengard Regulars in Orthanc with Elites'
      : 'Voice of Saruman: recruit an Isengard Regular in every Isengard Settlement';
    // The button is already prefixed with the die that pays for it, so naming the die
    // again in the label is noise (player report 0c3p44321u1w1f1a).
    // Strider is Aragorn all along; he is not crowned until after the war (player report 58351p1w035o6a1f).
    // Gandalf the White either replaces the Grey standing on the map ("revealed") or
    // comes back after the Grey was lost ("awakened") — the label names which, like
    // the log does (player report 6z3z6l434s1n1k03).
    case 'bringUpgrade': return a.which === 'aragorn' ? 'Reveal Aragorn, Heir to Isildur'
      : !view ? 'Summon Gandalf the White'
      : view.characters.inPlay['gandalf-grey'] ? 'Reveal Gandalf the White' : 'Awaken Gandalf the White';
    case 'placeGandalf': return `Place Gandalf the White in ${rName(a.region)}`;
    case 'drawEvent': return `Draw a ${cap(a.deck)} Event card`;
    case 'playEvent': return `Play ${cardName(a.cardId)}`;
    case 'diplomaticAction': return `Diplomacy: advance ${a.nation === 'north' ? 'the North' : nationName(a.nation)}`; // reports 526e0k1q1q1r2p45, 71051h5x4j6a2l21
    case 'recruitUnit': {
      const fig = a.nazgul ? 'Nazgûl' : a.leader ? 'Leader' : a.elite ? 'Elite' : 'Regular';
      // No "(+ an optional 2nd figure elsewhere)" tail: it made the buttons unwieldy and
      // Event-card musters never carried it (player report 54410w442a1v3w6x).
      // A Nazgûl is only ever Sauron's, so it goes unprefixed (player report 480b6l0b57445w2z).
      return `Recruit ${a.nazgul ? '' : `${nationName(a.nation)} `}${fig} in ${rName(a.region)}`; // nation first, as the log says it (report 261i321q390m3a1m)
    }
    case 'recruitSecond':
      // Worded like the first figure: it is picked from the same muster menu now
      // (player report 6r5a254l3f035e3l).
      if (a.done) return 'Muster: no second figure';
      {
        const fig = a.figure === 'leader' ? (a.nation === 'sauron' ? 'Nazgûl' : a.nation ? 'Leader' : 'Leader/Nazgûl') : 'Regular';
        return `Recruit ${a.nation && fig !== 'Nazgûl' ? `${nationName(a.nation)} ` : ''}${fig} in ${rName(a.region!)}`;
      }
    // In the panel the button stands for the Minion; with more than one region to enter
    // it asks for the region on the map next (report 3v5t0l4a6t1g3f73).
    case 'bringMinion': return view && entryRegions(view, a.minion).length > 1 ? `Bring ${charName(a.minion)} into play…` : `Bring ${charName(a.minion)} into play in ${rName(a.region)}`;
    // No "<card name>: " prefix — the player knows which card they just played, and it
    // made every button unwieldy (player report 2l4d2f146v333i3b).
    case 'eventTarget': return cap(eventTargetText(a));
    case 'moveCharacter': return `Move ${a.chars && a.chars.length > 1 ? `${a.chars.map(charName).join(' + ')} (together)` : a.char === 'nazgul' ? `${a.count ?? ''} Nazgûl`.trim() : charName(a.char)} ${rName(a.from)} → ${rName(a.to)}`;
    case 'charMove2': return 'Done moving Characters';
    case 'separateMove':
      return a.companion ? `Also separate ${charName(a.companion)} (travel with the group)` : `Place the group in ${rName(a.target!)}`;
    case 'moveArmy': return `Move Army ${rName(a.from)} → ${rName(a.to)}`;
    case 'armyMove2': return a.done ? 'No second Army move' : `Also move Army ${rName(a.from!)} → ${rName(a.to!)}`;
    case 'removeExcess': return `Remove a ${nationName(a.nation)} ${a.figure === 'elite' ? 'Elite' : 'Regular'}`;
    case 'attack': return a.from === a.to ? `⚔ Assault the siege at ${rName(a.to)}` : `Attack ${rName(a.to)} (from ${rName(a.from)})`;
    case 'skipDie': return `Discard ${aFace(a.face)} die`;
    case 'pass': return 'Pass';
    case 'forfeit': return 'Forfeit the game';
    case 'playCombatCard': return a.cardId ? combatTitle(a.cardId) : 'No combat card';
    // The bare action (no `back`) is the button that OPENS the split picker, so it
    // must not promise "the whole Army forward" — that reads as a decision already
    // made, and the picker it opens then looked like a stray second pop-up.
    case 'advanceHoldBack': return a.back ? 'Keep some figures back' : 'Choose who stays forward…';
    case 'nazgulStrike': return a.decline ? 'Neither (no discard, no Hunt roll)' : a.discard ? `Discard ${cardName(a.discard)} from the table` : 'Roll for the Hunt';
    case 'advanceChoice': return !a.advance ? 'Hold position (no capture)' : a.move ? 'Advance the chosen forces' : 'Advance… (choose forces)';
    case 'chooseCasualties': return a.plan === 'regularsFirst' ? 'Lose Regulars first' : 'Reduce Elites first';
    case 'casualtyStep': {
      // "an Elven Regular", not "a Elves Regular" (the unit adjective and its article).
      const adj = ({ elves: 'Elven', dwarves: 'Dwarven', southrons: 'Southron' } as Record<string, string>)[a.nation] ?? a.nation.charAt(0).toUpperCase() + a.nation.slice(1);
      const n = `${/^[AEIOU]/.test(adj) ? 'an' : 'a'} ${adj}`;
      if (a.step === 'removeRegular') return `Lose ${n} Regular`;
      if (a.step === 'reduceElite') return `Reduce ${n} Elite to a Regular`;
      return `Remove ${n} Elite (costs 2 hits)`;
    }
    case 'combatContinue': return a.cont ? 'Continue the attack' : 'Cease the attack';
    case 'combatRetreat': return a.retreat ? 'Retreat' : 'Stand and fight';
    case 'retreatTo': return `Retreat to ${rName(a.region)}`;
    case 'eaglesRefuge': return `Fly the Nazgûl to ${rName(a.region)}`;
    case 'cardRetreat': return `Retreat to ${rName(a.region)}`;
    case 'combatKill': return a.target === 'nazgul' ? 'Eliminate a Nazgûl' : a.target === 'leader' ? 'Eliminate a Free Peoples Leader' : `Eliminate ${charName(a.target)}`;
    case 'preCombatRetreat': return `Retreat to ${rName(a.region)} (before combat)`;
    case 'siegeWithdraw': return a.withdraw ? 'Withdraw into the siege' : 'Fight in the open';
    case 'siegeExtend': return a.extend ? 'Press the assault (reduce an Elite)' : 'Cease the assault (siege holds)';
    case 'relieveAdvance': return a.advance ? 'Advance into the freed region' : 'Hold position';
    case 'besiegerAdvance': return a.advance ? 'Advance and lay siege' : 'Stay put (no siege)';
    case 'combatCardCost': return a.amount === 0 ? 'None' : `${a.amount}`;
    case 'heroicDeath': {
      if (!a.sacrifice) return 'Sacrifice no one';
      if (a.sacrifice === 'leader') return 'Sacrifice a Leader — cancel 1 hit';
      const lvl = levelOf(a.sacrifice);
      return `Sacrifice ${charName(a.sacrifice)} — cancel up to ${lvl} hit${lvl === 1 ? '' : 's'}`;
    }
    case 'wordsOfPower': return `Cancel ${charName(a.companion)}`;
    case 'whiteRider': return a.forfeit ? 'Forfeit Gandalf’s Leadership (negate Nazgûl)' : 'Keep Gandalf’s Leadership';
    case 'balrog': return a.use ? 'Discard Balrog of Moria — draw an extra Hunt tile' : 'Don’t use the Balrog';
    case 'crebain': return a.use ? 'Discard Flocks of Crebain — +1 to all Hunt dice' : 'Save Flocks of Crebain';
    case 'huntDamage':
      switch (a.mode) {
        case 'corruption': return 'Use the Ring'; // the rulebook's term (p.42; player report 5540322n1d113g2o)
        // Named (player report 133p4m401g6h4r3w): "Separate {character name}".
        case 'guide': return view ? `Sacrifice ${charName(view.fellowship.guide)}, the Guide` : 'Sacrifice the Guide';
        case 'random': return 'Sacrifice a random Companion';
        case 'reduceSeparate': return view ? `Separate ${charName(view.fellowship.guide)} (−1 damage)` : 'Separate the Hobbit Guide (−1 damage)';
        case 'reduceReveal': return 'Reveal the Fellowship (−1 damage)';
        case 'reduceCard': return a.card ? `Discard ${cardName(a.card)} (−1 damage)` : 'Discard a table card (−1 damage)';
      }
      return 'Resolve Hunt';
    // Decision-modal buttons: the heading already names the card or Character, so the
    // buttons don't repeat it (report 6r5i5b0o1u4i5x3k).
    case 'bonusDraw': return a.deck === 'none' ? 'Don’t draw' : `Draw a ${cap(a.deck)} card`;
    case 'guideDraw': return a.draw ? 'Draw a card' : 'Don’t draw';
    case 'guideChoice': return view?.fellowship.guide === a.companion ? `Keep ${charName(a.companion)} as the Guide` : `Make ${charName(a.companion)} the Guide`;
    case 'sorcererDraw': return a.draw ? 'Draw a card' : 'Don’t draw';
    case 'lureChoice': return a.mode === 'corruption' ? 'Use the Ring' : 'Eliminate the Companion';
    case 'stormcrowLoss': return `Lose ${nationName(a.nation)} ${a.figure === 'leader' ? 'Leader' : a.figure === 'elite' ? 'Elite' : 'Regular'} in ${rName(a.region)}`;
    case 'breakingSep': return `Separate ${charName(a.companion)} from the Fellowship`;
    case 'wornDiscard': return a.card ? `Discard ${cardName(a.card)} from the table` : 'Discard a random Character card from their hand';
    case 'discardCard': return `Discard ${cardName(a.card)}`;
    case 'huntPreventDraw': return a.prevent ? 'Discard Wizard’s Staff — no Hunt tile' : 'Let the Shadow draw';
    case 'huntRedraw': return a.redraw ? 'Discard Mithril Coat — redraw the tile' : 'Keep the drawn tile';
    // The Ents Awake's decline had no label, so the button showed raw action data
    // (player reports xs3bbc2rum6kcaq4, 4p4m4x285o2c200m).
    case 'freeCharEvent': return 'Don’t play a Character Event card';
    case 'setPreference': return a.alwaysAskCombatCard ? 'Always ask me about Combat cards' : 'Ask me about Combat cards only when I can play one';
    // Exhaustive: a new action kind without a label is a type error, not raw JSON on a button.
    default: { const unlabeled: never = a; return JSON.stringify(unlabeled); }
  }
}

/** The action-die face an action spends during Action Resolution (a FACE key, to
 *  colour-match the DiceTray), or null for free/phase actions that cost no die. The
 *  canonical die — a Will of the West can substitute, and the engine spends the most
 *  specific die first. */
export function actionDie(a: WotrAction): string | null {
  switch (a.kind) {
    case 'moveFellowship': case 'hideFellowship': case 'separateCompanion': case 'moveCharacter': return 'character';
    case 'recruitUnit': case 'recruitSecond': case 'diplomaticAction': case 'bringMinion': case 'sarumanMuster': return 'muster';
    case 'moveArmy': case 'armyMove2': case 'attack': return 'army';
    case 'drawEvent': case 'playEvent': return 'event';
    case 'bringUpgrade': return 'will';
    case 'forceDiscardCard': return a.via === 'will' ? 'will' : null; // 'ring'/'die' spend any die
    default: return null; // companionMuster (any die), Elven Ring (free), skip/pass, fellowship/hunt-phase actions
  }
}

/** The distinct dice in the actor's pool that could spend on this action (the
 *  die-picker offers a choice when there's more than one). Mirrors the engine's
 *  consume face-lists. Empty = no choice (free/single-die action). */
/** Whose figures are these? A siege box holds one side's garrison; its units name
 *  their Nations, so the side follows from those. */
const FP_NATIONS_SET = new Set<string>(['dwarves', 'elves', 'gondor', 'north', 'rohan']);
function forceBelongsTo(f: { units: Record<string, { regular: number; elite: number } | undefined> }, side: Side): boolean {
  for (const [n, u] of Object.entries(f.units)) {
    if (!u || (u.regular + u.elite) <= 0) continue;
    return FP_NATIONS_SET.has(n) === (side === 'fp');
  }
  return false;
}

/** The two die choices that are not really choices: a plain Army die against an
 *  Army/Muster hybrid, and a plain Muster die against the same hybrid. The hybrid can
 *  do everything the plain die can and more, so spending it first is strictly worse
 *  and there is no position where you would want to — the reporter of
 *  4w2p23491g062m5l looked for one and so did we. Returns the die to spend, or null
 *  when the choice is real (a Will of the West, a Character die, an Event die: those
 *  carry costs of their own — The Day Without Dawn discards Will dice — so the player
 *  is always asked). Used by BOTH the action list and the map, so the two behave the
 *  same way; that consistency was the point of making them ask in the first place. */
export function trivialDie(options: DieFace[], kind?: WotrAction['kind']): DieFace | null {
  if (options.length !== 2 || !options.includes('armyMuster')) return null;
  if (options.includes('army')) return 'army';
  // A Muster die paying for an Army move or attack does so through the Mouth of
  // Sauron's once-a-turn Messenger — spending it is a real choice, so ask.
  if (options.includes('muster') && kind !== 'moveArmy' && kind !== 'attack') return 'muster';
  return null;
}

export function dieOptions(a: WotrAction, view: GameState, you: Side): DieFace[] {
  const pool = view.dice[you] ?? [];
  const pick = (faces: DieFace[]): DieFace[] => [...new Set(pool.filter((f) => faces.includes(f)))];
  switch (a.kind) {
    case 'companionMuster': return [...new Set(pool)]; // any die advances the Nation
    case 'hideFellowship': return view.fellowship.guide === 'strider' ? [...new Set(pool)] : pick(['character', 'will']);
    case 'moveFellowship': case 'separateCompanion': case 'moveCharacter': return pick(['character', 'will']);
    case 'recruitUnit': case 'diplomaticAction': case 'bringMinion': case 'sarumanMuster': return pick(['muster', 'armyMuster', 'will']);
    case 'drawEvent': return pick(['event', 'will']);
    // Crowning Aragorn / summoning Gandalf the White is paid by a Will of the West die
    // only. Falling to the empty default read as "a free action", so these stayed in
    // the list whatever die was selected (player report 6n004u6e723a2749).
    case 'bringUpgrade': return pick(['will']);
    // 'ring'/'die' are paid by any Action die EXCEPT a Will of the West: these cards
    // carry their own Will clause, so spending a Will here would buy the same discard
    // dearer (player report 2r1d613t4d3l6631 — mirrors fpForceDiscardMethods).
    case 'forceDiscardCard': return a.via === 'will' ? pick(['will']) : [...new Set(pool)].filter((f) => f !== 'will');
    // A card plays via the die ICON PRINTED ON IT — Character, Army or Muster — or an
    // Event/Will wildcard (p.21-22). The Strategy deck holds both Army-icon and
    // Muster-icon cards, and this used to offer either die for any of them: the picker
    // let you choose a Muster die for an Army card, then the engine (which reads the
    // icon) spent the Army die and ignored the choice (player report 013366181q4c5r40).
    case 'playEvent': return a.cardId === 'fp-char-13' && you === 'fp' ? mirrorPayFaces(view) : pick(playFacesFor(a.cardId)); // reports 3r1l6z5k6v3s3o23, 52056m29415s3q6f
    case 'moveArmy': case 'attack': {
      // A SORTIE (attack from === to out of a besieged Stronghold) is fought by the
      // figures in the Stronghold Box; the region itself holds the BESIEGER. Reading
      // the region measured the enemy's Leaders, so a Character die was never offered
      // for a sortie even though the engine allows it (player report pi96ev7lwj6xzv9h).
      const reg = view.regions[a.from];
      const sortie = a.kind === 'attack' && a.from === a.to && reg?.besieged && reg.siegeBox
        && charDieLeaders(view, reg.siegeBox, you, true) >= 0 && forceBelongsTo(reg.siegeBox, you) ? reg.siegeBox : null;
      const r = sortie ?? reg;
      // Saruman leads an attack (its units stay put) but not a move; Isengard Elites
      // are Leaders in their own right while he is in play.
      // When the player has CHOSEN who goes, it is the goers who must include the Leader
      // or Character — a Leader left at home does not let a Character die pay (player
      // report 5w5l396p391y5t30: a leaderless selection was offered the Character die,
      // then refused with a red hint). The whole Army is judged otherwise.
      const goers = !r ? null
        : a.kind === 'moveArmy' && a.move ? { units: a.move.units ?? {}, leaders: a.move.leaders ?? 0, nazgul: a.move.nazgul ?? 0, characters: a.move.characters ?? [] }
        : a.kind === 'attack' && a.rearguard ? {
          units: Object.fromEntries(Object.entries(r.units).map(([n, u]) => [n, {
            regular: (u?.regular ?? 0) - (a.rearguard!.units?.[n as Nation]?.regular ?? 0),
            elite: (u?.elite ?? 0) - (a.rearguard!.units?.[n as Nation]?.elite ?? 0) }])),
          leaders: r.leaders - (a.rearguard.leaders ?? 0), nazgul: r.nazgul - (a.rearguard.nazgul ?? 0),
          characters: r.characters.filter((c) => !(a.rearguard!.characters ?? []).includes(c)) }
        : r;
      const leader = !!goers && charDieLeaders(view, goers, you, a.kind === 'attack') > 0;
      // The Mouth of Sauron's Messenger lets one Muster die a turn act as an Army die.
      // Without it here, a Shadow holding only Muster dice got an EMPTY list — which reads
      // as "a free action" — so Army moves stayed lit whatever die was selected (player
      // report 3p6r2o011u3t4t1d).
      const messenger = you === 'shadow' && view.characters.entered.includes('mouth-of-sauron')
        && !view.characters.eliminated.includes('mouth-of-sauron') && !view.flags.mouthMusterUsedThisTurn;
      return pick(['army', 'armyMuster', 'will', ...(leader ? ['character' as DieFace] : []), ...(messenger ? ['muster' as DieFace] : [])]);
    }
    default: return [];
  }
}

// The mid-resolution decisions surfaced in the DecisionModal (combat + hunt),
// kept out of the plain action-button list.
const DECISION_KINDS = new Set(['playCombatCard', 'chooseCasualties', 'casualtyStep', 'advanceHoldBack', 'advanceChoice', 'nazgulStrike', 'combatContinue', 'combatRetreat', 'retreatTo', 'preCombatRetreat', 'eaglesRefuge', 'cardRetreat', 'combatKill', 'siegeWithdraw', 'siegeExtend', 'relieveAdvance', 'combatCardCost', 'besiegerAdvance', 'heroicDeath', 'wordsOfPower', 'whiteRider', 'balrog', 'crebain', 'huntDamage', 'huntPreventDraw', 'huntRedraw', 'bonusDraw', 'guideDraw', 'guideChoice', 'sorcererDraw', 'lureChoice', 'removeExcess', 'stormcrowLoss', 'breakingSep', 'discardCard', 'wornDiscard']);
export const isDecisionAction = (a: WotrAction): boolean => DECISION_KINDS.has(a.kind);

/** A "simple" event-card target: a pure pick (recruit figure, deck, nation, done…)
 *  with no board aspect — no move/attack, no board-clickable destination. */
const simpleEventTarget = (a: WotrAction): boolean =>
  a.kind === 'eventTarget' && !a.from && !a.to && !(a.region && a.companion) && a.mode !== 'attack'
  // A card move goes to the board — except the Fellowship's own move (There Is Another
  // Way: no region, no route), which is a yes/no for the decision modal (report 3q2t3v090r6f6k0v).
  && (a.mode !== 'move' || !a.region);
/** A card RECRUIT target ("recruit one Gondor unit in Osgiliath", Riders of Rohan,
 *  Imrahil, ...): a region plus a nation/figure, no movement, nobody named. These
 *  take the board's muster flow — click the highlighted Settlement, pick the bundle
 *  — exactly like a Muster die (player report 2s3p6y0x000k6b70). */
export const isCardRecruitTarget = (a: WotrAction): boolean =>
  a.kind === 'eventTarget' && !!a.region && !a.companion && !a.from && !a.to && !a.done && !a.eye
  // Either the target names what is recruited (nation/figure), or the handler flags
  // the pick as a recruitment — region-only cards like Shadows on the Misty Mountains,
  // Hordes From the East, Many Kings and Pits of Mordor (player reports
  // 4n1w2h4c0u635o1g, 1f595h0r5u0o273v).
  && ((a.mode === 'recruit') || ((!!a.nation || !!a.figure) && a.mode === undefined));
/** The second figure of a Muster die ("Recruit … in <Settlement>"): a board pick
 *  like the first — click the highlighted Settlement, pick from its muster menu (player
 *  report 6r5a254l3f035e3l). Only "no second figure" stays a button. */
/** The muster menu's "why is that figure not here?" line. A Settlement's menu lists only
 *  what can be recruited, so a figure whose reinforcements have run out simply went
 *  missing — a player with all four Elven Leaders already on the map wanted a Leader in
 *  Lórien and read the absence as a bug (player report g5d9m84bhjqb9f5x). Names the
 *  figure types of the Settlement's Nation that have none left; null when all remain.
 *  `second`: the die's second figure, which is never an Elite (p.25). */
export function musterEmptyNote(view: Pick<GameState, 'reinforcements'>, region: string, second: boolean): string | null {
  const nation = REGIONS[region]?.nation;
  if (!nation) return null;
  const r = view.reinforcements[nation];
  if (!r) return null;
  const out: string[] = [];
  if (r.regular <= 0) out.push('Regulars');
  if (!second && r.elite <= 0) out.push('Elites');
  if (sideOfNation(nation) === 'fp') { if (r.leader <= 0) out.push('Leaders'); }
  else if (nation === 'sauron' && (r.nazgul ?? 0) <= 0) out.push('Nazgûl');
  if (!out.length) return null;
  return `None left in reinforcements for ${nationWithArticle(nation)}: ${out.join(', ')}.`;
}
const nationWithArticle = (nation: Nation): string =>
  nation === 'north' ? 'the North' : ['elves', 'dwarves', 'southrons'].includes(nation) ? `the ${nationName(nation)}` : nationName(nation);

/** Cards that do nothing at all without one of these figures in reinforcements, so an
 *  empty pool alone makes them unplayable. Cards that also draw or move something, or
 *  recruit for two Nations, are left out: for them it is never the whole reason. */
const CARD_NEEDS: Record<string, { nation: Nation; figures: Array<'regular' | 'elite'> }> = {
  'fp-str-13': { nation: 'elves', figures: ['regular', 'elite'] }, // Círdan's Ships
  'sh-str-11': { nation: 'isengard', figures: ['regular'] }, // Rage of the Dunlendings
  'sh-str-13': { nation: 'isengard', figures: ['regular', 'elite'] }, // Half-orcs and Goblin-men
  'sh-str-14': { nation: 'sauron', figures: ['regular', 'elite'] }, // Olog-hai
  'sh-str-15': { nation: 'sauron', figures: ['elite'] }, // Hill-trolls
  'sh-str-17': { nation: 'southrons', figures: ['regular'] }, // Many Kings
  'sh-str-20': { nation: 'sauron', figures: ['regular'] }, // Orcs Multiplying Again
  'sh-str-21': { nation: 'southrons', figures: ['regular'] }, // Horde from the East
  'sh-str-22': { nation: 'sauron', figures: ['regular', 'elite'] }, // Monsters Roused
  'sh-str-24': { nation: 'sauron', figures: ['regular'] }, // Pits of Mordor
};
/** Why a card in hand can't be played, when the reason is that its figures have run
 *  out: a player with Sauron At War and all six Sauron Elites on the map read the greyed
 *  Hill-trolls as a bug (player report 2g1a222z3u2f6n0a). Null for any other reason. */
export function cardEmptyNote(view: Pick<GameState, 'reinforcements'>, cardId: string): string | null {
  const need = CARD_NEEDS[cardId];
  if (!need) return null;
  const r = view.reinforcements[need.nation];
  if (!r || need.figures.some((f) => r[f] > 0)) return null;
  const names = need.figures.map((f) => (f === 'elite' ? 'Elites' : 'Regulars')).join(' or ');
  return `Can't be played now: no ${names} left in reinforcements for ${nationWithArticle(need.nation)}.`;
}
export const isSecondMusterTarget = (a: WotrAction): a is Extract<WotrAction, { kind: 'recruitSecond' }> =>
  a.kind === 'recruitSecond' && !a.done && !!a.region;
/** Card ATTACKS where the player picks who goes, like any Army move, and the rest stays
 *  behind out of the battle. Corsairs of Umbar moves "all or some of the Army in Umbar"
 *  (Almanac) before its battle (player report 133q1o3448182t2l). Other card attacks'
 *  handlers take the whole Army and ignore a selection, so they are not listed. */
const SPLIT_CARD_ATTACKS = new Set(['sh-str-10']);
export const isSplitCardAttack = (a: WotrAction): boolean =>
  a.kind === 'eventTarget' && a.mode === 'attack' && !!a.card && SPLIT_CARD_ATTACKS.has(a.card) && !!a.from && !!a.to && a.from !== a.to;
/** A card ARMY MOVE / ATTACK target with a real destination (Shadows Gather, The
 *  Shadow Lengthens, Corsairs, Grond's march, ...): takes the board's move flow —
 *  click the army, then the highlighted destination (same report). A from === to
 *  card assault is not a move and keeps its button. */
export const isCardArmyMoveTarget = (a: WotrAction): boolean =>
  a.kind === 'eventTarget' && !!a.from && !!a.to && !a.companion && !a.done
  // from === to is a siege ASSAULT — or, for a ranged MOVE, a round trip out and back
  // (Through a Day and a Night, player report 6z2m220l620p5r0g), traced on the map.
  && (a.from !== a.to || (a.mode !== 'attack' && (a.range ?? 0) > 1));
/** When EVERY pending event-card target is a simple pick, surface them in the
 *  DecisionModal instead of the quiet panel list — a player report ("played Riders
 *  of Rohan and nothing happened") showed the Regular-vs-Elite pick going unnoticed
 *  as panel buttons. Board-driven card flows (moves, separations) are unaffected. */
/** A card target that is a REGION and nothing else — the Army a card strikes (Dreadful
 *  Spells, Faramir's Rangers, The Spirit of Mordor), the Nazgûl the Eagles fall on, the
 *  region Cruel Weather blows the Fellowship into. Picked on the map like every other
 *  region (player reports 45031a1d013o5x0m, 6z342y5h274r046w). */
export const isCardRegionPick = (a: WotrAction): boolean =>
  a.kind === 'eventTarget' && !!a.region && !a.companion && !a.from && !a.to && !a.nation && !a.figure
  && !a.mode && !a.eye && !a.face && !a.done && a.slot === undefined && a.count === undefined;

export function eventChoiceInModal(actions: WotrAction[]): boolean {
  const ets = actions.filter((a) => a.kind === 'eventTarget');
  // A card whose targets are on the BOARD (recruits, army moves, a region to strike)
  // must not raise the modal at all — its backdrop would sit over the very map the
  // player has to click. Its leftover simple options ("done", a deck pick) become list
  // buttons instead.
  if (ets.some((a) => isCardRecruitTarget(a) || isCardArmyMoveTarget(a) || isCardRegionPick(a))) return false;
  return ets.length > 0 && ets.every(simpleEventTarget);
}

/** The map line for a card that flies figures one by one (The Ringwraiths Are Abroad, The
 *  Black Captain Commands, Gwaihir…). While figures can still fly, the card's Army clause
 *  is open on the same map, so the line names it too: it used to mention only the flying,
 *  and a player ended the card without ever learning it could attack (player report
 *  1ffjnq6nkegcsz7q). */
export function cardFigurePickHint(actions: WotrAction[]): string {
  const ets = actions.filter((a): a is Extract<WotrAction, { kind: 'eventTarget' }> => a.kind === 'eventTarget' && !a.done);
  const picks = ets.filter((a) => !!a.from && !!a.companion && !a.region);
  const fly = picks.every((a) => a.companion === 'nazgul') ? 'click a region with Nazgûl, then where they fly' : 'click the region of the figure to move, then where it goes';
  const army = ets.filter((a) => !!a.from && !!a.to && !a.companion);
  if (!army.length) return fly;
  const attack = army.some((a) => a.mode === 'attack'), move = army.some((a) => a.mode !== 'attack');
  const verbs = attack && move ? 'move or attack' : attack ? 'attack' : 'move';
  return `${fly}; or click ${army[0]!.card === 'sh-char-24' ? "the Witch-king's Army" : army[0]!.card === 'sh-char-23' ? 'an Army with a Nazgûl' : 'an Army'} to ${verbs}`;
}

/** Ending a card with "Done" while it could still ATTACK: legal, but online there is no
 *  Undo to take a slip back, so the page asks once first (player report 1ffjnq6nkegcsz7q). */
export const endsCardWithoutAttack = (a: WotrAction, legal: WotrAction[]): boolean =>
  a.kind === 'eventTarget' && !!a.done && legal.some((x) => x.kind === 'eventTarget' && x.card === a.card && x.mode === 'attack' && !x.done);

/** The body of an Event-card choice button (see `describeAction`). */
function eventTargetText(a: Extract<WotrAction, { kind: 'eventTarget' }>): string {
  if (a.done) return 'done';
  // Fellowship hide/move/decline choice (There Is Another Way).
  if (!a.region && !a.to && !a.companion && a.mode) {
    // There Is Another Way offers ONE of hide/move (whichever the Fellowship can do) —
    // a yes/no, under a "Hide the Fellowship?" / "Move the Fellowship?" heading (player
    // report 3q2t3v090r6f6k0v: "Do neither" read as a third choice).
    // Named actions, not Yes / No, like the other prompts (player report 5l6v2x3z0e0o1s25).
    return a.mode === 'hide' ? 'Hide the Fellowship' : a.mode === 'move' ? 'Move the Fellowship (triggers a Hunt)' : 'Skip';
  }
  if (a.eye) return a.face ? `turn ${aFace(a.face)} die into an Eye (→ Hunt Box)` : `turn a die into an Eye (→ Hunt Box)`;
  // Dreadful Spells names its victim army and nothing else — say so, or the bare
  // region name reads like a move rather than "these are the troops you hit".
  if (a.card === 'sh-char-19' && a.region) return `strike the Free Peoples Army in ${rName(a.region)}`;
  // A region-only recruit pick ("choose the Settlement", no nation/figure on the
  // target). Each such card recruits something different, and this line said
  // "recruit 2 Nazgûl" for all of them — Many Kings recruits Southron Regulars
  // (player report h9wdkpkz6cx3xw9e).
  if (a.mode === 'recruit') return `recruit ${CARD_RECRUITS[a.card] ?? 'reinforcements'} in ${rName(a.region!)}`;
  if (a.mode === 'attack' && a.from && a.from === a.to) return `⚔ Assault the siege at ${rName(a.to)}`;
  // Dead Men of Dunharrow: who rides with Strider/Aragorn, and the "may recruit up
  // to three" step after the Dead Men have struck.
  if (a.card === 'fp-char-22' && a.count !== undefined) return a.count === 0 ? `recruit no Gondor Regulars` : `recruit ${a.count} Gondor Regular${a.count === 1 ? '' : 's'} there`;
  if (a.card === 'fp-char-22' && a.companion && a.from && !a.region) return `${charName(a.companion)} goes too`;
  if (a.companion === 'nazgul') return a.region ? `move ${a.count ?? ''} Nazgûl ${rName(a.from!)} → ${rName(a.region)}`.replace('move  ', 'move ') : `move the Nazgûl in ${rName(a.from!)}`;
  if (a.companion && a.mode === 'none') return `deselect (move someone else)`;
  if (a.companion && a.region) return `send ${charName(a.companion)} to ${rName(a.region)}`;
  // A pick tagged with a region is a figure ALREADY on the map (the "or move"
  // branch of Gwaihir / We Prove the Swifter, or a Nazgûl-card fly) — say where
  // from, so it reads differently from separating someone out of the Fellowship.
  if (a.companion && a.from) return `move ${charName(a.companion)} (on the map, in ${rName(a.from)})`;
  if (a.companion && !a.region) return `separate ${charName(a.companion)} (joins the travelling group)`;
  if (a.figure && a.region && !a.nation && !a.to) return `replace a Sauron Regular with an Elite in ${rName(a.region)}`; // as the log says it (report 4y4l1y015l3h451u)
  if (a.figure) return `recruit a${a.nation ? ` ${nationName(a.nation)}` : ''} ${a.figure === 'elite' ? 'Elite' : 'Regular'}${a.region ? ` in ${rName(a.region)}` : ''}`;
  if (a.nation && a.card === 'sh-str-06') return `set ${nationName(a.nation)} back one step`;
  if (a.nation) return `activate ${nationName(a.nation)} (advance 1 step)`;
  const dest = a.companion ? charName(a.companion) : a.to ? rName(a.to) : a.region ? rName(a.region) : 'target';
  const verb = a.mode === 'attack' ? 'attack ' : a.mode === 'move' ? 'move ' : '';
  return `${verb}${a.from ? `${rName(a.from)} → ` : ''}${dest}`;
}
