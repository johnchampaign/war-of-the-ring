// Renders the current player's legal actions as labeled buttons. The UI only ever
// offers actions the engine returned (illegal moves are impossible to attempt).
import { useState } from 'react';
import type { WotrAction } from '../adapter/wotrAction';
import type { GameState } from '../engine/types';
import { useCardArt } from './artCache';
import { describeAction, actionDie, dieOptions, trivialDie } from './actionText';
import { aFace, inNationOrder, cardName } from './names';
import { FACE } from './DiceTray';
import type { Hover } from './HoverPreview';
import type { Side, DieFace } from '../engine/types';

/** Small colour-coded chip marking which action die this action spends (matches the
 *  DiceTray colours), so the cost is visible at a glance. */
export function DieTag({ face }: { face: string }) {
  const f = FACE[face] ?? { label: face, bg: '#555' };
  return <span style={{ background: f.bg, color: '#fff', borderRadius: 4, padding: '1px 5px', fontSize: 10, lineHeight: TAG_LINE, fontWeight: 700, flexShrink: 0 }}>{f.label}</span>;
}

// The fixed die column every action button starts with: the die it spends, or a
// "choose die" pointer when more than one die could pay.
/** Explicit line heights for the action list: a button's and a board hint's text line,
 *  and the small die / "Map" tag inside them (shorter, so it never sets the height). */
const LINE = '18px';
const TAG_LINE = '14px';
const DIE_COL = { width: 62, flexShrink: 0, display: 'flex', alignItems: 'center' } as const;
const CHOOSE_DIE = <span style={{ fontSize: 10, color: '#cb8', whiteSpace: 'nowrap' }}>choose die ▸</span>;

/** What an action references for the hover inspector (a Companion/Minion or a card). */
function actionHover(a: WotrAction): Hover {
  if ((a.kind === 'changeGuide' || a.kind === 'separateCompanion' || a.kind === 'companionMuster') && a.companion) return { kind: 'character', id: a.companion };
  if (a.kind === 'eventTarget' && a.companion) return { kind: 'character', id: a.companion };
  if (a.kind === 'bringMinion') return { kind: 'character', id: a.minion };
  if (a.kind === 'playEvent') return { kind: 'card', id: a.cardId };
  return null;
}

export function ActionPanel({ actions, onAction, onHover, yourTurn, gameOver, view, you, boardHints = [], boardNote, blocked = [], selectedDie, compact }: {
  actions: WotrAction[]; onAction: (a: WotrAction) => void; onHover?: (h: Hover) => void; yourTurn: boolean; gameOver: boolean; view: GameState; you: Side | null;
  /** One line per thing the MAP offers that this list doesn't (army moves, siege
   *  assaults, musters and Minion entries, character moves). Rendered as pointers, and
   *  counted by the "nothing to do" check below — so stripping a board-driven action
   *  from the list can never make the panel claim there is nothing to do. */
  boardHints?: string[];
  /** A brown ⚑ note for a board click the map banner already spells out (a card's
   *  target to strike), shown when the panel has nothing else — like a reveal's. */
  boardNote?: string;
  /** Actions the player would normally have, that a card or rule is barring right now.
   *  They are LISTED, greyed, with the reason on hover — removing them outright made
   *  it look as though the game had forgotten the action existed (player report
   *  3k6l6x4l0t3t4q5q, on Threats and Promises). They never count as something to do. */
  blocked?: { action: WotrAction; reason: string }[];
  selectedDie?: DieFace | null; compact?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  // An action held back by the Mordor guard (below) until the player confirms it.
  const [held, setHeld] = useState<WotrAction | null>(null);
  const send = async (a: WotrAction) => { setHeld(null); setBusy(true); try { await onAction(a); } finally { setBusy(false); } };
  // Entering Mordor is only possible in the Fellowship phase (p.43), and both ending the
  // phase and naming a new Guide (the phase's last act, p.38) close that window until
  // next turn. At the table nobody forgets; on screen it was one line among several and
  // a Guide change first quietly cost a whole turn (player reports kq8go7sm01b05hqx,
  // 1a71ivyoeg7in1t4). So Enter Mordor gets its own prominent button, and either way
  // of closing the phase without it asks once.
  const mordor = actions.find((a) => a.kind === 'enterMordor');
  const click = (a: WotrAction) => {
    if (mordor && (a.kind === 'skipFellowshipPhase' || a.kind === 'changeGuide')) { setHeld(a); return; }
    return send(a);
  };

  if (gameOver) {
    return <div style={panel}><h3>Game over</h3><p>{view.winner === 'fp' ? 'Free Peoples win' : 'Shadow wins'} — {view.winReason}</p></div>;
  }
  if (!yourTurn) return <div style={panel}>Waiting for the other player…</div>;

  // Pass is promoted to a prominent top button (Ira #8) so it's never lost in the list.
  const pass = actions.find((a) => a.kind === 'pass');
  // The action that FINISHES what is in progress — a card's "done", the end of a
  // Character-move chain, declining a second Army move or a second Muster figure, the
  // end of the Fellowship phase. Each ends your part and hands play on, much as Pass
  // does, so the big button becomes it instead of sitting greyed out with a lookalike
  // in the list (player report 60165i6x3v273m52).
  const finish = actions.find((a) => (a.kind === 'eventTarget' && a.done) || a.kind === 'charMove2'
    || (a.kind === 'armyMove2' && a.done) || (a.kind === 'recruitSecond' && a.done) || a.kind === 'skipFellowshipPhase'
    || a.kind === 'freeCharEvent');
  // Plain "Done": the player knows what they are in the middle of, and the board hint
  // says it too (player report 1o2x3x6h5x510p68).
  const finishLabel = !finish ? '' : finish.kind === 'skipFellowshipPhase' ? 'End the Fellowship phase' : 'Done';
  // "Discard a die" is a last-resort action and the engine offers one per distinct
  // face, so a full roll put up to five near-identical lines at the top of the list
  // (player report 1v1g2y5x095p2m1n). They collapse into ONE button with the same
  // face picker the other ambiguous actions use.
  const allSkips = actions.filter((a) => a.kind === 'skipDie') as Extract<WotrAction, { kind: 'skipDie' }>[];
  const live = actions.filter((a) => a.kind !== 'pass' && a.kind !== 'skipDie' && a !== finish && a !== mordor);
  const reasonFor = new Map<WotrAction, string>(blocked.map((b) => [b.action, b.reason]));
  // Barred actions sort in with the real ones (same kind, same Nation order), so a
  // greyed "advance Rohan" sits where the player expects it, not in a footnote.
  const ordered = inNationOrder([...live, ...blocked.map((b) => b.action)]);
  // Removing A Power too Great / The Power of Tom Bombadil costs a die plus one Army
  // card and one Character card from hand; the engine offers every pairing as its own
  // action, which listed up to a dozen near-identical lines. One "Remove …" button per
  // card opens a picker for the two cards instead (player reports 1k51305m1h4v3u6t,
  // 1fp9k4mwdab07cvs).
  type ForceDiscard = Extract<WotrAction, { kind: 'forceDiscardCard' }>;
  const isFD = (a: WotrAction): a is ForceDiscard => a.kind === 'forceDiscardCard' && !reasonFor.has(a);
  const pairGroups = new Map<string, ForceDiscard[]>();
  for (const a of ordered) if (isFD(a) && a.via === 'cards') pairGroups.set(a.cardId, [...(pairGroups.get(a.cardId) ?? []), a]);
  // The Free Peoples' ways to discard a Shadow table card (Will of the West die, or any
  // other die plus an Elven Ring, or any die under the card's own condition) are one
  // choice: the die the player spends says which (player report 2y64572r4r1s1e02).
  const fpGroups = new Map<string, ForceDiscard[]>();
  for (const a of ordered) if (isFD(a) && a.via !== 'cards') fpGroups.set(a.cardId, [...(fpGroups.get(a.cardId) ?? []), a]);
  const merged = new Map<ForceDiscard, ForceDiscard[]>(); // first of a group -> the whole group
  for (const g of fpGroups.values()) if (g.length > 1) merged.set(g[0]!, g);
  const rest = ordered.filter((a) => !(isFD(a) && (a.via === 'cards'
    ? pairGroups.get(a.cardId)![0] !== a
    : (fpGroups.get(a.cardId)?.length ?? 0) > 1 && fpGroups.get(a.cardId)![0] !== a)));
  const sel = selectedDie ?? null;
  // The second half of a die's Action (a second Army move, a second recruit, more
  // Character moves) can't be passed out of — but the Pass button stays in place,
  // greyed, like it does while a die is selected, so the list doesn't jump
  // (player report 423m415l300y1l4z).
  // ANY pending choice counts — separating Companions, placing a revealed Fellowship,
  // a card's follow-up — not just the second half of a die; otherwise the tooltip
  // blamed the dice count (player report 6s0u2h6k561e3n0u).
  const midAction = !pass && !!view.pendingChoice;
  const passOff = !pass || !!sel;
  // Why Pass is off right now — it is ALWAYS on screen (below), so every off state
  // needs its own sentence. The plain "you simply may not pass yet" case is the
  // rulebook's condition: you may pass only while you hold FEWER unused Action dice
  // than your opponent (p.21).
  const passWhyOff = midAction ? 'Finish this Action first'
    : sel ? 'Click your selected die again (or pick another) to pass'
      : !pass ? 'You can pass only while you have fewer Action dice left than your opponent'
        : undefined;
  // A die picked in the tray decides which die "Discard" spends, like every other
  // action (player report: the discard button still asked which die).
  const skips = sel ? allSkips.filter((a) => a.face === sel) : allSkips;
  const faceLabel = sel ? (FACE[sel]?.label ?? sel) : null;

  // A board-placement choice (e.g. the Fellowship was revealed by the Hunt and must be
  // moved) blocks every die action until it's resolved on the MAP. When that's pending,
  // the panel must point the player at the board, NOT say "pick another die or Pass"
  // (they can do neither). Maps the pending kind to a plain-language instruction.
  const pendingHint: Record<string, string> = {
    revealMove: 'The Fellowship was revealed — place it first by clicking a highlighted region on the map.',
    separateMove: 'Finish separating the Companions first — click a highlighted region on the map.',
    declareFellowship: 'Declare the Fellowship first — click a highlighted region on the map.',
  };
  const boardPending = boardNote ?? (view.pendingChoice ? pendingHint[view.pendingChoice.kind] : undefined);
  // The character-move chain (one Character die moves all eligible figures, p.24)
  // parks EVERY other action until it's answered; its own note (below) says how to end
  // it — the big button reads "Done" meanwhile — so it has no line in pendingHint. Without this line a player who just did what they wanted
  // (e.g. moved Gandalf to activate Rohan) sees their Muster dice dead and no
  // explanation (player report: "I should now be able to advance Rohan using [M]
  // dice but can't" — filed mid-chain).
  // Worded and styled like the other "finish this first" notes, below the list (player
  // report 2w1m6i103h1m286n); the "your other dice unlock" line went — the Action ends
  // with the move and play passes to the opponent (reports 101p3k1y524x2v48, 231u2i4l5p19426w).
  const chainNote = view.pendingChoice?.kind === 'charMove2'
    ? 'Character move in progress — move more Characters on the map, or click "Done" to end the Action.'
    : undefined;

  // Combat/hunt decisions are handled by the DecisionModal; this list is the
  // ordinary action menu (the caller filters those out before passing actions).
  return (
    <div style={panel}>
      {/* No "Actions for the … die" header: it appeared and vanished with the
          selection and shoved the whole list up and down, and the dice tray above
          already says "click a die to see its actions / click again to show all"
          (player report 563w3w120q5v372d). */}
      {(
        // Picking a die means you are acting with it, so Pass is off until you clear
        // the selection (player report 111g4j5g2n4q3x2g).
        // ...and it has to LOOK off, not just be off — a full-brightness button that
        // silently ignores the click reads as a broken game (player report
        // 2p206p523z253b02).
        // The button is never REMOVED either: dropping it from the layout whenever
        // passing is illegal shoved the whole action list up and down between turns
        // (player report 1j0k1n13646w0p3f). It is always here, greyed when off.
        <button disabled={busy || (finish ? false : passOff)} title={finish ? undefined : passWhyOff} onClick={() => (finish ? click(finish) : pass && click(pass))}
          style={{ display: 'block', width: '100%', textAlign: 'center', margin: compact ? '0 0 3px' : '0 0 8px', padding: compact ? '3px 10px' : '9px 10px', borderRadius: 6, fontSize: compact ? 11 : 14, fontWeight: 700,
            ...((finish ? false : passOff) ? { background: '#241f16', color: '#6d6455', border: '1px solid #3a342a', cursor: 'default' } : { background: '#4a3a1a', color: '#ffe08a', border: '1px solid #7a5f24', cursor: 'pointer' }) }}
          data-testid="main-button">
          {/* Same label either way — the greyed look says it's off (player report 1r510z456m0z6p35). */}
          {finish ? finishLabel : 'Pass'}
        </button>
      )}
      {mordor && (
        <button disabled={busy} onClick={() => send(mordor)} data-testid="enter-mordor"
          style={{ display: 'block', width: '100%', textAlign: 'center', margin: compact ? '0 0 3px' : '0 0 8px', padding: compact ? '3px 10px' : '9px 10px', borderRadius: 6, fontSize: compact ? 11 : 14, fontWeight: 700,
            background: '#5a1f12', color: '#ffd0a0', border: '1px solid #b4502a', cursor: 'pointer' }}>
          🌋 Enter Mordor
        </button>
      )}
      {held && mordor && (
        <div style={{ color: '#f0d090', background: '#3a2a12', border: '1px solid #6a531f', borderRadius: 6, padding: '7px 10px', margin: '4px 0', fontSize: 13 }}>
          <div>⚑ The Fellowship has not entered Mordor. {held.kind === 'changeGuide' ? 'Naming a new Guide ends the Fellowship phase' : 'Ending the Fellowship phase now'} means it cannot enter until next turn.</div>
          <div style={{ display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
            <button disabled={busy} onClick={() => send(mordor)} style={{ ...btn, width: 'auto', margin: 0 }}>Enter Mordor first</button>
            <button disabled={busy} onClick={() => send(held)} style={{ ...btn, width: 'auto', margin: 0 }}>{held.kind === 'changeGuide' ? 'Name the Guide anyway' : 'End the phase anyway'}</button>
            <button disabled={busy} onClick={() => setHeld(null)} style={{ ...btn, width: 'auto', margin: 0 }}>Cancel</button>
          </div>
        </div>
      )}
      {/* The Ents Awake rider: one Character Event playable without a die. Surface it — a
          player couldn't tell why a card was suddenly playable ("I didn't have an [E] or
          [C] die left... so I did"). A side-panel note beside the actions it explains, not
          a banner over the map (player report enct4qpf6xejvy6o). */}
      {you === 'fp' && view.flags?.fpFreeCharEventThisTurn && (
        <div style={{ color: '#bfe6bf', background: '#1d2f1d', border: '1px solid #3a5a3a', borderRadius: 6, padding: '7px 10px', margin: '4px 0', fontSize: 13 }}>
          🌳 The Ents Awake: your next Character Event card is played without spending a die.
        </div>
      )}
      {/* The Ring-bearers standing in Gorgoroth, Barad-dûr or Nurn are NOT on the Mordor
          Track (p.44: the Track is no part of Gorgoroth) — it is entered only from
          Morannon or Minas Morgul, in a Fellowship phase (p.43). Legal, but a dead end
          that the map makes look like the way in, and nothing on screen said how to
          get out (player report 8yanxshulp0d7isf). */}
      {you === 'fp' && !view.fellowship.mordor && ['gorgoroth', 'barad-dur', 'nurn'].includes(view.fellowship.location) && (
        <div data-testid="mordor-dead-end" style={{ color: '#f0d090', background: '#3a2a12', border: '1px solid #6a531f', borderRadius: 6, padding: '7px 10px', margin: '4px 0', fontSize: 13 }}>
          ⚑ The Fellowship is inside Mordor's borders but not on the Mordor Track. The Track is entered only from Morannon or Minas Morgul:
          {view.fellowship.hidden ? '' : ' hide the Fellowship (a Character die),'} move it (a Character die) so it has Progress, then in a Fellowship phase declare it in Morannon or Minas Morgul and press “Enter Mordor”.
        </div>
      )}
      {/* Board-driven actions live on the MAP (not in this list) — point the player
          there, one line per kind that is actually available right now. */}
      {boardHints.map((hint) => (
        // The same box as an action button — padding, border and an explicit line
        // height — so a hint and a button are the same height (player report
        // 231c1m1h6s5a5e2g: the hints sat a pixel short).
        <div key={hint} style={{ display: 'flex', alignItems: 'center', gap: 6, background: '#23341f', border: '1px solid #4a6a3a', borderRadius: 5, padding: '7px 10px', margin: '3px 0', fontSize: 12, lineHeight: LINE, color: '#cfe6c0' }}>
          <span style={{ background: '#3f5a33', color: '#fff', borderRadius: 4, padding: '1px 5px', fontSize: 10, lineHeight: TAG_LINE, fontWeight: 700 }}>Map</span>
          <span>{hint}</span>
        </div>
      ))}
      {rest.map((a, i) => {
        if (isFD(a) && a.via === 'cards') {
          return <RemoveWithCardsButton key={i} acts={pairGroups.get(a.cardId)!} disabled={busy} onClick={click} onHover={onHover}
            options={you ? dieOptions(a, view, you) : []} forceDie={sel} compact={compact} />;
        }
        const group = isFD(a) ? merged.get(a) : undefined;
        if (group && you) {
          // Each die face maps to the cheapest way it can pay: a Will die → the Will
          // clause; any other die → the card's free condition if it holds, else the
          // Elven Ring clause.
          const byFace = new Map<DieFace, WotrAction>();
          for (const via of ['will', 'die', 'ring'] as const) {
            const g = group.find((x) => x.via === via);
            if (g) for (const f of dieOptions(g, view, you)) if (!byFace.has(f)) byFace.set(f, g);
          }
          return <ActionButton key={i} action={{ ...group[0]!, via: group.some((x) => x.via === 'die') ? 'die' : 'will' }} disabled={busy} onClick={click} onHover={onHover}
            options={[...byFace.keys()]} pickAction={(f) => byFace.get(f)!} forceDie={sel} compact={compact} />;
        }
        return <ActionButton key={i} action={a} disabled={busy} onClick={click} onHover={onHover}
          options={you ? dieOptions(a, view, you) : []} forceDie={sel} compact={compact} blockedReason={reasonFor.get(a)} view={view} />;
      })}
      {skips.length > 0 && <DiscardDieButton skips={skips} disabled={busy} onClick={click} compact={compact} />}
      {chainNote && (
        <div style={{ color: '#f0d090', background: '#3a2a12', border: '1px solid #6a531f', borderRadius: 6, padding: '7px 10px', margin: '4px 0', fontSize: 13 }}>⚑ {chainNote}</div>
      )}
      {/* Not when the big button is the move (e.g. "End the Fellowship phase" while the
          map banner asks for a declaration): "No actions." would be wrong. */}
      {live.length === 0 && !mordor && skips.length === 0 && boardHints.length === 0 && !chainNote && (!finish || !!boardPending) && (
        boardPending
          ? <div style={{ color: '#f0d090', background: '#3a2a12', border: '1px solid #6a531f', borderRadius: 6, padding: '7px 10px', fontSize: 13 }}>⚑ {boardPending}</div>
          : <div style={{ color: '#999' }}>{sel ? `No ${faceLabel} actions — pick another die or Pass.` : 'No actions.'}</div>
      )}
    </div>
  );
}

// The collapsed "Discard a die" control: one button for every face the engine would
// have listed separately. A single face submits straight away (there is nothing to
// choose); more than one opens the face picker.
function DiscardDieButton({ skips, disabled, onClick, compact }: { skips: Extract<WotrAction, { kind: 'skipDie' }>[]; disabled: boolean; onClick: (a: WotrAction) => void; compact?: boolean }) {
  const [picking, setPicking] = useState(false);
  const faces = [...new Set(skips.map((a) => a.face))] as DieFace[];
  const only = faces.length === 1 ? faces[0]! : null;
  const bstyle = compact ? { ...btn, margin: '1px 0', padding: '1px 8px', fontSize: 11, lineHeight: 1.2 } : btn;
  return (
    <div>
      <button disabled={disabled} onClick={() => (only ? onClick({ kind: 'skipDie', face: only }) : setPicking((p) => !p))}
        style={{ ...bstyle, display: 'flex', alignItems: 'center', gap: 8 }}>
        <span style={DIE_COL}>{only ? <DieTag face={only} /> : CHOOSE_DIE}</span>
        <span style={{ minWidth: 0 }}>{only ? `Discard ${aFace(only)} die` : 'Discard an Action die (no effect)'}</span>
      </button>
      {picking && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, padding: '2px 0 6px 10px' }}>
          <span style={{ fontSize: 11, color: '#998', alignSelf: 'center' }}>discard:</span>
          {faces.map((f) => (
            <button key={f} disabled={disabled} onClick={() => { setPicking(false); onClick({ kind: 'skipDie', face: f }); }}
              style={{ cursor: 'pointer', border: 'none', background: 'none', padding: 0 }}><DieTag face={f} /></button>
          ))}
        </div>
      )}
    </div>
  );
}

// A normal action button. For "Play event" it shows the card-art thumbnail (when
// downloaded). When more than one die could pay for the action, the first click opens
// a die-picker (the player chooses which to spend); one option submits directly.
function ActionButton({ action, disabled, onClick, onHover, options, forceDie, compact, blockedReason, pickAction, view }: { action: WotrAction; disabled: boolean; onClick: (a: WotrAction) => void; onHover?: (h: Hover) => void; options: DieFace[]; forceDie?: DieFace | null; compact?: boolean; blockedReason?: string;
  /** A button standing for several engine actions told apart only by the die that pays
   *  (the Palantír's Will / Elven Ring clauses): which action a given die submits. */
  pickAction?: (f: DieFace) => WotrAction; view?: GameState }) {
  const [picking, setPicking] = useState(false);
  const submit = (f: DieFace): void => onClick({ ...(pickAction ? pickAction(f) : action), die: f } as WotrAction);
  const cardId = action.kind === 'playEvent' ? action.cardId : null;
  const art = useCardArt(cardId);
  const target = actionHover(action);
  const hov = target && onHover ? { onMouseEnter: () => onHover(target), onMouseLeave: () => onHover(null) } : {};
  const die = actionDie(action);
  // When the player has pre-selected a die that can pay for this action, spend it
  // directly (no per-action die-picker) — the choice was already made up top.
  const forced = forceDie && options.includes(forceDie) ? forceDie : null;
  // The die tag should show the die that will ACTUALLY be spent. When the canonical
  // die (e.g. Muster) isn't in the player's pool but a wildcard is — a Will of the
  // West, or an Army/Muster die paying for a card — show that substitute. Otherwise
  // a muster button advertises a Muster die the player never rolled, which reads as
  // "I can't muster despite nations at war" (reported).
  // A plain Army/Muster die against the Army/Muster hybrid is not a real choice:
  // spend the plain one (trivialDie). Everything else still asks.
  const trivial = forced ? null : trivialDie(options, action.kind);
  const tagDie = forced ?? trivial ?? (die && options.includes(die as DieFace) ? (die as DieFace) : options[0] ?? die);
  const ambiguous = !forced && options.length > 1 && !trivial;
  const onMain = () => {
    if (forced) submit(forced);
    else if (trivial) submit(trivial);
    else if (ambiguous) setPicking((p) => !p);
    else if (pickAction && options.length === 1) submit(options[0]!);
    else onClick(action);
  };
  const base = compact ? { ...btn, margin: '1px 0', padding: '1px 8px', fontSize: 11, lineHeight: 1.2 } : btn;
  // A barred action LOOKS barred — greyed, not clickable — and says why on hover.
  const bstyle = blockedReason ? { ...base, background: '#241f16', color: '#6d6455', border: '1px solid #3a342a', cursor: 'default' } : base;
  return (
    <div>
      <button disabled={disabled || !!blockedReason} title={blockedReason} onClick={onMain} {...hov} style={{ ...bstyle, display: 'flex', alignItems: 'center', gap: 8 }}>
        {/* An ambiguous action shows no die tag: the tag used to advertise the die the
            old auto-pick would have spent, which no longer happens — the player
            chooses (player report 5z0v4l0v36546w4k). */}
        {/* A FIXED column for the die chip, so every action's text starts at the same x
            — the chips are different widths ("Char" vs "Army/Mus") and an ambiguous
            action shows none at all, which left the list looking ragged (player report
            1q5s140023682d2j: these lists should be padded the way the log is). */}
        {/* An ambiguous action's "choose die" sits in that same column, where its die
            would otherwise be (player report 3k081r652z44460p). */}
        {/* Mid-Action the choices spend no die of their own, so an empty column would
            only indent them (player report 6x1d086j0p221v49). */}
        {(ambiguous || tagDie || !view?.pendingChoice) && (
          <span style={DIE_COL}>
            {ambiguous ? CHOOSE_DIE : tagDie && <DieTag face={tagDie} />}
          </span>
        )}
        {art && <img src={art} alt="" style={{ height: compact ? 30 : 48, borderRadius: 3, flexShrink: 0 }} />}
        <span style={{ minWidth: 0 }}>{describeAction(action, view)}</span>
      </button>
      {picking && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, padding: '2px 0 6px 10px' }}>
          <span style={{ fontSize: 11, color: '#998', alignSelf: 'center' }}>spend:</span>
          {options.map((f) => (
            <button key={f} disabled={disabled} onClick={() => { setPicking(false); submit(f); }}
              title={pickAction && (pickAction(f) as { via?: string }).via === 'ring' ? 'Also spends one Elven Ring' : undefined}
              style={{ cursor: 'pointer', border: 'none', background: 'none', padding: 0 }}><DieTag face={f} /></button>
          ))}
        </div>
      )}
    </div>
  );
}

/** "Remove A Power too Great / The Power of Tom Bombadil": any die, plus one Army
 *  Event card and one Character Event card from hand, both the player's pick. One pair
 *  on offer submits straight away; otherwise the button opens a two-row card picker
 *  (hover a card to read it), and the die picker after it when more than one die fits. */
function RemoveWithCardsButton({ acts, disabled, onClick, onHover, options, forceDie, compact }: { acts: Extract<WotrAction, { kind: 'forceDiscardCard' }>[]; disabled: boolean; onClick: (a: WotrAction) => void; onHover?: (h: Hover) => void; options: DieFace[]; forceDie?: DieFace | null; compact?: boolean }) {
  const [open, setOpen] = useState(false);
  const [army, setArmy] = useState<string | null>(null);
  const [char, setChar] = useState<string | null>(null);
  const armies = [...new Set(acts.map((a) => a.discardStrategy!))];
  const chars = [...new Set(acts.map((a) => a.discardCharacter!))];
  const a = armies.length === 1 ? armies[0]! : army;
  const c = chars.length === 1 ? chars[0]! : char;
  const chosen = a && c ? acts.find((x) => x.discardStrategy === a && x.discardCharacter === c) ?? null : null;
  const base = compact ? { ...btn, margin: '1px 0', padding: '1px 8px', fontSize: 11, lineHeight: 1.2 } : btn;
  const cardRow = (label: string, ids: string[], pick: string | null, set: (id: string) => void) => (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center', margin: '2px 0' }}>
      <span style={{ fontSize: 11, color: '#998', width: 92 }}>{label}</span>
      {ids.map((id) => (
        <button key={id} disabled={disabled || ids.length === 1} onClick={() => set(id)}
          onMouseEnter={() => onHover?.({ kind: 'card', id })} onMouseLeave={() => onHover?.(null)}
          style={{ fontSize: 11, padding: '2px 6px', borderRadius: 4, cursor: ids.length === 1 ? 'default' : 'pointer',
            background: (ids.length === 1 || pick === id) ? '#5a4a26' : '#2c2619', color: '#f0e9d8', border: `1px solid ${(ids.length === 1 || pick === id) ? '#a8873f' : '#554'}` }}>
          {cardName(id)}
        </button>
      ))}
    </div>
  );
  const name = cardName(acts[0]!.cardId);
  return (
    <div>
      {!open && (
        <button disabled={disabled} onClick={() => setOpen(true)} style={{ ...base, display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={DIE_COL}>{options.length === 1 ? <DieTag face={options[0]!} /> : CHOOSE_DIE}</span>
          <span style={{ minWidth: 0 }}>Remove {name} (discard an Army card and a Character card)</span>
        </button>
      )}
      {open && (
        <div style={{ border: '1px solid #554', borderRadius: 5, padding: '6px 8px', margin: '3px 0', background: '#2a2419' }}>
          <div style={{ fontSize: 12, marginBottom: 4 }}>Remove {name} — choose the two cards to discard:</div>
          {cardRow('Army card:', armies, army, setArmy)}
          {cardRow('Character card:', chars, char, setChar)}
          <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
            {chosen && <ActionButton action={chosen} disabled={disabled} onClick={(x) => { setOpen(false); onClick(x); }} options={options} forceDie={forceDie} compact />}
            <button disabled={disabled} onClick={() => setOpen(false)} style={{ ...base, width: 'auto', fontSize: 11 }}>Cancel</button>
          </div>
        </div>
      )}
    </div>
  );
}

const panel: React.CSSProperties = { width: '100%', boxSizing: 'border-box', padding: 12, background: '#211c14', color: '#eee', fontFamily: 'system-ui' };
const btn: React.CSSProperties = { display: 'block', width: '100%', textAlign: 'left', margin: '3px 0', padding: '7px 10px', background: '#3a3326', color: '#f0e9d8', border: '1px solid #554', borderRadius: 5, cursor: 'pointer', fontSize: 13, lineHeight: LINE, boxSizing: 'border-box' };
