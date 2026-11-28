#!/usr/bin/env vite-node
// probe-ai-1128.mjs — the Free Peoples wake the Ents (report xwtcu1kv2lrk63a8).
//  "The FP AI never used the Ent cards to kill Saruman." Gandalf the White (a Companion)
//  stood in Fangorn and Saruman was alone in Orthanc, so any The Ents Awake card would have
//  eliminated him — but it scored as an ordinary Event card and lost to other moves. It now
//  comes first there, and against a garrison of one or two units that three dice can clear.
import { Rng } from 'digital-boardgame-framework';
import { createGame } from '../src/engine/setup.ts';
import { startGame, wotrAdapter } from '../src/adapter/wotrAdapter.ts';
import { chooseAction } from '../src/ai/wotrAI.ts';

let failures = 0;
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
};
const show = (a) => JSON.stringify(a).slice(0, 120);
const ENTS = ['fp-char-19', 'fp-char-20', 'fp-char-21'];

const at = (orthancUnits, card) => {
  const s = startGame(createGame({ seed: 4 }));
  s.phase = 'actionResolution'; s.currentPlayer = 'fp'; s.pendingChoice = null;
  s.nations.isengard.step = 0; s.nations.isengard.active = true;
  Object.assign(s.regions['orthanc'], { units: orthancUnits, leaders: 0, nazgul: 0, characters: ['saruman'] });
  s.characters.inPlay['saruman'] = 'orthanc'; s.characters.entered.push('saruman');
  // Gandalf the White in Fangorn, as he enters play there.
  s.characters.eliminated = [...(s.characters.eliminated ?? []), 'gandalf-grey'];
  s.fellowship.companions = s.fellowship.companions.filter((c) => c !== 'gandalf-grey');
  s.regions['fangorn'].characters = ['gandalf-white'];
  s.characters.inPlay['gandalf-white'] = 'fangorn'; s.characters.entered.push('gandalf-white');
  s.cards.fp.hand = [card, 'fp-str-17'];
  s.dice.fp = ['event', 'character', 'muster']; s.dice.shadow = ['army'];
  return s;
};

console.log('\n=== The Ents Awake against Saruman alone in Orthanc ===');
for (const card of ENTS) {
  const s = at({}, card);
  const legal = wotrAdapter.legalActions(s, 'fp');
  const ents = legal.filter((x) => x.kind === 'playEvent' && x.cardId === card);
  const a = chooseAction(s, 'fp', legal, new Rng(5));
  check(`${card}: offered and chosen`, ents.length > 0 && a.kind === 'playEvent' && a.cardId === card, show(a));
}

console.log('\n=== …and against a small garrison ===');
{
  const s = at({ isengard: { regular: 2, elite: 0 } }, 'fp-char-19');
  s.dice.fp = ['event', 'muster']; // no Character die: a Fellowship move still outranks it (60)
  const legal = wotrAdapter.legalActions(s, 'fp');
  const a = chooseAction(s, 'fp', legal, new Rng(5));
  check('two Regulars in Orthanc: Treebeard is played', a.kind === 'playEvent' && a.cardId === 'fp-char-19', show(a));
}

console.log(failures ? `\n${failures} FAILURE(S)` : '\nall checks passed');
process.exit(failures ? 1 : 0);
