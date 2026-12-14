import { fillZeroMinutes, median, minutesBetween, summarize, windows } from '../agent/src/stats';
import { createToolLimiter } from '../agent/src/limits';
import { ProposalSchema, unverifiedCitations } from '../agent/src/proposal';

describe('stats', () => {
  test('median handles odd, even and empty', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBeNaN();
  });
  test('summarize reports average, median, peak and when the peak was', () => {
    const t = [new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:01:00Z'), new Date('2026-01-01T00:02:00Z')];
    expect(summarize([4, 99, 5], t)).toEqual({ average: 36, median: 5, peak: 99, peak_at: '2026-01-01T00:01:00.000Z', points: 3 });
    expect(summarize([], [])).toBe('no data');
  });
  test('windows: baseline sits right before the window and the window is clipped to now', () => {
    const alarm = new Date('2026-12-14T02:00:00Z');
    const w = windows(alarm, 20, 5, 30, new Date('2026-12-14T02:03:00Z'));
    expect(w.window.start.toISOString()).toBe('2026-12-14T01:40:00.000Z');
    expect(w.window.end.toISOString()).toBe('2026-12-14T02:03:00.000Z');
    expect(w.baseline.end.toISOString()).toBe(w.window.start.toISOString());
    expect(w.baseline.start.toISOString()).toBe('2026-12-14T01:10:00.000Z');
  });
});

describe('sparse series', () => {
  test('fillZeroMinutes turns missing minutes into zeros so idle time counts', () => {
    const start = new Date('2026-01-01T00:00:00Z'), end = new Date('2026-01-01T00:05:00Z');
    const r = fillZeroMinutes([100, 200], [new Date('2026-01-01T00:01:00Z'), new Date('2026-01-01T00:03:00Z')], start, end);
    expect(r.values).toEqual([0, 100, 0, 200, 0]);
    expect(median(r.values)).toBe(0);
  });
  test('summarize records how many minutes the period covers', () => {
    expect(summarize([1], [new Date('2026-01-01T00:00:00Z')], 30)).toMatchObject({ points: 1, minutes_in_period: 30 });
    expect(minutesBetween(new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:30:00Z'))).toBe(30);
  });
});

describe('tool limiter', () => {
  test('allows up to max calls then cancels further calls', () => {
    const lim = createToolLimiter(2);
    const events = [{ cancel: false as boolean | string }, { cancel: false as boolean | string }, { cancel: false as boolean | string }];
    events.forEach((e) => lim.check(e));
    expect(events[0].cancel).toBe(false);
    expect(events[1].cancel).toBe(false);
    expect(typeof events[2].cancel).toBe('string');
    expect(lim.calls).toBe(3);
  });
});

describe('proposal', () => {
  const valid = {
    alarm: 'aiops-db-read-saturation', hypothesis: 'h', confidence: 'high',
    evidence: [{ claim: 'c', source: 'metrics', detail: 'cpu 99.5%' }],
    ruled_out: [{ cause: 'x', reason: 'y' }],
    recommendation: { action: 'create_read_replica', rationale: 'r' },
    follow_ups: ['add index'], risk: 'r', rollback: 'b', incident_ids_cited: ['INC-001'],
  };
  test('accepts a valid proposal', () => {
    expect(ProposalSchema.safeParse(valid).success).toBe(true);
  });
  test('rejects an action outside the allowed set and empty evidence', () => {
    expect(ProposalSchema.safeParse({ ...valid, recommendation: { action: 'delete_database', rationale: 'r' } }).success).toBe(false);
    expect(ProposalSchema.safeParse({ ...valid, evidence: [] }).success).toBe(false);
  });
  test('flags cited incident IDs that were never retrieved', () => {
    expect(unverifiedCitations({ incident_ids_cited: ['INC-001', 'INC-099'] }, new Set(['INC-001']))).toEqual(['INC-099']);
  });
});
