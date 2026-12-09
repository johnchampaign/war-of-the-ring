#!/usr/bin/env vite-node
// probe-ai-1208.mjs — Free Peoples AI reports from one playtester, 2026-12-08.
//  q0ljwtmibwy798vp: Shield-wall (Faramir's Rangers) played by one Regular, which it
//    cannot save: it cancels a hit only when two or more land.
//  dzsllgpjerggwvvr: Wisdom of Elrond went to the Dwarves, the first Nation listed.
//  w97su37y6buah38k: Éomer, Son of Éomund recruited in the Folde, not Helm's Deep.
//  si7lu8rdr28mxa3s: Progress 1 in Parth Celebrant beside a Shadow Army and three
//    Nazgûl; no declare in Eastemnet, nearer Mordor and clear of them.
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

console.log('\n=== Shield-wall is kept when it cannot save the Army ===');
{
  const battle = (units) => {
    const s = fresh();
    s.regions['lamedon'].units = { gondor: units }; s.regions['lamedon'].leaders = 1;
    s.regions['pelargir'].units = { southrons: { regular: 7, elite: 2 } }; s.regions['pelargir'].control = 'shadow';
    s.pendingCombat = { attacker: 'shadow', defender: 'fp', from: 'pelargir', to: 'lamedon', round: 0, fortified: false, step: 'defenderCard', attackerCard: null, defenderCard: null, atkHits: 0, defHits: 0 };
    s.pendingChoice = { owner: 'fp', kind: 'combatCard' };
    s.cards.fp.hand = ['fp-str-06'];
    return chooseAction(s, 'fp', [{ kind: 'playCombatCard', cardId: 'fp-str-06' }, { kind: 'playCombatCard', cardId: null }], new Rng(1));
  };
  const one = battle({ regular: 1, elite: 0 }), two = battle({ regular: 2, elite: 0 });
  check('one Regular: Faramir\'s Rangers stays in hand', one.cardId === null, show(one));
  check('two Regulars: Shield-wall can still save one, so it is played', two.cardId === 'fp-str-06', show(two));
}

console.log('\n=== Wisdom of Elrond: Gondor first ===');
{
  const s = fresh();
  s.pendingChoice = { owner: 'fp', kind: 'eventTarget' };
  const legal = ['dwarves', 'elves', 'gondor', 'north', 'rohan'].map((nation) => ({ kind: 'eventTarget', card: 'fp-str-08', nation }));
  const a = chooseAction(s, 'fp', legal, new Rng(1));
  check('Gondor, not the first Nation listed', a.nation === 'gondor', show(a));
  s.nations.gondor.step = 0;
  const b = chooseAction(s, 'fp', legal, new Rng(1));
  check('with Gondor At War: Rohan', b.nation === 'rohan', show(b));
}

console.log('\n=== Éomer recruits in Helm\'s Deep ===');
{
  const s = fresh();
  s.pendingChoice = { owner: 'fp', kind: 'eventTarget' };
  const pick = (regions) => chooseAction(s, 'fp', regions.map((region) => ({ kind: 'eventTarget', card: 'fp-str-23', region, figure: 'elite' })), new Rng(1));
  const a = pick(['folde', 'edoras', 'helms-deep', 'westemnet']);
  check('Helm\'s Deep first', a.region === 'helms-deep', show(a));
  const b = pick(['folde', 'edoras']);
  check('Edoras before the Folde', b.region === 'edoras', show(b));
  s.regions['helms-deep'].units = { rohan: { regular: 10, elite: 0 } };
  const c = pick(['folde', 'edoras', 'helms-deep', 'westemnet']);
  check('Helm\'s Deep full (10 units): Edoras', c.region === 'edoras', show(c));
}

console.log('\n=== Declare away from the Shadow, toward Mordor ===');
{
  const s = fresh();
  s.phase = 'fellowship';
  s.fellowship.location = 'parth-celebrant'; s.fellowship.progress = 1; s.fellowship.hidden = true;
  s.regions['south-anduin-vale'].units = { sauron: { regular: 6, elite: 3 } }; s.regions['south-anduin-vale'].nazgul = 3;
  s.flags.fellowshipDeclaredThisTurn = false; s.flags.fellowshipDeclaredOrMovedThisTurn = false;
  const legal = wotrAdapter.legalActions(s, 'fp');
  const a = chooseAction(s, 'fp', legal, new Rng(1));
  check('a declare is offered in Eastemnet', legal.some((x) => x.kind === 'declareFellowship' && x.target === 'eastemnet'));
  check('declared in Eastemnet', a.kind === 'declareFellowship' && a.target === 'eastemnet', show(a));
  s.regions['south-anduin-vale'].units = {}; s.regions['south-anduin-vale'].nazgul = 0;
  const b = chooseAction(s, 'fp', wotrAdapter.legalActions(s, 'fp'), new Rng(1));
  check('no Shadow nearby: no declare at Progress 1', b.kind === 'skipFellowshipPhase', show(b));
}

console.log(failures ? `\n${failures} FAILURE(S)` : '\nall checks passed');
process.exit(failures ? 1 : 0);
