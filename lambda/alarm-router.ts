// Target of the EventBridge rule for CloudWatch alarm state changes.
// Phase 4: logs a normalized summary of the alarm. Phase 5 replaces the log with a
// call that starts the AIOps agent investigation.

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

export const handler = async (event: AlarmStateChangeEvent) => {
  const summary = summarize(event);
  // One JSON line per alarm so it is easy to query in CloudWatch Logs Insights.
  console.log(JSON.stringify({ msg: "alarm received", ...summary }));
  return summary;
};
