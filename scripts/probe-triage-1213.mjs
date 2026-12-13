#!/usr/bin/env vite-node
// probe-triage-1213.mjs — player report g5d9m84bhjqb9f5x: "After recruiting an elven
// regular in rivendel, I was unable to recruit an elven leader in lorien, the only option
// to muster in lorien was another regular."
//
// The rules were followed: all four Elven Leaders were already on the map, so none was
// left to recruit (p.25: figures come from reinforcements). The muster menu just never
// said so. It now names the figure types a Settlement's Nation has run out of.
import { createGame } from '../src/engine/setup.ts';
import { startGame, wotrAdapter } from '../src/adapter/wotrAdapter.ts';
import { musterEmptyNote } from '../src/play/actionText.ts';

let failures = 0;
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
};

console.log('\n=== The muster menu says which figures have run out ===');
{
  const s = startGame(createGame({ seed: 5 }));
  check('the Elves start with every Leader on the map', s.reinforcements.elves.leader === 0, JSON.stringify(s.reinforcements.elves));
  const n = musterEmptyNote(s, 'lorien', true);
  check('Lórien (second figure) names the missing Leaders', !!n && /Leaders/.test(n) && /Elves/.test(n), String(n));
  check('...and does not mention Elites, which a second figure never is', !!n && !/Elites/.test(n), String(n));
  check('Minas Tirith has everything: no note', musterEmptyNote(s, 'minas-tirith', false) === null, String(musterEmptyNote(s, 'minas-tirith', false)));
  s.reinforcements.gondor.elite = 0;
  check('a first figure does name missing Elites', /Elites/.test(musterEmptyNote(s, 'minas-tirith', false) ?? ''));
  check('a Shadow Nation is never told about Leaders', !/Leaders/.test(musterEmptyNote(s, 'orthanc', false) ?? ''), String(musterEmptyNote(s, 'orthanc', false)));
  s.reinforcements.sauron.nazgul = 0;
  check('Sauron is told when the Nazgûl have run out', /Nazgûl/.test(musterEmptyNote(s, 'barad-dur', false) ?? ''), String(musterEmptyNote(s, 'barad-dur', false)));
  check('a region with no Nation gives no note', musterEmptyNote(s, 'osgiliath', false) === null);

  // The engine agrees with the note: with the Elves At War and a Muster die, no Elven
  // Leader is offered anywhere, and a Regular is.
  s.phase = 'actionResolution'; s.currentPlayer = 'fp'; s.pendingChoice = null;
  s.dice.fp = ['muster']; s.dice.shadow = [];
  s.nations.elves.active = true; s.nations.elves.step = 0;
  const acts = wotrAdapter.legalActions(s, 'fp').filter((a) => a.kind === 'recruitUnit' && a.nation === 'elves');
  check('no Elven Leader is offered', !acts.some((a) => a.leader), `${acts.length} elven recruits`);
  check('an Elven Regular is offered in Lórien', acts.some((a) => a.region === 'lorien' && !a.leader && !a.elite));
}

console.log(failures ? `\n${failures} FAILURE(S)` : '\nall ok');
process.exit(failures ? 1 : 0);
