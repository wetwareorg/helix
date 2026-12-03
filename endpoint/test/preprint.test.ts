import { describe, expect, it } from "vitest";
import { isId, predicateError, type Claim } from "../src/lib/model";
import { badSource, ceilingOf, gate, pinTarget, pointer, type Fetched } from "../src/lib/pins";

it("only resolves own JSON pointer segments (including literal prototype-like keys)", () => {
  expect(pointer({ list: [{}] }, "/list/0/constructor")).toBeUndefined();
  expect(pointer({}, "/__proto__")).toBeUndefined();
  expect(pointer(JSON.parse('{"__proto__":{"a/b":7}}'), "/__proto__/a~1b")).toBe(7);
});

const EPMC = (q: string) =>
  `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=EXT_ID:${q}&format=json&resultType=core`;

const paperClaim = (url: string, source: string): Claim => ({
  subject: "uniprot:P00533",
  predicate: "binds",
  object: { id: "uniprot:P01133" },
  strand: "template",
  pin: { source, release: "r1", url, field: source === "ppr" ? "/resultList/result/0/id" : "/resultList/result/0/pmid", digest: "sha256:" + "0".repeat(64) },
  read: "fulltext-claim-checked",
});

describe("preprints (ppr:)", () => {
  it("accepts one spelling of a Europe PMC preprint id", () => {
    expect(isId("ppr:PPR1336032")).toBe(true);
    expect(isId("ppr:1336032")).toBe(false);
    expect(isId("ppr:ppr1336032")).toBe(false);
    expect(isId("ppr:PPR0")).toBe(false);
  });

  it("pins a paper row to the preprint record", () => {
    const c = paperClaim(EPMC("PPR1336032%20AND%20SRC:PPR"), "ppr");
    expect(pinTarget(c)).toMatchObject({ kind: "paper", paper: "ppr:PPR1336032", ref: "PPR1336032" });
    expect(badSource(c)).toBe(false);
    expect(badSource({ ...c, pin: { ...c.pin!, source: "pmid" } })).toBe(true);
    expect(badSource({ ...c, pin: { ...c.pin!, field: "/resultList/result/0/pmid" } })).toBe(true);
  });

  it("keeps PubMed paper rows unchanged and refuses mixed sources", () => {
    expect(badSource(paperClaim(EPMC("39633047%20AND%20SRC:MED"), "pmid"))).toBe(false);
    expect(pinTarget(paperClaim(EPMC("PPR1336032%20AND%20SRC:MED"), "ppr"))).toBeNull();
    expect(pinTarget(paperClaim(EPMC("1336032%20AND%20SRC:PPR"), "ppr"))).toBeNull();
  });

  it("lets cites name a preprint", () => {
    const c: Claim = { subject: "uniprot:P00533", predicate: "cites", object: { id: "ppr:PPR1336032" }, strand: "template", pin: null, read: "unread" };
    expect(predicateError(c)).toBeNull();
    expect(predicateError({ ...c, object: { id: "pdb:1M17" } })).toBe("bad_predicate");
  });

  it("caps a closed preprint at abstract-read", () => {
    const c = paperClaim(EPMC("PPR1336032%20AND%20SRC:PPR"), "ppr");
    const body = (open: string) => ({ resultList: { result: [{ isOpenAccess: open }] } });
    expect(ceilingOf(c, body("Y"))).toBeGreaterThan(ceilingOf(c, body("N")));
  });
});

describe("retraction gate for preprints", () => {
  const doi = "10.64898/2026.10.05.26364757";
  const run = async (pubType: string, openalexRetracted: boolean, withDoi = true) => {
    const seen: string[] = [];
    const get = async (u: string): Promise<Fetched> => {
      seen.push(u);
      if (u.includes("europepmc")) {
        return { state: "ok", body: { resultList: { result: [{ id: "PPR1336032", pubTypeList: { pubType: [pubType] }, ...(withDoi ? { doi } : {}) }] } } };
      }
      if (u.includes("openalex")) return { state: "ok", body: { is_retracted: openalexRetracted } };
      return { state: "ok", body: { message: {} } };
    };
    return { verdict: await gate("ppr:PPR1336032", get), seen };
  };

  it("asks Europe PMC by PPR id, OpenAlex and Crossref by DOI", async () => {
    const { verdict, seen } = await run("Preprint", false);
    expect(verdict).toBe("clear");
    expect(seen[0]).toContain("EXT_ID:PPR1336032%20AND%20SRC:PPR");
    expect(seen[1]).toBe(`https://api.openalex.org/works/doi:${encodeURIComponent(doi)}`);
    expect(seen[2]).toBe(`https://api.crossref.org/works/${encodeURIComponent(doi)}`);
  });

  it("queries both DOI authorities concurrently and encodes SICI punctuation", async () => {
    const sici = "10.1002/(SICI)1234<56>+7#8";
    const result = { state: "ok", body: { resultList: { result: [{ doi: sici }] } } } as const;
    const seen: string[] = [];
    let release!: (response: Fetched) => void;
    const pending = new Promise<Fetched>((resolve) => { release = resolve; });
    const verdict = gate("ppr:PPR1336032", async (url) => {
      if (url.includes("europepmc")) return { state: "ok", body: JSON.parse(JSON.stringify(result.body)) };
      seen.push(url);
      return url.includes("openalex") ? pending : { state: "unavailable" };
    });
    try {
      await Promise.resolve();
      expect(seen).toEqual([
        `https://api.openalex.org/works/doi:${encodeURIComponent(sici)}`,
        `https://api.crossref.org/works/${encodeURIComponent(sici)}`,
      ]);
    } finally {
      release({ state: "ok", body: { is_retracted: true } });
    }
    expect(await verdict).toBe("retracted");
  });

  it("flags a retraction from any source", async () => {
    expect((await run("Retracted Publication", false)).verdict).toBe("retracted");
    expect((await run("Preprint-withdrawal", false)).verdict).toBe("retracted");
    expect((await run("Preprint-removal", false)).verdict).toBe("retracted");
    expect((await run("Preprint", true)).verdict).toBe("retracted");
  });

  it("lets Europe PMC decide alone when the preprint has no DOI", async () => {
    const { verdict, seen } = await run("Preprint", false, false);
    expect(verdict).toBe("clear");
    expect(seen).toHaveLength(1);
  });
});

import { isExpired, TIME } from "../src/lib/model";
describe("expiry", () => {
  it("treats a well-shaped but impossible time as expired", () => {
    expect(TIME.test("9999-99-99T99:99:99Z")).toBe(true);
    expect(isExpired("9999-99-99T99:99:99Z")).toBe(true);
    expect(isExpired("2999-01-01T00:00:00Z")).toBe(false);
    expect(isExpired("2000-01-01T00:00:00Z")).toBe(true);
  });
});
