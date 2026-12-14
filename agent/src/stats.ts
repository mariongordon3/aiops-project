// Pure helpers for summarizing CloudWatch series. No SDK imports, so they are unit-testable.

export interface SeriesSummary {
  average: number;
  median: number;
  peak: number;
  peak_at: string | undefined;
  points: number;
  // How many minutes the period covers. CloudWatch omits minutes with no data, so when
  // points < minutes_in_period the metric had no samples (e.g. no traffic) in the rest.
  minutes_in_period?: number;
}

const round = (n: number) => +n.toFixed(4);

export function median(values: number[]): number {
  if (values.length === 0) return NaN;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export function summarize(values: number[], timestamps: Date[], minutesInPeriod?: number): SeriesSummary | "no data" {
  if (values.length === 0) return "no data";
  const peak = Math.max(...values);
  return {
    average: round(values.reduce((a, b) => a + b, 0) / values.length),
    median: round(median(values)),
    peak: round(peak),
    peak_at: timestamps[values.indexOf(peak)]?.toISOString(),
    points: values.length,
    ...(minutesInPeriod !== undefined ? { minutes_in_period: minutesInPeriod } : {}),
  };
}

export function minutesBetween(start: Date, end: Date): number {
  return Math.max(0, Math.round((end.getTime() - start.getTime()) / 60_000));
}

// For count metrics (e.g. requests per minute) a missing minute really means zero, so fill the
// gaps. Otherwise the median would only cover the busy minutes.
export function fillZeroMinutes(values: number[], timestamps: Date[], start: Date, end: Date): { values: number[]; timestamps: Date[] } {
  const byMinute = new Map<number, number>();
  timestamps.forEach((t, i) => byMinute.set(Math.floor(t.getTime() / 60_000), values[i]));
  const outV: number[] = [], outT: Date[] = [];
  for (let m = Math.ceil(start.getTime() / 60_000); m < Math.floor(end.getTime() / 60_000); m++) {
    outT.push(new Date(m * 60_000));
    outV.push(byMinute.get(m) ?? 0);
  }
  return { values: outV, timestamps: outT };
}

// The alarm window ends a few minutes after the alarm (or now, whichever is earlier);
// the baseline is the stretch just before the window starts.
export function windows(alarmTime: Date, minutesBefore: number, minutesAfter: number, baselineMinutes: number, now = new Date()) {
  const start = new Date(alarmTime.getTime() - minutesBefore * 60_000);
  const end = new Date(Math.min(alarmTime.getTime() + minutesAfter * 60_000, now.getTime()));
  const baselineStart = new Date(start.getTime() - baselineMinutes * 60_000);
  return { window: { start, end }, baseline: { start: baselineStart, end: start } };
}
