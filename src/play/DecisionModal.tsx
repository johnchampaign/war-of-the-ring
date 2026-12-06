// Focused overlay for the "you must decide now" moments the engine pauses on:
// an interactive battle (combat-card play, casualty choice, continue/retreat) and
// the Hunt damage choice. These are the PendingChoice kinds the combat/hunt
// sub-machines emit; surfacing them as a modal (instead of buried buttons) makes
// the mid-resolution decisions legible. The modal only shows for the player who
// owns the choice; the opponent sees a passive "resolving battle…" note.
import { useState } from 'react';
import { describeAction, isDecisionAction, eventChoiceInModal, combatTitle } from './actionText';
import { RollLine, CorruptionLine, describeDraw, HuntTileFace, strongholdRevealLine, type Draw } from './huntView';
import { HuntInfoModal } from './HuntInfoModal';
import { useCardArt, backId } from './artCache';
import { RollRow, CardRollRows } from './combatDice';
import { NoticeText } from './NoticePopup';
import { BattleSummary } from './BattlePopup';
import { CardZoom } from './HandStrip';
import type { BattleRecord, GameState, Side, Nation } from '../engine/types';
import { eliteHasReplacement, preCombatRetreatBlocked } from '../engine/combat';
import { combatModsFor } from '../engine/combatCards';
import type { WotrAction } from '../adapter/wotrAction';
import mapData from '../../assets/map.json';
import { characterSide, nationName, sideOfNation } from '../engine/data';
import { forceLeadership } from '../engine/armies';
import { charName, charDef } from './charInfo';
import { cardSideLine, inNationOrder } from './names';
import eventCards from '../../assets/event-cards.json';
import { RevealedDot } from './RingIcon';

const CARD = new Map<string, any>((eventCards as { cards: any[] }).cards.map((c) => [c.id, c]));
const rName = (id: string): string => (mapData as any).regions[id]?.name ?? id;
const cardName = (id: string): string => CARD.get(id)?.name ?? id;
const sideName = (s: Side) => (s === 'fp' ? 'Free Peoples' : 'Shadow');

const CHOICE_TITLE: Record<string, string> = {
  combatCard: 'Play a Combat Card?',
  combatCasualties: 'Choose your casualties',
  valinorCasualties: 'Return to Valinor — how do the Elves absorb the losses?',
  eventCasualties: 'How does your Army absorb the losses?',
  combatContinue: 'Continue the attack?',
  combatRetreat: 'Retreat or stand?',
  retreatTo: 'Retreat — click a highlighted region on the map',
  eaglesRefuge: 'The Eagles are Coming! — fly the surviving Nazgûl to a Sauron Stronghold (click it on the map)',
  cardRetreat: 'Dead Men of Dunharrow — retreat the Army (click a highlighted region on the map)',
  combatKill: 'Your Combat card strikes — choose the figure it eliminates',
  preCombatRetreat: 'Retreat before combat — choose a destination',
  huntDamage: 'The Hunt strikes!',
  huntPreventDraw: 'Prevent the Hunt tile draw? (you won’t see it)',
  huntRedraw: 'Redraw the Hunt tile?',
  siegeWithdraw: 'Withdraw into the siege, or fight in the open?',
  // The buttons below already spell out the cost; repeating it in the heading is noise
  // (player report 133g2j5e39573409).
  siegeExtend: 'Press the assault?',
  advanceHoldBack: 'You took the region — keep any figures back where you attacked from?',
  advanceChoice: 'The field is yours — advance into the region?',
  nazgulStrike: 'The Nazgûl find the Fellowship — discard one Free Peoples card from the table, or roll for the Hunt?',
  relieveAdvance: 'The siege is broken — advance your Army into the region?',
  besiegerAdvance: 'They have fallen back inside — advance and lay siege?',
  wordsOfPower: 'Words of Power — choose the Companion whose Leadership and special abilities are cancelled this Combat round',
  whiteRider: 'The White Rider — forfeit Gandalf’s Leadership to negate all Nazgûl Leadership?',
  balrog: 'Balrog of Moria — discard it to draw an extra Hunt tile?',
  crebain: 'Flocks of Crebain — discard for +1 to all Hunt dice this roll?',
  bonusDraw: 'The Palantír of Orthanc — draw a card?',
  guideDraw: 'Gandalf the Grey — draw a card?',
  guideChoice: 'The Fellowship has changed — who is its Guide?',
  freeCharEvent: 'The Ents Awake — play a Character Event card now, without a die?',
  sorcererDraw: 'The Witch-king’s Sorcery — draw a card?',
  lureChoice: 'Lure of the Ring — the Ring tempts a Companion',
  removeExcess: 'Over the 10-unit stacking limit — remove the excess',
  stormcrowLoss: 'Stormcrow — choose a unit to eliminate',
  breakingSep: 'The Breaking of the Fellowship — choose a Companion to separate',
  discardCard: 'Over the hand limit — choose a card to discard',
  wornDiscard: 'Worn with Sorrow and Toil — discard a Free Peoples Character card',
};

// A variable-size Combat card asks its owner how big to make it — and what that
// costs differs per card: Relentless Assault and Onslaught are paid in hits on your
// OWN units, Dread and Despair in points of Nazgûl Leadership. "How much will you
// pay for this card?" told the player neither (report 4z435k6d6z574g1u), so the
// prompt names the card and the currency.
function cardCostTitle(data: { card?: string; kind?: string } | undefined): string {
  const title = data?.card ? (CARD.get(data.card)?.combat?.title ?? cardName(data.card)) : 'This Combat card';
  if (data?.kind === 'nazgulLeadership') return `${title} — how many points of Nazgûl Leadership will you forfeit?`;
  if (data?.kind === 'selfHits') return `${title} — how many hits will you inflict on your own units?`;
  return `${title} — how big do you make it?`;
}

// Heroic Death is optional and the owner picks the victim (Card Text Reference), so
// the prompt says how many hits are on the table to cancel.
function heroicDeathTitle(data: { hits?: number } | undefined): string {
  const n = data?.hits ?? 0;
  return `Heroic Death — the enemy scored ${n} hit${n === 1 ? '' : 's'} against you: sacrifice a Leader or a Companion to cancel?`;
}

function lureTitle(data: { companion?: string; level?: number } | undefined): string {
  if (!data?.companion) return CHOICE_TITLE.lureChoice!;
  return `Lure of the Ring — the Ring tempts ${charName(data.companion)}: take ${data.level ?? 0} Corruption, or eliminate him?`;
}

/** The actions this modal renders as its choices. Shared with the page's "Peek board"
 *  toggle so every modal that covers the board also offers the peek — Event-card picks
 *  (Stormcrow, Fear! Fear! Foes!) went through a second path the toggle didn't know
 *  about (player reports 2r5l183z6n6f460d, 113f0x4k300a0u01). */
export function modalDecisions(view: GameState | null | undefined, actions: WotrAction[]): WotrAction[] {
  const evModal = eventChoiceInModal(actions);
  // The Ents Awake's free Character card is played from the hand like any card, and
  // "play none" is the big button (player report 1q4m361n2s444f4d) — no modal.
  return inNationOrder(actions).filter((a) => (isDecisionAction(a) || (evModal && a.kind === 'eventTarget'))
    && a.kind !== 'retreatTo' && a.kind !== 'preCombatRetreat' && a.kind !== 'eaglesRefuge' && a.kind !== 'cardRetreat');
}

export function DecisionModal({ view, you, actions, onAction, yourTurn, undo, context, battle }: {
  view: GameState; you: Side; actions: WotrAction[]; onAction: (a: WotrAction) => void; yourTurn: boolean;
  /** What just happened that this question follows from — a card's roll (title + text). */
  context?: Array<{ seq: number; title?: string; msg: string }>;
  /** The battle this End of Battle question follows from, not yet shown to the player. */
  battle?: BattleRecord | null;
  // When set, an Undo control is shown INSIDE the modal — the modal's backdrop
  // otherwise covers the status-bar Undo button, so a decision (e.g. Gandalf's
  // "draw a card?") would trap the player with no way to back out.
  undo?: { foreknowledge: boolean; onUndo: () => void };
}) {
  const [busy, setBusy] = useState(false);
  const [hoverCard, setHoverCard] = useState<string | null>(null);
  const [huntInfo, setHuntInfo] = useState(false);
  const pc = view.pendingCombat;
  const choice = view.pendingChoice;
  // The card shown when nothing is hovered (see the CardBlurb below).
  // …and for the questions a card raises on its own (the Palantír's draw, Mithril Coat's
  // redraw, the Balrog, …), that card — they used to show "Hover a card to read its
  // effect" (player report 0o085z6c5s484q6r).
  const CHOICE_CARD: Record<string, string> = { bonusDraw: 'sh-char-21', balrog: 'sh-char-17', crebain: 'sh-char-16', huntPreventDraw: 'fp-char-08',
    huntRedraw: 'fp-char-05', wornDiscard: 'sh-char-15', lureChoice: 'sh-char-13', nazgulStrike: 'sh-char-08b', stormcrowLoss: 'sh-str-06' };
  const eventCard = choice?.kind === 'eventTarget' ? (choice.data as { card?: string } | undefined)?.card
    : choice ? ((choice.data as { card?: string } | undefined)?.card ?? CHOICE_CARD[choice.kind]) : undefined;
  // A retreat DESTINATION is picked on the map (the highlighted regions), not from a
  // list of buttons — the binary Retreat-or-stand choice above it stays here (player
  // report 0f3003342g666741). The modal keeps its frame so the battle context is
  // visible while you click.
  const decisions = modalDecisions(view, actions);

  // Show only when there's a live decision (battle in progress, or a decision the
  // viewer owns). If a battle is up but it's the opponent's call, show a wait note.
  if (!pc && decisions.length === 0) return null;
  const mine = yourTurn && decisions.length > 0;

  const click = async (a: WotrAction) => { setBusy(true); try { await onAction(a); } finally { setBusy(false); } };

  return (
    <div style={backdrop}>
      <div style={modal}>
        {pc && <CombatHeader pc={pc} view={view} onHover={setHoverCard} />}
        {/* The card roll this question follows from (Dreadful Spells, Return to Valinor…). */}
        {context && context.length > 0 && (
          <div data-testid="decision-context" style={{ background: '#2a2418', border: '1px solid #5a4a2a', borderRadius: 6, padding: '6px 9px', margin: '8px 0 0', fontSize: 13, color: '#e8dcc0' }}>
            {context.map((n) => <div key={n.seq}>{n.title ? <b>{n.title}: </b> : null}<NoticeText msg={n.msg} /></div>)}
          </div>
        )}
        {/* The battle just fought, shown WITH the "advance?" question: its result popup
            waits for open questions to clear, so the victor was asked to advance before
            seeing the last round's dice and what the battle cost. */}
        {battle && choice && (
          <div data-testid="decision-battle" style={{ background: '#241f15', border: '1px solid #5a4a2a', borderRadius: 8, padding: '8px 10px' }}>
            <BattleSummary b={battle} you={choice.owner} />
          </div>
        )}
        {choice && <div style={{ fontSize: 16, fontWeight: 700, margin: '10px 0 4px' }}>
          {choice.kind === 'eventTarget'
            ? ((choice.data as { card?: string } | undefined)?.card === 'fp-char-10' && actions.some((a) => a.kind === 'eventTarget' && (a.mode === 'hide' || a.mode === 'move'))
              ? `${cardName('fp-char-10')} — ${actions.some((a) => a.kind === 'eventTarget' && a.mode === 'hide') ? 'hide' : 'move'} the Fellowship?`
              : `${cardName((choice.data as { card?: string } | undefined)?.card ?? '')} — choose how it resolves`)
            : choice.kind === 'combatCardCost'
            ? cardCostTitle(choice.data as { card?: string; kind?: string } | undefined)
            : choice.kind === 'heroicDeath'
            ? heroicDeathTitle(choice.data as { hits?: number } | undefined)
            : choice.kind === 'lureChoice'
            // Name the Companion the Ring tempts (player report 6a6y2s416s620a5e).
            ? lureTitle(choice.data as { companion?: string; level?: number } | undefined)
            : choice.kind === 'removeExcess' && (choice.data as { boxed?: boolean } | undefined)?.boxed
            ? 'Over the 5-unit siege limit — remove the excess'
            : CHOICE_TITLE[choice.kind] ?? choice.kind}
        </div>}
        {choice?.kind === 'huntDamage' && <HuntDetail view={view} data={(choice as any).data} onExplain={() => setHuntInfo(true)} />}
        {huntInfo && <HuntInfoModal view={view} onClose={() => setHuntInfo(false)} />}
        {choice?.kind === 'huntRedraw' && <TileDetail tile={(choice as any).data?.tile} />}
        {choice?.kind === 'removeExcess' && <RemoveExcessDetail view={view} data={(choice as any).data} />}

        {mine ? (
          <>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 10 }}>
              {decisions.map((a, i) => <DecisionButton key={i} action={a} disabled={busy} onClick={() => click(a)} onHover={setHoverCard} guide={view.fellowship.guide} label={eliteLabel(a, view)} />)}
            </div>
            {/* With nothing hovered, show the card the prompt is ABOUT: the Event card
                being resolved (player report 1w0z61380p6d094e). In a battle nothing
                shows by default: hovering either revealed Combat card above (or a card
                button) previews it here, as elsewhere — defaulting to one card left the
                other side's unreadable (player report 4z0v2o4v2b3g4930). */}
            {/* A Character's own ability raising the question (Gandalf the Grey's Guide
                draw, the Witch-king's Sorcery) shows that Character's card, as an Event
                card's question shows the card (player report 153j5t4p65586a4j). */}
            {!hoverCard && !eventCard && choice && CHOICE_CHARACTER[choice.kind]
              ? <CharacterBlurb id={CHOICE_CHARACTER[choice.kind]!} />
              : <CardBlurb id={hoverCard ?? eventCard ?? null} />}
          </>
        ) : (
          <div style={{ color: '#cc9', marginTop: 12 }}>Waiting for {sideName(pc ? (choice?.owner ?? pc.attacker) : you)} to decide…</div>
        )}
        {undo && (
          <div style={{ marginTop: 12, borderTop: '1px solid #3a342a', paddingTop: 8, textAlign: 'right' }}>
            <button onClick={undo.onUndo} disabled={busy}
              title={undo.foreknowledge ? 'Undo back past this — you will have seen a random outcome (recorded)' : 'Undo your last action'}
              style={{ padding: '5px 12px', fontSize: 12, fontWeight: 600, borderRadius: 8, cursor: 'pointer',
                background: undo.foreknowledge ? '#4a3a1a' : '#2c3a2c', color: undo.foreknowledge ? '#ffe08a' : '#cfe6c0',
                border: `1px solid ${undo.foreknowledge ? '#7a5f24' : '#3a5a3a'}` }}>
              ↶ Undo
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function CombatHeader({ pc, view, onHover }: { pc: NonNullable<GameState['pendingCombat']>; view: GameState; onHover?: (id: string | null) => void }) {
  // Whose figures are where: EITHER side can be the one in the siege box. On an
  // assault the boxed side is the defending garrison; on a SORTIE (p.32) it is the
  // attacker, and `from === to`, so reading the region for the attacker showed the
  // besieger as BOTH armies — a player sortieing out of Minas Morgul was told the
  // Shadow was attacking itself. Same rule the dice use (engine atkForce/defForce).
  const atkBoxed = pc.boxed === pc.attacker ? view.regions[pc.from]?.siegeBox : undefined;
  const defBoxed = pc.boxed === pc.defender ? view.regions[pc.to]?.siegeBox : undefined;
  // A defender that has just retreated into the Stronghold stands in the siege box
  // while the attacker decides whether to advance, before any siege (pc.boxed) exists —
  // the open field read "Defender: 0 units" (player report 0c8nmk2mx611wj4z).
  const box = view.regions[pc.to]?.siegeBox;
  const defWithdrew = !defBoxed && !pc.boxed && box
    && (Object.keys(box.units) as Nation[]).some((n) => sideOfNation(n) === pc.defender && (box.units[n]!.regular + box.units[n]!.elite) > 0)
    ? box : undefined;
  const atk = atkBoxed ?? view.regions[pc.from];
  const def = defBoxed ?? defWithdrew ?? view.regions[pc.to];
  return (
    <div style={{ borderBottom: '1px solid #443', paddingBottom: 8 }}>
      <div style={{ fontSize: 13, color: '#e6b85a', fontVariant: 'small-caps', letterSpacing: 1 }}>
        {pc.siege ? '⚔ Siege' : '⚔ Battle'} — Round {pc.round + 1}
      </div>
      <div style={{ fontSize: 15, marginTop: 2 }}>
        <b style={{ color: pc.attacker === 'fp' ? '#7fb6e6' : '#e6857f' }}>{sideName(pc.attacker)}</b> attacks{' '}
        <b>{rName(pc.to)}</b> <span style={{ color: '#998' }}>(from {rName(pc.from)})</span>
      </div>
      {/* Army sizes — so the player can size up the fight without closing the modal (report). */}
      <div style={{ display: 'flex', gap: 16, marginTop: 6, flexWrap: 'wrap' }}>
        <ArmySize label={atkBoxed ? 'Attacker (sortie, from the Stronghold)' : 'Attacker'} force={atk} side={pc.attacker} view={view} />
        <ArmySize label={defBoxed ? 'Defender (in siege)' : defWithdrew ? 'Defender (retreated into the Stronghold)' : atkBoxed ? 'Defender (besieging)' : 'Defender'} force={def} side={pc.defender} view={view} />
      </div>
      {/* The round's dice, as DICE. This used to be two numbers in small text while
          the end-of-battle popup had the good display — the reporter of
          2p2w0k6c5m2p6z4n asked for them to trade places, and they were right. */}
      {(pc.atkRoll || pc.defRoll || pc.cardRolls?.length) ? (
        <div style={{ background: '#15110b', border: '1px solid #2a2418', borderRadius: 8, padding: '6px 9px', marginTop: 6 }}>
          {/* Name the round the DICE came from. A side that is never prompted mid-round
              (a siege defender, who gets no retreat, cease-attack or casualty choice)
              first sees the dice when the NEXT round's card prompt opens — and they
              were labelled with that next round, so round 1's roll read "Round 2"
              (player report 1u171v5e2e3m0n1k). */}
          {(pc.atkRoll || pc.defRoll) && <div style={{ fontSize: 11, color: '#887', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 2 }}>
            Round {(pc.rollRound ?? pc.round) + 1} roll{(pc.rollRound ?? pc.round) < pc.round ? ' (previous round)' : ''}
          </div>}
          {/* Each side in its own colour — blue Free Peoples, red Shadow — whichever
              attacks (player report 5v2k4i3f045o731f: an attacking Free Peoples roll
              was shown in red). */}
          <RollRow label="Attacker" roll={pc.atkRoll} color={pc.attacker === 'fp' ? '#7fb6e6' : '#e6857f'} />
          <RollRow label="Defender" roll={pc.defRoll} color={pc.defender === 'fp' ? '#7fb6e6' : '#e6857f'} />
          <CardRollRows rolls={pc.cardRolls} round={pc.atkRoll || pc.defRoll ? pc.rollRound ?? pc.round : undefined} />
          <div style={{ display: 'flex', gap: 16, marginTop: 2 }}>
            <Hits label="Attacker hits" n={pc.atkHits} />
            <Hits label="Defender hits" n={pc.defHits} />
          </div>
        </div>
      ) : (
        <div style={{ display: 'flex', gap: 16, marginTop: 4 }}>
          <Hits label="Attacker hits" n={pc.atkHits} />
          <Hits label="Defender hits" n={pc.defHits} />
        </div>
      )}
      {(pc.attackerCard || pc.defenderCard) && (
        <div style={{ display: 'flex', gap: 10, marginTop: 8 }}>
          {pc.attackerCard && <PlayedCard id={pc.attackerCard} who="Attacker" side={pc.attacker} onHover={onHover} />}
          {pc.defenderCard && <PlayedCard id={pc.defenderCard} who="Defender" side={pc.defender} onHover={onHover} />}
        </div>
      )}
    </div>
  );
}

function Hits({ label, n }: { label: string; n: number }) {
  return <div style={{ fontSize: 12, color: '#bba' }}>{label}: <b style={{ color: n ? '#e88' : '#9a9' }}>{n}</b></div>;
}

// A compact army summary for the combat header: total units + Regular/Elite split and
// any Leaders/Nazgûl, so the player can judge the fight from inside the modal.
function ArmySize({ label, force, side, view }: { label: string; force?: { units?: Record<string, { regular: number; elite: number }>; leaders: number; nazgul: number; characters?: string[] }; side: Side; view: GameState }) {
  const us = Object.values(force?.units ?? {});
  const reg = us.reduce((s, u) => s + (u?.regular ?? 0), 0);
  const eli = us.reduce((s, u) => s + (u?.elite ?? 0), 0);
  const lead = force?.leaders ?? 0, naz = force?.nazgul ?? 0;
  // Name the Characters in the battle and the total Leadership, like the log's
  // battle line does (player report: 'The WK and total leadership was not
  // mentioned' — the Witch-king was invisible in the pop-up, and Leadership is
  // what decides the re-roll dice). Leadership: 1/Leader, 1/Nazgûl, WK 2, and the
  // named figures' printed values via levelOf (Leadership == Level for Minions
  // and Companions in the battle context shown here).
  const chars = (force?.characters ?? []).filter((c) => characterSide(c) === side);
  const leadership = force ? forceLeadership(view, force as never, side) : 0;
  const extra = [lead ? `${lead} Leader${lead === 1 ? '' : 's'}` : '', naz ? `${naz} Nazgûl` : '',
    ...chars.map((c) => charName(c))].filter(Boolean).join(', ');
  return (
    <div style={{ fontSize: 12, color: side === 'fp' ? '#7fb6e6' : '#e6857f' }}>
      {label}: <b>{reg + eli}</b> unit{reg + eli === 1 ? '' : 's'} <span style={{ color: '#998' }}>({reg}R / {eli}E{extra ? ` · ${extra}` : ''}{leadership ? ` · Leadership ${leadership}` : ''})</span>
    </div>
  );
}

function PlayedCard({ id, who, side, onHover }: { id: string; who: string; side: Side; onHover?: (id: string | null) => void }) {
  // 'hidden' = the opponent has DECLARED a Combat card but it's still face down
  // (RAW p.29: the declaration is open, the card's identity secret until reveal).
  const hidden = id === 'hidden' || id.startsWith('hidden');
  const art = useCardArt(hidden ? null : id);
  // A face-down card shows its deck's real back once the art is cached, like the
  // opponent's hand (player report 2c0n1q5b1m371g72).
  const back = useCardArt(hidden ? backId(side, id === 'hidden-character' ? 'Character' : 'Strategy') : null);
  const hov = !hidden && onHover ? { onMouseEnter: () => onHover(id), onMouseLeave: () => onHover(null) } : {};
  return (
    <div style={{ fontSize: 11, color: '#aa9', textAlign: 'center', cursor: hov.onMouseEnter ? 'help' : undefined }} {...hov}>
      {/* The card's Combat title, not its Event title — "Mighty Attack", not "Horn of
          Gondor" (player report uydyp7bc0nmj3pym). */}
      <div>{who}: {hidden ? 'a Combat card (face down)' : combatTitle(id)}</div>
      {hidden && back
        ? <img src={back} alt="A face-down Combat card" style={{ height: 80, borderRadius: 3, marginTop: 2 }} />
        : hidden
        ? <div style={{ height: 80, width: 56, borderRadius: 3, marginTop: 2, background: '#2a2418', border: '1px dashed #6a5f3a', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#8a7f5a', fontSize: 22 }}>?</div>
        : art && <img src={art} alt={cardName(id)} style={{ height: 80, borderRadius: 3, marginTop: 2 }} />}
    </div>
  );
}

function TileDetail({ tile }: { tile?: { value: number | string; reveal?: boolean; stop?: boolean; card?: string; introducedBy?: string } }) {
  if (!tile) return null;
  // A special tile goes by its name, in its own colour (player report 5x6k184c0i623v3j:
  // Shelob's Lair read "a die — rolled for damage" on a tan tile).
  const dmg = tile.card ? tile.card
    : typeof tile.value === 'number' ? `${tile.value} Hunt damage`
    : tile.value === 'eye' ? 'an Eye (Shadow draws Hunt dice for damage)' : 'a die — rolled for damage';
  const special = tile.introducedBy ? { special: tile.introducedBy.startsWith('fp-') ? 'fp' as const : 'shadow' as const, ...(tile.card ? { specialCard: tile.card } : {}) } : {};
  // The tile itself, drawn like the Hunt popup draws it — not just words (player report
  // 2k4q64023j4j611u: "it should use the Hunt one with the tile displayed graphically").
  const draw = { seq: 0, damage: typeof tile.value === 'number' ? tile.value : 0, onMordor: false, ...tile, ...special, reveal: !!tile.reveal, stop: !!tile.stop } as Draw;
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 12, margin: '6px 0 2px' }}>
      <HuntTileFace draw={draw} />
      <div style={{ fontSize: 13, color: '#e9b' }}>
        You drew: <b>{dmg}</b>{tile.reveal ? ' · Reveal' : ''}{tile.stop ? ' · Stop' : ''}
      </div>
    </div>
  );
}

function RemoveExcessDetail({ view, data }: { view: GameState; data?: { region?: string; boxed?: boolean } }) {
  const region = data?.region;
  if (!region) return null;
  // A besieged garrison is trimmed to 5 after an Event card recruits into it (Almanac).
  const r = data?.boxed ? view.regions[region]?.siegeBox : view.regions[region];
  const limit = data?.boxed ? 5 : 10;
  const total = r ? Object.values(r.units).reduce((n, u) => n + u!.regular + u!.elite, 0) : 0;
  const over = Math.max(0, total - limit);
  return (
    <div style={{ fontSize: 13, color: '#e9b', margin: '4px 0 2px' }}>
      <b>{rName(region)}</b>{data?.boxed ? '’s besieged garrison' : ''} holds {total} units (limit {limit}). Choose <b>{over}</b> unit{over === 1 ? '' : 's'} to remove —
      they return to reinforcements and can be recruited again later.
    </div>
  );
}

// The FULL Hunt context behind the damage decision, EXPLAINED step by step (not
// just numbers): where the dice came from, how many hit, what that drew, and why
// the damage is the tile's value (not the success count) — so the choice isn't
// made blind to what produced it. A link opens the full "how the Hunt works"
// dialog with every modifier.
function HuntDetail({ view, data, onExplain }: { view: GameState; data?: { damage?: number; reveal?: boolean; source?: string; noReduce?: boolean; forceRandom?: boolean; casualty?: boolean }; onExplain: () => void }) {
  if (!data) return null;
  const draws = view.hunt.draws ?? [];
  const last = draws.length ? draws[draws.length - 1] : undefined;
  const roll = last?.roll ?? view.hunt.lastRoll ?? undefined;
  // An Event-card Hunt (no roll — the card drew a tile directly) names its card.
  const fieldRoll = roll && !roll.mordor && !data.source;
  return (
    <div style={{ margin: '4px 0 2px' }}>
      {data.source && (
        <div style={{ fontSize: 13, color: '#cbbf9a', marginBottom: 6 }}>
          {data.source.startsWith('revealed ')
            // A Shadow Stronghold reveal is not an Event card (cf. player report 6z10320k4z2o0k24).
            ? <>{strongholdRevealLine(data.source)}</>
            // The Balrog is not "played" — it sits on the table (player report 620d3y0k185z6w3b).
            : data.source === 'Balrog of Moria'
              ? <>The Fellowship encounters the <b>Balrog of Moria</b> — the Shadow draws one extra Hunt tile.</>
              : <>The Shadow played <b>{data.source}</b> — no Hunt roll; a tile is drawn directly.</>}
        </div>
      )}
      {/* No prose explainer of the roll: the dice graphics say it, the Shadow's own Hunt
          popup has none, and the full Hunt dialog explains the arithmetic (player
          report 4n736d460s3t4h57). */}
      {roll && !data.source && <RollLine roll={roll} />}
      {fieldRoll && (
        <div style={{ fontSize: 12, color: '#998', margin: '6px 0 0' }}>
          Modifiers: {roll!.bonus ? `+${roll!.bonus} box bonus` : 'no box bonus'};{' '}
          {roll!.rerolls.length
            ? `${roll!.rerolls.length} re-roll${roll!.rerolls.length === 1 ? '' : 's'} (an enemy Stronghold, a Shadow Army or a Nazgûl with the Ring-bearers)`
            : 'no re-rolls'}.
        </div>
      )}
      {last && (
        <div style={{ margin: '8px 0 0' }}>
          <div style={{ fontSize: 13, color: '#e9b', marginBottom: 4 }}>
            {fieldRoll ? 'A success draws one Hunt tile — you drew:' : 'Tile drawn:'}
          </div>
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
            <HuntTileFace draw={last} />
            {/* A plain numbered tile is its damage, said once in the line below — the
                caption repeated it (player report 0l4k2t3f4z146z0v). Eye, die and heal
                tiles still say what they came to. */}
            {!(typeof last.value === 'number' && last.value > 0) && (
              <div style={{ fontSize: 12, color: '#998', alignSelf: 'center' }}>
                {describeDraw(last)}.
              </div>
            )}
          </div>
        </div>
      )}
      <div style={{ fontSize: 13, color: '#e9b', margin: '4px 0 0' }}>
        Hunt damage <b>{data.damage ?? '?'}</b>. Choose how the Ring-bearers absorb it.
      </div>
      {/* Say why the usual options are missing (player report 8x25qmxylu5j32tr: Foul
          Thing's forced casualty went unexplained, then a second one was offered). */}
      {data.forceRandom && !data.casualty && (
        <div style={{ fontSize: 12.5, color: '#cbbf9a', margin: '4px 0 0' }}>
          Foul Thing from the Deep: a random Companion must fall before the Ring is used. You may reduce the damage first.
        </div>
      )}
      {data.casualty && (
        <div style={{ fontSize: 12.5, color: '#cbbf9a', margin: '4px 0 0' }}>
          A Companion has already fallen to this tile — only one may per Hunt, so what is left goes on the Ring unless you reduce it.
        </div>
      )}
      {data.reveal && (
        <div style={{ margin: '6px 0 0', padding: '7px 9px', background: '#5a1f1f', border: '1px solid #a83232', borderRadius: 8, fontSize: 12.5, lineHeight: 1.45 }}>
          <RevealedDot /> This tile <b>reveals</b> the Fellowship.
        </div>
      )}
      <CorruptionLine current={view.fellowship.corruption} add={data.damage} />
      <button onClick={onExplain} style={{ marginTop: 6, fontSize: 12, background: 'none', border: 'none', color: '#9bb0c8', cursor: 'pointer', textDecoration: 'underline', padding: 0 }}>
        ⓘ How the Hunt works
      </button>
    </div>
  );
}

// "Reduce an Elite to a Regular" is a lie when no Regular is left to swap in — the
// Elite is then simply eliminated (p.30) — so those buttons say what really happens
// (player report 6q6h2i1o102a2m6k).
function eliteLabel(a: WotrAction, view: GameState): string | undefined {
  const owner = view.pendingChoice?.owner;
  if (!owner) return undefined;
  // Name the Companion the Lure would claim (player report 54406l4k1y6d5f0b).
  const lured = (view.pendingChoice?.data as { companion?: string } | undefined)?.companion;
  if (a.kind === 'lureChoice' && a.mode === 'eliminate' && lured) return `Eliminate ${charName(lured)}`;
  // Scouts with nowhere to go: still playable (its "Play if" is met), but say what
  // it will do — nothing (player report ngqb3corp8eecwqf).
  if (a.kind === 'playCombatCard' && a.cardId && combatModsFor(a.cardId)?.retreatBeforeCombat && preCombatRetreatBlocked(view, owner)) {
    return `${describeAction(a)} — nowhere to retreat, so it would do nothing`;
  }
  if (a.kind === 'casualtyStep' && a.step === 'reduceElite' && !eliteHasReplacement(view, a.nation, owner)) {
    return `Lose a ${nationName(a.nation)} Elite (no Regular left to replace it)`;
  }
  if (a.kind === 'siegeExtend' && a.extend && view.pendingCombat) {
    const units = view.regions[view.pendingCombat.from]?.units ?? {};
    const n = (Object.keys(units) as Nation[]).find((k) => (units[k]?.elite ?? 0) > 0);
    if (n && !eliteHasReplacement(view, n, owner)) return 'Press the assault (remove an Elite)';
  }
  return undefined;
}

function DecisionButton({ action, disabled, onClick, onHover, guide, label }: { action: WotrAction; disabled: boolean; onClick: () => void; onHover?: (id: string | null) => void; guide?: string; label?: string }) {
  // Card-referencing choices (play a Combat card, or pick a card to discard) get the
  // card thumbnail + hover preview so you can read what you're choosing.
  const cardId = action.kind === 'playCombatCard' ? action.cardId : action.kind === 'discardCard' ? action.card : action.kind === 'wornDiscard' ? action.card ?? null
    : action.kind === 'nazgulStrike' ? action.discard ?? null : null; // The Nazgûl Strike!'s table card too (report 272c3x476h0y3h2t)
  const art = useCardArt(cardId);
  const hov = cardId && onHover ? { onMouseEnter: () => onHover(cardId), onMouseLeave: () => onHover(null) } : {};
  return (
    <button onClick={onClick} disabled={disabled} style={dbtn} {...hov}>
      {art && <img src={art} alt="" style={{ height: 56, borderRadius: 3, display: 'block', marginBottom: 4 }} />}
      {/* Name the Guide being sacrificed (player report 6u2f1h4c6n5e6l5w) or
          separated (player report 2k0h2q5l57145k3y). */}
      {action.kind === 'huntDamage' && action.mode === 'guide' && guide ? `Sacrifice ${charName(guide)}`
        : action.kind === 'huntDamage' && action.mode === 'reduceSeparate' && guide ? `Separate ${charName(guide)} (−1 damage)`
        : action.kind === 'guideChoice' ? (action.companion === guide ? `Keep ${charName(action.companion)} as the Guide` : `Make ${charName(action.companion)} the Guide`)
        : label ?? describeAction(action)}
    </button>
  );
}

// Describes the hovered combat card (its Combat box is what matters here, plus the
// Event text for context) inside the modal, since the modal covers the inspector.
// While an Event card resolves, this shows THE CARD (art + text) rather than
// "Hover a card to read its effect" with nothing to hover (player report
// 1w0z61380p6d094e); hovering another card in the modal still previews that one.
/** The questions a Character's own ability raises, and that Character. */
const CHOICE_CHARACTER: Record<string, string> = { guideDraw: 'gandalf-grey', sorcererDraw: 'witch-king' };

/** A Character card as text (name, title, Level, abilities), in the card blurb's frame;
 *  the card art beside it when downloaded, as for Event cards. */
function CharacterBlurb({ id }: { id: string }) {
  const d = charDef(id);
  const art = useCardArt(id);
  // Click to see it full size, like an Event card here (player report 3o5f37150y5c062m).
  const [zoom, setZoom] = useState(false);
  if (!d) return <CardBlurb id={null} />;
  return (
    <div style={{ ...blurb, display: 'flex', gap: 10, alignItems: 'flex-start' }}>
      {art && <img src={art} alt="" title="Click to enlarge" onClick={() => setZoom(true)} style={{ height: 120, borderRadius: 4, flexShrink: 0, cursor: 'pointer' }} />}
      {zoom && <CardZoom id={id} onClose={() => setZoom(false)} />}
      <div>
        <div style={{ fontWeight: 700, fontSize: 13 }}>{d.name}{d.title && <span style={{ color: '#aa9', fontWeight: 400, fontStyle: 'italic' }}> · {d.title}</span>}</div>
        <div style={{ fontSize: 12, color: '#d9c98a', margin: '3px 0' }}>Level {d.level === 'inf' ? '∞' : d.level}{d.leadership ? ` · Leadership ${d.leadership}` : ''}</div>
        {d.guide && <div style={{ fontSize: 12, margin: '3px 0' }}><b>Guide:</b> {d.guide}</div>}
        {d.abilities?.map((a, i) => <div key={i} style={{ fontSize: 12, color: '#c9c2ad', margin: '3px 0' }}><b>{a.name}:</b> {a.text}</div>)}
      </div>
    </div>
  );
}

function CardBlurb({ id }: { id: string | null }) {
  const def = id ? CARD.get(id) : null;
  const art = useCardArt(id);
  // Click the card to see it full size, as in the hand (player report 0o085z6c5s484q6r).
  const [zoom, setZoom] = useState(false);
  return (
    <div style={{ ...blurb, display: 'flex', gap: 10, alignItems: 'flex-start' }}>
      {def && art && <img src={art} alt="" title="Click to enlarge" onClick={() => setZoom(true)} style={{ height: 120, borderRadius: 4, flexShrink: 0, cursor: 'pointer' }} />}
      {zoom && id && <CardZoom id={id} onClose={() => setZoom(false)} />}
      {def ? (
        <div>
          <div style={{ fontWeight: 700, fontSize: 13 }}>{def.name} <span style={{ color: '#aa9', fontWeight: 400 }}>· {cardSideLine(def.side, def.initiative)}</span></div>
          {def.combat?.title && <div style={{ fontSize: 12, margin: '3px 0' }}>
            <b>Combat — {def.combat.title}:</b>{' '}
            {def.combat.precondition && <span style={req}>[{def.combat.precondition}] </span>}{def.combat.text}
          </div>}
          {(def.precondition || def.eventText) && <div style={{ fontSize: 12, color: '#c9c2ad', margin: '3px 0' }}>
            <b>Event:</b>{' '}
            {def.precondition && <span style={req}>[{def.precondition}] </span>}{def.eventText}
          </div>}
        </div>
      ) : (
        <span style={{ color: '#776', fontStyle: 'italic' }}>Hover a card to read its effect.</span>
      )}
    </div>
  );
}

// CENTRED, like every other dialog and menu in the game — a decision modal that opened
// high while the muster menu, the move picker and the notices all opened in the middle
// read as a different kind of window (player report 5l583q162o3m4j6a).
//
// It used to be anchored near the top for a reason: the card blurb grew on hover, and
// a centred modal would re-centre under the cursor and slide its buttons away. That
// reason is gone — the blurb now has a FIXED height and the modal a FIXED width (see
// below), so hovering a card cannot change this modal's size at all. But its HEIGHT
// still changes — the battle modal grows and shrinks round by round (dice, card
// prompts, casualties) — and a vertically centred box then jumps up and down, so it is
// top-aligned again, a little lower than before (player report 2u344y584b216d3n).
const backdrop: React.CSSProperties = { position: 'fixed', inset: 0, background: 'rgba(8,6,3,0.72)', display: 'flex', justifyContent: 'center', alignItems: 'flex-start', padding: '3vh 8px', overflowY: 'auto', boxSizing: 'border-box', zIndex: 50 };
// Fixed width — a content-driven width made the modal reshape when the hover blurb
// filled in, sliding the card buttons out from under the cursor (player report).
const modal: React.CSSProperties = { margin: '4vh auto auto', background: '#211c14', color: '#eee', fontFamily: 'system-ui', padding: 20, borderRadius: 12, border: '1px solid #5a4a2a', width: 560, maxWidth: '92vw', boxSizing: 'border-box', maxHeight: '86vh', overflowY: 'auto', boxShadow: '0 8px 40px #000' };
const dbtn: React.CSSProperties = { background: '#7a1f1f', color: '#fff', border: '1px solid #944', borderRadius: 6, padding: '8px 12px', cursor: 'pointer', fontSize: 13, minWidth: 110 };
// FIXED height (scrolls internally) so hovering a card never changes the modal's
// size at all — a growing blurb moved the buttons under the cursor (player report).
const blurb: React.CSSProperties = { marginTop: 10, padding: '8px 10px', background: '#1a160f', border: '1px solid #3a342a', borderRadius: 6, height: 132, overflowY: 'auto', color: '#e9e1cc' };
// "Play if…" requirement — amber italic so the precondition reads as a condition to
// check, distinct from the effect text (so you can judge a card before discarding it).
const req: React.CSSProperties = { color: '#d8b48c', fontStyle: 'italic' };
