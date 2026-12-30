// Online transport: a GameClientApi over the /api/* routes, for the framework's
// useGame hook (Phase 3 UI). Pure fetch — no React, no engine. The UI renders the
// redacted `view` and submits actions; it never owns rules and never drives the
// opponent. Also exposes the standard-kit messaging (chat) + realtime subscribe
// factories; the local hotseat client omits them (no remote opponent to push to).
import { createClient } from '@supabase/supabase-js';
import { submitReportViaHttp } from 'digital-boardgame-framework/client';
import type { ChatMessage } from 'digital-boardgame-framework/client';
import type { GameState, Side } from '../engine/types';
import { wotrAdapter } from '../adapter/wotrAdapter';
import type { WotrAction } from '../adapter/wotrAction';

export interface ViewResult {
  view: GameState;
  yourTurn: boolean;
  turn: number;
  gameOver: boolean;
  you: 'fp' | 'shadow';
}

/** A move-receipt timestamp: the wall-clock instant the transport accepted the
 *  move that produced log seq `seq` (server clock online; client clock local).
 *  A log entry's display time is the FIRST stamp with seq >= entry.seq. */
export interface LogTime { seq: number; at: string }

/** Whether an undo is currently available, and whether it would cross a random
 *  outcome the player has already seen ("foreknowledge"). A foreknowledge undo is
 *  allowed in local play (vs AI and hotseat) but flagged so the UI can warn + the
 *  engine can log it; `reason` explains a canUndo:false. */
export interface UndoStatus { canUndo: boolean; foreknowledge: boolean; reason?: string }

/** How this game is being played — stamped onto uploaded game logs so the
 *  AI-tuning corpus can tell vs-AI from hotseat from online PvP (until 2026-09-02
 *  every upload was indistinguishable, so human-vs-human games were invisible). */
export type GameMode = 'vs-ai' | 'hotseat' | 'online';

/** Take-backs with the opponent's agreement (docs/online-undo.md). `turn` is the number of
 *  the server's latest stored position, a cheap way to see that something changed. */
export interface OnlineUndo {
  send(body: { op: 'ask'; count: number } | { op: 'allow' | 'refuse' | 'withdraw'; to: number }): Promise<void>;
  turn(): Promise<number>;
}

export interface GameClientApi {
  /** Play mode + which side the AI holds (null/undefined when no local AI). */
  mode?: GameMode;
  /** A stable name for this game, under which the page keeps the whole log (the state
   *  holds only its newest 500 entries; src/play/fullLog.ts). */
  gameKey?: string;
  aiSide?: 'fp' | 'shadow' | null;
  fetch(): Promise<ViewResult>;
  submit(action: WotrAction): Promise<ViewResult>;
  legalActions(): Promise<WotrAction[]>;
  report(body: { message: string; category?: string; severity?: 'bug' | 'rules-question' | 'feedback'; clientBuild?: string }): Promise<{ reportId: string }>;
  /** Move-receipt times for the game log, ascending by seq. The engine is
   *  clock-free, so time lives at the transport layer (feature F). Optional —
   *  a client without it just shows an undated log. */
  logTimes?(): Promise<LogTime[]>;
  // Local-only undo (hotseat / vs AI). Absent on the online client, which has
  // `onlineUndo` instead: there the opponent has to agree. undoStatus is a synchronous read of the local
  // history; undo() reverts one action and returns the refreshed view.
  undo?(): Promise<ViewResult>;
  undoStatus?(): UndoStatus;
  // Local vs-AI only: the AI waits while the human still has a result of their own
  // action on screen (player report 184z1h4c0v086i62); the page releases it.
  aiHeld?(): boolean;
  resumeAI?(): Promise<ViewResult>;
  // Online-only (absent on the hotseat client):
  onlineUndo?: OnlineUndo;
  /** The seats the server AI plays (an online game against the AI has no one to chat with). */
  aiSeats?(): Promise<string[]>;
  listMessages?(): Promise<ChatMessage[]>;
  postMessage?(body: string): Promise<ChatMessage[]>;
  /** Realtime "a move happened" subscription (for useGame). */
  subscribeMoves?: (onChange: () => void) => () => void;
  /** Realtime "a chat message was posted" subscription (for useMessages). */
  subscribeMessages?: (onChange: () => void) => () => void;
}

// Public Supabase url + anon key, baked in at build time when present. Enables
// realtime push; absent -> the hooks fall back to polling (still correct).
const SB_URL = import.meta.env.VITE_SUPABASE_URL;
const SB_ANON = import.meta.env.VITE_SUPABASE_ANON_KEY;

/** The framework's realtime subscriber (`subscribeSupabaseRealtime`), with one change:
 *  each subscription's Supabase client gets its own auth storage key. A game holds two
 *  (moves + chat) and remounts re-subscribe, and clients sharing the default key made
 *  supabase-js print "Multiple GoTrueClient instances detected" in the console (player
 *  report obsbmrb07sbro6a9). The channel carries only a nudge to re-fetch the redacted
 *  view, never game state, and no session is kept, so the key is purely a label. */
let realtimeClients = 0;
function subscribeRealtime(url: string, anonKey: string, gameId: string, event: 'moved' | 'message') {
  return (onChange: () => void) => {
    const client = createClient(url, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false, storageKey: `wotr-realtime-${++realtimeClients}` },
    });
    const channel = client.channel(`game:${gameId}`).on('broadcast', { event }, () => onChange()).subscribe();
    return () => {
      try { channel.unsubscribe(); } catch { /* ignore */ }
      try { client.removeAllChannels(); } catch { /* ignore */ }
    };
  };
}

export function makeGameClient(
  gameId: string, token: string, getIdentityToken?: () => string | undefined,
): GameClientApi {
  const base = `/api/games/${encodeURIComponent(gameId)}`;
  const q = `?as=${encodeURIComponent(token)}`;
  // The identity rides on a move only until a move carrying it has gone through: the
  // server claims the seat for it, which is a lookup and a write before the move is
  // even applied, and repeating that on every click only added to each one's wait
  // (player report 6ytzcs3z6hcoznm0). A new identity (signing in mid-game) is sent again.
  let claimedFor: string | undefined;
  // The legal actions are worked out HERE, from the view the server just sent, instead
  // of a second request after every move and every refresh — the same function the
  // server runs, on the seat's own view, which gives the same list
  // (scripts/probe-view-legal-equivalence.mjs). One round trip fewer per click (player
  // report 6ytzcs3z6hcoznm0); the server still validates every move, and if the local
  // answer ever fails the request is made as before.
  let last: { view: GameState; you: Side } | null = null;
  const remember = <T,>(r: T): T => {
    const v = r as { view?: GameState; you?: unknown };
    if (v && v.view && (v.you === 'fp' || v.you === 'shadow')) last = { view: v.view, you: v.you };
    return r;
  };
  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}${q}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).then((r) => r.json());

  const realtime = SB_URL && SB_ANON
    ? (event: 'moved' | 'message') => subscribeRealtime(SB_URL, SB_ANON, gameId, event)
    : null;

  return {
    mode: 'online', // an online seat may face a server-driven AI; the log's `you` + winner still say who played
    gameKey: `online:${gameId}`,
    fetch: () => fetch(`${base}${q}`).then((r) => r.json()).then(remember),
    submit: async (action) => {
      const id = getIdentityToken?.();
      const r = await post('/submit', { action, identityToken: id && id !== claimedFor ? id : undefined });
      if (id && r && !(r as { error?: unknown }).error) claimedFor = id;
      return remember(r);
    },
    legalActions: () => {
      if (last) {
        try { return Promise.resolve(wotrAdapter.legalActions(last.view, last.you)); } catch { /* ask the server */ }
      }
      return fetch(`${base}/legal${q}`).then((r) => r.json()).then((r) => r.legalActions ?? r);
    },
    // Never-silent: resolves only on a server-confirmed reportId; rejects on network
    // error / non-OK status / unparseable body / missing id (framework helper).
    report: (body) => submitReportViaHttp(`${base}/report${q}`, body),
    onlineUndo: {
      send: async (body) => {
        const r = await post('/undo', body) as { error?: string };
        if (r?.error) throw new Error(r.error === 'conflict' ? 'The game moved on in the meantime. Please look again.' : r.error);
      },
      turn: () => fetch(`${base}/undo${q}`).then((r) => r.json()).then((r) => Number(r?.turn) || 0),
    },
    logTimes: () => fetch(`${base}/log-times${q}`).then((r) => r.json()).then((r) => r.times ?? []),
    aiSeats: () => fetch(`${base}/seats${q}`).then((r) => r.json()).then((r) => (Array.isArray(r?.ai) ? r.ai : [])),
    listMessages: () => fetch(`${base}/chat${q}`).then((r) => r.json()),
    postMessage: (body: string) => post('/chat', { message: body }),
    subscribeMoves: realtime ? realtime('moved') : undefined,
    subscribeMessages: realtime ? realtime('message') : undefined,
  };
}

/** Attach the player's hub identity to their seat (ranked). Best-effort. */
export async function claimSeat(gameId: string, token: string, identityToken: string): Promise<void> {
  try {
    await fetch(`/api/games/${encodeURIComponent(gameId)}/claim?as=${encodeURIComponent(token)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identityToken }),
    });
  } catch { /* ranked attribution is optional */ }
}

/** Create a new online game; returns the gameId and both seats' invite URLs.
 *  Pass `ai` to seat the server-driven leaderboard AI on a side, e.g.
 *  `{ shadow: 'standard' }` for a human Free Peoples vs the AI Shadow. */
export async function createOnlineGame(
  opts: { ai?: Partial<Record<'fp' | 'shadow', string>>; /** Take-backs, if the opponent agrees. */ undo?: boolean } = {},
): Promise<{ gameId: string; invites: Record<'fp' | 'shadow', string> }> {
  return fetch('/api/games', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...(opts.ai ? { ai: opts.ai } : {}), ...(opts.undo ? { undo: true } : {}) }),
  }).then((r) => r.json());
}

/** Parse a seat invite from the URL: either query form (?g=<gameId>&t=<token>) or
 *  the server's canonical path form (/play/<gameId>?as=<token>). The path form is
 *  what invites and the ranked vs-AI buttons actually use — parsing only the query
 *  sent players back to the lobby ("clicked Play and nothing happened"). */
export function readOnlineInvite(
  search = window.location.search, pathname = window.location.pathname,
): { gameId: string; token: string } | null {
  const p = new URLSearchParams(search);
  const token = p.get('t') ?? p.get('as');
  const gameId = p.get('g') ?? /^\/play\/([^/?#]+)/.exec(pathname)?.[1] ?? null;
  return gameId && token ? { gameId, token } : null;
}
