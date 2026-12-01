//! SP1 RV32IM Critic guest entrypoint.
//!
//! Reads a private `O_top` witness (`{ observer_tag, prev, delta }`) from stdin (or
//! `sp1_zkvm::io::read` when compiled for `riscv32im-succinct-zkvm-elf`), enforces all
//! `join-semilattice::DAH` invariants via `dah_core`, and emits only the 112-byte public
//! `O(x)` slice to stdout (or `sp1_zkvm::io::commit_slice`).

use dah_core::{ox, Dah, Hash, Hyperedge, Vertex, OX_LEN};
use serde_json::Value;
use std::io::{self, Read, Write};

fn hex32(s: &str) -> Hash {
    let b: Vec<u8> = (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).expect("hex32"))
        .collect();
    b.try_into().expect("32 bytes")
}

fn parse_dah(v: &Value) -> Dah {
    let mut dah = Dah::default();
    if let Some(verts) = v.get("vertices").and_then(Value::as_array) {
        for item in verts {
            dah.add_vertex(&Vertex {
                id: item["id"].as_str().expect("vertex id"),
                rank: item["rank"].as_u64().expect("vertex rank"),
                payload_hash: hex32(item["payload_hash"].as_str().expect("payload_hash")),
            });
        }
    }
    if let Some(edges) = v.get("edges").and_then(Value::as_array) {
        for item in edges {
            let e = Hyperedge {
                label: item["label"].as_str().expect("edge label"),
                sources: item["sources"]
                    .as_array()
                    .expect("sources")
                    .iter()
                    .map(|x| hex32(x.as_str().expect("source hex")))
                    .collect(),
                targets: item["targets"]
                    .as_array()
                    .expect("targets")
                    .iter()
                    .map(|x| hex32(x.as_str().expect("target hex")))
                    .collect(),
                proof_hash: hex32(item["proof_hash"].as_str().expect("proof_hash")),
            };
            dah.add_edge(&e).expect("valid DAH hyperedge");
        }
    }
    dah
}

pub fn run_guest_json(witness_json: &str) -> [u8; OX_LEN] {
    let v: Value = serde_json::from_str(witness_json).expect("valid witness json");
    let tag = v["observer_tag"].as_u64().unwrap_or(1) as u32;
    let prev = parse_dah(&v["prev"]);
    let delta = parse_dah(&v["delta"]);
    ox(tag, &prev, &delta)
}

fn main() {
    let mut input = String::new();
    io::stdin().read_to_string(&mut input).expect("read witness stdin");
    let out = run_guest_json(&input);
    io::stdout().write_all(&out).expect("commit 112-byte O(x)");
}

#[cfg(test)]
mod tests {
    use super::*;
    use dah_core::sha256;

    #[test]
    fn guest_emits_golden_ox_from_witness() {
        let v: Value = serde_json::from_str(include_str!("../../vectors/dah-2.json")).unwrap();
        let witness = serde_json::json!({
            "observer_tag": v["join_transition"]["observer_tag"],
            "prev": { "vertices": &v["vertices"].as_array().unwrap()[0..2], "edges": [&v["edges"][0]] },
            "delta": { "vertices": v["vertices"], "edges": [&v["edges"][1]] },
        });
        let ox_bytes = run_guest_json(&witness.to_string());
        let got: String = sha256(&ox_bytes).iter().map(|x| format!("{x:02x}")).collect();
        assert_eq!(got, v["join_transition"]["ox_sha256"].as_str().unwrap());
    }
}
