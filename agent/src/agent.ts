import { Agent, BedrockModel, BeforeToolCallEvent, AfterToolCallEvent } from "@strands-agents/sdk";
import { applyGate, toolResultJson, type GateResult } from "./gate.js";
import { createToolLimiter } from "./limits.js";
import { ProposalSchema, unverifiedCitations, type Proposal } from "./proposal.js";
import { createTools, type RunContext, type ToolConfig } from "./tools.js";
import type { Tool } from "@strands-agents/sdk";

export interface AlarmEvent {
  alarmName: string;
  state: string;
  previousState?: string;
  reason?: string;
  description?: string;
  time: string;
}

export interface InvestigationOptions {
  modelId: string;
  maxToolCalls?: number; // default 8
  timeoutMs?: number;    // default 120 s
  // Lets the scoring harness replace the tools with scenario data. Receives the run context so a
  // real search_incidents can still record which incident IDs were retrieved.
  makeTools?: (ctx: RunContext) => Tool[];
}

export interface InvestigationResult {
  proposal: Proposal;
  toolCalls: number;
  warnings: string[];
  durationMs: number;
  gate: GateResult;      // result of the deterministic replica checks
  modelAction: string;   // what the model recommended before the gate
  downgraded: boolean;   // true if the gate changed the model's create_read_replica recommendation
}


const SYSTEM = `You are an AIOps investigator for the orders-api service. You receive a CloudWatch alarm event.

Process:
1. Call get_environment once to learn what actually exists. It is the only source of truth about the architecture.
2. Call get_metrics once with the alarm time. Compare each metric's window to its baseline; do not call something a spike unless the baseline supports it.
3. Call search_incidents with the symptoms you observed (not your guess), then read the returned incidents.
4. Rule out competing explanations using evidence, not assumption.

Rules:
- Use only facts returned by the tools. If you did not retrieve a value, say it is unknown. Never invent instance sizes, components, thresholds or baselines.
- Never recommend adding or changing components that are unrelated to this alarm. Do not mention components that get_environment says do not exist (for example, do not suggest a cache layer).
- If the baseline looks abnormal (for example it contains a CPU peak or heavy traffic similar to the alarm window), say that the baseline is unreliable and lower your confidence; do not describe it as normal behaviour. Check minutes_in_period before reading a median.
- Recommend create_read_replica only if: database CPU is high, write latency is normal, connections are not exhausted, the app tier is not the bottleneck, and no read replica already exists. Otherwise recommend no_action or needs_human_investigation.
- Confidence must reflect the evidence. Use high only when the metrics, the environment and a retrieved incident all agree. Use low when the alarm description does not match the data (for example CPU high but response times normal, or CPU the same as its baseline), and say so.
- expected_effect must say what the recommended action will change and what it will not (for example, a replica of the same size takes read load off the primary but does not make each read faster). For no_action, say what stays unchanged.
- Put at most 3 follow_ups, each directly related to the cause of this alarm (for example adding an index for the read queries). Do not pad the list.
- incident_ids_cited may contain only incident IDs returned by search_incidents.
Finish by producing the structured proposal.`;

export async function investigate(event: AlarmEvent, cfg: ToolConfig, opts: InvestigationOptions): Promise<InvestigationResult> {
  const ctx: RunContext = { retrievedIncidentIds: new Set() };
  const limiter = createToolLimiter(opts.maxToolCalls ?? 8);

  const agent = new Agent({
    model: new BedrockModel({ region: cfg.region, modelId: opts.modelId, maxTokens: 3000, temperature: 0 }),
    systemPrompt: SYSTEM,
    tools: opts.makeTools ? opts.makeTools(ctx) : createTools(cfg, ctx),
    structuredOutputSchema: ProposalSchema,
    printer: false,
  });
  agent.addHook(BeforeToolCallEvent, (e) => limiter.check(e));
  // Keep the raw environment and metrics so the gate checks the data, not the model's summary.
  const seen: { environment?: unknown; metrics?: unknown } = {};
  agent.addHook(AfterToolCallEvent, (e) => {
    if (e.toolUse.name === "get_environment") seen.environment = toolResultJson(e.result);
    if (e.toolUse.name === "get_metrics") seen.metrics = toolResultJson(e.result);
  });

  const started = Date.now();
  const timeoutMs = opts.timeoutMs ?? 120_000;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Investigation timed out after ${timeoutMs / 1000}s`)), timeoutMs);
  });

  try {
    const result = await Promise.race([
      agent.invoke(`Alarm event:\n${JSON.stringify(event, null, 2)}\n\nInvestigate and produce your proposal.`),
      timeout,
    ]);
    const modelProposal = ProposalSchema.parse(result.structuredOutput);
    const { proposal, gate, downgraded } = applyGate(modelProposal, seen);
    const warnings: string[] = [];
    if (downgraded) warnings.push(`Gate blocked create_read_replica: ${[...gate.failures, ...gate.skipped].join("; ")}`);
    const bad = unverifiedCitations(proposal, ctx.retrievedIncidentIds);
    if (bad.length) warnings.push(`Cited incident IDs that search_incidents never returned: ${bad.join(", ")}`);
    if (limiter.calls > (opts.maxToolCalls ?? 8)) warnings.push(`Tool call limit exceeded (${limiter.calls} attempted)`);
    return { proposal, toolCalls: limiter.calls, warnings, durationMs: Date.now() - started, gate, downgraded, modelAction: modelProposal.recommendation.action };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
