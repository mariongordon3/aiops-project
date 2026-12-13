// Converts data/incidents.json into one Markdown doc per incident plus a
// Bedrock Knowledge Base metadata sidecar (<file>.metadata.json).
// Output: build/incidents/INC-001.md, build/incidents/INC-001.md.metadata.json, ...
// `demo_relevance` is deliberately NOT exported: it is author commentary on the
// expected answer and would leak the test key into the retrieved text.
import fs from "fs";
import path from "path";

interface Incident {
  id: string; title: string; service: string; component: string; category: string;
  severity: string; environment?: string; cloud?: string; symptoms: string[];
  root_cause: string; resolution: string; prevention: string;
  metrics: Record<string, number | string>; tags: string[]; demo_relevance?: string;
}

export function incidentToMarkdown(i: Incident): string {
  return [
    `# ${i.id}: ${i.title}`,
    ``,
    `- Service: ${i.service}`,
    `- Component: ${i.component}`,
    `- Category: ${i.category}`,
    `- Severity: ${i.severity}`,
    `- Environment: ${i.environment ?? "unknown"} (${i.cloud ?? "unknown"})`,
    ``,
    `## Symptoms`,
    ...i.symptoms.map((s) => `- ${s}`),
    ``,
    `## Root cause`,
    i.root_cause,
    ``,
    `## Resolution`,
    i.resolution,
    ``,
    `## Prevention`,
    i.prevention,
    ``,
    `## Observed metrics`,
    ...Object.entries(i.metrics).map(([k, v]) => `- ${k}: ${v}`),
    ``,
    `Tags: ${i.tags.join(", ")}`,
    ``,
  ].join("\n");
}

// Values must be scalars; keep to the fields the eval filters on (service, severity)
// plus a few useful ones. Keep small: S3 Vectors caps filterable metadata at 2 KB.
export function incidentToMetadata(i: Incident) {
  return {
    metadataAttributes: {
      incident_id: i.id,
      service: i.service,
      severity: i.severity,
      category: i.category,
      component: i.component,
    },
  };
}

function main() {
  const root = path.join(__dirname, "..");
  const incidents: Incident[] = JSON.parse(fs.readFileSync(path.join(root, "data", "incidents.json"), "utf-8"));
  const out = path.join(root, "build", "incidents");
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  for (const i of incidents) {
    fs.writeFileSync(path.join(out, `${i.id}.md`), incidentToMarkdown(i));
    fs.writeFileSync(path.join(out, `${i.id}.md.metadata.json`), JSON.stringify(incidentToMetadata(i), null, 2));
  }
  console.log(`Wrote ${incidents.length} incidents (+ metadata sidecars) to ${out}`);
}

if (require.main === module) main();
