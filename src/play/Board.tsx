// The Middle-earth board: the real map image (first-run download) behind the
// region polygons, with army badges laid out inside each region via the
// framework's layoutTokensInPolygon. WotR has no 2D unit art (the pieces are
// miniatures), so armies render as informative tokens — side colour, regular vs
// elite split, leader/Nazgûl pip. Without the downloaded map it falls back to
// nation-coloured polygons; fully playable either way.
import { memo, useMemo, useRef, useState, useCallback, useEffect } from 'react';
import { layoutTokensInPolygon } from 'digital-boardgame-framework';
import { useBoardArt, useCardArt } from './artCache';
import { regionIds, regionPolygon, mapImage } from '../data/geometry';

// Board crop rectangle (map-image pixel space) — see the note at its use site for
// why this is hardcoded rather than read from blocked-areas.json.
const BOARD_CROP = { x: 240, y: 2, w: 1511, h: 1318 };
/** The printed Mordor Track's six steps on the board art (map pixels, measured off the
 *  board image): steps 0–4, then the Crack of Doom (5). The Ring-bearers' token stands
 *  on its step, as the figure does at the table (player report 0h2028003x3v361w). */
/** The printed "The Guide of the Fellowship" box at the board's top right (map pixels,
 *  measured off the board image): the Guide's Character card stands in it, as it does at
 *  the table (player report 6a3h1i0i3c6b6c22). It fills the box's pale inner panel
 *  (x 1758–1888, y 30–262): the card art is taller than wide, so at the panel's full
 *  height it is a hair narrower and centres across it (player report 6p684h1c0e3m4g35). */
const GUIDE_CARD = { x: 1758, y: 30, w: 130, h: 232 };
const MORDOR_STEPS: readonly { x: number; y: number }[] = [
  { x: 1558, y: 897 }, { x: 1583, y: 928 }, { x: 1624, y: 942 }, { x: 1667, y: 936 }, { x: 1661, y: 894 }, { x: 1618, y: 894 },
];
// Keep a token/marker anchor inside the visible crop. A few regions' polygons run
// off the right edge into the printed (non-map) strip — e.g. Gorgoroth extends to
// x=1920 — so their pole-of-inaccessibility anchor lands off-screen and the army
// tokens vanish (player report). Clamping pulls only those back into view; anchors
// already inside are untouched (pad < a normal region's inset from the edge).
// The x-range clamped to is the board actually SHOWN, not the crop: a screen wider than
// the crop shows printed board past its edges, and clamping to the crop pulled
// Gorgoroth's Characters in from space that was in plain view (player report
// ix7hd8yg5z0rxfzf). The crop is the fallback before the map has been measured.
const TOKEN_PAD = 26;
type XRange = { lo: number; hi: number };
const CROP_X: XRange = { lo: BOARD_CROP.x, hi: BOARD_CROP.x + BOARD_CROP.w };
const clampInto = (p: { x: number; y: number }, xs: XRange = CROP_X): { x: number; y: number } => ({
  x: Math.min(Math.max(p.x, xs.lo + TOKEN_PAD), xs.hi - TOKEN_PAD),
  y: Math.min(Math.max(p.y, BOARD_CROP.y + TOKEN_PAD), BOARD_CROP.y + BOARD_CROP.h - TOKEN_PAD),
});
import mapData from '../../assets/map.json';
import { FP_NATIONS } from '../engine/types';
import type { GameState, RegionId, Nation, Side } from '../engine/types';
import { HuntIndicator } from './HuntIndicator';
import { RingGlyph } from './RingIcon';
import { useSettings } from './settings';
import { charName, charMark, charDef } from './charInfo';
import { regionOccupants, fellowshipMarkerPoint } from './tokenPlacement';

// Characters render as small labelled discs near the region anchor so they're
// findable (a minion or a separated Companion is easy to lose among army badges).
// Minions are Shadow-dark with a red rim; the Witch-king is called out with an Eye.
const MINION_SET = new Set(['witch-king', 'saruman', 'mouth-of-sauron']);
function charToken(id: string): { label: string; fill: string; rim: string; ink: string; title: string } {
  const name = charName(id);
  const minion = MINION_SET.has(id);
  const mark = charMark(id);
  return {
    label: mark?.label ?? name.replace(/^the /i, '').charAt(0).toUpperCase(),
    fill: minion ? '#2a1430' : '#243a5e',
    rim: minion ? '#d4453a' : '#cdbb87',
    ink: mark?.ink ?? '#fff',
    title: name,
  };
}

const NATION_COLOR: Record<string, string> = {
  dwarves: '#7a5230', elves: '#5fbf6a', gondor: '#2f4f9e', north: '#7fb6e6',
  rohan: '#2e7d4f', isengard: '#c9b037', sauron: '#a83232', southrons: '#d98a3d',
};
const regions = (mapData as { regions: Record<string, { name?: string; nation: Nation | null; settlement: string | null; vp: number; adjacency: string[] }> }).regions;
const rName = (id: RegionId): string => regions[id]?.name ?? id;
const FP_SET = new Set<string>(FP_NATIONS);

const polyPath = (poly: { x: number; y: number }[]) =>
  poly.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x},${p.y}`).join(' ') + ' Z';

// One army badge per NATION present in a region (so North / Elves / Dwarves etc.
// are distinguishable at a glance — the badge is tinted with the Nation's colour),
// with the regular/elite split and a leader/Nazgûl pip. WotR has no 2D unit art
// (the pieces are miniatures), so these are informative tokens.
interface ArmyInfo { side: Side; nation: Nation | null; reg: number; elite: number; leaders: number; nazgul: number; eliteLead?: number }
function presentArmies(r: GameState['regions'][string], sarumanLead = false): ArmyInfo[] {
  const out: ArmyInfo[] = [];
  for (const [nation, u] of Object.entries(r.units)) {
    if (u!.regular + u!.elite === 0) continue;
    // Saruman's "Servants of the White Hand": each Isengard Elite also counts as a
    // Leader — shown on the badge so their Leadership is visible (player request).
    const eliteLead = sarumanLead && nation === 'isengard' ? u!.elite : 0;
    out.push({ side: FP_SET.has(nation) ? 'fp' : 'shadow', nation: nation as Nation, reg: u!.regular, elite: u!.elite, leaders: 0, nazgul: 0, eliteLead });
  }
  // Region-level Leaders (FP) / Nazgûl (Shadow) attach to that side's first badge,
  // or get their own badge if that side has no units in the region.
  if (r.leaders > 0) { const fp = out.find((a) => a.side === 'fp'); if (fp) fp.leaders = r.leaders; else out.push({ side: 'fp', nation: null, reg: 0, elite: 0, leaders: r.leaders, nazgul: 0 }); }
  if (r.nazgul > 0) { const sh = out.find((a) => a.side === 'shadow'); if (sh) sh.nazgul = r.nazgul; else out.push({ side: 'shadow', nation: null, reg: 0, elite: 0, leaders: 0, nazgul: r.nazgul }); }
  return out;
}

export interface BoardHighlights {
  sources?: Set<RegionId>;       // regions you can act FROM (green) — docs/ui-conventions.md
  selected?: RegionId | null;    // the chosen source (bright)
  destinations?: Set<RegionId>;  // where the chosen thing can go (orange) — docs/ui-conventions.md
  activate?: Set<RegionId>;      // separation destinations that ROUSE a nation (gold ★ banner)
}

export const Board = memo(function Board({ view, onPickRegion, onHoverRegion, onHoverChar, highlights }: {
  view: GameState; onPickRegion?: (id: RegionId) => void; onHoverRegion?: (id: RegionId | null) => void;
  onHoverChar?: (id: string | null) => void; highlights?: BoardHighlights;
}) {
  const W = mapImage.width, H = mapImage.height;
  const hl = highlights ?? {};
  // The board's x-range on screen in the default view (see clampInto), measured below.
  const [shownX, setShownX] = useState<XRange>(CROP_X);
  const clampToCrop = useCallback((p: { x: number; y: number }) => clampInto(p, shownX), [shownX]);
  const art = useBoardArt(); // map_en.jpg (1920x1324), aligns 1:1 with the polygons
  // Let the player switch to the clean polygon map even when the art is downloaded.
  const [polyOnly, setPolyOnly] = useState(false);
  // Which region the pointer is over, and the regions it actually BORDERS. WotR's
  // impassable borders (mountain walls, the Sea) are not drawn anywhere in this port —
  // they exist only as an absence from the adjacency list — so until you picked up a
  // unit there was no way to tell a crossable border from a wall (player report,
  // 2026-09-06: "The default map doesn't show impassable borders, making it hard to
  // plan your moves until after you have selected a unit for moving"). Hovering any
  // region now rings its true neighbours, so the walls read as the gaps between them.
  const [hoverId, setHoverId] = useState<RegionId | null>(null);
  const neighbours = useMemo(() => new Set<string>(hoverId ? regions[hoverId]?.adjacency ?? [] : []), [hoverId]);
  const boardArt = polyOnly ? null : art;
  // The border rings are a player setting (players disagree about them on the board
  // art, which prints its own borders — report 574c280b6j6t5b5d).
  // "Only on the plain map" still outlines the hovered region itself in Image mode —
  // only the dashed neighbour rings go (player report 0k016d4j0i1c3j12).
  const { reachRings } = useSettings();
  const showRings = !!hoverId && reachRings !== 'off';
  const showNeighbourRings = reachRings === 'on' || (reachRings === 'polygonOnly' && !boardArt);

  const regionEls = useMemo(() => regionIds.map((id) => {
    const poly = regionPolygon(id);
    if (!poly) return null;
    const def = regions[id];
    const fill = def?.nation ? NATION_COLOR[def.nation] ?? '#888' : '#cfcab8';
    const r = view.regions[id];
    const sarumanLead = view.characters.entered.includes('saruman') && !view.characters.eliminated.includes('saruman');
    const armies = r ? presentArmies(r, sarumanLead) : [];
    // Compute the in-region anchor whenever ANYTHING renders here — armies,
    // characters, or a settlement marker. A character in an army-less region used
    // to fall back to poly[0] (a border vertex), so its disc read as sitting in the
    // NEIGHBOURING region (player report: Gandalf "in Lorien" while in Fangorn).
    const layout = (armies.length || (r?.characters.length ?? 0) > 0 || (r?.siegeBox?.characters.length ?? 0) > 0 || def?.settlement)
      ? layoutTokensInPolygon(poly, Math.max(1, armies.length), { tokenRadius: 22 }) : null;
    // Where each nation's badge sits. Clamping is per-point, and a polygon that runs
    // off the crop (Gorgoroth reaches x=1920, past the crop edge at 1751) can map two
    // DISTINCT layout points onto the SAME clamped spot — stacking the badges exactly
    // on top of each other, so a mixed Sauron+Southrons army looked like Sauron alone
    // (player report). When that happens, fan them vertically instead.
    const rawPoints = armies.map((_, i) => clampToCrop(
      layout && !layout.stacked && layout.points[i]
        ? layout.points[i]!
        : { x: layout?.anchor.x ?? poly[0]!.x, y: (layout?.anchor.y ?? poly[0]!.y) + i * 22 }));
    const collided = rawPoints.some((p, i) => rawPoints.some((q, j) => j < i && Math.abs(p.x - q.x) < 30 && Math.abs(p.y - q.y) < 20));
    const armyPoints = collided
      ? armies.map((_, i) => clampToCrop({ x: rawPoints[0]!.x, y: rawPoints[0]!.y + (i - (armies.length - 1) / 2) * 22 }))
      : rawPoints;
    const control = r?.control;
    // Boxed garrison of a besieged Stronghold (RAW siege: defenders in the box, the
    // besieger occupies the region's open field above).
    const boxed = r?.siegeBox ? presentArmies(r.siegeBox as unknown as GameState['regions'][string], sarumanLead) : [];
    // The Fellowship marker takes a spot clear of this region's other tokens — it used
    // to sit on the anchor, right on top of a lone Nazgûl or army badge (player report
    // 43732p5u0j71692t). Only computed for the region the Fellowship stands in.
    const markerPoint = id === view.fellowship.location ? clampToCrop(fellowshipMarkerPoint(
      poly,
      layout?.anchor ?? layoutTokensInPolygon(poly, 1, { tokenRadius: 9 }).anchor,
      regionOccupants({
        anchor: layout?.anchor ?? poly[0]!,
        armyPoints,
        armySolo: armies.map((a) => a.reg + a.elite === 0 && a.leaders + a.nazgul + (a.eliteLead ?? 0) > 0),
        scale: layout?.scale ?? 1,
        settlement: !!def?.settlement && def.settlement !== 'Fortification',
        boxedCount: boxed.length,
        charCount: r?.characters.length ?? 0,
        boxedCharCount: r?.siegeBox?.characters.length ?? 0,
      }),
    )) : null;
    return { id, poly, fill, def, armies, layout, control, r, boxed, armyPoints, markerPoint };
  }), [view, clampToCrop]);

  // --- Zoom / pan (the whole map is detailed; let the player get close to read it).
  // The playable-area crop, in the map image's pixel space, HARDCODED here on
  // purpose: the same rectangle lived in blocked-areas.json, but that data file was
  // repeatedly served to the browser stale (while the JS bundle updated), silently
  // reverting the crop to the full board. Baking it into the bundle guarantees it
  // applies. Coordinates are the authored Board Crop (x 240–1751, y 2–1320).
  const CROP = BOARD_CROP;
  const ASPECT = CROP.h / CROP.w;
  // `null` = show the current crop (default). Only an explicit pan/zoom stores an
  // override. Deriving the default from CROP (instead of seeding state once) means
  // a code change to the crop applies immediately — even over hot-reload, which
  // preserves state and would otherwise keep a stale full-image view.
  const [override, setOverride] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const vb = override ?? CROP;
  const setVb = (next: { x: number; y: number; w: number; h: number } | ((cur: { x: number; y: number; w: number; h: number }) => { x: number; y: number; w: number; h: number })) =>
    setOverride((cur) => (typeof next === 'function' ? next(cur ?? CROP) : next));
  const svgRef = useRef<SVGSVGElement>(null);
  // `meet` letterboxes the crop: a container wider than the crop shows extra board on
  // both sides (up to the image's own edges), and that is where tokens may stand.
  useEffect(() => {
    const el = svgRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return;
      const extra = Math.max(0, CROP.h * (r.width / r.height) - CROP.w) / 2;
      const lo = Math.round(Math.max(0, CROP.x - extra)), hi = Math.round(Math.min(W, CROP.x + CROP.w + extra));
      setShownX((cur) => (cur.lo === lo && cur.hi === hi ? cur : { lo, hi }));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [CROP.h, CROP.w, CROP.x, W]);
  const drag = useRef<{ x: number; y: number; vx: number; vy: number; w: number; h: number; moved: boolean } | null>(null);
  const suppressClick = useRef(false);
  // Panning gets 15% of a viewport of slack past each crop edge, so a border region
  // can be dragged toward the middle of the screen instead of living in the corner.
  // HORIZONTALLY that slack is also clamped to the board IMAGE: past the crop's left
  // edge there is still printed board (the image runs to x=0), but past its right edge
  // the image ends almost immediately, so the old symmetric slack let the player drag
  // a black strip in beside the side panel, where it blended into the UI (report
  // 27186l5t0j6k4134). Vertical slack is deliberately left unclamped — the black band
  // above/below is what lets the northern and southern border regions be centred.
  // Zoomed in, the 15% slack was a sliver, so the printed board past the crop's edges
  // (the far west, the strip east of Mordor) could never be panned to (player report
  // 6m525o2y0m3c3n4x): horizontally the limit is now the whole board image.
  const clampVb = (v: { x: number; y: number; w: number; h: number }) => {
    const w = Math.min(CROP.w, Math.max(CROP.w / 8, v.w)), h = w * ASPECT;
    return { w, h, x: Math.min(Math.max(v.x, 0), Math.max(0, W - w)), y: Math.min(Math.max(v.y, CROP.y - h * 0.15), CROP.y + CROP.h - h * 0.85) };
  };
  const zoomAt = useCallback((px: number, py: number, factor: number) => {
    setVb((cur) => {
      const w = Math.min(CROP.w, Math.max(CROP.w / 8, cur.w * factor)), h = w * ASPECT;
      return clampVb({ x: cur.x + px * cur.w - px * w, y: cur.y + py * cur.h - py * h, w, h });
    });
  }, [ASPECT, CROP.w, CROP.x, CROP.h, CROP.y]);
  const onWheel = useCallback((e: React.WheelEvent) => {
    const r = svgRef.current!.getBoundingClientRect();
    zoomAt((e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height, e.deltaY < 0 ? 0.85 : 1 / 0.85);
  }, [zoomAt]);
  // Touch: one finger drags the map, two fingers pinch-zoom it. The SVG has to keep
  // `touch-action: none` (or the browser would scroll the page instead of panning), and
  // that also stops the phone's own pinch-zoom over the map, so on an iPhone the map had
  // no zoom at all once the wheel was the only zoom (player report kpsvww05h4vzrehd).
  const touches = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ dist: number; wx: number; wy: number; w: number; moved: boolean } | null>(null);
  const vbNow = useRef(vb); vbNow.current = vb;
  const startDrag = (x: number, y: number, v: { x: number; y: number; w: number; h: number }, moved = false) => {
    drag.current = { x, y, vx: v.x, vy: v.y, w: v.w, h: v.h, moved };
  };
  const onPointerDown = (e: React.PointerEvent) => {
    // A drag or pinch on a touch screen is followed by no click at all, so a suppression
    // left over from one must not swallow the next real tap. (With a mouse the click
    // comes right after the drag's pointerup, before any new pointerdown.)
    suppressClick.current = false;
    if (e.pointerType === 'touch') {
      touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (touches.current.size === 2) {
        const [a, b] = [...touches.current.values()];
        const r = svgRef.current!.getBoundingClientRect();
        const mx = ((a!.x + b!.x) / 2 - r.left) / r.width, my = ((a!.y + b!.y) / 2 - r.top) / r.height;
        // The board point under the fingers' midpoint stays under it as they spread.
        pinch.current = { dist: Math.max(1, Math.hypot(a!.x - b!.x, a!.y - b!.y)), wx: vb.x + mx * vb.w, wy: vb.y + my * vb.h, w: vb.w, moved: !!drag.current?.moved };
        drag.current = null;
        return;
      }
      if (touches.current.size > 2) return;
    } else if (e.button !== 0) return;
    startDrag(e.clientX, e.clientY, vb);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    if (e.pointerType === 'touch' && touches.current.has(e.pointerId)) {
      touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const p = pinch.current;
      if (p && touches.current.size >= 2) {
        const [a, b] = [...touches.current.values()];
        const r = svgRef.current!.getBoundingClientRect();
        const mx = ((a!.x + b!.x) / 2 - r.left) / r.width, my = ((a!.y + b!.y) / 2 - r.top) / r.height;
        const w = Math.min(CROP.w, Math.max(CROP.w / 8, p.w * p.dist / Math.max(1, Math.hypot(a!.x - b!.x, a!.y - b!.y)))), h = w * ASPECT;
        p.moved = true;
        setVb(clampVb({ x: p.wx - mx * w, y: p.wy - my * h, w, h }));
        return;
      }
    }
    const d = drag.current; if (!d) return;
    const r = svgRef.current!.getBoundingClientRect();
    if (Math.abs(e.clientX - d.x) + Math.abs(e.clientY - d.y) > 4) d.moved = true;
    if (d.moved) setVb(clampVb({ x: d.vx - (e.clientX - d.x) / r.width * d.w, y: d.vy - (e.clientY - d.y) / r.height * d.h, w: d.w, h: d.h }));
  };
  const onPointerUp = (e?: React.PointerEvent) => {
    if (e?.pointerType === 'touch') {
      // pointerleave follows pointerup for the same finger: only the first one counts.
      if (!touches.current.delete(e.pointerId)) return;
      const p = pinch.current;
      if (p) {
        if (touches.current.size < 2) {
          pinch.current = null;
          if (p.moved) suppressClick.current = true;
          // The finger still down carries on as a drag from where the pinch left the map,
          // instead of jumping back to where it first touched.
          const rest = [...touches.current.values()][0];
          if (rest) startDrag(rest.x, rest.y, vbNow.current, true);
        }
        return;
      }
    }
    if (drag.current?.moved) suppressClick.current = true;
    drag.current = null;
  };
  const pickRegion = (id: RegionId) => { if (suppressClick.current) { suppressClick.current = false; return; } onPickRegion?.(id); };

  const resetView = () => setOverride(null);

  return (
    <div style={{ position: 'relative', width: '100%', height: '100%' }}>
    {/* Always-visible Hunt status (top-right) — click for the full modifier breakdown. */}
    <HuntIndicator view={view} />
    {/* The Mordor Track is the board's own: the token stands on the printed step
        (MordorSteps / FellowshipMarker below), not in a corner overlay. */}
    {/* Snap back to the default cropped view (also recovers from zoom/pan). */}
    <div style={{ position: 'absolute', top: 6, left: 6, zIndex: 5, display: 'flex', gap: 6 }}>
      <button onClick={resetView} title="Reset view to the board crop"
        style={{ padding: '3px 8px', fontSize: 12, background: 'rgba(28,23,16,0.85)', color: '#e9e1cc', border: '1px solid #5a4a2a', borderRadius: 6, cursor: 'pointer' }}>
        ⟲ Reset view
      </button>
      {art && (
        <button onClick={() => setPolyOnly((v) => !v)} title="Switch between the board image and the clean polygon map"
          style={{ padding: '3px 8px', fontSize: 12, background: 'rgba(28,23,16,0.85)', color: '#e9e1cc', border: '1px solid #5a4a2a', borderRadius: 6, cursor: 'pointer' }}>
          Map: {polyOnly ? 'Polygon' : 'Image'}
        </button>
      )}
    </div>
    <svg ref={svgRef} viewBox={`${vb.x} ${vb.y} ${vb.w} ${vb.h}`} preserveAspectRatio="xMidYMid meet"
      onWheel={onWheel} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerLeave={onPointerUp} onPointerCancel={onPointerUp}
      /* userSelect: double-clicking a region used to highlight the unit-count numerals
         under the cursor (player report 5z535g2r5f0w3b52). The map is a control
         surface, not a document; the log and side panel stay selectable. */
      style={{ width: '100%', height: '100%', display: 'block', touchAction: 'none', userSelect: 'none', WebkitUserSelect: 'none', cursor: onPickRegion ? 'grab' : 'default' }}>
      <rect x={0} y={0} width={W} height={H} fill="#9fb8cf" />
      {/* Real board image (first-run download) sits behind the polygons, aligned
          1:1 to their pixel space. When present, region fills go near-transparent
          so the map shows through; strokes/highlights stay for click targeting. */}
      {boardArt && <image href={boardArt} x={0} y={0} width={W} height={H} preserveAspectRatio="none" />}
      {/* The unused printed "special areas" (tracks, boxes, scoring strips) used to be
          painted over here with a sampled board colour, to read as inert. Players would
          rather see the board exactly as it is printed (report 1z0q666o646e6q3q — "this
          is how everyone is used to seeing the board"), so nothing masks the art now.
          They are still authored in assets/blocked-areas.json for the Board Crop entry
          and the #blocked dev tab; the play board simply doesn't draw them. */}
      {/* The Guide's card in the printed Guide box. Drawn BELOW the regions: no region
          reaches the box, so its hover still lands, and it can never eat a region's click. */}
      <GuideCard guide={view.fellowship.guide} onHover={onHoverChar} />
      {regionEls.map((e) => e && (
        <g key={e.id} onClick={() => pickRegion(e.id)}
          onMouseEnter={() => { onHoverRegion?.(e.id); setHoverId(e.id); }}
          onMouseLeave={() => { onHoverRegion?.(null); setHoverId(null); }}
          style={{ cursor: onPickRegion ? 'pointer' : 'default' }}>
          <title>{rName(e.id)}{e.def?.settlement ? ` — ${e.def.settlement}${e.def.vp > 0 ? ` (${e.def.vp} VP)` : ''}` : ''}{e.r?.besieged ? ' — UNDER SIEGE' : ''}</title>
          {/* Over the board image the polygons are invisible at rest — used only for
              hover/click hit-testing (pointerEvents:'all' keeps the transparent fill
              clickable). Only the functional move-highlights (selected / destination /
              source) paint a stroke. Without the image the polygons ARE the map, so
              they keep their nation fill + a faint outline. */}
          <path d={polyPath(e.poly)} fill={e.fill} style={{ pointerEvents: 'all' }}
            // A rousing destination is a destination like any other: the ★ banner alone
            // marks it, not a second outline colour (player report 395d3n1w3f085y56).
            fillOpacity={boardArt ? (hl.selected === e.id ? 0.3 : hl.destinations?.has(e.id) || hl.activate?.has(e.id) || hl.sources?.has(e.id) ? 0.18 : 0) : (hl.selected === e.id ? 0.75 : 0.5)}
            stroke={hl.selected === e.id ? '#fff200' : hl.destinations?.has(e.id) || hl.activate?.has(e.id) ? '#ffd23f' : hl.sources?.has(e.id) ? '#5dff7a' : (boardArt ? 'none' : '#3a3a3a')}
            strokeWidth={hl.selected === e.id || hl.destinations?.has(e.id) || hl.activate?.has(e.id) ? 4 : hl.sources?.has(e.id) ? 3 : 1.2} />
          {/* settlement marker — control-coloured diamond, plus a red dashed ring
              while the Stronghold is under siege (defenders in the box). It used to
              carry the Settlement's VP value as a small superscript; that number sat
              beside the army badges' unit counts and was too easy to misread as one of
              them (player report 6q2i02034p100p5p) — and a City is always 1 VP, a
              Stronghold always 2, which the marker itself already tells you. A
              FORTIFICATION (Osgiliath, Fords of Isen) gets no marker at all: it is not
              a Settlement, so it can never be controlled (report 1c0k225r21493a52).
              Anchored INSIDE the region (pole of inaccessibility, offset from the army
              spot) — poly[0] is an arbitrary border vertex, which made markers read as
              belonging to the neighbouring region (player report: "a red diamond
              appeared in Druadan Forest"). */}
          {e.def?.settlement && e.def.settlement !== 'Fortification' && (() => {
            const anchor = e.layout?.anchor ?? e.poly[0]!;
            const m = clampToCrop({ x: anchor.x - 16, y: anchor.y - 14 });
            const mx = m.x, my = m.y;
            return (
              <g style={{ pointerEvents: 'none' }}>
                {e.r?.besieged && <circle cx={mx} cy={my} r={11} fill="none" stroke="#ff5252" strokeWidth={2} strokeDasharray="3 2" />}
                <rect x={mx - 5} y={my - 5} width={10} height={10}
                  fill={e.control === 'shadow' ? '#a83232' : e.control === 'fp' ? '#2f4f9e' : '#fff'}
                  stroke="#222" strokeWidth={1} transform={`rotate(45 ${mx} ${my})`} />
              </g>
            );
          })()}
          {/* A Companion destination (separation or move) that would ROUSE a Free Peoples
              Nation — a gold ★ banner so the player sees where landing calls it to war.
              Only a City or Stronghold rouses, so it sits ON that Settlement's control
              diamond, drawn over it; anchored at poly[0], an arbitrary border vertex, it
              stood lopsided and often outside the region (player report 440s0c6z5l595f6z). */}
          {hl.activate?.has(e.id) && (() => {
            const anchor = e.layout?.anchor ?? e.poly[0]!;
            const p = clampToCrop({ x: anchor.x - 16, y: anchor.y - 14 });
            return (
              <g style={{ pointerEvents: 'none' }}>
                <circle cx={p.x} cy={p.y} r={9} fill="#3a2a00" stroke="#ffae20" strokeWidth={1.5} />
                <text x={p.x} y={p.y + 4} fontSize={12} fontWeight="bold" fill="#ffd23f" textAnchor="middle">★</text>
              </g>
            );
          })()}
          {/* army badges — one per NATION present (presentArmies splits by nation, so a
              mixed Sauron+Southrons stack is two badges on the same side). The key was
              `a.side`, which those two share: React saw duplicate keys and dropped one,
              so a mixed army showed only its first nation (player report: "moved to
              Gorgoroth, only the indicator for Sauron's units is displayed"). It
              surfaced on a MOVE because duplicate keys misbehave on reconciliation. */}
          {e.armies.map((a, i) => {
            const pt = e.armyPoints[i]!;
            return <ArmyBadge key={`${a.side}-${a.nation ?? 'leaders'}`} x={pt.x} y={pt.y} scale={e.layout?.scale ?? 1} army={a} />;
          })}
          {/* Boxed garrison of a besieged Stronghold — small badges by the settlement
              marker (inside the red siege ring), distinct from the besieger above.
              Hoverable like any Army badge, and drawn over the besieger, so the tooltip
              names the garrison — it was pointer-transparent, so hovering it showed the
              BESIEGER's counts where the two overlapped (player report 0q4k160r221b1h4n). */}
          {e.boxed.map((a, i) => {
            const base = e.layout?.anchor ?? e.poly[0]!;
            const c = clampToCrop({ x: base.x - 16 + (i - (e.boxed.length - 1) / 2) * 16, y: base.y + 2 });
            return (
              <g key={`box-${a.side}-${i}`}>
                <rect x={c.x - 11} y={c.y - 8} width={22} height={16} rx={3} fill="none" stroke="#caa84b" strokeWidth={1} strokeDasharray="2 1.5" style={{ pointerEvents: 'none' }} />
                <ArmyBadge x={c.x} y={c.y} scale={(e.layout?.scale ?? 1) * 0.62} army={a} titleSuffix=" — inside the besieged Stronghold" />
              </g>
            );
          })}
          {/* separated companions / minions / Witch-king present in the region —
              one labelled disc each, fanned above the region anchor so they're
              findable rather than a single anonymous dot hidden under army badges */}
          {e.r && (e.r.characters.length > 0 || (e.r.siegeBox?.characters.length ?? 0) > 0) && (() => {
            const ax = e.layout?.anchor.x ?? e.poly[0]!.x;
            const ay = e.layout?.anchor.y ?? e.poly[0]!.y;
            // Characters inside a besieged Stronghold used to render nowhere at all —
            // only the region's open field was read, and a boxed garrison's Characters
            // live in the siege box (player report: "the Character blips on the map
            // aren't visible when the Army that contains them is under siege"). They are
            // drawn BELOW the anchor, each in the same dashed gold ring the boxed army
            // badges wear, so "inside the walls" reads at a glance.
            const rows: Array<{ ids: string[]; dy: number; boxed: boolean }> = [];
            if (e.r.characters.length > 0) rows.push({ ids: e.r.characters, dy: -18, boxed: false });
            const inBox = e.r.siegeBox?.characters ?? [];
            if (inBox.length > 0) rows.push({ ids: inBox, dy: 20, boxed: true });
            return rows.flatMap(({ ids, dy, boxed }) => {
              // Clamp the ROW, then fan it: clamping each disc on its own piled every
              // Character of a region that runs off the crop (Gorgoroth) onto one spot,
              // so three looked like one (player report q8bcenpw09rcz13x).
              const half = ((ids.length - 1) / 2) * 15;
              const mid = clampToCrop({ x: ax, y: ay + dy });
              const cx = Math.min(Math.max(mid.x, shownX.lo + TOKEN_PAD + half), shownX.hi - TOKEN_PAD - half);
              return ids.map((id, i) => {
              const t = charToken(id);
              const c = { x: cx + (i - (ids.length - 1) / 2) * 15, y: mid.y };
              return (
                <g key={`${boxed ? 'box-' : ''}${id}`}>
                  <title>{boxed ? `${t.title} — inside the besieged Stronghold` : t.title}</title>
                  {boxed && <circle cx={c.x} cy={c.y} r={10} fill="none" stroke="#caa84b" strokeWidth={1} strokeDasharray="2 1.5" />}
                  <circle cx={c.x} cy={c.y} r={7.5} fill={t.fill} stroke={t.rim} strokeWidth={1.5} />
                  {/* Two-letter marks are set smaller so they sit inside the disc rather
                      than spilling over its rim. */}
                  <text x={c.x} y={c.y + (t.label.length > 1 ? 2.6 : 3)} fontSize={t.label.length > 1 ? 7.5 : 9}
                    fontWeight="bold" fill={t.ink} textAnchor="middle" style={{ userSelect: 'none' }}>{t.label}</text>
                </g>
              );
              });
            });
          })()}
        </g>
      ))}
      {/* Adjacency-on-hover: the hovered region in white, every region it genuinely
          BORDERS ringed in dashed cyan. The information the player is actually after is
          the NEGATIVE space — a region touching the hovered one but left unringed is
          across an impassable border (or the Sea) and can never be moved into. Drawn as
          one overlay above the region groups (rather than folded into each region's own
          path) so it can never repaint or hide a functional move-highlight, and so a
          ring is never clipped by a neighbouring region's fill. Regions already carrying
          a move-highlight keep it: theirs is the stronger signal, and doubling the
          strokes just muddies both. Pointer-transparent throughout — hit-testing stays
          with the region paths underneath. */}
      {showRings && (
        <g style={{ pointerEvents: 'none' }}>
          {regionEls.map((e) => {
            if (!e) return null;
            const isHovered = e.id === hoverId;
            if (!isHovered && (!showNeighbourRings || !neighbours.has(e.id))) return null;
            // A functional highlight owns the region's outline — don't fight it.
            if (!isHovered && (hl.selected === e.id || hl.destinations?.has(e.id) || hl.sources?.has(e.id) || hl.activate?.has(e.id))) return null;
            const d = polyPath(e.poly);
            return (
              <g key={`adj-${e.id}`}>
                {/* dark under-stroke: the board art runs from snow to desert, and a
                    single light stroke disappears over the pale regions */}
                <path d={d} fill="none" stroke="rgba(0,0,0,0.55)" strokeWidth={isHovered ? 6 : 5} strokeLinejoin="round" />
                <path d={d} fill="none" stroke={isHovered ? '#ffffff' : '#7fe3ff'} strokeWidth={isHovered ? 2.5 : 2.5}
                  strokeDasharray={isHovered ? undefined : '9 6'} strokeLinejoin="round" opacity={isHovered ? 0.95 : 0.9} />
              </g>
            );
          })}
        </g>
      )}
      {/* Fellowship marker (last-known position). It is drawn over every region, so it
          must hand its clicks and hovers to the region it stands in — otherwise it eats
          them, and the middle of Rivendell (where the Fellowship starts, and where
          Kindred of Glorfindel recruits) could not be clicked at all (player report
          1v2i0j6o2l2d4917: "Cant continue Play"). */}
      {/* Without the art there is no printed track to stand on: draw its six steps. */}
      {!boardArt && <g style={{ pointerEvents: 'none' }}><MordorSteps step={view.fellowship.mordor} /></g>}
      <FellowshipMarker view={view} onPick={pickRegion}
        onHover={(id) => { onHoverRegion?.(id); setHoverId(id); }}
        at={regionEls.find((e) => e?.id === view.fellowship.location)?.markerPoint ?? undefined} />
    </svg>
    </div>
  );
});

// An army marker: a two-tone pill — side colour for Regulars, gold for Elites —
// plus a corner pip counting Leaders (FP) / Nazgûl (Shadow). Sized to stay legible
// at fit-to-width zoom without overwhelming the small regions.
function ArmyBadge({ x, y, scale, army, titleSuffix = '' }: { x: number; y: number; scale: number; army: ArmyInfo; titleSuffix?: string }) {
  const { side, nation, reg, elite, leaders, nazgul, eliteLead = 0 } = army;
  // Tint the badge by the Nation so factions are distinguishable; fall back to a
  // generic side colour for a leaders-only badge (no units → no nation).
  const col = (nation && NATION_COLOR[nation]) || (side === 'shadow' ? '#b8332b' : '#2c5fb3');
  const nationName = nation ? nation.charAt(0).toUpperCase() + nation.slice(1) : (side === 'shadow' ? 'Shadow' : 'Free Peoples');
  const s = Math.min(1, Math.max(0.6, scale));
  const W = 34, H = 20;
  const both = reg > 0 && elite > 0;
  const special = leaders + nazgul + eliteLead;
  const label = `${nationName}: ${reg} Regular${reg === 1 ? '' : 's'}, ${elite} Elite${elite === 1 ? '' : 's'}` +
    (leaders ? `, ${leaders} Leader${leaders === 1 ? '' : 's'}` : '') + (nazgul ? `, ${nazgul} Nazgûl` : '') +
    (eliteLead ? ` (each Elite is also a Leader — Saruman)` : '');
  // No Army units here — only Nazgûl (Shadow) or Leader figures (Free Peoples). The
  // full pill drew as a BLANK coloured slab with a corner pip, which read as "an Army
  // stands here" (player report 355c1o3d5f2x0z0m). Draw one counted token instead, in
  // the same idiom as the character discs: Nazgûl black, Free Peoples Leaders cream.
  if (reg + elite === 0 && special > 0) {
    const naz = nazgul > 0;
    const soloLabel = naz
      ? `${nazgul} Nazgûl (no Army)`
      : `${leaders} Free Peoples Leader${leaders === 1 ? '' : 's'} (no Army)`;
    return (
      <g transform={`translate(${x},${y}) scale(${s})`}>
        <title>{soloLabel + titleSuffix}</title>
        <circle cx={0} cy={0} r={8.5} fill={naz ? '#141414' : '#f4e7c0'} stroke="#fff" strokeWidth={1.2} />
        <text x={0} y={3.5} fontSize={11} fontWeight="bold" fill={naz ? '#fff' : '#222'} textAnchor="middle">{special}</text>
      </g>
    );
  }
  return (
    <g transform={`translate(${x},${y}) scale(${s})`}>
      <title>{label + titleSuffix}</title>
      {/* Whole badge is the NATION colour (report: gold Elites all looked like Isengard).
          Regulars = white number; Elites = dark number on a small cream "medal" so an
          Elite stack still reads as ITS nation, just marked as the stronger unit. */}
      <rect x={-W / 2} y={-H / 2} width={W} height={H} rx={5} fill={col} stroke="#fff" strokeWidth={1.2} />
      {both && <line x1={0} y1={-H / 2 + 2} x2={0} y2={H / 2 - 2} stroke="#fff" strokeWidth={0.8} opacity={0.6} />}
      {reg > 0 && <text x={both ? -W / 4 : 0} y={4.5} fontSize={13} fontWeight="bold" fill="#fff" textAnchor="middle">{reg}</text>}
      {elite > 0 && (
        <g>
          <rect x={(both ? W / 4 : 0) - 7} y={-7} width={14} height={14} rx={3} fill="#f0e6cf" stroke="#2a2418" strokeWidth={0.9} />
          <text x={both ? W / 4 : 0} y={4.5} fontSize={12} fontWeight="bold" fill="#2a2418" textAnchor="middle">{elite}</text>
        </g>
      )}
      {special > 0 && (
        <g>
          <circle cx={W / 2 - 1} cy={-H / 2 + 1} r={6.5} fill={nazgul > 0 ? '#141414' : '#f4e7c0'} stroke="#fff" strokeWidth={1} />
          <text x={W / 2 - 1} y={-H / 2 + 4} fontSize={9} fontWeight="bold" fill={nazgul > 0 ? '#fff' : '#222'} textAnchor="middle">{special}</text>
        </g>
      )}
    </g>
  );
}

/** The Guide's Character card, in the printed Guide box. Without the downloaded card art
 *  it is a plain card with the Guide's name and Level, so the box still reads. Hovering
 *  it shows the card in the inspector, as the old "Guide:" chip did. */
function GuideCard({ guide, onHover }: { guide: string; onHover?: (id: string | null) => void }) {
  const art = useCardArt(guide);
  const { x, y, w, h } = GUIDE_CARD;
  const d = charDef(guide);
  const [first, ...more] = charName(guide).split(' ');
  const rest = more.join(' ');
  return (
    <g data-testid="guide-card" onMouseEnter={() => onHover?.(guide)} onMouseLeave={() => onHover?.(null)} style={{ cursor: 'help' }}>
      <title>{`The Guide of the Fellowship: ${charName(guide)}`}</title>
      {art
        // Scaled to fit, never stretched: the card art is 906×1638 and the printed box
        // is squatter (player report 0b0j5f5t544u5y63).
        ? <image href={art} x={x} y={y} width={w} height={h} preserveAspectRatio="xMidYMid meet" />
        : <>
          <rect x={x} y={y} width={w} height={h} rx={8} fill="#f2e6c2" stroke="#7a5a1e" strokeWidth={2} />
          <text x={x + w / 2} y={y + 22} fontSize={11} fill="#5a4a2a" textAnchor="middle">Guide</text>
          {/* "Gandalf / the Grey", "Meriadoc / Brandybuck": the first word, then the rest. */}
          {[first, rest].filter(Boolean).map((line, i) => (
            <text key={i} x={x + w / 2} y={y + h / 2 + i * 18} fontSize={i ? 13 : 15} fontWeight="bold" fill="#2a2016" textAnchor="middle">{line}</text>
          ))}
          {d && <text x={x + w / 2} y={y + h - 16} fontSize={11} fill="#5a4a2a" textAnchor="middle">Level {d.level === 'inf' ? '∞' : d.level}</text>}
        </>}
    </g>
  );
}

/** The Mordor Track drawn on the polygon board (the art prints its own): six steps
 *  joined in order, the last the Crack of Doom, steps behind the Ring-bearers dimmed. */
function MordorSteps({ step }: { step: number | null }) {
  return (
    <g style={{ pointerEvents: 'none' }}>
      <polyline points={MORDOR_STEPS.map((p) => `${p.x},${p.y}`).join(' ')} fill="none" stroke="#7a3a2a" strokeWidth={3} opacity={0.8} />
      {MORDOR_STEPS.map((p, i) => (
        <g key={i}>
          <circle cx={p.x} cy={p.y} r={15} fill={i === 5 ? '#3a1410' : '#2a2016'} stroke={i === 5 ? '#e08a72' : '#a8452e'} strokeWidth={2}
            opacity={step !== null && i < step ? 0.55 : 0.95} />
          <text x={p.x} y={p.y + 4} fontSize={i === 5 ? 13 : 11} fontWeight="bold" textAnchor="middle" fill={i === 5 ? '#e08a72' : '#e6c06a'}>{i === 5 ? '☉' : i}</text>
        </g>
      ))}
    </g>
  );
}

function FellowshipMarker({ view, onPick, onHover, at }: {
  view: GameState; onPick?: (id: RegionId) => void; onHover?: (id: RegionId | null) => void;
  /** Where to draw it: a spot clear of the region's other tokens (tokenPlacement.ts). */
  at?: { x: number; y: number };
}) {
  const fs = view.fellowship;
  // On the Mordor Track the figure has LEFT the map and stands on the printed track:
  // the token goes on its step (player report 0h2028003x3v361w), not on the entrance.
  if (fs.mordor !== null) {
    const p = MORDOR_STEPS[Math.max(0, Math.min(5, fs.mordor))]!;
    return (
      <g style={{ pointerEvents: 'none' }}>
        <title>{`Ring-bearers on the Mordor Track — ${fs.mordor === 5 ? 'at the Crack of Doom' : `step ${fs.mordor} of 5, ${5 - fs.mordor} to the Crack of Doom`}`}</title>
        <circle cx={p.x} cy={p.y} r={13} fill="#f2e6c2" stroke="#7a5a1e" strokeWidth={2} />
        <RingGlyph cx={p.x} cy={p.y} r={7} />
        {!fs.hidden && <circle cx={p.x + 12} cy={p.y - 12} r={6} fill="#c0392b" stroke="#fff" strokeWidth={1} />}
      </g>
    );
  }
  const poly = regionPolygon(fs.location);
  if (!poly) return null;
  const anchor = at ?? clampInto(layoutTokensInPolygon(poly, 1, { tokenRadius: 9 }).anchor);
  const x = anchor.x - 12, y = anchor.y - 12;
  return (
    // A click or hover on the marker is a click or hover on its region: the marker sits
    // inside that region's polygon, over the spot a player naturally aims for.
    <g onClick={() => onPick?.(fs.location)}
      onMouseEnter={() => onHover?.(fs.location)} onMouseLeave={() => onHover?.(null)}
      style={{ cursor: onPick ? 'pointer' : 'default' }}>
      <title>The Fellowship</title>
      <circle cx={anchor.x} cy={anchor.y} r={13} fill="#f2e6c2" stroke="#7a5a1e" strokeWidth={2} />
      <RingGlyph cx={anchor.x} cy={anchor.y} r={7} />
      {!fs.hidden && <circle cx={x + 24} cy={y} r={6} fill="#c0392b" stroke="#fff" strokeWidth={1} />}
    </g>
  );
}
