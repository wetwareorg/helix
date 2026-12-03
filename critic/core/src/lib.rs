//! `join-semilattice::DAH`: a directed acyclic hypergraph under set-union join.
//! Byte contract: wetwareorg/catalog `systems/dah-2.md` (`%og-dah/1`).
#![no_std]
extern crate alloc;
pub mod git;

use alloc::collections::{BTreeMap, BTreeSet};
use alloc::vec::Vec;
use sha2::{Digest, Sha256};

pub type Hash = [u8; 32];
pub const VERSION: u32 = 2;
pub const OX_LEN: usize = 112;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Vertex<'a> {
    pub id: &'a str,
    pub rank: u64,
    pub payload_hash: Hash,
}

/// A directed hyperedge `sources → targets`: one edge joining two vertex sets.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Hyperedge<'a> {
    pub label: &'a str,
    pub sources: Vec<Hash>,
    pub targets: Vec<Hash>,
    pub proof_hash: Hash,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    RankViolation,
    EmptySources,
    EmptyTargets,
    UnknownVertex,
    UnsortedOrDup,
}

fn lp(h: &mut Sha256, b: &[u8]) {
    h.update((b.len() as u32).to_be_bytes());
    h.update(b);
}

fn lp_list32<'a>(h: &mut Sha256, xs: impl ExactSizeIterator<Item = &'a Hash>) {
    h.update((xs.len() as u32).to_be_bytes());
    for x in xs {
        h.update(x);
    }
}

pub fn vid(v: &Vertex) -> Hash {
    let mut h = Sha256::new();
    h.update(b"og-dah-v/1\0");
    lp(&mut h, v.id.as_bytes());
    h.update(v.rank.to_be_bytes());
    h.update(v.payload_hash);
    h.finalize().into()
}

pub fn eid(e: &Hyperedge) -> Hash {
    let mut h = Sha256::new();
    h.update(b"og-dah-e/1\0");
    lp(&mut h, e.label.as_bytes());
    lp_list32(&mut h, e.sources.iter());
    lp_list32(&mut h, e.targets.iter());
    h.update(e.proof_hash);
    h.finalize().into()
}

/// Content-addressed DAH state: `vid → rank` and the set of `eid`s.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Dah {
    pub vertices: BTreeMap<Hash, u64>,
    pub edges: BTreeSet<Hash>,
}

impl Dah {
    pub fn add_vertex(&mut self, v: &Vertex) -> Hash {
        let id = vid(v);
        self.vertices.insert(id, v.rank);
        id
    }

    /// Admits a hyperedge only if every vertex exists and rank strictly rises from
    /// every source to every target (D1–D4), so no directed hyperpath can close a cycle.
    pub fn add_edge(&mut self, e: &Hyperedge) -> Result<Hash, Refusal> {
        if e.sources.is_empty() {
            return Err(Refusal::EmptySources);
        }
        if e.targets.is_empty() {
            return Err(Refusal::EmptyTargets);
        }
        if !strictly_ascending(&e.sources) || !strictly_ascending(&e.targets) {
            return Err(Refusal::UnsortedOrDup);
        }
        let rank = |x: &Hash| self.vertices.get(x).copied().ok_or(Refusal::UnknownVertex);
        let mut max_src = 0;
        for s in &e.sources {
            max_src = max_src.max(rank(s)?);
        }
        for t in &e.targets {
            if rank(t)? <= max_src {
                return Err(Refusal::RankViolation);
            }
        }
        let id = eid(e);
        self.edges.insert(id);
        Ok(id)
    }

    /// `⊔`: set union by content address. Associative, commutative, idempotent; a `vid`
    /// carries its rank, so the union of two rank-monotone DAHs stays acyclic.
    pub fn join(&self, other: &Dah) -> Dah {
        let mut out = self.clone();
        out.vertices.extend(other.vertices.iter().map(|(k, v)| (*k, *v)));
        out.edges.extend(other.edges.iter().copied());
        out
    }

    pub fn root(&self) -> Hash {
        let mut h = Sha256::new();
        h.update(b"og-dah-root/1\0");
        lp_list32(&mut h, self.vertices.keys());
        lp_list32(&mut h, self.edges.iter());
        h.finalize().into()
    }

    pub fn max_rank(&self) -> u64 {
        self.vertices.values().copied().max().unwrap_or(0)
    }
}

fn strictly_ascending(xs: &[Hash]) -> bool {
    xs.windows(2).all(|w| w[0] < w[1])
}

/// The 112-byte public `O(x)`; the private `O_top` witness never leaves the prover.
pub fn ox(observer_tag: u32, prev: &Dah, delta: &Dah) -> [u8; OX_LEN] {
    let next = prev.join(delta);
    let mut out = [0u8; OX_LEN];
    out[0..4].copy_from_slice(&VERSION.to_be_bytes());
    out[4..8].copy_from_slice(&observer_tag.to_be_bytes());
    out[8..40].copy_from_slice(&prev.root());
    out[40..72].copy_from_slice(&delta.root());
    out[72..104].copy_from_slice(&next.root());
    out[104..112].copy_from_slice(&next.max_rank().to_be_bytes());
    out
}

pub fn sha256(b: &[u8]) -> Hash {
    Sha256::digest(b).into()
}
