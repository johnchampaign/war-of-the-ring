#!/usr/bin/env vite-node
// probe-facedown-discard.mjs — a Combat card committed face down must not be readable
// anywhere in the other seat's view. The engine puts it in its owner's (open) discard pile
// at once, and the defender could read it there before answering (found 2026-12-30).
import { createGame } from '../src/engine/setup.ts';
import { startGame, wotrAdapter } from '../src/adapter/wotrAdapter.ts';
import { chooseAction } from '../src/ai/wotrAI.ts';
import { Rng } from 'digital-boardgame-framework';

let seen = 0, leaks = 0, ownMissing = 0, unrevealed = 0;
for (let seed = 1; seed <= 6; seed++) {
  let s = startGame(createGame({ seed }));
  const rng = new Rng(seed);
  for (let i = 0; i < 4000 && !s.winner; i++) {
    const actor = wotrAdapter.currentActor(s);
    const pc = s.pendingCombat;
    const view = wotrAdapter.viewFor(s, actor);
    if (pc?.step === 'defenderCard' && pc.attackerCard) {
      seen++;
      if (JSON.stringify(wotrAdapter.viewFor(s, pc.defender)).includes(`"${pc.attackerCard}"`)) leaks++;
      if (!JSON.stringify(wotrAdapter.viewFor(s, pc.attacker).cards[pc.attacker].discard).includes(pc.attackerCard)) ownMissing++;
    }
    const before = pc?.step === 'defenderCard' ? pc.attackerCard : null;
    const side = pc?.attacker;
    s = wotrAdapter.applyAction(s, chooseAction(view, actor, wotrAdapter.legalActions(view, actor), rng), actor);
    // Once both cards are locked in, the card is open again.
    if (before && s.pendingCombat?.step !== 'defenderCard' && !JSON.stringify(wotrAdapter.viewFor(s, side === 'fp' ? 'shadow' : 'fp').cards[side].discard).includes(before)) unrevealed++;
  }
}
console.log({ seen, leaks, ownMissing, unrevealed });
const ok = seen > 20 && !leaks && !ownMissing && !unrevealed;
console.log(ok ? 'all ok' : 'FAILED');
process.exit(ok ? 0 : 1);
