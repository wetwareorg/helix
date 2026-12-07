"""Regenerate engram-1.json from a wetwareorg/web checkout: python engram-1.py <web-checkout>."""
import hashlib
import json
import sys
from pathlib import Path

import numpy as np

WEB = Path(sys.argv[1]).resolve()
sys.path.insert(0, str(WEB / "ref"))
import compose  # noqa: E402
import deep  # noqa: E402
import port  # noqa: E402
import project  # noqa: E402
import web  # noqa: E402

pins = json.loads((WEB / "web.json").read_text())
en = pins["engram"]
view = en["target_view"].split(" bounds=")[1].split(" ")[0]
blob = lambda p: (WEB / p).read_bytes()  # noqa: E731
sha = lambda b: hashlib.sha256(b).hexdigest()  # noqa: E731

paths = sorted({u["input"] for u in en["uses"]} | {p for k in en["kline"] for p in k["stages"]})
webs = {web.root(blob(p)): {"path": p, "hex": blob(p).hex()} for p in paths}
targets = [project.project(project.load(WEB / u["source"]), 1, view) for u in en["uses"]]
uses = [{"inputs": [web.root(blob(u["input"]))], "target": t.tobytes().hex()} for u, t in zip(en["uses"], targets)]
klines = []
for k in en["kline"]:
    text = (WEB / k["path"]).read_text("ascii")
    stages = [blob(p) for p in k["stages"]]
    head = compose.verify(text, stages, [([blob(u["input"])], t) for u, t in zip(en["uses"], targets)])
    levels = [deep.compose([blob(u["input"])] + stages)[-1] for u in en["uses"]]
    klines.append({"name": k["name"], "text": text, "head": head, "recalled": compose.recalled(text),
                   "deep": k["deep"], "levels": [sha(l.tobytes()) for l in levels]})

rng = np.random.default_rng(20261207)
mae = []
for n in [1, 2, 3, 7, 200, 1024]:
    a, b = rng.integers(0, 256, n, dtype=np.uint8), rng.integers(0, 256, n, dtype=np.uint8)
    mae.append({"a": a.tobytes().hex(), "b": b.tobytes().hex(), "utility": compose.fmt(compose.utility(a, b, en["critic"]["id"]))})
for s in [1, 3, 5, 7]:
    a, b = np.zeros(200, np.uint8), np.zeros(200, np.uint8)
    b[:s] = 1
    mae.append({"a": a.tobytes().hex(), "b": b.tobytes().hex(), "utility": compose.fmt(compose.utility(a, b, en["critic"]["id"]))})
mae.append({"a": "00" * 4, "b": "ff" * 4, "utility": compose.fmt(compose.utility(np.zeros(4, np.uint8), np.full(4, 255, np.uint8), en["critic"]["id"]))})

# port/1 cuts: a max cut over the two %use deep heads of the recalled K-line, through the scale stage;
# an id cut whose src is a pinned web1 root, through the distance stage.
scale, dist = blob("samples/engram-a-32.scale.web"), blob("samples/distance.web")
rec = klines[0]
src_levels = [deep.compose([blob(u["input"]), dist])[-1] for u in en["uses"]]
max_edges = [port.make_edge(bytes.fromhex(d), bytes.fromhex(web.root(scale)), 3, deep.apply_stage(scale, s).tobytes())
             for d, s in zip(rec["deep"], src_levels)]
max_levels = {e.id: deep.apply_stage(scale, s).tobytes() for e, s in zip(max_edges, src_levels)}
max_head, max_joined = port.join_cut(max_edges, max_levels, {bytes.fromhex(web.root(scale)): scale}, expected_combine=3,
                                     trust_cone={bytes.fromhex(d) for d in rec["deep"]})
a_web = blob(en["uses"][0]["input"])
id_levels = deep.apply_stage(dist, web.exact_decode(a_web)).tobytes()
id_edge = port.make_edge(bytes.fromhex(web.root(a_web)), bytes.fromhex(web.root(dist)), 1, id_levels)
id_head, _ = port.join_cut([id_edge], {id_edge.id: id_levels}, {bytes.fromhex(web.root(dist)): dist}, expected_combine=1)
unrecalled = klines[1]
out_edges = [port.make_edge(bytes.fromhex(d), bytes.fromhex(web.root(scale)), 3, b"\0") for d in unrecalled["deep"]]
edge = lambda e: {"src": e.src.hex(), "dst": e.dst.hex(), "out": e.out.hex(), "iface": e.iface.hex(), "combine": e.combine}  # noqa: E731

doc = {
    "format": "engram-1",
    "source": {"repo": "wetwareorg/web", "commit": sys.argv[2] if len(sys.argv) > 2 else None},
    "critic": en["critic"],
    "webs": webs,
    "exact_decode": {r: sha(web.exact_decode(bytes.fromhex(w["hex"])).tobytes()) for r, w in webs.items()},
    "uses": uses,
    "klines": klines,
    "inv_mae": mae,
    "port": {
        "max": {"iface": web.root(scale), "edges": [edge(e) for e in max_edges], "head": max_head.hex(), "levels": sha(max_joined)},
        "id": {"iface": web.root(dist), "edge": edge(id_edge), "head": id_head.hex()},
        "out_of_cone": [edge(e) for e in out_edges],
    },
}
Path(__file__).with_name("engram-1.json").write_text(json.dumps(doc, indent=2) + "\n")
