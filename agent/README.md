# AIOps agent: SDK spike

`src/spike.ts` replays the real 2026-12-14T02:04:49Z `aiops-db-read-saturation` alarm against a Strands (TypeScript)
agent with two real tools: CloudWatch metrics and the incident Knowledge Base.

Findings (Phase 5 spike):
- `@strands-agents/sdk` 1.28.0 and `bedrock-agentcore` 0.6.0 work; Terraform has `aws_bedrockagentcore_agent_runtime`
  (container or `NODE_22` code package), `_gateway` and `_gateway_target`.
- Claude Sonnet 4.6 (`global.anthropic.claude-sonnet-4-6`): 2 tool calls, 22.7 s, correct recommendation citing INC-001.
  It also invented context (a "db.t3.medium", an ElastiCache layer, a "~1 s baseline") and used a window average as a
  baseline. Fixes: an environment tool, baseline metrics, structured output, a tool-call cap.
- Amazon Nova Pro looped on tool calls (70+) and crashed; not suitable.
- Anthropic models need the one-time use-case form (Bedrock console / `put-use-case-for-model-access`).

## Structure (after the spike)
- `src/tools.ts` `get_environment` (real RDS/ECS facts), `get_metrics` (window vs baseline, sparse-series aware), `search_incidents` (KB).
- `src/proposal.ts` Zod schema for the structured proposal; `unverifiedCitations` flags incident IDs the agent never retrieved.
- `src/limits.ts` tool-call cap (default 8); `src/agent.ts` `investigate()` also has a 120 s timeout.
- `src/run-local.ts` replays an alarm: `KB_ID=... LB_DIM=app/aiops-alb/... npx tsx src/run-local.ts`.

Result on the real 2026-12-14T02:04:49Z alarm (Sonnet 4.6): 4 tool calls, ~26 s, `create_read_replica`, confidence medium,
flagged its own baseline as unreliable (it contained an earlier load test), cited only INC-001, 3 follow-ups.
The agent's role will need: cloudwatch:GetMetricData, rds:DescribeDBInstances, ecs:DescribeServices,
ecs:DescribeTaskDefinition, bedrock:Retrieve, bedrock:InvokeModel.
