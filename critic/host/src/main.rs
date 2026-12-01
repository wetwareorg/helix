//! Local CPU Critic host (`execute()` before proving, P6).
//! Never sends private `O_top` witnesses to external prover networks.

use dah_core::{ox, sha256, Dah, Hyperedge, Vertex};
use serde_json::Value;

fn hex32(s: &str) -> [u8; 32] {
    let b: Vec<u8> = (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).expect("hex"))
        .collect();
    b.try_into().expect("32 bytes")
}

fn to_hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(|s| s.as_str()) != Some("check-vectors") {
        eprintln!("usage: dah-host check-vectors <vectors.json>");
        std::process::exit(2);
    }
    let path = args.get(2).expect("path to dah-2 vectors.json");
    let raw = std::fs::read_to_string(path).expect("read vectors");
    let v: Value = serde_json::from_str(&raw).expect("parse json");

    let mut g1 = Dah::default();
    let mut delta = Dah::default();
    let verts = v["vertices"].as_array().unwrap();
    for (i, item) in verts.iter().enumerate() {
        let vx = Vertex {
            id: item["id"].as_str().unwrap(),
            rank: item["rank"].as_u64().unwrap(),
            payload_hash: hex32(item["payload_hash"].as_str().unwrap()),
        };
        if i < 2 {
            g1.add_vertex(&vx);
        }
        delta.add_vertex(&vx);
    }
    let edges = v["edges"].as_array().unwrap();
    fn mk(item: &Value) -> Hyperedge<'_> {
        Hyperedge {
            label: item["label"].as_str().unwrap(),
            sources: item["sources"].as_array().unwrap().iter().map(|x| hex32(x.as_str().unwrap())).collect(),
            targets: item["targets"].as_array().unwrap().iter().map(|x| hex32(x.as_str().unwrap())).collect(),
            proof_hash: hex32(item["proof_hash"].as_str().unwrap()),
        }
    }
    g1.add_edge(&mk(&edges[0])).expect("g1 edge");
    delta.add_edge(&mk(&edges[1])).expect("delta edge");

    let ox_bytes = ox(1, &g1, &delta);
    let ox_sha = to_hex(&sha256(&ox_bytes));
    assert_eq!(ox_sha, v["join_transition"]["ox_sha256"].as_str().unwrap());
    println!("OK dah-2 execute: ox_sha256={ox_sha}");
}
