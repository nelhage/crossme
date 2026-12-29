import * as Types from "./types";
import { List } from "immutable";
import { create } from "@bufbuild/protobuf";
import {
  Fill as FillProto,
  FillSchema,
  Fill_CellSchema,
  Fill_Flags,
} from "./pb/fill_pb";
import { merge } from "./crdt/merge";

type Fill = List<Readonly<Types.FillState> | undefined>;

export interface MutableGame {
  by_clue: Readonly<{ [clue: number]: Types.Position }>;
  puzzle: Readonly<Types.Puzzle>;
  cursor: Readonly<Types.Cursor>;
  // The canonical CRDT state. All updates -- local edits and deltas
  // from the server alike -- are applied by CRDT-merging them in.
  fillProto: FillProto;
  // View-model derived from fillProto; never mutated directly.
  fill: Fill;

  nextError?: number;
  clock: number;
  nodeID: string;
}

export type Game = Readonly<MutableGame>;

interface MutableGameUpdate {
  cursor?: Readonly<Types.CursorUpdate>;
  fill?: FillProto;
}

export type GameUpdate = Readonly<MutableGameUpdate>;

function packIndex(p: Types.Puzzle, pos: Types.Position): number {
  return pos.row * p.width + pos.column;
}

function unpackIndex(p: Types.Puzzle, idx: number): Types.Position {
  const row = Math.floor(idx / p.width);
  const column = idx % p.width;
  return { row, column };
}

export function cellAt(p: Types.Puzzle, pos: Types.Position): Types.Cell {
  return p.squares[packIndex(p, pos)];
}

const HEX = "0123456789abcdef";

function newId(): string {
  const buf = new Uint8Array(8);
  window.crypto.getRandomValues(buf);
  let s = "";
  buf.forEach((b) => {
    s += HEX[b >> 4];
    s += HEX[b & 0xf];
  });
  return s;
}

export function newGame(puzzle: Types.Puzzle, nodeID?: string): Game {
  const by_clue: { [clue: number]: Types.Position } = {};
  puzzle.squares.forEach((sq, idx) => {
    if (!sq.black && sq.number) {
      const pos = unpackIndex(puzzle, idx);
      by_clue[sq.number] = pos;
    }
  });

  const idx = puzzle.squares.findIndex((el) => !el.black);
  const { row, column } = unpackIndex(puzzle, idx);
  const first = puzzle.squares[idx];

  return {
    by_clue,
    puzzle,
    cursor: {
      row,
      column,
      direction: clueDirection(first, Types.Direction.ACROSS),
      pencil: false,
    },
    nextError: idx,
    fillProto: create(FillSchema, {}),
    fill: List(),
    nodeID: nodeID || newId(),
    clock: 0,
  };
}

export function fillAt(
  game: Game,
  position: Types.Position
): Readonly<Types.FillState> | undefined {
  return game.fill.get(packIndex(game.puzzle, position));
}

export function withCursor(
  g: Game,
  update: Readonly<Types.CursorUpdate>
): Game {
  if (update.row && (update.row < 0 || update.row >= g.puzzle.height)) {
    throw new Error(`bad cursor: row=${update.row}`);
  }
  if (update.column && (update.column < 0 || update.column >= g.puzzle.width)) {
    throw new Error(`bad cursor: column=${update.column}`);
  }

  const newCursor = {
    ...g.cursor,
    ...update,
  };

  const cell = cellAt(g.puzzle, newCursor);
  if (cell.black) {
    throw new Error("Attempted to select black square!");
  }
  newCursor.direction = clueDirection(cell, newCursor.direction);

  return {
    ...g,
    cursor: newCursor,
  };
}

function errorAt(g: Game, i: number): boolean {
  const sq = g.puzzle.squares[i];
  if (sq.black) {
    return false;
  }
  const fill = g.fill.get(i);
  if (!fill || fill.fill !== sq.fill) {
    return true;
  }

  return false;
}

function check(g: MutableGame): MutableGame {
  if (g.nextError === undefined) {
    return g;
  }
  for (let i = g.nextError; i < g.puzzle.squares.length; i++) {
    if (errorAt(g, i)) {
      g.nextError = i;
      return g;
    }
  }
  for (let i = 0; i < g.nextError; i++) {
    if (errorAt(g, i)) {
      g.nextError = i;
      return g;
    }
  }
  g.nextError = undefined;
  return g;
}

export function withFills(g: Game, fill: (string | undefined)[][]): Game {
  if (fill.length !== g.puzzle.height) {
    throw new Error("bad fill length");
  }
  if (fill.find((row) => row.length !== g.puzzle.width)) {
    throw new Error("bad fill entry");
  }
  const delta = create(FillSchema, {
    clock: BigInt(g.clock),
    nodes: [g.nodeID],
  });
  fill.forEach((row, r) => {
    row.forEach((ch, c) => {
      if (ch) {
        delta.cells.push(
          create(Fill_CellSchema, {
            index: packIndex(g.puzzle, { row: r, column: c }),
            clock: BigInt(g.clock),
            owner: 0,
            fill: ch,
            flags: g.cursor.pencil ? Fill_Flags.PENCIL : Fill_Flags.NONE,
          })
        );
      }
    });
  });
  return withUpdate(g, { fill: delta });
}

function sameFillState(
  a: Readonly<Types.FillState>,
  b: Readonly<Types.FillState>
): boolean {
  return (
    a.fill === b.fill &&
    a.pencil === b.pencil &&
    a.clock === b.clock &&
    a.owner === b.owner &&
    a.checked === b.checked &&
    a.didCheck === b.didCheck &&
    a.didReveal === b.didReveal
  );
}

// fillView derives the view-model from the canonical CRDT state. Cells
// whose state is unchanged from `old` keep their object identity, so
// that PuzzleCell's shallow prop compare skips re-rendering them.
function fillView(fill: FillProto, old: Fill): Fill {
  const cells: (Readonly<Types.FillState> | undefined)[] = [];
  fill.cells.forEach((cell) => {
    const state: Types.FillState = {
      fill: cell.fill,
      pencil: (cell.flags & Fill_Flags.PENCIL) !== 0,
      // Clocks are int64 on the wire, and so `bigint` here; the game's
      // own clock is a plain number.
      clock: Number(cell.clock),
      owner: fill.nodes[cell.owner],
    };
    if ((cell.flags & Fill_Flags.CHECKED_RIGHT) !== 0) {
      state.checked = Types.Checked.RIGHT;
    } else if ((cell.flags & Fill_Flags.CHECKED_WRONG) !== 0) {
      state.checked = Types.Checked.WRONG;
    }
    if ((cell.flags & Fill_Flags.DID_CHECK) !== 0) {
      state.didCheck = true;
    }
    if ((cell.flags & Fill_Flags.DID_REVEAL) !== 0) {
      state.didReveal = true;
    }
    const prev = old.get(cell.index);
    cells[cell.index] = prev && sameFillState(prev, state) ? prev : state;
  });
  return List(cells);
}

// isSolved reports whether this game is over: either the server has
// confirmed the fill complete, or the local grid is fully correct and
// we're waiting on that confirmation. Either way the grid is frozen to
// local edits; the cursor stays live for browsing the solved puzzle.
export function isSolved(g: Game): boolean {
  return g.fillProto.complete || g.nextError === undefined;
}

export function withUpdate(g: Game, update: GameUpdate): Game {
  let out = g;
  if (update.cursor) {
    out = withCursor(out, update.cursor);
  }
  if (update.fill) {
    // Updates are applied unconditionally: the merge itself enforces
    // the end-of-game freeze, since a complete fillProto absorbs
    // anything merged into it.
    const merged = merge(g.fillProto, update.fill);
    const clock = Math.max(g.clock, Number(update.fill.clock)) + 1;
    return check({
      ...out,
      clock: clock,
      fillProto: merged,
      fill: fillView(merged, g.fill),
    });
  }
  return out;
}

function directionToDelta(direction: Types.Direction): {
  dr: number;
  dc: number;
} {
  if (direction === Types.Direction.ACROSS) {
    return { dr: 0, dc: 1 };
  }
  return { dr: 1, dc: 0 };
}

export function otherDirection(d: Types.Direction): Types.Direction {
  return d === Types.Direction.ACROSS
    ? Types.Direction.DOWN
    : Types.Direction.ACROSS;
}

export function hasClue(cell: Types.LetterCell, dir: Types.Direction): boolean {
  if (dir === Types.Direction.ACROSS) {
    return !!cell.clueAcross;
  }
  if (dir === Types.Direction.DOWN) {
    return !!cell.clueDown;
  }

  throw new Error(`Illegal direction: ${dir}`);
}

// The direction the cursor should take on `cell`, given the one we'd
// prefer: the other direction if only that one has a clue. A square
// that isn't part of any word has neither, and keeps the preference.
function clueDirection(
  cell: Types.Cell,
  preferred: Types.Direction
): Types.Direction {
  const other = otherDirection(preferred);
  return !clueIn(cell, preferred) && clueIn(cell, other) ? other : preferred;
}

export function swapDirection(g: Game): GameUpdate {
  return {
    cursor: {
      direction: otherDirection(g.cursor.direction),
    },
  };
}

export function withPencil(_: Game, pencil: boolean): GameUpdate {
  return { cursor: { pencil: pencil } };
}

export function selectedSquare(g: Game): Types.LetterCell {
  const cell = cellAt(g.puzzle, g.cursor);
  if (cell.black) {
    throw new Error("Selected black cell!");
  }
  return cell;
}

// Walks from `start` (inclusive) in direction (dr, dc) and returns the
// first position for which `predicate` returns true. The predicate
// returns false to keep going, or null to give up; the walk also gives
// up at the edge of the grid.
function find(
  g: Game,
  start: Types.Position,
  dr: number,
  dc: number,
  predicate: (pos: Types.Position, sq: Types.Cell) => boolean | null
): Types.Position | null {
  const pos: Types.Position = { ...start };
  while (true) {
    if (
      pos.row < 0 ||
      pos.row >= g.puzzle.height ||
      pos.column < 0 ||
      pos.column >= g.puzzle.width
    ) {
      return null;
    }
    const found = predicate({ ...pos }, cellAt(g.puzzle, pos));
    if (found === null) {
      return null;
    }
    if (found) {
      return pos;
    }
    pos.row += dr;
    pos.column += dc;
  }
}

function clueIn(cell: Types.Cell, dir: Types.Direction): number {
  if (cell.black) {
    return 0;
  }
  return dir === Types.Direction.ACROSS ? cell.clueAcross : cell.clueDown;
}

// Like `find`, but walks only the word containing `start`, giving up
// at its end.
//
// A word is the run of cells sharing a clue number in that direction,
// so words end at bars in a barred grid as well as at blocks and the
// grid edge. A cell with no clue in that direction is a word by itself.
function findInWord(
  g: Game,
  start: Types.Position,
  dr: number,
  dc: number,
  predicate: (pos: Types.Position, sq: Types.LetterCell) => boolean
): Types.Position | null {
  const dir = dr ? Types.Direction.DOWN : Types.Direction.ACROSS;
  const first = cellAt(g.puzzle, start);
  if (first.black) {
    return null;
  }
  const clue = clueIn(first, dir);
  return find(g, start, dr, dc, (pos, sq) => {
    const atStart = pos.row === start.row && pos.column === start.column;
    if (sq.black || (!atStart && (!clue || clueIn(sq, dir) !== clue))) {
      return null;
    }
    return predicate(pos, sq);
  });
}

export function move(
  g: Game,
  dr: number,
  dc: number,
  inword?: boolean
): GameUpdate {
  const direction = dr ? Types.Direction.DOWN : Types.Direction.ACROSS;

  const row = g.cursor.row;
  const col = g.cursor.column;

  const dst = inword
    ? findInWord(
        g,
        g.cursor,
        dr,
        dc,
        (pos) => pos.row !== row || pos.column !== col
      )
    : find(g, { row: row + dr, column: col + dc }, dr, dc, (_, sq) => {
        return !sq.black;
      });

  if (!dst) return {};
  return { cursor: { ...dst, direction } };
}

export function selectSquare(g: Game, pos: Types.Position): GameUpdate {
  const cell = cellAt(g.puzzle, pos);
  if (!cell || cell.black) {
    return {};
  }
  return { cursor: pos };
}

export function selectClue(
  g: Game,
  { number, direction }: Types.SelectClueEvent
): GameUpdate {
  const pos = g.by_clue[number];
  if (pos) {
    return { cursor: { ...pos, direction } };
  }
  return {};
}

export function fillSquare(
  g: Game,
  text: string,
  at?: Types.Position
): GameUpdate {
  const key = packIndex(g.puzzle, at || g.cursor);
  const fill = g.fill.get(key);
  if (fill && fill.checked === Types.Checked.RIGHT) {
    return {};
  }
  const update = create(FillSchema, {
    clock: BigInt(g.clock + 1),
    nodes: [g.nodeID],
    cells: [
      {
        index: key,
        clock: BigInt(g.clock + 1),
        owner: 0,
        fill: text.replace(/\s/, ""),
        flags: g.cursor.pencil ? Fill_Flags.PENCIL : Fill_Flags.NONE,
      },
    ],
  });
  return {
    fill: update,
  };
}

function lastBlankInWord(
  g: Game,
  pos: Types.Position,
  dr: number,
  dc: number
): Types.Position | null {
  let prev = null;
  findInWord(g, pos, dr, dc, (pos) => {
    const fill = g.fill.get(packIndex(g.puzzle, pos));
    if (!fill || fill.fill === "") {
      prev = pos;
    }
    return false;
  });
  return prev;
}

function nextBlankInWord(
  g: Game,
  pos: Types.Position,
  dr: number,
  dc: number
): Types.Position | null {
  return findInWord(g, pos, dr, dc, (pos) => {
    const fill = g.fill.get(packIndex(g.puzzle, pos));
    return !fill || fill.fill === "";
  });
}

function cluesForDirection(g: Game, direction: Types.Direction): Types.Clue[] {
  return direction === Types.Direction.DOWN
    ? g.puzzle.down_clues
    : g.puzzle.across_clues;
}

interface clueSearch {
  direction: Types.Direction;
  clues: Types.Clue[];
  fromIndex: number;
  toIndex: number;
}

function findClue<T>(
  s: clueSearch,
  predicate: (direction: Types.Direction, clue: Types.Clue) => T | undefined
): T | undefined {
  let index = s.fromIndex;
  while (true) {
    const clue = s.clues[index];
    if (!clue) {
      throw new Error(`internal consistency error: no clue @ ${index}`);
    }
    const got = predicate(s.direction, clue);
    if (got) {
      return got;
    }
    if (index === s.toIndex) {
      return undefined;
    }
    if (index < s.toIndex) {
      index += 1;
    } else {
      index -= 1;
    }
  }
}

function nextClue(
  g: Game,
  pred: (
    direction: Types.Direction,
    clue: Types.Clue
  ) => Types.CursorUpdate | undefined,
  reverse?: boolean
): GameUpdate {
  const direction = g.cursor.direction;
  const firstClue = clueIn(selectedSquare(g), direction);
  const clues = cluesForDirection(g, direction);
  const otherClues = cluesForDirection(g, otherDirection(direction));
  const activeIndex = clues.findIndex((c) => c.number === firstClue);
  // The indices of the clues on either side of the cursor. A square
  // that isn't part of any word has no clue of its own, so there we use
  // its place among the starts of the words around it.
  let prev = activeIndex - 1;
  let next = activeIndex + 1;
  if (activeIndex < 0) {
    const here = packIndex(g.puzzle, g.cursor);
    next = clues.filter(
      (c) => packIndex(g.puzzle, g.by_clue[c.number]) < here
    ).length;
    prev = next - 1;
  }

  const other: clueSearch = {
    direction: otherDirection(direction),
    clues: otherClues,
    fromIndex: reverse ? otherClues.length - 1 : 0,
    toIndex: reverse ? 0 : otherClues.length - 1,
  };
  const last = clues.length - 1;
  const search: clueSearch[] = [];
  if (reverse) {
    if (prev >= 0) {
      search.push({ direction, clues, fromIndex: prev, toIndex: 0 });
    }
    search.push(other);
    if (prev < last) {
      search.push({ direction, clues, fromIndex: last, toIndex: prev + 1 });
    }
  } else {
    if (next <= last) {
      search.push({ direction, clues, fromIndex: next, toIndex: last });
    }
    search.push(other);
    if (next > 0) {
      search.push({ direction, clues, fromIndex: 0, toIndex: next - 1 });
    }
  }

  for (let i = 0; i < search.length; i++) {
    const sq = findClue(search[i], pred);
    if (sq) {
      return { cursor: { direction: search[i].direction, ...sq } };
    }
  }

  return {};
}

// Moves the cursor to the first blank square of the next (or, with
// `reverse`, the previous) clue that still has one, walking clues in
// puzzle order: through the rest of the current direction's clues,
// then the other direction's, wrapping around. Fully-filled words are
// skipped, unless every word is filled, in which case this steps to
// the start of the adjacent clue. This is what Tab / Shift-Tab and the
// clue bar's arrows do.
export function nextBlank(g: Game, reverse?: boolean): GameUpdate {
  const blank = nextClue(
    g,
    (direction, clue) => {
      const start = g.by_clue[clue.number];
      const { dr, dc } = directionToDelta(direction);
      return nextBlankInWord(g, start, dr, dc) ?? undefined;
    },
    reverse
  );
  if (blank.cursor) {
    return blank;
  }
  return nextClue(g, (_, clue) => g.by_clue[clue.number], reverse);
}

export function keypress(g: Game, text: string): GameUpdate {
  const oldFill = fillAt(g, g.cursor);
  const update = fillSquare(g, text);
  const cursor = g.cursor;

  const { dr, dc } = directionToDelta(g.cursor.direction);

  if (oldFill && oldFill.fill !== "") {
    return { ...update, ...move(g, dr, dc, true) };
  }

  // TODO(pref): this.state.profile.settingWithinWord !== "skip"
  const next = findInWord(g, cursor, dr, dc, (pos) => {
    if (pos.row === cursor.row && pos.column === cursor.column) {
      return false;
    }
    const fill = g.fill.get(packIndex(g.puzzle, pos));
    return !fill || fill.fill === "";
  });
  if (next) {
    return { ...update, cursor: next };
  }
  // At end-of-word, try wrapping to the beginning
  // TODO(pref): this.state.profile.settingEndWordBack
  const first = lastBlankInWord(g, cursor, -dr, -dc);
  if (
    first &&
    !(first.column === g.cursor.column && first.row === g.cursor.row)
  ) {
    return { ...update, cursor: first };
  }

  // This word is done; let's find the next one
  // TODO(pref): this.state.profile.settingEndWordNext
  return { ...update, ...nextBlank(g) };
}

export function deleteKey(g: Game): GameUpdate {
  const selected = fillAt(g, g.cursor);
  if (selected && selected.fill !== "") {
    return fillSquare(g, "");
  }
  const { dr, dc } = directionToDelta(g.cursor.direction);
  let update = move(g, -dr, -dc, true);
  if (
    !update.cursor ||
    (update.cursor.row === g.cursor.row &&
      update.cursor.column === g.cursor.column)
  ) {
    // Start of word, move backwards one clue
    update = nextClue(
      g,
      (direction, clue) => {
        const start = g.by_clue[clue.number];
        const { dr, dc } = directionToDelta(direction);
        let last = start;
        findInWord(g, start, dr, dc, (pos) => {
          last = pos;
          return false;
        });
        return last;
      },
      true
    );
  }
  const cursor = { ...g.cursor, ...(update.cursor || {}) };
  return { ...update, ...fillSquare(g, "", cursor) };
}

export enum Target {
  SQUARE = "square",
  WORD = "word",
  PUZZLE = "puzzle",
}

function eachTarget(
  g: Game,
  target: Target,
  cb: (
    idx: number,
    sq: Readonly<Types.LetterCell>,
    fill?: Readonly<Types.FillState>
  ) => void
): void {
  const active = selectedSquare(g);
  const clue = clueIn(active, g.cursor.direction);
  // A square with no clue is a word by itself.
  if (target === Target.SQUARE || (target === Target.WORD && !clue)) {
    const fill = fillAt(g, g.cursor);
    cb(packIndex(g.puzzle, g.cursor), active, fill);
    return;
  }
  const want: (sq: Types.LetterCell) => boolean =
    target === Target.PUZZLE
      ? () => true
      : (sq) => clueIn(sq, g.cursor.direction) === clue;
  g.puzzle.squares.forEach((sq, i) => {
    if (sq.black || !want(sq)) {
      return;
    }
    const fill = g.fill.get(i);
    cb(i, sq, fill);
  });
}

export function checkAnswers(g: Game, target: Target): GameUpdate {
  // A check is a read-only annotation: each cell in the delta carries its
  // existing (fill, clock, owner) unchanged, plus the check flags. At the
  // same clock the merge tie-breaks in the delta's favor, applying the
  // flags — but a concurrent write with a fresher clock wins the clock
  // comparison, so checking never needlessly clobbers another player's
  // edit. A cell checked *correct* still beats concurrent writes, via the
  // merge's CHECKED_RIGHT rule — that clobbering is by design.
  const newfill = create(FillSchema, {
    clock: BigInt(g.clock + 1),
  });
  const update: MutableGameUpdate = { fill: newfill };
  const nodes: { [id: string]: number } = {};

  eachTarget(g, target, (idx, sq, fill) => {
    if (!fill || fill.fill === "") {
      return;
    }
    let flags: number = Fill_Flags.DID_CHECK;
    if (fill.pencil) {
      flags |= Fill_Flags.PENCIL;
    }
    if (fill.fill === sq.fill) {
      flags |= Fill_Flags.CHECKED_RIGHT;
    } else {
      flags |= Fill_Flags.CHECKED_WRONG;
      if (!update.cursor) {
        const pos = unpackIndex(g.puzzle, idx);
        update.cursor = pos;
      }
    }
    let owner = nodes[fill.owner];
    if (owner === undefined) {
      owner = newfill.nodes.length;
      nodes[fill.owner] = owner;
      newfill.nodes.push(fill.owner);
    }
    newfill.cells.push(
      create(Fill_CellSchema, {
        index: idx,
        fill: fill.fill,
        clock: BigInt(fill.clock),
        owner,
        flags,
      })
    );
  });
  return update;
}

export function revealAnswers(g: Game, target: Target): GameUpdate {
  const newfill = create(FillSchema, {
    clock: BigInt(g.clock + 1),
    nodes: [g.nodeID],
  });
  const update: GameUpdate = { fill: newfill };

  eachTarget(g, target, (idx, sq) => {
    newfill.cells.push(
      create(Fill_CellSchema, {
        index: idx,
        fill: sq.fill,
        clock: BigInt(g.clock + 1),
        owner: 0,
        flags: Fill_Flags.DID_REVEAL | Fill_Flags.CHECKED_RIGHT,
      })
    );
  });
  return update;
}
