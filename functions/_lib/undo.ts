// Take-backs in online games: ask, allow, refuse or withdraw. The rules are in
// src/adapter/undo.ts; this finds and stores the positions. Takes the store as an
// argument, like forfeit.ts, so scripts/probe-online-undo.mjs can drive it on a
// throwaway FsStore.
import type { SnapshotStore } from 'digital-boardgame-framework/server';
import { wotrAdapter } from '../../src/adapter/wotrAdapter';
import { askUndo, closeUndo, restoreFor } from '../../src/adapter/undo';
import type { GameState, Side } from '../../src/engine/types';

export type UndoBody = { op: 'ask'; count: number } | { op: 'allow' | 'refuse' | 'withdraw'; to: number };

export function parseUndoBody(b: unknown): UndoBody | null {
  const { op, count, to } = (b ?? {}) as { op?: unknown; count?: unknown; to?: unknown };
  if (op === 'ask') return Number.isInteger(count) ? { op, count: count as number } : null;
  if (op === 'allow' || op === 'refuse' || op === 'withdraw') return Number.isInteger(to) ? { op, to: to as number } : null;
  return null;
}

// The framework stores a snapshot as `v<schemaVersion>:<json>`; its own coder is private.
const encode = (s: GameState): string => `v${wotrAdapter.schemaVersion}:${JSON.stringify(s)}`;
const decode = (raw: string): GameState => {
  const m = /^v(\d+):/.exec(raw);
  const state = JSON.parse(m ? raw.slice(m[0].length) : raw);
  const version = m ? Number(m[1]) : 1;
  return version === wotrAdapter.schemaVersion ? state : wotrAdapter.migrate!(state, version);
};

/** `refused`: why nothing was done. `logSeq`: set when a position was restored — the seq
 *  of its new last log line, from which on the old receipt times no longer apply. */
export interface UndoResult { refused?: string; logSeq?: number }

/** Allowing writes the earlier position as a NEW snapshot, so a move submitted at the same
 *  moment conflicts on the snapshot number (ConflictError) instead of being lost. `to`
 *  names the request being answered: a page that is behind can't allow a different one. */
export async function undoMove(store: Pick<SnapshotStore, 'getLatest' | 'getHistory' | 'putSnapshot'>, gameId: string, side: Side, body: UndoBody): Promise<UndoResult> {
  const latest = await store.getLatest(gameId);
  if (!latest) return { refused: 'Game not found.' };
  let state = decode(latest.state);
  if (state.undoRule !== 'ask') return { refused: 'This game was created without undo.' };
  if (state.winner) return { refused: 'The game is over.' };
  let logSeq: number | undefined;
  if (body.op === 'ask') {
    const refused = askUndo(state, side, body.count);
    if (refused) return { refused };
  } else {
    const req = state.undoRequest;
    if (!req || req.to !== body.to) return { refused: 'There is no undo request to answer.' };
    if (body.op !== 'allow') {
      const refused = closeUndo(state, side, body.op);
      if (refused) return { refused };
    } else {
      if (req.by === side) return { refused: 'Only your opponent can allow it.' };
      const rows = (await store.getHistory(gameId)).filter((r) => r.turn < latest.turn).sort((a, b) => b.turn - a.turn);
      let earlier: GameState | undefined;
      for (const row of rows) {
        const s = decode(row.state);
        if ((s.undoHead ?? 0) === req.to) { earlier = s; break; }
      }
      if (!earlier) return { refused: 'That position is no longer stored, so it can’t be brought back.' };
      state = restoreFor(earlier, state);
      logSeq = state.log[state.log.length - 1]!.seq;
    }
  }
  await store.putSnapshot(gameId, { turn: latest.turn + 1, state: encode(state) });
  return { logSeq };
}
