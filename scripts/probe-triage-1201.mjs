#!/usr/bin/env vite-node
// probe-triage-1201.mjs — player report u4sk4hbvc4vjzrz3: "Paths of the Woses is broken.
// It isn't letting me play it even though I control MT and Rohan is at war."
//
// The card's targets required the WHOLE Rohan Army to fit beside the Minas Tirith
// garrison. Late in a long game both are big, so the card had no target and could not be
// played at all. The stacking limit is settled at the end of the action (p.26), as for an
// Army die, and a card move may split the Army (p.28): the card plays, the player sends
// what they like, and any excess is theirs to remove.
import { Rng } from 'digital-boardgame-framework';
import { createGame } from '../src/engine/setup.ts';
import { startGame, wotrAdapter } from '../src/adapter/wotrAdapter.ts';
import { chooseAction } from '../src/ai/wotrAI.ts';

let failures = 0;
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
};
const board = (rohan, gondor) => {
  const s = startGame(createGame({ seed: 23 }));
  s.phase = 'actionResolution'; s.currentPlayer = 'fp'; s.pendingChoice = null;
  s.dice.fp = ['army']; s.dice.shadow = [];
  s.nations.rohan.active = true; s.nations.rohan.step = 0;
  s.nations.gondor.active = true; s.nations.gondor.step = 0;
  s.regions['edoras'].units = { rohan: { regular: rohan, elite: 0 } };
  s.regions['minas-tirith'].units = { gondor: { regular: gondor, elite: 0 } };
  s.cards.fp.hand = ['fp-str-11'];
  // only the Armies under test stand in Rohan
  for (const r of ['fords-of-isen', 'helms-deep', 'westemnet', 'folde', 'eastemnet']) { s.regions[r].units = {}; s.regions[r].leaders = 0; }
  return s;
};
const units = (s, r) => Object.values(s.regions[r].units).reduce((t, u) => t + u.regular + u.elite, 0);
const playCard = (s) => wotrAdapter.legalActions(s, 'fp').find((a) => a.kind === 'playEvent' && a.cardId === 'fp-str-11');
const target = (s) => wotrAdapter.legalActions(s, 'fp').find((a) => a.kind === 'eventTarget' && a.from === 'edoras' && a.to === 'minas-tirith');

console.log('\n=== Paths of the Woses plays when the Army will not all fit at Minas Tirith ===');
{
  const s0 = board(6, 7);
  const p = playCard(s0);
  check('the card is offered with 6 Rohan units and 7 already in Minas Tirith', !!p);
  if (p) {
    let s = wotrAdapter.applyAction(s0, p, 'fp');
    const t = target(s);
    check('Edoras → Minas Tirith is a target', !!t);
    // the part that fits: nothing to remove
    const part = wotrAdapter.applyAction(s, { ...t, move: { units: { rohan: { regular: 3 } } } }, 'fp');
    check('sending 3 of the 6 lands 10 in Minas Tirith', units(part, 'minas-tirith') === 10 && units(part, 'edoras') === 3,
      `MT ${units(part, 'minas-tirith')}, Edoras ${units(part, 'edoras')}`);
    check('and nobody is asked to remove anything', part.pendingChoice?.kind !== 'removeExcess', JSON.stringify(part.pendingChoice?.kind));
    // the whole Army: the owner trims the excess, as after an Army die's move
    const whole = wotrAdapter.applyAction(s, t, 'fp');
    check('sending all 6 asks the Free Peoples which 3 to remove',
      whole.pendingChoice?.kind === 'removeExcess' && whole.pendingChoice.owner === 'fp' && whole.pendingChoice.data.region === 'minas-tirith',
      JSON.stringify(whole.pendingChoice));
  }
}

console.log('\n=== It still needs Rohan At War and a free destination ===');
{
  const s = board(6, 7); s.nations.rohan.step = 1;
  check('not offered while Rohan is not At War', !playCard(s));
  const b = board(6, 0); b.regions['minas-tirith'].units = { sauron: { regular: 3, elite: 0 } };
  check('never offered INTO Minas Tirith while a Shadow Army stands there', !wotrAdapter.legalActions(b, 'fp').some((a) => a.kind === 'eventTarget' && a.to === 'minas-tirith'));
}

console.log('\n=== The AI plays it only when the whole Army fits ===');
{
  const plays = (rohan, gondor) => {
    const s = board(rohan, gondor);
    const a = chooseAction(s, 'fp', wotrAdapter.legalActions(s, 'fp'), new Rng(7));
    return a.kind === 'playEvent' && a.cardId === 'fp-str-11';
  };
  check('played when the whole Army fits (4 + 5)', plays(4, 5));
  check('not into an over-stack (6 + 7)', !plays(6, 7));
  // two Rohan Armies, one of which fits: the card is played and that one marches
  let s = board(6, 7); s.regions['folde'].units = { rohan: { regular: 2, elite: 0 } };
  const a = chooseAction(s, 'fp', wotrAdapter.legalActions(s, 'fp'), new Rng(7));
  if (a.kind === 'playEvent' && a.cardId === 'fp-str-11') {
    s = wotrAdapter.applyAction(s, a, 'fp');
    const t = chooseAction(s, 'fp', wotrAdapter.legalActions(s, 'fp'), new Rng(7));
    check('with a second, smaller Army it sends the one that fits', t.kind === 'eventTarget' && t.from === 'folde', JSON.stringify(t));
  } else console.log('  (card not played with the small Army available — nothing to check)');
}

console.log(failures ? `\n${failures} FAILURE(S)` : '\nall ok');
process.exit(failures ? 1 : 0);
