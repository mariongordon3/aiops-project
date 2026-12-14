// One Lambda, many small steps: the Step Functions workflow calls it with { op, ... }.
// Every step is idempotent, because Step Functions may retry and an operator may re-run an execution.
import { CloudWatchClient, GetMetricDataCommand } from "@aws-sdk/client-cloudwatch";
import { DescribeServicesCommand, DescribeTaskDefinitionCommand, ECSClient, RegisterTaskDefinitionCommand, UpdateServiceCommand, type ContainerDefinition } from "@aws-sdk/client-ecs";
import { CreateDBInstanceReadReplicaCommand, DBInstanceNotFoundFault, DescribeDBInstancesCommand, RDSClient } from "@aws-sdk/client-rds";
import { PublishCommand, SNSClient } from "@aws-sdk/client-sns";
import { approvalEmail, judge, notifyEmail, replicaPreflight, verificationWindows, type ApprovalInput, type NotifyKind, type Window } from "./logic";

const rds = new RDSClient({});
const ecs = new ECSClient({});
const cw = new CloudWatchClient({});
const sns = new SNSClient({});

const env = (n: string) => {
  const v = process.env[n];
  if (!v) throw new Error(`missing env ${n}`);
  return v;
};
const replicaId = () => `${env("DB_ID")}-replica`;
const FAILED_STATES = new Set(["failed", "incompatible-parameters", "incompatible-restore", "storage-full", "inaccessible-encryption-credentials"]);

async function publish(subject: string, message: string) {
  await sns.send(new PublishCommand({ TopicArn: env("SNS_TOPIC_ARN"), Subject: subject.slice(0, 100), Message: message }));
}

async function findInstance(id: string) {
  try {
    const r = await rds.send(new DescribeDBInstancesCommand({ DBInstanceIdentifier: id }));
    return r.DBInstances?.[0];
  } catch (e) {
    if (e instanceof DBInstanceNotFoundFault) return undefined;
    throw e;
  }
}

async function preflight() {
  const primary = await findInstance(env("DB_ID"));
  const r = replicaPreflight(primary);
  return { ok: r.ok, summary: r.problems.join("; ") };
}

async function createReplica() {
  const id = replicaId();
  if (await findInstance(id)) return { replicaId: id, created: false };
  const primary = await findInstance(env("DB_ID"));
  if (!primary) throw new Error(`primary ${env("DB_ID")} not found`);
  await rds.send(new CreateDBInstanceReadReplicaCommand({
    DBInstanceIdentifier: id,
    SourceDBInstanceIdentifier: env("DB_ID"),
    DBInstanceClass: primary.DBInstanceClass,
    DBSubnetGroupName: primary.DBSubnetGroup?.DBSubnetGroupName,
    VpcSecurityGroupIds: primary.VpcSecurityGroups?.map((g) => g.VpcSecurityGroupId!).filter(Boolean),
    PubliclyAccessible: false,
    Tags: [{ Key: "aiops-remediation", Value: "read-replica" }],
  }));
  return { replicaId: id, created: true };
}

async function replicaStatus() {
  const r = await findInstance(replicaId());
  const status = r?.DBInstanceStatus ?? "missing";
  const outcome = status === "available" && r?.Endpoint?.Address ? "ready" : FAILED_STATES.has(status) || status === "missing" ? "failed" : "pending";
  return { outcome, status };
}

async function currentTaskDefinition() {
  const svc = (await ecs.send(new DescribeServicesCommand({ cluster: env("ECS_CLUSTER"), services: [env("ECS_SERVICE")] }))).services?.[0];
  if (!svc?.taskDefinition) throw new Error("service not found");
  const td = (await ecs.send(new DescribeTaskDefinitionCommand({ taskDefinition: svc.taskDefinition }))).taskDefinition!;
  return { svc, td };
}

const withReadHost = (c: ContainerDefinition, host: string): ContainerDefinition =>
  c.name !== "orders-api" ? c : { ...c, environment: [...(c.environment ?? []).filter((e) => e.name !== "READ_DB_HOST"), { name: "READ_DB_HOST", value: host }] };

async function applyReadHost() {
  const changedAt = new Date().toISOString();
  const replica = await findInstance(replicaId());
  const host = replica?.Endpoint?.Address;
  if (!host) throw new Error("replica has no endpoint yet");
  const { svc, td } = await currentTaskDefinition();
  const already = td.containerDefinitions?.some((c) => c.environment?.some((e) => e.name === "READ_DB_HOST" && e.value === host));
  if (already) return { readHost: host, taskDefinition: svc.taskDefinition!, previousTaskDefinition: svc.taskDefinition!, changed: false, changedAt };
  const reg = await ecs.send(new RegisterTaskDefinitionCommand({
    family: td.family,
    cpu: td.cpu,
    memory: td.memory,
    networkMode: td.networkMode,
    requiresCompatibilities: td.requiresCompatibilities,
    executionRoleArn: td.executionRoleArn,
    taskRoleArn: td.taskRoleArn,
    runtimePlatform: td.runtimePlatform,
    containerDefinitions: td.containerDefinitions!.map((c) => withReadHost(c, host)),
  }));
  const newArn = reg.taskDefinition!.taskDefinitionArn!;
  await ecs.send(new UpdateServiceCommand({ cluster: env("ECS_CLUSTER"), service: env("ECS_SERVICE"), taskDefinition: newArn }));
  return { readHost: host, taskDefinition: newArn, previousTaskDefinition: svc.taskDefinition!, changed: true, changedAt };
}

async function serviceStatus(expected: string) {
  const { svc } = await currentTaskDefinition();
  const d = svc.deployments ?? [];
  const primary = d.find((x) => x.status === "PRIMARY");
  if (primary?.rolloutState === "FAILED") return { outcome: "failed", detail: primary.rolloutStateReason ?? "rollout failed" };
  const stable = d.length === 1 && primary?.rolloutState === "COMPLETED" && primary.taskDefinition === expected && svc.runningCount === svc.desiredCount;
  return { outcome: stable ? "stable" : "pending", detail: `${svc.runningCount}/${svc.desiredCount} running, ${d.length} deployment(s)`, observedAt: new Date().toISOString() };
}

async function rollback(previous: string) {
  await ecs.send(new UpdateServiceCommand({ cluster: env("ECS_CLUSTER"), service: env("ECS_SERVICE"), taskDefinition: previous }));
  return { rolledBackTo: previous };
}

async function windowStats(from: Date, to: Date, replicaDb?: string) {
  const metric = (id: string, ns: string, name: string, dim: [string, string], stat: string) => ({
    Id: id,
    MetricStat: { Metric: { Namespace: ns, MetricName: name, Dimensions: [{ Name: dim[0], Value: dim[1] }] }, Period: 60, Stat: stat },
  });
  const queries = [
    metric("cpu", "AWS/RDS", "CPUUtilization", ["DBInstanceIdentifier", env("DB_ID")], "Average"),
    metric("p95", "AWS/ApplicationELB", "TargetResponseTime", ["LoadBalancer", env("LB_DIM")], "p95"),
    metric("req", "AWS/ApplicationELB", "RequestCount", ["LoadBalancer", env("LB_DIM")], "Sum"),
    ...(replicaDb ? [metric("rcpu", "AWS/RDS", "CPUUtilization", ["DBInstanceIdentifier", replicaDb], "Average")] : []),
  ];
  const r = await cw.send(new GetMetricDataCommand({ MetricDataQueries: queries, StartTime: from, EndTime: to }));
  const vals = (id: string) => r.MetricDataResults?.find((m) => m.Id === id)?.Values ?? [];
  const avg = (v: number[]) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : undefined);
  const minutes = Math.max(1, Math.round((to.getTime() - from.getTime()) / 60000));
  const reqTotal = vals("req").reduce((a, b) => a + b, 0);
  const window: Window = { cpuAvg: avg(vals("cpu")), p95: avg(vals("p95")), reqPerMin: reqTotal / minutes };
  return { window, replicaCpu: avg(vals("rcpu")) };
}

async function readsOnReplica(): Promise<boolean | undefined> {
  try {
    const res = await fetch(`http://${env("ALB_DNS")}/config`, { signal: AbortSignal.timeout(8000) });
    return ((await res.json()) as { readReplicaInUse?: boolean }).readReplicaInUse;
  } catch {
    return undefined;
  }
}

async function verify(alarmName: string, taskDefinition: string, previous: string, changedAt: string, stableAt: string) {
  const w = verificationWindows(new Date(changedAt), new Date(stableAt), new Date());
  const before = await windowStats(w.before.from, w.before.to);
  const after = w.after ? await windowStats(w.after.from, w.after.to, replicaId()) : undefined;
  const replicaInUse = await readsOnReplica();
  const j = after ? judge(before.window, after.window, after.replicaCpu) : { verdict: "inconclusive", reason: "Less than two minutes of settled data after the rollout, so there is nothing reliable to compare." };
  const fmt = (r: { from: Date; to: Date }) => `${r.from.toISOString().slice(11, 16)}-${r.to.toISOString().slice(11, 16)} UTC`;
  const body = [
    `Verdict: ${j.verdict.toUpperCase()}`,
    j.reason,
    "",
    `Compared: before = ${fmt(w.before)} (steady state before the rollout), after = ${w.after ? fmt(w.after) : "not enough settled data"} (starts a minute after the rollout was stable).`,
    `Reads routed to the replica (/config readReplicaInUse): ${replicaInUse === undefined ? "could not check" : replicaInUse}`,
    `Task definition now: ${taskDefinition}`,
    `To roll back: aws ecs update-service --cluster ${env("ECS_CLUSTER")} --service ${env("ECS_SERVICE")} --task-definition ${previous}`,
    `Then delete the replica: aws rds delete-db-instance --db-instance-identifier ${replicaId()} --skip-final-snapshot`,
  ].join("\n");
  const mail = notifyEmail("result", alarmName, body);
  await publish(mail.subject, mail.body);
  return { verdict: j.verdict, reason: j.reason, replicaInUse };
}

export interface StepEvent {
  op: "preflight" | "requestApproval" | "notify" | "createReplica" | "replicaStatus" | "applyReadHost" | "serviceStatus" | "rollback" | "verify";
  token?: string;
  alarm?: ApprovalInput["alarm"];
  proposal?: ApprovalInput["proposal"];
  kind?: NotifyKind;
  detail?: string;
  taskDefinition?: string;
  previousTaskDefinition?: string;
  changedAt?: string;
  stableAt?: string;
}

export const handler = async (e: StepEvent) => {
  console.log(JSON.stringify({ msg: "step", op: e.op, kind: e.kind }));
  switch (e.op) {
    case "requestApproval": {
      const mail = approvalEmail({ alarm: e.alarm!, proposal: e.proposal! }, env("APPROVAL_URL"), e.token!, replicaId());
      await publish(`AIOps: approval needed for ${e.alarm!.alarmName}`, mail);
      return { sent: true };
    }
    case "notify": {
      const m = notifyEmail(e.kind!, e.alarm?.alarmName ?? "alarm", e.detail ?? "");
      await publish(m.subject, m.body);
      return { sent: true };
    }
    case "preflight": return preflight();
    case "createReplica": return createReplica();
    case "replicaStatus": return replicaStatus();
    case "applyReadHost": return applyReadHost();
    case "serviceStatus": return serviceStatus(e.taskDefinition!);
    case "rollback": return rollback(e.previousTaskDefinition!);
    case "verify": return verify(e.alarm!.alarmName, e.taskDefinition!, e.previousTaskDefinition!, e.changedAt!, e.stableAt!);
    default: throw new Error(`unknown op ${(e as StepEvent).op}`);
  }
};
