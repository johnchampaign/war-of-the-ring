// Top status bar: turn / phase / seat, victory points, the Ring track, dice.
import type { WotrAction } from '../adapter/wotrAction';
import { describeAction } from './actionText';
import { phaseLabel, regionName } from './names';
import { useLayoutEffect, useRef, useState } from 'react';
import type { GameState, Side } from '../engine/types';
import { charName, charDef, isMinion } from './charInfo';
import { STANDARD_TILE_LIST, SPECIAL_TILE_BY_CARD, EVENT_BY_ID, type HuntTileDef } from '../engine/data';
import eventCards from '../../assets/event-cards.json';
import { HuntTileFace, tileAsDraw } from './huntView';

/** Keeps a status-bar dropdown inside the window. The panels are left-anchored to
 *  their pill by default; for a pill near the right edge that pushed the panel past
 *  the viewport, which gave the whole PAGE a horizontal scrollbar, and the scrollbar
 *  in turn shoved the right-hand column's layout around (player report 2r2g). When
 *  left-anchoring would overflow and right-anchoring fits, we flip. Measured off the
 *  ANCHOR (the wrapping span), never off the panel's own placement, so the decision
 *  can't oscillate. */
function useEdgeFlip(open: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const [flip, setFlip] = useState(false);
  useLayoutEffect(() => {
    if (!open) { setFlip(false); return; }
    const measure = () => {
      const el = ref.current;
      const anchor = el?.parentElement?.getBoundingClientRect();
      if (!el || !anchor) return;
      const w = el.offsetWidth;
      setFlip(anchor.left + w > window.innerWidth - 8 && anchor.right - w > 8);
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [open]);
  return { ref, flipStyle: (flip ? { left: 'auto', right: 0 } : {}) as React.CSSProperties };
}

// Human label for a Hunt tile ("3, reveal" / "Eye" / "die, stop").
function tileLabel(t: HuntTileDef | undefined): string {
  if (!t) return '?';
  const v = t.value === 'eye' ? 'Eye' : t.value === 'die' ? 'die roll' : String(t.value);
  return v + (t.reveal ? ', reveal' : '') + (t.stop ? ', stop' : '');
}

// Drawn Hunt tiles + special-tile status (player request, twice: "display played
// Hunt tiles somewhere — relevant info for a FP player deciding to move"). All of
// this is open information: drawn tiles are public, and the pool contents are
// deducible from the fixed tile mix minus the drawn ones. The tiles are drawn as the
// same tokens the Hunt popup shows (HuntTileFace, smaller) so the two stay in sync
// (player report 3f146d6j6q510u43).
type TileEntry = { key: string; tile: HuntTileDef; title: string };
const standardEntry = (i: number): TileEntry | null => {
  const t = STANDARD_TILE_LIST[i];
  return t ? { key: `s:${tileLabel(t)}`, tile: t, title: tileLabel(t) } : null;
};
const specialEntry = (id: string): TileEntry | null => {
  const t = SPECIAL_TILE_BY_CARD[id];
  return t ? { key: `c:${id}`, tile: t, title: `${tileLabel(t)} (${EVENT_BY_ID[id]?.name ?? id})` } : null;
};
// Every tile is its own token, with no caption under it: the card a special tile
// came in on is in its tooltip, and captions or "×2" counts pushed the strip out of
// line (player report 2s1w5x393j4b2914). The bottom padding leaves room for a STOP
// banner hanging off a tile's lower edge.
function TileStrip({ tiles }: { tiles: TileEntry[] }) {
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', gap: '8px 2px', padding: '4px 2px 8px' }}>
      {tiles.map((e, i) => (
        <span key={`${e.key}:${i}`} title={e.title} data-testid="hunt-tile" style={{ display: 'inline-flex' }}>
          <HuntTileFace draw={tileAsDraw(e.tile)} size={34} />
        </span>
      ))}
    </div>
  );
}
function HuntTilesBrowser({ view }: { view: GameState }) {
  const [open, setOpen] = useState(false);
  const { ref, flipStyle } = useEdgeFlip(open);
  const h = view.hunt;
  const present = (e: TileEntry | null): e is TileEntry => !!e;
  const drawn = [...(h.drawn ?? []).map(standardEntry), ...(h.specialsDrawn ?? []).map(specialEntry)].filter(present);
  const inPlay = (h.specialsInPlay ?? []).map(specialEntry).filter(present);
  // What is still IN the bag — the fixed tile mix minus everything drawn or set aside,
  // which a player at the table works out by counting (player reports
  // k36qtksthloqpbt3, um4d4stxjz78vv7r: "I still don't remember exactly what the pool
  // is comprised of"). Grouped by face, most common first. Not the order: that is the
  // shuffle, and it stays hidden.
  const bagTiles = [...(h.pool ?? []).map(standardEntry), ...(h.specialsInPool ?? []).map(specialEntry)].filter(present);
  const count = new Map<string, number>();
  for (const e of bagTiles) count.set(e.key, (count.get(e.key) ?? 0) + 1);
  const bag = [...bagTiles].sort((a, b) => count.get(b.key)! - count.get(a.key)! || a.title.localeCompare(b.title));
  const head: React.CSSProperties = { fontSize: 10, color: '#887', textTransform: 'uppercase', letterSpacing: 0.5 };
  return (
    <span style={{ position: 'relative' }}>
      <button onClick={() => setOpen((o) => !o)} style={{ ...pill, border: 'none', cursor: 'pointer', font: 'inherit', color: '#e9e1cc' }}
        title="The Hunt tiles still in the bag, the ones drawn so far (the standard ones return when the bag empties; special tiles never do), and special tiles in play">
        <Reserve sample="Hunt tiles 99 left ▾">Hunt tiles {bagTiles.length} left {open ? "▴" : "▾"}</Reserve>
      </button>
      {open && (
        <div ref={ref} style={{ ...roster, ...flipStyle, ...wide, maxHeight: 420 }}>
          <div style={head}>In the bag ({bagTiles.length})</div>
          <TileStrip tiles={bag} />
          <div style={{ ...head, marginTop: 6 }}>Drawn ({drawn.length})</div>
          {drawn.length === 0 ? <div style={{ color: '#998', fontSize: 12, padding: '2px 6px' }}>No tiles drawn yet.</div> : <TileStrip tiles={drawn} />}
          {inPlay.length > 0 && <>
            <div style={{ ...head, marginTop: 6 }}>Special tiles in play (enter the bag on Mordor)</div>
            <TileStrip tiles={inPlay} />
          </>}
          <div style={{ color: '#776', fontSize: 10, marginTop: 4, borderTop: '1px solid #2a2418', paddingTop: 4 }}>Drawn standard tiles reshuffle back in when the bag empties.</div>
        </div>
      )}
    </span>
  );
}

// Every Character, in one chip: the Fellowship first (the Guide starred — Gollum is
// listed when he guides, even though he is not a Companion), then those on the map
// (both sides' separated Companions + Minions — public info), those not yet in play,
// and the fallen. Hover a name to read that character's card (player report: "is there
// a way to display Minion cards when you're the FP?"). The Fellowship had a chip of its
// own and the Guide another until the Guide's card went onto the board's printed Guide
// box (player report 6a3h1i0i3c6b6c22), which saved the status bar a row.
/** Characters that enter play during the game (not at setup). */
const OFF_MAP_CHARS = ['aragorn', 'gandalf-white', 'saruman', 'witch-king', 'mouth-of-sauron'];
function CharactersRoster({ view, onHoverChar }: { view: GameState; onHoverChar?: (id: string | null) => void }) {
  const [open, setOpen] = useState(false);
  const { ref, flipStyle } = useEdgeFlip(open);
  const { guide, companions } = view.fellowship;
  const fellowship = companions.includes(guide) ? companions : [guide, ...companions];
  const entries = Object.entries(view.characters?.inPlay ?? {});
  // The Characters still to come — Aragorn, Gandalf the White and the Minions — each
  // with what it takes to bring them in, so nobody has to look it up in the rules
  // (player report v0uv08bixzih45ey).
  const gone = new Set([...(view.characters?.entered ?? []), ...(view.characters?.eliminated ?? [])]);
  const waiting = OFF_MAP_CHARS.filter((id) => !gone.has(id) && !(id in (view.characters?.inPlay ?? {})));
  // The fallen live here too, as the last section: one "Characters" chip for every
  // Character not in the Fellowship (player report a741xzwjnybkyjjd — the chip was
  // called "On the map" yet listed those off it, and Fallen was a chip of its own).
  // Casualties are open information on the tabletop: the figure comes off the board
  // where both players can see it.
  const fallen = view.characters?.eliminated ?? [];
  const section = (first: boolean): React.CSSProperties => ({ fontSize: 10, color: '#887', textTransform: 'uppercase', letterSpacing: 0.5, marginTop: first ? 0 : 6, padding: '0 6px' });
  // Always shown, at 0 when empty: a chip appearing mid-game shoved its neighbours along
  // (player report 6k120d701i4b1e52).
  return (
    <span style={{ position: 'relative' }}>
      <button onClick={() => setOpen((o) => !o)} style={{ ...pill, border: 'none', cursor: 'pointer', font: 'inherit', color: '#e9e1cc' }}
        title="Every Character: in the Fellowship (★ the Guide), on the map (Companions and Minions), not yet in play (with what brings them in), and fallen — hover a name for its card">
        <Reserve sample="Characters ▾">Characters {open ? '▴' : '▾'}</Reserve>
      </button>
      {open && (
        <div ref={ref} style={{ ...roster, ...oneLineRoster, ...flipStyle }} onMouseLeave={() => onHoverChar?.(null)}>
          <div style={section(true)}>In the Fellowship ({companions.length} {companions.length === 1 ? 'Companion' : 'Companions'})</div>
          {fellowship.map((id) => {
            const d = charDef(id);
            const isGuide = id === guide;
            return (
              <div key={id} onMouseEnter={() => onHoverChar?.(id)}
                style={{ display: 'flex', gap: 8, alignItems: 'baseline', padding: '3px 6px', borderRadius: 5, cursor: 'help', background: isGuide ? '#2c2616' : 'transparent' }}>
                <span style={{ ...sideTagCell, color: '#7fa8e6' }}>FP</span>
                <span style={{ ...charNameCell, color: isGuide ? '#ffd86a' : '#e9e1cc' }}>{isGuide ? '★ ' : ''}{charName(id)}</span>
                {d && <span style={{ ...statsCell, color: '#b9b29c' }}>Level <LevelNum level={d.level} />{d.leadership ? ` · Leadership ${d.leadership}` : ''}</span>}
              </div>
            );
          })}
          {entries.length > 0 && <div style={section(false)}>On the map</div>}
          {entries.map(([id, region]) => {
            const d = charDef(id);
            const shadow = isMinion(id);
            // Laid out like the Fallen roster — FP / SA tag, name, Level · Leadership —
            // with the region LAST so the stats line up row to row, all on one line
            // (player reports 5m6m5x6x4r3f3u5x, 4n143r2r004b0s6f, 246q2j5g30546b3e).
            return (
              <div key={id} onMouseEnter={() => onHoverChar?.(id)}
                style={{ display: 'flex', gap: 8, alignItems: 'baseline', padding: '3px 6px', borderRadius: 5, cursor: 'help' }}>
                <span style={{ ...sideTagCell, color: shadow ? '#e6857f' : '#7fa8e6' }}>{shadow ? 'SA' : 'FP'}</span>
                <span style={charNameCell}>{charName(id)}</span>
                <span style={{ ...statsCell, color: '#b9b29c' }}>{d ? <>Level <LevelNum level={d.level} />{d.leadership ? ` · Leadership ${d.leadership}` : ''}</> : ''}</span>
                {/* The region is an engine id here; the player should read its NAME
                    ("Western Emyn Muil", not western-emyn-muil — player report
                    5l706l6q120i354l). */}
                <span style={{ color: '#b9b29c', fontSize: 11, whiteSpace: 'nowrap' }}>{regionName(String(region))}</span>
              </div>
            );
          })}
          {waiting.length > 0 && <>
            <div style={section(false)}>Not yet in play</div>
            {waiting.map((id) => (
              <div key={id} onMouseEnter={() => onHoverChar?.(id)}
                style={{ padding: '3px 6px', borderRadius: 5, cursor: 'help', maxWidth: 380, whiteSpace: 'normal' }}>
                <div style={{ display: 'flex', gap: 8, alignItems: 'baseline' }}>
                  <span style={{ ...sideTagCell, color: isMinion(id) ? '#e6857f' : '#7fa8e6' }}>{isMinion(id) ? 'SA' : 'FP'}</span>
                  <span style={charNameCell}>{charName(id)}</span>
                </div>
                <div style={{ color: '#b9b29c', fontSize: 11, paddingLeft: 24 }}>{charDef(id)?.enterCondition}</div>
              </div>
            ))}
          </>}
          {fallen.length > 0 && <>
            <div style={section(false)}>☠ Fallen — never return</div>
            {fallen.map((id) => {
              const d = charDef(id);
              const shadow = isMinion(id);
              return (
                <div key={id} onMouseEnter={() => onHoverChar?.(id)}
                  style={{ display: 'flex', gap: 8, alignItems: 'baseline', padding: '3px 6px', borderRadius: 5, cursor: 'help' }}>
                  <span style={{ ...sideTagCell, color: shadow ? '#e6857f' : '#7fa8e6' }}>{shadow ? 'SA' : 'FP'}</span>
                  <span style={{ ...charNameCell, color: '#c9bfae', textDecoration: 'line-through' }}>{charName(id)}</span>
                  {d && <span style={{ ...statsCell, color: '#8d8677' }}>Level <LevelNum level={d.level} />{d.leadership ? ` · Leadership ${d.leadership}` : ''}</span>}
                </div>
              );
            })}
          </>}
          <div style={{ color: '#776', fontSize: 10, marginTop: 4, borderTop: '1px solid #2a2418', paddingTop: 4 }}>★ = Guide (its card stands in the Guide box on the board) · hover a name for its Character card</div>
        </div>
      )}
    </span>
  );
}

// Browsable discard piles (player report: "no way to see the discarded or used
// cards"). Played/discarded cards are open information; cards discarded from a
// hand (hand limit, Worn with Sorrow, the A Power too Great payment) are face
// down — shown as type-only. Newest first. Hover a name for the card.
const CARD_NAME = new Map<string, string>((eventCards as { cards: { id: string; name: string }[] }).cards.map((c) => [c.id, c.name]));
function DiscardBrowser({ view, onHoverCard }: { view: GameState; onHoverCard?: (id: string | null) => void }) {
  const [open, setOpen] = useState(false);
  const { ref, flipStyle } = useEdgeFlip(open);
  const rows: { side: string; label: string; id: string | null; played: number }[] = [];
  // Global play order comes from the log: each card play logs an entry with `.card`
  // (player report: discards should be sorted in order played, not grouped by player).
  // Face-down discards log no public card id, so they can't be interleaved —
  // they sink to the oldest end, keeping their pile order.
  const playedAt = new Map<string, number>();
  (view.log ?? []).forEach((e, i) => { if (e.card) playedAt.set(e.card, i); });
  for (const side of ['fp', 'shadow'] as const) {
    const p = view.cards?.[side];
    if (!p) continue;
    const sideName = side === 'fp' ? 'Free Peoples' : 'Shadow';
    const at = (id: string | null) => (id != null ? playedAt.get(id) ?? -1 : -1);
    for (const id of [...(p.discard?.character ?? []), ...(p.discard?.strategy ?? [])]) {
      rows.push({ side: sideName, label: CARD_NAME.get(id) ?? id, id, played: at(id) });
    }
    for (const id of p.discardFaceDown ?? []) {
      const label = id.startsWith('hidden') ? `face-down ${id === 'hidden-character' ? 'Character' : 'Strategy'} card`
        : `${CARD_NAME.get(id) ?? id} (face down)`;
      rows.push({ side: sideName, label, id: id.startsWith('hidden') ? null : id, played: at(id.startsWith('hidden') ? null : id) });
    }
    // Cards ON THE TABLE are not discards, and the side panel already shows them under
    // "In play" — listing them here too was the same card said twice (player report
    // 431m0a703i0k544h).
  }
  rows.sort((a, b) => b.played - a.played); // newest play first; unlogged (face-down) last
  const total = rows.length;
  return (
    <span style={{ position: 'relative' }}>
      <button onClick={() => setOpen((o) => !o)} style={{ ...pill, border: 'none', cursor: 'pointer', font: 'inherit', color: '#e9e1cc' }}
        title="Cards left in each Event deck, and the discarded and played Event cards (open information)">
        <Reserve sample="Discards 99 ▾">Discards {total} {open ? '▴' : '▾'}</Reserve>
      </button>
      {open && (
        <div ref={ref} style={{ ...roster, ...flipStyle, ...wide }} onMouseLeave={() => onHoverCard?.(null)}>
          {/* How many cards each draw deck still holds: on the table you can see the
              piles shrink, and in a long game it tells you when a deck is about to run
              out (player report akwj4uepj2zdvyz3). Counts only — never which cards. */}
          <div style={{ fontSize: 12, color: '#e9e1cc', marginBottom: 4, borderBottom: '1px solid #2a2418', paddingBottom: 4 }} data-testid="deck-counts">
            <div style={{ color: '#998', fontSize: 10 }}>Cards left to draw</div>
            {(['fp', 'shadow'] as const).map((side) => {
              const d = view.cards?.[side]?.draw;
              return (
                <div key={side} style={{ display: 'flex', gap: 8, alignItems: 'baseline', padding: '2px 6px' }}>
                  <span style={{ ...sideTagCell, color: side === 'fp' ? '#7fa8e6' : '#e6857f' }}>{side === 'fp' ? 'FP' : 'SA'}</span>
                  <span>Character deck {d?.character?.length ?? 0} · Strategy deck {d?.strategy?.length ?? 0}</span>
                </div>
              );
            })}
          </div>
          {total === 0 && <div style={{ color: '#998', fontSize: 12 }}>No cards discarded yet.</div>}
          {rows.map((r, i) => (
            <div key={i} onMouseEnter={() => r.id && onHoverCard?.(r.id)}
              style={{ display: 'flex', gap: 8, alignItems: 'baseline', padding: '2px 6px', borderRadius: 5, cursor: r.id ? 'help' : 'default' }}>
              {/* A fixed column for the side, so every card name starts at the same x
                  (player report 1q5s140023682d2j: these lists should line up the way the
                  log does), tagged FP / SA like the rosters and the log (report 1m5l3z1n0g3q3l33). */}
              <span style={{ ...sideTagCell, color: r.side === 'Free Peoples' ? '#7fa8e6' : '#e6857f' }}>{r.side === 'Free Peoples' ? 'FP' : 'SA'}</span>
              <span style={{ fontSize: 12, color: r.id ? '#e9e1cc' : '#998' }}>{r.label}</span>
            </div>
          ))}
          <div style={{ color: '#776', fontSize: 10, marginTop: 4, borderTop: '1px solid #2a2418', paddingTop: 4 }}>Hover a name for its card · cards discarded from a hand are face down (type only)</div>
        </div>
      )}
    </span>
  );
}

// A chip's text over an invisible sample of its widest value, stacked in one grid cell,
// so the chip is always as wide as that sample. A count going 9 → 10, a Guide changing
// or a phase name lengthening then changes nothing around it (player report
// 6k120d701i4b1e52: "the chits at the top move around").
function Reserve({ sample, children }: { sample: string; children: React.ReactNode }) {
  return (
    <span style={{ display: 'inline-grid' }}>
      <span aria-hidden style={{ gridArea: '1 / 1', visibility: 'hidden' }}>{sample}</span>
      <span style={{ gridArea: '1 / 1' }}>{children}</span>
    </span>
  );
}

export function StatusBar({ view, you, onHoverChar, onHoverCard, trailing }: { view: GameState; you: string | null; onHoverChar?: (id: string | null) => void; onHoverCard?: (id: string | null) => void; trailing?: React.ReactNode }) {
  // Fixed rows, each holding the same chips for the whole game, so nothing reflows from
  // one row into the next as the game goes on (player reports 6k120d701i4b1e52,
  // 311n5k0z624a275e): the game; the score; the Characters (Fellowship included — the
  // Guide is on the board), the discards and the Hunt bag (reports a741xzwjnybkyjjd,
  // 6a3h1i0i3c6b6c22); then the controls. The Elven Rings sit with each side's dice
  // (report 3f0y4s3x0z1a4b3n). Each row fits the side column's width.
  return (
    <div style={bar}>
      <div style={barRow}>
        <span style={pill}><Reserve sample="Turn 99">Turn {view.turn}</Reserve></span>
        <span style={pill}>You: {you === 'fp' ? 'Free Peoples' : you === 'shadow' ? 'Shadow' : '—'}</span>
        <span style={pill}><Reserve sample="Phase: Recover Dice & Draw Cards">Phase: {phaseLabel(view.phase)}</Reserve></span>
      </div>
      <div style={barRow}>
        <span style={{ ...pill, background: '#2f4f9e' }}><Reserve sample="Free Peoples VP 99">Free Peoples VP {view.victoryPoints.fp}</Reserve></span>
        <span style={{ ...pill, background: '#a83232' }}><Reserve sample="Shadow VP 99">Shadow VP {view.victoryPoints.shadow}</Reserve></span>
      </div>
      {/* The Hunt Box, Corruption, Progress / Mordor step and Hidden / Revealed live in
          the Hunt overlay on the board, grouped with the Hunt they belong to, not here
          (player report 205g5s252m4n2f5t). */}
      {/* The 🂠 hand-count chip is gone: the opponent's hand is shown as card backs
          above the actions (player report 0e4z5e1m4z4p3t32). */}
      <div style={barRow}>
        <CharactersRoster view={view} onHoverChar={onHoverChar} />
        <DiscardBrowser view={view} onHoverCard={onHoverCard} />
        <HuntTilesBrowser view={view} />
      </div>
      {/* Dice are shown in the DiceTray (right column) — not duplicated here. */}
      {trailing && <div style={barRow}>{trailing}</div>}
    </div>
  );
}

// A side's Elven Rings, beside that side's dice (player report 3f0y4s3x0z1a4b3n): the
// Free Peoples' three start blue and go grey as they are used; the Shadow's start grey,
// turn red when a used Ring flips to them, and go grey again once they spend it. Using
// a Ring is not an Action — it costs no die and precedes the action — so its uses live
// behind the row, instead of padding out the action list (player report 5f1r022l2q5t0p0b).
export function ElvenRings({ view, side, actions = [], onAction, dropUp }: { view: GameState; side: Side; actions?: WotrAction[]; onAction?: (a: WotrAction) => void; dropUp?: boolean }) {
  const [open, setOpen] = useState(false);
  const { ref, flipStyle } = useEdgeFlip(open);
  const usable = actions.length > 0 && !!onAction;
  const lit = side === 'fp' ? '#7fd0ff' : '#e6857f';
  const held = view.elvenRings.filter((r) => r === side).length;
  return (
    <span style={{ position: 'relative' }}>
      <button onClick={() => usable && setOpen((o) => !o)}
        // A border that appears and disappears RESIZES the chit, nudging everything
        // below it by a couple of pixels the moment a Ring is spent (player report
        // 5f6y1g5s2c4q4710). An inset shadow draws the same ring inside the existing
        // box, so the chit's size never changes.
        style={{ ...pill, border: 'none', boxShadow: usable ? 'inset 0 0 0 1px #7fd0ff' : undefined, cursor: usable ? 'pointer' : 'default', font: 'inherit', fontSize: 12, color: '#e9e1cc' }}
        title={usable ? 'You may use an Elven Ring before your action — click to choose'
          : side === 'fp' ? `The Free Peoples hold ${held} of the three Elven Rings. A Ring they use flips to the Shadow.`
            : `The Shadow may use ${held} Elven Ring${held === 1 ? '' : 's'}: each Ring the Free Peoples use flips to them, once.`}>
        Elven Rings:{' '}
        {view.elvenRings.map((r, i) => (
          <span key={i} style={{ fontSize: 14, margin: '0 1px', color: r === side ? lit : '#6a6458' }}
            title={r === 'fp' ? 'held by the Free Peoples' : r === 'shadow' ? 'flipped to the Shadow' : 'used (spent)'}>
            {r === side ? '◈' : '◇'}
          </span>
        ))}
        {usable && <span style={{ marginLeft: 4 }}>{open ? (dropUp ? '▾' : '▴') : (dropUp ? '▴' : '▾')}</span>}
      </button>
      {open && usable && (
        // As wide as its longest choice, each on one line (player report 643f0013364q5d20).
        <div ref={ref} style={{ ...roster, width: 'max-content', ...(dropUp ? { top: 'auto', bottom: '100%', marginTop: 0, marginBottom: 4 } : {}), ...flipStyle }}>
          <div style={{ color: '#b9b29c', fontSize: 11, marginBottom: 4 }}>Use a Ring (before your action, no die spent):</div>
          {actions.map((a, i) => (
            <button key={i} onClick={() => { setOpen(false); onAction?.(a); }}
              style={{ display: 'block', width: '100%', textAlign: 'left', margin: '2px 0', padding: '4px 8px', background: '#3a3326', color: '#f0e9d8', border: '1px solid #554', borderRadius: 5, cursor: 'pointer', font: 'inherit', fontSize: 12, whiteSpace: 'nowrap' }}>
              {/* The heading already says these are Rings; what's left starts a sentence,
                  so it starts with a capital (player report 314q41246r624066). */}
              {describeAction(a).replace(/^Elven Ring: (.)/, (_, c: string) => c.toUpperCase())}
            </button>
          ))}
        </div>
      )}
    </span>
  );
}

const bar: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: 5, padding: 8, background: '#15110b', color: '#eee', fontFamily: 'system-ui', fontSize: 12, fontVariantNumeric: 'tabular-nums' };
const barRow: React.CSSProperties = { display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' };
const pill: React.CSSProperties = { background: '#33302a', padding: '3px 8px', borderRadius: 10, whiteSpace: 'nowrap' };
// A Character's NAME column in the roster panels. `overflowWrap: 'anywhere'` on the
// panel (which a long card title needs) was breaking names mid-word — "Saruma / n" —
// and, because each name is a different length, the detail that follows started at a
// different x on every row (player report 1q5s140023682d2j). A nowrap column with a
// floor under it fixes both: short names pad out to the same width, long ones simply
// push the detail right instead of being hyphen-free-wrapped into nonsense.
const charNameCell: React.CSSProperties = { fontWeight: 600, flexShrink: 0, whiteSpace: 'nowrap', minWidth: 140 };
// The FP / SA tag (Free Peoples / Shadow Armies, rulebook p.46) and the "Level · Leadership" column of the character rosters: fixed
// floors so every row's columns start at the same x, and never wrapped ("Leadership /
// 1" on its own line — player report 0q171e05196c6t53).
const sideTagCell: React.CSSProperties = { flexShrink: 0, fontSize: 10, fontWeight: 700, minWidth: 16 };
/** A Character's Level, in a slot as wide as the widest value ("∞", Gollum's), so the
 *  "· Leadership" after it lines up down the roster (player report 726z3m6t5q666v3h).
 *  The hidden "∞" shares the grid cell and sets the width in whatever font is used. */
function LevelNum({ level }: { level: number | string }) {
  return (
    <span style={{ display: 'inline-grid' }}>
      <span style={{ gridArea: '1 / 1' }}>{level === 'inf' ? '∞' : level}</span>
      <span aria-hidden style={{ gridArea: '1 / 1', visibility: 'hidden' }}>∞</span>
    </span>
  );
}
const statsCell: React.CSSProperties = { fontSize: 11, flexShrink: 0, whiteSpace: 'nowrap', minWidth: 130 };
// Panels wrap their text (they used to be `nowrap`, so a long row overflowed the
// panel sideways and grew it a horizontal scrollbar of its own — report 2r2g) and
// are capped at the window width so they can never be the thing that overflows.
const roster: React.CSSProperties = { position: 'absolute', top: '100%', left: 0, marginTop: 4, zIndex: 70, background: '#1c1710', border: '1px solid #5a4a2a', borderRadius: 8, padding: 6, minWidth: 240, maxWidth: 'calc(100vw - 16px)', boxShadow: '0 8px 30px #000', whiteSpace: 'normal', overflowWrap: 'anywhere' };
// The character rosters (On the map, Fallen) size to their widest row so each one
// reads on a single line, like the Fellowship roster (player reports 0q171e05196c6t53,
// 246q2j5g30546b3e). Still capped at the window; a phone scrolls the panel sideways
// rather than breaking a row.
const oneLineRoster: React.CSSProperties = { width: 'max-content', whiteSpace: 'nowrap', overflowWrap: 'normal', overflowX: 'auto' };
// The two long-list panels (Hunt tiles, Discards) scroll vertically only.
const wide: React.CSSProperties = { width: 'min(300px, calc(100vw - 16px))', maxHeight: 300, overflowY: 'auto', overflowX: 'hidden' };
