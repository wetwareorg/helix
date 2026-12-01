//! SP1 RV32IM Critic guest entrypoint.
//!
//! When built for `riscv32im-succinct-zkvm-elf` with `sp1-zkvm`, this program reads the
//! private `O_top` witness (`prev`, `delta`), verifies `join-semilattice::DAH` invariants
//! via `dah_core`, and commits only the 112-byte public `O(x)` slice.
//! Private `O_top` witnesses never leave the local/CI prover.

use dah_core::{ox, Dah, OX_LEN};

pub fn run_guest(observer_tag: u32, prev: &Dah, delta: &Dah) -> [u8; OX_LEN] {
    ox(observer_tag, prev, delta)
}

fn main() {
    let out = run_guest(1, &Dah::default(), &Dah::default());
    assert_eq!(out.len(), OX_LEN);
}
