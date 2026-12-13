// Retrieval eval for the Bedrock Knowledge Base, ported from the vector database
// project's eval.ts (Chroma). Same queries (data/queries.json), same metrics.
// Usage: KB_ID=... npm run kb-eval
import fs from "fs";
import path from "path";
import { BedrockAgentRuntimeClient, RetrieveCommand } from "@aws-sdk/client-bedrock-agent-runtime";

interface EvalQuery {
  id: string; type: string; query: string;
  filters?: Record<string, string>; expected: string[]; note?: string;
}

const K = 5;
const knowledgeBaseId = process.env.KB_ID;
if (!knowledgeBaseId) { console.error("Set KB_ID (KnowledgeStack output)."); process.exit(1); }

// Bedrock retrieval filter syntax differs from Chroma's $and.
function buildFilter(f?: Record<string, string>) {
  const c = Object.entries(f ?? {}).map(([key, value]) => ({ equals: { key, value } }));
  return c.length === 0 ? undefined : c.length === 1 ? c[0] : { andAll: c };
}

async function main() {
  const queries: EvalQuery[] = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "data", "queries.json"), "utf-8"));
  const client = new BedrockAgentRuntimeClient({ region: process.env.AWS_REGION ?? "us-east-1" });

  let scored = 0, hit1 = 0, hit3 = 0, hitK = 0, rrSum = 0, recallSum = 0;
  const byType: Record<string, { n: number; hit3: number }> = {};

  for (const q of queries) {
    const r = await client.send(new RetrieveCommand({
      knowledgeBaseId,
      retrievalQuery: { text: q.query },
      retrievalConfiguration: { vectorSearchConfiguration: { numberOfResults: K, filter: buildFilter(q.filters) as any } },
    }));
    const results = r.retrievalResults ?? [];
    const ids = results.map((x) => String(x.metadata?.["incident_id"] ?? ""));
    const best = results[0]?.score;

    if (q.expected.length === 0) {
      console.log(`${q.id} [${q.type}] best score ${best?.toFixed(3)} -> ${ids[0]}  (baseline for relevance threshold, not scored)`);
      continue;
    }

    const rank = ids.findIndex((id) => q.expected.includes(id));
    const found = q.expected.filter((e) => ids.includes(e)).length;
    scored++;
    if (rank === 0) hit1++;
    if (rank >= 0 && rank < 3) hit3++;
    if (rank >= 0) hitK++;
    rrSum += rank >= 0 ? 1 / (rank + 1) : 0;
    recallSum += found / q.expected.length;
    (byType[q.type] ??= { n: 0, hit3: 0 }).n++;
    if (rank >= 0 && rank < 3) byType[q.type].hit3++;

    let filterOk = "";
    if (q.filters) {
      const ok = results.every((x) => Object.entries(q.filters!).every(([k, v]) => x.metadata?.[k] === v));
      filterOk = ok ? " filter-ok" : " FILTER-VIOLATION";
    }
    console.log(
      `${q.id} [${q.type}] ${rank === 0 ? "HIT@1" : rank >= 0 ? `hit@${rank + 1}` : "MISS "} ` +
      `expected=${q.expected.join("/")} got=${ids.slice(0, 3).join(",")} score=${best?.toFixed(3)}${filterOk}`
    );
  }

  const pct = (x: number) => ((100 * x) / scored).toFixed(0) + "%";
  console.log(`\nScored queries: ${scored}`);
  console.log(`Hit@1: ${pct(hit1)}   Hit@3: ${pct(hit3)}   Hit@${K}: ${pct(hitK)}`);
  console.log(`MRR: ${(rrSum / scored).toFixed(3)}   Mean recall@${K}: ${(recallSum / scored).toFixed(3)}`);
  for (const [t, v] of Object.entries(byType)) console.log(`  ${t}: hit@3 ${v.hit3}/${v.n}`);
}
main().catch((e) => { console.error(e); process.exit(1); });
