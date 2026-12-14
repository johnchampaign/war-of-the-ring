#!/usr/bin/env vite-node
// probe-ai-1214c.mjs — Advantageous Position at a Fortification (report bpm3d8v1tgt8biok, 2026-12-14).
// bpm3d8v1tgt8biok: played in the first round at the Fords of Isen, where the attacker already hits only on 6s.
import { Rng } from 'digital-boardgame-framework';
import { createGame } from '../src/engine/setup.ts';
import { startGame } from '../src/adapter/wotrAdapter.ts';
import { chooseAction } from '../src/ai/wotrAI.ts';

let failures = 0;
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
};
const show = (a) => JSON.stringify(a).slice(0, 140);
const fresh = () => { const s = startGame(createGame({ seed: 4 })); s.phase = 'actionResolution'; s.currentPlayer = 'fp'; s.pendingChoice = null; return s; };
// Saruman's Army attacks Rohan's at the Fords of Isen (a Fortification); the Free Peoples hold Advantageous Position.
const fords = (round) => {
  const s = fresh();
  s.regions['fords-of-isen'].units = { rohan: { regular: 3, elite: 1 } }; s.regions['fords-of-isen'].leaders = 1; s.regions['fords-of-isen'].characters = [];
  s.regions['orthanc'].units = { isengard: { regular: 5, elite: 2 } }; s.regions['orthanc'].characters = [];
  s.pendingCombat = { attacker: 'shadow', defender: 'fp', from: 'orthanc', to: 'fords-of-isen', round, fortified: true,
    step: 'defenderCard', attackerCard: null, defenderCard: null, atkHits: 0, defHits: 0 };
  s.pendingChoice = { owner: 'fp', kind: 'combatCard' };
  s.cards.fp.hand = ['fp-str-20'];
  return chooseAction(s, 'fp', [{ kind: 'playCombatCard', cardId: 'fp-str-20' }, { kind: 'playCombatCard', cardId: null }], new Rng(1));
};
console.log('\n=== Advantageous Position waits out the first round at the Fords of Isen ===');
{
  const a = fords(0);
  check('first round, the attacker on 6s already: card kept', a.cardId === null, show(a));
}
console.log(failures ? `\n${failures} FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
