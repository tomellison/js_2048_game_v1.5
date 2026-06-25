//! 2048 game core — a faithful, dependency-free Rust port of the v1 JavaScript
//! `Game` class. It owns all board state, scoring, and status, and is entirely
//! renderer-agnostic so the wgpu/WGSL "liquid glass" front-end (the `app` crate)
//! can drive it without any coupling.
//!
//! Correctness mirrors the v1 design's Properties 1–13. RNG is isolated behind a
//! small seedable xorshift so tests are fully deterministic.

pub const SIZE: usize = 4;

/// Row-major 4x4 board. `0` means empty; every other cell is a power of two ≥ 2.
pub type Board = [[u32; SIZE]; SIZE];

/// The four game phases.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Status {
    Idle,
    Playing,
    Win,
    Lose,
}

/// A directional move.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Direction {
    Left,
    Right,
    Up,
    Down,
}

/// Small seedable PRNG (xorshift64*), so spawning is deterministic in tests.
#[derive(Clone, Copy, Debug)]
pub struct Rng {
    state: u64,
}

impl Rng {
    pub fn new(seed: u64) -> Self {
        // Avoid the zero fixed-point of xorshift.
        Rng {
            state: if seed == 0 { 0x9E37_79B9_7F4A_7C15 } else { seed },
        }
    }

    fn next_u64(&mut self) -> u64 {
        let mut x = self.state;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.state = x;
        x.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }

    /// Uniform integer in `[0, n)`.
    fn below(&mut self, n: usize) -> usize {
        (self.next_u64() % n as u64) as usize
    }

    /// Uniform float in `[0, 1)`.
    fn unit(&mut self) -> f64 {
        // Top 53 bits → an f64 mantissa.
        ((self.next_u64() >> 11) as f64) / ((1u64 << 53) as f64)
    }
}

fn empty_board() -> Board {
    [[0; SIZE]; SIZE]
}

fn transpose(b: &Board) -> Board {
    let mut out = empty_board();
    for r in 0..SIZE {
        for c in 0..SIZE {
            out[c][r] = b[r][c];
        }
    }
    out
}

fn reverse_rows(b: &Board) -> Board {
    let mut out = *b;
    for row in out.iter_mut() {
        row.reverse();
    }
    out
}

/// Slide + merge a single row toward the left (move-direction) edge.
///
/// Drops zeros so tiles slide to the edge, merges equal neighbours once while
/// scanning from the edge inward, never merges a produced tile twice, and pads
/// the result back to the board width with trailing zeros. Returns the new row
/// and the score gained (sum of the values of the tiles produced by merges).
fn compress_merge_left(row: [u32; SIZE]) -> ([u32; SIZE], u64) {
    let mut tiles: Vec<u32> = row.iter().copied().filter(|&v| v != 0).collect();
    let mut result = [0u32; SIZE];
    let mut idx = 0usize;
    let mut gained = 0u64;
    let mut i = 0usize;

    while i < tiles.len() {
        if i + 1 < tiles.len() && tiles[i] == tiles[i + 1] {
            let merged = tiles[i] * 2;
            result[idx] = merged;
            gained += merged as u64;
            idx += 1;
            i += 2;
        } else {
            result[idx] = tiles[i];
            idx += 1;
            i += 1;
        }
    }

    // Silence the "never read after final write" lint without changing behaviour.
    let _ = &mut tiles;
    (result, gained)
}

/// Transform the board so `dir` reduces to a leftward compress/merge.
fn transform(b: &Board, dir: Direction) -> Board {
    match dir {
        Direction::Left => *b,
        Direction::Right => reverse_rows(b),
        Direction::Up => transpose(b),
        Direction::Down => reverse_rows(&transpose(b)),
    }
}

/// Invert [`transform`].
fn untransform(b: &Board, dir: Direction) -> Board {
    match dir {
        Direction::Left => *b,
        Direction::Right => reverse_rows(b),
        Direction::Up => transpose(b),
        Direction::Down => transpose(&reverse_rows(b)),
    }
}

/// The 2048 game: board state, score, status, and an isolated RNG.
#[derive(Clone, Debug)]
pub struct Game {
    board: Board,
    initial_state: Board,
    score: u64,
    status: Status,
    rng: Rng,
}

impl Game {
    /// Create a game, seeding the RNG from the system clock. Pass `Some(board)`
    /// to seed the initial state, or `None` for an empty board.
    pub fn new(initial: Option<Board>) -> Self {
        Self::with_seed(initial, seed_from_time())
    }

    /// Create a game with an explicit RNG seed (deterministic — used in tests).
    pub fn with_seed(initial: Option<Board>, seed: u64) -> Self {
        let init = initial.unwrap_or_else(empty_board);
        Game {
            board: init,
            initial_state: init,
            score: 0,
            status: Status::Idle,
            rng: Rng::new(seed),
        }
    }

    /// Current board (a copy — mutating it cannot affect the game).
    pub fn state(&self) -> Board {
        self.board
    }

    pub fn score(&self) -> u64 {
        self.score
    }

    pub fn status(&self) -> Status {
        self.status
    }

    /// Start a new game: status → playing, score 0, two random tiles placed.
    pub fn start(&mut self) {
        self.status = Status::Playing;
        self.score = 0;
        self.add_random_tile();
        self.add_random_tile();
    }

    /// Reset to the constructor's initial state (score 0, status idle).
    pub fn restart(&mut self) {
        self.board = self.initial_state;
        self.score = 0;
        self.status = Status::Idle;
    }

    pub fn move_left(&mut self) {
        self.apply(Direction::Left);
    }

    pub fn move_right(&mut self) {
        self.apply(Direction::Right);
    }

    pub fn move_up(&mut self) {
        self.apply(Direction::Up);
    }

    pub fn move_down(&mut self) {
        self.apply(Direction::Down);
    }

    /// Perform a move. Ignored unless playing. Only an effective move (one that
    /// changes the board) commits score, spawns a tile, and re-evaluates status.
    /// The spawn happens BEFORE status evaluation (load-bearing for lose checks).
    fn apply(&mut self, dir: Direction) {
        if self.status != Status::Playing {
            return;
        }

        let before = self.board;
        let mut working = transform(&self.board, dir);
        let mut gained = 0u64;
        for row in working.iter_mut() {
            let (merged, g) = compress_merge_left(*row);
            *row = merged;
            gained += g;
        }
        let working = untransform(&working, dir);

        if working == before {
            return; // not an effective move
        }

        self.board = working;
        self.score += gained;
        self.add_random_tile();
        self.update_status();
    }

    /// Place one tile (2 at 90%, 4 at 10%) in a uniformly chosen empty cell.
    fn add_random_tile(&mut self) {
        let mut empties: Vec<(usize, usize)> = Vec::new();
        for r in 0..SIZE {
            for c in 0..SIZE {
                if self.board[r][c] == 0 {
                    empties.push((r, c));
                }
            }
        }
        if empties.is_empty() {
            return;
        }
        let (r, c) = empties[self.rng.below(empties.len())];
        self.board[r][c] = if self.rng.unit() < 0.1 { 4 } else { 2 };
    }

    fn update_status(&mut self) {
        for r in 0..SIZE {
            for c in 0..SIZE {
                if self.board[r][c] == 2048 {
                    self.status = Status::Win;
                    return;
                }
            }
        }
        if self.has_empty_cell() || self.can_merge_anywhere() {
            self.status = Status::Playing;
        } else {
            self.status = Status::Lose;
        }
    }

    fn has_empty_cell(&self) -> bool {
        self.board.iter().any(|row| row.iter().any(|&v| v == 0))
    }

    fn can_merge_anywhere(&self) -> bool {
        for r in 0..SIZE {
            for c in 0..SIZE {
                let v = self.board[r][c];
                if v == 0 {
                    continue;
                }
                if c + 1 < SIZE && self.board[r][c + 1] == v {
                    return true;
                }
                if r + 1 < SIZE && self.board[r + 1][c] == v {
                    return true;
                }
            }
        }
        false
    }
}

fn seed_from_time() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0x1234_5678_9ABC_DEF0)
}

// =============================================================================
// Tests — port of the v1 unit suite + Properties 1–13 (all deterministic).
// In-module so they can drive private state (board/status) like the JS tests
// set `game.status = 'playing'` on a seeded board.
// =============================================================================
#[cfg(test)]
mod tests {
    use super::*;

    /// Tiny seeded generator for property-style tests (mirrors the JS LCG loops).
    struct Gen {
        s: u64,
    }
    impl Gen {
        fn new(seed: u64) -> Self {
            Gen { s: seed | 1 }
        }
        fn next(&mut self) -> u64 {
            // SplitMix64.
            self.s = self.s.wrapping_add(0x9E37_79B9_7F4A_7C15);
            let mut z = self.s;
            z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
            z ^ (z >> 31)
        }
        fn below(&mut self, n: usize) -> usize {
            (self.next() % n as u64) as usize
        }
    }

    const POWERS: [u32; 12] = [0, 0, 0, 2, 4, 8, 16, 32, 64, 128, 256, 512];

    fn gen_board(g: &mut Gen) -> Board {
        let mut b = empty_board();
        for r in 0..SIZE {
            for c in 0..SIZE {
                b[r][c] = POWERS[g.below(POWERS.len())];
            }
        }
        b
    }

    fn nonzero(b: &Board) -> usize {
        b.iter().flatten().filter(|&&v| v != 0).count()
    }

    fn sum(b: &Board) -> u64 {
        b.iter().flatten().map(|&v| v as u64).sum()
    }

    fn slide_merge_only(b: &Board, dir: Direction) -> Board {
        let mut w = transform(b, dir);
        for row in w.iter_mut() {
            *row = compress_merge_left(*row).0;
        }
        untransform(&w, dir)
    }

    fn is_pow2_ge2(v: u32) -> bool {
        v >= 2 && (v & (v - 1)) == 0
    }

    const MOVES: [Direction; 4] = [
        Direction::Left,
        Direction::Right,
        Direction::Up,
        Direction::Down,
    ];

    fn do_move(g: &mut Game, d: Direction) {
        match d {
            Direction::Left => g.move_left(),
            Direction::Right => g.move_right(),
            Direction::Up => g.move_up(),
            Direction::Down => g.move_down(),
        }
    }

    // --- API / lifecycle ----------------------------------------------------

    #[test]
    fn defaults_are_idle_empty_zero() {
        let g = Game::new(None);
        assert_eq!(g.state(), empty_board());
        assert_eq!(g.score(), 0);
        assert_eq!(g.status(), Status::Idle);
    }

    #[test]
    fn start_places_two_tiles_and_plays() {
        let mut g = Game::with_seed(None, 42);
        g.start();
        assert_eq!(g.status(), Status::Playing);
        assert_eq!(g.score(), 0);
        assert_eq!(nonzero(&g.state()), 2);
        for &v in g.state().iter().flatten() {
            assert!(v == 0 || v == 2 || v == 4);
        }
    }

    #[test]
    fn constructor_deep_copies_initial_state() {
        let init = [[2, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]];
        let mut g = Game::with_seed(Some(init), 1);
        g.status = Status::Playing;
        g.board[0][0] = 999; // mutate working board
        g.restart();
        assert_eq!(g.state(), init); // initial_state untouched
    }

    // --- Exact slide / merge mechanics --------------------------------------

    #[test]
    fn compress_merge_cases() {
        assert_eq!(compress_merge_left([2, 2, 2, 2]), ([4, 4, 0, 0], 8));
        assert_eq!(compress_merge_left([2, 2, 2, 0]), ([4, 2, 0, 0], 4));
        assert_eq!(compress_merge_left([4, 4, 4, 4]), ([8, 8, 0, 0], 16));
        assert_eq!(compress_merge_left([2, 2, 4, 4]), ([4, 8, 0, 0], 12));
        assert_eq!(compress_merge_left([2, 0, 2, 0]), ([4, 0, 0, 0], 4));
        assert_eq!(compress_merge_left([0, 0, 0, 0]), ([0, 0, 0, 0], 0));
    }

    // --- Property 2: powers of two only -------------------------------------

    #[test]
    fn prop_powers_of_two_only() {
        let mut g = Gen::new(0x2048);
        for _ in 0..200 {
            let mut game = Game::with_seed(Some(gen_board(&mut g)), g.next());
            game.status = Status::Playing;
            for step in 0..30 {
                do_move(&mut game, MOVES[step % 4]);
                for &v in game.state().iter().flatten() {
                    assert!(v == 0 || is_pow2_ge2(v), "bad cell {}", v);
                }
            }
        }
    }

    // --- Property 5: no double merge (line merge count bound) ----------------

    #[test]
    fn prop_no_double_merge() {
        let mut g = Gen::new(5);
        for _ in 0..300 {
            let row = [
                POWERS[g.below(POWERS.len())],
                POWERS[g.below(POWERS.len())],
                POWERS[g.below(POWERS.len())],
                POWERS[g.below(POWERS.len())],
            ];
            let nz = row.iter().filter(|&&v| v != 0).count();
            let (out, _) = compress_merge_left(row);
            let out_nz = out.iter().filter(|&&v| v != 0).count();
            // Each merge removes exactly one tile, so merges = nz - out_nz.
            let merges = nz - out_nz;
            assert!(merges <= nz / 2, "too many merges in a line");
        }
    }

    // --- Property 6: effective-move gating ----------------------------------

    #[test]
    fn prop_effective_move_gating() {
        let mut g = Gen::new(0xC0FFEE);
        let mut seen_ineffective = 0;
        for _ in 0..300 {
            let board = gen_board(&mut g);
            let mut game = Game::with_seed(Some(board), g.next());
            game.status = Status::Playing;
            let dir = MOVES[g.below(4)];
            let before = game.state();
            let score_before = game.score();
            let nz_before = nonzero(&before);
            do_move(&mut game, dir);
            if game.state() == before {
                seen_ineffective += 1;
                assert_eq!(game.score(), score_before);
                assert_eq!(game.status(), Status::Playing);
                assert_eq!(nonzero(&game.state()), nz_before); // no spawn
            }
        }
        assert!(seen_ineffective > 0);
    }

    // --- Property 7: spawn exactly one (+ Property 4 score correctness) ------

    #[test]
    fn prop_spawn_exactly_one_and_score() {
        let mut g = Gen::new(0x07ADE1);
        let mut seen_effective = 0;
        for _ in 0..400 {
            let board = gen_board(&mut g);
            let dir = MOVES[g.below(4)];
            let merged = slide_merge_only(&board, dir);
            let effective = merged != board;

            let mut game = Game::with_seed(Some(board), g.next() | 1);
            game.status = Status::Playing;
            let score_before = game.score();
            do_move(&mut game, dir);

            // Independent expected gain from the pre-move board.
            let mut expected_gain = 0u64;
            let mut w = transform(&board, dir);
            for row in w.iter_mut() {
                expected_gain += compress_merge_left(*row).1;
            }

            if effective {
                seen_effective += 1;
                assert_eq!(nonzero(&game.state()), nonzero(&merged) + 1);
                // exactly one differing cell vs the slide/merge-only board
                let mut diffs = 0;
                for r in 0..SIZE {
                    for c in 0..SIZE {
                        if game.state()[r][c] != merged[r][c] {
                            diffs += 1;
                            assert_eq!(merged[r][c], 0);
                            let v = game.state()[r][c];
                            assert!(v == 2 || v == 4);
                        }
                    }
                }
                assert_eq!(diffs, 1);
                assert_eq!(game.score() - score_before, expected_gain);
            } else {
                assert_eq!(game.score(), score_before);
            }
        }
        assert!(seen_effective > 0);
    }

    // --- Property 9: direction symmetry (slide/merge-only) ------------------

    #[test]
    fn prop_direction_symmetry() {
        let mut g = Gen::new(0x59117);
        for _ in 0..200 {
            let b = gen_board(&mut g);
            // left == fliplr(right(fliplr(b)))
            let left = slide_merge_only(&b, Direction::Left);
            let right_m = slide_merge_only(&reverse_rows(&b), Direction::Right);
            assert_eq!(left, reverse_rows(&right_m));
            // up == transpose(left(transpose(b)))
            let up = slide_merge_only(&b, Direction::Up);
            let left_t = slide_merge_only(&transpose(&b), Direction::Left);
            assert_eq!(up, transpose(&left_t));
        }
    }

    // --- Property 10: idempotent blocked move -------------------------------

    #[test]
    fn prop_idempotent_blocked_move() {
        // A left-packed, non-mergeable row board: moveLeft is a guaranteed no-op.
        let board = [
            [2, 4, 8, 16],
            [4, 8, 16, 32],
            [8, 16, 32, 64],
            [16, 32, 64, 128],
        ];
        let mut game = Game::with_seed(Some(board), 7);
        game.status = Status::Playing;
        game.move_left();
        let snap = game.state();
        let score = game.score();
        game.move_left();
        assert_eq!(game.state(), snap);
        assert_eq!(game.score(), score);
    }

    // --- Property 1 / 11: tile-sum conservation outside the spawn -----------

    #[test]
    fn prop_sum_conservation_outside_spawn() {
        let mut g = Gen::new(0xABCDEF);
        for _ in 0..300 {
            let board = gen_board(&mut g);
            let dir = MOVES[g.below(4)];
            let merged = slide_merge_only(&board, dir);
            // slide/merge alone conserves the tile sum.
            assert_eq!(sum(&merged), sum(&board));
            assert!(nonzero(&merged) <= nonzero(&board));

            let mut game = Game::with_seed(Some(board), g.next() | 1);
            game.status = Status::Playing;
            do_move(&mut game, dir);
            if merged != board {
                // only change beyond the merge is the spawned 2 or 4.
                let delta = sum(&game.state()) - sum(&board);
                assert!(delta == 2 || delta == 4);
            }
        }
    }

    // --- Property 11: win latches -------------------------------------------

    #[test]
    fn prop_win_latches() {
        let board = [
            [1024, 1024, 0, 0],
            [0, 0, 0, 0],
            [0, 0, 0, 0],
            [0, 0, 0, 0],
        ];
        let mut game = Game::with_seed(Some(board), 3);
        game.status = Status::Playing;
        game.move_left(); // merges 1024+1024 -> 2048
        assert_eq!(game.status(), Status::Win);
        let at_win = game.state();
        let score_win = game.score();
        for d in MOVES {
            do_move(&mut game, d);
            assert_eq!(game.status(), Status::Win);
            assert_eq!(game.state(), at_win);
            assert_eq!(game.score(), score_win);
        }
        game.restart();
        assert_eq!(game.status(), Status::Idle);
    }

    // --- Property 12: lose correctness --------------------------------------

    #[test]
    fn prop_lose_correctness() {
        // Full board, no adjacent equals anywhere -> a move is a no-op, and once
        // status is evaluated on such a board it must be Lose.
        let board = [
            [2, 4, 8, 4],
            [4, 2, 4, 2],
            [2, 4, 8, 4],
            [4, 2, 4, 2],
        ];
        let mut game = Game::with_seed(Some(board), 9);
        game.status = Status::Playing;
        game.update_status();
        assert_eq!(game.status(), Status::Lose);

        // A full board WITH a mergeable pair must stay Playing.
        let board2 = [
            [2, 2, 8, 4],
            [4, 8, 16, 2],
            [2, 16, 8, 4],
            [4, 2, 4, 8],
        ];
        let mut g2 = Game::with_seed(Some(board2), 9);
        g2.status = Status::Playing;
        g2.update_status();
        assert_eq!(g2.status(), Status::Playing);
    }

    // --- Property 13: restart fidelity --------------------------------------

    #[test]
    fn prop_restart_fidelity() {
        let mut g = Gen::new(0xFEED);
        for _ in 0..100 {
            let init = gen_board(&mut g);
            let mut game = Game::with_seed(Some(init), g.next() | 1);
            game.status = Status::Playing;
            for s in 0..12 {
                do_move(&mut game, MOVES[s % 4]);
            }
            game.restart();
            assert_eq!(game.state(), init);
            assert_eq!(game.score(), 0);
            assert_eq!(game.status(), Status::Idle);
        }
    }

    // --- Property 8: spawn probability (real-ish RNG, tolerance-bounded) ----

    #[test]
    fn prop_spawn_probability() {
        // Sample tiles produced by start() on empty boards across many seeds.
        let mut twos = 0u64;
        let mut fours = 0u64;
        for seed in 1..=4000u64 {
            let mut game = Game::with_seed(None, seed.wrapping_mul(0x9E37_79B9));
            game.start();
            for &v in game.state().iter().flatten() {
                match v {
                    2 => twos += 1,
                    4 => fours += 1,
                    0 => {}
                    other => panic!("unexpected spawn {}", other),
                }
            }
        }
        let total = (twos + fours) as f64;
        let four_ratio = fours as f64 / total;
        assert!(
            (four_ratio - 0.1).abs() < 0.03,
            "four ratio {} out of tolerance",
            four_ratio
        );
    }
}
