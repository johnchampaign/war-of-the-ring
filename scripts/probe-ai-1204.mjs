#!/usr/bin/env vite-node
// probe-ai-1204.mjs — Gandalf the White and weak Armies (report usbyp13ftve00rym), and
//  Minas Tirith's garrison after a win next door (report 1zp3b5jd1fucxkkx), and the Grey
//  Havens' Elves wandering after a far target (report ovvqr38c2w4nls4k).
//  "I have killed GTW twice now when he was with a lone reg in Carrock." A Companion scored
//  18 for joining any Free Peoples Army, however weak and however close the Shadow, and
//  nothing made him leave one. Now nobody joins an Army a nearby Shadow Army outweighs two
//  to one, and Gandalf the White or Aragorn walks out of one for safer ground.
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

// Gandalf the White at `gtw`; one North Regular in the Carrock; five Sauron Regulars in
// the Eagles' Eyrie next door, Sauron at War.
const at = (gtw) => {
  const s = startGame(createGame({ seed: 4 }));
  s.phase = 'actionResolution'; s.currentPlayer = 'fp'; s.pendingChoice = null;
  s.nations.sauron.step = 0; s.nations.sauron.active = true;
  // Every other Free Peoples Army off the board and every Nation awake, so no other
  // region tempts him (joining an Army, rousing a Nation).
  for (const r of Object.values(s.regions)) for (const n of ['dwarves', 'elves', 'gondor', 'north', 'rohan']) delete r.units[n];
  for (const n of ['dwarves', 'elves', 'gondor', 'north', 'rohan']) s.nations[n].active = true;
  s.regions['carrock'].units = { north: { regular: 1, elite: 0 } };
  s.regions['eagles-eyrie'].units = { sauron: { regular: 5, elite: 0 } };
  s.characters.eliminated = [...(s.characters.eliminated ?? []), 'gandalf-grey'];
  s.fellowship.companions = s.fellowship.companions.filter((c) => c !== 'gandalf-grey');
  s.regions[gtw].characters = [...(s.regions[gtw].characters ?? []), 'gandalf-white'];
  s.characters.inPlay['gandalf-white'] = gtw; s.characters.entered.push('gandalf-white');
  s.cards.fp.hand = [];
  s.dice.fp = ['character']; s.dice.shadow = ['army'];
  return s;
};
// His moves, plus keeping the die: the choice is where he goes, or whether he stays.
const gtwMoves = (legal) => legal.filter((x) => (x.kind === 'moveCharacter' && (x.chars ?? [x.char]).includes('gandalf-white')) || x.kind === 'skipDie');

console.log('\n=== Gandalf the White with a lone Regular in the Carrock leaves ===');
{
  const s = at('carrock');
  const legal = wotrAdapter.legalActions(s, 'fp');
  const moves = gtwMoves(legal);
  const a = chooseAction(s, 'fp', moves, new Rng(5));
  check('a Character die moves him out', moves.length > 1 && a.kind === 'moveCharacter' && a.from === 'carrock', show(a));
  check('…to a region with no Shadow Army', a.kind === 'moveCharacter' && !s.regions[a.to].units.sauron, show(a));
}

console.log('\n=== Gandalf the White does not join the doomed Army ===');
{
  const s = at('rhosgobel');
  const legal = wotrAdapter.legalActions(s, 'fp');
  const moves = gtwMoves(legal);
  const a = chooseAction(s, 'fp', moves, new Rng(5));
  check('from Rhosgobel he does not walk into the Carrock', moves.some((m) => m.to === 'carrock') && !(a.kind === 'moveCharacter' && a.to === 'carrock'), show(a));
}

console.log('\n=== …but still joins an Army that can hold ===');
{
  const s = at('rhosgobel');
  s.regions['carrock'].units = { north: { regular: 2, elite: 2 } };
  const legal = wotrAdapter.legalActions(s, 'fp');
  const moves = gtwMoves(legal);
  const a = chooseAction(s, 'fp', moves, new Rng(5));
  check('six hits in the Carrock: he joins', a.kind === 'moveCharacter' && a.to === 'carrock', show(a));
}

// Report 1zp3b5jd1fucxkkx: "the FP AI will fight a battle outside of a siege (for example,
// MT to Lossarnach) and then win and advance too many forces, leaving the stronghold
// vulnerable." Minas Tirith (3 Regulars, 1 Elite, 1 Leader) beat Lossarnach and sent all but
// one Regular forward, with ten Shadow Regulars and the Witch-king in Osgiliath next door.
const mt = (osgiliath) => {
  const s = startGame(createGame({ seed: 4 }));
  s.phase = 'actionResolution'; s.currentPlayer = 'fp';
  s.nations.sauron.step = 0; s.nations.sauron.active = true; s.nations.gondor.step = 0; s.nations.gondor.active = true;
  s.regions['minas-tirith'].units = { gondor: { regular: 3, elite: 1 } }; s.regions['minas-tirith'].leaders = 1;
  s.regions['osgiliath'].units = osgiliath; s.regions['osgiliath'].nazgul = 1;
  s.regions['lossarnach'].units = {};
  s.pendingChoice = { owner: 'fp', kind: 'advanceChoice', data: { from: 'minas-tirith', to: 'lossarnach' } };
  return chooseAction(s, 'fp', [{ kind: 'advanceChoice', advance: true }, { kind: 'advanceChoice', advance: false }], new Rng(1));
};

console.log('\n=== Minas Tirith keeps a garrison that can face Osgiliath ===');
{
  const a = mt({ sauron: { regular: 10, elite: 0 } });
  const g = a.move?.units?.gondor ?? {};
  check('ten Regulars next door: the Elite and one Regular stay, two Regulars advance',
    a.advance === true && (g.regular ?? 0) === 2 && !g.elite, show(a));
}
{
  const a = mt({ sauron: { regular: 14, elite: 3 } });
  check('twenty hits next door: nobody leaves', a.advance === false, show(a));
}
{
  const a = mt({});
  const g = a.move?.units?.gondor ?? {};
  check('nobody next door: all but one Regular advance, as before', a.advance === true && (g.regular ?? 0) === 2 && g.elite === 1, show(a));
}

// Report ovvqr38c2w4nls4k: "Sometimes the elves will leave GH, but not go anywhere
// meaningful." An Army die's second move sent the Grey Havens' Elite and Leader to
// Harlindon: one region closer to an empty Minas Morgul, twelve away.
console.log('\n=== The Grey Havens do not march on a target across the map ===');
{
  const s = startGame(createGame({ seed: 4 }));
  s.phase = 'actionResolution'; s.currentPlayer = 'fp';
  s.nations.elves.step = 0; s.nations.elves.active = true; s.nations.sauron.step = 0; s.nations.sauron.active = true;
  s.regions['minas-morgul'].units = {}; s.regions['minas-morgul'].nazgul = 0; s.regions['minas-morgul'].characters = [];
  s.regions['ered-luin'].units = {};
  s.pendingChoice = { owner: 'fp', kind: 'armyMove2' };
  const legal = [{ kind: 'armyMove2', done: true },
    ...['harlindon', 'forlindon', 'tower-hills', 'ered-luin'].map((to) => ({ kind: 'armyMove2', from: 'grey-havens', to }))];
  const a = chooseAction(s, 'fp', legal, new Rng(1));
  check('Minas Morgul empty, twelve regions off: the Elves stay home', a.done === true, show(a));
}

// Same report: beaten in the Shire, the North fell back to Evendim — the first
// region listed — rather than Tower Hills, next to the Grey Havens.
console.log('\n=== A beaten Army retreats next to its own Settlements ===');
{
  const s = startGame(createGame({ seed: 4 }));
  s.phase = 'actionResolution'; s.currentPlayer = 'shadow';
  s.regions['the-shire'].units = { north: { regular: 1, elite: 1 } }; s.regions['the-shire'].control = null;
  s.regions['buckland'].units = { isengard: { regular: 4, elite: 0 } };
  for (const r of ['evendim', 'old-forest', 'south-ered-luin', 'tower-hills']) s.regions[r].units = {};
  s.pendingCombat = { from: 'buckland', to: 'the-shire', attacker: 'shadow' };
  s.pendingChoice = { owner: 'fp', kind: 'retreatTo' };
  const legal = ['evendim', 'old-forest', 'south-ered-luin', 'tower-hills'].map((region) => ({ kind: 'retreatTo', region }));
  const a = chooseAction(s, 'fp', legal, new Rng(1));
  check('no friendly Settlement offered: Tower Hills, beside the Grey Havens', a.region === 'tower-hills', show(a));
}

console.log(failures ? `\n${failures} FAILURE(S)` : '\nall checks passed');
process.exit(failures ? 1 : 0);
