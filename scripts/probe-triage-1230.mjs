#!/usr/bin/env vite-node
// probe-triage-1230.mjs — player report 1ffjnq6nkegcsz7q: "Shadow player played Ring
// Wraiths are abroad and accidentally didn't use the second part of the card to attack."
//
// While Nazgûl could still fly, the only line on screen spoke of flying. It now names the
// Army clause too, and "Done" with an attack still open is recognised so the page can ask
// (online, where there is no Undo).
import { createGame } from '../src/engine/setup.ts';
import { startGame, wotrAdapter } from '../src/adapter/wotrAdapter.ts';
import { cardFigurePickHint, endsCardWithoutAttack } from '../src/play/actionText.ts';

let failures = 0;
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
};
const legalFor = (card, { foe }) => {
  const s = startGame(createGame({ seed: 8 }));
  for (const n of Object.values(s.nations)) { n.active = true; n.step = 0; }
  for (const r of Object.values(s.regions)) r.nazgul = 0;
  // One Nazgûl-led Army, at Minas Morgul, with Free Peoples next door in North Ithilien (or nobody).
  s.regions['minas-morgul'].nazgul = 1;
  s.regions['minas-morgul'].characters = ['witch-king'];
  s.characters.inPlay['witch-king'] = 'minas-morgul';
  if (!s.characters.entered.includes('witch-king')) s.characters.entered.push('witch-king');
  s.regions['north-ithilien'].units = foe ? { gondor: { regular: 1, elite: 0 } } : {};
  s.phase = 'actionResolution'; s.currentPlayer = 'shadow';
  s.pendingChoice = { owner: 'shadow', kind: 'eventTarget', data: { card, applied: [] } };
  return wotrAdapter.legalActions(s, 'shadow');
};

for (const [card, army] of [['sh-char-23', /an Army with a Nazgûl to move or attack/], ['sh-char-24', /the Witch-king's Army to move or attack/]]) {
  console.log(`\n=== ${card} ===`);
  const legal = legalFor(card, { foe: true });
  const done = legal.find((a) => a.kind === 'eventTarget' && a.done);
  check('flying, an attack and Done are all on offer', !!done && legal.some((a) => a.mode === 'attack') && legal.some((a) => a.companion && !a.region));
  const hint = cardFigurePickHint(legal);
  check('the line names the flying and the Army clause', /where (they fly|it goes)/.test(hint) && army.test(hint), hint);
  check('Done is recognised as giving up an attack', endsCardWithoutAttack(done, legal));
  check('...an attack itself is not', !endsCardWithoutAttack(legal.find((a) => a.mode === 'attack'), legal));

  const quiet = legalFor(card, { foe: false });
  const quietDone = quiet.find((a) => a.kind === 'eventTarget' && a.done);
  check('nobody to attack: Done asks nothing', !quiet.some((a) => a.mode === 'attack') && !endsCardWithoutAttack(quietDone, quiet));
  check('...and the line promises only a move', / to move$/.test(cardFigurePickHint(quiet)), cardFigurePickHint(quiet));
}

console.log(failures ? `\n${failures} FAILURE(S)` : '\nall ok');
process.exit(failures ? 1 : 0);
