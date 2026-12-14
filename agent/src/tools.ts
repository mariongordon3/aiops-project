import { tool } from "@strands-agents/sdk";
import { z } from "zod";
import { CloudWatchClient, GetMetricDataCommand, type MetricDataQuery } from "@aws-sdk/client-cloudwatch";
import { BedrockAgentRuntimeClient, RetrieveCommand } from "@aws-sdk/client-bedrock-agent-runtime";
import { RDSClient, DescribeDBInstancesCommand } from "@aws-sdk/client-rds";
import { ECSClient, DescribeServicesCommand, DescribeTaskDefinitionCommand } from "@aws-sdk/client-ecs";
import { fillZeroMinutes, minutesBetween, summarize, windows } from "./stats.js";

export interface ToolConfig {
  region: string;
  knowledgeBaseId: string;
  dbInstanceId: string;
  loadBalancerDimension: string; // e.g. app/aiops-alb/ad8b79e2f65ef1ee
  ecsCluster: string;
  ecsService: string;
}

// Collects what the tools returned so the final answer can be checked against it.
export interface RunContext { retrievedIncidentIds: Set<string> }


// Tool specs are shared with the scoring harness so its fake tools look identical to the model.
export const getMetricsSpec = {
  name: "get_metrics",
  description:
    "Read CloudWatch metrics around an alarm. Returns two periods for each metric: 'window' (around the alarm) and " +
    "'baseline' (the 30 minutes before the window), each with average, median, peak and when the peak happened. " +
    "Compare the window to the baseline to judge whether something really changed. Each period reports 'points' (minutes with " +
    "data) out of 'minutes_in_period'. 'no data' or few points for response time means there was little or no traffic, " +
    "so a high median over few points describes only the busy minutes. The baseline may contain earlier incidents or " +
    "load tests; say so if the baseline looks abnormal instead of treating it as normal. Call this once.",
  inputSchema: z.object({
    alarm_time: z.string().describe("ISO-8601 time the alarm fired, from the alarm event"),
    minutes_before: z.number().int().min(5).max(120).default(20),
    minutes_after: z.number().int().min(0).max(30).default(5),
  }),
};

export const getEnvironmentSpec = {
  name: "get_environment",
  description:
    "Describe the environment being investigated: database instance class, replicas, backup retention, app task size and " +
    "connection pool settings, and which components exist. Treat this as the only source of truth about the architecture. " +
    "Call this once, first.",
  inputSchema: z.object({}),
};

export const searchIncidentsSpec = {
  name: "search_incidents",
  description:
    "Search the historical incident knowledge base for incidents similar to symptoms you observed. Returns incident IDs, " +
    "similarity scores and the incident text (root cause, resolution). Describe observed symptoms, not your guess.",
  inputSchema: z.object({ query: z.string().describe("Observed symptoms in plain language") }),
};

export function createTools(cfg: ToolConfig, ctx: RunContext) {
  const cw = new CloudWatchClient({ region: cfg.region });
  const kb = new BedrockAgentRuntimeClient({ region: cfg.region });
  const rds = new RDSClient({ region: cfg.region });
  const ecs = new ECSClient({ region: cfg.region });

  const rdsMetric = (id: string, name: string, stat: string): MetricDataQuery => ({
    Id: id,
    MetricStat: { Metric: { Namespace: "AWS/RDS", MetricName: name, Dimensions: [{ Name: "DBInstanceIdentifier", Value: cfg.dbInstanceId }] }, Period: 60, Stat: stat },
  });
  const queries: MetricDataQuery[] = [
    rdsMetric("rds_cpu_percent", "CPUUtilization", "Average"),
    rdsMetric("rds_read_latency_seconds", "ReadLatency", "Average"),
    rdsMetric("rds_write_latency_seconds", "WriteLatency", "Average"),
    rdsMetric("rds_connections", "DatabaseConnections", "Maximum"),
    { Id: "alb_p95_response_seconds", MetricStat: { Metric: { Namespace: "AWS/ApplicationELB", MetricName: "TargetResponseTime", Dimensions: [{ Name: "LoadBalancer", Value: cfg.loadBalancerDimension }] }, Period: 60, Stat: "p95" } },
    { Id: "alb_requests_per_minute", MetricStat: { Metric: { Namespace: "AWS/ApplicationELB", MetricName: "RequestCount", Dimensions: [{ Name: "LoadBalancer", Value: cfg.loadBalancerDimension }] }, Period: 60, Stat: "Sum" } },
    { Id: "ecs_cpu_percent", MetricStat: { Metric: { Namespace: "AWS/ECS", MetricName: "CPUUtilization", Dimensions: [{ Name: "ClusterName", Value: cfg.ecsCluster }, { Name: "ServiceName", Value: cfg.ecsService }] }, Period: 60, Stat: "Average" } },
  ];

  async function fetch(start: Date, end: Date) {
    const res = await cw.send(new GetMetricDataCommand({ StartTime: start, EndTime: end, MetricDataQueries: queries }));
    const out: Record<string, unknown> = {};
    const minutes = minutesBetween(start, end);
    for (const r of res.MetricDataResults ?? []) {
      let values = r.Values ?? [], times = r.Timestamps ?? [];
      // A missing minute means zero requests; for the other metrics it means no samples.
      if (r.Id === "alb_requests_per_minute") ({ values, timestamps: times } = fillZeroMinutes(values, times, start, end));
      out[r.Id!] = summarize(values, times, minutes);
    }
    return out;
  }

  const getMetrics = tool({
    ...getMetricsSpec,
    callback: async ({ alarm_time, minutes_before, minutes_after }) => {
      const w = windows(new Date(alarm_time), minutes_before, minutes_after, 30);
      const [window, baseline] = await Promise.all([fetch(w.window.start, w.window.end), fetch(w.baseline.start, w.baseline.end)]);
      const metrics: Record<string, unknown> = {};
      for (const k of Object.keys(window)) metrics[k] = { window: window[k], baseline: baseline[k] };
      return JSON.stringify({
        window: { start: w.window.start.toISOString(), end: w.window.end.toISOString() },
        baseline: { start: w.baseline.start.toISOString(), end: w.baseline.end.toISOString() },
        metrics,
      });
    },
  });

  const getEnvironment = tool({
    ...getEnvironmentSpec,
    callback: async () => {
      const [dbRes, svcRes] = await Promise.all([
        rds.send(new DescribeDBInstancesCommand({ DBInstanceIdentifier: cfg.dbInstanceId })),
        ecs.send(new DescribeServicesCommand({ cluster: cfg.ecsCluster, services: [cfg.ecsService] })),
      ]);
      const db = dbRes.DBInstances?.[0];
      const svc = svcRes.services?.[0];
      const td = svc?.taskDefinition
        ? (await ecs.send(new DescribeTaskDefinitionCommand({ taskDefinition: svc.taskDefinition }))).taskDefinition
        : undefined;
      const env = Object.fromEntries((td?.containerDefinitions?.[0]?.environment ?? []).map((e) => [e.name, e.value]));
      return JSON.stringify({
        architecture: "Internet -> ALB -> ECS Fargate service (orders-api, Node/Express) -> RDS PostgreSQL primary",
        cache_layer: "none (no Redis/ElastiCache or other cache exists)",
        database: {
          engine: `${db?.Engine} ${db?.EngineVersion}`,
          instance_class: db?.DBInstanceClass,
          multi_az: db?.MultiAZ,
          backup_retention_days: db?.BackupRetentionPeriod,
          read_replicas: db?.ReadReplicaDBInstanceIdentifiers ?? [],
          status: db?.DBInstanceStatus,
        },
        app: {
          running_tasks: svc?.runningCount,
          desired_tasks: svc?.desiredCount,
          task_cpu_units: td?.cpu,
          task_memory_mb: td?.memory,
          db_pool_max_per_task: env["POOL_MAX"],
          reads_routed_to_replica: Boolean(env["READ_DB_HOST"]),
        },
        notes: "The app sends reads to READ_DB_HOST when set, otherwise to the primary. A replica needs backup_retention_days >= 1.",
      });
    },
  });

  const searchIncidents = tool({
    ...searchIncidentsSpec,
    callback: async ({ query }) => {
      const r = await kb.send(new RetrieveCommand({
        knowledgeBaseId: cfg.knowledgeBaseId,
        retrievalQuery: { text: query },
        retrievalConfiguration: { vectorSearchConfiguration: { numberOfResults: 4 } },
      }));
      const results = (r.retrievalResults ?? []).map((x) => ({
        incident_id: String(x.metadata?.["incident_id"] ?? ""),
        score: +(x.score ?? 0).toFixed(3),
        text: x.content?.text,
      }));
      for (const x of results) if (x.incident_id) ctx.retrievedIncidentIds.add(x.incident_id);
      return JSON.stringify(results);
    },
  });

  return [getEnvironment, getMetrics, searchIncidents];
}
