// Target of the EventBridge rule for CloudWatch alarm state changes.
// Summarizes the alarm and, when AGENT_RUNTIME_ARN is set, asks the AIOps agent (AgentCore Runtime)
// to investigate it, then logs the structured proposal. Phase 6 will hand the proposal to the
// human-approval workflow instead of only logging it.
import { BedrockAgentCoreClient, InvokeAgentRuntimeCommand } from "@aws-sdk/client-bedrock-agentcore";
import { SFNClient, StartExecutionCommand } from "@aws-sdk/client-sfn";
import { randomUUID } from "crypto";

export interface AlarmStateChangeEvent {
  id?: string;
  time?: string;
  region?: string;
  detail: {
    alarmName: string;
    state: { value: string; reason?: string; timestamp?: string };
    previousState?: { value: string };
    configuration?: { description?: string };
  };
}

export interface AlarmSummary {
  alarmName: string;
  state: string;
  previousState: string;
  reason: string;
  description: string;
  time: string;
  region: string;
}

export function summarize(event: AlarmStateChangeEvent): AlarmSummary {
  const d = event.detail;
  return {
    alarmName: d.alarmName,
    state: d.state.value,
    previousState: d.previousState?.value ?? "UNKNOWN",
    reason: d.state.reason ?? "",
    description: d.configuration?.description ?? "",
    time: d.state.timestamp ?? event.time ?? "",
    region: event.region ?? "",
  };
}

// The agent's request schema (agent/src/app.ts): `region` is not part of it, so leave it out.
// The alarm timestamp looks like 2026-12-14T02:04:49.336+0000; normalize it to ISO-8601 with a Z.
export function agentPayload(s: AlarmSummary) {
  const time = new Date(s.time.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  return {
    alarmName: s.alarmName,
    state: s.state,
    previousState: s.previousState,
    reason: s.reason,
    description: s.description,
    time: isNaN(time.getTime()) ? s.time : time.toISOString(),
  };
}

// Execution names allow letters, digits, hyphen and underscore, up to 80 characters.
export function executionName(alarmName: string, time: string): string {
  const stamp = time.replace(/[^0-9A-Za-z]/g, "").slice(0, 16);
  return `${alarmName.replace(/[^0-9A-Za-z_-]/g, "-").slice(0, 55)}-${stamp}-${randomUUID().slice(0, 6)}`;
}

export const handler = async (event: AlarmStateChangeEvent) => {
  const summary = summarize(event);
  // One JSON line per alarm so it is easy to query in CloudWatch Logs Insights.
  console.log(JSON.stringify({ msg: "alarm received", ...summary }));

  const arn = process.env.AGENT_RUNTIME_ARN;
  if (!arn) return summary;

  const started = Date.now();
  try {
    const client = new BedrockAgentCoreClient({});
    const res = await client.send(new InvokeAgentRuntimeCommand({
      agentRuntimeArn: arn,
      runtimeSessionId: `investigation-${randomUUID()}`, // the runtime requires at least 33 characters
      contentType: "application/json",
      accept: "application/json",
      payload: new TextEncoder().encode(JSON.stringify(agentPayload(summary))),
    }));
    const body = JSON.parse((await res.response?.transformToString()) ?? "{}");
    const p = body.proposal;
    console.log(JSON.stringify({
      msg: "investigation complete",
      alarmName: summary.alarmName,
      action: p?.recommendation?.action,
      confidence: p?.confidence,
      toolCalls: body.toolCalls,
      warnings: body.warnings,
      seconds: Math.round((Date.now() - started) / 100) / 10,
    }));
    console.log(JSON.stringify({ msg: "proposal", alarmName: summary.alarmName, proposal: p }));
    // Hand the proposal to the approval workflow. It asks a human before anything is changed.
    const machine = process.env.STATE_MACHINE_ARN;
    if (machine && p) {
      const exec = await new SFNClient({}).send(new StartExecutionCommand({
        stateMachineArn: machine,
        name: executionName(summary.alarmName, summary.time),
        input: JSON.stringify({ alarm: agentPayload(summary), proposal: p }),
      }));
      console.log(JSON.stringify({ msg: "remediation workflow started", executionArn: exec.executionArn }));
    }
    return { ...summary, proposal: p };
  } catch (e) {
    console.error(JSON.stringify({ msg: "investigation failed", alarmName: summary.alarmName, error: e instanceof Error ? e.message : String(e) }));
    throw e;
  }
};
