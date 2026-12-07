#!/usr/bin/env vite-node
// probe-ai-1206.mjs — five Free Peoples AI reports from one playtester, 2026-12-06.
//  u9n5tlpyfxsvmy41: Gandalf the Grey sacrificed to the Hunt with the Wizard's Staff
//    still on the table, which then went to the discard pile with him.
//  33cvnu5qx834ecl2: Help Unlooked For played with one Regular against ten units.
//  y8goiziqkbfoa995: an attack from Erebor counted four Dwarves that were not At War
//    and could not join it; one North Regular went in alone.
//  c9fcvvwlkh391rf2: Progress 2 in Hollin, Dimrill Dale in reach past Moria, no declare.
//  7pr4b83n282x62sh: in a besieged Lórien with no Progress, no in-place declare to heal.
import { Rng } from 'digital-boardgame-framework';
import { createGame } from '../src/engine/setup.ts';
import { startGame, wotrAdapter } from '../src/adapter/wotrAdapter.ts';
import { chooseAction } from '../src/ai/wotrAI.ts';

let failures = 0;
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
};
const show = (a) => JSON.stringify(a).slice(0, 140);
const fresh = () => {
  const s = startGame(createGame({ seed: 4 }));
  s.phase = 'actionResolution'; s.currentPlayer = 'fp'; s.pendingChoice = null;
  return s;
};

console.log('\n=== The Wizard\'s Staff is not thrown away with Gandalf ===');
{
  const hunt = (staff) => {
    const s = fresh();
    s.fellowship.corruption = 2;
    if (staff) s.cards.fp.table = ['fp-char-08'];
    s.pendingChoice = { owner: 'fp', kind: 'huntDamage', data: { damage: 2 } };
    return chooseAction(s, 'fp', ['guide', 'random', 'corruption'].map((mode) => ({ kind: 'huntDamage', mode })), new Rng(1));
  };
  check('a 2-point hit with the Staff on the table: Gandalf is not the casualty', hunt(true).mode !== 'guide', show(hunt(true)));
  check('the same hit without the Staff: Gandalf still goes, for Gandalf the White', hunt(false).mode === 'guide', show(hunt(false)));
}

console.log('\n=== Help Unlooked For waits for an Army that can win ===');
{
  const s = fresh();
  s.nations.north.step = 0; s.nations.north.active = true; s.nations.sauron.step = 0; s.nations.sauron.active = true;
  const wr = s.regions['woodland-realm'];
  s.regions['old-forest-road'].units = { north: { regular: 1, elite: 0 } }; s.regions['old-forest-road'].leaders = 1;
  wr.siegeBox = { units: { elves: { regular: 1, elite: 0 } }, leaders: 0, nazgul: 0, characters: [] };
  wr.units = { sauron: { regular: 7, elite: 3 } }; wr.besieged = true;
  s.dice.fp = ['event']; s.cards.fp.hand = ['fp-str-10'];
  const legal = wotrAdapter.legalActions(s, 'fp');
  const a = chooseAction(s, 'fp', legal, new Rng(1));
  check('the card is playable here', legal.some((x) => x.kind === 'playEvent' && x.cardId === 'fp-str-10'));
  check('one Regular against ten: the card stays in hand', !(a.kind === 'playEvent' && a.cardId === 'fp-str-10'), show(a));
}

console.log('\n=== Only Nations At War count toward an attack ===');
{
  const s = fresh();
  s.nations.north.step = 0; s.nations.north.active = true; s.nations.dwarves.step = 2; s.nations.dwarves.active = true;
  s.nations.southrons.step = 0; s.nations.southrons.active = true;
  s.regions['erebor'].units = { dwarves: { regular: 1, elite: 3 }, north: { regular: 1, elite: 0 } }; s.regions['erebor'].leaders = 3;
  s.regions['dale'].units = { southrons: { regular: 2, elite: 0 } }; s.regions['dale'].leaders = 0; s.regions['dale'].control = 'shadow';
  s.dice.fp = ['armyMuster'];
  const legal = wotrAdapter.legalActions(s, 'fp').filter((x) => x.kind === 'attack' || x.kind === 'skipDie' || x.kind === 'pass');
  const a = chooseAction(s, 'fp', legal, new Rng(1));
  check('the attack on Dale is offered', legal.some((x) => x.kind === 'attack' && x.from === 'erebor' && x.to === 'dale'));
  check('one North Regular (the Dwarves not At War) against two: no attack', !(a.kind === 'attack' && a.from === 'erebor'), show(a));
}

const fellowshipAt = (loc, progress, corruption) => {
  const s = fresh();
  s.phase = 'fellowship';
  s.fellowship.location = loc; s.fellowship.progress = progress; s.fellowship.corruption = corruption;
  return s;
};

console.log('\n=== The Fellowship declares past Moria when it can ===');
{
  const s = fellowshipAt('hollin', 2, 1);
  const a = chooseAction(s, 'fp', wotrAdapter.legalActions(s, 'fp'), new Rng(1));
  check('Progress 2 in Hollin: declared in Dimrill Dale', a.kind === 'declareFellowship' && a.target === 'dimrill-dale', show(a));
}

console.log('\n=== A free in-place declare in a Free Peoples Stronghold ===');
{
  const s = fellowshipAt('lorien', 0, 2);
  const lo = s.regions['lorien'];
  lo.siegeBox = { units: lo.units, leaders: lo.leaders, nazgul: 0, characters: [] };
  lo.units = { sauron: { regular: 7, elite: 3 } }; lo.leaders = 0; lo.nazgul = 2; lo.besieged = true;
  const a = chooseAction(s, 'fp', wotrAdapter.legalActions(s, 'fp'), new Rng(1));
  check('besieged Lórien, Corruption 2, no Progress: declared in place', a.kind === 'declareFellowship' && a.target === 'lorien', show(a));
}

console.log(failures ? `\n${failures} FAILURE(S)` : '\nall checks passed');
process.exit(failures ? 1 : 0);
