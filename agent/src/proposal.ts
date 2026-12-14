import { z } from "zod";

// The agent's final output. Phase 6's approval step reads this, so it is structured, not prose.
export const ProposalSchema = z.object({
  alarm: z.string().describe("Name of the alarm that triggered the investigation"),
  hypothesis: z.string().describe("Most likely root cause, one or two sentences"),
  confidence: z.enum(["low", "medium", "high"]),
  evidence: z.array(z.object({
    claim: z.string(),
    source: z.enum(["metrics", "incident_kb", "environment"]),
    detail: z.string().describe("The specific values or incident IDs, copied from tool results"),
  })).min(1),
  ruled_out: z.array(z.object({ cause: z.string(), reason: z.string() })),
  recommendation: z.object({
    action: z.enum(["create_read_replica", "no_action", "needs_human_investigation"]),
    rationale: z.string(),
  }),
  expected_effect: z.string().describe("What the action will change and what it will not, in plain words"),
  follow_ups: z.array(z.string()).describe("Other worthwhile changes, e.g. adding an index. Not executed automatically."),
  risk: z.string(),
  rollback: z.string(),
  incident_ids_cited: z.array(z.string()).describe("Incident IDs (e.g. INC-001) the reasoning relied on"),
});

export type Proposal = z.infer<typeof ProposalSchema>;

// Incident IDs the agent cites must have been returned by search_incidents in this run.
export function unverifiedCitations(proposal: Pick<Proposal, "incident_ids_cited">, retrieved: Set<string>): string[] {
  return proposal.incident_ids_cited.filter((id) => !retrieved.has(id));
}
