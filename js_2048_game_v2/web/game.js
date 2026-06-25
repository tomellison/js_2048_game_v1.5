// ES-module port of the 2048 core (same rules as twenty48_core / v1 Game class).
// Pure logic, no DOM — the WebGPU host drives it.

export const SIZE = 4;
export const Status = Object.freeze({
  Idle: 0,
  Playing: 1,
  Win: 2,
  Lose: 3,
});

function emptyBoard() {
  return Array.from({ length: SIZE }, () => Array.from({ length: SIZE }, () => 0));
}

function deepCopy(b) {
  return b.map((row) => [...row]);
}

function transpose(b) {
  const out = emptyBoard();
  for (let r = 0; r < SIZE; r++) {
    for (let c = 0; c < SIZE; c++) out[c][r] = b[r][c];
  }
  return out;
}

function reverseRows(b) {
  return b.map((row) => [...row].reverse());
}

function compressMergeLeft(row) {
  const tiles = row.filter((v) => v !== 0);
  const result = [];
  let gained = 0;
  let i = 0;
  while (i < tiles.length) {
    if (i + 1 < tiles.length && tiles[i] === tiles[i + 1]) {
      const merged = tiles[i] * 2;
      result.push(merged);
      gained += merged;
      i += 2;
    } else {
      result.push(tiles[i]);
      i += 1;
    }
  }
  while (result.length < SIZE) result.push(0);
  return { row: result, gained };
}

function transform(b, dir) {
  switch (dir) {
    case 'right':
      return reverseRows(b);
    case 'up':
      return transpose(b);
    case 'down':
      return reverseRows(transpose(b));
    default:
      return deepCopy(b);
  }
}

function untransform(b, dir) {
  switch (dir) {
    case 'right':
      return reverseRows(b);
    case 'up':
      return transpose(b);
    case 'down':
      return transpose(reverseRows(b));
    default:
      return b;
  }
}

export class Game {
  constructor(initialState) {
    this.initialState = initialState ? deepCopy(initialState) : emptyBoard();
    this.board = deepCopy(this.initialState);
    this.score = 0;
    this.status = Status.Idle;
  }

  getState() {
    return this.board;
  }

  getScore() {
    return this.score;
  }

  getStatus() {
    return this.status;
  }

  start() {
    this.status = Status.Playing;
    this.score = 0;
    this.#addRandomTile();
    this.#addRandomTile();
  }

  restart() {
    this.board = deepCopy(this.initialState);
    this.score = 0;
    this.status = Status.Idle;
  }

  moveLeft() {
    this.#move('left');
  }

  moveRight() {
    this.#move('right');
  }

  moveUp() {
    this.#move('up');
  }

  moveDown() {
    this.#move('down');
  }

  #move(dir) {
    if (this.status !== Status.Playing) return;
    const before = JSON.stringify(this.board);
    let working = transform(this.board, dir);
    let gained = 0;
    working = working.map((row) => {
      const m = compressMergeLeft(row);
      gained += m.gained;
      return m.row;
    });
    working = untransform(working, dir);
    if (JSON.stringify(working) === before) return;
    this.board = working;
    this.score += gained;
    this.#addRandomTile();
    this.#updateStatus();
  }

  #addRandomTile() {
    const empties = [];
    for (let r = 0; r < SIZE; r++) {
      for (let c = 0; c < SIZE; c++) {
        if (this.board[r][c] === 0) empties.push([r, c]);
      }
    }
    if (empties.length === 0) return;
    const [r, c] = empties[Math.floor(Math.random() * empties.length)];
    this.board[r][c] = Math.random() < 0.1 ? 4 : 2;
  }

  #updateStatus() {
    for (let r = 0; r < SIZE; r++) {
      for (let c = 0; c < SIZE; c++) {
        if (this.board[r][c] === 2048) {
          this.status = Status.Win;
          return;
        }
      }
    }
    if (this.#hasEmptyCell() || this.#canMergeAnywhere()) {
      this.status = Status.Playing;
    } else {
      this.status = Status.Lose;
    }
  }

  #hasEmptyCell() {
    return this.board.some((row) => row.some((v) => v === 0));
  }

  #canMergeAnywhere() {
    for (let r = 0; r < SIZE; r++) {
      for (let c = 0; c < SIZE; c++) {
        const v = this.board[r][c];
        if (v === 0) continue;
        if (c + 1 < SIZE && this.board[r][c + 1] === v) return true;
        if (r + 1 < SIZE && this.board[r + 1][c] === v) return true;
      }
    }
    return false;
  }
}
