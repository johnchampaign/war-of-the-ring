# Undo in online games

Online games between two people can have take-backs, **with the opponent's agreement**
(John, 2026-12-30; player report j1nlrn5p728dd580; the rule Star Wars Rebellion uses).
Games against the AI and shared-screen games keep their own Undo button
(`src/online/localClient.ts`), which needs no agreement.

Off unless the creator ticks "Allow undo, if the opponent agrees" in the lobby
(`undoRule: 'ask'` in the state, fixed for the game; never set when the AI holds a seat).
Games created before this have none.

- **What can be taken back** is decided when a step is played (`whyFinal` in
  `src/adapter/undo.ts`) by comparing the state before and after. A step is final when it
  rolled dice or recorded a Hunt tile, took a card from a draw pile, took a card out of a
  hand (playing an Event card), or let either seat see a card it could not see before. It
  compares states rather than listing actions, so new cards are covered. In doubt it says
  final. Committing a Combat card face down is not final until the reveal.
- A player may ask for their own latest steps, back to the first final one or the
  opponent's last step. So a mis-click can still be asked back after the turn has passed,
  until the opponent acts. Playing on by either side drops the request. A refused or
  withdrawn request can't be repeated until another step is played.
- **Allowing** finds the stored snapshot whose `undoHead` is the step before
  (`snapshotHistory` keeps 20, the trail 10) and writes it as a NEW snapshot, so a move sent
  at the same moment conflicts instead of being lost. Step ids are never reused, so an
  abandoned position can't be picked by mistake. The log gets a public `undo` line, and the
  receipt times of the lines taken back are dropped.
- **Secrecy.** The trail names cards still held, so it is never in a view: each seat gets
  `undoOffer` (its own steps), and the request names a hidden card only as `hidden`.
- **Seeing a request.** There is no push channel since the database moved off Supabase, and
  a page does not refresh while it is its player's turn, so `UndoPanel` asks
  `GET /api/games/:id/undo` for the latest position's number every 15 seconds then. No
  email is sent for a request.
- After a take-back `undoCount` goes up; the page then lowers its "already seen" markers for
  battles and notices, whose numbers have gone back, and drops any half-planned move.

Route: `POST /api/games/:id/undo?as=<token>` with `{op:'ask',count}` or
`{op:'allow'|'refuse'|'withdraw',to}`; the work is in `functions/_lib/undo.ts`.
Test: `scripts/probe-online-undo.mjs`.
