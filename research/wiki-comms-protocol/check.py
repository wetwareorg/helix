"""
Checks for wiki-comms-protocol.md. Standard library only; part 3 needs network.

1. Message algebra (§3) on helix's genome.json at HELIX_PIN (or --genome PATH): every locus root is the fold of its
   claims, every split point is a valid delta (fold(from, suffix) == root), deltas compose,
   a `same` reply is sent exactly when have == root, and two orders of disjoint appends give
   the same content set (join).
2. Free search (§2): with the root truncated to B bits, a search finds a forged locus with the
   same root in about 2^B tries, so root equality alone is not proof; the receiver's pin re-read
   (here: the authority value is the label) still refuses the forgery with evidence_mismatch.
3. Bytes on the wire (§4): for N live pages from getwetware.xyz, the bytes of a full JSON
   read against a delta read of the last claim and a `same` reply. --offline skips part 3.
"""
import hashlib
import json
import random
import sys
import urllib.parse
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
HELIX_PIN = "4a0d824122afe7605a7234cb6e05346b91d96874"
GENOME_URL = f"https://raw.githubusercontent.com/wetwareorg/helix/{HELIX_PIN}/genome.json"
GENOME = Path(sys.argv[sys.argv.index("--genome") + 1]) if "--genome" in sys.argv else None
OFFLINE = "--offline" in sys.argv
ORIGIN = "https://getwetware.xyz"
R = random.Random(169)
fails = []


def ok(cond, msg):
    print(("ok   " if cond else "FAIL ") + msg)
    if not cond:
        fails.append(msg)


def jcs(x):
    # RFC 8785 for helix claims: strings, objects and arrays only, ASCII keys.
    return json.dumps(x, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


def sha(b):
    return hashlib.sha256(b).hexdigest()


def chash(c):
    return sha(jcs(c))


def cid(c):
    return "cid:" + sha(jcs({k: v for k, v in c.items() if k != "attest"}))


EMPTY = sha(b"helix/1")


def fold(root, claims, bits=256):
    for c in claims:
        root = sha((root + chash(c)).encode())
        if bits < 256:
            root = root[: bits // 4]
    return root


def delta(claims, have):
    """The msg/1 `have` reply: the suffix after the prefix whose root is `have`, or None."""
    r = EMPTY
    if have == r:
        return 0
    for i, c in enumerate(claims):
        r = fold(r, [c])
        if r == have:
            return i + 1
    return None


# 1. algebra ------------------------------------------------------------------------------
print("1. message algebra on", GENOME or GENOME_URL)
if GENOME:
    loci = json.loads(GENOME.read_text())["loci"]
else:
    with urllib.request.urlopen(GENOME_URL, timeout=30) as r:
        loci = json.loads(r.read())["loci"]
for pid, locus in loci.items():
    cl, root = locus["claims"], locus["root"]
    ok(fold(EMPTY, cl) == root, f"{pid}: root is the fold of its {len(cl)} claims")
    for k in range(len(cl) + 1):
        frm = fold(EMPTY, cl[:k])
        i = delta(cl, frm)
        ok(i == k and fold(frm, cl[i:]) == root, f"{pid}: delta from prefix {k} rebuilds root")
    ok((delta(cl, root) == len(cl)), f"{pid}: have == root sends no claims (same)")
    ok(delta(cl, "0" * 64) is None, f"{pid}: an unknown root is refused (unknown_root), never guessed")
    for a in range(len(cl) + 1):
        for b in range(a, len(cl) + 1):
            ra, rb = fold(EMPTY, cl[:a]), fold(EMPTY, cl[:b])
            ok(fold(fold(ra, cl[a:b]), cl[b:]) == fold(ra, cl[a:]), f"{pid}: delta {a}->{b}->end composes") if a < b else None

base = [{"subject": "x:1", "predicate": "label", "object": {"lit": "a"}, "strand": "template", "pin": None, "read": "metadata-only"}]
p = [dict(base[0], object={"lit": "p"})]
q = [dict(base[0], object={"lit": "q"})]
sets = {frozenset(cid(c) for c in base + p + q), frozenset(cid(c) for c in base + q + p)}
ok(len(sets) == 1, "content set is order-free (join); the root is not, so order needs one sealer")
ok(fold(EMPTY, base + p + q) != fold(EMPTY, base + q + p), "two orders give two roots (prefix order)")

# 2. free search --------------------------------------------------------------------------
print("2. free search against a truncated root")
AUTHORITY = "epidermal growth factor receptor"
honest = [dict(base[0], subject="hgnc:3236", object={"lit": AUTHORITY})]
for bits in (12, 16, 20):
    target = fold(EMPTY, honest, bits)
    tries = 0
    while True:
        tries += 1
        forged = [dict(honest[0], object={"lit": "forged %d" % R.getrandbits(48)})]
        if fold(EMPTY, forged, bits) == target:
            break
    ok(tries < 64 * 2**bits, f"{bits}-bit root forged in {tries} tries (2^{bits} = {2**bits})")
    reread = forged[0]["object"]["lit"] == AUTHORITY
    ok(not reread, f"{bits}-bit forgery: same root, but the pin re-read refuses it (evidence_mismatch)")

# 3. bits on the wire ---------------------------------------------------------------------
if OFFLINE:
    print("3. skipped (--offline)")
else:
    print("3. bytes on the wire, live", ORIGIN)

    def get(path, accept="application/json"):
        req = urllib.request.Request(ORIGIN + path, headers={"Accept": accept, "User-Agent": "research/check"})
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.read()

    ids, after = [], None
    for _ in range(3):
        og = get("/index" + ("?after=" + urllib.parse.quote(after) if after else ""), "text/plain").decode()
        page = [l.split(" | ")[0] for l in og.splitlines() if " | page | " in l]
        ids += page
        after = page[-1]
    sample = R.sample(ids, 60)
    full = dlt = same = n = multi = mfull = mdlt = 0
    prev = 0
    for pid in sample:
        locus = json.loads(get("/wiki/" + urllib.parse.quote(pid, safe=":")))
        cl = locus["claims"]
        ok(fold(EMPTY, cl) == locus["root"], f"{pid}: live root is the fold of its {len(cl)} claims")
        frm = fold(EMPTY, cl[:-1])
        full += len(jcs(locus))
        prev = dlt
        dlt += len(jcs({"helix": "msg/1", "type": "have", "id": pid, "from": frm, "root": locus["root"], "count": len(cl), "claims": cl[-1:]}))
        same += len(jcs({"helix": "msg/1", "type": "same", "id": pid, "root": locus["root"], "count": len(cl)}))
        n += 1
        if len(cl) > 1:
            multi += 1
            mfull += len(jcs(locus))
            mdlt += dlt - prev
    print(f"     {n} pages ({multi} with >1 claim): full {full / n:.0f} B, delta of last claim {dlt / n:.0f} B, same {same / n:.0f} B")
    if multi:
        print(f"     pages with >1 claim: full {mfull / multi:.0f} B, delta {mdlt / multi:.0f} B")
        ok(mdlt < mfull, "on a page with more than one claim the delta is smaller than the full read")
    ok(same < dlt, "a same reply is smaller than any delta")

print(f"\n{len(fails)} failures")
sys.exit(1 if fails else 0)
