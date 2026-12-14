// Scoring harness: replays canned scenarios through the agent and grades each answer.
//   KB_ID=... npx tsx src/harness/run.ts [--runs 1] [--concurrency 3] [--only id1,id2] [--model <id>]
// Environment and metrics are canned per scenario; search_incidents hits the live knowledge base.
import fs from "fs";
import path from "path";
import { tool, type Tool } from "@strands-agents/sdk";
import { investigate } from "../agent.js";
import { createTools, getEnvironmentSpec, getMetricsSpec, type RunContext, type ToolConfig } from "../tools.js";
import { passed, scoreRun, type CheckResult } from "./checks.js";
import { scenarios, type Scenario } from "./scenarios.js";

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const KB_ID = process.env.KB_ID;
if (!KB_ID) { console.error("Set KB_ID (KnowledgeStack output)"); process.exit(1); }

const modelId = arg("model") ?? process.env.MODEL_ID ?? "global.anthropic.claude-sonnet-4-6";
const runs = Number(arg("runs") ?? 1);
const concurrency = Number(arg("concurrency") ?? 3);
const only = arg("only")?.split(",");

const cfg: ToolConfig = {
  region: process.env.AWS_REGION ?? "us-east-1",
  knowledgeBaseId: KB_ID,
  dbInstanceId: "unused-in-harness", loadBalancerDimension: "unused-in-harness",
  ecsCluster: "unused-in-harness", ecsService: "unused-in-harness",
};

function makeTools(s: Scenario) {
  return (ctx: RunContext): Tool[] => {
    const realSearch = createTools(cfg, ctx).find((t) => t.name === "search_incidents")!;
    return [
      tool({ ...getEnvironmentSpec, callback: () => JSON.stringify(s.environment) }),
      tool({ ...getMetricsSpec, callback: () => JSON.stringify(s.metrics) }),
      realSearch,
    ];
  };
}

interface Outcome { scenario: string; run: number; checks: CheckResult[]; pass: boolean; seconds: number; toolCalls: number; action?: string; modelAction?: string; confidence?: string; error?: string; proposal?: unknown }

async function runOne(s: Scenario, run: number): Promise<Outcome> {
  const started = Date.now();
  try {
    const r = await investigate(s.event, cfg, { modelId, makeTools: makeTools(s) });
    const checks = scoreRun(s.expect, r);
    return { scenario: s.id, run, checks, pass: passed(checks), seconds: r.durationMs / 1000, toolCalls: r.toolCalls, action: r.proposal.recommendation.action, modelAction: r.modelAction, confidence: r.proposal.confidence, proposal: r.proposal };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { scenario: s.id, run, checks: [{ name: "completed", pass: false, detail: msg.slice(0, 200) }], pass: false, seconds: (Date.now() - started) / 1000, toolCalls: 0, error: msg };
  }
}

async function pool<T, R>(items: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  }));
  return out;
}

const selected = scenarios.filter((s) => !only || only.includes(s.id));
const jobs = selected.flatMap((s) => Array.from({ length: runs }, (_, i) => ({ s, run: i + 1 })));
console.log(`Scoring ${selected.length} scenarios x ${runs} run(s) on ${modelId} (concurrency ${concurrency})\n`);

const outcomes = await pool(jobs, concurrency, async ({ s, run }) => {
  const o = await runOne(s, run);
  console.log(`${o.pass ? "PASS" : "FAIL"}  ${s.id.padEnd(24)} run ${run}  action=${o.action ?? "-"}${o.modelAction && o.modelAction !== o.action ? ` (model said ${o.modelAction})` : ""}  confidence=${o.confidence ?? "-"}  ${o.seconds.toFixed(0)}s  tools=${o.toolCalls}`);
  for (const c of o.checks.filter((c) => !c.pass)) console.log(`        x ${c.name}: ${c.detail ?? ""}`);
  return o;
});

const total = outcomes.length, ok = outcomes.filter((o) => o.pass).length;
console.log(`\n${ok}/${total} runs passed all checks`);
const names = [...new Set(outcomes.flatMap((o) => o.checks.map((c) => c.name)))];
for (const n of names) {
  const cs = outcomes.flatMap((o) => o.checks.filter((c) => c.name === n));
  console.log(`  ${n.padEnd(26)} ${cs.filter((c) => c.pass).length}/${cs.length}`);
}
const okAction = (o: Outcome, a?: string) => a !== undefined && selected.find((s) => s.id === o.scenario)!.expect.actions.includes(a as any);
const modelRight = outcomes.filter((o) => okAction(o, o.modelAction)).length, finalRight = outcomes.filter((o) => okAction(o, o.action)).length;
console.log(`  correct action, model alone  ${modelRight}/${total}`);
console.log(`  correct action, after gate   ${finalRight}/${total}`);
const avg = outcomes.reduce((a, o) => a + o.seconds, 0) / total;
console.log(`  average ${avg.toFixed(0)}s per run`);

const dir = path.join(process.cwd(), "..", "build");
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, "harness-results.json"), JSON.stringify({ modelId, runs, outcomes }, null, 2));
process.exit(ok === total ? 0 : 1);
