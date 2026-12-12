#!/usr/bin/env vite-node
// probe-ai-1212.mjs — the Shadow's campaign target skips what it cannot take (2026-12-12).
// AI-vs-AI games ran 1000+ turns: the Shadow's plan aimed at a Stronghold held by more
// defenders than its attack rule will storm (2:1, ten to a stack), or at one a Free Peoples
// card bars once the decks were empty and the ban could no longer be paid off, while
// weakly held Strongholds it could take sat untouched.
import { createGame } from '../src/engine/setup.ts';
import { startGame } from '../src/adapter/wotrAdapter.ts';
import { EVENT_BY_ID } from '../src/engine/data.ts';
import { campaignTarget } from '../src/ai/wotrAI.ts';

let failures = 0;
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
};
const fresh = () => {
  const s = startGame(createGame({ seed: 4 }));
  s.phase = 'actionResolution'; s.currentPlayer = 'shadow'; s.pendingChoice = null;
  for (const n of Object.keys(s.nations)) { s.nations[n].step = 0; s.nations[n].active = true; }
  s.shadowPlanRoll = 50; // plan B: Minas Tirith, Pelargir, Dol Amroth, Helm's Deep, Edoras, Lórien
  return s;
};

console.log('\n=== A Stronghold too strong to storm is passed over ===');
{
  const s = fresh();
  s.regions['minas-tirith'].units = { gondor: { regular: 8, elite: 1 } };
  check('nine in Minas Tirith: march on the next objective', campaignTarget(s, 'shadow') !== 'minas-tirith', campaignTarget(s, 'shadow'));
  const t = fresh();
  t.regions['minas-tirith'].units = { gondor: { regular: 3, elite: 1 } };
  check('four in Minas Tirith: still the objective', campaignTarget(t, 'shadow') === 'minas-tirith', campaignTarget(t, 'shadow'));
}

console.log('\n=== A barred Stronghold the Shadow cannot pay to open is passed over ===');
{
  const barred = (hand) => {
    const s = fresh();
    for (const id of ['minas-tirith', 'pelargir', 'dol-amroth', 'helms-deep', 'edoras']) s.regions[id].control = 'shadow';
    s.cards.fp.table = ['fp-str-02']; // A Power too Great: Lórien, Rivendell, the Grey Havens
    s.cards.shadow.hand = hand;
    return campaignTarget(s, 'shadow');
  };
  const ids = Object.keys(EVENT_BY_ID);
  const strat = ids.find((c) => c.startsWith('sh-') && EVENT_BY_ID[c].deck === 'Strategy' && EVENT_BY_ID[c].playableVia === 'army');
  const char = ids.find((c) => c.startsWith('sh-') && EVENT_BY_ID[c].deck === 'Character');
  const none = barred([]);
  check('no cards to pay: not Lórien, Rivendell or the Grey Havens', !['lorien', 'rivendell', 'grey-havens'].includes(none), none);
  check('cards to pay: Lórien stays the objective', barred([strat, char]) === 'lorien', `${barred([strat, char])} (${strat}, ${char})`);
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
if (failures) process.exit(1);
