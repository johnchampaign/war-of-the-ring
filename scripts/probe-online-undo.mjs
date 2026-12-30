#!/usr/bin/env vite-node
// probe-online-undo.mjs — take-backs in online games, opt-in at creation, with the
// opponent's agreement (John, 2026-12-30; player report j1nlrn5p728dd580).
//   1. whyFinal over AI games: nothing that rolled, drew a tile or card, or showed a card is
//      ever judged undoable; plain steps (moves, musters, passes) still are.
//   2. The server functions on a throwaway FsStore: ask, allow, refuse, withdraw, play on,
//      several steps, undo twice, and the reported case (a card's "Done" pressed early).
//   3. Secrecy: the trail and hidden cards never reach the other seat.
import { GameServer, NoopNotifier } from 'digital-boardgame-framework/server';
import { FsStore } from 'digital-boardgame-framework/server/node';
import { Rng, jsonCodec } from 'digital-boardgame-framework';
import { rmSync } from 'node:fs';
import { createGame } from '../src/engine/setup.ts';
import { EVENT_CARDS, EVENT_BY_ID } from '../src/engine/data.ts';
import { startGame, wotrAdapter } from '../src/adapter/wotrAdapter.ts';
import { whyFinal, undoOffer, UNDO_TRAIL_MAX } from '../src/adapter/undo.ts';
import { chooseAction } from '../src/ai/wotrAI.ts';
import { undoMove, parseUndoBody } from '../functions/_lib/undo.ts';

let failures = 0;
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${!ok && detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
};
const other = (s) => (s === 'fp' ? 'shadow' : 'fp');
const cards = EVENT_CARDS ?? Object.values(EVENT_BY_ID);

console.log('\n=== what is final ===');
{
  const bad = {}; const kinds = {}; let final = 0, open = 0;
  for (let seed = 1; seed <= 4; seed++) {
    let s = startGame(createGame({ seed })); const rng = new Rng(seed);
    for (let i = 0; i < 4000 && !s.winner; i++) {
      const actor = wotrAdapter.currentActor(s);
      const view = wotrAdapter.viewFor(s, actor);
      const a = chooseAction(view, actor, wotrAdapter.legalActions(view, actor), rng);
      const t = wotrAdapter.applyAction(s, a, actor);
      const why = whyFinal(s, t);
      if (why) final++; else {
        open++; kinds[a.kind] = (kinds[a.kind] ?? 0) + 1;
        const lastSeq = s.log[s.log.length - 1]?.seq ?? 0;
        const fresh = t.log.filter((e) => e.seq > lastSeq);
        if (fresh.some((e) => e.kind === 'roll' || /\brolls?\b.*\d/.test(e.msg) && e.kind !== 'army')) bad.rolled = `${a.kind}: ${fresh.map((e) => e.msg).join(' | ')}`;
        // A card named in a new public line must already have been open to both seats.
        for (const seat of ['fp', 'shadow']) {
          const had = JSON.stringify({ ...wotrAdapter.viewFor(s, seat) });
          for (const e of fresh.filter((x) => !x.secret)) for (const c of cards) {
            if (c.name.length > 8 && e.msg.includes(c.name) && !had.includes(`"${c.id}"`) && !had.includes(c.name)) bad.shown = `${a.kind} → ${seat}: ${e.msg}`;
          }
        }
        for (const side of ['fp', 'shadow']) if (t.cards[side].hand.length > s.cards[side].hand.length) bad.drew = a.kind;
        if ((t.hunt.draws?.at(-1)?.seq ?? 0) > (s.hunt.draws?.at(-1)?.seq ?? 0)) bad.tile = a.kind;
      }
      s = t;
    }
  }
  check('no step that rolled is undoable', !bad.rolled, bad.rolled);
  check('no step that showed a card is undoable', !bad.shown, bad.shown);
  check('no step that drew a card is undoable', !bad.drew, bad.drew);
  check('no step that drew a Hunt tile is undoable', !bad.tile, bad.tile);
  check('both kinds of step were seen', final > 200 && open > 200, JSON.stringify({ final, open }));
  check('Army moves and musters stay undoable', (kinds.moveArmy ?? 0) > 20 && (kinds.recruitUnit ?? 0) > 20, JSON.stringify(kinds));
  check('playing an Event card is final', !kinds.playEvent, JSON.stringify(kinds));
}

// ---- the server ----
const DIR = './.dev-store-undo';
rmSync(DIR, { recursive: true, force: true });
const store = new FsStore(DIR);
const server = new GameServer({
  adapter: wotrAdapter, codec: jsonCodec(), store, notifier: new NoopNotifier(), snapshotHistory: 20,
  gameUrl: (id, tok) => `http://localhost/play/${id}?as=${tok}`,
});
const tokenOf = (u) => new URL(u).searchParams.get('as');
async function make(state, rule = 'ask') {
  if (rule) state.undoRule = rule;
  const r = await server.createGame({ initialState: state, players: ['fp', 'shadow'] });
  return { id: r.gameId, tok: { fp: tokenOf(r.invites.fp), shadow: tokenOf(r.invites.shadow) } };
}
const raw = async (g) => JSON.parse((await store.getLatest(g.id)).state.replace(/^v\d+:/, ''));
const view = async (g, seat) => (await server.fetch(g.id, g.tok[seat])).view;
const play = (g, seat, a) => server.submit(g.id, g.tok[seat], a);
const undo = (g, seat, body) => undoMove(store, g.id, seat, body);
/** The position, without the undo bookkeeping and the log. */
const board = (s) => { const { log, undoTrail, undoSeq, undoHead, undoRequest, undoRefusedAt, undoCount, undoRule, undoOffer: _o, prefs, ...r } = s; return JSON.stringify(r); };
/** A mid-turn Action Resolution position with `side` to move and dice to spare. */
function midTurn(side, dice) {
  const s = startGame(createGame({ seed: 8 }));
  for (const n of Object.values(s.nations)) { n.active = true; n.step = 0; }
  s.phase = 'actionResolution'; s.currentPlayer = side; s.pendingChoice = null;
  s.dice = { fp: ['army', 'muster', 'character'], shadow: ['army', 'muster', 'character'], ...dice };
  return s;
}
const legal = (s, seat) => wotrAdapter.legalActions(s, seat);

console.log('\n=== ask and allow, after the turn has passed ===');
{
  const g = await make(midTurn('shadow'));
  const before = await raw(g);
  await play(g, 'shadow', legal(before, 'shadow').find((a) => a.kind === 'diplomaticAction' || a.kind === 'recruitUnit' && !a.then) ?? { kind: 'pass' });
  // Finish whatever the Action raised, so the turn really passes.
  for (let i = 0; i < 5 && wotrAdapter.currentActor(await raw(g)) === 'shadow'; i++) {
    const s = await raw(g); await play(g, 'shadow', legal(s, 'shadow').find((a) => a.done) ?? legal(s, 'shadow')[0]);
  }
  check('the turn passed to the opponent', wotrAdapter.currentActor(await raw(g)) === 'fp');
  const offer = (await view(g, 'shadow')).undoOffer;
  check('the player is offered their own steps', offer?.steps.length >= 1, JSON.stringify(offer));
  check('the opponent is not', ((await view(g, 'fp')).undoOffer?.steps ?? []).length === 0);
  check('asking works', !(await undo(g, 'shadow', { op: 'ask', count: offer.steps.length })).refused);
  const seen = (await view(g, 'fp')).undoRequest;
  check('the opponent sees the request', seen?.by === 'shadow' && seen.steps.length === offer.steps.length, JSON.stringify(seen));
  check('the asker cannot allow it', /opponent/.test((await undo(g, 'shadow', { op: 'allow', to: seen.to })).refused ?? ''));
  check('a stale answer is refused', !!(await undo(g, 'fp', { op: 'allow', to: seen.to + 7 })).refused);
  const r = await undo(g, 'fp', { op: 'allow', to: seen.to });
  const after = await raw(g);
  check('allowing restores the exact position', !r.refused && board(after) === board(before), r.refused);
  check('it is the asker’s turn again', wotrAdapter.currentActor(after) === 'shadow');
  check('the log says so, publicly', after.log.at(-1).kind === 'undo' && !after.log.at(-1).secret && r.logSeq === after.log.at(-1).seq, after.log.at(-1).msg);
  check('the page can tell the game was wound back', (await view(g, 'fp')).undoCount === 1);
  // Again from the same place: step ids are never reused, so the abandoned line can't return.
  const s2 = await raw(g);
  await play(g, 'shadow', { kind: 'pass' });
  await undo(g, 'shadow', { op: 'ask', count: 1 });
  await undo(g, 'fp', { op: 'allow', to: (await raw(g)).undoRequest.to });
  check('a second take-back also lands right', board(await raw(g)) === board(s2) && (await raw(g)).undoCount === 2);
}

console.log('\n=== refuse, withdraw, play on ===');
{
  const g = await make(midTurn('shadow'));
  await play(g, 'shadow', { kind: 'pass' });
  await undo(g, 'shadow', { op: 'ask', count: 1 });
  const to = (await raw(g)).undoRequest.to;
  check('a second request on top is refused', !!(await undo(g, 'shadow', { op: 'ask', count: 1 })).refused);
  await undo(g, 'fp', { op: 'refuse', to });
  check('refusing closes it', !(await raw(g)).undoRequest && (await view(g, 'shadow')).undoOffer.blocked === 'refused');
  check('the same position can’t be asked about again', !!(await undo(g, 'shadow', { op: 'ask', count: 1 })).refused);

  const h = await make(midTurn('shadow'));
  await play(h, 'shadow', { kind: 'pass' });
  await undo(h, 'shadow', { op: 'ask', count: 1 });
  await play(h, 'fp', { kind: 'setPreference', alwaysAskCombatCard: true });
  check('a preference sent by the page leaves the request open', !!(await raw(h)).undoRequest);
  await undo(h, 'fp', { op: 'allow', to: (await raw(h)).undoRequest.to });
  check('…and survives the take-back', (await raw(h)).prefs?.alwaysAskCombatCard?.fp === true && wotrAdapter.currentActor(await raw(h)) === 'shadow');

  const k = await make(midTurn('shadow'));
  await play(k, 'shadow', { kind: 'pass' });
  await undo(k, 'shadow', { op: 'ask', count: 1 });
  await play(k, 'fp', { kind: 'pass' });
  check('playing on drops the request', !(await raw(k)).undoRequest);
  check('…and the opponent’s step now stands in the way', (await view(k, 'shadow')).undoOffer.blocked === 'opponent');

  const w = await make(midTurn('shadow'));
  await play(w, 'shadow', { kind: 'pass' });
  await undo(w, 'shadow', { op: 'ask', count: 1 });
  check('only the asker can withdraw', !!(await undo(w, 'fp', { op: 'withdraw', to: 0 })).refused);
  check('withdrawing works', !(await undo(w, 'shadow', { op: 'withdraw', to: 0 })).refused && !(await raw(w)).undoRequest);
}

console.log('\n=== the report: “Done” pressed before the card’s attack ===');
{
  const s = midTurn('shadow');
  for (const r of Object.values(s.regions)) r.nazgul = 0;
  s.regions['minas-morgul'].nazgul = 1;
  s.regions['minas-morgul'].characters = ['witch-king'];
  s.characters.inPlay['witch-king'] = 'minas-morgul';
  if (!s.characters.entered.includes('witch-king')) s.characters.entered.push('witch-king');
  s.regions['north-ithilien'].units = { gondor: { regular: 1, elite: 0 } };
  s.dice.shadow = ['event', 'army', 'muster'];
  for (const pile of [s.cards.shadow.draw.character, s.cards.shadow.hand]) { const i = pile.indexOf('sh-char-23'); if (i >= 0) pile.splice(i, 1); }
  s.cards.shadow.hand.push('sh-char-23');
  const g = await make(s);
  await play(g, 'shadow', legal(s, 'shadow').find((a) => a.kind === 'playEvent' && a.cardId === 'sh-char-23'));
  check('playing the card itself can’t be taken back', (await view(g, 'shadow')).undoOffer.steps.length === 0);
  const before = await raw(g);
  await play(g, 'shadow', legal(before, 'shadow').find((a) => a.kind === 'eventTarget' && a.done));
  check('Done ended the card', (await raw(g)).pendingChoice?.kind !== 'eventTarget');
  check('it can be asked back', !(await undo(g, 'shadow', { op: 'ask', count: 1 })).refused, JSON.stringify((await view(g, 'shadow')).undoOffer));
  await undo(g, 'fp', { op: 'allow', to: (await raw(g)).undoRequest?.to });
  check('the attack is on offer again', legal(await raw(g), 'shadow').some((a) => a.kind === 'eventTarget' && a.mode === 'attack'));
}

console.log('\n=== limits and secrecy ===');
{
  const off = await make(midTurn('shadow'), null);
  await play(off, 'shadow', { kind: 'pass' });
  check('a game created without it has none', !!(await undo(off, 'shadow', { op: 'ask', count: 1 })).refused && !(await view(off, 'shadow')).undoOffer);
  check('nothing is recorded there', !(await raw(off)).undoTrail);
  check('bad requests are not parsed', [null, {}, { op: 'ask' }, { op: 'ask', count: 1.5 }, { op: 'allow' }, { op: 'x', to: 1 }].every((b) => parseUndoBody(b) === null));

  // Whole games with it on: the trail stays short, never reaches a view, and a request
  // names no card its reader can't see.
  let steps = 0, leaked = '', long = 0, asked = 0;
  for (let seed = 21; seed <= 23; seed++) {
    let s = startGame(createGame({ seed })); s.undoRule = 'ask'; const rng = new Rng(seed);
    for (let i = 0; i < 700 && !s.winner; i++) {
      const actor = wotrAdapter.currentActor(s), v0 = wotrAdapter.viewFor(s, actor);
      s = wotrAdapter.applyAction(s, chooseAction(v0, actor, wotrAdapter.legalActions(v0, actor), rng), actor);
      steps++;
      if ((s.undoTrail?.length ?? 0) > UNDO_TRAIL_MAX) long++;
      for (const seat of ['fp', 'shadow']) { const v = wotrAdapter.viewFor(s, seat); if (v.undoTrail || v.undoSeq || v.undoHead) leaked = 'trail'; }
      const offer = undoOffer(s, actor);
      if (offer?.steps.length) {
        const { askUndo } = await import('../src/adapter/undo.ts');
        const t = JSON.parse(JSON.stringify(s)); askUndo(t, actor, offer.steps.length); asked++;
        const opp = wotrAdapter.viewFor(t, other(actor)), text = JSON.stringify(opp.undoRequest);
        for (const c of t.cards[actor].hand.concat(t.cards[actor].discardFaceDown ?? [])) if (text.includes(`"${c}"`)) leaked = `${c} in ${text}`;
        const pc = t.pendingCombat;
        if (pc?.step === 'defenderCard' && pc.attackerCard && actor === pc.attacker && JSON.stringify(opp).includes(`"${pc.attackerCard}"`)) leaked = `committed ${pc.attackerCard}`;
      }
    }
  }
  check('no trail or hidden card reaches the other seat', !leaked, leaked);
  check('the trail stays short', long === 0);
  check('enough was asked to mean it', asked > 100, JSON.stringify({ steps, asked }));
}
rmSync(DIR, { recursive: true, force: true });
console.log(failures ? `\n${failures} FAILURE(S)` : '\nall ok');
process.exit(failures ? 1 : 0);
