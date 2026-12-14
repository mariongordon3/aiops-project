import { z } from "zod";

export const CHECKLIST = [
  "health_checks: /health must verify its dependencies (the database), not just return ok",
  "structured_logging: request logs as structured JSON with method, path, status and latency; no bare console.log strings",
  "component_separation: configuration, data access and HTTP routing in separate modules",
  "connection_pool_limits: pool sizes, connection and statement timeouts are set and sensible",
  "read_write_split: reads and writes use separate datasources so a read replica can be added by configuration",
  "query_performance: queries on large tables are supported by indexes; no unbounded scans on request paths",
  "graceful_shutdown: SIGTERM stops accepting requests, drains in-flight ones and closes pools",
  "error_handling: failures return controlled errors and do not crash the process or leak details",
] as const;

export const CheckName = z.enum(["health_checks", "structured_logging", "component_separation", "connection_pool_limits", "read_write_split", "query_performance", "graceful_shutdown", "error_handling", "other"]);

export const ReviewSchema = z.object({
  summary: z.string().describe("Two sentences: overall state of the change and whether you would block it"),
  verdict: z.enum(["approve", "approve_with_concerns", "recommend_changes"]),
  findings: z.array(z.object({
    check: CheckName,
    severity: z.enum(["high", "medium", "low"]),
    file: z.string().describe("Path exactly as given in the input"),
    line_hint: z.string().describe("The code the finding refers to, quoted from the input (short)"),
    problem: z.string(),
    suggestion: z.string(),
  })),
  checks_passed: z.array(CheckName).describe("Checklist items the code satisfies"),
});

export type Review = z.infer<typeof ReviewSchema>;

/** Findings whose file is not among the reviewed files (the model invented a location). */
export function unknownFiles(review: Review, files: string[]): string[] {
  return [...new Set(review.findings.map((f) => f.file).filter((f) => !files.includes(f)))];
}

/** Plain-text report for the approval email. Report-only: nothing here edits code. */
export function formatReport(review: Review, meta: { commit: string; files: number; warnings: string[] }): string {
  const order = { high: 0, medium: 1, low: 2 } as const;
  const lines = [
    `AI code review of ${meta.commit} (${meta.files} files) - verdict: ${review.verdict}`,
    "",
    review.summary,
    "",
    `${review.findings.length} finding(s):`,
  ];
  [...review.findings].sort((a, b) => order[a.severity] - order[b.severity]).forEach((f, i) => {
    lines.push("", `${i + 1}. [${f.severity.toUpperCase()}] ${f.check} - ${f.file}`, `   Code: ${f.line_hint}`, `   Problem: ${f.problem}`, `   Suggestion: ${f.suggestion}`);
  });
  if (review.checks_passed.length) lines.push("", `Passed: ${review.checks_passed.join(", ")}`);
  if (meta.warnings.length) lines.push("", ...meta.warnings.map((w) => `WARNING: ${w}`));
  lines.push("", "This review is advisory. Approve the pipeline to build and deploy, or reject it to stop.");
  return lines.join("\n");
}
