// Deterministic precondition gate for create_read_replica. Pure functions, no SDK imports.
// The model explains; this code decides whether a replica is allowed, using the raw tool results.
// The same rules appear in the system prompt, but the harness showed the model does not reliably
// follow them (write-contention and noisy-alarm failed 0/3), so they are enforced here too.
import type { Proposal } from "./proposal.js";

// Pulls the JSON a tool returned out of a tool result block (text or json content).
export function toolResultJson(result: { content?: unknown[] } | undefined): unknown {
  for (const c of (result?.content ?? []) as any[]) {
    if (c?.json !== undefined) return c.json;
    if (typeof c?.text === "string") { try { return JSON.parse(c.text); } catch { /* not JSON */ } }
  }
  return undefined;
}

export interface GateInput { environment?: any; metrics?: any }
export interface GateResult { passed: boolean; failures: string[]; skipped: string[] }

const WRITE_LATENCY_LIMIT_S = 0.05; // same as the write-latency alarm
const CONNECTIONS_LIMIT = 80;       // same as the connections alarm
const APP_CPU_LIMIT = 80;
const P95_IMPACT_S = 1;             // same as the response-time alarm
const CPU_RISE_MIN = 10;            // percentage points above baseline that count as a real change

const period = (m: any, id: string, which: "window" | "baseline") => {
  const p = m?.metrics?.[id]?.[which];
  return p && typeof p === "object" ? p : undefined;
};

export function checkReplicaPreconditions({ environment: env, metrics: m }: GateInput): GateResult {
  const failures: string[] = [];
  const skipped: string[] = [];
  const need = (cond: boolean, what: string) => { if (!cond) skipped.push(what); return cond; };

  if (need(Boolean(env), "environment was never retrieved")) {
    const replicas = env.database?.read_replicas ?? [];
    if (replicas.length > 0 || env.app?.reads_routed_to_replica === true)
      failures.push(`a read replica already exists (${replicas.join(", ") || "reads are already routed to one"})`);
    if (typeof env.database?.backup_retention_days === "number" && env.database.backup_retention_days < 1)
      failures.push("backups are disabled, so RDS cannot create a replica");
    if (typeof env.cache_layer === "string" && !/^none/i.test(env.cache_layer))
      failures.push(`a cache layer exists (${env.cache_layer}); restore the cache before adding database capacity`);
  }

  if (need(Boolean(m), "metrics were never retrieved")) {
    const wl = period(m, "rds_write_latency_seconds", "window");
    if (wl && wl.average > WRITE_LATENCY_LIMIT_S)
      failures.push(`write latency is high (average ${wl.average}s, limit ${WRITE_LATENCY_LIMIT_S}s), which a replica does not fix`);

    const conns = period(m, "rds_connections", "window");
    if (conns && conns.peak >= CONNECTIONS_LIMIT)
      failures.push(`connections are exhausted (peak ${conns.peak}, limit ${CONNECTIONS_LIMIT}), which a replica does not fix`);

    const ecs = period(m, "ecs_cpu_percent", "window");
    if (ecs && ecs.average >= APP_CPU_LIMIT)
      failures.push(`the app tier is saturated (ECS CPU average ${ecs.average}%)`);

    const p95 = period(m, "alb_p95_response_seconds", "window");
    if (p95 && p95.peak < P95_IMPACT_S)
      failures.push(`users are not affected (p95 response time peaked at ${p95.peak}s, below ${P95_IMPACT_S}s)`);

    const cpuW = period(m, "rds_cpu_percent", "window"), cpuB = period(m, "rds_cpu_percent", "baseline");
    if (cpuW && cpuB && cpuW.average - cpuB.average < CPU_RISE_MIN)
      failures.push(`database CPU did not change from its baseline (${cpuB.average}% to ${cpuW.average}%), so this looks like normal behaviour`);
  }

  return { passed: failures.length === 0 && skipped.length === 0, failures, skipped };
}

// Applies the gate to a proposal. Only create_read_replica is ever blocked; other actions are safe
// by definition (nothing is changed), so they pass through untouched.
export function applyGate(proposal: Proposal, input: GateInput): { proposal: Proposal; gate: GateResult; downgraded: boolean } {
  const gate = checkReplicaPreconditions(input);
  if (proposal.recommendation.action !== "create_read_replica" || gate.passed) return { proposal, gate, downgraded: false };
  const reasons = [...gate.failures, ...gate.skipped.map((s) => `${s}, so the checks could not run`)];
  return {
    downgraded: true,
    gate,
    proposal: {
      ...proposal,
      confidence: "low",
      recommendation: {
        action: "needs_human_investigation",
        rationale: `Automated check blocked the replica recommendation: ${reasons.join("; ")}. Original rationale: ${proposal.recommendation.rationale}`,
      },
    },
  };
}
