// The Hunt for the Ring (rules-spec §10-11). Hunt damage is now resolved
// INTERACTIVELY: the Free Peoples player chooses to absorb it as Corruption or to
// take a Companion casualty (the Guide, or a random Companion) — a real
// PendingChoice (replaces the D6 auto-resolution). Re-roll conditions (a
// Shadow-controlled Stronghold / Shadow Army / Nazgûl in the Ring-bearers'
// region) are modelled. The Guide's Hunt abilities are applied: Meriadoc/Peregrin
// may separate to reduce damage by 1; Gollum suppresses a numbered tile's Reveal
// and may reveal to reduce damage by 1 — all as `huntDamage` choice options.
// Still deferred: "play on the table" damage-cancel cards (Axe & Bow, Mithril
// Coat — they land with the on-table event-handler increment).
import type { GameState, Nation } from './types';
import { STANDARD_TILE_LIST, SPECIAL_TILE_BY_CARD, REGIONS, levelOf, characterDef, EVENT_BY_ID, sideOfNation, followOptions, type HuntTileDef } from './data';
import { fellowshipDieSkipsHuntBox, wornWithSorrowActive } from './persistent';
import { withRng } from './rng';
import { settlementController, armySide, heldShadowStronghold, fellowshipRegion } from './armies';
import { log, shedCorruption, sufferCorruption } from './log';

/** Begin revealing the Fellowship (rulebook p.39): if it has Progress to spend, pause
 *  for the FP to choose where the figure moves (the `revealMove` choice — the move,
 *  Progress reset, Revealed flip, and the per-Shadow-Stronghold extra Hunt tiles are
 *  applied when it resolves, in the adapter). With no Progress there's nothing to
 *  move, so it just flips to Revealed (drawing a tile if it stands in a Shadow-held
 *  Shadow Stronghold). */
export function beginReveal(state: GameState): void {
  const fs = state.fellowship;
  if (fs.hidden && fs.progress > 0 && fs.mordor === null) {
    // A Hobbit taken alive by this Hunt is placed FIRST, while the Fellowship figure
    // still stands where he left it — his walk is measured from there, and moving the
    // figure before placing him showed his origin somewhere the Fellowship no longer
    // was (player reports 112a3s6j4e4t0k09, 1c514m61131f663v). `advance` raises the
    // placement, then this owed reveal move.
    if (state.flags.takenAlive) { state.flags.revealMoveOwed = true; return; }
    state.pendingChoice = { owner: 'fp', kind: 'revealMove' };
    return;
  }
  // Balrog of Moria (sh-char-17) also fires when the Fellowship "remains stationary in
  // Moria while being revealed" (Almanac, p.27: "if the Fellowship is standing in Moria
  // and a card like 'Orc Patrol' causes the Fellowship to reveal there") — the case with
  // no Progress to spend, which never reaches the adapter's placement step because there
  // is nothing to place (player report 120x4a0f6n4k4m14).
  // Standing still owes the Shadow Stronghold tile too: "if the Fellowship moves
  // through, moves from, moves into, or REMAINS STATIONARY in a Shadow Stronghold still
  // controlled by the Shadow player, then a Hunt tile is immediately drawn as if a Hunt
  // has been successful" (p.39; player report 4y720k5x4n5t4755). The revealMove path
  // already counts its starting region; this is the no-Progress case.
  const loc = fs.location;
  const hadHidden = fs.hidden;
  const wasHidden = fs.hidden && fs.mordor === null;
  const strongholds = wasHidden && heldShadowStronghold(state, loc) ? [loc] : [];
  fs.hidden = false; fs.progress = 0;
  // The reveal gets its own line, as a declaration does (player report 1o362m1a3w0e5658).
  if (hadHidden) logRevealed(state);
  if (state.pendingChoice) return;
  if (wasHidden && loc === 'moria' && state.cards.shadow.table.includes('sh-char-17')) {
    // The Balrog is asked first and carries the Stronghold tile with it, as on a reveal
    // that moves (see the adapter's revealMove handler).
    state.pendingChoice = { owner: 'shadow', kind: 'balrog', data: { strongholds } };
    return;
  }
  for (const r of strongholds) extraHunt(state, { source: `revealed in ${REGIONS[r]!.name}` });
}

/** PendingChoice kinds that are steps of a Hunt still being resolved — the tile is
 *  drawn but its damage/reveal has not landed yet. Nothing may read the Fellowship's
 *  final state (Corruption, victory) until these clear, and the UI's Hunt result
 *  popup stays down while one is up (the DecisionModal is showing the same Hunt). */
export const HUNT_RESOLUTION_CHOICES: ReadonlySet<string> = new Set(['huntDamage', 'huntPreventDraw', 'huntRedraw', 'crebain']);
/** True while a Hunt is mid-resolution (see HUNT_RESOLUTION_CHOICES). */
export const huntResolutionPending = (state: GameState): boolean =>
  !!state.pendingChoice && HUNT_RESOLUTION_CHOICES.has(state.pendingChoice.kind);

type TileRef = { std: number } | { spec: string };

/** Draw one tile from the active Hunt Pool — standard tiles (indices) PLUS any
 *  special tiles in the pool (card ids; present only once the Fellowship is on
 *  the Mordor Track). When the combined pool empties, the drawn STANDARD tiles
 *  return to it; drawn special tiles and permanently removed tiles never do
 *  (rulebook p.40), nor does a tile Mithril Coat has set aside (it goes back when
 *  the Action ends). Returns the tile and a `ref` so a redraw can set it aside. */
function drawTile(state: GameState): { tile: HuntTileDef; ref: TileRef } {
  const h = state.hunt;
  if (!h.specialsDrawn) h.specialsDrawn = []; // tolerate pre-field snapshots
  if (h.pool.length + h.specialsInPool.length === 0) {
    h.pool = h.drawn.slice(); h.drawn = [];
  }
  const n = h.pool.length + h.specialsInPool.length;
  if (n === 0) return { tile: STANDARD_TILE_LIST[0]!, ref: { std: 0 } }; // exhausted safety net
  const pick = withRng(state, 'huntTile', (rng) => rng.int(n));
  if (pick < h.pool.length) {
    const idx = h.pool.splice(pick, 1)[0]!;
    h.drawn.push(idx);
    return { tile: STANDARD_TILE_LIST[idx]!, ref: { std: idx } };
  }
  const cardId = h.specialsInPool.splice(pick - h.pool.length, 1)[0]!;
  h.specialsDrawn.push(cardId);
  return { tile: SPECIAL_TILE_BY_CARD[cardId]!, ref: { spec: cardId } };
}

/** Take a just-drawn tile back off the drawn pile (it is returning to the pool, or
 *  being set aside). */
function unDraw(state: GameState, ref: TileRef): void {
  const h = state.hunt;
  if ('std' in ref) { const i = h.drawn.lastIndexOf(ref.std); if (i >= 0) h.drawn.splice(i, 1); }
  else { const i = h.specialsDrawn.lastIndexOf(ref.spec); if (i >= 0) h.specialsDrawn.splice(i, 1); }
}
/** Return a just-drawn tile to the active pool (Challenge of the King's non-Eyes). */
function returnTileToPool(state: GameState, ref: TileRef): void {
  unDraw(state, ref);
  if ('std' in ref) state.hunt.pool.push(ref.std);
  else state.hunt.specialsInPool.push(ref.spec);
}
/** End of the Action: tiles Mithril Coat and Sting set aside go back into the pool.
 *  Held out until now so that neither the redraw itself nor any tile drawn later in
 *  the same Action (a Stronghold reveal, Balrog of Moria, a reshuffle) can bring
 *  the first tile back (player report 2l152j1a1s1d583x). */
export function returnSetAsideHuntTiles(state: GameState): void {
  const aside = state.hunt.setAside;
  if (!aside?.length) return;
  for (const ref of aside) {
    if ('std' in ref) state.hunt.pool.push(ref.std);
    else state.hunt.specialsInPool.push(ref.spec);
  }
  state.hunt.setAside = [];
}

/** Which Hunt re-roll modifiers apply in the Ring-bearers' region (rules-spec §10):
 *  one re-roll of a failed Hunt die for EACH of a Shadow-controlled Stronghold, a
 *  Shadow Army, and a Nazgûl/Witch-king there. Exported so the UI's Hunt info
 *  dialog can list them (shown concretely only while the Fellowship is revealed —
 *  its location is hidden otherwise). */
export function huntRerollSources(state: GameState): { stronghold: boolean; army: boolean; nazgul: boolean } {
  // On the Mordor Track the Fellowship stands in no region, so nothing there re-rolls.
  const loc = fellowshipRegion(state);
  if (!loc) return { stronghold: false, army: false, nazgul: false };
  const r = state.regions[loc]!;
  return {
    stronghold: REGIONS[loc]!.settlement === 'Stronghold' && settlementController(state, loc) === 'shadow',
    army: armySide(state, loc) === 'shadow',
    nazgul: r.nazgul > 0 || r.characters.includes('witch-king'),
  };
}
/** Extra failed-die re-rolls available to the Shadow this Hunt. */
function huntRerolls(state: GameState): number {
  const s = huntRerollSources(state);
  return (s.stronghold ? 1 : 0) + (s.army ? 1 : 0) + (s.nazgul ? 1 : 0);
}

/** Which SPECIAL tile this was, for the draw record — the physical Shadow specials are
 *  red cardboard and the Free Peoples' blue, and their printed faces don't give them
 *  away (Elven Cloaks is a "0", like the standard blanks), so the UI can't tell them
 *  apart on its own (player report 5d552r3p4w3v2o6j). Empty for a standard tile. */
function specialOf(tile: HuntTileDef): { special?: 'fp' | 'shadow'; specialCard?: string } {
  if (!tile.introducedBy) return {};
  return { special: tile.introducedBy.startsWith('fp-') ? 'fp' : 'shadow', ...(tile.card ? { specialCard: tile.card } : {}) };
}

/** A tile named the way players name it, for log lines ("an Eye tile", "the Shelob's
 *  Lair tile") — a discarded draw used to be logged only as "Eye / Free Peoples
 *  special", without saying which (player report 4s2j2m6m4n3k192l). */
/** The tile as the draw line names it: "an Eye", "a 2 (reveal)", "a die tile". */
function drawnLabel(tile: HuntTileDef): string {
  // Named plainly, like a card (player report 0g0v1k2w0y3h2o5b).
  if (tile.card) return tile.card;
  if (tile.value === 'eye') return 'an Eye';
  if (tile.value === 'die') return 'a die tile';
  return `a ${tile.value}${tile.reveal ? ' (reveal)' : ''}`;
}
/** Where a no-roll draw came from, as the draw line's parenthetical: the Stronghold
 *  for a reveal ("revealed through Moria" → "Moria"). An Event card's draw names no
 *  source — the line just above is "Shadow plays Orc Patrol", so "(Orc Patrol)"
 *  repeated it (player report 390h4x2m1f2i3917). */
const drawSource = (source?: string): string => {
  const m = source?.match(/^revealed (?:through|in) (.+)$/);
  return m ? ` (${m[1]})` : '';
};
/** Every Hunt tile drawn gets its own line, before its effects (player report
 *  0i384x5e5e3j6m2v: only the damage used to show). */
function logDraw(state: GameState, tile: HuntTileDef, damage: number, source?: string, tail = ''): void {
  const dmg = tile.value === 'eye' || tile.value === 'die' ? ` — Hunt damage ${damage}` : '';
  log(state, null, 'hunt', `Shadow draws ${drawnLabel(tile)}${drawSource(source)}${tail || dmg}`);
}

/** Apply a drawn tile. Damage>0 with Companions present sets a PendingChoice;
 *  otherwise applies directly. Reveal is applied with the resolution. `opts.source`
 *  names the Event card that caused a no-roll draw (shown in the FP's damage prompt);
 *  `opts.noReduce` bars the damage-reduction options (Isildur's Bane). */
export type HuntOpts = { noReduce?: boolean; forceRandomCasualty?: boolean; source?: string; ignoreReveal?: boolean };
/** The Fellowship stands in a City or Stronghold of a Free Peoples NATION, whoever holds
 *  it now. Balrog of Moria ignores a Reveal icon there: "this applies even if the
 *  Settlement has been captured by the Shadow player; the remnant of that captured
 *  Settlement offers the Fellowship some protection in this case" (Almanac). */
export function fellowshipInFpCityOrStronghold(state: GameState): boolean {
  const def = REGIONS[state.fellowship.location];
  return (def?.settlement === 'City' || def?.settlement === 'Stronghold') && !!def.nation && sideOfNation(def.nation as Nation) === 'fp';
}
/** Gollum may reveal to reduce Hunt damage only while hidden, and not with no Progress
 *  left in a City or Stronghold the Free Peoples still hold: the reveal could only end
 *  there, which is barred (Almanac, Gollum: "cannot use his ability to reveal the
 *  Fellowship in Lórien"). */
export function gollumMayReveal(state: GameState): boolean {
  const fs = state.fellowship;
  if (fs.guide !== 'gollum' || !fs.hidden) return false;
  return fs.mordor !== null || fs.progress > 0 || !fellowshipInFpCityOrStronghold(state) || settlementController(state, fs.location) !== 'fp';
}
/** `extra` marks a draw with no Hunt roll of its own (a Shadow Stronghold reveal, an
 *  Event card, the Balrog): its record names the source instead of carrying the last
 *  Hunt's dice, which the popup used to show as if they had been rolled for it
 *  (player reports 4t3r27062w29120h, 0u1q454220715m2b). */
function applyHuntTile(state: GameState, tile: HuntTileDef, successes: number, opts: HuntOpts = {}, extra = false): void {
  const fs = state.fellowship;
  let damage = 0;
  if (typeof tile.value === 'number') damage = tile.value;
  else if (tile.value === 'eye') damage = successes;
  else if (tile.value === 'die') damage = withRng(state, 'huntTileDie', (rng) => rng.rollDie(6));
  logDraw(state, tile, damage, extra ? opts.source : undefined);

  // Gollum's Guide ability (passive): a standard NUMBERED tile's Reveal icon does
  // not reveal the Fellowship. Evaluated HERE only for the draw record and for the
  // no-choice paths below — when the FP has a damage choice the check is re-run at
  // every step, because a mid-Hunt casualty can hand Gollum the Guide's staff (see
  // gollumIgnoresReveal).
  // A red Shadow Special tile is never a "standard numbered" tile, even when it prints
  // a number ("Give it to Uss!" is a 1 with a reveal icon): its reveal always applies,
  // so Gollum can neither ignore it nor reveal on top of it to reduce the damage
  // (Almanac, Gollum (ii)-(iii); player report osf97egfulfaixb3).
  const revealIcon = !!tile.reveal && !opts.ignoreReveal, numbered = typeof tile.value === 'number' && !tile.introducedBy;
  if (tile.reveal && opts.ignoreReveal) log(state, null, 'hunt', `The tile's Reveal icon is ignored: the Fellowship was declared in ${REGIONS[fs.location]!.name ?? fs.location}`);
  const reveal = revealIcon && !gollumIgnoresReveal(state, numbered);

  // Record every draw (even 0/blank) for the UI's informational popup. Newest last,
  // capped; seq marks a new draw. Public — drawn tiles are open info.
  const prev = state.hunt.draws ?? [];
  const seq = (prev.length ? prev[prev.length - 1]!.seq : 0) + 1;
  state.hunt.draws = [...prev, { seq, value: tile.value, damage, reveal, stop: !!tile.stop, onMordor: fs.mordor !== null,
    // A reveal on a Fellowship that is ALREADY revealed changes nothing (an Event card's
    // extra draw can do it) — the popup says so instead of announcing a reveal.
    ...(reveal && !fs.hidden ? { alreadyRevealed: true } : {}),
    ...(extra ? { source: opts.source ?? 'Extra Hunt' } : { roll: state.hunt.lastRoll }), ...specialOf(tile) }].slice(-16);

  // A 0 or a healing tile still ends in a "Hunt resolved" line, like every other
  // Hunt (player report 614c1h504g655n0z).
  if (damage <= 0) {
    if (damage < 0) shedCorruption(state, -damage);
    logHuntResolved(state, 0);
    if (reveal) beginReveal(state);
    return;
  }

  // Foul Thing from the Deep: "the Free Peoples player must reduce Hunt Damage (if
  // any) by eliminating a random Companion (unless there are no Companions in the
  // Fellowship) before using the Ring" — the casualty is FORCED and random, not the
  // FP's choice (player report: the card resolved as a plain extra Hunt). The Almanac
  // orders it: Axe and Bow / Horn of Gondor, then Guide abilities, "Then, if damage is
  // still one or more, a random Companion must be picked … Any surplus damage must be
  // taken as direct Corruption." So the reductions are offered first, the random pick
  // follows, and it is this Hunt's ONE casualty (p.42) — it used to leave the FP a
  // second, chosen casualty for the remainder (player report 8x25qmxylu5j32tr: Merry
  // and then Boromir both fell to one tile).
  if (opts.forceRandomCasualty && fs.companions.length > 0) {
    state.pendingChoice = { owner: 'fp', kind: 'huntDamage', data: { damage, reveal, revealIcon, numbered, forceRandom: true, ...(opts.source ? { source: opts.source } : {}) } };
    forceRandomIfNoChoice(state);
    return;
  }

  // Isildur's Bane: "Hunt damage may not be reduced in any way before using the
  // Ring" — ruled (per playtester Samuel Carey, confirming the community ruling) as
  // STRAIGHT CORRUPTION: no reductions AND no Guide/Companion casualty either.
  if (opts.noReduce) {
    // The log keeps the ordinary "for using the Ring" line; the why lives in the
    // Hunt popup (player report 3s1e2r2i0a4c646r).
    sufferCorruption(state, damage, 'for using the Ring');
    if (reveal) beginReveal(state);
    return;
  }
  // Interactive resolution when FP has any choice — a Companion to spend, a Hobbit
  // Guide to separate, or Gollum's reveal-to-reduce — otherwise apply directly.
  if (fs.companions.length > 0 || huntReductionAvailable(state, reveal)) {
    state.pendingChoice = { owner: 'fp', kind: 'huntDamage', data: { damage, reveal, revealIcon, numbered, ...(opts.source ? { source: opts.source } : {}) } };
  } else {
    const before = fs.corruption;
    fs.corruption = Math.min(12, fs.corruption + damage);
    logHuntResolved(state, damage, before);
    if (reveal) beginReveal(state);
  }
}

// On-table cards the FP may discard to reduce Hunt damage by 1 (Axe and Bow,
// Horn of Gondor). They reach cards.fp.table via their onTable event handlers.
const ON_TABLE_HUNT_REDUCERS = new Set(['fp-char-06', 'fp-char-07']);
const hasOnTableReducer = (state: GameState): boolean =>
  state.cards.fp.table.some((id) => ON_TABLE_HUNT_REDUCERS.has(id));

/** A damage reduction the FP could use right now: a Hobbit Guide separate,
 *  Gollum reveal-to-reduce, or an on-table reduction card.
 *  `revealDue` says a reveal is already coming (the tile's icon, or Gollum's own
 *  earlier reveal-to-reduce): Gollum "may reveal the Fellowship during a Hunt to
 *  reduce Hunt damage by 1 … unless the Fellowship is already revealed or was
 *  revealed by the tile already" (Almanac, Gollum), so that is no longer a reduction
 *  and must not keep the FP in a prompt whose only real option is Corruption. */
export function huntReductionAvailable(state: GameState, revealDue = false): boolean {
  const fs = state.fellowship;
  return fs.guide === 'meriadoc' || fs.guide === 'peregrin'
    || (!revealDue && gollumMayReveal(state)) || hasOnTableReducer(state);
}

/** Gollum as Guide ignores a tile's REVEAL icon — but only on a standard NUMBERED
 *  tile ("Eye" tiles and red Shadow Special tiles always reveal; Almanac, Gollum).
 *
 *  Asked when the reveal is APPLIED, not when the tile is drawn. The Almanac's Hunt
 *  order puts "Reveal the Fellowship if required" at step 4, after the damage is
 *  settled at steps 2-3, and says "Any Guide abilities may be used immediately when a
 *  new Guide is chosen, including mid-Hunt resolution" — its own example is a
 *  "2 with reveal icon" where Meriadoc separates and "then as Gollum is now the Guide,
 *  he ignores the reveal icon". We evaluated it at draw time, so sacrificing the last
 *  Companion got the new Guide's −1 but never his ignore (player report
 *  l61v0rpyl8vhrpcl: "this works with the Hobbits, but not Gollum's ignore-reveal"). */
const gollumIgnoresReveal = (state: GameState, numbered: boolean): boolean =>
  numbered && state.fellowship.guide === 'gollum';

/** The huntDamage choice's carried data. `reveal` is the reveal that is due RIGHT NOW
 *  (recomputed at every step: the tile's icon unless the current Guide is Gollum on a
 *  numbered tile, or Gollum's own reveal-to-reduce, which he cannot then ignore). */
type HuntDamageData = {
  damage: number; reveal: boolean; revealIcon?: boolean; numbered?: boolean;
  /** Gollum has spent his reveal-to-reduce: the reveal is his own, not the tile's. */
  gollumReveal?: boolean; casualty?: boolean; source?: string;
  /** Foul Thing from the Deep: the casualty is a forced RANDOM pick, after any
   *  reductions (Almanac). Only meaningful until `casualty` is set. */
  forceRandom?: boolean;
};
/** Foul Thing's forced pick is still owed (damage left, a Companion to take). */
export const forcedRandomOwed = (state: GameState, d: { damage?: number; forceRandom?: boolean; casualty?: boolean } | undefined): boolean =>
  !!d?.forceRandom && !d.casualty && (d.damage ?? 0) > 0 && state.fellowship.companions.length > 0;
/** With no reduction left to choose, Foul Thing's random pick is not a decision —
 *  make it at once. */
function forceRandomIfNoChoice(state: GameState): void {
  const d = state.pendingChoice?.data as HuntDamageData | undefined;
  if (state.pendingChoice?.kind !== 'huntDamage' || !forcedRandomOwed(state, d)) return;
  if (!huntReductionAvailable(state, revealDueNow(state, d!))) resolveHuntDamage(state, 'random');
}
/** Is a reveal due, given the CURRENT Guide? */
const revealDueNow = (state: GameState, d: HuntDamageData): boolean =>
  !!d.gollumReveal || (d.revealIcon !== undefined
    ? d.revealIcon && !gollumIgnoresReveal(state, !!d.numbered)
    : d.reveal);
export const huntReduceCardAvailable = hasOnTableReducer;
/** The on-table reducer cards currently available to discard (each a distinct option). */
export const huntReduceCards = (state: GameState): string[] => state.cards.fp.table.filter((id) => ON_TABLE_HUNT_REDUCERS.has(id));

// On-table cards that intercept the draw itself: Wizard's Staff (prevent the
// draw, decided BLIND, before the tile) and Mithril Coat (redraw, decided after
// seeing the tile). Both reach cards.fp.table via their onTable handlers.
const WIZARD_STAFF = 'fp-char-08', MITHRIL_COAT = 'fp-char-05';
const hasWizardStaff = (s: GameState) => s.cards.fp.table.includes(WIZARD_STAFF);
const hasMithrilCoat = (s: GameState) => s.cards.fp.table.includes(MITHRIL_COAT);
function discardTableCard(state: GameState, id: string): void {
  const t = state.cards.fp.table; const i = t.indexOf(id);
  if (i >= 0) { t.splice(i, 1); state.cards.fp.discard.character.push(id); }
}

/** Begin the tile draw. Wizard's Staff (if on the table) prompts a BLIND
 *  prevent-the-draw choice first; otherwise draw immediately. */
function beginHuntDraw(state: GameState, successes: number, onMordor: boolean): void {
  if (hasWizardStaff(state)) {
    state.pendingChoice = { owner: 'fp', kind: 'huntPreventDraw', data: { successes, onMordor } };
    return;
  }
  doHuntDraw(state, successes, onMordor);
}
/** Draw a tile; Mithril Coat (if on the table) prompts a redraw choice after the
 *  tile is seen; otherwise apply it. */
function doHuntDraw(state: GameState, successes: number, onMordor: boolean): void {
  const { tile, ref } = drawTile(state);
  if (hasMithrilCoat(state)) {
    state.pendingChoice = { owner: 'fp', kind: 'huntRedraw', data: { tile, ref, successes, onMordor } };
    return;
  }
  applyDrawnTile(state, tile, successes, onMordor);
}
/** Advance the Mordor Track (unless the tile is a Stop) then apply the tile. */
function applyDrawnTile(state: GameState, tile: HuntTileDef, successes: number, onMordor: boolean): void {
  const fs = state.fellowship;
  if (onMordor && fs.mordor !== null) {
    if (!tile.stop) fs.mordor = Math.min(5, fs.mordor + 1);
    // Report the step the Fellowship ENDS on — this is the moment it is known.
    log(state, null, 'fellowship', tile.stop
      ? `Fellowship is stopped — still on Mordor step ${fs.mordor}`
      : `Fellowship advances to Mordor step ${fs.mordor}`);
  }
  applyHuntTile(state, tile, successes);
}

/** Resolve the BLIND prevent-the-draw choice (Wizard's Staff). */
export function resolveHuntPreventDraw(state: GameState, prevent: boolean): void {
  const d = state.pendingChoice!.data as { successes: number; onMordor: boolean; extra?: HuntOpts };
  state.pendingChoice = null;
  if (prevent) {
    discardTableCard(state, WIZARD_STAFF); log(state, null, 'hunt', 'Free Peoples discard Wizard’s Staff to prevent the Hunt tile draw');
    // No tile means no Stop, so the Fellowship still takes its step: "Using this card
    // inside Mordor would result in an effective free move on the Mordor Track"
    // (Almanac, Wizard's Staff; player report 62274m0f58415m1o).
    const fs = state.fellowship;
    if (!d.extra && d.onMordor && fs.mordor !== null) {
      fs.mordor = Math.min(5, fs.mordor + 1);
      log(state, null, 'fellowship', `Fellowship advances to Mordor step ${fs.mordor}`);
    }
    return;
  }
  if (d.extra) { doExtraDraw(state, d.extra); return; }
  doHuntDraw(state, d.successes, d.onMordor);
}
/** Resolve the redraw choice (Mithril Coat): redraw (set the first tile aside, draw
 *  a second, apply it) or keep the first. */
export function resolveHuntRedraw(state: GameState, redraw: boolean): void {
  const d = state.pendingChoice!.data as { tile: HuntTileDef; ref: TileRef; successes: number; onMordor: boolean; extra?: HuntOpts };
  state.pendingChoice = null;
  if (redraw) {
    discardTableCard(state, MITHRIL_COAT);
    // The first tile is set aside, not returned yet: the card applies the second tile
    // "instead of the first one, THEN return[s] the first tile to the Hunt Pool" — so
    // the redraw can never come up with the very same tile.
    unDraw(state, d.ref);
    (state.hunt.setAside ??= []).push(d.ref);
    const { tile, ref } = drawTile(state);
    log(state, null, 'hunt', 'Free Peoples discard Mithril Coat and Sting to redraw the Hunt tile');
    if (d.extra) applyExtraTile(state, tile, ref, d.extra);
    else applyDrawnTile(state, tile, d.successes, d.onMordor);
  } else if (d.extra) {
    applyExtraTile(state, d.tile, d.ref, d.extra);
  } else {
    applyDrawnTile(state, d.tile, d.successes, d.onMordor);
  }
}
export const huntPreventAvailable = hasWizardStaff;

/** An "extra" Hunt from an Event card (Orc Patrol / Isildur's Bane / Foul Thing):
 *  draw a tile; if it's an Eye or a Free-Peoples special tile, discard it without
 *  effect; otherwise apply it as a successful Hunt (which may prompt FP).
 *  It is a tile draw BY THE SHADOW, so Wizard's Staff may prevent it and Mithril Coat
 *  and Sting may redraw it (Almanac: "whether due to a Hunt or Event card or any
 *  other reason"; player report: Orc Patrol drew straight past both). */
export function extraHunt(state: GameState, opts: HuntOpts = {}): void {
  if (hasWizardStaff(state)) {
    state.pendingChoice = { owner: 'fp', kind: 'huntPreventDraw', data: { successes: 0, onMordor: false, extra: opts } };
    return;
  }
  doExtraDraw(state, opts);
}
function doExtraDraw(state: GameState, opts: HuntOpts): void {
  const { tile, ref } = drawTile(state);
  // Mithril Coat is offered only for a tile that would do something: redrawing a tile
  // that is discarded without effect can never help (deviation noted in rules-spec §10).
  if (!extraTileDiscarded(tile, ref) && hasMithrilCoat(state)) {
    state.pendingChoice = { owner: 'fp', kind: 'huntRedraw', data: { tile, ref, successes: 0, onMordor: false, extra: opts } };
    return;
  }
  applyExtraTile(state, tile, ref, opts);
}
const extraTileDiscarded = (tile: HuntTileDef, ref: TileRef): boolean =>
  tile.value === 'eye' || ('spec' in ref && ref.spec.startsWith('fp-'));
function applyExtraTile(state: GameState, tile: HuntTileDef, ref: TileRef, opts: HuntOpts): void {
  if (extraTileDiscarded(tile, ref)) {
    logDraw(state, tile, 0, opts.source ?? 'Extra Hunt', ', discarded without effect');
    // Record the draw anyway, so the Hunt popup shows what came up and why nothing
    // happened (player report 1g6i3l5t05293p4q).
    const prev = state.hunt.draws ?? [];
    const seq = (prev.length ? prev[prev.length - 1]!.seq : 0) + 1;
    state.hunt.draws = [...prev, { seq, value: tile.value, damage: 0, reveal: false, stop: false, onMordor: state.fellowship.mordor !== null, discarded: true, source: opts.source ?? 'Extra Hunt', ...specialOf(tile) }].slice(-16);
    return;
  }
  applyHuntTile(state, tile, Math.min(5, state.hunt.box), opts, true);
}

/** Record tiles an Event card draws OUTSIDE a Hunt (Challenge of the King, The
 *  Breaking of the Fellowship) so the Hunt popup shows them like any other draw, with
 *  the card's own result line in place of the Corruption track (player reports
 *  4t5m0k5b5h264g1e, 5e0i3g330x3b6a6i, 5h4j4w4m671w0l5w, 1o2h3a4u6q6c3a38). They
 *  used to be a text-only notice, or only a log line. */
function recordCardDraws(state: GameState, source: string, tiles: { tile: HuntTileDef; rolled?: number }[], outcome: string): void {
  const prev = state.hunt.draws ?? [];
  let seq = prev.length ? prev[prev.length - 1]!.seq : 0;
  const onMordor = state.fellowship.mordor !== null;
  const added = tiles.map(({ tile, rolled }) => ({ seq: ++seq, value: tile.value, damage: rolled ?? 0, reveal: false, stop: false, onMordor, source, outcome, ...specialOf(tile) }));
  state.hunt.draws = [...prev, ...added].slice(-16);
}

/** Challenge of the King: draw 3 Hunt tiles. If all 3 are Eyes, return them to the
 *  pool and report true (the caller eliminates Strider/Aragorn). Otherwise the drawn
 *  Eye tiles are removed from the game and the rest return to the pool. */
export function challengeOfTheKing(state: GameState, who = 'Strider/Aragorn'): boolean {
  const refs = [drawTile(state), drawTile(state), drawTile(state)];
  const allEyes = refs.every((r) => r.tile.value === 'eye');
  for (const r of refs) {
    if (!allEyes && r.tile.value === 'eye') {
      // "Discard permanently the drawn tiles bearing an Eye" (card text) — The Ring is
      // Mine! bears one too, and used to go back into the pool. A drawn special tile
      // already stays out for good, so only a standard Eye needs taking off the pile.
      if ('std' in r.ref) {
        const i = state.hunt.drawn.lastIndexOf(r.ref.std);
        if (i >= 0) state.hunt.drawn.splice(i, 1);
      }
    } else {
      returnTileToPool(state, r.ref);
    }
  }
  const face = (v: number | 'eye' | 'die') => (typeof v === 'number' ? String(v) : v === 'eye' ? 'Eye' : 'die');
  const removed = allEyes ? 0 : refs.filter((r) => r.tile.value === 'eye').length;
  // The player sees the three tiles themselves, like a Hunt draw (player request:
  // show the tiles + result, not just a silent log line).
  recordCardDraws(state, 'Challenge of the King', refs, allEyes
    ? `All three are Eyes — ${who} is eliminated.`
    : removed
      ? `${removed} Eye tile${removed === 1 ? '' : 's'} permanently removed from the Hunt Pool; the other tiles go back into it.`
      : 'No Eyes drawn — nothing is removed, and the tiles go back into the Hunt Pool.');
  // One log line per tile drawn, then one per Eye destroyed — naming The Ring Is
  // Mine! apart from a plain Eye (player reports 5y4646420q6j1c2f, 5h2q1r5r0c510k6q).
  // The rule itself (Eyes leave, the rest go back) is the popup's to explain.
  for (const r of refs) log(state, null, 'event', `Free Peoples draw ${r.tile.card ?? (r.tile.value === 'eye' ? 'an Eye' : r.tile.value === 'die' ? 'a die tile' : `a ${face(r.tile.value)}`)}`);
  if (!allEyes) {
    for (const r of refs) if (r.tile.value === 'eye') log(state, null, 'event', `${who} destroys ${r.tile.card ?? 'an Eye'}`);
  }
  return allEyes;
}

/** Draw a Hunt tile for a card effect (The Breaking of the Fellowship): returns the
 *  tile's number (a 'die' tile is rolled), or null if it's an Eye / FP-special tile.
 *  `outcome` words the result line the Hunt popup shows under the tile. */
export function drawHuntTileNumber(state: GameState, source: string, outcome: (n: number | null) => string): number | null {
  const { tile, ref } = drawTile(state);
  const isEye = tile.value === 'eye';
  const isFpSpecial = 'spec' in ref && ref.spec.startsWith('fp-');
  const n = isEye || isFpSpecial ? null
    : typeof tile.value === 'number' ? tile.value
    : withRng(state, 'huntTileDie', (rng) => rng.rollDie(6)); // 'die' tile: roll for the number
  recordCardDraws(state, source, [{ tile, ...(tile.value === 'die' && n !== null ? { rolled: n } : {}) }], outcome(n));
  // The same draw line as a Hunt draw ("Shadow draws a 3"), not a card-specific
  // "tile number 3" wording (player report 4p396o3y0p4o5z45).
  logDraw(state, tile, 0, undefined, tile.value === 'die' && n !== null ? ` and rolls a ${n}` : n === null ? ', discarded without effect' : '');
  return n;
}

/** Resolve a Hunt after the Fellowship moves while NOT on the Mordor Track. If the
 *  Shadow holds Flocks of Crebain, pause for their choice to discard it for +1 to all
 *  Hunt dice; otherwise roll immediately. */
/** `dieEnters` is false when an Event card (not an Action die) moved the Fellowship:
 *  "an Action die used to play this card is not added to the Hunt box" (Almanac,
 *  There Is Another Way). The Hunt is still rolled as normal. */
export function resolveHunt(state: GameState, dieEnters = true): void {
  const h = state.hunt;
  const level = Math.min(5, h.box);
  const bonus = h.fpDiceInBox;   // dice already in the box (before this move's die)
  if (dieEnters && !fellowshipDieSkipsHuntBox(state)) { h.fpDiceInBox += 1; h.fpDieEntering = true; } // FP die enters the Hunt Box (unless "The Last Battle")
  if (level <= 0) return;
  if (state.cards.shadow.table.includes('sh-char-16')) {
    state.pendingChoice = { owner: 'shadow', kind: 'crebain', data: { level, bonus, rerolls: huntRerolls(state) } };
    return; // defer the roll until the Shadow decides
  }
  huntRoll(state, level, bonus, huntRerolls(state));
}

/** Roll the Hunt dice (each hits on 6+ after the box bonus; 1 always fails) plus the
 *  allowed re-rolls, and draw on a success. */
function huntRoll(state: GameState, level: number, bonus: number, rerolls: number): void {
  const { successes, dice, rerollDice } = withRng(state, 'huntRoll', (rng) => {
    const faces: number[] = [], rfaces: number[] = [];
    let hits = 0;
    const failedIdx: number[] = [];
    for (let i = 0; i < level; i++) { const d = rng.rollDie(6); faces.push(d); if (d !== 1 && d + bonus >= 6) hits++; else failedIdx.push(i); }
    for (let i = 0; i < Math.min(rerolls, failedIdx.length); i++) { const d = rng.rollDie(6); rfaces.push(d); if (d !== 1 && d + bonus >= 6) hits++; }
    return { successes: hits, dice: faces, rerollDice: rfaces };
  });
  state.hunt.lastRoll = { level, bonus, dice, rerolls: rerollDice, successes, mordor: false };
  // Worded like a Combat roll — the faces, then what they needed (player report
  // 460k046t6o5f223t): each die succeeds on 6 less the box bonus, never on a 1.
  const need = Math.max(2, 6 - bonus);
  log(state, null, 'hunt', `Hunt roll: [${dice.join(' ')}] on ${need}+${rerollDice.length ? ` re-roll [${rerollDice.join(' ')}]` : ''} → ${successes} success${successes === 1 ? '' : 'es'}`,
    { level, bonus, dice, rerolls: rerollDice, successes });
  if (successes >= 1) { beginHuntDraw(state, successes, false); return; }
  // A miss: record it so the player still SEES the roll (dice + box bonus) and knows
  // the Shadow rolled and missed — not that nothing happened.
  const prev = state.hunt.draws ?? [];
  const seq = (prev.length ? prev[prev.length - 1]!.seq : 0) + 1;
  state.hunt.draws = [...prev, { seq, value: 0, damage: 0, reveal: false, onMordor: false, miss: true, roll: state.hunt.lastRoll }].slice(-16);
}

/** Resolve the Flocks of Crebain choice: optionally discard it for +1 to all Hunt
 *  dice, then make the (deferred) Hunt roll. */
export function resolveCrebain(state: GameState, use: boolean): void {
  const d = state.pendingChoice!.data as { level: number; bonus: number; rerolls: number };
  state.pendingChoice = null;
  let bonus = d.bonus;
  if (use) {
    const i = state.cards.shadow.table.indexOf('sh-char-16');
    if (i >= 0) { state.cards.shadow.table.splice(i, 1); state.cards.shadow.discard.character.push('sh-char-16'); bonus += 1; }
    log(state, null, 'hunt', 'Shadow discards Flocks of Crebain to add +1 to every Hunt die');
  }
  huntRoll(state, d.level, bonus, d.rerolls);
}

/** Resolve a step on the Mordor Track: draw a tile (advancing unless it's a Stop)
 *  and apply it — no Hunt roll. Wizard's Staff / Mithril Coat may intercept. */
export function resolveMordorStep(state: GameState, dieEnters = true): void {
  const fs = state.fellowship;
  if (fs.mordor === null) return;
  // Eye-tile damage on the Mordor Track = the dice in the Hunt Box, "including Free
  // Peoples dice PREVIOUSLY used for moving the Fellowship during the same turn"
  // (p.43). The Action die paying for THIS move is placed in the Hunt Box only after
  // the Hunt is resolved (p.41 — a die already there gives the +1, and the rulebook's
  // own example counts only earlier moves), so it must NOT count towards its own draw.
  // (Report: 5 dice in the box dealt 6 damage; 2 dealt 3.) No 5-cap here: that cap is
  // for rolled Hunt dice (p.41), and in Mordor no roll happens — so dice from earlier
  // Fellowship moves this turn do add up. (Report: 2 Shadow + 1 FP die dealt 2, not 3.)
  const level = state.hunt.box + state.hunt.fpDiceInBox;
  if (dieEnters && !fellowshipDieSkipsHuntBox(state)) { state.hunt.fpDiceInBox += 1; state.hunt.fpDieEntering = true; } // FP die enters the Hunt Box (unless "The Last Battle")
  // On the Mordor Track the tile is drawn automatically (no Hunt roll); record that.
  state.hunt.lastRoll = { level, bonus: 0, dice: [], rerolls: [], successes: level, mordor: true };
  beginHuntDraw(state, level, true);
}

/** After a −1 damage reduction (Hobbit-Guide separate, applied by the adapter; or
 *  Gollum reveal here): re-prompt with the lower damage, or finish if it hit 0. */
/** Apply the final (no-more-choices) Hunt outcome: remaining damage → Corruption,
 *  then reveal if the tile called for it. */
function finishHunt(state: GameState, damage: number, reveal: boolean): void {
  const fs = state.fellowship;
  state.pendingChoice = null;
  // The draw record is what the Hunt popup shows. Its `reveal` was the best guess at
  // draw time; by now a new Guide may have suppressed the icon (or Gollum may have
  // revealed on purpose), so record what actually happened.
  const draws = state.hunt.draws;
  if (draws?.length) draws[draws.length - 1]!.reveal = reveal;
  const before = fs.corruption;
  if (damage > 0) fs.corruption = Math.min(12, fs.corruption + damage);
  logHuntResolved(state, damage, before);
  if (reveal) beginReveal(state); // may set the revealMove choice — after clearing this one
}
/** The closing line of every Hunt: what the remaining damage cost, with the track
 *  before and after so the arithmetic can be checked (player reports 5540322n1d113g2o,
 *  0i384x5e5e3j6m2v). Not "Hunt resolved": a reveal's placement and any Stronghold tiles
 *  still follow. A reveal gets its own "The Fellowship is revealed in X" line once the
 *  figure has moved (player report 1o362m1a3w0e5658), so this is logged BEFORE
 *  beginReveal. `before` is the Corruption before this damage was added. */
function logHuntResolved(state: GameState, damage: number, before = state.fellowship.corruption): void {
  const now = state.fellowship.corruption;
  // The damage itself, not the clamped difference: 5 at 8 Corruption is 5, though the
  // track stops at 12 (player report 5g2c5e5s721x2r3f).
  log(state, null, 'hunt', damage > 0 && now > before
    ? `The Ring-bearers suffer ${damage} Corruption for using the Ring (${before} → ${now})`
    : `The Ring-bearers suffer no Corruption (${now})`);
}
/** "The Fellowship is revealed in X" — logged where the figure ends up (after the
 *  revealMove, or in place), mirroring the declaration line. */
export function logRevealed(state: GameState): void {
  const fs = state.fellowship;
  log(state, null, 'fellowship', fs.mordor !== null ? 'The Fellowship is revealed in Mordor' : `The Fellowship is revealed in ${fs.location}`);
}
/** Log one −1 step of a Hunt-damage reduction, so the running total is legible. */
function logReduce(state: GameState, from: number, why: string): void {
  log(state, null, 'hunt', `${why} — Hunt damage ${from} → ${Math.max(0, from - 1)}`);
}
/** Re-prompt the huntDamage choice if damage remains AND the FP could still reduce it
 *  (a Companion to sacrifice or a reduction ability); otherwise finish.
 *  `casualty` marks that a Companion has already been eliminated for THIS Hunt —
 *  p.42: "If the Free Peoples player takes a casualty, he must eliminate ONE
 *  Companion… any excess damage must still be taken as Corruption", so no second
 *  casualty is offered. Reduction abilities stay on the table, because p.42 also
 *  says a newly appointed Guide "may be used immediately, if applicable". */
function repromptOrFinish(state: GameState, damage: number, casualty = false): void {
  const fs = state.fellowship;
  // Preserve the tile's reveal icon, the originating card's source and any earlier
  // casualty across re-prompts. The REVEAL itself is recomputed, never carried: the
  // Guide may have changed since the last step.
  const prev = (state.pendingChoice?.data ?? { damage, reveal: false }) as HuntDamageData;
  const spent = casualty || !!prev.casualty;
  const reveal = revealDueNow(state, prev);
  if (damage > 0 && ((!spent && fs.companions.length > 0) || huntReductionAvailable(state, reveal))) {
    state.pendingChoice = { owner: 'fp', kind: 'huntDamage', data: {
      damage, reveal,
      ...(prev.revealIcon !== undefined ? { revealIcon: prev.revealIcon, numbered: !!prev.numbered } : {}),
      ...(prev.gollumReveal ? { gollumReveal: true } : {}), ...(prev.forceRandom ? { forceRandom: true } : {}),
      ...(spent ? { casualty: true } : {}), ...(prev.source ? { source: prev.source } : {}) } };
    forceRandomIfNoChoice(state);
    return;
  }
  finishHunt(state, damage, reveal);
}

/** Drop Hunt damage by 1 and re-prompt/finish — called by the adapter after it
 *  separates the Hobbit Guide (separateCompanion lives in fellowship.ts; importing
 *  it here would cycle). The Guide reassigns as part of the separation. */
export function reduceHuntDamageBySeparate(state: GameState, who?: string): void {
  const d = state.pendingChoice!.data as HuntDamageData;
  // Name the Companion who actually left. The line used to read "The Hobbit Guide
  // leaves the Fellowship…", so the log never said whether Merry or Pippin had gone
  // (player report 37425x0y2j6d545u) — the caller passes the Guide it separated.
  const name = who ? (characterDef(who)?.name ?? who) : 'The Hobbit Guide';
  logReduce(state, d.damage, `${name} leaves the Fellowship to draw off the Hunt`);
  repromptOrFinish(state, d.damage - 1);
}

/** Resolve the FP's Hunt-damage choice (PendingChoice 'huntDamage'). */
export function resolveHuntDamage(state: GameState, mode: 'corruption' | 'guide' | 'random' | 'reduceSeparate' | 'reduceReveal' | 'reduceCard', card?: string): void {
  const fs = state.fellowship;
  const d = state.pendingChoice!.data as HuntDamageData;

  // Gollum's active ability: reveal the Fellowship to reduce the damage by 1. The
  // reveal is a FULL reveal, applied at the Hunt's reveal step like any other: the FP
  // moves the Ring-bearers up to their Progress and Progress resets to 0 (p.39). It
  // used to flip `hidden` in place, so the figure never moved and the Progress was
  // never spent (player report 484g5d6e162t361o). The Almanac confirms the movement is
  // part of it — Gollum "cannot use his ability to reveal the Fellowship in Lórien …
  // due to the restriction on revealing into an unconquered Free Peoples City or
  // Stronghold", a restriction that only bites on the reveal MOVE. It is his own
  // reveal, so his ignore-the-icon ability cannot cancel it.
  if (mode === 'reduceReveal') {
    d.gollumReveal = true;
    logReduce(state, d.damage, 'Gollum, the Guide, reveals the Fellowship to lead the Hunt astray');
    repromptOrFinish(state, d.damage - 1);
    return;
  }
  // Discard an on-table reduction card (Axe and Bow / Horn of Gondor) for −1.
  if (mode === 'reduceCard') {
    // Discard the PLAYER'S chosen reducer (Axe and Bow vs Horn of Gondor is a real
    // choice — their bold keep-conditions differ); fall back to the first if unspecified.
    const i = card && ON_TABLE_HUNT_REDUCERS.has(card)
      ? state.cards.fp.table.indexOf(card)
      : state.cards.fp.table.findIndex((id) => ON_TABLE_HUNT_REDUCERS.has(id));
    if (i >= 0) {
      const id = state.cards.fp.table.splice(i, 1)[0]!;
      state.cards.fp.discard.character.push(id);
      // "Side discards X to do Y", active and present tense, like every other
      // discard-to-use card (player report 352z4n4d3c4c1q5y).
      log(state, null, 'hunt', `Free Peoples discard ${EVENT_BY_ID[id]?.name ?? id} to reduce the Hunt damage by 1 (${d.damage} → ${Math.max(0, d.damage - 1)})`);
    }
    repromptOrFinish(state, d.damage - 1);
    return;
  }
  // reduceSeparate is handled in the adapter (needs separateCompanion); it calls
  // reduceHuntDamageBySeparate. It should not reach here.

  if (mode === 'corruption') {
    if (forcedRandomOwed(state, d)) throw new Error('Foul Thing from the Deep: a random Companion must be eliminated before the Ring is used.');
    finishHunt(state, d.damage, revealDueNow(state, d)); return; // take it all as Corruption
  }
  // guide / random: eliminate exactly ONE Companion for the whole Hunt (p.42 —
  // "he must eliminate one Companion"; "any excess damage must still be taken as
  // Corruption"). A second casualty is not a legal way to soak the remainder
  // (player report: three Companions were spent on one tile).
  if (d.casualty) throw new Error('Only one Companion may be eliminated per Hunt (p.42) — any remaining damage must be taken as Corruption.');
  if (mode === 'guide' && forcedRandomOwed(state, d)) throw new Error('Foul Thing from the Deep: the casualty must be a random Companion.');
  if (fs.companions.length > 0) {
    const victim = mode === 'guide'
      ? (fs.companions.includes(fs.guide) ? fs.guide : fs.companions[0]!)
      : withRng(state, 'randomCompanion', (rng) => rng.pick(fs.companions));
    const level = eliminateCompanionInline(state, victim, d.damage, mode === 'guide' ? 'guide' : 'random');
    repromptOrFinish(state, Math.max(0, d.damage - level), true);
  } else {
    finishHunt(state, d.damage, revealDueNow(state, d));
  }
}

/** Owe a Hobbit's re-placement "as if he was just separated" (Take Them Alive!, or
 *  the Hobbit Guide separating for −1). Queues behind one already owed rather than
 *  overwriting it, so a second Hobbit leaving in the same Hunt can't erase the first. */
export function queueTakenAlive(state: GameState, entry: NonNullable<GameState['flags']['takenAlive']>): void {
  if (state.flags.takenAlive) (state.flags.takenAliveMore ??= []).push(entry);
  else state.flags.takenAlive = entry;
}

// Local copy to avoid a fellowship<->hunt import cycle at module scope.
function eliminateCompanionInline(state: GameState, id: string, damage: number, how: 'guide' | 'random'): number {
  const fs = state.fellowship;
  const i = fs.companions.indexOf(id);
  if (i < 0) return 0;
  const level = levelOf(id);
  fs.companions.splice(i, 1);
  // Meriadoc / Peregrin, "Take Them Alive!": "If he is eliminated while in the
  // Fellowship, immediately place him in play again as if he was just separated
  // from the Fellowship. This special ability cannot be used if the Fellowship is
  // on the Mordor Track." The Hunt is where the Hobbits are spent, and this path
  // eliminated them outright (player report 506t: Pippin sacrificed to a Hunt tile
  // was removed from the game instead of being put on the board). He still absorbs
  // his Level in Hunt damage — the ability replaces the elimination, not the
  // casualty. The destination is a real choice, so it is frozen here and raised as
  // the ordinary separation prompt once the Hunt has finished resolving.
  const takenAlive = (id === 'meriadoc' || id === 'peregrin') && fs.mordor === null;
  if (takenAlive) queueTakenAlive(state, { companion: id, from: fs.location, range: fs.progress + level });
  else if (!state.characters.eliminated.includes(id)) state.characters.eliminated.push(id);
  // Reassign Guide: highest-Level remaining Companion, else Gollum.
  const oldGuide = fs.guide;
  if (!fs.companions.includes(fs.guide)) {
    fs.guide = fs.companions.length
      ? fs.companions.reduce((b, c) => (levelOf(c) > levelOf(b) ? c : b), fs.companions[0]!)
      : 'gollum';
  }
  state.flags.guideChoiceOwed = true; // the FP may name a different Guide (p.38) once the Hunt is done
  // Name the casualty. The log used to say only "damage N pending (FP decision)" and
  // then go quiet, so the sacrifice was invisible (player report: "it doesn't say what
  // the FP decision was — I assume Gandalf was sacrificed because he wasn't there
  // anymore"). Companion casualties are open information, so this is a public entry.
  // Name what the casualty ACTUALLY absorbed — his Level caps it, but so does the damage
  // left (Gandalf's 3 against 1 damage absorbs 1; player report 604i1v5z0e41414o).
  // Say HOW he was chosen — the Guide taken as the casualty, or a random Companion —
  // the two read the same (player report 6u3b0u4u5v5u156z).
  // The Companion is the subject, in the active voice: "Strider sacrifices himself",
  // "Strider, drawn at random, sacrifices himself" — no "drawn at random" means the
  // Guide stepped forward (player report 384y5h3c5c1d3m0l).
  log(state, null, 'hunt', `${charLabel(id)}${how === 'guide' ? '' : ', drawn at random,'} ${takenAlive ? 'is taken alive' : 'sacrifices himself'} to absorb ${Math.min(level, damage)} Corruption`
    + (fs.guide !== oldGuide ? ` — ${charLabel(fs.guide)} becomes the Guide` : ''));
  // Horn of Gondor / Axe and Bow / Wizard's Staff leave with their Companion — the
  // Hunt casualty skipped this, so Horn of Gondor stayed on the table after Boromir
  // died to a Hunt tile (player report 6a71kow2hoom5fbc).
  pruneFellowshipOnTableCards(state);
  // Worn with Sorrow and Toil comes LAST, after the casualty and the cards that leave
  // with him are logged — it is the casualty's consequence (player reports
  // 6q6o6a2e4a3k2a08, 733j0g125g3n3r52: the discard read before the elimination).
  if (wornWithSorrowActive(state)) oweWornWithSorrow(state);
  return level;
}
// (Lives here, not in fellowship.ts, so the Hunt's own casualty path above can call
// it without a fellowship<->hunt import cycle; fellowship.ts re-exports it.)
// On-table cards that require a specific Companion to remain in the Fellowship; when
// that Companion leaves (separated/eliminated), the card is discarded (rules: the card
// stays only while its Companion is in the Fellowship).
const ONTABLE_REQUIRES: Record<string, (c: string[]) => boolean> = {
  'fp-char-06': (c) => c.includes('gimli') || c.includes('legolas'), // Axe and Bow
  'fp-char-07': (c) => c.includes('boromir'),                        // Horn of Gondor
  'fp-char-08': (c) => c.includes('gandalf-grey'),                   // Wizard's Staff
};
// The log line for each, in the card's own words (player reports 3l2d024y3z2u3l5t,
// 3a1h736a131y2043, 2g0m2o724m0s0j0z: it printed the card id and "its Companion").
const ONTABLE_WHY: Record<string, string> = {
  'fp-char-06': 'Axe and Bow is discarded — Gimli and Legolas have both left the Fellowship',
  'fp-char-07': 'Horn of Gondor is discarded — Boromir left the Fellowship',
  'fp-char-08': "Wizard's Staff is discarded — Gandalf the Grey left the Fellowship",
};
export function pruneFellowshipOnTableCards(state: GameState): void {
  const t = state.cards.fp.table;
  for (const id of Object.keys(ONTABLE_REQUIRES)) {
    const i = t.indexOf(id);
    if (i >= 0 && !ONTABLE_REQUIRES[id]!(state.fellowship.companions)) {
      t.splice(i, 1);
      state.cards.fp.discard.character.push(id);
      log(state, null, 'event', `${ONTABLE_WHY[id]!}`);
    }
  }
}

/** Card name for a character id, for log entries ("Gandalf the Grey", not "gandalf-grey"). */
const charLabel = (id: string): string => characterDef(id)?.name ?? id;

/** Worn with Sorrow and Toil: "you may also discard one of the Free Peoples player's
 *  Character Event cards from his hand (choosing it randomly) or from the table."
 *  Hand or table is the SHADOW's choice (report 3r2z092k3w6c475c — it used to take
 *  from the hand whenever it held one). The "you may" is still auto-applied (always
 *  to the Shadow's benefit). The options are: 'hand' (a random Character card from
 *  the hidden hand), or a specific tabled Character card. */
export function wornWithSorrowOptions(state: GameState): Array<'hand' | string> {
  const cards = state.cards.fp;
  const isChar = (id: string) => EVENT_BY_ID[id]?.deck === 'Character';
  // A face-down card in a redacted view still shows its back, which is public: the
  // Shadow's own view must offer the same "from the hand" option the server does.
  const inHand = (id: string) => id === 'hidden-character' || isChar(id);
  return [...(cards.hand.some(inHand) ? ['hand'] : []), ...cards.table.filter(isChar)];
}

/** A Companion casualty under Worn with Sorrow and Toil: discard now when there is
 *  nothing to choose (only the hand, or a single tabled card and an empty hand),
 *  otherwise owe the Shadow the pick once the Hunt has resolved (`advance`). */
function oweWornWithSorrow(state: GameState): void {
  const opts = wornWithSorrowOptions(state);
  // (While following, owed with one option too: the card's "you may" is asked; followOptions.noEffectChoices.)
  if (opts.length === 1 && !followOptions.noEffectChoices) resolveWornWithSorrow(state, opts[0]!);
  else if (opts.length >= 1) state.flags.wornWithSorrowOwed = (state.flags.wornWithSorrowOwed ?? 0) + 1;
}

/** Carry out a Worn with Sorrow and Toil discard: `pick` is 'hand' or a tabled card id. */
export function resolveWornWithSorrow(state: GameState, pick: 'hand' | string): void {
  const cards = state.cards.fp;
  const isChar = (id: string) => EVENT_BY_ID[id]?.deck === 'Character';
  if (pick === 'hand') {
    const handChars = cards.hand.filter(isChar);
    if (!handChars.length) return;
    const card = withRng(state, 'randomCard', (rng) => rng.pick(handChars));
    cards.hand.splice(cards.hand.indexOf(card), 1);
    // A card discarded from a HAND is discarded face down (p.22): the owner sees
    // which one went (so a vanished card is not a mystery — player report: "two
    // cards in my hand disappeared"), the opponent sees only that a Character card
    // did (player report 3i3v4o2a2w5y3e15). Same treatment as hand-limit discards.
    (cards.discardFaceDown ??= []).push(card);
    // The card that forced it in a trailing parenthetical, like every other triggered
    // effect (player report 2u035b681r620p72).
    log(state, 'fp', 'event', `Free Peoples randomly discard ${EVENT_BY_ID[card]?.name ?? card} (Worn with Sorrow and Toil)`);
    state.log[state.log.length - 1]!.card = card;
    log(state, null, 'event', 'Free Peoples discard a random Character card (Worn with Sorrow and Toil)');
    return;
  }
  const ti = cards.table.indexOf(pick);
  if (ti < 0 || !isChar(pick)) return;
  cards.table.splice(ti, 1);
  cards.discard.character.push(pick);
  log(state, null, 'event', `Shadow discards ${EVENT_BY_ID[pick]?.name ?? pick} from the Free Peoples' table (Worn with Sorrow and Toil)`);
  state.log[state.log.length - 1]!.card = pick;
}
