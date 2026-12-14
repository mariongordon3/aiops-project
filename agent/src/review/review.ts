// The coding agent: reviews the source before it is built and deployed. Report-only, it never edits code.
// Usage: npx tsx src/review/review.ts --repo .. [--out review.json] [--report report.txt]
import { Agent, BedrockModel } from "@strands-agents/sdk";
import { execSync } from "child_process";
import { readFileSync, readdirSync, statSync, writeFileSync } from "fs";
import { join, relative } from "path";
import { CHECKLIST, ReviewSchema, formatReport, unknownFiles, type Review } from "./findings.js";

const MAX_FILE_BYTES = 20_000;
const MAX_TOTAL_BYTES = 120_000;
const SKIP = new Set(["node_modules", "dist", ".git", "package-lock.json"]);

export function collectFiles(root: string, dir = root, out: { path: string; text: string }[] = []) {
  for (const name of readdirSync(dir).sort()) {
    if (SKIP.has(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) collectFiles(root, full, out);
    else if (statSync(full).size <= MAX_FILE_BYTES) out.push({ path: relative(root, full), text: readFileSync(full, "utf-8") });
  }
  return out;
}

function gitDiff(repo: string): string {
  try {
    return execSync("git diff HEAD~1 HEAD -- app", { cwd: repo, encoding: "utf-8", maxBuffer: 5_000_000 }).slice(0, 30_000);
  } catch {
    return ""; // first commit, shallow clone or no git: the whole app is reviewed as new code
  }
}

const SYSTEM = `You are a code reviewer for a small TypeScript/Express service that runs on ECS Fargate against RDS PostgreSQL.
Review it against this checklist:
${CHECKLIST.map((c) => `- ${c}`).join("\n")}

Rules:
- Report only problems you can point to in the code you were given. Quote the code in line_hint and use the file path exactly as shown.
- If a checklist item is satisfied, list it in checks_passed instead of inventing a finding.
- Do not report style preferences. Do not suggest new dependencies unless necessary.
- You only report. You do not edit code. A human decides what to fix.
- Severity: high = likely outage or data risk in production; medium = hurts reliability or operability; low = minor.
- verdict: recommend_changes if any high finding, approve_with_concerns if only medium/low, else approve.`;

export async function review(repo: string, modelId: string, region: string) {
  const root = join(repo, "app");
  let files = collectFiles(root).map((f) => ({ ...f, path: `app/${f.path}` }));
  const warnings: string[] = [];
  let total = 0;
  files = files.filter((f) => (total += f.text.length) <= MAX_TOTAL_BYTES || (warnings.push(`skipped ${f.path}: input size limit`), false));

  const diff = gitDiff(repo);
  const input = [
    diff ? `Latest change (git diff):\n${diff}\n` : "No previous commit to diff against; treat all code as new.\n",
    "Source files:",
    ...files.map((f) => `\n=== ${f.path} ===\n${f.text}`),
  ].join("\n");

  const agent = new Agent({
    model: new BedrockModel({ region, modelId, maxTokens: 4000, temperature: 0 }),
    systemPrompt: SYSTEM,
    structuredOutputSchema: ReviewSchema,
    printer: false,
  });
  const result = await agent.invoke(input);
  const parsed: Review = ReviewSchema.parse(result.structuredOutput);
  const bad = unknownFiles(parsed, files.map((f) => f.path));
  if (bad.length) warnings.push(`findings reference files that were not reviewed: ${bad.join(", ")}`);
  return { review: parsed, files: files.length, warnings };
}

async function main() {
  const arg = (n: string, d: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
  const repo = arg("repo", "..");
  const commit = process.env.CODEBUILD_RESOLVED_SOURCE_VERSION?.slice(0, 8)
    ?? (() => { try { return execSync("git rev-parse --short=8 HEAD", { cwd: repo, encoding: "utf-8" }).trim(); } catch { return "unknown"; } })();
  const { review: r, files, warnings } = await review(repo, process.env.MODEL_ID ?? "global.anthropic.claude-sonnet-4-6", process.env.AWS_REGION ?? "us-east-1");
  writeFileSync(arg("out", "review.json"), JSON.stringify(r, null, 2));
  const report = formatReport(r, { commit, files, warnings });
  writeFileSync(arg("report", "review.txt"), report);
  console.log(report);
}

if (process.argv[1]?.endsWith("review.ts")) main().catch((e) => { console.error(e); process.exit(1); });
