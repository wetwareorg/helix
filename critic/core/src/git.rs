use crate::Hash;
use alloc::{collections::BTreeMap, string::String, vec::Vec};
use serde::Deserialize;

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Vertex {
    pub id: String,
    pub rank: u64,
    #[serde(deserialize_with = "hash_hex")]
    pub payload: Hash,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Ref {
    #[serde(deserialize_with = "hash_hex")]
    pub vid: Hash,
    pub rank: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Edge {
    pub label: String,
    pub src: Vec<Ref>,
    pub tgt: Vec<Ref>,
    #[serde(deserialize_with = "hash_hex")]
    pub proof: Hash,
}

#[derive(Clone, Default, Debug, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Graph {
    pub vertices: Vec<Vertex>,
    pub edges: Vec<Edge>,
}

fn hash_hex<'de, D: serde::Deserializer<'de>>(de: D) -> Result<Hash, D::Error> {
    use serde::de::Error;
    let s = String::deserialize(de)?;
    let nibble = |c| match c {
        b'0'..=b'9' => Some(c - b'0'),
        b'a'..=b'f' => Some(c - b'a' + 10),
        _ => None,
    };
    if s.len() != 64 {
        return Err(D::Error::custom("invalid hash length"));
    }
    let mut bytes = [0; 32];
    for (out, pair) in bytes.iter_mut().zip(s.as_bytes().chunks_exact(2)) {
        let hi = nibble(pair[0]).ok_or_else(|| D::Error::custom("invalid hex"))?;
        let lo = nibble(pair[1]).ok_or_else(|| D::Error::custom("invalid hex"))?;
        *out = hi * 16 + lo;
    }
    Ok(bytes)
}

pub type Refusal = &'static str;

fn b3(tag: &[u8], parts: &[&[u8]]) -> Hash {
    let mut h = blake3::Hasher::new();
    h.update(tag);
    for part in parts {
        h.update(part);
    }
    *h.finalize().as_bytes()
}

pub fn vid(v: &Vertex) -> Result<Hash, Refusal> {
    let id = v.id.as_bytes();
    if id.is_empty() || id.len() > 128
        || !id.iter().all(|c| c.is_ascii_alphanumeric() || b"_.:/-".contains(c))
    {
        return Err("bad_id");
    }
    Ok(b3(b"git-v/1\0", &[&(id.len() as u32).to_be_bytes(), id, &v.rank.to_be_bytes(), &v.payload]))
}

pub fn eid(e: &Edge) -> Hash {
    let mut h = blake3::Hasher::new();
    h.update(b"git-e/1\0");
    h.update(&(e.label.len() as u32).to_be_bytes());
    h.update(e.label.as_bytes());
    for side in [&e.src, &e.tgt] {
        let mut side = side.clone();
        side.sort_by_key(|r| r.vid);
        h.update(&(side.len() as u32).to_be_bytes());
        for r in side {
            h.update(&r.vid);
            h.update(&r.rank.to_be_bytes());
        }
    }
    h.update(&e.proof);
    *h.finalize().as_bytes()
}

pub fn trie(mut keys: Vec<Hash>) -> Hash {
    fn node(keys: &[Hash], mut depth: usize) -> Hash {
        match keys {
            [] => [0; 32],
            [key] => b3(b"git-leaf/1\0", &[key]),
            _ => {
                let bit = |key: &Hash, d: usize| (key[d / 8] >> (7 - d % 8)) & 1;
                while bit(&keys[0], depth) == bit(keys.last().unwrap(), depth) {
                    depth += 1;
                }
                let split = keys.partition_point(|key| bit(key, depth) == 0);
                b3(b"git-node/1\0", &[&node(&keys[..split], depth + 1), &node(&keys[split..], depth + 1)])
            }
        }
    }
    keys.sort_unstable();
    keys.dedup();
    node(&keys, 0)
}

pub fn root(graph: &Graph) -> Result<Hash, Refusal> {
    let v = graph.vertices.iter().map(vid).collect::<Result<Vec<_>, _>>()?;
    let e = graph.edges.iter().map(eid).collect();
    Ok(b3(b"git-root/1\0", &[&trie(v), &trie(e)]))
}

pub fn join(left: &Graph, right: &Graph) -> Result<Graph, Refusal> {
    join_with(left, right, vid, eid)
}

fn join_with(
    left: &Graph,
    right: &Graph,
    identify_vertex: impl Fn(&Vertex) -> Result<Hash, Refusal>,
    identify_edge: impl Fn(&Edge) -> Hash,
) -> Result<Graph, Refusal> {
    let mut vertices = BTreeMap::new();
    for v in left.vertices.iter().chain(&right.vertices) {
        if vertices.insert(identify_vertex(v)?, v).is_some_and(|prior| prior != v) {
            return Err("collision");
        }
    }
    let mut edges = BTreeMap::new();
    for e in left.edges.iter().chain(&right.edges) {
        if e.src.is_empty() {
            return Err("empty_sources");
        }
        if e.tgt.is_empty() {
            return Err("empty_targets");
        }
        if [&e.src, &e.tgt].iter().any(|refs| refs.windows(2).any(|p| p[0].vid >= p[1].vid)) {
            return Err("unsorted_or_dup");
        }
        let refs = || e.src.iter().chain(&e.tgt);
        if refs().any(|r| !vertices.contains_key(&r.vid)) {
            return Err("unknown_vertex");
        }
        if refs().any(|r| vertices[&r.vid].rank != r.rank) {
            return Err("rank_mismatch");
        }
        let rank = e.src.iter().map(|r| r.rank).max().unwrap();
        if e.tgt.iter().any(|r| rank >= r.rank) {
            return Err("rank_violation");
        }
        if edges.insert(identify_edge(e), e).is_some_and(|prior| prior != e) {
            return Err("collision");
        }
    }
    Ok(Graph { vertices: vertices.into_values().cloned().collect(), edges: edges.into_values().cloned().collect() })
}

pub fn step(previous: &Graph, delta: &Graph) -> Result<[u8; 108], Refusal> {
    let next = join(previous, delta)?;
    join(&Graph::default(), previous)?;
    let rank = next.vertices.iter().map(|v| v.rank).max().unwrap_or(0);
    let mut bytes = [0; 108];
    bytes[..4].copy_from_slice(b"git1");
    bytes[4..36].copy_from_slice(&root(previous)?);
    bytes[36..68].copy_from_slice(&root(delta)?);
    bytes[68..100].copy_from_slice(&root(&next)?);
    bytes[100..].copy_from_slice(&rank.to_be_bytes());
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::{string::ToString, vec};

    #[test]
    fn join_refuses_edge_collision() {
        let a = Vertex { id: "alpha:0".to_string(), rank: 0, payload: [1; 32] };
        let b = Vertex { id: "beta:1".to_string(), rank: 1, payload: [2; 32] };
        let ra = Ref { vid: vid(&a).unwrap(), rank: 0 };
        let rb = Ref { vid: vid(&b).unwrap(), rank: 1 };
        let e1 = Edge { label: "links".to_string(), src: vec![ra], tgt: vec![rb], proof: [3; 32] };
        let e2 = Edge { label: "supports".to_string(), src: vec![ra], tgt: vec![rb], proof: [4; 32] };
        let left = Graph { vertices: vec![a.clone(), b.clone()], edges: vec![e1] };
        let right = Graph { vertices: vec![a, b], edges: vec![e2] };
        assert_eq!(join_with(&left, &right, vid, |_| [0xcc; 32]), Err("collision"));
    }
}
