// Cloudflare Pages Function: the /api/* lobby for online async play. Routes map
// onto the framework GameServer (see _lib/server.ts). Token auth via ?as=TOKEN.
// Mirrors the integration-guide route table.
import { makeServer, makeStore, stampLogTime, rewindLogTimes, fetchLogTimes, type Env, backendStats, fetchReportBodies } from '../_lib/server';
import { parseUndoBody, undoMove } from '../_lib/undo';
import { ConflictError, type BugReportRow } from 'digital-boardgame-framework/server';
import { createGame } from '../../src/engine/setup';
import { startGame } from '../../src/adapter/wotrAdapter';

// Game-log uploads come from any origin (incl. the dev client on localhost), so
// that one public endpoint is CORS-open. It writes non-PII AI-tuning data only.
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' };
/** A local report's text is capped, but the machine markers the client appends at the END
 *  (`<!-- reporter:… -->`, `<!-- settings:… -->`) must survive the cut: at a flat 2000
 *  characters a report with pasted HTML lost the player's own words AND the reporter id,
 *  so the reply never reached their popup (reports 54034m71001h320x, 4c5e6k0n373s0a05,
 *  3f5j4h20071i6y3x). The text keeps the first REPORT_TEXT_MAX characters. */
const REPORT_TEXT_MAX = 8000;
function capReportMessage(raw: string): string {
  const markers = raw.match(/\n*<!-- [a-z]+:[^>]*-->/g) ?? [];
  const text = raw.replace(/\n*<!-- [a-z]+:[^>]*-->/g, '');
  const cut = text.length > REPORT_TEXT_MAX ? `${text.slice(0, REPORT_TEXT_MAX)}\n[… cut at ${REPORT_TEXT_MAX} characters]` : text;
  return cut + markers.join('');
}

const json = (data: unknown, status = 200, extra: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...extra } });
const randomId = (): string => {
  const a = new Uint8Array(10);
  crypto.getRandomValues(a); // Web Crypto is global in Workers and Node 19+; the old require() fallback was dead code
  return Array.from(a, (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 16);
};

interface Ctx { request: Request; env: Env; params: { path?: string[] }; waitUntil?: (p: Promise<unknown>) => void; }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const onRequest = async (context: Ctx): Promise<Response> => {
  const { request, env } = context;
  const url = new URL(request.url);
  const seg = (context.params.path ?? []); // segments after /api/
  const token = url.searchParams.get('as') ?? '';
  const method = request.method;

  try {
    const server = makeServer(env);

    // POST /api/games — create a game, return { gameId, invites:{fp,shadow} }
    if (seg.length === 1 && seg[0] === 'games' && method === 'POST') {
      const body = await safeJson(request);
      const seed = randomSeed();
      const initialState = startGame(createGame({ seed }));
      // Optional AI seat(s): body.ai maps a side -> difficulty key (e.g.
      // { shadow: 'standard' }). Only known sides + difficulties are honoured;
      // the server drives those seats and auto-rates them as ai:war-of-the-ring:<key>.
      const ai = sanitizeAi(body?.ai);
      // Take-backs need an opponent who can agree to them (docs/online-undo.md).
      if (body?.undo === true && !ai) initialState.undoRule = 'ask';
      const result = await server.createGame({
        initialState,
        players: ['fp', 'shadow'],
        emails: body?.emails,
        ...(ai ? { ai } : {}),
      });
      return json(result, 201);
    }

    // POST /api/gamelog — PUBLIC: a FINISHED game's log, uploaded to improve the AI
    // (the Axis & Allies / Tyrants pattern). Non-PII tuning data; CORS-open so the
    // dev client (different origin) can post too. Stored as a 'wotr-gamelog' report.
    if (seg.length === 1 && seg[0] === 'gamelog') {
      if (method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
      if (method === 'POST') {
        const body = await safeJson(request);
        const id = randomId();
        await makeStore(env).putReport({
          reportId: id,
          gameId: String(body?.gameId ?? 'local').slice(0, 64),
          reporterSide: String(body?.you ?? '?').slice(0, 16),
          turnNumber: Number(body?.turns) || 0,
          serverSnapshot: '',
          reporterView: '',
          clientLog: Array.isArray(body?.log) ? body.log.slice(-3000) : [],
          message: String(body?.message ?? 'GAME COMPLETE — uploaded for AI tuning').slice(0, 600),
          severity: 'feedback',
          category: 'wotr-gamelog',
          clientBuild: typeof body?.clientBuild === 'string' ? body.clientBuild : undefined,
          createdAt: new Date().toISOString(),
        });
        return json({ ok: true, reportId: id }, 200, CORS);
      }
    }

    // POST /api/report — PUBLIC: a bug / rules-question / feedback report from LOCAL
    // play (hotseat / vs AI), which has no server-side game to attach to. CORS-open
    // like gamelog so the dev client can post too. Stored as a normal 'wotr' report
    // so it lands in the triage queue alongside online reports.
    if (seg.length === 1 && seg[0] === 'report') {
      if (method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
      if (method === 'POST') {
        const body = await safeJson(request);
        const id = randomId();
        const sev = String(body?.severity ?? 'bug');
        await makeStore(env).putReport({
          reportId: id,
          gameId: 'local',
          reporterSide: String(body?.you ?? '?').slice(0, 16),
          turnNumber: Number(body?.turn) || 0,
          serverSnapshot: '',
          // The reporter's redacted view + legalActions at report time (JSON string),
          // so "option X isn't offered" reports are diagnosable without a repro.
          reporterView: typeof body?.snapshot === 'string' ? body.snapshot.slice(0, 200000) : '',
          clientLog: Array.isArray(body?.log) ? body.log.slice(-3000) : [], // local game log, for triage
          message: capReportMessage(String(body?.message ?? '')),
          severity: ['bug', 'rules-question', 'feedback'].includes(sev) ? sev : 'bug',
          category: 'wotr',
          clientBuild: typeof body?.clientBuild === 'string' ? body.clientBuild : undefined,
          createdAt: new Date().toISOString(),
        });
        return json({ ok: true, reportId: id }, 200, CORS);
      }
    }

    // Report triage — PUBLIC, per the agent-collaboration trust-tier split:
    //  • read returns a PII-stripped SUMMARY only (no server snapshot, reporter
    //    view, client log, or user-agent — those can carry the reporter's hidden
    //    info, e.g. the Fellowship position, so they stay token-gated).
    //  • resolve is a routine, reversible triage write (attach a note). The cost
    //    of a wrong write is "we re-open a report", so it needs no token.
    // GET /api/reports[?unresolved=1][&severity=..][&category=..]
    // GET /api/admin/stats — PUBLIC read, non-PII: row counts for the shared
    // backend (snapshots, games, reports). Watched by the daily triage routine;
    // see CLAUDE.md trust tiers. Never returns rows, tokens, or emails.
    if (seg.length === 2 && seg[0] === 'admin' && seg[1] === 'stats' && method === 'GET') {
      const stats = await backendStats(env);
      return json({ ok: true, at: new Date().toISOString(), ...stats });
    }
    if (seg.length === 1 && seg[0] === 'reports' && method === 'GET') {
      const u = url.searchParams.get('unresolved');
      // Default to this game's reports only — the Supabase project is shared with
      // other games. Pass ?category= (e.g. an empty value via ?category=*) to widen.
      const cat = url.searchParams.get('category');
      // ?full=1 additionally includes the move log — but ONLY for 'wotr-gamelog'
      // entries (a finished game's public moves; safe to expose). Never for bug
      // reports, whose client log can carry the reporter's hidden game state.
      const full = url.searchParams.get('full') === '1';
      // ALWAYS a light listing first (no blobs). `resolution` ({at, note}) is in
      // it, so counting/ageing reports never needs ?full=1.
      let rows = await server.listReports({
        unresolved: u === '1' || u === 'true' ? true : undefined,
        severity: url.searchParams.get('severity') ?? undefined,
        category: cat === null ? 'wotr' : cat === '*' ? undefined : cat,
        since: url.searchParams.get('since') ?? undefined,
        bodies: false,
      });
      const total = rows.length;
      // ?order=asc → oldest first (work a backlog in order). ?limit=N pages it.
      // With ?full=1 a limit is ENFORCED (default 40, max 100): bodies are
      // ~70 KB each and an unbounded full listing was 41.7 MB / 14.8 s.
      if (url.searchParams.get('order') === 'asc') rows = [...rows].reverse();
      const asked = parseInt(url.searchParams.get('limit') ?? '', 10);
      const limit = full ? Math.min(Number.isFinite(asked) && asked > 0 ? asked : 40, 100)
                         : (Number.isFinite(asked) && asked > 0 ? asked : 0);
      if (limit) rows = rows.slice(0, limit);
      if (full) {
        const bodies = await fetchReportBodies(env, rows.map((r) => r.reportId));
        rows = rows.map((r) => { const b = bodies.get(r.reportId); return b ? { ...r, clientLog: b.clientLog as typeof r.clientLog, reporterView: b.reporterView } : r; });
      }
      // Online reports from games against the AI carry the reporter's own redacted view
      // too: with no human opponent there is no one its hidden information could help
      // (John, 2026-10-24; player report 2c532l5k5q6i702l — "dozens of reports … from
      // online games, assuming the game state would be available"). Human-vs-human
      // games keep it withheld.
      const vsAi = new Set<string>();
      if (full) {
        const store = makeStore(env);
        const online = [...new Set(rows.filter((r) => r.category === 'wotr' && r.gameId && r.gameId !== 'local' && r.reporterView).map((r) => r.gameId as string))];
        await Promise.all(online.map(async (g) => {
          try {
            const meta = await store.getGameMeta(g);
            if (meta && Object.values(meta.identities ?? {}).some((id) => String(id).startsWith('ai:'))) vsAi.add(g);
          } catch { /* no meta: leave it withheld */ }
        }));
      }
      return json({ reports: rows.map((r) => summarizeReport(r, full, vsAi.has(r.gameId ?? ''))), total, truncated: rows.length < total });
    }
    // POST /api/reports/:id/resolve  { note }
    if (seg.length === 3 && seg[0] === 'reports' && seg[2] === 'resolve' && method === 'POST') {
      const body = await safeJson(request);
      // Replies to players can run long; the cap only guards against abuse (report 3f5e3a1o4p1l173y).
      await server.resolveReport(seg[1]!, String(body?.note ?? body?.resolution ?? '').slice(0, 10000));
      return json({ ok: true });
    }
    // GET /api/my-responses?reporterId=<id> — PUBLIC: a reporter polls for the
    // resolution notes on the reports THEY filed (tied by the <!-- reporter:ID -->
    // marker the client embeds in each message). Returns only RESOLVED reports —
    // the note + their original text, marker stripped — and no PII (never the
    // server snapshot, reporter view, or client log, which can carry hidden state).
    if (seg.length === 1 && seg[0] === 'my-responses' && method === 'GET') {
      const rid = (url.searchParams.get('reporterId') ?? '').trim();
      if (!/^[a-zA-Z0-9-]{4,64}$/.test(rid)) return json({ ok: false, error: 'bad-reporterId' }, 400, CORS);
      const marker = `<!-- reporter:${rid} -->`;
      const reports = await server.listReports({ category: 'wotr', bodies: false });
      const responses = reports
        .filter((r) => r.resolution && typeof r.message === 'string' && r.message.includes(marker))
        .map((r) => ({
          reportId: r.reportId,
          // The full report as filed (submit caps it — capReportMessage), minus the machine
          // markers the client appends (reporter id, ⚙ settings) — they leaked into the popup
          // (report 1c6i6c324x083b5w).
          message: r.message.replace(/\n*<!-- [a-z]+:[^>]*-->/g, '').trim().slice(0, REPORT_TEXT_MAX),
          response: (r.resolution!.note ?? '').trim(),
          at: r.resolution!.at,
        }))
        .filter((r) => r.response.length > 0);
      return json({ ok: true, responses }, 200, CORS);
    }

    // /api/games/:id[...]
    if (seg.length >= 2 && seg[0] === 'games') {
      const gameId = seg[1]!;
      const sub = seg[2];

      if (sub === undefined && method === 'GET') return json(await server.fetch(gameId, token));
      if (sub === 'legal' && method === 'GET') return json({ legalActions: await server.legalActions(gameId, token) });
      if (sub === 'submit' && method === 'POST') {
        const body = await safeJson(request);
        // Ranked: attribute this seat from the move's identity (idempotent,
        // race-free — turns are sequential). Best-effort; never blocks the move.
        if (typeof body?.identityToken === 'string' && body.identityToken) {
          try { await server.claimSeat(gameId, token, body.identityToken); } catch { /* optional */ }
        }
        const result = await server.submit(gameId, token, body?.action);
        // Stamp the move's receipt time against the highest log seq now visible
        // (server-driven AI replies run inside submit, so this stamp covers their
        // entries too). Best-effort — a clock must never block a move.
        const lg = (result.view as { log?: { seq: number }[] } | null)?.log;
        // The stamp is bookkeeping: answer the move first and finish it in the
        // background, one fewer database round trip in every click's wait (player
        // report 6ytzcs3z6hcoznm0: "each click takes over three seconds").
        if (lg?.length) {
          const stamp = stampLogTime(env, gameId, lg[lg.length - 1]!.seq, String(result.you ?? '')).catch(() => {});
          if (context.waitUntil) context.waitUntil(stamp); else await stamp;
        }
        return json(result);
      }
      // Take-backs (docs/online-undo.md). GET is a cheap "has anything changed?" for a
      // page whose turn it is, which otherwise doesn't refresh: a request from the
      // opponent arrives then. POST { op:'ask', count } | { op:'allow'|'refuse'|'withdraw', to }.
      if (sub === 'undo' && (method === 'GET' || method === 'POST')) {
        const store = makeStore(env);
        const meta = await store.getGameMeta(gameId);
        if (!meta) throw new Error('Game not found');
        const you = Object.entries(meta.tokens).find(([, t]) => t === token)?.[0];
        if (you !== 'fp' && you !== 'shadow') throw new Error('Invalid token');
        if (method === 'GET') return json({ turn: (await store.getLatest(gameId))?.turn ?? 0 });
        const body = parseUndoBody(await safeJson(request));
        if (!body) return json({ error: 'bad undo request' }, 400);
        const r = await undoMove(store, gameId, you, body);
        if (r.refused) return json({ error: r.refused }, 400);
        if (r.logSeq != null) await rewindLogTimes(env, gameId, r.logSeq, you);
        return json(await server.fetch(gameId, token));
      }
      // GET /api/games/:id/log-times — PUBLIC: wall-clock receipt time per move
      // ({ times: [{seq, at, seat}] }, ascending). Transport metadata only — no
      // game state — so it follows the trust-tier split as a public read.
      if (sub === 'log-times' && method === 'GET') {
        return json({ times: await fetchLogTimes(env, gameId) });
      }
      // GET /api/games/:id/seats — which seats the server AI plays ({ ai: ['shadow'] }),
      // so the page can leave out the table-talk box when there's no one to talk to
      // (player report m8vhquj86iw9bt71). Seat-gated like the view itself.
      if (sub === 'seats' && method === 'GET') {
        const meta = await makeStore(env).getGameMeta(gameId);
        if (!meta) throw new Error('Game not found');
        if (!Object.values(meta.tokens).includes(token)) throw new Error('Invalid token');
        const ai = Object.entries(meta.identities ?? {}).filter(([, id]) => id.startsWith('ai:')).map(([seat]) => seat);
        return json({ ai });
      }
      // POST /api/games/:id/claim — attach a hub identity to this seat on join.
      if (sub === 'claim' && method === 'POST') {
        const body = await safeJson(request);
        if (typeof body?.identityToken !== 'string' || !body.identityToken) {
          return json({ error: 'identityToken required' }, 422);
        }
        const v = await server.claimSeat(gameId, token, body.identityToken);
        return json({ ok: true, playerId: v.playerId });
      }
      if (sub === 'report' && method === 'POST') {
        const body = await safeJson(request);
        return json(await server.report(gameId, token, body));
      }
      // In-game chat — auth-gated to the two seats (chat is private to the game).
      if (sub === 'chat' && method === 'GET') return json(await server.listMessages(gameId, token));
      if (sub === 'chat' && method === 'POST') {
        const body = await safeJson(request);
        return json(await server.postMessage(gameId, token, body?.message ?? body?.body ?? ''));
      }
    }

    return json({ error: 'not found' }, 404);
  } catch (e) {
    if (e instanceof ConflictError) return json({ error: 'conflict', reason: (e as Error).message }, 409);
    const msg = (e as Error).message ?? 'error';
    // Client-fault errors (bad/expired token, wrong seat, out-of-turn, illegal
    // action) -> 4xx; everything else -> 500.
    let status = 500;
    if (/not configured/i.test(msg)) status = 503;            // server not set up
    else if (/your turn|not .*turn|out of turn/i.test(msg)) status = 409; // re-fetch & re-decide
    else if (/token|seat|unauthor|invalid/i.test(msg)) status = 403;
    else if (/illegal|cannot|no .*die|requires phase|not in hand|not playable/i.test(msg)) status = 422;
    return json({ error: msg }, status);
  }
};

// Public report summary: triage-relevant fields only. Deliberately omits
// serverSnapshot / reporterView / clientLog (can carry the reporter's hidden
// game state) and userAgent (fingerprinting) — those are token-gated reads.
function summarizeReport(r: BugReportRow, full = false, vsAi = false) {
  const base = {
    reportId: r.reportId, gameId: r.gameId, reporterSide: r.reporterSide,
    turnNumber: r.turnNumber, message: r.message, severity: r.severity,
    category: r.category, clientBuild: r.clientBuild,
    createdAt: r.createdAt, resolution: r.resolution,
  };
  // The move log is exposed (with ?full=1) for game-log uploads AND for LOCAL bug
  // reports (gameId 'local' = solo/AI/hotseat — no opponent's hidden state to leak),
  // so local reports are triage-driven. Online bug reports keep it token-gated.
  const localBug = r.category === 'wotr' && r.gameId === 'local';
  // For LOCAL bug reports, ?full=1 also returns the state snapshot (reporterView:
  // the reporter's own redacted view + legalActions) so "option not offered" reports
  // are diagnosable without a repro.
  // And for an ONLINE report from a game against the AI (`vsAi`, checked by the caller)
  // the reporter's own redacted view, so its board can be replayed too.
  if (full && r.category === 'wotr' && vsAi && r.reporterView) return { ...base, snapshot: r.reporterView };
  return full && (r.category === 'wotr-gamelog' || localBug)
    ? { ...base, clientLog: r.clientLog, ...(localBug && r.reporterView ? { snapshot: r.reporterView } : {}) }
    : base;
}

// Validate the create-game `ai` map: only 'fp'/'shadow' seats and the 'standard'
// difficulty are allowed. Returns undefined when there's no valid AI seat, so a
// human-vs-human game is created (the default).
const AI_DIFFICULTIES = new Set(['standard']);
function sanitizeAi(raw: unknown): Partial<Record<'fp' | 'shadow', string>> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: Partial<Record<'fp' | 'shadow', string>> = {};
  for (const side of ['fp', 'shadow'] as const) {
    const diff = (raw as Record<string, unknown>)[side];
    if (typeof diff === 'string' && AI_DIFFICULTIES.has(diff)) out[side] = diff;
  }
  return Object.keys(out).length ? out : undefined;
}

async function safeJson(request: Request): Promise<any> {
  try { return await request.json(); } catch { return undefined; }
}

function randomSeed(): number {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a); // Web Crypto is global in Workers and Node 19+; the old require() fallback was dead code
  return a[0]!;
}
