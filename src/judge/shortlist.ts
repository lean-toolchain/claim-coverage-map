import { z } from "zod";
import type { ClaimsFile, DeclInfo } from "../schemas/index.js";

/**
 * Lexical search misses theorems whose Lean wording shares no words with the paper
 * (`#{p ≤ X : …} ≤ C X/(log X)^{2α}` vs `irregularPrimesUpTo … =O[atTop] …`). The model sees every
 * result and every theorem signature (in chunks) and names likely matches per result.
 */
export const SHORTLIST_SYSTEM = `You match results of a mathematics paper to Lean theorems that may formalize them.
You get the paper's results and a list of Lean theorem signatures. For each result, name the Lean
theorems (exact names from the list) that could state it, a special case, a generalization, or its
main part; at most 5 per result, best first. Prefer recall: include plausible ones. Omit results
with no plausible theorem. Use only names from the list.`;

export const Shortlist = z.object({
  picks: z.array(z.object({ claim_id: z.string(), decls: z.array(z.string()) })),
});

export const SHORTLIST_CHUNK = 300;

export function shortlistPrompts(claims: ClaimsFile, theorems: DeclInfo[]): string[] {
  const results = claims.claims
    .map((c) => `- ${c.id} (${c.kind} ${c.number}${c.title ? `, ${c.title}` : ""}): ${c.text_plain.replace(/\s+/g, " ").slice(0, 500)}`)
    .join("\n");
  const out: string[] = [];
  for (let i = 0; i < theorems.length; i += SHORTLIST_CHUNK) {
    const list = theorems.slice(i, i + SHORTLIST_CHUNK)
      .map((d) => `- ${d.name} : ${d.type_pp.replace(/\s+/g, " ").slice(0, 300)}`).join("\n");
    out.push(`## Paper results\n${results}\n\n## Lean theorems\n${list}\n`);
  }
  return out;
}

/** claim id → suggested theorem names (validated against the list). */
export async function shortlist(
  ask: (system: string, user: string) => Promise<z.infer<typeof Shortlist>>,
  claims: ClaimsFile, theorems: DeclInfo[], log?: (m: string) => void,
): Promise<Map<string, string[]>> {
  const names = new Set(theorems.map((d) => d.name));
  const ids = new Set(claims.claims.map((c) => c.id));
  const m = new Map<string, string[]>();
  for (const user of shortlistPrompts(claims, theorems)) {
    let r: z.infer<typeof Shortlist>;
    try { r = await ask(SHORTLIST_SYSTEM, user); } catch (e) { log?.(`candidate shortlist skipped: ${(e as Error).message}`); return m; }
    for (const p of r.picks) {
      if (!ids.has(p.claim_id)) continue;
      const ok = p.decls.filter((d) => names.has(d)).slice(0, 5);
      m.set(p.claim_id, [...new Set([...(m.get(p.claim_id) ?? []), ...ok])]);
    }
  }
  return m;
}
