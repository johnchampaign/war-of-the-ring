#!/usr/bin/env vite-node
// probe-card-empty-note.mjs — player report 2g1a222z3u2f6n0a: "Hill Trolls card not
// playable, even though Sauron is at war."
//
// The rules were followed: all six Sauron Elites were on the map, so there was none in
// reinforcements to swap in. The greyed-out Play button never said so; it now does.
// Every card with such a note is checked against the engine: playable with figures left,
// not playable (and explained) without.
import { createGame } from '../src/engine/setup.ts';
import { startGame } from '../src/adapter/wotrAdapter.ts';
import { canPlayCard } from '../src/engine/handlers/registry.ts';
import { cardEmptyNote } from '../src/play/actionText.ts';

let failures = 0;
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
};
const CARDS = [
  ['fp-str-13', 'fp', 'elves', ['regular', 'elite']],
  ['sh-str-11', 'shadow', 'isengard', ['regular']],
  ['sh-str-13', 'shadow', 'isengard', ['regular', 'elite']],
  ['sh-str-14', 'shadow', 'sauron', ['regular', 'elite']],
  ['sh-str-15', 'shadow', 'sauron', ['elite']],
  ['sh-str-17', 'shadow', 'southrons', ['regular']],
  ['sh-str-20', 'shadow', 'sauron', ['regular']],
  ['sh-str-21', 'shadow', 'southrons', ['regular']],
  ['sh-str-22', 'shadow', 'sauron', ['regular', 'elite']],
  ['sh-str-24', 'shadow', 'sauron', ['regular']],
];
console.log('\n=== A card whose figures have run out says so ===');
for (const [id, side, nation, figures] of CARDS) {
  const s = startGame(createGame({ seed: 5 }));
  for (const n of Object.values(s.nations)) { n.active = true; n.step = 0; }
  for (const f of ['regular', 'elite']) s.reinforcements[nation][f] = 3;
  check(`${id}: playable with figures left, no note`, canPlayCard(s, id, side) && cardEmptyNote(s, id) === null, String(cardEmptyNote(s, id)));
  for (const f of figures) {
    // Any one of the figures it can use is enough.
    const t = structuredClone(s);
    for (const g of figures) if (g !== f) t.reinforcements[nation][g] = 0;
    check(`${id}: a ${f} alone is enough`, canPlayCard(t, id, side) && cardEmptyNote(t, id) === null);
  }
  for (const f of figures) s.reinforcements[nation][f] = 0;
  const note = cardEmptyNote(s, id);
  check(`${id}: not playable without, and the note says why`, !canPlayCard(s, id, side) && !!note, String(note));
}
const s = startGame(createGame({ seed: 5 }));
s.reinforcements.elves = { regular: 0, elite: 0, leader: 0 };
check('Kindred of Glorfindel (still playable for its draw) has no note', cardEmptyNote(s, 'fp-str-21') === null);
console.log(failures ? `\n${failures} FAILURE(S)` : '\nall ok');
process.exit(failures ? 1 : 0);
