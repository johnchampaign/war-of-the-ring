#!/usr/bin/env vite-node
// probe-ai-1213.mjs — Free Peoples AI reports from one playtester (filed 2026-12-13).
// 8yyk8jwcqx6hf1v0: Progress 2, Corruption 5, declared back in Rivendell to heal 1.
// qr31l4dxryaozzyw: moved three times into a four-die Hunt, the last at 94% to be hit.
// 1oo2s3i1ujr4lmqp: beaten at Osgiliath, retreated to Lossarnach rather than Minas Tirith.
// pjpt6fwls55eeqgo: Athelas played while the Fellowship stood revealed.
// 3pc3txl1h69xdpws: drew Strategy cards rather than Character cards.
// rr3kg73d54o3suty: Mirror of Galadriel played where it neither heals nor brings anyone.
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

console.log('\n=== A heal-declare does not throw away banked Progress ===');
{
  const s = fresh(); s.phase = 'fellowship'; s.cards.fp.hand = []; s.flags.fellowshipDeclaredThisTurn = false;
  s.fellowship.location = 'rivendell'; s.fellowship.hidden = true; s.fellowship.progress = 2; s.fellowship.corruption = 5;
  const a = pick(s, 'fp');
  check('Progress 2 from Rivendell: no declaration back in Rivendell', !(a.kind === 'declareFellowship' && a.target === 'rivendell'), show(a));
  s.fellowship.progress = 0;
  const b = pick(s, 'fp');
  check('Progress 0 in Rivendell: still rests and heals there', b.kind === 'declareFellowship' && b.target === 'rivendell', show(b));
}
console.log('\n=== No move into a Hunt that almost surely hits ===');
{
  const s = fresh(); s.cards.fp.hand = []; s.dice.fp = ['character']; s.fellowship.corruption = 0;
  s.hunt.box = 4; s.hunt.fpDiceInBox = 2;
  const a = pick(s, 'fp');
  check('four Hunt dice hitting on 4+ (94%): no Fellowship move', a.kind !== 'moveFellowship', show(a));
  s.hunt.fpDiceInBox = 0;
  const b = pick(s, 'fp');
  check('four Hunt dice hitting on 6 (52%): the Fellowship still moves', b.kind === 'moveFellowship', show(b));
}
console.log('\n=== A beaten Army falls back into a Stronghold it fits ===');
{
  const s = fresh(); s.regions.osgiliath.units = { gondor: { regular: 1, elite: 0 } };
  s.regions['minas-tirith'].units = { gondor: { regular: 3, elite: 1 } };
  s.pendingCombat = { to: 'osgiliath' };
  s.pendingChoice = { owner: 'fp', kind: 'retreatTo', data: {} };
  const legal = ['lossarnach', 'minas-tirith', 'pelargir'].map((region) => ({ kind: 'retreatTo', region }));
  const a = pick(s, 'fp', legal);
  check('Minas Tirith (five after the retreat), not Lossarnach', a.region === 'minas-tirith', show(a));
  s.regions['minas-tirith'].units = { gondor: { regular: 4, elite: 1 } };
  const b = pick(s, 'fp', legal);
  check('Minas Tirith would hold six: the City, Pelargir', b.region === 'pelargir', show(b));
}
console.log('\n=== A revealed Fellowship hides before Athelas ===');
{
  const s = fresh(); s.fellowship.hidden = false; s.fellowship.corruption = 6; s.cards.fp.hand = ['fp-char-09']; s.dice.fp = ['will', 'character'];
  const a = pick(s, 'fp');
  check('hide first', a.kind === 'hideFellowship', show(a));
  s.fellowship.hidden = true;
  const b = pick(s, 'fp');
  check('hidden: Athelas', b.kind === 'playEvent' && b.cardId === 'fp-char-09', show(b));
}
console.log('\n=== The Free Peoples draw Character cards ===');
{
  const s = fresh(); s.cards.fp.hand = []; s.dice.fp = ['event'];
  const legal = wotrAdapter.legalActions(s, 'fp').filter((x) => x.kind === 'drawEvent');
  let chars = 0;
  for (let seed = 1; seed <= 8; seed++) { const a = pick(s, 'fp', legal, seed); if (a.deck === 'character') chars++; }
  check('eight seeds, eight Character draws', chars === 8, `${chars}/8`);
}
console.log('\n=== Mirror of Galadriel only when it does something ===');
{
  const s = fresh(); s.fellowship.corruption = 9; s.cards.fp.hand = ['fp-char-13']; s.dice.fp = ['event', 'character', 'character', 'muster'];
  s.fellowship.location = 'dagorlad'; s.fellowship.progress = 0;
  const a = pick(s, 'fp');
  check('Corruption 9 in Dagorlad: no Mirror', !(a.kind === 'playEvent' && a.cardId === 'fp-char-13'), show(a));
  s.fellowship.location = 'lorien';
  const b = pick(s, 'fp');
  check('in Lórien: the Mirror heals', b.kind === 'playEvent' && b.cardId === 'fp-char-13', show(b));
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
