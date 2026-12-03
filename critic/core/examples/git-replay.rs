use dah_core::git::{self, Graph};
use std::io::{self, Read};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut input = String::new();
    io::stdin().read_to_string(&mut input)?;
    let deltas: Vec<Graph> = serde_json::from_str(&input)?;
    let mut graph = Graph::default();
    for delta in deltas {
        let bytes = git::step(&graph, &delta)?;
        println!("{}", bytes.iter().map(|b| format!("{b:02x}")).collect::<String>());
        graph = git::join(&graph, &delta)?;
    }
    Ok(())
}
