#!/usr/bin/env vite-node
// probe-ai-1210.mjs — AI reports from one playtester, 2026-12-10.
//  vvy5q3p4ep6nm0b1: The Power of Tom Bombadil was played after the Shire had fallen.
//  wtcflb16kqhtq566, uzr8ufwp1vcd6awl: a random Companion was lost to a small Hunt hit.
//  keo4yyhygo466vhv, 4vfehfgsv94igkct: Combat-card rankings for both sides.
//  78wwuxxrk1x7ofpf: more Hunt dice once Saruman is in play.
//  w18v7jzq0rka7lnw, vwqtzhmmsqntyknl: no sallies or open-country attacks without a purpose.
//  j0trjdk30of313yu: no march beside a much larger Shadow Army.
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

console.log('\n=== Tom Bombadil is held once the Shire has fallen ===');
{
  const bomb = (fallen) => {
    const s = fresh();
    s.cards.fp.hand = ['fp-str-03'];
    s.dice.fp = ['event'];
    if (fallen) { s.regions['the-shire'].units = { isengard: { regular: 2, elite: 0 } }; s.regions['the-shire'].control = 'shadow'; }
    const legal = wotrAdapter.legalActions(s, 'fp');
    return { a: chooseAction(s, 'fp', legal, new Rng(1)), offered: legal.some((x) => x.kind === 'playEvent' && x.cardId === 'fp-str-03') };
  };
  const up = bomb(false), down = bomb(true);
  check('the card is on offer in both positions', up.offered && down.offered);
  check('the Shire standing: Tom Bombadil is played', up.a.kind === 'playEvent' && up.a.cardId === 'fp-str-03', show(up.a));
  check('the Shire fallen: Tom Bombadil stays in hand', !(down.a.kind === 'playEvent' && down.a.cardId === 'fp-str-03'), show(down.a));
}

console.log('\n=== a small Hunt hit is taken as Corruption, not a random Companion ===');
{
  const s = startGame(createGame({ seed: 11 }));
  s.phase = 'actionResolution';
  s.fellowship.mordor = 0; s.fellowship.hidden = true; s.fellowship.corruption = 3;
  s.fellowship.companions = ['strider', 'legolas', 'gimli', 'boromir', 'meriadoc']; s.fellowship.guide = 'strider';
  s.cards.fp.table = [];
  s.pendingChoice = { owner: 'fp', kind: 'huntDamage', data: { damage: 1, reveal: false } };
  const legal = wotrAdapter.legalActions(s, 'fp');
  const a = chooseAction(s, 'fp', legal, new Rng(1));
  check('Corruption is on offer', legal.some((x) => x.kind === 'huntDamage' && x.mode === 'corruption'));
  check('1 damage at Corruption 3, four of five Companions above Level 1: Corruption', a.kind === 'huntDamage' && a.mode === 'corruption', show(a));
}

const battle = (side, hand, extra = {}) => {
  const s = fresh();
  s.regions['lamedon'].units = { gondor: { regular: 3, elite: 0 } }; s.regions['lamedon'].leaders = 1; s.regions['lamedon'].characters = [];
  s.regions['pelargir'].units = { southrons: { regular: 6, elite: 2 } }; s.regions['pelargir'].control = 'shadow'; s.regions['pelargir'].characters = extra.wk ? ['witch-king'] : [];
  s.pendingCombat = { attacker: 'shadow', defender: 'fp', from: 'pelargir', to: 'lamedon', round: 0, fortified: false,
    step: side === 'fp' ? 'defenderCard' : 'attackerCard', attackerCard: null, defenderCard: null, atkHits: 0, defHits: 0 };
  s.pendingChoice = { owner: side, kind: 'combatCard' };
  s.cards[side].hand = [...hand];
  return chooseAction(s, side, [...hand.map((cardId) => ({ kind: 'playCombatCard', cardId })), { kind: 'playCombatCard', cardId: null }], new Rng(1));
};
console.log('\n=== Combat cards by the ranking ===');
{
  const a = battle('fp', ['fp-char-01', 'fp-char-21']);
  check('Free Peoples: Nameless Wood with three Regulars and a Leader', a.cardId === 'fp-char-21', show(a));
  const b = battle('fp', ['fp-char-01', 'fp-char-12']);
  check('Free Peoples: never It Is a Gift or Fateful Strike', b.cardId === null, show(b));
  const v = battle('fp', ['fp-str-22']);
  check('Free Peoples: Valour, the last of the ranking, still beats no card', v.cardId === 'fp-str-22', show(v));
  const e = battle('fp', ['fp-char-19']);
  check("Free Peoples: Ents' Rage waits for four units", e.cardId === null, show(e));
  const c = battle('shadow', ['sh-char-22'], { wk: true });
  check('Shadow with the Witch-king, round one: a never-play card goes in for the Sorcerer draw', c.cardId === 'sh-char-22', show(c));
  const d = battle('shadow', ['sh-char-22']);
  check('Shadow without the Witch-king: Foul Stench stays in hand', d.cardId === null, show(d));
}
{
  const s = fresh();
  s.pendingChoice = { owner: 'shadow', kind: 'wordsOfPower' };
  const legal = ['aragorn', 'gandalf-grey', 'legolas'].map((companion) => ({ kind: 'wordsOfPower', companion }));
  const a = chooseAction(s, 'shadow', legal, new Rng(1));
  check('Words of Power: Gandalf before Aragorn', a.companion === 'gandalf-grey', show(a));
}

console.log('\n=== three Hunt dice once Saruman is in play ===');
{
  const hunt = (saruman) => {
    const s = startGame(createGame({ seed: 4 }));
    s.phase = 'huntAllocation'; s.pendingChoice = null; s.fellowship.mordor = null;
    if (saruman) s.characters.entered = [...s.characters.entered, 'saruman'];
    const legal = wotrAdapter.legalActions(s, 'shadow').filter((x) => x.kind === 'allocateHunt');
    return { a: chooseAction(s, 'shadow', legal, new Rng(1)), max: Math.max(...legal.map((x) => x.dice)) };
  };
  const before = hunt(false), after = hunt(true);
  check('three dice are on offer', after.max >= 3, String(after.max));
  check('before Saruman: two', before.a.dice === 2, show(before.a));
  check('Saruman in play: three', after.a.dice === 3, show(after.a));
}

console.log('\n=== attacks need a purpose ===');
{
  const pickFp = (s, f) => { const legal = wotrAdapter.legalActions(s, 'fp').filter(f); return { a: chooseAction(s, 'fp', legal, new Rng(1)), legal }; };
  const atk = (x) => x.kind === 'attack' || x.kind === 'skipDie' || x.kind === 'pass';
  const erebor = (target) => {
    const s = fresh(); s.nations.dwarves.step = 0; s.nations.dwarves.active = true;
    s.regions['erebor'].units = { dwarves: { regular: 1, elite: 3 } }; s.regions['erebor'].leaders = 3;
    s.regions[target].units = { sauron: { regular: 2, elite: 0 } }; s.regions[target].control = 'shadow'; s.regions[target].leaders = 0;
    s.dice.fp = ['army'];
    return pickFp(s, atk);
  };
  const heath = erebor('withered-heath'), dale = erebor('dale');
  check('the sally into the Withered Heath is offered', heath.legal.some((x) => x.kind === 'attack' && x.to === 'withered-heath'));
  check('Erebor does not sally into empty country', !(heath.a.kind === 'attack'), show(heath.a));
  check('Erebor still attacks Dale, a City worth Victory Points', dale.a.kind === 'attack' && dale.a.to === 'dale', show(dale.a));
  const s = fresh(); s.nations.rohan.step = 0; s.nations.rohan.active = true;
  s.regions['folde'].units = { rohan: { regular: 2, elite: 2 } }; s.regions['folde'].leaders = 2;
  s.regions['eastemnet'].units = { isengard: { regular: 1, elite: 0 } }; s.regions['eastemnet'].control = 'shadow';
  s.dice.fp = ['army'];
  const open = pickFp(s, atk);
  check('the attack into the Eastemnet is offered', open.legal.some((x) => x.kind === 'attack' && x.to === 'eastemnet'));
  check('no open-country attack on one Regular', !(open.a.kind === 'attack'), show(open.a));
}

console.log('\n=== no march beside Minas Morgul\'s ten ===');
{
  const s = fresh(); s.nations.gondor.step = 0; s.nations.gondor.active = true; s.nations.sauron.step = 0;
  s.regions['osgiliath'].units = { gondor: { regular: 2, elite: 0 } }; s.regions['osgiliath'].leaders = 1;
  s.regions['minas-morgul'].units = { sauron: { regular: 8, elite: 2 } };
  s.dice.fp = ['army'];
  const legal = wotrAdapter.legalActions(s, 'fp').filter((x) => (x.kind === 'moveArmy' && x.from === 'osgiliath' && x.to === 'north-ithilien') || x.kind === 'skipDie' || x.kind === 'pass');
  const a = chooseAction(s, 'fp', legal, new Rng(1));
  check('the move to North Ithilien is offered', legal.some((x) => x.kind === 'moveArmy'));
  check('two Regulars stay out of North Ithilien, beside ten', a.kind !== 'moveArmy', show(a));
}

console.log(failures ? `\n${failures} FAILURE(S)` : '\nall checks passed');
process.exit(failures ? 1 : 0);
