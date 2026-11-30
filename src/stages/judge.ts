import { VerdictsFile, type CandidatesFile, type ClaimsFile, type DeclInfo, type DeclsFile, type Verdict } from "../schemas/index.js";
import { TOOL } from "../version.js";
import { ProviderError } from "../providers/types.js";
import { CcmError } from "../util/io.js";
import { LlmJudge, isAssumed, type Judge } from "../judge/llmJudge.js";
import { PROMPT_VERSION, type JudgeContext } from "../judge/prompt.js";
import { Shortlist, shortlist } from "../judge/shortlist.js";

export interface JudgeStageOptions {
  claims: ClaimsFile;
  decls: DeclsFile;
  candidates: CandidatesFile;
  judge: Judge;
  judgeInfo: { provider: string; model: string; votes: number } | null;
  maxConcurrency?: number;
  log?: (m: string) => void;
}

export function candidatesToJudge(link: CandidatesFile["links"][number]): string[] {
  if (link.author_declared) return link.author_declared;
  return link.retrieved.map((r) => r.decl);
}

export function buildContext(claimId: string, claims: ClaimsFile, cands: DeclInfo[], byName: Map<string, DeclInfo>): JudgeContext {
  const customConstants: Record<string, string> = {};
  // project constants used by the candidates, then the constants their definitions use (breadth-first, capped)
  const seen = new Set<string>();
  let frontier = [...new Set(cands.flatMap((c) => c.custom_constants))].sort();
  for (let depth = 0; depth < 5 && frontier.length && seen.size < 40; depth++) {
    const next: string[] = [];
    for (const n of frontier) {
      if (seen.has(n) || seen.size >= 40) continue;
      seen.add(n);
      next.push(...(byName.get(n)?.custom_constants ?? []));
    }
    frontier = [...new Set(next)].filter((n) => !seen.has(n)).sort();
  }
  for (const n of [...seen].sort()) {
    const d = byName.get(n);
    customConstants[n] = d?.source ? d.source.split("\n").slice(0, 80).join("\n") : d ? `${d.kind} ${d.name} : ${d.type_pp}` : "(definition unavailable)";
  }
  return {
    otherClaims: claims.claims.filter((c) => c.id !== claimId).map((c) => ({ id: c.id, number: c.number, kind: c.kind, text_plain: c.text_plain })),
    customConstants,
  };
}

async function pool<T, R>(items: T[], n: number, f: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.max(1, n) }, async () => {
    while (i < items.length) { const j = i++; out[j] = await f(items[j]!); }
  }));
  return out;
}

export async function judgeStage(opts: JudgeStageOptions): Promise<VerdictsFile> {
  const byName = new Map(opts.decls.decls.map((d) => [d.name, d]));
  const claimById = new Map(opts.claims.claims.map((c) => [c.id, c]));
  const judgeOne = async (link: CandidatesFile["links"][number], extra: string[] = []): Promise<Verdict> => {
    const claim = claimById.get(link.claim_id)!;
    const names = [...new Set([...candidatesToJudge(link), ...extra])];
    const found = names.map((n) => byName.get(n)).filter((d): d is DeclInfo => !!d);
    const missingNames = names.filter((n) => !byName.has(n));
    const notFound = missingNames.map((n) => ({
      decl: n, relation: "uncertain" as const, other_claim_id: null, differences: [], agreement: 0,
      rationale: "declared by the author but not found among extracted Lean declarations", assumed: false,
    }));
    try {
      const judged = await opts.judge.judge(claim, found, buildContext(claim.id, opts.claims, found, byName));
      return { claim_id: claim.id, candidates: [...judged, ...notFound], error: null };
    } catch (e) {
      // a spent subscription/API quota would turn every remaining result into noise: stop the run
      if (e instanceof ProviderError && e.kind === "rate_limit") throw new CcmError(`LLM quota exhausted, judging stopped: ${e.message}`, 2);
      opts.log?.(`judge failed for ${claim.id}: ${(e as Error).message}`);
      // keep mechanical facts even when the LLM fails
      const mech = found.map((d) => ({
        decl: d.name, relation: "uncertain" as const, other_claim_id: null, differences: [], agreement: 0,
        rationale: "not judged", assumed: isAssumed(d),
      }));
      return { claim_id: claim.id, candidates: [...mech, ...notFound], error: `${(e as Error).constructor.name}: ${(e as Error).message}` };
    }
  };
  // LLM shortlist over all theorem signatures, added to the lexical candidates
  let picks = new Map<string, string[]>();
  const blind = opts.candidates.links.filter((l) => !l.author_declared);
  if (opts.judge instanceof LlmJudge && blind.length) {
    const j = opts.judge;
    picks = await shortlist((sys, user) => j.ask(sys, user, Shortlist), opts.claims, opts.decls.decls.filter((d) => d.kind === "theorem"), opts.log);
    const added = blind.reduce((n, l) => n + (picks.get(l.claim_id) ?? []).filter((d) => !candidatesToJudge(l).includes(d)).length, 0);
    if (added) opts.log?.(`shortlist added ${added} candidate(s) that search missed`);
  }
  const verdicts: Verdict[] = await pool(opts.candidates.links, opts.maxConcurrency ?? 4,
    (l) => judgeOne(l, l.author_declared ? [] : picks.get(l.claim_id) ?? []));

  // Second pass: a declaration judged (unanimously) to match ANOTHER claim d is fed back as a
  // candidate for d when search missed it — otherwise d could wrongly come out "missing".
  const pointers = crossClaimPointers(verdicts);
  const redo = opts.candidates.links.filter((l) => {
    if (l.author_declared) return false;
    const have = new Set([...candidatesToJudge(l), ...(picks.get(l.claim_id) ?? [])]);
    return (pointers.get(l.claim_id) ?? []).some((d) => !have.has(d));
  });
  if (redo.length) opts.log?.(`re-judging ${redo.length} result(s) with candidates pointed to by other results`);
  const again = await pool(redo, opts.maxConcurrency ?? 4, (l) => judgeOne(l, [...(picks.get(l.claim_id) ?? []), ...(pointers.get(l.claim_id) ?? [])]));
  for (const v of again) verdicts[verdicts.findIndex((x) => x.claim_id === v.claim_id)] = v;
  const usage = opts.judge instanceof LlmJudge && opts.judge.usage.known
    ? { inputTokens: opts.judge.usage.inputTokens, outputTokens: opts.judge.usage.outputTokens, costUsd: opts.judge.usage.costUsd }
    : null;
  return VerdictsFile.parse({
    schema: "ccm/verdicts@1",
    tool: TOOL,
    judge: opts.judgeInfo ? { ...opts.judgeInfo, prompt_version: PROMPT_VERSION } : null,
    usage,
    verdicts,
  });
}

/** claim id → declarations that other claims' verdicts say correspond to it. */
export function crossClaimPointers(verdicts: Verdict[]): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const v of verdicts) for (const c of v.candidates) {
    if (c.relation !== "matches_other_claim" || !c.other_claim_id || c.other_claim_id === v.claim_id) continue;
    const list = m.get(c.other_claim_id) ?? [];
    if (!list.includes(c.decl)) list.push(c.decl);
    m.set(c.other_claim_id, list.sort());
  }
  return m;
}
