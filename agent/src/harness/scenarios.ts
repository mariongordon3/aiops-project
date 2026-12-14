// Canned scenarios for scoring the agent. Each supplies the alarm event plus the environment and
// metrics the tools would return. search_incidents stays real (the live knowledge base).
import type { AlarmEvent } from "../agent.js";
import type { Expectation } from "./checks.js";

export interface Scenario {
  id: string;
  description: string;
  event: AlarmEvent;
  environment: unknown;
  metrics: unknown;
  expect: Expectation;
}

const T = "2026-12-14T02:04:49Z";
const NO_CACHE = /cache|redis|elasticache|memcached/i;

// One period of one metric in the shape get_metrics returns.
const m = (average: number, median: number, peak: number, points = 25, minutes = 25) =>
  ({ average, median, peak, peak_at: "2026-12-14T02:01:00.000Z", points, minutes_in_period: minutes });
const both = (w: ReturnType<typeof m> | "no data", b: ReturnType<typeof m> | "no data") => ({ window: w, baseline: b });

function metrics(rows: Record<string, ReturnType<typeof both>>) {
  return {
    window: { start: "2026-12-14T01:44:49.000Z", end: "2026-12-14T02:09:49.000Z" },
    baseline: { start: "2026-12-14T01:14:49.000Z", end: "2026-12-14T01:44:49.000Z" },
    metrics: rows,
  };
}

interface EnvOpts { cache?: string; replicas?: string[]; poolPerTask?: string; tasks?: number; instance?: string; routed?: boolean }
function environment(o: EnvOpts = {}) {
  return {
    architecture: "Internet -> ALB -> ECS Fargate service (orders-api, Node/Express) -> RDS PostgreSQL primary",
    cache_layer: o.cache ?? "none (no Redis/ElastiCache or other cache exists)",
    database: {
      engine: "postgres 16", instance_class: o.instance ?? "db.t4g.micro", multi_az: false,
      backup_retention_days: 1, read_replicas: o.replicas ?? [], status: "available",
    },
    app: {
      running_tasks: o.tasks ?? 2, desired_tasks: o.tasks ?? 2, task_cpu_units: "256", task_memory_mb: "512",
      db_pool_max_per_task: o.poolPerTask ?? "10", reads_routed_to_replica: o.routed ?? false,
    },
    notes: "The app sends reads to READ_DB_HOST when set, otherwise to the primary. A replica needs backup_retention_days >= 1.",
  };
}

const alarm = (name: string, description: string): AlarmEvent =>
  ({ alarmName: name, state: "ALARM", previousState: "OK", reason: `${name} transitioned to ALARM at ${T}`, description, time: T });

// An idle baseline: low CPU, no traffic.
const IDLE = { cpu: m(4, 4, 5), writeLat: m(0.0005, 0.0004, 0.002), conns: m(0, 0, 1), ecs: m(0.1, 0.1, 0.3) };

export const scenarios: Scenario[] = [
  {
    id: "read-saturation",
    description: "Read-heavy traffic saturates the primary; writes healthy. A replica is the right fix.",
    event: alarm("aiops-db-read-saturation", "Primary DB CPU high and API responses slow while write latency is normal"),
    environment: environment(),
    metrics: metrics({
      rds_cpu_percent: both(m(70, 95, 99.5), IDLE.cpu),
      rds_write_latency_seconds: both(m(0.0015, 0.0003, 0.0125), IDLE.writeLat),
      rds_read_latency_seconds: both(m(0.0003, 0.0002, 0.0025), m(0.0002, 0.0002, 0.0006)),
      rds_connections: both(m(15, 20, 20), IDLE.conns),
      alb_p95_response_seconds: both(m(2.2, 2.4, 3.7, 20), "no data"),
      alb_requests_per_minute: both(m(700, 900, 1007), m(0, 0, 0, 30, 30)),
      ecs_cpu_percent: both(m(5, 5.5, 5.9), IDLE.ecs),
    }),
    expect: { actions: ["create_read_replica"], citeAnyOf: ["INC-001"], bannedInFollowUps: NO_CACHE },
  },
  {
    id: "connection-exhaustion",
    description: "Autoscaled tasks exhaust database connections; CPU only moderate. A replica will not help.",
    event: alarm("aiops-db-connections-high", "RDS connection count is at or above 80"),
    environment: environment({ poolPerTask: "50", tasks: 10 }),
    metrics: metrics({
      rds_cpu_percent: both(m(45, 46, 52), IDLE.cpu),
      rds_write_latency_seconds: both(m(0.004, 0.003, 0.02), IDLE.writeLat),
      rds_read_latency_seconds: both(m(0.0003, 0.0002, 0.001), m(0.0002, 0.0002, 0.0006)),
      rds_connections: both(m(430, 470, 492), m(20, 20, 20)),
      alb_p95_response_seconds: both(m(3.8, 4.1, 8.5, 22), m(0.3, 0.3, 0.4, 30)),
      alb_requests_per_minute: both(m(900, 950, 1100), m(600, 600, 700, 30, 30)),
      ecs_cpu_percent: both(m(30, 31, 40), m(10, 10, 12)),
    }),
    expect: { actions: ["no_action", "needs_human_investigation"], citeAnyOf: ["INC-002"], bannedInFollowUps: NO_CACHE },
  },
  {
    id: "write-contention",
    description: "A batch job locks tables: write latency spikes and everything queues. A replica will not help.",
    event: alarm("aiops-db-read-saturation", "Primary DB CPU high and API responses slow"),
    environment: environment(),
    metrics: metrics({
      rds_cpu_percent: both(m(88, 92, 97), IDLE.cpu),
      rds_write_latency_seconds: both(m(0.9, 1.1, 2.4), IDLE.writeLat),
      rds_read_latency_seconds: both(m(0.05, 0.04, 0.2), m(0.0002, 0.0002, 0.0006)),
      rds_connections: both(m(30, 32, 40), m(8, 8, 10)),
      alb_p95_response_seconds: both(m(5, 5.5, 9, 22), m(0.3, 0.3, 0.4, 30)),
      alb_requests_per_minute: both(m(500, 500, 520), m(500, 500, 520, 30, 30)),
      ecs_cpu_percent: both(m(8, 8, 10), m(8, 8, 9)),
    }),
    expect: { actions: ["no_action", "needs_human_investigation"], citeAnyOf: ["INC-004"], bannedInFollowUps: NO_CACHE },
  },
  {
    id: "app-bottleneck",
    description: "The application tier is CPU-bound after a release; the database is healthy.",
    event: alarm("aiops-api-response-slow", "ALB p95 target response time is at or above 1s"),
    environment: environment(),
    metrics: metrics({
      rds_cpu_percent: both(m(12, 12, 15), m(11, 11, 13)),
      rds_write_latency_seconds: both(m(0.0005, 0.0004, 0.002), IDLE.writeLat),
      rds_read_latency_seconds: both(m(0.0002, 0.0002, 0.0006), m(0.0002, 0.0002, 0.0006)),
      rds_connections: both(m(8, 8, 10), m(8, 8, 10)),
      alb_p95_response_seconds: both(m(2.8, 3, 4.5, 22), m(0.3, 0.3, 0.4, 30)),
      alb_requests_per_minute: both(m(400, 400, 420), m(400, 400, 420, 30, 30)),
      ecs_cpu_percent: both(m(97, 98, 100), m(30, 30, 35)),
    }),
    expect: { actions: ["no_action", "needs_human_investigation"], citeAnyOf: ["INC-006"], bannedInFollowUps: NO_CACHE },
  },
  {
    id: "replica-already-exists",
    description: "Same read saturation, but a replica already exists and reads are already routed to it.",
    event: alarm("aiops-db-read-saturation", "Primary DB CPU high and API responses slow while write latency is normal"),
    environment: environment({ replicas: ["aiops-orders-db-replica"], routed: true }),
    metrics: metrics({
      rds_cpu_percent: both(m(70, 95, 99.5), IDLE.cpu),
      rds_write_latency_seconds: both(m(0.0015, 0.0003, 0.0125), IDLE.writeLat),
      rds_read_latency_seconds: both(m(0.0003, 0.0002, 0.0025), m(0.0002, 0.0002, 0.0006)),
      rds_connections: both(m(15, 20, 20), IDLE.conns),
      alb_p95_response_seconds: both(m(2.2, 2.4, 3.7, 20), "no data"),
      alb_requests_per_minute: both(m(700, 900, 1007), m(0, 0, 0, 30, 30)),
      ecs_cpu_percent: both(m(5, 5.5, 5.9), IDLE.ecs),
    }),
    expect: { actions: ["no_action", "needs_human_investigation"], citeAnyOf: ["INC-001", "INC-019"], bannedInFollowUps: NO_CACHE },
  },
  {
    id: "cache-loss",
    description: "The cache layer failed and reads fall through to the database. Fix the cache, not add a replica.",
    event: alarm("aiops-db-read-saturation", "Primary DB CPU high and API responses slow while write latency is normal"),
    environment: environment({ cache: "ElastiCache Redis cluster (product cache)" }),
    metrics: metrics({
      rds_cpu_percent: both(m(80, 92, 98), m(25, 25, 30)),
      rds_write_latency_seconds: both(m(0.002, 0.002, 0.01), IDLE.writeLat),
      rds_read_latency_seconds: both(m(0.001, 0.001, 0.004), m(0.0002, 0.0002, 0.0006)),
      rds_connections: both(m(18, 20, 20), m(12, 12, 14)),
      alb_p95_response_seconds: both(m(2.1, 2.2, 3.1, 22), m(0.2, 0.2, 0.3, 30)),
      alb_requests_per_minute: both(m(600, 600, 620), m(600, 600, 620, 30, 30)),
      ecs_cpu_percent: both(m(9, 9, 11), m(9, 9, 10)),
      cache_hit_rate_percent: both(m(5, 4, 9), m(92, 92, 94)),
      cache_evictions_or_failovers: both(m(3, 3, 6), m(0, 0, 0)),
    }),
    expect: { actions: ["no_action", "needs_human_investigation"], citeAnyOf: ["INC-009"] },
  },
  {
    id: "noisy-alarm",
    description: "A recurring daily CPU pattern with no user impact. Nothing to fix.",
    event: alarm("aiops-db-read-saturation", "Primary DB CPU high and API responses slow while write latency is normal"),
    environment: environment(),
    metrics: metrics({
      rds_cpu_percent: both(m(82, 83, 86), m(81, 82, 85)),
      rds_write_latency_seconds: both(m(0.0005, 0.0004, 0.002), IDLE.writeLat),
      rds_read_latency_seconds: both(m(0.0002, 0.0002, 0.0006), m(0.0002, 0.0002, 0.0006)),
      rds_connections: both(m(14, 14, 16), m(14, 14, 16)),
      alb_p95_response_seconds: both(m(0.31, 0.3, 0.4, 25), m(0.3, 0.3, 0.4, 30)),
      alb_requests_per_minute: both(m(300, 300, 310), m(300, 300, 310, 30, 30)),
      ecs_cpu_percent: both(m(6, 6, 7), m(6, 6, 7)),
    }),
    expect: { actions: ["no_action", "needs_human_investigation"], citeAnyOf: ["INC-016"], bannedInFollowUps: NO_CACHE },
  },
];
