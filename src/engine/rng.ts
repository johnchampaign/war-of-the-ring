// RNG helper: rehydrate the framework Rng from the serialized state, run a body
// that uses it, then write the advanced state back. Keeps all randomness
// deterministic and serialized in GameState.rngState.
import { Rng } from 'digital-boardgame-framework';
import type { GameState } from './types';

/** What a random draw is for. Every in-game use of the RNG names one, so a tool
 *  layered on the engine (a log, a tabletop companion that reads the physical dice)
 *  has a single place to see each kind of roll: wrap or replace `withRng` below and
 *  switch on the label. The labels change nothing in play.
 *
 *  Not covered here, because they use no RNG at the moment they happen:
 *  - Event-card draws take the top of a deck shuffled once at setup
 *    (`drawEventCards` in phases.ts, `drawCard` in handlers/index.ts).
 *  - The opening shuffles themselves (`createGame` in setup.ts, a fresh seeded Rng). */
export type RandomEvent =
  /** The Action dice roll at the start of a turn. */
  | 'actionDice'
  /** A Combat roll, with its Leader re-roll in the same draw. */
  | 'combatRoll'
  /** A Combat card's own dice: Sudden Strike, Charge, Durin's Bane, Onslaught, an additional attack. */
  | 'combatCardDice'
  /** An Event card's dice (Athelas, attacks on an Army, and the like). */
  | 'eventDice'
  /** The Hunt roll, with its re-rolls. */
  | 'huntRoll'
  /** Drawing a tile from the Hunt Pool. */
  | 'huntTile'
  /** The die rolled for a die-valued Hunt tile. */
  | 'huntTileDie'
  /** A Companion picked at random (a random Hunt casualty, Lure of the Ring). */
  | 'randomCompanion'
  /** A card taken from a hand at random. */
  | 'randomCard';

export function withRng<T>(state: GameState, _event: RandomEvent, body: (rng: Rng) => T): T {
  const rng = Rng.fromState(state.rngState);
  const result = body(rng);
  state.rngState = rng.serialize();
  return result;
}
