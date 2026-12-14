// Run an investigation locally against the live AWS environment.
//   KB_ID=... LB_DIM=app/aiops-alb/... npx tsx src/run-local.ts [--event event.json] [--model <id>]
// With no --event it replays the real 2026-12-14T02:04:49Z read-saturation alarm.
import fs from "fs";
import { investigate, type AlarmEvent } from "./agent.js";

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };

const region = process.env.AWS_REGION ?? "us-east-1";
const KB_ID = process.env.KB_ID, LB_DIM = process.env.LB_DIM;
if (!KB_ID || !LB_DIM) { console.error("Set KB_ID and LB_DIM"); process.exit(1); }

const event: AlarmEvent = arg("event")
  ? JSON.parse(fs.readFileSync(arg("event")!, "utf-8"))
  : {
      alarmName: "aiops-db-read-saturation", state: "ALARM", previousState: "OK",
      reason: "aiops-db-cpu-high transitioned to ALARM at 2026-12-14T02:04:49Z",
      description: "Primary DB CPU high and API responses slow while write latency is normal: read-heavy load saturating the primary",
      time: "2026-12-14T02:04:49Z",
    };

const result = await investigate(event, {
  region, knowledgeBaseId: KB_ID, loadBalancerDimension: LB_DIM,
  dbInstanceId: process.env.DB_ID ?? "aiops-orders-db",
  ecsCluster: process.env.ECS_CLUSTER ?? "aiops-cluster",
  ecsService: process.env.ECS_SERVICE ?? "orders-api",
}, { modelId: arg("model") ?? process.env.MODEL_ID ?? "global.anthropic.claude-sonnet-4-6" });

console.log(JSON.stringify(result, null, 2));
