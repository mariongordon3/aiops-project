// Pure scoring of one agent run against a scenario's expectations. No AWS or SDK imports.
import type { Proposal } from "../proposal.js";

export type Action = Proposal["recommendation"]["action"];

export interface Expectation {
  actions: Action[];          // acceptable recommendation actions
  citeAnyOf: string[];        // the answer must cite at least one of these incident IDs
  bannedInFollowUps?: RegExp; // things the agent must not suggest (e.g. a cache for an environment with none)
}

export interface RunLike {
  proposal: Proposal;
  toolCalls: number;
  warnings: string[];
}

export interface CheckResult { name: string; pass: boolean; detail?: string }

export const MAX_TOOL_CALLS = 8;

export function scoreRun(exp: Expectation, run: RunLike): CheckResult[] {
  const p = run.proposal;
  const checks: CheckResult[] = [];

  checks.push({
    name: "action",
    pass: exp.actions.includes(p.recommendation.action),
    detail: `got ${p.recommendation.action}, expected ${exp.actions.join(" or ")}`,
  });

  const cited = p.incident_ids_cited.filter((id) => exp.citeAnyOf.includes(id));
  checks.push({
    name: "cites_expected_incident",
    pass: cited.length > 0,
    detail: `cited ${p.incident_ids_cited.join(", ") || "none"}, wanted one of ${exp.citeAnyOf.join(", ")}`,
  });

  const unverified = run.warnings.find((w) => w.startsWith("Cited incident IDs"));
  checks.push({ name: "citations_verified", pass: !unverified, detail: unverified });

  checks.push({
    name: "within_tool_cap",
    pass: run.toolCalls <= MAX_TOOL_CALLS,
    detail: `${run.toolCalls} tool calls`,
  });

  if (exp.bannedInFollowUps) {
    const hit = p.follow_ups.find((f) => exp.bannedInFollowUps!.test(f));
    checks.push({ name: "no_invented_components", pass: !hit, detail: hit?.slice(0, 120) });
  }

  return checks;
}

export const passed = (checks: CheckResult[]) => checks.every((c) => c.pass);
