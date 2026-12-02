import { describe, expect, it } from "vitest";
import PROGRAMMABLE_RECEPTORS from "../../campaigns/examples/programmable-receptors.json";
import TYPABLE_TRANSPORTERS from "../../campaigns/examples/typable-transporters.json";
import FRONTIERS from "../../campaigns/frontiers.json";
import md from "../../campaigns/pace-frontier.md?raw";

type Sub = Record<string, { parent: string; go: string; go_name: string }>;
const fn = FRONTIERS.function as { top: string[]; sub: Sub };
const cc = FRONTIERS.compartment as { top: string[]; sub: Sub };
const resolve = (axis: { top: string[]; sub: Sub }, t: string) => (axis.top.includes(t) ? t : axis.sub[t]?.parent ?? null);

describe("campaigns/frontiers.json (pace-frontier/2)", () => {
  it("top-level enums match the Frontier grammar in pace-frontier.md", () => {
    const line = (k: string) => md.match(new RegExp(`^${k}\\s+=\\s+([a-z| ]+)$`, "m"))![1].split("|").map((s: string) => s.trim());
    expect(line("Function")).toEqual(fn.top);
    expect(line("Compartment")).toEqual(cc.top);
  });

  it("every subfrontier maps to one top-level parent with a GO anchor, and the markdown tables agree", () => {
    for (const axis of [fn, cc]) {
      for (const [t, s] of Object.entries(axis.sub)) {
        expect(axis.top).not.toContain(t);
        expect(axis.top).toContain(s.parent);
        expect(s.go).toMatch(/^GO:[0-9]{7}$/);
        expect(md).toContain(`| \`${t}\` | \`${s.parent}\` | ${s.go} ${s.go_name} |`);
      }
    }
    const rows = md.split("\n").filter((l: string) => l.startsWith("| `") && l.includes(" | GO:"));
    expect(rows.length).toBe(Object.keys(fn.sub).length + Object.keys(cc.sub).length);
  });

  it("every registered frontier and example manifest resolves with zero undeclared tokens", () => {
    const examples = [PROGRAMMABLE_RECEPTORS.frontier, TYPABLE_TRANSPORTERS.frontier];
    expect(FRONTIERS.frontiers.length).toBe(40);
    for (const f of [...FRONTIERS.frontiers, ...examples]) {
      expect(resolve(fn, f.function), f.function).not.toBeNull();
      expect(resolve(cc, f.compartment), f.compartment).not.toBeNull();
    }
    expect(resolve(fn, "telepathy")).toBeNull();
    expect(resolve(cc, "Membrane")).toBeNull();
  });
});
