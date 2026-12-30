// Per-seat redaction (viewFor). Hides what a viewer must not know: the opponent's
// Event-card hand + draw piles, the RNG state, and the *contents* of a pending
// choice that belongs to the opponent. The Fellowship's Progress and last-known
// position are PUBLIC in WotR (both on the board), so they aren't redacted. Log
// is default-deny: public entries + the viewer's own side-tagged entries only.
// At game over, everything is revealed (no hidden-info-dependent client scoring,
// but faithful + future-proof).
import type { GameState, Side } from '../engine/types';
import { EVENT_BY_ID } from '../engine/data';
import { undoOffer } from './undo';

export function redactStateForViewer(state: GameState, viewer: Side | null): GameState {
  const v: GameState = JSON.parse(JSON.stringify(state));
  v.rngState = 0; // never expose the RNG (it determines future Hunt draws / rolls)
  // The Shadow AI's campaign roll: the FP player must not learn the opening plan.
  if (viewer !== 'shadow') delete v.shadowPlanRoll;
  // Take-backs: the trail names cards still held, so each seat gets only its own offer.
  delete v.undoTrail; delete v.undoSeq; delete v.undoHead; delete v.undoRefusedAt;
  const offer = viewer ? undoOffer(state, viewer) : undefined;
  if (offer) v.undoOffer = offer;

  if (state.winner) return v; // game over — reveal all (rng stays hidden, irrelevant)

  // Your OWN draw piles. Which cards are left in them is knowable (the deck minus the
  // cards you have seen), but their ORDER is the shuffle: face down on the tabletop,
  // and it would tell you exactly what you draw next. The loop below skips the viewer
  // (their own HAND is theirs to see), which used to hand over both piles in draw
  // order. Sorted, they keep what is left and lose what comes next.
  if (viewer) {
    v.cards[viewer].draw.character = [...state.cards[viewer].draw.character].sort();
    v.cards[viewer].draw.strategy = [...state.cards[viewer].draw.strategy].sort();
  }

  for (const side of ['fp', 'shadow'] as Side[]) {
    if (side === viewer) continue;
    // The DECK (Character vs Strategy) of each held card is public on the tabletop —
    // the card backs differ — so keep it (player report: "6 Character cards is very
    // different than 6 Strategy cards"). The identity stays hidden.
    v.cards[side].hand = state.cards[side].hand.map((id) => (EVENT_BY_ID[id]?.deck === 'Character' ? 'hidden-character' : 'hidden-strategy'));
    v.cards[side].draw.character = v.cards[side].draw.character.map(() => 'hidden');
    v.cards[side].draw.strategy = v.cards[side].draw.strategy.map(() => 'hidden');
    // Face-down (hand-limit) discards: deck type is public, identity is not.
    if (v.cards[side].discardFaceDown) v.cards[side].discardFaceDown = state.cards[side].discardFaceDown!.map((id) => (EVENT_BY_ID[id]?.deck === 'Character' ? 'hidden-character' : 'hidden-strategy'));
  }

  // A pending choice belonging to the opponent: keep a non-leaky "opponent is
  // choosing" indicator (owner + kind), strip its payload.
  if (v.pendingChoice && viewer != null && v.pendingChoice.owner !== viewer) {
    v.pendingChoice = { owner: v.pendingChoice.owner, kind: v.pendingChoice.kind };
  }

  // Combat-card DECLARATION is OPEN per RAW (p.29): "the attacker declares whether
  // he wants to use a Combat card ... then the defender declares ...; cards are
  // chosen secretly, then revealed simultaneously." So the second chooser must know
  // WHETHER the first is playing a card (the declaration) — the defender often bases
  // his own play on it — while the card's IDENTITY stays secret until the reveal.
  // While either side is still selecting (attackerCard / defenderCard steps), replace
  // the opponent's committed-but-unrevealed card with a face-down marker ('hidden')
  // rather than erasing it. Once the round begins (both locked), they're public.
  if (v.pendingCombat && viewer != null && (v.pendingCombat.step === 'attackerCard' || v.pendingCombat.step === 'defenderCard')) {
    // The marker names the card's DECK, as a hand card's does: a card played face down
    // still shows its back, which is how the battle window can draw that back (player
    // report 2c0n1q5b1m371g72).
    const faceDown = (id: string | null | undefined) => (!id ? null : EVENT_BY_ID[id]?.deck === 'Character' ? 'hidden-character' : 'hidden-strategy');
    if (viewer !== v.pendingCombat.attacker) v.pendingCombat.attackerCard = faceDown(v.pendingCombat.attackerCard);
    if (viewer !== v.pendingCombat.defender) v.pendingCombat.defenderCard = faceDown(v.pendingCombat.defenderCard);
    // The engine moves a card to its owner's discard pile the moment it is committed, and
    // that pile is open: the defender could read the attacker's face-down card there. It
    // stays out of the pile until the reveal.
    for (const [side, id] of [[state.pendingCombat!.attacker, state.pendingCombat!.attackerCard], [state.pendingCombat!.defender, state.pendingCombat!.defenderCard]] as const) {
      if (!id || side === viewer) continue;
      const pile = v.cards[side].discard[EVENT_BY_ID[id]?.deck === 'Character' ? 'character' : 'strategy'];
      const i = pile.lastIndexOf(id);
      if (i >= 0) pile.splice(i, 1);
    }
  }

  // Log: public entries + the viewer's own secret ones (log-format v2: `secret`
  // governs visibility; side-private entries carry secret:true from engine/log.ts).
  v.log = v.log.filter((e) => !e.secret || e.side === viewer);
  return v;
}
