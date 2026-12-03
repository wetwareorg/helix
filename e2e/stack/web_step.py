import json
import os
import sys
from pathlib import Path

from ref import bit1, git1, port, surface


def fixture():
    web = Path(os.environ["WEB_CHECKOUT"])
    previous, delta, _, _, _ = surface.parse_git1_record(
        (web / "samples/astronaut-64.git1.txt").read_text()
    )
    first = git1.join_validated(previous, delta)
    edge, _, levels, head = port.verify_sample(web / "samples/astronaut-64.port.txt")
    pin = next(
        record for record in json.loads((web / "web.json").read_text())["port"]["records"]
        if record["edge_id"] == edge.id.hex()
    )
    sources = tuple(v for v in previous.vertices if v.payload == edge.src)
    assert sources, "the pinned port edge does not source the pinned surface base"
    target = git1.Vertex("port:astronaut-64", max(v.rank for v in sources) + 1, edge.dst)
    relation = git1.Edge("port/1", git1.vertex_refs(sources), git1.vertex_refs((target,)), edge.id)
    second = git1.join_validated(git1.Graph(), git1.Graph(sources + (target,), (relation,)))
    tampered = git1.Graph(first.vertices + (target,), first.edges)
    return {
        "deltas": {
            name: surface._git1_graph_to_json(graph)
            for name, graph in {"A": first, "B": second, "tampered": tampered}.items()
        },
        "root": git1.root(git1.join_validated(first, second)).hex(),
        "port": {
            "edge": {k: getattr(edge, k).hex() for k in ("src", "dst", "out", "iface")}
            | {"combine": edge.combine},
            "pin": (web / pin["iface_path"]).read_bytes().hex(),
            "levels": levels.hex(),
            "id": edge.id.hex(),
            "root": head.hex(),
        },
    }


def mint(request):
    challenge = request["challenge"]
    if "delta" in request:
        delta = surface._git1_graph_from_json(request["delta"])
        payload = git1.root(delta)
    else:
        payload = bytes.fromhex(request["port_id"])
    return bit1.mint(challenge["scope"], payload, bytes.fromhex(challenge["challenge"]), request["bits"])


if __name__ == "__main__":
    if sys.argv[1] == "canonicalize":
        Path(sys.argv[2]).write_text(json.dumps(json.load(sys.stdin), sort_keys=True, indent=2) + "\n")
    else:
        print(json.dumps({"fixture": fixture, "mint": lambda: mint(json.load(sys.stdin))}[sys.argv[1]]()))
