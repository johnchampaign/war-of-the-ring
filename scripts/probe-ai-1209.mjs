#!/usr/bin/env vite-node
// probe-ai-1209.mjs — Free Peoples AI reports from one playtester, 2026-12-09.
//  0fzsftnvb7ub1iud: Gondor beside an empty Minas Morgul, no Army die, three Elven Rings:
//    it mustered instead of turning a die with a Ring and taking the Stronghold.
//  rascx2kwdb4i7oed: one Settlement free to muster in (Dol Amroth); it took a lone
//    Leader, where an Elite was the figure to take.
//  bjaorj7zt5c8g0h0: more than five units mustered into a Stronghold, which a siege
//    can't hold, with other Settlements free.
//  blbi9p5wanbknz6d: a beaten Army should fall back to Osgiliath when it can.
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

console.log('\n=== An Elven Ring takes an empty Minas Morgul ===');
{
  const ring = (mmUnits) => {
    const s = fresh();
    s.nations.gondor.step = 0; s.nations.gondor.active = true;
    s.regions['minas-morgul'].units = mmUnits; s.regions['minas-morgul'].nazgul = 0; s.regions['minas-morgul'].characters = [];
    s.regions['north-ithilien'].units = { gondor: { regular: 1, elite: 1 } };
    s.cards.fp.hand = [];
    s.dice.fp = ['event', 'muster', 'muster']; s.elvenRings = ['fp', 'fp', 'fp']; s.flags.fpUsedElvenRingThisTurn = false;
    return chooseAction(s, 'fp', wotrAdapter.legalActions(s, 'fp'), new Rng(1));
  };
  const a = ring({});
  check('empty: a Ring turns a Muster or Event die into an Army die', a.kind === 'useElvenRing' && (a.to === 'army' || a.to === 'armyMuster') && a.from !== 'character', show(a));
  const b = ring({ sauron: { regular: 2, elite: 0 } });
  check('held by two Regulars: no Ring for it', !(b.kind === 'useElvenRing' && (b.to === 'army' || b.to === 'armyMuster')), show(b));
}

console.log('\n=== One Settlement to muster in: an Elite ===');
{
  const s = fresh();
  s.nations.gondor.step = 0; s.nations.gondor.active = true;
  s.dice.fp = ['muster'];
  const da = (x) => ({ kind: 'recruitUnit', nation: 'gondor', region: 'dol-amroth', ...x });
  const solo = [da({ regular: 1, elite: 0, then: 'regular' }), da({ regular: 0, elite: 1 }), da({ regular: 0, elite: 0, leader: 1, then: 'leader' })];
  const picks = new Set();
  for (let seed = 1; seed <= 12; seed++) picks.add(JSON.stringify(chooseAction(s, 'fp', solo, new Rng(seed))));
  check('Dol Amroth alone: the Elite every time', picks.size === 1 && JSON.parse([...picks][0]).elite === 1, [...picks].join(' '));
}

console.log('\n=== No sixth unit into a Stronghold while another Settlement is free ===');
{
  const s = fresh();
  s.nations.gondor.step = 0; s.nations.gondor.active = true;
  s.regions['minas-tirith'].units = { gondor: { regular: 5, elite: 0 } };
  s.dice.fp = ['muster'];
  const legal = [
    { kind: 'recruitUnit', nation: 'gondor', region: 'minas-tirith', regular: 1, elite: 0, then: 'regular' },
    { kind: 'recruitUnit', nation: 'gondor', region: 'pelargir', regular: 1, elite: 0, then: 'regular' },
  ];
  const a = chooseAction(s, 'fp', legal, new Rng(1));
  check('Minas Tirith at 5: Pelargir instead', a.region === 'pelargir', show(a));
}

console.log('\n=== A beaten Army falls back to Osgiliath ===');
{
  const s = fresh();
  s.pendingChoice = { owner: 'fp', kind: 'retreatTo', data: {} };
  const legal = [{ kind: 'retreatTo', region: 'lossarnach' }, { kind: 'retreatTo', region: 'osgiliath' }];
  const a = chooseAction(s, 'fp', legal, new Rng(1));
  check('Osgiliath, not Lossarnach', a.region === 'osgiliath', show(a));
}

console.log(failures ? `\n${failures} FAILURE(S)` : '\nall checks passed');
process.exit(failures ? 1 : 0);
