#!/usr/bin/env vite-node
// probe-ai-1214b.mjs — Free Peoples AI reports from one playtester (filed 2026-12-14, game sdl1ply50t0adi5t).
// d4l5baybv9btblcv: Wisdom of Elrond played on a Muster die with every Free Peoples Nation already active.
// 48d7czzsil8wnkgy: Gondor mustered to War just before the Shadow attacked Minas Tirith, which would have done it.
// lxe2cxztqzybbwwj: the Grey Havens Army set off toward Isengard.
// lxe2cxztqzybbwwj: a one-Elite Army set off toward a target six regions away.
import { Rng } from 'digital-boardgame-framework';
import { createGame } from '../src/engine/setup.ts';
import { startGame, wotrAdapter } from '../src/adapter/wotrAdapter.ts';
import { chooseAction } from '../src/ai/wotrAI.ts';

let failures = 0;
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
};
const show = (a) => JSON.stringify(a).slice(0, 150);
const fresh = (side = 'fp', seed = 4) => { const s = startGame(createGame({ seed })); s.phase = 'actionResolution'; s.currentPlayer = side; s.pendingChoice = null; return s; };
const pick = (s, side, legal, seed = 1) => chooseAction(s, side, legal ?? wotrAdapter.legalActions(s, side), new Rng(seed));
const huntHit = (s, damage, extra = {}) => { s.pendingChoice = { owner: 'fp', kind: 'huntDamage', data: { damage, reveal: false, ...extra } }; };

console.log('\n=== Wisdom of Elrond waits for a passive Nation ===');
{
  const s = fresh(); s.dice.fp = ['muster']; s.cards.fp.hand = ['fp-str-08'];
  for (const n of ['dwarves', 'elves', 'gondor', 'north', 'rohan']) s.nations[n].active = true;
  const a = pick(s, 'fp');
  check('every Nation active: no Wisdom of Elrond', !(a.kind === 'playEvent' && a.cardId === 'fp-str-08'), show(a));
  s.nations.dwarves.active = false;
  const b = pick(s, 'fp');
  check('the Dwarves passive: Wisdom of Elrond', b.kind === 'playEvent' && b.cardId === 'fp-str-08', show(b));
}
console.log('\n=== No die on the last step to War when a Shadow attack will take it ===');
{
  const s = fresh(); s.dice.fp = ['muster']; s.dice.shadow = ['army', 'army', 'muster']; s.cards.fp.hand = []; s.nations.gondor = { step: 1, active: true };
  s.regions.osgiliath.units = { sauron: { regular: 8, elite: 1 } };
  const legal = wotrAdapter.legalActions(s, 'fp').filter((x) => (x.kind === 'diplomaticAction' && x.nation === 'gondor') || x.kind === 'pass');
  const a = pick(s, 'fp', legal);
  check('a Shadow Army in Osgiliath: Gondor not moved', !(a.kind === 'diplomaticAction'), show(a));
  s.regions.osgiliath.units = {};
  const b = pick(s, 'fp', legal);
  check('no Shadow Army near: Gondor goes to War', b.kind === 'diplomaticAction' && b.nation === 'gondor', show(b));
}
console.log('\n=== The Grey Havens Army stays home ===');
{
  const s = fresh(); s.dice.fp = ['army']; s.dice.shadow = ['army', 'army']; s.cards.fp.hand = [];
  s.nations.elves = { step: 0, active: true }; s.regions.orthanc.units = {};
  const legal = [...wotrAdapter.legalActions(s, 'fp').filter((x) => x.kind === 'moveArmy' && x.from === 'grey-havens'), { kind: 'pass' }];
  const a = pick(s, 'fp', legal);
  check('Elves At War, Orthanc empty: no march out of the Grey Havens', a.kind === 'pass', show(a));
}
console.log('\n=== A one-Elite Army does not set off for a far target ===');
{
  const s = fresh(); s.dice.fp = ['army']; s.dice.shadow = ['army', 'army']; s.cards.fp.hand = [];
  s.nations.elves = { step: 0, active: true }; s.regions.orthanc.units = {};
  const legal = [...wotrAdapter.legalActions(s, 'fp').filter((x) => x.kind === 'moveArmy' && x.from === 'grey-havens'), { kind: 'pass' }];
  const a = pick(s, 'fp', legal);
  check('Orthanc six regions off: the Elite and Leader stay', a.kind === 'pass', show(a));
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
