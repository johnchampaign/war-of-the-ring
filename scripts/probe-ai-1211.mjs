#!/usr/bin/env vite-node
// probe-ai-1211.mjs — AI reports from one playtester (filed 2026-12-08, fixed 2026-12-11).
//  y178o0xgvemqli34: with Gandalf the Grey as Guide, play cards with the Event die before moving.
//  dh6ymj47dwu9p1to: Gwaihir flew Gandalf the White out of Fangorn for no reason.
//  e3b5fsxvcnghmirn: Olog-hai played with an Army die.
//  o2tevpm955gaxud7: a beaten Army falls back beside an empty Minas Morgul.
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
const fresh = (side = 'fp', seed = 4) => {
  const s = startGame(createGame({ seed }));
  s.phase = 'actionResolution'; s.currentPlayer = side; s.pendingChoice = null;
  return s;
};
const pick = (s, side, legal) => chooseAction(s, side, legal ?? wotrAdapter.legalActions(s, side), new Rng(1));

console.log('\n=== Gandalf the Grey as Guide: the card first, paid with the Event die ===');
{
  const s = fresh('fp', 1);
  s.dice.fp = ['character', 'event', 'muster'];
  const a = pick(s, 'fp');
  check('a card goes down with the Event die', a.kind === 'playEvent' && a.die === 'event', show(a));
  const t = fresh('fp', 1);
  t.dice.fp = ['character', 'event', 'muster'];
  t.fellowship.guide = 'strider';
  const b = pick(t, 'fp');
  check('with Strider guiding, the Fellowship still moves first', b.kind === 'moveFellowship', show(b));
}

console.log('\n=== Gandalf the White keeps a Companion in Fangorn for the Ents ===');
{
  const gw = (threat) => {
    const s = fresh('fp');
    for (const n of ['dwarves', 'elves', 'gondor', 'north', 'rohan']) s.nations[n].active = true;
    s.characters.entered.push('gandalf-white'); s.characters.inPlay['gandalf-white'] = 'fangorn';
    s.regions.fangorn.characters = ['gandalf-white'];
    if (threat) { s.nations.isengard.step = 0; s.regions.westemnet.units = { isengard: { regular: 3, elite: 0 } }; }
    return s;
  };
  const where = (s) => Object.keys(s.regions).find((r) => s.regions[r].characters.includes('gandalf-white'));
  const fly = (s) => {
    s.cards.fp.hand = ['fp-char-15']; s.dice.fp = ['event'];
    let t = s, a = pick(t, 'fp');
    for (let i = 0; i < 6; i++) {
      t = wotrAdapter.applyAction(t, a, 'fp');
      if (t.pendingChoice?.owner !== 'fp' || t.pendingChoice.kind === 'guideDraw') break;
      a = pick(t, 'fp');
    }
    return where(t);
  };
  check('Gwaihir leaves him in Fangorn', fly(gw(false)) === 'fangorn', fly(gw(false)));
  check('…but flies him to an Edoras a Shadow Army threatens', fly(gw(true)) === 'edoras', fly(gw(true)));
  const s = gw(false); s.cards.fp.hand = []; s.dice.fp = ['character'];
  const a = pick(s, 'fp');
  check('a Character die does not walk him out', !(a.kind === 'moveCharacter' && a.from === 'fangorn'), show(a));
}

console.log('\n=== Olog-hai waits for an Event die ===');
{
  const olog = (dice) => {
    const s = fresh('shadow');
    s.nations.sauron.step = 0; s.cards.shadow.hand = ['sh-str-14']; s.dice.shadow = dice;
    const all = wotrAdapter.legalActions(s, 'shadow');
    const legal = all.filter((x) => (x.kind === 'playEvent' && x.cardId === 'sh-str-14') || (x.kind === 'moveArmy' && x.from === 'morannon' && x.to === 'dagorlad' && !x.move));
    return { a: pick(s, 'shadow', legal), n: legal.length };
  };
  const army = olog(['army']), ev = olog(['event', 'army']);
  check('both choices on offer', army.n === 2 && ev.n === 2, `${army.n} / ${ev.n}`);
  check('with only an Army die, the Army moves', army.a.kind === 'moveArmy', show(army.a));
  check('with an Event die, Olog-hai is played', ev.a.kind === 'playEvent', show(ev.a));
}

console.log('\n=== A beaten Army falls back beside an empty Minas Morgul ===');
{
  const s = fresh('fp');
  s.regions['minas-morgul'].units = {}; s.regions['minas-morgul'].nazgul = 0; s.regions['minas-morgul'].characters = [];
  s.pendingChoice = { owner: 'fp', kind: 'retreatTo', data: {} };
  const legal = [{ kind: 'retreatTo', region: 'pelargir' }, { kind: 'retreatTo', region: 'south-ithilien' }];
  const a = pick(s, 'fp', legal);
  check('South Ithilien, beside the empty Stronghold', a.region === 'south-ithilien', show(a));
  s.regions['minas-morgul'].units = { sauron: { regular: 2, elite: 0 } };
  const b = pick(s, 'fp', legal);
  check('not when Minas Morgul is garrisoned', b.region === 'pelargir', show(b));
}

console.log(failures ? `\n${failures} FAILURE(S)` : '\nall checks passed');
process.exit(failures ? 1 : 0);
