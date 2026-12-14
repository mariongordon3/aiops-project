// Pure logic for the remediation workflow: judging the result and writing the emails. No AWS calls here.

export interface Window {
  cpuAvg?: number; // primary RDS CPU, percent
  p95?: number; // ALB p95 response time, seconds
  reqPerMin?: number;
}

export interface Judgement {
  verdict: "improved" | "partial" | "not_improved" | "inconclusive";
  reason: string;
}

const pct = (n: number) => `${Math.round(n * 10) / 10}%`;
const sec = (n: number) => `${Math.round(n * 100) / 100} s`;

/**
 * Compare the window around the alarm with the window after the change.
 * A replica of the same size moves reads off the primary, so primary CPU is expected to fall; API latency only
 * improves if the work is actually spread over more CPU, so the two are reported separately.
 */
export function judge(before: Window, after: Window, replicaCpuAfter?: number): Judgement {
  if (before.cpuAvg === undefined || before.cpuAvg < 50) {
    return { verdict: "inconclusive", reason: `Primary CPU was not high before the change (${before.cpuAvg === undefined ? "no data" : pct(before.cpuAvg)}), so there is nothing to compare.` };
  }
  if (after.cpuAvg === undefined) return { verdict: "inconclusive", reason: "No primary CPU data after the change yet." };
  if (before.reqPerMin && after.reqPerMin !== undefined && after.reqPerMin < before.reqPerMin * 0.3) {
    return { verdict: "inconclusive", reason: `Traffic dropped from ${Math.round(before.reqPerMin)} to ${Math.round(after.reqPerMin)} requests/min, so the comparison is not like for like.` };
  }
  const cpuDrop = 1 - after.cpuAvg / before.cpuAvg;
  const cpuText = `primary CPU ${pct(before.cpuAvg)} -> ${pct(after.cpuAvg)}`;
  const replicaText = replicaCpuAfter === undefined ? "" : `, replica CPU ${pct(replicaCpuAfter)}`;
  const latencyText = before.p95 !== undefined && after.p95 !== undefined ? `, API p95 ${sec(before.p95)} -> ${sec(after.p95)}` : "";
  const detail = `${cpuText}${replicaText}${latencyText}.`;
  if (cpuDrop < 0.3) return { verdict: "not_improved", reason: `Primary CPU did not fall enough: ${detail}` };
  const latencyDrop = before.p95 && after.p95 !== undefined ? 1 - after.p95 / before.p95 : undefined;
  if (latencyDrop !== undefined && latencyDrop >= 0.2) return { verdict: "improved", reason: detail };
  return { verdict: "partial", reason: `The primary is relieved but API latency did not improve; the replica is now doing the read work. ${detail}` };
}

export interface Range { from: Date; to: Date }

/**
 * Windows for judging a change. "Before" is the 5 minutes ending when the rollout started (steady state under load).
 * "After" starts a minute after the rollout was seen stable, so the transition is excluded, and ends two minutes ago
 * because CloudWatch metrics lag. With less than two minutes of settled data there is no "after" window.
 */
export function verificationWindows(changedAt: Date, stableAt: Date, now: Date): { before: Range; after?: Range & { minutes: number } } {
  const before = { from: new Date(changedAt.getTime() - 5 * 60000), to: changedAt };
  const to = new Date(now.getTime() - 2 * 60000);
  const from = new Date(Math.max(stableAt.getTime() + 60000, to.getTime() - 5 * 60000));
  const minutes = (to.getTime() - from.getTime()) / 60000;
  return { before, after: minutes >= 2 ? { from, to, minutes } : undefined };
}

export interface ApprovalInput {
  alarm: { alarmName: string; time: string };
  proposal: {
    hypothesis: string;
    confidence: string;
    recommendation: { action: string; rationale: string };
    evidence: { claim: string; detail: string }[];
    expected_effect?: string;
    risk: string;
    rollback: string;
    incident_ids_cited: string[];
  };
}

export function approvalLinks(baseUrl: string, token: string) {
  const t = encodeURIComponent(token);
  return { approve: `${baseUrl}?decision=approve&token=${t}`, reject: `${baseUrl}?decision=reject&token=${t}` };
}

export function approvalEmail(input: ApprovalInput, baseUrl: string, token: string, replicaId: string) {
  const { alarm, proposal: p } = input;
  const links = approvalLinks(baseUrl, token);
  return [
    `The AIOps agent investigated ${alarm.alarmName} (${alarm.time}) and recommends: ${p.recommendation.action} (confidence ${p.confidence}).`,
    "",
    `Hypothesis: ${p.hypothesis}`,
    `Rationale: ${p.recommendation.rationale}`,
    ...(p.expected_effect ? [`What this will and will not change: ${p.expected_effect}`] : []),
    `Similar past incidents: ${p.incident_ids_cited.join(", ") || "none"}`,
    "",
    "Evidence:",
    ...p.evidence.map((e) => `- ${e.claim} (${e.detail})`),
    "",
    `Risk: ${p.risk}`,
    `Rollback: ${p.rollback}`,
    "",
    `If you approve, the workflow will create the read replica "${replicaId}" (about 10 minutes), point the orders-api service at it with READ_DB_HOST, wait for the rollout, then check the metrics and email you the result. A replica bills like the primary while it exists.`,
    "",
    `APPROVE: ${links.approve}`,
    `REJECT:  ${links.reject}`,
    "",
    "Each link opens a confirmation page. Nothing happens until you press the button there. The request expires after 24 hours.",
  ].join("\n");
}

// Can RDS create a read replica of this primary right now? Checked before a human is asked to approve,
// because the first real run was approved and then failed at CreateReplica (managed master password).
export interface PrimaryFacts {
  DBInstanceStatus?: string;
  Engine?: string;
  BackupRetentionPeriod?: number;
  MasterUserSecret?: unknown; // present when RDS manages the master password
  ReadReplicaSourceDBInstanceIdentifier?: string;
}

export function replicaPreflight(db: PrimaryFacts | undefined): { ok: boolean; problems: string[] } {
  if (!db) return { ok: false, problems: ["the primary database was not found"] };
  const problems: string[] = [];
  if (db.DBInstanceStatus !== "available") problems.push(`the primary is ${db.DBInstanceStatus ?? "in an unknown state"}, not available`);
  if (db.ReadReplicaSourceDBInstanceIdentifier) problems.push("the instance is itself a replica");
  if ((db.BackupRetentionPeriod ?? 0) < 1) problems.push("automated backups are off, and a replica needs them");
  if (db.MasterUserSecret && /postgres/i.test(db.Engine ?? ""))
    problems.push("RDS manages the master password, and RDS cannot create a replica of a PostgreSQL primary in that mode");
  return { ok: problems.length === 0, problems };
}

export type NotifyKind = "no_action" | "blocked" | "rejected" | "expired" | "failed" | "result";

export function notifyEmail(kind: NotifyKind, alarmName: string, detail: string): { subject: string; body: string } {
  const subjects: Record<NotifyKind, string> = {
    no_action: `AIOps: no automatic fix proposed for ${alarmName}`,
    blocked: `AIOps: fix cannot be applied for ${alarmName}`,
    rejected: `AIOps: remediation rejected for ${alarmName}`,
    expired: `AIOps: approval request expired for ${alarmName}`,
    failed: `AIOps: remediation FAILED for ${alarmName}`,
    result: `AIOps: remediation finished for ${alarmName}`,
  };
  return { subject: subjects[kind].slice(0, 100), body: detail };
}
