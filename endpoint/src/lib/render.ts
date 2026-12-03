// systems/serve-endpoint.md §Rendering: protein is made from DNA at request time.
import { CHECKED, cid, readRank, type Claim, type Locus } from "./model";

export const RENDERER = "2";

const VERB: Record<string, string> = {
  "same-as": "is the same as",
  "located-at": "is located at",
  "transcribed-to": "is transcribed to",
  "translated-to": "is translated to",
  "part-of": "is part of",
  binds: "binds",
  cites: "cites",
  supports: "supports",
  refutes: "refutes",
  length: "has length",
  "sequence-root": "has sequence root",
  printed: "printed",
  plan: "would be built by",
  label: "is named",
};

function objectText(c: Claim): string {
  if ("id" in c.object) return "[`" + c.object.id + "`](/wiki/" + c.object.id + ")";
  if ("cid" in c.object) return "`" + c.object.cid + "`";
  return "`" + c.object.lit + "`";
}

function line(c: Claim): string {
  return "- `" + c.subject + "` " + (VERB[c.predicate] ?? c.predicate) + " " + objectText(c);
}

export type Sections = {
  counted: boolean[];
  refuted: Set<number>;
  disputed: Set<number>;
};

/**
 * contract §4: a refutation is counted unless a counted refutation with equal or higher
 * read targets it. Visit dependants before their targets regardless of join order.
 */
export async function classify(claims: Claim[], cidOf: (c: Claim) => Promise<string> = cid): Promise<Sections> {
  const cids = await Promise.all(claims.map(cidOf));
  const index = new Map<string, number[]>();
  cids.forEach((c, i) => {
    const entries = index.get(c);
    if (entries) entries.push(i);
    else index.set(c, [i]);
  });

  const live = claims.map((c) => c.strand === "template");
  const refuted = new Set<number>();
  const disputed = new Set<number>();
  const targets = claims.map(c => "cid" in c.object ? index.get(c.object.cid) ?? [] : []);
  const incoming = claims.map(() => 0);
  for (const refs of targets) for (const target of refs) incoming[target]++;
  const ready = incoming.flatMap((n, i) => n === 0 ? [i] : []);
  while (ready.length) {
    const i = ready.pop()!;
    for (const target of targets[i]) if (--incoming[target] === 0) ready.push(target);
    const c = claims[i];
    if (c.predicate !== "refutes" || !live[i]) continue;
    for (const target of targets[i]) {
      if (claims[target].predicate === "refutes") {
        if (readRank(c.read) < readRank(claims[target].read)) continue;
        live[target] = false;
      }
      if (readRank(c.read) >= CHECKED) refuted.add(target);
      else disputed.add(target);
    }
  }
  // P == NP defense: a forged cid cycle leaves incoming[i] > 0; fail closed by disputing cyclic refutation targets.
  for (let i = 0; i < claims.length; i++) {
    if (incoming[i] <= 0 || claims[i].predicate !== "refutes" || !live[i]) continue;
    for (const target of targets[i]) {
      if (!refuted.has(target)) disputed.add(target);
    }
  }
  for (const i of refuted) disputed.delete(i);
  // serve-endpoint §Rendering: counted := template, and not the target of a counted refutes claim.
  const counted = claims.map((c, i) => c.strand === "template" && !refuted.has(i) && !disputed.has(i));
  return { counted, refuted, disputed };
}

export async function render(id: string, locus: Locus, disclaimer: string): Promise<string> {
  const claims = locus.claims;
  const { counted, refuted, disputed } = await classify(claims);

  const header: string[] = ["# `" + id + "`"];
  claims.forEach((c, i) => {
    if (c.predicate !== "label" || !counted[i]) return;
    const lit = "lit" in c.object ? c.object.lit : "";
    header.push("name: `" + lit + "`" + (readRank(c.read) < CHECKED ? " (" + c.read + ")" : ""));
  });
  header.push("root: `" + locus.root + "`");

  const facts: string[] = [];
  const partial: string[] = [];
  const refutedLines: string[] = [];
  const disputedLines: string[] = [];
  const hypotheses: string[] = [];

  claims.forEach((c, i) => {
    const template = c.strand === "template";
    if (refuted.has(i)) {
      refutedLines.push(line(c) + " (" + c.read + ", " + c.strand + ")");
      return;
    }
    if (disputed.has(i)) {
      disputedLines.push(line(c) + " (" + c.read + ", " + c.strand + ")");
      return;
    }
    if (!template) {
      hypotheses.push(line(c));
      return;
    }
    if (readRank(c.read) >= CHECKED) facts.push(line(c));
    else partial.push(line(c) + " (" + c.read + ")");
  });

  const blocks: string[] = [header.join("\n")];
  const section = (title: string, lines: string[]) => {
    if (lines.length) blocks.push([title, ...lines].join("\n"));
  };
  section("## Facts", facts);
  section("## Partial", partial);
  section("## Refuted", refutedLines);
  section("## Disputed", disputedLines);
  section("## Hypotheses (not evidence)", hypotheses);
  blocks.push(["---", disclaimer, "root: " + locus.root, "licence: MIT"].join("\n"));
  return blocks.join("\n\n") + "\n";
}
