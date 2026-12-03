import {
  CHECKED, namespaceOf, readRank, type Claim, type Code,
} from "./model";
import type { Json } from "./jcs";
import {
  PAPER_NAMESPACES, PAPER_PREDICATES, badSource, binds, ceilingOf, fetchJson, gate, pinDigest, pointer, pinTarget,
  type Fetched,
} from "./pins";

const MAX_FETCHES = 64;
const MAX_PARALLEL_FETCHES = 6;

class Fetcher {
  private cache = new Map<string, Promise<Fetched>>();
  private active = 0;
  private waiting: (() => void)[] = [];

  constructor(private readonly path: URL) {}

  async get(url: string): Promise<Fetched | "too_many"> {
    const hit = this.cache.get(url);
    if (hit) return hit;
    if (this.cache.size >= MAX_FETCHES) return "too_many";
    const got = this.fetch(url);
    this.cache.set(url, got);
    return got;
  }

  private async fetch(url: string): Promise<Fetched> {
    if (this.active >= MAX_PARALLEL_FETCHES) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else {
      this.active++;
    }
    try {
      const target = new URL(this.path.href);
      target.searchParams.set("url", url);
      return await fetchJson(target.href);
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }
}

export async function checkPins(claims: Claim[], mirrors: string | undefined, isNew = false): Promise<Code | null> {
  let paths: URL[];
  try {
    paths = (mirrors ?? "").split(",").map(path => new URL(path.trim()));
  } catch {
    return "unavailable";
  }
  if (paths.length !== 2 || paths[0].origin === paths[1].origin ||
    paths.some(path => path.protocol !== "https:" || path.username || path.password || path.search || path.hash))
    return "unavailable";
  let unavailable = false;
  for (const path of paths) {
    const code = await checkPath(claims, path, isNew);
    if (code === "unavailable") unavailable = true;
    else if (code) return code;
  }
  return unavailable ? "unavailable" : null;
}

async function checkPath(claims: Claim[], path: URL, isNew: boolean): Promise<Code | null> {
  const templates = claims.filter(c => c.strand === "template");
  for (const c of templates) {
    if (!c.pin) return "unpinned";
    if (badSource(c)) return "bad_source";
  }
  const fetcher = new Fetcher(path);

  const pinned = await Promise.all(templates.map((c) => fetcher.get(c.pin!.url)));
  let i = 0;
  for (const c of templates) {
    const pin = c.pin!;
    const got = pinned[i++];
    if (got === "too_many") return "too_large";
    if (got.state === "unavailable") return "unavailable";
    const missingCode: Code = isNew && c.predicate === "label" ? "unknown_locus" : "evidence_mismatch";
    if (got.state === "absent") return missingCode;
    const value = pointer(got.body, pin.field);
    if (value === undefined) return missingCode;
    if ((await pinDigest(value)) !== pin.digest) return "hash_drift";

    const target = pinTarget(c);
    if (!target) return "bad_source";
    if (target.kind === "paper") {
      if (c.predicate === "cites" && (!("id" in c.object) || c.object.id !== target.paper)) return "evidence_mismatch";
      if (String(value) !== target.ref) return "evidence_mismatch";
    } else if (!binds(c, value)) {
      return "evidence_mismatch";
    }
  }

  // 18. read ceilings and attestations
  for (const c of templates) {
    const paperRow = PAPER_PREDICATES.includes(c.predicate);
    let body: Json | null = null;
    if (paperRow) {
      const got = await fetcher.get(c.pin!.url);
      if (got === "too_many") return "too_large";
      if (got.state !== "ok") return "unavailable";
      body = got.body;
    }
    const rank = readRank(c.read);
    if (rank > CHECKED || rank > ceilingOf(c, body)) return "read_ceiling";
  }

  // 19. the retraction gate, for every paper a template claim pins or cites
  const papers = new Set<string>();
  const isPaper = (id: string) => PAPER_NAMESPACES.includes(namespaceOf(id));
  for (const c of templates) {
    if (isPaper(c.subject)) papers.add(c.subject);
    if ("id" in c.object && isPaper(c.object.id)) papers.add(c.object.id);
    const target = pinTarget(c);
    if (target?.kind === "paper") papers.add(target.paper);
  }
  const paperList = [...papers];
  for (let i = 0; i < paperList.length; i += MAX_PARALLEL_FETCHES) {
    const verdicts = await Promise.all(paperList.slice(i, i + MAX_PARALLEL_FETCHES).map((paper) =>
      gate(paper, (u) => fetcher.get(u))
    ));
    for (const verdict of verdicts) {
      if (verdict !== "clear") return verdict;
    }
  }

  return null;
}
