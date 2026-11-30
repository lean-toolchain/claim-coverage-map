import { execa } from "execa";
import { ProviderError, type CompleteRequest, type CompleteResult, type LlmProvider, type ProviderConfig } from "./types.js";
import { schemaInstruction, withRateLimitRetry, withSchemaRetry } from "./structured.js";

export class ClaudeCodeProvider implements LlmProvider {
  readonly id = "claude-code";
  readonly capabilities = { nativeStructuredOutput: false, reportsUsage: true };
  private binary: string;
  constructor(cfg: ProviderConfig) {
    this.binary = cfg.binary ?? "claude";
  }
  async complete<T>(req: CompleteRequest<T>): Promise<CompleteResult<T>> {
    let usage: CompleteResult<T>["usage"];
    let model = req.model;
    let stop = "end_turn";
    const output = await withSchemaRetry(req.schema, async (extra) => {
      const run = async () => {
        const r = await execa(
          this.binary,
          ["-p", "--output-format", "json", "--tools", "", "--model", req.model, "--append-system-prompt", req.system],
          { input: req.user + schemaInstruction(req.schema) + extra, reject: false, cancelSignal: req.signal, timeout: 1_800_000 },
        );
        const text = String(r.stdout);
        // the CLI reports most failures (including subscription limits) as JSON on stdout, exit 1
        let env: { result?: string; is_error?: boolean; usage?: { input_tokens?: number; output_tokens?: number }; total_cost_usd?: number; modelUsage?: Record<string, unknown> } | null = null;
        try { env = JSON.parse(text); } catch { /* not JSON */ }
        const said = `${env?.result ?? text} ${r.stderr}`.trim();
        if (/usage limit|rate limit|hit your .*limit|limit reached|resets? (at )?\d/i.test(said)) throw new ProviderError("rate_limit", `claude subscription limit reached: ${said.slice(0, 200)}`);
        if (r.timedOut) throw new ProviderError("other", "claude did not answer within 30 minutes (timed out)");
        if (r.exitCode !== 0 || !env || env.is_error) {
          const how = r.exitCode == null ? `was terminated (${r.signal ?? "unknown signal"})` : `exited ${r.exitCode}`;
          throw new ProviderError("other", `claude ${how}: ${said.slice(0, 500) || "(no output)"}`);
        }
        if (env.usage) usage = { inputTokens: env.usage.input_tokens ?? 0, outputTokens: env.usage.output_tokens ?? 0, costUsd: env.total_cost_usd };
        if (env.modelUsage) model = Object.keys(env.modelUsage)[0] ?? model;
        stop = "end_turn";
        return env.result ?? "";
      };
      return withRateLimitRetry(run, (e) => e instanceof ProviderError && e.kind === "rate_limit", 30_000);
    });
    return { output, usage, raw: { model, stopReason: stop } };
  }
}
