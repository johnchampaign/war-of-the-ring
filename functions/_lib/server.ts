// Per-request GameServer factory for the Cloudflare Pages Functions. Imports the
// framework server via the Workers-safe BARREL ('digital-boardgame-framework/
// server' — it exports SupabaseStore but NOT FsStore/node:fs; FsStore lives in
// '…/server/node'). The Supabase client + GameServer are cached at module scope
// across requests (warm isolates). The static game catalog (assets/*.json) is the
// engine's own module-scoped import — never in the snapshot.
import {
  GameServer, SupabaseStore, NoopNotifier, ResendNotifier,
  SupabaseBroadcaster, NoopBroadcaster, verifyIdentityToken, type Jwks,
} from 'digital-boardgame-framework/server';
import { jsonCodec } from 'digital-boardgame-framework';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { wotrAdapter } from '../../src/adapter/wotrAdapter';
import { wotrControllers } from '../../src/ai/wotrControllers';
import type { GameState } from '../../src/engine/types';
import type { WotrAction } from '../../src/adapter/wotrAction';
import { forfeitIdle, type ForfeitOpts, type ForfeitResult } from './forfeit';
export { FORFEIT_IDLE_DAYS } from './forfeit';

export interface Env {
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  RESEND_API_KEY?: string;
  RESEND_FROM?: string;
  PUBLIC_BASE_URL?: string;
  CRON_SECRET?: string;
  /** Shared secret matching the hub's RATINGS_INGEST_KEY (enables ranked play). */
  RATINGS_INGEST_KEY?: string;
}

const HUB = 'https://games-hub-5vo.pages.dev';
let _jwks: Jwks | undefined;
let _jwksAt = 0;
async function getJwks(): Promise<Jwks> {
  if (!_jwks || Date.now() - _jwksAt > 3_600_000) {
    _jwks = (await (await fetch(`${HUB}/id/jwks`)).json()) as Jwks;
    _jwksAt = Date.now();
  }
  return _jwks;
}

type WotrServer = GameServer<GameState, WotrAction, 'fp' | 'shadow'>;

let cachedSupabase: SupabaseClient | null = null;
let cachedKey = '';

function supabase(env: Env): SupabaseClient {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error('SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not configured');
  }
  const key = env.SUPABASE_URL + '|' + env.SUPABASE_SERVICE_ROLE_KEY;
  if (!cachedSupabase || cachedKey !== key) {
    cachedSupabase = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
    cachedKey = key;
  }
  return cachedSupabase;
}

/** Bare Supabase store — for direct report writes (e.g. game-log uploads) that
 *  aren't tied to a server-side game. */
export function makeStore(env: Env): SupabaseStore {
  return new SupabaseStore(supabase(env));
}

const baseUrl = (env: Env) => env.PUBLIC_BASE_URL ?? 'https://war-of-the-ring.pages.dev';
const gameUrlFor = (env: Env) => (gameId: string, token: string) =>
  `${baseUrl(env)}/play/${gameId}?as=${token}`;

/** Request-path server: broadcasts a "moved" / "message" signal after each move
 *  or chat post so the waiting opponent's client refreshes instantly (signal
 *  only — never state). Reminder emails are NOT sent here (NoopNotifier); that's
 *  the cron's job, to avoid emailing on every request. */
export function makeServer(env: Env): WotrServer {
  return new GameServer<GameState, WotrAction, 'fp' | 'shadow'>({
    snapshotHistory: 20,   // cap per-game snapshot history (framework >=0.32)
    adapter: wotrAdapter,
    codec: jsonCodec<GameState>(),
    store: new SupabaseStore(supabase(env)),
    aiControllers: wotrControllers, // server-driven AI seats (rated)
    // maxSteps, not perSeat: the two sides hand off every ~2 actions (dice, combat,
    // Hunt), so perSeat would split an AI-vs-AI game at each hand-off. 16 actions
    // is ~45 ms of AI work (~2.7 ms/action in node); a vs-human AI run rarely exceeds it.
    aiSlice: { maxSteps: 16 },
    playBeacon: { appId: 'war-of-the-ring' }, // best-effort 'online' play beacon on createGame
    notifier: new NoopNotifier(),
    broadcaster: new SupabaseBroadcaster({
      supabaseUrl: env.SUPABASE_URL,
      serviceKey: env.SUPABASE_SERVICE_ROLE_KEY,
    }),
    gameUrl: gameUrlFor(env),
    // Ranked play: verify hub identity tokens (claimSeat) + auto-report results.
    verifyIdentity: async (t) => verifyIdentityToken(t, await getJwks()),
    ...(env.RATINGS_INGEST_KEY
      ? { ratings: { game: 'war-of-the-ring', ingestKey: env.RATINGS_INGEST_KEY } }
      : {}),
  });
}

/** Cron-path server for sweepTurnReminders: uses the real ResendNotifier (when
 *  RESEND_API_KEY is set) so the player on the clock gets an "it's your move"
 *  email even with no client open. No broadcaster — the sweep makes no moves. */
export function makeCronServer(env: Env): WotrServer {
  const notifier = env.RESEND_API_KEY
    ? new ResendNotifier({
        apiKey: env.RESEND_API_KEY,
        from: env.RESEND_FROM ?? 'War of the Ring <noreply@war-of-the-ring.pages.dev>',
        subject: ({ turn }) => `War of the Ring — it's your move (turn ${turn})`,
      })
    : new NoopNotifier();
  return new GameServer<GameState, WotrAction, 'fp' | 'shadow'>({
    adapter: wotrAdapter,
    codec: jsonCodec<GameState>(),
    store: new SupabaseStore(supabase(env)),
    playBeacon: { appId: 'war-of-the-ring' }, // best-effort 'online' play beacon on createGame
    notifier,
    broadcaster: new NoopBroadcaster(),
    gameUrl: gameUrlFor(env),
  });
}

// ————— Move-receipt timestamps (feature F, 2026-08-15) —————————————————————
// The engine is clock-free by design (no Date.now in src/engine), so the log
// has ORDER but no TIME. These helpers hang wall-clock receipt times off the
// framework log's `seq` at the transport layer: one dbf_log_times row per
// applied move, stamped when the server accepts it. A log entry's display time
// is the FIRST stamp with log_seq >= entry.seq (stamps are monotonic in seq).

/** Best-effort: record that the move producing log seq `logSeq` arrived now.
 *  Duplicate seq (e.g. a re-fetch race) is ignored; a clock must never block or
 *  fail a move, so errors are swallowed. */
export async function stampLogTime(env: Env, gameId: string, logSeq: number, seat: string): Promise<void> {
  try {
    await supabase(env).from('dbf_log_times').upsert(
      { game_id: gameId, log_seq: logSeq, seat: seat || null },
      { onConflict: 'game_id,log_seq', ignoreDuplicates: true },
    );
  } catch { /* best-effort */ }
}

/** After a take-back the log is shorter, and new entries reuse the numbers of the ones
 *  taken back: drop those receipt times, then stamp the restored log's last line. */
export async function rewindLogTimes(env: Env, gameId: string, logSeq: number, seat: string): Promise<void> {
  try { await supabase(env).from('dbf_log_times').delete().eq('game_id', gameId).gte('log_seq', logSeq); } catch { /* best-effort */ }
  await stampLogTime(env, gameId, logSeq, seat);
}

/** All receipt times for a game, ascending by seq. Non-PII transport metadata
 *  (a wall-clock instant + which seat moved — the same information the
 *  opponent's "moved" broadcast already carries), so it's a public read under
 *  the trust-tier split. */
export async function fetchLogTimes(env: Env, gameId: string): Promise<{ seq: number; at: string; seat: string | null }[]> {
  const { data } = await supabase(env).from('dbf_log_times')
    .select('log_seq, seat, created_at')
    .eq('game_id', gameId)
    .order('log_seq', { ascending: true })
    .limit(10000);
  return (data ?? []).map((r: { log_seq: number; seat: string | null; created_at: string }) =>
    ({ seq: r.log_seq, at: r.created_at, seat: r.seat }));
}

/** Trim every RESOLVED game to its final snapshot (dbf_prune_resolved_snapshots,
 *  supabase/schema.sql). Returns rows removed, or null if the function is
 *  missing / the call failed — best-effort housekeeping, never throws. */
export async function pruneResolvedSnapshots(env: Env): Promise<{ count: number | null; error?: string }> {
  try {
    const { data, error } = await supabase(env).rpc('dbf_prune_resolved_snapshots');
    if (error) return { count: null, error: `${error.message}${error.code ? ` [${error.code}]` : ''}` };
    return { count: typeof data === 'number' ? data : null };
  } catch (e) { return { count: null, error: (e as Error).message }; }
}

/** Non-PII backend stats for monitoring: row counts only (HEAD requests, no
 *  rows transferred). Public read per the trust-tier rule — nothing here
 *  identifies a player. This is what a daily routine watches so growth on the
 *  shared project is noticed in a day, not when the quota alert fires. */
export async function backendStats(env: Env): Promise<Record<string, number | null>> {
  const sb = supabase(env);
  const count = async (table: string, f?: (q: any) => any): Promise<number | null> => {
    try {
      let q: any = sb.from(table).select('*', { count: 'exact', head: true });
      if (f) q = f(q);
      const { count: c, error } = await q;
      return error ? null : (c ?? null);
    } catch { return null; }
  };
  const [snapshots, games, activeGames, resolvedGames, reports, unresolvedReports, messages] = await Promise.all([
    count('dbf_snapshots'),
    count('dbf_games'),
    count('dbf_games', (q) => q.eq('resolved', false)),
    count('dbf_games', (q) => q.eq('resolved', true)),
    count('dbf_reports'),
    count('dbf_reports', (q) => q.is('resolution', null)),
    count('dbf_messages'),
  ]);
  return { snapshots, games, activeGames, resolvedGames, reports, unresolvedReports, messages };
}

/** Age out game-log uploads: auto-resolve every UNRESOLVED report whose category
 *  ends in `-gamelog` and is older than `days`, across the shared table (this
 *  game's `wotr-gamelog`, Axis & Allies' `axis-allies-gamelog`, …). These are
 *  end-of-game move logs, not bugs — nobody triages them, so nothing ever
 *  resolved them and they were ~90% of an ever-growing "unresolved" count
 *  (770 of 854 on 2026-09-17). Only `resolution` is set; the row and its log
 *  stay, so the AI-tuning data is untouched. One UPDATE; TOASTed columns are
 *  not rewritten. Best-effort: returns the error rather than throwing. */
export async function ageOutGamelogs(env: Env, days = 30): Promise<{ count: number | null; error?: string }> {
  try {
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
    const { data, error } = await supabase(env).from('dbf_reports')
      .update({ resolution: { at: new Date().toISOString(), note: `Auto-resolved: game-log upload older than ${days} days (kept for AI tuning; not a bug report).` } })
      .is('resolution', null).like('category', '%-gamelog').lt('created_at', cutoff)
      .select('report_id');
    if (error) return { count: null, error: `${error.message}${error.code ? ` [${error.code}]` : ''}` };
    return { count: (data ?? []).length };
  } catch (e) { return { count: null, error: (e as Error).message }; }
}

/** The heavy body columns for a FEW specific reports. The listing route takes a
 *  light listing first (no blobs), picks a bounded page, and only then fetches
 *  bodies for that page — an unbounded bodies listing measured 41.7 MB / 14.8 s
 *  on the shared backend, i.e. at the store's 15 s deadline. (Framework 0.49 adds
 *  ReportFilter.reportIds/limit for this; swap over once it is installed.) */
export async function fetchReportBodies(env: Env, ids: string[]): Promise<Map<string, { clientLog: unknown; reporterView: string }>> {
  const out = new Map<string, { clientLog: unknown; reporterView: string }>();
  if (!ids.length) return out;
  const { data, error } = await supabase(env).from('dbf_reports')
    .select('report_id, client_log, reporter_view').in('report_id', ids);
  if (error) throw new Error(error.message);
  for (const r of data ?? []) out.set(r.report_id as string, { clientLog: r.client_log ?? [], reporterView: (r.reporter_view as string) ?? '' });
  return out;
}

/** Row count of dbf_snapshots (HEAD request; no rows transferred). */
export async function countSnapshots(env: Env): Promise<number | null> {
  try {
    const { count, error } = await supabase(env).from('dbf_snapshots').select('*', { count: 'exact', head: true });
    return error ? null : (count ?? null);
  } catch { return null; }
}

// ————— Abandoned ranked games: see ./forfeit.ts ————————————————————————————————
/** The daily forfeit pass against the live store, through the request-path server (so
 *  a forfeit is rated like any other ending). */
export function forfeitIdleRankedGames(env: Env, opts: ForfeitOpts = {}): Promise<ForfeitResult> {
  return forfeitIdle(makeServer(env), makeStore(env), opts);
}
