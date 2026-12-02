"""Reference `og-dah-acc/1` and the rank-2 claim projection, independent of endpoint/src/lib/dah.ts.

Writes critic/vectors/dah-acc-1.json from critic/vectors/dah-2.json (the frozen %og-dah/1 vectors):
    python3 critic/ref/dah_acc.py
"""
import hashlib
import json
import struct
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
P = (1 << 3072) - 1103717
TAG = b"og-dah-acc/1\0"
ZERO = "0" * 64


def sha(b):
    return hashlib.sha256(b).digest()


def lp(b):
    return struct.pack(">I", len(b)) + b


def vid(id_, rank, payload):
    return sha(b"og-dah-v/1\0" + lp(id_.encode()) + struct.pack(">Q", rank) + bytes.fromhex(payload)).hex()


def eid(label, sources, targets, proof):
    lst = lambda xs: struct.pack(">I", len(xs)) + b"".join(bytes.fromhex(x) for x in xs)
    return sha(b"og-dah-e/1\0" + lp(label.encode()) + lst(sources) + lst(targets) + bytes.fromhex(proof)).hex()


def root(vertices, edges):
    lst = lambda xs: struct.pack(">I", len(xs)) + b"".join(bytes.fromhex(x) for x in sorted(xs))
    return sha(b"og-dah-root/1\0" + lst(list(vertices)) + lst(set(edges))).hex()


def element(kind, id_hex):
    x = b"".join(sha(TAG + kind.encode() + bytes.fromhex(id_hex) + struct.pack(">I", i)) for i in range(12))
    return int.from_bytes(x, "big") % P


def acc(vertices, edges):
    a = 1
    for v in vertices:
        a = a * element("v", v) % P
    for e in set(edges):
        a = a * element("e", e) % P
    mr = max(vertices.values(), default=0)
    return sha(TAG + struct.pack(">QQQ", len(vertices), len(set(edges)), mr) + a.to_bytes(384, "big")).hex()


def cid(claim):
    core = {k: v for k, v in claim.items() if k != "attest"}
    return "cid:" + sha(json.dumps(core, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()).hex()


def project(claims):
    vs, es = {}, set()

    def vertex(id_, rank, payload):
        v = vid(id_, rank, payload)
        vs[v] = rank
        return v

    for c in claims:
        cc = cid(c)
        h = cc[4:]
        s = vertex(c["subject"], 0, ZERO)
        k = vertex(cc, 1, h)
        es.add(eid(c["predicate"], [s], [k], h))
        o = c["object"]
        if "id" in o:
            ov = vertex(o["id"], 0, ZERO)
        elif "cid" in o:
            ov = vertex(o["cid"], 1, o["cid"][4:])
        else:
            continue
        link = vertex(cc, 2, h)
        es.add(eid(c["predicate"], sorted([k, ov]), [link], h))
    return vs, es


def pin(source, url, field):
    return {"source": source, "release": "r1", "url": url, "field": field, "digest": "sha256:" + "1" * 64}


def main():
    v2 = json.loads((HERE / "vectors" / "dah-2.json").read_text())
    verts = {x["vid"]: x["rank"] for x in v2["vertices"]}
    g1 = ({x["vid"]: x["rank"] for x in v2["vertices"][:2]}, {v2["edges"][0]["eid"]})
    delta = (verts, {v2["edges"][1]["eid"]})
    nxt = ({**g1[0], **delta[0]}, g1[1] | delta[1])

    same = {"subject": "hgnc:3236", "predicate": "same-as", "object": {"id": "ensembl:ENSG00000146648"},
            "strand": "template", "pin": pin("hgnc", "https://rest.genenames.org/fetch/hgnc_id/3236", "/response/docs/0/ensembl_gene_id"),
            "read": "fulltext-claim-checked"}
    trans = {"subject": "ensembl:ENSG00000146648", "predicate": "translated-to", "object": {"id": "uniprot:P00533"},
             "strand": "template", "pin": pin("ensembl", "https://rest.ensembl.org/xrefs/id/ENSG00000146648", "/0/primary_id"),
             "read": "fulltext-claim-checked"}
    binds = {"subject": "uniprot:P00533", "predicate": "binds", "object": {"id": "chebi:49668"},
             "strand": "template", "pin": pin("uniprot", "https://rest.uniprot.org/uniprotkb/P00533.json", "/comments/0"),
             "read": "fulltext-claim-checked"}
    supports = {"subject": "uniprot:P00533", "predicate": "supports", "object": {"cid": cid(binds)},
                "strand": "template", "pin": pin("pmid", "https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=EXT_ID:15118073", "/resultList/result/0"),
                "read": "fulltext-claim-checked"}
    claims = [same, trans, binds, supports]
    pv, pe = project(claims)
    a, b = project(claims[:2]), project(claims[2:])

    out = {
        "schema": "og-dah-acc/1",
        "modulus": "2^3072 - 1103717",
        "element": "int_be(SHA256(tag || kind || id || u32_be(i)) for i in 0..12) mod p, kind 'v' or 'e'",
        "acc_root": "SHA256(tag || u64_be(|V|) || u64_be(|E|) || u64_be(max_rank) || i2osp(prod, 384))",
        "bottom_acc": acc({}, set()),
        "join_transition": {"prev_acc": acc(*g1), "delta_acc": acc(*delta), "next_acc": acc(*nxt)},
        "projection": {
            "claims": claims,
            "vertices": dict(sorted(pv.items())),
            "edges": sorted(pe),
            "max_rank": max(pv.values()),
            "root": root(pv, pe),
            "acc": acc(pv, pe),
            "halves_acc": [acc(*a), acc(*b)],
        },
    }
    (HERE / "vectors" / "dah-acc-1.json").write_text(json.dumps(out, indent=2) + "\n")


if __name__ == "__main__":
    main()
