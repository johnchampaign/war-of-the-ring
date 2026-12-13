#!/usr/bin/env vite-node
// probe-ai-1212b.mjs — AI reports from one playtester (filed 2026-12-12, fixed 2026-12-12).
// sc9wydjtdm4mpdya: Strider hid the Fellowship with the Will of the West die.
// f9c0wf21kf34mol9: Gwaihir flew a Hobbit out of the Fellowship for nothing.
// 012rs8spg5ovmr9j / iegsle0p8xu2huxz: Book of Mazarbul and King Brand's Men played for no effect.
// 416f0yisc0k6sh3x: a Leader beside a lone Regular, a Regular in the far Grey Havens.
// bokhvoic9ovd79i9 / abwcw73gb0i4r4vg: an Army die walked one unit while a big Army waited.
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
const pick = (s, side, legal) => chooseAction(s, side, legal ?? wotrAdapter.legalActions(s, side), new Rng(1));
const allActive = (s) => { for (const n of ['dwarves', 'elves', 'gondor', 'north', 'rohan']) s.nations[n].active = true; };

console.log('\n=== Strider hides with the cheapest die ===');
{
  const s = fresh(); s.fellowship.guide = 'strider'; s.fellowship.hidden = false; s.dice.fp = ['will', 'muster', 'character'];
  const a = pick(s, 'fp');
  check('a Muster die, not the Will of the West', a.kind === 'hideFellowship' && a.die === 'muster', show(a));
}
console.log('\n=== Gwaihir waits for a use ===');
{
  const s = fresh(); allActive(s); s.cards.fp.hand = ['fp-char-15']; s.dice.fp = ['event'];
  const a = pick(s, 'fp');
  check('every Nation active, nobody separated: the card is held', !(a.kind === 'playEvent' && a.cardId === 'fp-char-15'), show(a));
}
console.log('\n=== Cards held when they would do nothing ===');
{
  const s = fresh(); s.cards.fp.hand = ['fp-str-04']; s.dice.fp = ['event'];
  s.fellowship.companions = s.fellowship.companions.filter((c) => c !== 'meriadoc');
  s.characters.inPlay.meriadoc = 'edoras'; s.regions.edoras.characters.push('meriadoc');
  const a = pick(s, 'fp');
  check('Book of Mazarbul with nobody able to reach Erebor: held', !(a.kind === 'playEvent' && a.cardId === 'fp-str-04'), show(a));
  const t = fresh(); t.cards.fp.hand = ['fp-str-19']; t.dice.fp = ['muster']; t.nations.north.step = 0; t.nations.north.active = true;
  t.regions.dale.units = { southrons: { regular: 3, elite: 0 } }; t.regions.dale.control = 'shadow'; t.regions.dale.leaders = 0;
  const b = pick(t, 'fp');
  check("King Brand's Men with Dale lost: the Muster die recruits", b.kind === 'recruitUnit', show(b));
}
console.log('\n=== A two-figure muster places both figures where they count ===');
{
  const s = fresh(); allActive(s); for (const n of ['elves', 'gondor']) s.nations[n].step = 0; s.dice.fp = ['muster']; s.cards.fp.hand = [];
  s.regions['minas-tirith'].units = { sauron: { regular: 7, elite: 1 } }; s.regions['minas-tirith'].control = 'shadow'; s.regions['minas-tirith'].leaders = 0;
  let t = s, a = pick(t, 'fp', wotrAdapter.legalActions(s, 'fp').filter((x) => x.kind === 'recruitUnit' && x.then));
  check('no Leader beside a lone Regular in Pelargir', !(a.leader && a.region === 'pelargir'), show(a));
  t = wotrAdapter.applyAction(t, a, 'fp');
  const b = t.pendingChoice?.owner === 'fp' ? pick(t, 'fp') : null;
  check('the second figure is not sent to the Grey Havens', !!b && b.region !== 'grey-havens', show(b));
}
console.log('\n=== An Army die moves a real Army, not one straggler ===');
{
  const s = fresh('shadow'); s.nations.isengard.step = 0; s.nations.sauron.step = 0; s.cards.shadow.hand = [];
  s.regions['north-dunland'].units = { isengard: { regular: 1, elite: 0 } }; s.dice.shadow = ['army'];
  const legal = wotrAdapter.legalActions(s, 'shadow').filter((x) => x.kind === 'moveArmy' && !x.move
    && ((x.from === 'north-dunland' && x.to === 'moria') || (x.from === 'morannon' && x.to === 'dagorlad') || (x.from === 'minas-morgul' && x.to === 'north-ithilien')));
  const a = pick(s, 'shadow', legal);
  check('three moves on offer', legal.length === 3, String(legal.length));
  check('not the lone Regular from North Dunland', a.from !== 'north-dunland', show(a));
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
if (failures) process.exit(1);
