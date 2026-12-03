use dah_core::git::{eid, join, root, step, trie, vid, Edge, Graph, Ref, Vertex};
use serde_json::Value;

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[test]
fn catalog_git_step_and_roots() {
    let vector: Value = serde_json::from_str(include_str!("../../vectors/git-1.json")).unwrap();
    let vertices: Vec<_> = ["alpha:1", "beta:2", "gamma:3", "delta:4", "epsilon:5"].iter()
        .enumerate().map(|(i, id)| Vertex { id: id.to_string(), rank: i as u64, payload: [17 * i as u8; 32] }).collect();
    let refs: Vec<_> = vertices.iter().map(|v| Ref { vid: vid(v).unwrap(), rank: v.rank }).collect();
    let edges: Vec<_> = (0..4).map(|i| Edge {
        label: if i == 0 { "links" } else { "supports" }.to_string(),
        src: vec![refs[i]], tgt: vec![refs[i + 1]], proof: [i as u8; 32],
    }).collect();
    let previous = Graph { vertices: vertices[..2].to_vec(), edges: edges[..1].to_vec() };
    let delta = Graph { vertices: vertices[2..].to_vec(), edges: edges[1..].to_vec() };
    assert_eq!(hex(&refs[0].vid), vector["vid"]);
    assert_eq!(hex(&eid(&edges[0])), vector["eid"]);
    for g in vector["trie_roots"].as_array().unwrap() {
        let len = g["key_count"].as_u64().unwrap() as usize;
        assert_eq!(hex(&trie(refs[..len].iter().map(|r| r.vid).collect())), g["root"]);
    }
    assert_eq!(hex(&root(&join(&previous, &delta).unwrap()).unwrap()), vector["root"]);
    assert_eq!(hex(&step(&previous, &delta).unwrap()), vector["step"]["hex"]);
}
