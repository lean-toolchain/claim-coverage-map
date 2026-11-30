import { describe, expect, it } from "vitest";
import { shortlist, shortlistPrompts, SHORTLIST_CHUNK } from "../src/judge/shortlist.js";
import type { ClaimsFile, DeclInfo } from "../src/schemas/index.js";

const claims = { claims: [{ id: "c-thm-1", kind: "theorem", number: "1.1", title: null, text_plain: "almost every prime is regular" }] } as unknown as ClaimsFile;
const thm = (name: string) => ({ name, type_pp: "P", kind: "theorem" }) as unknown as DeclInfo;

describe("shortlist", () => {
  it("chunks the theorem list and keeps only known names and claims", async () => {
    const ths = Array.from({ length: SHORTLIST_CHUNK + 1 }, (_, i) => thm(`t${i}`));
    expect(shortlistPrompts(claims, ths)).toHaveLength(2);
    const m = await shortlist(async () => ({ picks: [{ claim_id: "c-thm-1", decls: ["t3", "made_up"] }, { claim_id: "nope", decls: ["t1"] }] }), claims, ths);
    expect(m.get("c-thm-1")).toEqual(["t3"]);
    expect(m.has("nope")).toBe(false);
  });
  it("is skipped, not fatal, when the model call fails", async () => {
    const m = await shortlist(async () => { throw new Error("offline"); }, claims, [thm("a")]);
    expect(m.size).toBe(0);
  });
});
