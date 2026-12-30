// Take-backs in an online game that was created with them on (docs/online-undo.md): ask
// for one, answer one, or see why there is nothing to take back. What may be undone is
// decided by the server (src/adapter/undo.ts); this only shows it.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { GameState, Side, UndoOffer } from '../engine/types';
import type { WotrAction } from '../adapter/wotrAction';
import type { OnlineUndo } from '../online/gameClient';
import { sideName } from '../engine/log';
import { EVENT_BY_ID } from '../engine/data';
import { describeAction } from './actionText';

const WHY_NOT: Record<NonNullable<UndoOffer['blocked']>, string> = {
  dice: 'Your last step rolled dice or drew a Hunt tile, so it can’t be taken back.',
  cards: 'You drew or looked at cards in your last step, so it can’t be taken back.',
  shown: 'Your last step showed something that was hidden, so it can’t be taken back.',
  over: 'The game is over.',
  opponent: 'Nothing to take back: your opponent has acted since your last step.',
  refused: 'That request was turned down or withdrawn. You can ask again after another step.',
  none: 'You have no steps to take back yet.',
};

/** A step in words. `hidden` stands for a card the reader may not know. */
export function stepText(raw: unknown): string {
  const a = raw as WotrAction;
  if (a.kind === 'playCombatCard') return a.cardId === 'hidden' ? 'A Combat card, face down' : a.cardId ? `Combat card: ${describeAction(a)}` : 'No Combat card';
  if (a.kind === 'discardCard' && a.card === 'hidden') return 'Discard an Event card';
  if (a.kind === 'forceDiscardCard' && (a.discardStrategy === 'hidden' || a.discardCharacter === 'hidden')) return `Remove ${EVENT_BY_ID[a.cardId]?.name ?? 'a card'} from the table`;
  if (a.kind === 'eventTarget') {
    const card = EVENT_BY_ID[a.card]?.name ?? 'Event card';
    return a.done ? `Finish ${card} (“Done”)` : `${card}: ${describeAction(a)}`;
  }
  return describeAction(a);
}

const POLL_MS = 15_000;

export function UndoPanel({ view, you, yourTurn, turn, api, refresh }: {
  view: GameState; you: Side; yourTurn: boolean; turn: number; api: OnlineUndo; refresh: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const oppName = sideName(you === 'fp' ? 'shadow' : 'fp');
  const req = view.undoRequest;

  // The page doesn't refresh by itself while it is your turn (nothing used to change until
  // you acted), so a request from the opponent, or their answer to yours, would go unseen.
  const now = useRef({ turn, refresh }); now.current = { turn, refresh };
  useEffect(() => {
    if (!yourTurn) return;
    const t = setInterval(() => {
      if (document.hidden) return;
      const at = now.current.turn;
      api.turn().then((n) => { if (n > at && now.current.turn === at) void now.current.refresh(); }).catch(() => { /* next time */ });
    }, POLL_MS);
    return () => clearInterval(t);
  }, [yourTurn, api]);

  // Say how your own request ended; the board alone doesn't.
  const mine = useRef<{ count: number } | null>(null);
  const withdrew = useRef(false);
  useEffect(() => {
    if (req) { mine.current = req.by === you ? { count: view.undoCount ?? 0 } : null; return; }
    const was = mine.current;
    mine.current = null;
    if (!was) return;
    if ((view.undoCount ?? 0) > was.count) setNote(`${oppName} agreed. The game is back to before that step.`);
    else if (withdrew.current) setNote(null);
    else if (view.undoOffer?.blocked === 'refused') setNote(`${oppName} turned down your undo request.`);
    else if (view.undoOffer?.blocked === 'opponent') setNote(`${oppName} played on, so your undo request was dropped.`);
    withdrew.current = false;
  }, [view, req, you, oppName]);

  const send = useCallback(async (body: Parameters<OnlineUndo['send']>[0]) => {
    setBusy(true); setNote(null);
    withdrew.current = body.op === 'withdraw';
    try { await api.send(body); setOpen(false); }
    catch (e) { withdrew.current = false; setNote((e as Error).message); }
    finally { await refresh().catch(() => {}); setBusy(false); }
  }, [api, refresh]);

  const offer = view.undoOffer;
  return (
    <>
      {offer && (
        <button onClick={() => { setNote(null); setOpen((v) => !v); }} aria-expanded={open}
          title={offer.steps.length ? `Ask ${oppName} to let you take back your last step` : WHY_NOT[offer.blocked ?? 'none']}
          style={{ padding: '3px 10px', fontSize: 12, fontWeight: 600, borderRadius: 10, whiteSpace: 'nowrap', cursor: 'pointer',
            background: offer.steps.length ? '#2c3a2c' : '#231f18', color: offer.steps.length ? '#cfe6c0' : '#998', border: `1px solid ${offer.steps.length ? '#3a5a3a' : '#3a342a'}` }}>
          ↶ Undo…
        </button>
      )}
      {req && (
        <div role="status" style={{ ...box, borderColor: '#c9a24a', background: '#2a2416' }}>
          <div style={head}>
            {req.by === you ? `Waiting for ${oppName} to answer your undo request`
              : `${oppName} ${oppName === 'Shadow' ? 'asks' : 'ask'} to take back ${req.steps.length === 1 ? 'a step' : `${req.steps.length} steps`}`}
          </div>
          <ul style={{ margin: '0 0 8px', paddingLeft: 20, fontSize: 13 }}>{req.steps.map((s, i) => <li key={i}>{stepText(s)}</li>)}</ul>
          <div style={small}>
            {req.by === you ? 'If either of you plays on instead, the request is dropped.'
              : 'No dice were rolled, no cards were drawn and nothing hidden was shown. If you play on instead, that counts as a no.'}
          </div>
          <div style={row}>
            {req.by === you
              ? <button style={btn} disabled={busy} onClick={() => void send({ op: 'withdraw', to: req.to })}>Withdraw the request</button>
              : <>
                <button style={{ ...btn, background: '#2c3a2c', color: '#cfe6c0', borderColor: '#3a5a3a' }} disabled={busy} onClick={() => void send({ op: 'allow', to: req.to })}>Allow the undo</button>
                <button style={btn} disabled={busy} onClick={() => void send({ op: 'refuse', to: req.to })}>Refuse</button>
              </>}
          </div>
        </div>
      )}
      {!req && note && (
        <div role="status" style={box}>
          <div style={{ fontSize: 13, marginBottom: 10 }}>{note}</div>
          <div style={row}><button style={btn} onClick={() => setNote(null)}>OK</button></div>
        </div>
      )}
      {!req && !note && open && offer && (
        <div style={box}>
          {offer.steps.length === 0 ? <div style={{ fontSize: 13, marginBottom: 10 }}>{WHY_NOT[offer.blocked ?? 'none']}</div> : <>
            <div style={head}>Take back to before…</div>
            <div style={small}>{oppName} {oppName === 'Shadow' ? 'has' : 'have'} to agree. Everything you did after the step you pick is taken back too.</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 10 }}>
              {offer.steps.map((s, i) => (
                <button key={i} disabled={busy} style={{ ...btn, textAlign: 'left' }} onClick={() => void send({ op: 'ask', count: i + 1 })}>
                  {stepText(s)}{i > 0 ? ` (${i + 1} steps back)` : ''}
                </button>
              ))}
            </div>
          </>}
          <div style={row}><button style={btn} onClick={() => setOpen(false)}>Close</button></div>
        </div>
      )}
    </>
  );
}

// Above the battle window and every pop-up: they cover the page, and the opponent's
// request would never be seen under them.
const box: React.CSSProperties = {
  position: 'fixed', top: 12, left: '50%', transform: 'translateX(-50%)', zIndex: 95, width: 'min(460px, calc(100vw - 16px))', boxSizing: 'border-box',
  maxHeight: '70vh', overflowY: 'auto', whiteSpace: 'normal', textAlign: 'left', fontFamily: 'system-ui', color: '#e9e1cc', background: '#1c1710',
  border: '1px solid #5a4a2a', borderRadius: 10, padding: 14, boxShadow: '0 8px 40px #000',
};
const head: React.CSSProperties = { fontSize: 15, fontWeight: 700, color: '#ffe08a', marginBottom: 6 };
const small: React.CSSProperties = { fontSize: 13, color: '#cb9', lineHeight: 1.4, marginBottom: 10 };
const row: React.CSSProperties = { display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' };
const btn: React.CSSProperties = { padding: '6px 14px', fontSize: 13, background: '#33302a', color: '#e9e1cc', border: '1px solid #5a4a2a', borderRadius: 6, cursor: 'pointer' };
