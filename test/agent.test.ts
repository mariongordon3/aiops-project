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
    expected_effect: 'e', follow_ups: ['add index'], risk: 'r', rollback: 'b', incident_ids_cited: ['INC-001'],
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

import { scoreRun, passed } from '../agent/src/harness/checks';
import { scenarios } from '../agent/src/harness/scenarios';

describe('harness scoring', () => {
  const proposal = (over: any = {}) => ({
    alarm: 'a', hypothesis: 'h', confidence: 'medium',
    evidence: [{ claim: 'c', source: 'metrics', detail: 'd' }], ruled_out: [],
    recommendation: { action: 'create_read_replica', rationale: 'r' },
    expected_effect: 'e', follow_ups: [], risk: 'r', rollback: 'b', incident_ids_cited: ['INC-001'], ...over,
  });
  const exp = { actions: ['create_read_replica' as const], citeAnyOf: ['INC-001'], bannedInFollowUps: /cache/i };

  test('a correct run passes every check', () => {
    expect(passed(scoreRun(exp, { proposal: proposal(), toolCalls: 4, warnings: [] }))).toBe(true);
  });
  test('wrong action, missing citation, unverified citation, too many tool calls and an invented cache all fail', () => {
    const bad = scoreRun(exp, {
      proposal: proposal({ recommendation: { action: 'no_action', rationale: 'r' }, incident_ids_cited: ['INC-009'], follow_ups: ['Add a Redis cache'] }),
      toolCalls: 12, warnings: ['Cited incident IDs that search_incidents never returned: INC-009'],
    });
    expect(bad.filter((c) => !c.pass).map((c) => c.name).sort()).toEqual(
      ['action', 'citations_verified', 'cites_expected_incident', 'no_invented_components', 'within_tool_cap']);
  });
  test('scenario set covers the cases a replica must and must not be recommended', () => {
    expect(new Set(scenarios.map((s) => s.id)).size).toBe(scenarios.length);
    expect(scenarios.filter((s) => s.expect.actions.includes('create_read_replica')).length).toBe(1);
    expect(scenarios.filter((s) => !s.expect.actions.includes('create_read_replica')).length).toBeGreaterThanOrEqual(5);
  });
});

import { checkReplicaPreconditions, applyGate, toolResultJson } from '../agent/src/gate';

describe('replica gate', () => {
  const byId = (id: string) => scenarios.find((s) => s.id === id)!;
  const run = (id: string) => checkReplicaPreconditions({ environment: byId(id).environment, metrics: byId(id).metrics });
  const prop: any = {
    alarm: 'a', hypothesis: 'h', confidence: 'high', evidence: [{ claim: 'c', source: 'metrics', detail: 'd' }], ruled_out: [],
    recommendation: { action: 'create_read_replica', rationale: 'because' }, expected_effect: 'e', follow_ups: [],
    risk: 'r', rollback: 'b', incident_ids_cited: ['INC-001'],
  };

  test('passes the genuine read-saturation scenario', () => {
    expect(run('read-saturation')).toMatchObject({ passed: true, failures: [], skipped: [] });
  });
  test('blocks every scenario where a replica is the wrong fix', () => {
    for (const s of scenarios.filter((x) => !x.expect.actions.includes('create_read_replica')))
      expect({ id: s.id, passed: run(s.id).passed }).toEqual({ id: s.id, passed: false });
  });
  test.each([
    ['write-contention', /write latency is high/],
    ['noisy-alarm', /users are not affected/],
    ['connection-exhaustion', /connections are exhausted/],
    ['app-bottleneck', /app tier is saturated/],
    ['replica-already-exists', /already exists/],
    ['cache-loss', /cache layer exists/],
  ])('%s is blocked for the right reason', (id, why) => {
    expect(run(id).failures.join(' | ')).toMatch(why);
  });
  test('missing tool data fails closed', () => {
    const g = checkReplicaPreconditions({});
    expect(g.passed).toBe(false);
    expect(g.skipped.length).toBe(2);
  });
  test('downgrades an unsafe replica proposal to needs_human_investigation with low confidence', () => {
    const r = applyGate(prop, { environment: byId('write-contention').environment, metrics: byId('write-contention').metrics });
    expect(r.downgraded).toBe(true);
    expect(r.proposal.recommendation.action).toBe('needs_human_investigation');
    expect(r.proposal.confidence).toBe('low');
    expect(r.proposal.recommendation.rationale).toMatch(/Original rationale: because/);
  });
  test('leaves a safe replica proposal and non-replica proposals untouched', () => {
    const ok = applyGate(prop, { environment: byId('read-saturation').environment, metrics: byId('read-saturation').metrics });
    expect(ok.downgraded).toBe(false); expect(ok.proposal).toBe(prop);
    const noop = { ...prop, recommendation: { action: 'no_action', rationale: 'r' } };
    expect(applyGate(noop, {}).proposal).toBe(noop);
  });
  test('toolResultJson reads json blocks and JSON text blocks', () => {
    expect(toolResultJson({ content: [{ json: { a: 1 } }] })).toEqual({ a: 1 });
    expect(toolResultJson({ content: [{ text: '{"b":2}' }] })).toEqual({ b: 2 });
    expect(toolResultJson({ content: [{ text: 'not json' }] })).toBeUndefined();
  });
});
