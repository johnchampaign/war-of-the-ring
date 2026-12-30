// War of the Ring — engine state types. PURE data: plain JSON-able values only,
// no DOM, no framework imports (the adapter is the only file that imports the
// framework). All randomness flows through the framework Rng (serialized into
// `rngState`); all turn-boundary serialization through the codec. See
// docs/rules-spec.md for the rules these model.

// (Type-only framework import — erased at compile time, so the "no framework
// imports" rule above still holds for runtime code.)
import type { GameLogEntry } from 'digital-boardgame-framework';

export type Side = 'fp' | 'shadow';

// Nation ids (match assets/map.json / characters.json).
export type Nation =
  | 'dwarves' | 'elves' | 'gondor' | 'north' | 'rohan' // Free Peoples
  | 'sauron' | 'isengard' | 'southrons';               // Shadow

export const FP_NATIONS: Nation[] = ['dwarves', 'elves', 'gondor', 'north', 'rohan'];
export const SHADOW_NATIONS: Nation[] = ['sauron', 'isengard', 'southrons'];

export type RegionId = string;     // assets/map.json region ids
export type CharacterId = string;  // assets/characters.json ids

// --- Action dice ---------------------------------------------------------
// Faces differ by side; we model the resolved face after a roll.
export type DieFace =
  | 'character' | 'army' | 'muster' | 'event' | 'armyMuster'
  | 'will'   // Free Peoples special (Will of the West)
  | 'eye';   // Shadow special (Eye of Sauron)

// --- Per-region runtime state -------------------------------------------
export interface ArmyUnits {
  regular: number;
  elite: number;
}

export interface RegionState {
  /** Army units present, keyed by owning nation. */
  units: Partial<Record<Nation, ArmyUnits>>;
  /** Free Peoples Leader figures (gray) — nation-agnostic. */
  leaders: number;
  /** Shadow Nazgûl figures (excludes the Witch-king, who is a character). */
  nazgul: number;
  /** Character ids physically in this region (separated Companions, Minions,
   *  the Witch-king). The Fellowship's Companions are NOT here. */
  characters: CharacterId[];
  /** Settlement control: the side controlling this region's Settlement, or null
   *  for the original owner (the region's nation side). */
  control: Side | null;
  /** True when a Stronghold here is under siege (defenders in the siege box). */
  besieged: boolean;
  /** RAW siege model: when besieged, the DEFENDERS withdraw into the Stronghold's
   *  siege box (here) and the BESIEGER occupies the region's open field (`units`).
   *  Absent when not under siege. The garrison still controls the Settlement. */
  siegeBox?: { units: Partial<Record<Nation, ArmyUnits>>; leaders: number; nazgul: number; characters: CharacterId[] };
}

// --- Nation political state ---------------------------------------------
export interface NationState {
  /** Steps from "At War" (0 = At War). */
  step: number;
  /** Active (can reach At War) vs passive (must be activated first). */
  active: boolean;
}

export interface Reinforcements {
  regular: number;
  elite: number;
  leader: number;
  nazgul?: number; // sauron only
}

// --- Fellowship & Hunt ---------------------------------------------------
export interface FellowshipState {
  /** Last-known region (the Ring-bearers figure location). */
  location: RegionId;
  /** Fellowship Progress counter, 0..n on the Fellowship Track. */
  progress: number;
  /** Hidden vs Revealed. */
  hidden: boolean;
  /** Corruption 0..12 (12 => Shadow wins). */
  corruption: number;
  /** Companions currently IN the Fellowship (ids). */
  companions: CharacterId[];
  /** Current Guide character id. */
  guide: CharacterId;
  /** The Guide when a separation began, held until the separated Companions are placed
   *  so the log names a new Guide only when the Guide really changed. */
  sepGuide?: CharacterId;
  /** Mordor Track step 0..5 once on the track, else null. */
  mordor: number | null;
}

export interface HuntState {
  /** Shadow dice currently in the Hunt Box (allocated + Eyes). */
  box: number;
  /** Free Peoples dice in the Hunt Box this turn (each adds +1 to Hunt rolls). */
  fpDiceInBox: number;
  /** The die of the Fellowship move being resolved has gone into `fpDiceInBox`, but by
   *  the rules it joins the Hunt Box only once that move's Hunt is over (p.41). Set by
   *  the move, cleared when the Action ends; the UI leaves the die out until then. */
  fpDieEntering?: boolean;
  /** The most recent Hunt roll (set just before drawing), stamped onto each draw. */
  lastRoll?: HuntRoll;
  /** Remaining standard Hunt Pool tiles (drawable); each entry is a tile index
   *  into the standard tile multiset. */
  pool: number[];
  /** Standard tiles already drawn this cycle (reshuffled when pool empties). */
  drawn: number[];
  /** Special tile ids currently in play (entered via events), awaiting Mordor. */
  specialsInPlay: string[];
  /** Special tile ids added to the active pool (after entering Mordor). */
  specialsInPool: string[];
  /** Special tiles already drawn. They never return: a reshuffle puts back only the
   *  standard (beige) tiles (rulebook p.40). */
  specialsDrawn: string[];
  /** Tiles Mithril Coat and Sting has set aside mid-Hunt: out of the bag (so neither
   *  the redraw nor a reshuffle can bring them back) until the Action ends, when they
   *  return to the pool (card text: "...then return the first tile to the Hunt Pool"). */
  setAside?: ({ std: number } | { spec: string })[];
  /** Recent Hunt-tile draws (newest last, capped), for the UI's informational popup.
   *  `seq` increments per draw so the UI can show every not-yet-seen tile (even 0/
   *  blank ones). Public info — drawn tiles are open in WotR. */
  draws?: { seq: number; value: number | string; damage: number; reveal: boolean; stop?: boolean; onMordor: boolean;
    /** The tile's reveal fell on a Fellowship that was already revealed: no effect. */
    alreadyRevealed?: boolean;
    /** A Hunt that rolled but scored no successes — recorded so the popup still shows
     *  the roll (dice + box bonus) on a miss, not just on a hit. No tile is drawn. */
    miss?: boolean;
    /** An Event card's extra draw that came up an Eye / Free Peoples special tile and
     *  was discarded without effect — recorded so the popup still shows the draw
     *  (player report 1g6i3l5t05293p4q: Foul Thing drew an Eye and nothing appeared). */
    discarded?: boolean;
    /** The card that caused an extra draw (Foul Thing from the Deep, Orc Patrol, ...). */
    source?: string;
    /** A tile an Event card drew OUTSIDE a Hunt (Challenge of the King, The Breaking
     *  of the Fellowship): the card's result, shown in place of the Corruption track. */
    outcome?: string;
    /** Set when the tile drawn was a SPECIAL one, and whose: the physical game prints
     *  the Shadow's specials red and the Free Peoples' blue, and the face alone can't
     *  tell them from a standard tile (Elven Cloaks is a "0" like the standard blanks).
     *  Absent = a standard tile. Public, like the rest of the draw. */
    special?: 'fp' | 'shadow';
    /** The Event card that brought that special tile into the pool ("Elven Cloaks"). */
    specialCard?: string;
    /** The Hunt roll that produced this draw, for the informational popup (public). */
    roll?: HuntRoll }[];
}

/** A resolved Hunt roll: how many dice, the box bonus, the actual die faces, and
 *  the resulting successes. `mordor` rolls draw automatically (no dice). Public. */
export interface HuntRoll {
  level: number;
  bonus: number;
  dice: number[];
  rerolls: number[];
  successes: number;
  mordor: boolean;
}

// --- Event / Combat cards ------------------------------------------------
export type Deck = 'character' | 'strategy';

export interface CardPiles {
  // draw piles, hands, discards per deck, per side. Card ids from event-cards.json.
  draw: Record<Deck, string[]>;
  hand: string[];
  discard: Record<Deck, string[]>;
  /** Hand-limit discards — face DOWN per RAW p.20: identity hidden from the
   *  opponent (redact maps to type-only placeholders), deck type public. */
  discardFaceDown?: string[];
  /** "Play on the table" cards in effect, by id. */
  table: string[];
}

// --- Characters in play --------------------------------------------------
export interface CharactersState {
  /** Companions/minions separated/in play and their region (not in Fellowship). */
  inPlay: Record<CharacterId, RegionId>;
  /** Companion ids permanently eliminated. */
  eliminated: CharacterId[];
  /** Upgrades / minions that have entered (aragorn, gandalf-white, witch-king,
   *  saruman, mouth-of-sauron, gollum). */
  entered: CharacterId[];
}

// --- Phases --------------------------------------------------------------
export type Phase =
  | 'setup'
  | 'recover'        // 1: recover dice + draw events
  | 'fellowship'     // 2
  | 'huntAllocation' // 3
  | 'actionRoll'     // 4
  | 'actionResolution' // 5
  | 'victoryCheck'   // 6
  | 'gameOver';

// A pending choice the engine is waiting on (the ChoiceRequest protocol).
export interface PendingChoice {
  /** Who must decide. */
  owner: Side;
  /** What kind of choice (handler-specific). */
  kind: string;
  /** Opaque payload for the handler resolving it. */
  data?: unknown;
  /** The Action die face whose action opened this choice, if any — display only.
   *  A multi-step die action (an Army die's SECOND move, a casualty pick) resolves
   *  in a later dispatch that spends no die of its own, so without this the log
   *  entries it writes carry no die badge and read as a free action (player report
   *  2f5z6x5y5z3f6n41). The adapter sets and inherits it; nothing branches on it. */
  die?: DieFace;
}

// An interactive battle in progress (rules-spec §7). The combat sub-machine
// pauses with a PendingChoice for casualty selection, the cease decision, and the
// retreat decision; `step` is where to resume.
export type CombatStep =
  | 'attackerCard' | 'defenderCard'
  // Cards whose SIZE the owner chooses ("inflict up to two hits on your own units",
  // "forfeit one or more points of Nazgul Leadership") pause here to be paid for.
  | 'cardCost'
  | 'beginRound'
  // Blade of Westernesse / Fateful Strike / Black Breath (initiative 6): the card's
  // owner picks WHICH figure it eliminates when there is more than one.
  | 'combatKills'
  // Heroic Death (initiative 6, before casualties): the Free Peoples choose whether to
  // sacrifice a Leader or Companion to cancel hits.
  | 'heroicDeath'
  | 'attackerCasualties' | 'defenderCasualties'
  // Onslaught alone is paid AFTER casualties, then rolls its counter-attack.
  | 'onslaught'
  | 'continueDecision' | 'retreatDecision'
  | 'siegeWithdraw' | 'siegeAdvance';

export interface PendingCombat {
  attacker: Side;
  defender: Side;
  from: RegionId;
  to: RegionId;
  round: number;
  fortified: boolean;
  step: CombatStep;
  /** Combat cards chosen at battle start (applied in round 0), or null. */
  attackerCard: string | null;
  defenderCard: string | null;
  /** How much the side chose to pay for a variable-size combat card THIS round
   *  (self-inflicted hits, or points of Nazgul Leadership forfeited). `undefined`
   *  means "not asked yet"; both reset when the round's cards are cleared. */
  atkCardCost?: number;
  defCardCost?: number;
  /** Words of Power this round: the Companion its owner named (null: none to name).
   *  `undefined` means "not asked yet"; reset when the round's cards are cleared. */
  wordsOfPowerTarget?: string | null;
  /** Hits scored this round (attacker's hits land on the defender, vice versa). */
  atkHits: number;
  defHits: number;
  /** The dice faces rolled THIS round (for the battle popup; target = to-hit). */
  atkRoll?: { dice: number[]; rerolls: number[]; target: number };
  defRoll?: { dice: number[]; rerolls: number[]; target: number };
  /** Which round `atkRoll`/`defRoll` belong to (0-based, like `round`). They are NOT
   *  cleared when a new round starts — the battle modal keeps showing the last dice
   *  thrown, which is the only way a side with no prompts of its own ever gets to see
   *  them — so the label has to name the round they came from, not the round the
   *  battle has since moved on to (player report 1u171v5e2e3m0n1k). */
  rollRound?: number;
  /** This round's Combat-card extra attacks (Sudden Strike, Charge, Durin's Bane, We
   *  Come to Kill, Onslaught) and Great Host's automatic hit, so the battle modal and
   *  the end-of-battle popup draw them as dice like the Combat roll. They used to show
   *  only as a log line, so the extra hits seemed to come from nowhere (player report
   *  562h455s6y5o363v). Cleared with the cards when the next round starts. */
  cardRolls?: CardRoll[];
  /** Unit counts at battle start, to report each side's losses when it ends. */
  atkUnits0?: number;
  defUnits0?: number;
  /** Units that left the battlefield ALIVE — a retreat (p.31) or a pre-combat
   *  withdrawal (Scouts). The end-of-battle tally diffs the start count against
   *  what is still standing in the battle region, so without this a retreating
   *  Army reads as annihilated (player report: "if the defender retreats, the
   *  prompt says the defender lost all units, instead of actual losses"). */
  atkWithdrew?: number;
  defWithdrew?: number;
  /** Where a retreating defender went, for the battle-end log line (player report 3k6f3l215c5h1o47). */
  defRetreatTo?: RegionId;
  /** RAW siege assault: the besieger occupies the region (`from`===`to`) and the
   *  DEFENDER's figures are in `to.siegeBox`. Set to the defender's side so combat
   *  reads/writes the boxed defender from the siege box instead of the region. */
  boxed?: Side;
  /** Set while a pre-combat retreat (Scouts) is paused for the owner to CHOOSE the
   *  destination — the region the retreating Army is leaving. */
  preCombatRetreatFrom?: RegionId;
  /** How many of this round's pre-combat effects (Durin's Bane, Sudden Strike, Charge)
   *  have resolved, while one is paused for the hit side to choose its casualties.
   *  Re-entering 'beginRound' resumes after them without re-announcing the cards. */
  preCombatDone?: number;
  /** True for a siege assault (attacking a besieged Stronghold): round-capped, the
   *  attacker hits on 6 every round, and the defender cannot retreat. */
  siege?: boolean;
  /** Rounds remaining in this siege assault (1 normally; 3 via Grond / Uruk-hai). */
  siegeRoundsLeft?: number;
  /** The round whose retreat-into-siege offer the defender has already answered. RAW
   *  p.31 puts that choice before EVERY combat round, so this is a per-round latch,
   *  not a once-per-battle flag. */
  siegeWithdrawAsked?: number;
  /** Grond / The Fighting Uruk-hai: the FP may not play a Combat card in the first
   *  siege round unless a Companion is in the besieged Stronghold. */
  fpCardLock?: boolean;
  /** Help Unlooked For: the defender rolls this many fewer Combat dice (min 1 die). */
  defDicePenalty?: number;
  /** Corsairs of Umbar: "The attacking Shadow Army cannot cease the attack" — the
   *  continue/cease decision is skipped and each round presses on automatically. */
  noCease?: boolean;
  /** The attacking Army is ALREADY standing in the region it is fighting for, so on
   *  victory it stays — there is no "advance or hold?" to ask (Corsairs of Umbar,
   *  whose card moves the Army before the battle). */
  mustAdvance?: boolean;
  /** Great Host's post-casualty 2:1 automatic hit has been evaluated THIS round
   *  (the onslaught step is re-entered after its casualty prompt resolves). */
  greatHostDone?: boolean;
  /** We Come to Kill's post-casualty extra attack: fired-this-round latch (same
   *  re-entry hazard as greatHostDone). */
  postAtkDone?: boolean;
  /** This round's attacker / defender Combat card was cancelled or came to nothing
   *  at the roll (Daring Defiance, a faster pre-combat retreat, Words of Power…), so
   *  its after-casualties part — Onslaught, Great Host, We Come to Kill — never
   *  happens either (player report btor9s56a6nqjke5: Onslaught survived Daring
   *  Defiance). Set at the roll, cleared with the cards at the next round. */
  atkCardVoid?: boolean;
  defCardVoid?: boolean;
  /** Onslaught's counter-attack, deferred from the cost prompt to the 'onslaught'
   *  step: the self-hits it is paid with may themselves need a casualty choice, and
   *  the roll must not happen while that prompt is open (player report
   *  384n4g074t2k4d01 — the hits were auto-applied Regulars-first either way). */
  onslaughtAttack?: { side: Side; hits: number };
  /** Heroic Death, awaiting its owner's "sacrifice whom?" answer this round: the side
   *  that played it and the most hits it may cancel (those the enemy's Combat roll and
   *  Leader re-roll scored against it — not Confusion's self-inflicted '1's). */
  heroicDeath?: { side: Side; max: number };
  /** Combat-card eliminations still to be chosen this round (Blade of Westernesse,
   *  Fateful Strike, Black Breath): who picks, against which side's figures, and the
   *  figures on offer — a Character id, 'nazgul' or 'leader' (player report
   *  5p331i3s2a5j100w). The hits each one spends were already taken off. */
  pendingKills?: Array<{ chooser: Side; card: string | null; target: 'attacker' | 'defender'; options: string[] }>;
  /** The White Rider battle-start choice: asked once; true if the FP forfeited
   *  Gandalf the White's Leadership to negate all Nazgûl Leadership this battle. */
  whiteRiderAsked?: boolean;
  whiteRiderForfeit?: boolean;
  /** Witch-king "Sorcerer": a Shadow Combat card was played in round 1 with the WK in
   *  the battle — pending the Shadow's optional matching-deck Event draw. */
  sorcererDeck?: 'character' | 'strategy';
  sorcererAsked?: boolean;
  /** Attack split (rulebook p.28): figures of the attacking Army left OUT of the
   *  battle (the rearguard). Held aside from `from` for the battle's duration and
   *  restored into `from` when it ends; they take no part and can't advance. */
  rearguard?: { units: Partial<Record<Nation, { regular: number; elite: number }>>; leaders: number; nazgul: number; characters: string[] };
}

// --- Take-backs in online games (src/adapter/undo.ts, docs/online-undo.md) ---
/** Why a step can't be taken back: dice or a Hunt tile, a card drawn, something hidden
 *  shown, or the game ended. */
export type UndoFinalReason = 'dice' | 'cards' | 'shown' | 'over';
/** One step played. `action` is a WotrAction (the engine doesn't import the adapter's type). */
export interface UndoStep { id: number; prev: number; side: Side; action: unknown; stop?: UndoFinalReason }
/** What a seat may ask to take back now, newest first, or why nothing. */
export interface UndoOffer { steps: unknown[]; blocked?: UndoFinalReason | 'opponent' | 'refused' | 'none' }

// --- The whole game state ------------------------------------------------
export interface GameState {
  schemaVersion: 1;
  /** Serialized framework Rng state. */
  rngState: number;
  /** Which pre-authored Shadow campaign the AI follows this game: a 0-99 roll
   *  fixed at setup from the seed (Luke Martens' "pick a 10-point plan at the
   *  beginning, vary it game to game"). Stored so the plan survives saves with
   *  no AI memory; the AI maps roll -> plan book entry, so plan WEIGHTS can be
   *  retuned without touching saved games. Hidden from the FP view (redact.ts)
   *  — not knowing the opening is the point. Optional: older snapshots lack it
   *  and the AI falls back to its planless targeting. */
  shadowPlanRoll?: number;
  turn: number;
  phase: Phase;
  /** Whose action it is during Action Resolution (alternates). */
  currentPlayer: Side;
  /** Action dice pools: rolled faces still available to spend. */
  dice: Record<Side, DieFace[]>;
  /** Dice already used this turn (set aside; recovered in phase 1). */
  usedDice: Record<Side, DieFace[]>;
  hunt: HuntState;
  /** Elven Rings: 'fp' = available to FP, 'shadow' = flipped to Shadow, 'used' = spent. */
  elvenRings: Array<'fp' | 'shadow' | 'used'>;
  fellowship: FellowshipState;
  characters: CharactersState;
  regions: Record<RegionId, RegionState>;
  nations: Record<Nation, NationState>;
  reinforcements: Record<Nation, Reinforcements>;
  cards: Record<Side, CardPiles>;
  victoryPoints: Record<Side, number>;
  /** Per-turn flags (e.g. fellowship moved count) reset in phase 1. */
  flags: {
    fellowshipDeclaredOrMovedThisTurn: boolean;
    fpUsedElvenRingThisTurn: boolean;
    shadowUsedElvenRingThisTurn: boolean;
    /** Set in phase 1 from last turn's Fellowship moves: forces Shadow to place
     *  ≥1 Hunt die this turn (rules-spec §3 phase 3). */
    huntMin1ThisTurn: boolean;
    /** Mouth of Sauron "Messenger": a Muster die already used as an Army die this turn. */
    mouthMusterUsedThisTurn?: boolean;
    /** The Ents Awake: FP may play one Character Event card without an Action die. */
    fpFreeCharEventThisTurn?: boolean;
    /** The Ents Awake just granted the free play: raise the FP's "play one now?"
     *  prompt as soon as no other choice is pending (advance()). */
    fpFreeCharEventPrompt?: boolean;
    /** The Fellowship's position has already been declared this turn. The
     *  declaration is a ONCE-PER-TURN act (rulebook p.39, Fellowship Phase), and
     *  so is the Corruption it heals in a Free Peoples City/Stronghold — without
     *  this the phase stayed open after declaring and the FP could re-declare in
     *  place, healing again each time (player report 4r4z: five declarations at
     *  Dale in one Fellowship phase took Corruption from 5 to 0). */
    fellowshipDeclaredThisTurn?: boolean;
    /** Meriadoc / Peregrin "Take Them Alive!": the Hobbit was taken as a casualty
     *  and must be re-placed on the map "as if he was just separated from the
     *  Fellowship". The range and origin are frozen at the moment of the casualty
     *  (a Reveal later in the same Hunt resets Progress to 0), and the destination
     *  choice is raised by `advance` once the Hunt has finished resolving. */
    takenAlive?: { companion: CharacterId; from: RegionId; range: number };
    /** Further Hobbits waiting to be placed after `takenAlive` — two can leave in
     *  one Hunt (the Hobbit Guide separates for −1, then the other is taken alive),
     *  and a single slot let the second overwrite the first, who then vanished from
     *  the game (player report 1huuhkxza7mpp4r5). Drained one at a time by `advance`. */
    takenAliveMore?: Array<{ companion: CharacterId; from: RegionId; range: number }>;
    /** A Reveal's move waiting for the Hobbit(s) taken alive in the same Hunt to be
     *  placed first (beginReveal); `advance` raises the `revealMove` choice next. */
    revealMoveOwed?: boolean;
    /** Worn with Sorrow and Toil discards still owed for this Hunt's Companion
     *  casualties. The card lets the SHADOW choose "from his hand (choosing it randomly)
     *  or from the table" (report 3r2z092k3w6c475c), so whenever a tabled Character
     *  card is on offer the pick is a prompt, raised by `advance` once the Hunt has
     *  finished resolving (like `takenAlive`). */
    wornWithSorrowOwed?: number;
    /** Shadow Strongholds a Reveal's traced path crossed whose Hunt tiles (p.39) are
     *  still to be drawn — `advance` draws the next whenever no choice is open, so a
     *  tile that asks the FP to assign damage doesn't drop the ones behind it. */
    owedStrongholdTiles?: RegionId[];
    /** A card draw owed "after you use an Event Action die result to play an Event
     *  card" — The Palantír of Orthanc (Shadow) or Gandalf the Grey's Guide ability
     *  (FP, from the played card's deck). Both wait for the END of the Action (Almanac):
     *  after the card's follow-up choices, any Hunt it caused, and every round of a
     *  battle it started. `advance` offers it once nothing else is pending, and only if
     *  the Palantír is still on the table / Gandalf is still Guide by then. */
    actionEndDraw?: { palantir?: boolean; guideDeck?: 'character' | 'strategy' };
    /** A Companion left the Fellowship (separated, eliminated, removed on the Mordor
     *  Track), so the FP "may nominate a new Guide" (p.38). `advance` asks once the
     *  action that changed the Fellowship has finished resolving, and only when more
     *  than one Companion shares the highest Level — otherwise there is no choice. */
    guideChoiceOwed?: boolean;
  };
  pendingChoice: PendingChoice | null;
  /** An interactive battle in progress, or null. */
  pendingCombat: PendingCombat | null;
  /** Winner once decided. */
  /** Per-player choices that change the flow (not display): set by the player's own client
   *  with a `setPreference` action. `alwaysAskCombatCard`: that side is asked for a Combat
   *  card every round, even holding none it can play, so the skip does not tell the
   *  opponent about the hand (⚙ Settings; John's call 2026-11-23). */
  prefs?: { alwaysAskCombatCard?: Partial<Record<Side, boolean>> };
  /** Online take-backs. `undoRule` is set when the game is created; the rest is bookkeeping
   *  the server keeps and views never show, except the open request and `undoCount` (how
   *  many were granted, so a page can tell the board was wound back). `undoOffer` exists
   *  only in a view. */
  undoRule?: 'ask';
  undoSeq?: number;
  undoHead?: number;
  undoTrail?: UndoStep[];
  undoRefusedAt?: number;
  undoCount?: number;
  undoRequest?: { by: Side; to: number; steps: unknown[] };
  undoOffer?: UndoOffer;
  winner: Side | null;
  winReason: string | null;
  /** Structured turn log (public + side-tagged entries). */
  log: LogEntry[];
  /** Transient informational notices for the UI to pop once (e.g. a Companion
   *  rousing a Nation). Public; each has an incrementing seq so a client shows it
   *  exactly once. */
  notices?: { seq: number; msg: string; title?: string }[];
  /** The most recent finished battle, for the battle-outcome popup (public). seq
   *  marks a new battle so the popup shows each once. */
  lastBattle?: BattleRecord;
  /** The last few finished battles, oldest first (lastBattle is the newest). Two
   *  battles can finish within one update — the opponent's casualty pick ends yours,
   *  then they attack elsewhere — and the popup shows each in turn rather than only
   *  the second (player report ij541aaphyxthzkn). */
  recentBattles?: BattleRecord[];
}

/** A finished battle, as the battle-outcome popup shows it. */
export interface BattleRecord {
  seq: number; from: RegionId; to: RegionId; attacker: Side; rounds: number;
  atkLosses: number; defLosses: number; captured: boolean; siege: boolean; outcome: string;
  /** Who came out ahead (null: nobody — a mutual wipe, a withdrawal into a siege). */
  victor?: Side | null;
  atkRoll?: { dice: number[]; rerolls: number[]; target: number };
  defRoll?: { dice: number[]; rerolls: number[]; target: number };
  /** The final round's Combat-card extra attacks (see PendingCombat.cardRolls). */
  cardRolls?: CardRoll[];
}

/** One Combat-card extra attack: whose, which card, before the Combat roll or after
 *  casualties, the dice and what they hit on. `dice` is empty for an automatic hit
 *  (Great Host), with `hits` saying how many. */
export interface CardRoll { side: Side; card: string; when: 'before' | 'after'; round: number; dice: number[]; target: number; hits: number }

/** Framework log-format v2 (GameLogEntry) plus WotR extras. `seq` is stamped by
 *  appendGameLog and survives capping; old snapshots are migrated (schemaVersion 2). */
export interface LogEntry extends GameLogEntry<Side> {
  turn: number;
  /** null = public; who this entry is about/for. Visibility is governed by `secret`
   *  (side-private entries carry secret:true; see engine/log.ts + adapter/redact.ts). */
  side: Side | null;
  kind: string;
  msg: string;
  /** The action die spent on this action, when one was (set by the adapter dispatch
   *  for the UI; absent for free/phase log entries). */
  die?: DieFace;
  /** The event/combat card this entry refers to (id), so the UI can show its text on
   *  hover — e.g. "Shadow plays Return to Valinor". Public info (card plays are open). */
  card?: string;
  /** The player whose action produced this entry (set by the adapter dispatch).
   *  PUBLIC — who acted is open tabletop information; distinct from `side`, which
   *  controls redaction visibility. Absent for phase/engine-driven entries (rolls,
   *  phase transitions). Player report: "show which player is acting in the log". */
  actor?: Side;
}
