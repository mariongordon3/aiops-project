// Phase 5 SDK spike: can a Strands (TypeScript) agent call Bedrock, use real tools,
// and reach a grounded recommendation? Run locally; no AgentCore deployment involved.
//   KB_ID=... DB_ID=... LB_DIM=app/aiops-alb/... npx tsx src/spike.ts
import { Agent, BedrockModel, tool } from "@strands-agents/sdk";
import { z } from "zod";
import { CloudWatchClient, GetMetricDataCommand } from "@aws-sdk/client-cloudwatch";
import { BedrockAgentRuntimeClient, RetrieveCommand } from "@aws-sdk/client-bedrock-agent-runtime";

const region = process.env.AWS_REGION ?? "us-east-1";
const KB_ID = process.env.KB_ID!;
const DB_ID = process.env.DB_ID ?? "aiops-orders-db";
const LB_DIM = process.env.LB_DIM!;
const MODEL_ID = process.env.MODEL_ID ?? "us.anthropic.claude-sonnet-5-5";
if (!KB_ID || !LB_DIM) throw new Error("Set KB_ID and LB_DIM");

const cw = new CloudWatchClient({ region });
const kb = new BedrockAgentRuntimeClient({ region });

const log = (name: string, detail: unknown) => console.log(`  [tool] ${name} ${JSON.stringify(detail)}`);

const getMetrics = tool({
  name: "get_metrics",
  description:
    "Read CloudWatch metrics for the orders database and API over a time window ending at end_time. " +
    "Returns, per metric, the average and the peak (with the minute it happened).",
  inputSchema: z.object({
    end_time: z.string().describe("ISO-8601 end of the window, e.g. the alarm time plus a few minutes"),
    minutes_back: z.number().int().min(5).max(180).default(30),
  }),
  callback: async ({ end_time, minutes_back }) => {
    log("get_metrics", { end_time, minutes_back });
    const end = new Date(end_time);
    const start = new Date(end.getTime() - minutes_back * 60_000);
    const rds = (id: string, name: string, stat: string) => ({
      Id: id,
      MetricStat: { Metric: { Namespace: "AWS/RDS", MetricName: name, Dimensions: [{ Name: "DBInstanceIdentifier", Value: DB_ID }] }, Period: 60, Stat: stat },
    });
    const res = await cw.send(new GetMetricDataCommand({
      StartTime: start, EndTime: end,
      MetricDataQueries: [
        rds("cpu", "CPUUtilization", "Average"),
        rds("readlat", "ReadLatency", "Average"),
        rds("writelat", "WriteLatency", "Average"),
        rds("conns", "DatabaseConnections", "Maximum"),
        { Id: "resp", MetricStat: { Metric: { Namespace: "AWS/ApplicationELB", MetricName: "TargetResponseTime", Dimensions: [{ Name: "LoadBalancer", Value: LB_DIM }] }, Period: 60, Stat: "p95" } },
        { Id: "reqs", MetricStat: { Metric: { Namespace: "AWS/ApplicationELB", MetricName: "RequestCount", Dimensions: [{ Name: "LoadBalancer", Value: LB_DIM }] }, Period: 60, Stat: "Sum" } },
      ],
    }));
    const labels: Record<string, string> = {
      cpu: "rds_cpu_percent", readlat: "rds_read_latency_seconds", writelat: "rds_write_latency_seconds",
      conns: "rds_connections", resp: "alb_p95_response_seconds", reqs: "alb_requests_per_minute",
    };
    const out: Record<string, unknown> = { window: { start: start.toISOString(), end: end.toISOString() } };
    for (const r of res.MetricDataResults ?? []) {
      const v = r.Values ?? [], t = r.Timestamps ?? [];
      if (!v.length) { out[labels[r.Id!]] = "no data"; continue; }
      const peak = Math.max(...v);
      out[labels[r.Id!]] = {
        average: +(v.reduce((a, b) => a + b, 0) / v.length).toFixed(4),
        peak: +peak.toFixed(4),
        peak_at: t[v.indexOf(peak)]?.toISOString(),
        minutes_with_data: v.length,
      };
    }
    return JSON.stringify(out);
  },
});

const searchIncidents = tool({
  name: "search_incidents",
  description: "Search the historical incident knowledge base for incidents similar to a described symptom pattern. Returns incident IDs, similarity scores, and the incident text including root cause and resolution.",
  inputSchema: z.object({ query: z.string().describe("Symptoms in plain language") }),
  callback: async ({ query }) => {
    log("search_incidents", { query });
    const r = await kb.send(new RetrieveCommand({
      knowledgeBaseId: KB_ID,
      retrievalQuery: { text: query },
      retrievalConfiguration: { vectorSearchConfiguration: { numberOfResults: 4 } },
    }));
    return JSON.stringify((r.retrievalResults ?? []).map((x) => ({
      incident_id: x.metadata?.["incident_id"],
      score: +(x.score ?? 0).toFixed(3),
      text: x.content?.text,
    })));
  },
});

const SYSTEM = `You are an AIOps investigator for an orders-api service (ECS Fargate behind an ALB, RDS PostgreSQL primary).
You receive a CloudWatch alarm event. Investigate before recommending:
1. Read the metrics around the alarm time with get_metrics.
2. Search the incident knowledge base with symptoms you actually observed.
3. Rule out competing explanations using the evidence (for example cache loss, connection exhaustion, a general database slowdown).
Only recommend a read replica if reads are the bottleneck: database CPU is high while write latency stays normal and connections are not exhausted.
Cite incident IDs and metric values. If the evidence does not support a recommendation, say so.
Reply with: Hypothesis, Evidence, Ruled out, Recommendation, Risk and rollback.`;

const event = {
  alarmName: "aiops-db-read-saturation", state: "ALARM", previousState: "OK",
  reason: "aiops-db-cpu-high transitioned to ALARM at 2026-12-14T02:04:49Z",
  description: "Primary DB CPU high and API responses slow while write latency is normal: read-heavy load saturating the primary",
  time: "2026-12-14T02:04:49Z",
};

const agent = new Agent({
  model: new BedrockModel({ region, modelId: MODEL_ID, maxTokens: 2000, temperature: 0 }),
  systemPrompt: SYSTEM,
  tools: [getMetrics, searchIncidents],
});

const t0 = Date.now();
const result = await agent.invoke(`Alarm event:\n${JSON.stringify(event, null, 2)}\n\nInvestigate and recommend.`);
console.log(`\n--- agent answer (${((Date.now() - t0) / 1000).toFixed(1)}s) ---\n${result}`);
