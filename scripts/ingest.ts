// Starts a Bedrock KB ingestion job and waits for it to finish.
// Usage: KB_ID=... DS_ID=... npm run ingest   (values come from the KnowledgeStack outputs)
import { BedrockAgentClient, StartIngestionJobCommand, GetIngestionJobCommand } from "@aws-sdk/client-bedrock-agent";

const knowledgeBaseId = process.env.KB_ID;
const dataSourceId = process.env.DS_ID;
if (!knowledgeBaseId || !dataSourceId) {
  console.error("Set KB_ID and DS_ID (see the KnowledgeStack outputs).");
  process.exit(1);
}

async function main() {
  const client = new BedrockAgentClient({ region: process.env.AWS_REGION ?? "us-east-1" });
  const { ingestionJob } = await client.send(new StartIngestionJobCommand({ knowledgeBaseId, dataSourceId }));
  const ingestionJobId = ingestionJob!.ingestionJobId!;
  for (;;) {
    const { ingestionJob: job } = await client.send(new GetIngestionJobCommand({ knowledgeBaseId, dataSourceId, ingestionJobId }));
    console.log(`status=${job!.status} stats=${JSON.stringify(job!.statistics)}`);
    if (job!.status === "COMPLETE") return;
    if (job!.status === "FAILED") throw new Error(`Ingestion failed: ${job!.failureReasons?.join("; ")}`);
    await new Promise((r) => setTimeout(r, 5000));
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
