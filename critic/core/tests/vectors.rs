use dah_core::{eid, ox, sha256, vid, Dah, Hash, Hyperedge, Refusal, Vertex};
use serde_json::Value;

fn hex32(s: &str) -> Hash {
    let bytes: Vec<u8> = (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect();
    bytes.try_into().unwrap()
}

fn to_hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn vectors() -> Value {
    serde_json::from_str(include_str!("../../vectors/dah-2.json")).unwrap()
}

#[test]
fn golden_bottom_and_transition() {
    let v = vectors();
    assert_eq!(to_hex(&Dah::default().root()), v["bottom_root"].as_str().unwrap());

    let mut g1 = Dah::default();
    let mut delta = Dah::default();

    let verts = v["vertices"].as_array().unwrap();
    let mut vids = Vec::new();
    for item in verts {
        let vx = Vertex {
            id: item["id"].as_str().unwrap(),
            rank: item["rank"].as_u64().unwrap(),
            payload_hash: hex32(item["payload_hash"].as_str().unwrap()),
        };
        let id = vid(&vx);
        assert_eq!(to_hex(&id), item["vid"].as_str().unwrap());
        vids.push((vx, id));
    }

    g1.add_vertex(&vids[0].0);
    g1.add_vertex(&vids[1].0);
    for (vx, _) in &vids {
        delta.add_vertex(vx);
    }

    let edges = v["edges"].as_array().unwrap();
    let e0 = Hyperedge {
        label: edges[0]["label"].as_str().unwrap(),
        sources: edges[0]["sources"].as_array().unwrap().iter().map(|x| hex32(x.as_str().unwrap())).collect(),
        targets: edges[0]["targets"].as_array().unwrap().iter().map(|x| hex32(x.as_str().unwrap())).collect(),
        proof_hash: hex32(edges[0]["proof_hash"].as_str().unwrap()),
    };
    let e1 = Hyperedge {
        label: edges[1]["label"].as_str().unwrap(),
        sources: edges[1]["sources"].as_array().unwrap().iter().map(|x| hex32(x.as_str().unwrap())).collect(),
        targets: edges[1]["targets"].as_array().unwrap().iter().map(|x| hex32(x.as_str().unwrap())).collect(),
        proof_hash: hex32(edges[1]["proof_hash"].as_str().unwrap()),
    };

    assert_eq!(to_hex(&g1.add_edge(&e0).unwrap()), edges[0]["eid"].as_str().unwrap());
    assert_eq!(to_hex(&delta.add_edge(&e1).unwrap()), edges[1]["eid"].as_str().unwrap());

    let jt = &v["join_transition"];
    assert_eq!(to_hex(&g1.root()), jt["prev_root"].as_str().unwrap());
    assert_eq!(to_hex(&delta.root()), jt["delta_root"].as_str().unwrap());

    // Join-semilattice laws: commutativity, idempotency, associativity
    let ab = g1.join(&delta);
    let ba = delta.join(&g1);
    assert_eq!(ab.root(), ba.root());
    assert_eq!(to_hex(&ab.root()), jt["next_root"].as_str().unwrap());
    assert_eq!(ab.join(&ab).root(), ab.root());
    assert_eq!(ab.join(&Dah::default()).root(), ab.root());

    let ox_bytes = ox(jt["observer_tag"].as_u64().unwrap() as u32, &g1, &delta);
    assert_eq!(to_hex(&ox_bytes), jt["ox_hex"].as_str().unwrap());
    assert_eq!(to_hex(&sha256(&ox_bytes)), jt["ox_sha256"].as_str().unwrap());
}

#[test]
fn many_to_many_hyperedge_is_not_pairwise() {
    let v = vectors();
    let hm = &v["hyperedge_many_to_many"];
    let mut dah = Dah::default();
    for item in hm["vertices"].as_array().unwrap() {
        let vx = Vertex {
            id: item["id"].as_str().unwrap(),
            rank: item["rank"].as_u64().unwrap(),
            payload_hash: hex32(item["payload_hash"].as_str().unwrap()),
        };
        assert_eq!(to_hex(&dah.add_vertex(&vx)), item["vid"].as_str().unwrap());
    }
    let e = Hyperedge {
        label: hm["label"].as_str().unwrap(),
        sources: hm["sources"].as_array().unwrap().iter().map(|x| hex32(x.as_str().unwrap())).collect(),
        targets: hm["targets"].as_array().unwrap().iter().map(|x| hex32(x.as_str().unwrap())).collect(),
        proof_hash: hex32(hm["proof_hash"].as_str().unwrap()),
    };
    assert_eq!(to_hex(&dah.add_edge(&e).unwrap()), hm["eid"].as_str().unwrap());
    assert_eq!(to_hex(&dah.root()), hm["root"].as_str().unwrap());
    assert_ne!(to_hex(&dah.root()), hm["not_pairwise"]["pairwise_root"].as_str().unwrap());
}

#[test]
fn o_prof_non_saturation_and_refusals() {
    let v = vectors();
    let op = &v["o_prof_non_saturation"];
    let z = [0u8; 32];
    let mut d_ab = Dah::default();
    let mut d_ba = Dah::default();
    let v_ab = d_ab.add_vertex(&Vertex { id: "ab", rank: 0, payload_hash: z });
    let v_ba = d_ba.add_vertex(&Vertex { id: "ba", rank: 0, payload_hash: z });
    assert_eq!(to_hex(&v_ab), op["ab_vid"].as_str().unwrap());
    assert_eq!(to_hex(&v_ba), op["ba_vid"].as_str().unwrap());
    assert_eq!(to_hex(&d_ab.root()), op["ab_root"].as_str().unwrap());
    assert_eq!(to_hex(&d_ba.root()), op["ba_root"].as_str().unwrap());
    assert_ne!(d_ab.root(), d_ba.root());

    // Cycle & rank refusals
    let mut d = Dah::default();
    let a = d.add_vertex(&Vertex { id: "a", rank: 0, payload_hash: z });
    let b = d.add_vertex(&Vertex { id: "b", rank: 1, payload_hash: z });
    assert!(d.add_edge(&Hyperedge { label: "f", sources: vec![a], targets: vec![b], proof_hash: z }).is_ok());
    assert_eq!(
        d.add_edge(&Hyperedge { label: "back", sources: vec![b], targets: vec![a], proof_hash: z }),
        Err(Refusal::RankViolation)
    );
    assert_eq!(
        d.add_edge(&Hyperedge { label: "self", sources: vec![a], targets: vec![a], proof_hash: z }),
        Err(Refusal::RankViolation)
    );
    assert_eq!(
        d.add_edge(&Hyperedge { label: "no-src", sources: vec![], targets: vec![b], proof_hash: z }),
        Err(Refusal::EmptySources)
    );
    assert_eq!(
        d.add_edge(&Hyperedge { label: "no-tgt", sources: vec![a], targets: vec![], proof_hash: z }),
        Err(Refusal::EmptyTargets)
    );
    assert_eq!(
        d.add_edge(&Hyperedge { label: "dup", sources: vec![a, a], targets: vec![b], proof_hash: z }),
        Err(Refusal::UnsortedOrDup)
    );
    assert_eq!(
        d.add_edge(&Hyperedge { label: "missing", sources: vec![[9u8; 32]], targets: vec![b], proof_hash: z }),
        Err(Refusal::UnknownVertex)
    );
    // eid is order-sensitive on sources vs targets
    assert_ne!(
        eid(&Hyperedge { label: "r", sources: vec![a], targets: vec![b], proof_hash: z }),
        eid(&Hyperedge { label: "r", sources: vec![b], targets: vec![a], proof_hash: z }),
    );
}
