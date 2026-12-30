// Take-backs in online games between two people. Off unless the game was created with
// undoRule 'ask': then a player may ask to take back their own latest steps, and the
// opponent allows or refuses (John, 2026-12-30; player report j1nlrn5p728dd580; the
// same rule as Star Wars Rebellion). docs/online-undo.md.
//
// What may be taken back is decided when a step is PLAYED, by comparing the state before
// and after it (whyFinal): a step that rolled dice or drew a Hunt tile, drew or looked at
// a card, or showed either player anything hidden is final, and so is everything before
// it. The check looks at what changed, not at a list of actions, so a new card is covered
// without being added here. When in doubt it says final.
//
// The state keeps only the TRAIL (who did what, and whether it is final). The earlier
// position itself comes from the server's stored snapshots, found by `undoHead`, the id
// of the last step in them (functions/_lib/undo.ts).
import type { GameState, Side, UndoFinalReason, UndoOffer, UndoStep } from '../engine/types';
import type { WotrAction } from './wotrAction';
import { EVENT_BY_ID } from '../engine/data';
import { log, sideDoes, sideName } from '../engine/log';
import { redactStateForViewer } from './redact';

/** Steps remembered. The server keeps 20 snapshots, and a request or an answer uses one
 *  too, so this stays well inside that. */
export const UNDO_TRAIL_MAX = 10;

const SIDES: Side[] = ['fp', 'shadow'];

/** Cards only their owner knows: the hand, hand-limit discards (face down), and a Combat
 *  card committed but not yet revealed. */
function hiddenCards(s: GameState, side: Side): string[] {
  const pc = s.pendingCombat;
  const committed = pc && (pc.step === 'attackerCard' || pc.step === 'defenderCard')
    ? [pc.attacker === side ? pc.attackerCard : null, pc.defender === side ? pc.defenderCard : null] : [];
  return [...s.cards[side].hand, ...(s.cards[side].discardFaceDown ?? []), ...committed.filter((c): c is string => !!c)];
}

const drawPile = (s: GameState, side: Side): string[] => [...s.cards[side].draw.character, ...s.cards[side].draw.strategy];

/** Every Event card id in a value, wherever it sits. */
function cardsIn(v: unknown): Set<string> {
  const out = new Set<string>();
  const walk = (x: unknown): void => {
    if (typeof x === 'string') { if (EVENT_BY_ID[x]) out.add(x); }
    else if (Array.isArray(x)) x.forEach(walk);
    else if (x && typeof x === 'object') Object.values(x).forEach(walk);
  };
  walk(v);
  return out;
}

/** The cards a seat can see, leaving out its own draw piles: the view lists what is left
 *  in them, so a card looked at there would not count as new. */
function visibleCards(s: GameState, seat: Side): Set<string> {
  const v = redactStateForViewer(s, seat);
  for (const side of SIDES) v.cards[side].draw = { character: [], strategy: [] };
  return cardsIn(v);
}

/** Why a step can't be taken back, or undefined when it can. */
export function whyFinal(before: GameState, after: GameState): UndoFinalReason | undefined {
  if (after.winner) return 'over';
  if (before.rngState !== after.rngState) return 'dice';
  // Mithril Coat's "keep the drawn tile": drawn earlier, shown to the Shadow only now.
  if ((after.hunt.draws?.at(-1)?.seq ?? 0) > (before.hunt.draws?.at(-1)?.seq ?? 0)) return 'dice';
  for (const side of SIDES) {
    const left = new Set(drawPile(after, side));
    if (drawPile(before, side).some((c) => !left.has(c))) return 'cards';
  }
  // A card left a hand, or was turned up.
  for (const side of SIDES) {
    const still = new Set(hiddenCards(after, side));
    if (hiddenCards(before, side).some((c) => !still.has(c))) return 'shown';
  }
  // Anything else either seat can see now and could not before.
  for (const seat of SIDES) {
    const had = visibleCards(before, seat);
    for (const c of visibleCards(after, seat)) if (!had.has(c)) return 'shown';
  }
  return undefined;
}

/** Record a step just played. Called by the adapter on its own fresh copy `after`. */
export function trackStep(before: GameState, after: GameState, action: WotrAction, side: Side): void {
  // A preference is not a move: the page sends it by itself, so it neither counts as a
  // step nor answers a request.
  if (after.undoRule !== 'ask' || action.kind === 'setPreference') return;
  // Playing on answers an open request: the position it was about is gone.
  delete after.undoRequest;
  const id = (before.undoSeq ?? 0) + 1;
  const stop = whyFinal(before, after);
  const step: UndoStep = { id, prev: before.undoHead ?? 0, side, action, ...(stop ? { stop } : {}) };
  after.undoSeq = id;
  after.undoHead = id;
  after.undoTrail = [...(before.undoTrail ?? []), step].slice(-UNDO_TRAIL_MAX);
}

/** What `side` could ask for now: its own latest steps, newest first, back to the first
 *  one that is final or the opponent's. */
export function undoOffer(s: GameState, side: Side): UndoOffer | undefined {
  if (s.undoRule !== 'ask' || s.winner || s.undoRequest) return undefined;
  const trail = s.undoTrail ?? [];
  if (s.undoRefusedAt !== undefined && s.undoRefusedAt === (s.undoHead ?? 0)) return { steps: [], blocked: 'refused' };
  const steps: unknown[] = [];
  for (let i = trail.length - 1; i >= 0 && trail[i]!.side === side && !trail[i]!.stop; i--) steps.push(trail[i]!.action);
  if (steps.length) return { steps };
  const last = trail[trail.length - 1];
  return { steps, blocked: !last ? 'none' : last.side !== side ? 'opponent' : last.stop ?? 'none' };
}

/** An action as the opponent may hear of it: a card still hidden loses its name. */
function forOpponent(s: GameState, side: Side, action: unknown): unknown {
  const secret = new Set(hiddenCards(s, side));
  return JSON.parse(JSON.stringify(action), (_k, v) => (typeof v === 'string' && secret.has(v) ? 'hidden' : v));
}

/** Ask to take back the last `count` steps. Mutates `s`; returns why not, or null. */
export function askUndo(s: GameState, side: Side, count: number): string | null {
  if (s.undoRequest) return 'There is already an undo request.';
  const offer = undoOffer(s, side);
  if (!offer || !Number.isInteger(count) || count < 1 || count > offer.steps.length) return 'That can no longer be taken back.';
  const steps = (s.undoTrail ?? []).slice(-count);
  s.undoRequest = { by: side, to: steps[0]!.prev, steps: steps.map((x) => forOpponent(s, side, x.action)) };
  return null;
}

/** The opponent refused, or the asker changed their mind. Either way that position can't
 *  be asked about again, so nobody can be pestered. Mutates `s`; returns why not, or null. */
export function closeUndo(s: GameState, side: Side, how: 'refuse' | 'withdraw'): string | null {
  const r = s.undoRequest;
  if (!r || (how === 'refuse') !== (r.by !== side)) return 'There is no undo request to answer.';
  delete s.undoRequest;
  s.undoRefusedAt = s.undoHead ?? 0;
  return null;
}

/** Turn the stored position `earlier` into the game's next one, after `now`'s request was
 *  allowed. Mutates and returns `earlier`. */
export function restoreFor(earlier: GameState, now: GameState): GameState {
  const r = now.undoRequest!;
  // Step ids are never reused, or a later undo could find an abandoned position.
  earlier.undoSeq = now.undoSeq;
  earlier.undoCount = (now.undoCount ?? 0) + 1;
  delete earlier.undoRequest;
  delete earlier.undoRefusedAt;
  // A preference set since is the player's standing wish, not part of the move.
  if (now.prefs) earlier.prefs = now.prefs;
  const n = r.steps.length;
  log(earlier, null, 'undo', `${sideDoes(r.by, 'take')} back ${n === 1 ? 'a step' : `${n} steps`} (${sideName(r.by === 'fp' ? 'shadow' : 'fp')} agreed)`);
  return earlier;
}
