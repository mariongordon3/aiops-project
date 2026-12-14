// Puts the demo back to its starting state so it can be run again.
//   npm run reset-demo -- --dry-run     show what would change, change nothing
//   npm run reset-demo                  do it
//   npm run reset-demo -- --no-wait     do not wait for the replica to finish deleting
// Order matters: the service must stop reading from the replica BEFORE the replica is deleted,
// otherwise every read fails while the app still points at a database that is gone.
import { CloudWatchClient, DescribeAlarmsCommand } from "@aws-sdk/client-cloudwatch";
import { DescribeServicesCommand, DescribeTaskDefinitionCommand, ECSClient, RegisterTaskDefinitionCommand, UpdateServiceCommand, type ContainerDefinition } from "@aws-sdk/client-ecs";
import { DBInstanceNotFoundFault, DeleteDBInstanceCommand, DescribeDBInstancesCommand, ListTagsForResourceCommand, RDSClient } from "@aws-sdk/client-rds";
import { ListExecutionsCommand, ListStateMachinesCommand, SFNClient, StopExecutionCommand } from "@aws-sdk/client-sfn";
import { execSync } from "child_process";
import { join } from "path";

const REGION = process.env.AWS_REGION ?? "us-east-1";
const CLUSTER = process.env.ECS_CLUSTER ?? "aiops-cluster";
const SERVICE = process.env.ECS_SERVICE ?? "orders-api";
const REPLICA = process.env.REPLICA_ID ?? "aiops-orders-db-replica";
const MACHINE = process.env.STATE_MACHINE_NAME ?? "aiops-remediation";

/** Remove READ_DB_HOST from the orders-api container so reads go back to the primary. */
export function withoutReadHost(defs: ContainerDefinition[]): { defs: ContainerDefinition[]; removed: boolean } {
  let removed = false;
  const out = defs.map((c) => {
    if (c.name !== "orders-api" || !c.environment?.some((e) => e.name === "READ_DB_HOST")) return c;
    removed = true;
    return { ...c, environment: c.environment.filter((e) => e.name !== "READ_DB_HOST") };
  });
  return { defs: out, removed };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const say = (m: string) => console.log(m);

function albDns(): string | undefined {
  if (process.env.ALB_DNS) return process.env.ALB_DNS;
  try {
    return execSync("terraform output -raw alb_dns_name", { cwd: join(process.cwd(), "infra"), encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const wait = !process.argv.includes("--no-wait");
  const ecs = new ECSClient({ region: REGION });
  const rds = new RDSClient({ region: REGION });
  const sfn = new SFNClient({ region: REGION });
  const cw = new CloudWatchClient({ region: REGION });
  const act = (what: string) => say(dryRun ? `[dry run] would ${what}` : `[do] ${what}`);
  let problems = 0;

  say(dryRun ? "Reset plan (nothing will be changed):" : "Resetting the demo:");

  // 1. Stop reading from the replica.
  const svc = (await ecs.send(new DescribeServicesCommand({ cluster: CLUSTER, services: [SERVICE] }))).services?.[0];
  if (!svc?.taskDefinition) throw new Error(`service ${SERVICE} not found in ${CLUSTER}`);
  const td = (await ecs.send(new DescribeTaskDefinitionCommand({ taskDefinition: svc.taskDefinition }))).taskDefinition!;
  const { defs, removed } = withoutReadHost(td.containerDefinitions ?? []);
  if (!removed) say("[ok] the service already reads from the primary (no READ_DB_HOST)");
  else {
    act("register a task definition without READ_DB_HOST and roll the service onto it");
    if (!dryRun) {
      const reg = await ecs.send(new RegisterTaskDefinitionCommand({
        family: td.family, cpu: td.cpu, memory: td.memory, networkMode: td.networkMode,
        requiresCompatibilities: td.requiresCompatibilities, executionRoleArn: td.executionRoleArn,
        taskRoleArn: td.taskRoleArn, runtimePlatform: td.runtimePlatform, containerDefinitions: defs,
      }));
      await ecs.send(new UpdateServiceCommand({ cluster: CLUSTER, service: SERVICE, taskDefinition: reg.taskDefinition!.taskDefinitionArn }));
      say("     waiting for the rollout to finish...");
      let stable = false;
      for (let i = 0; i < 60 && !stable; i++) {
        await sleep(10_000);
        const s = (await ecs.send(new DescribeServicesCommand({ cluster: CLUSTER, services: [SERVICE] }))).services![0];
        stable = s.deployments?.length === 1 && s.deployments[0].rolloutState === "COMPLETED" && s.runningCount === s.desiredCount;
      }
      if (!stable) { say("[!!] the rollout did not finish in 10 minutes; NOT deleting the replica"); process.exit(1); }
      say("[ok] rollout finished");
    }
  }

  // 2. Delete the replica, but only if this workflow created it.
  let replica;
  try {
    replica = (await rds.send(new DescribeDBInstancesCommand({ DBInstanceIdentifier: REPLICA }))).DBInstances?.[0];
  } catch (e) {
    if (!(e instanceof DBInstanceNotFoundFault)) throw e;
  }
  if (!replica) say("[ok] no replica exists");
  else if (replica.DBInstanceStatus === "deleting") say("[ok] the replica is already being deleted");
  else {
    const tags = (await rds.send(new ListTagsForResourceCommand({ ResourceName: replica.DBInstanceArn }))).TagList ?? [];
    if (!tags.some((t) => t.Key === "aiops-remediation")) {
      say(`[!!] ${REPLICA} exists but was not created by the remediation workflow (no aiops-remediation tag); leaving it alone`);
      problems++;
    } else {
      act(`delete the read replica ${REPLICA} (no final snapshot)`);
      if (!dryRun) {
        await rds.send(new DeleteDBInstanceCommand({ DBInstanceIdentifier: REPLICA, SkipFinalSnapshot: true, DeleteAutomatedBackups: true }));
        if (wait) {
          say("     waiting for the replica to disappear...");
          for (let i = 0; i < 90; i++) {
            await sleep(10_000);
            try { await rds.send(new DescribeDBInstancesCommand({ DBInstanceIdentifier: REPLICA })); } catch (e) { if (e instanceof DBInstanceNotFoundFault) { say("[ok] replica deleted"); break; } throw e; }
          }
        } else say("[ok] deletion started (not waiting)");
      }
    }
  }

  // 3. Stop workflow executions still waiting for a human, so a stale email cannot create a replica later.
  const machines = (await sfn.send(new ListStateMachinesCommand({}))).stateMachines ?? [];
  const machine = machines.find((m) => m.name === MACHINE);
  if (machine) {
    const running = (await sfn.send(new ListExecutionsCommand({ stateMachineArn: machine.stateMachineArn, statusFilter: "RUNNING" }))).executions ?? [];
    if (!running.length) say("[ok] no remediation workflow is running");
    for (const ex of running) {
      act(`stop the running workflow ${ex.name}`);
      if (!dryRun) await sfn.send(new StopExecutionCommand({ executionArn: ex.executionArn, cause: "demo reset" }));
    }
  } else say(`[!!] state machine ${MACHINE} not found`);

  // 4. Checks. These report; they do not change anything.
  const alarms = (await cw.send(new DescribeAlarmsCommand({ AlarmNamePrefix: "aiops-", AlarmTypes: ["MetricAlarm", "CompositeAlarm"] })));
  const all = [...(alarms.MetricAlarms ?? []), ...(alarms.CompositeAlarms ?? [])];
  const firing = all.filter((a) => a.StateValue === "ALARM").map((a) => a.AlarmName);
  if (firing.length) { say(`[!!] still in ALARM: ${firing.join(", ")} (stop any load test and wait a few minutes)`); problems++; }
  else say(`[ok] no alarm is firing (${all.map((a) => `${a.AlarmName}=${a.StateValue}`).join(", ")})`);

  const dns = albDns();
  if (!dns) say("[--] skipped the app check: set ALB_DNS or run from a checkout with terraform state");
  else if (dryRun) say("[--] skipped the app check in dry-run mode, because it only makes sense after the changes");
  else {
    try {
      const cfg = (await (await fetch(`http://${dns}/config`, { signal: AbortSignal.timeout(8000) })).json()) as { readReplicaInUse?: boolean };
      if (cfg.readReplicaInUse === false) say("[ok] the app reports readReplicaInUse: false");
      else { say(`[!!] the app reports readReplicaInUse: ${cfg.readReplicaInUse}`); problems++; }
    } catch (e) { say(`[!!] could not reach the app: ${e instanceof Error ? e.message : e}`); problems++; }
  }

  say(problems ? `\nNot ready: ${problems} problem(s) above.` : dryRun ? "\nDry run complete." : "\nReady for a fresh demo run.");
  if (problems) process.exit(1);
}

if (process.argv[1]?.endsWith("reset-demo.ts")) main().catch((e) => { console.error(e); process.exit(1); });
