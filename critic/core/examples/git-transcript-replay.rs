use dah_core::git::{self, Graph};
use serde::Deserialize;
use serde_json::Value;
use std::{collections::BTreeSet, env, error::Error, fs};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Transcript {
    format: String,
    catalog: String,
    scope: String,
    min_bits: u8,
    mirrors: Mirrors,
    events: Vec<Event>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Mirrors {
    #[serde(rename = "A")]
    a: String,
    #[serde(rename = "B")]
    b: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
enum Mirror {
    A = 0,
    B = 1,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
enum Event {
    Append {
        mirror: Mirror,
        challenge: String,
        stamp: Value,
        delta: Value,
        previous_root: String,
        delta_root: String,
        root: String,
        step: String,
    },
    Sync {
        from: Mirror,
        to: Mirror,
        previous_root: String,
        root: String,
    },
    Refuse {
        mirror: Mirror,
        challenge: String,
        stamp: Value,
        delta: Value,
        code: String,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Stamp {
    scope: String,
    payload: String,
    challenge: String,
    counter: u64,
    bits: u8,
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn is_hex(text: &str, len: usize) -> bool {
    text.len() == len
        && text
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn unhex(text: &str) -> Vec<u8> {
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap())
        .collect()
}

fn verify_stamp(
    stamp: Value,
    challenge: &str,
    delta_root: &str,
    scope: &str,
    min_bits: u8,
    used: &BTreeSet<String>,
) -> Result<(), &'static str> {
    let stamp: Stamp = serde_json::from_value(stamp).map_err(|_| "bad_stamp")?;
    if !is_hex(&stamp.challenge, 64)
        || !is_hex(&stamp.payload, 64)
        || stamp.scope.is_empty()
        || stamp.scope.len() > 64
        || !stamp
            .scope
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_.:/-".contains(&b))
    {
        return Err("bad_stamp");
    }
    if stamp.bits < min_bits {
        return Err("weak_stamp");
    }
    if stamp.challenge != challenge || used.contains(challenge) {
        return Err("stale_challenge");
    }
    if stamp.scope != scope || stamp.payload != delta_root {
        return Err("stamp_mismatch");
    }
    let mut work = blake3::Hasher::new();
    work.update(b"bit/1\0");
    work.update(&(scope.len() as u32).to_be_bytes());
    work.update(scope.as_bytes());
    work.update(&unhex(&stamp.payload));
    work.update(&unhex(challenge));
    work.update(&stamp.counter.to_be_bytes());
    let mut zeros = 0;
    for byte in work.finalize().as_bytes() {
        zeros += byte.leading_zeros();
        if *byte != 0 {
            break;
        }
    }
    if zeros < u32::from(stamp.bits) {
        return Err("stamp_mismatch");
    }
    Ok(())
}

fn wire_graph(mut value: Value) -> Result<(Graph, bool), Box<dyn Error>> {
    fn strip(value: &mut Value, array: &str, id: &str) -> Result<Vec<String>, Box<dyn Error>> {
        value[array]
            .as_array_mut()
            .ok_or("missing graph array")?
            .iter_mut()
            .map(|item| {
                let declared = item
                    .as_object_mut()
                    .ok_or("invalid graph entry")?
                    .remove(id)
                    .ok_or("missing graph entry ID")?;
                Ok(serde_json::from_value(declared)?)
            })
            .collect()
    }
    let vids = strip(&mut value, "vertices", "vid")?;
    let eids = strip(&mut value, "edges", "eid")?;
    let graph: Graph = serde_json::from_value(value)?;
    let vertices = graph
        .vertices
        .iter()
        .map(git::vid)
        .collect::<Result<Vec<_>, _>>()?;
    let ids_match = vids
        .iter()
        .zip(vertices)
        .all(|(id, digest)| *id == hex(&digest))
        && eids
            .iter()
            .zip(&graph.edges)
            .all(|(id, edge)| *id == hex(&git::eid(edge)));
    Ok((graph, ids_match))
}

fn main() -> Result<(), Box<dyn Error>> {
    let path = env::args_os()
        .nth(1)
        .ok_or("usage: git-transcript-replay <file>")?;
    let transcript: Transcript = serde_json::from_slice(&fs::read(path)?)?;
    if transcript.format != "git1-transcript/1" || !is_hex(&transcript.catalog, 40) {
        return Err("invalid transcript header".into());
    }
    let mut states = [Graph::default(), Graph::default()];
    let mut used = BTreeSet::new();
    let count = transcript.events.len();
    for event in transcript.events {
        let stamp_check = |stamp, challenge: &str, graph: &Graph| {
            verify_stamp(
                stamp,
                challenge,
                &hex(&git::root(graph)?),
                &transcript.scope,
                transcript.min_bits,
                &used,
            )
        };
        match event {
            Event::Append {
                mirror,
                challenge,
                stamp,
                delta,
                previous_root,
                delta_root,
                root,
                step,
            } => {
                let (delta, ids_match) = wire_graph(delta)?;
                let state = &mut states[mirror as usize];
                stamp_check(stamp, &challenge, &delta)?;
                let transition = git::step(state, &delta)?;
                if !ids_match
                    || previous_root != hex(&transition[4..36])
                    || delta_root != hex(&transition[36..68])
                    || root != hex(&transition[68..100])
                    || step != hex(&transition)
                {
                    return Err("append roots, IDs, or step did not replay".into());
                }
                *state = git::join(state, &delta)?;
                used.insert(challenge);
            }
            Event::Sync {
                from,
                to,
                previous_root,
                root,
            } => {
                let state = &states[to as usize];
                let joined = git::join(state, &states[from as usize])?;
                if from == to
                    || previous_root != hex(&git::root(state)?)
                    || root != hex(&git::root(&joined)?)
                {
                    return Err("sync roots did not replay".into());
                }
                states[to as usize] = joined;
            }
            Event::Refuse {
                mirror,
                challenge,
                stamp,
                delta,
                code,
            } => {
                let (delta, ids_match) = wire_graph(delta)?;
                let result = stamp_check(stamp, &challenge, &delta).and_then(|()| {
                    used.insert(challenge);
                    if !ids_match {
                        return Err("root_mismatch");
                    }
                    git::join(&states[mirror as usize], &delta).map(|_| ())
                });
                if result != Err(code.as_str()) {
                    return Err(format!("expected refusal {code}, got {result:?}").into());
                }
            }
        }
    }
    let result = git::root(&states[0])?;
    if git::root(&states[1])? != result
        || [transcript.mirrors.a, transcript.mirrors.b] != [hex(&result), hex(&result)]
    {
        return Err("mirrors did not converge to the recorded root".into());
    }
    println!(
        "Critic replayed {count} events; converged root {}",
        hex(&result)
    );
    Ok(())
}
