#!/usr/bin/env vite-node
// probe-ai-1214.mjs — Free Peoples AI reports from one playtester (filed 2026-12-13, game 8fug20xzgbv5dxi9).
// 0aqj1046zd6zn79b: Imrahil of Dol Amroth played on a Muster die with no Gondor Leader left to recruit.
// cgghf3wg9ugfy8ku: on the Mordor Track with the Shadow at 3 VP, a second step in one turn drew a fatal Eye.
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

console.log('\n=== A recruit card is kept when half of it can no longer happen ===');
{
  const s = fresh(); s.nations.gondor = { step: 0, active: true }; s.dice.fp = ['armyMuster']; s.cards.fp.hand = ['fp-str-18'];
  s.reinforcements.gondor.leader = 0;
  const a = pick(s, 'fp');
  check('no Gondor Leader left: Imrahil stays in hand', !(a.kind === 'playEvent' && a.cardId === 'fp-str-18'), show(a));
  s.reinforcements.gondor.leader = 1;
  const legal = wotrAdapter.legalActions(s, 'fp').filter((x) => x.kind === 'playEvent' || x.kind === 'drawEvent');
  const b = pick(s, 'fp', legal.length ? legal : undefined);
  check('a Leader left: Imrahil is still played', b.kind === 'playEvent' && b.cardId === 'fp-str-18', show(b));
}
console.log('\n=== One Mordor step a turn while the Shadow is far from a military win ===');
{
  const s = fresh(); s.cards.fp.hand = []; s.dice.fp = ['character', 'will'];
  s.fellowship.location = 'minas-morgul'; s.fellowship.mordor = 2; s.fellowship.progress = 0; s.fellowship.hidden = true; s.fellowship.corruption = 8;
  s.victoryPoints.shadow = 3; s.flags.fellowshipDeclaredOrMovedThisTurn = true;
  const a = pick(s, 'fp');
  check('Shadow at 3 VP, already moved this turn: no second step', a.kind !== 'moveFellowship', show(a));
  s.flags.fellowshipDeclaredOrMovedThisTurn = false;
  const b = pick(s, 'fp');
  check('not yet moved this turn: the Fellowship steps', b.kind === 'moveFellowship', show(b));
  s.flags.fellowshipDeclaredOrMovedThisTurn = true; s.victoryPoints.shadow = 8;
  const c = pick(s, 'fp');
  check('Shadow at 8 VP: the run goes on', c.kind === 'moveFellowship', show(c));
  s.victoryPoints.shadow = 3; s.fellowship.mordor = 4;
  const d = pick(s, 'fp');
  check('one step from the Crack of Doom: always steps', d.kind === 'moveFellowship', show(d));
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
