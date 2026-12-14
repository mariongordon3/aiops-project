import { summarize } from '../lambda/alarm-router';

describe('alarm-router summarize', () => {
  test('extracts the fields the agent needs', () => {
    const s = summarize({
      time: '2026-12-14T02:00:00Z',
      region: 'us-east-1',
      detail: {
        alarmName: 'aiops-db-read-saturation',
        state: { value: 'ALARM', reason: 'cpu high', timestamp: '2026-12-14T02:00:01.000+0000' },
        previousState: { value: 'OK' },
        configuration: { description: 'desc' },
      },
    });
    expect(s).toMatchObject({ alarmName: 'aiops-db-read-saturation', state: 'ALARM', previousState: 'OK', reason: 'cpu high', region: 'us-east-1' });
  });
  test('tolerates missing optional fields', () => {
    const s = summarize({ detail: { alarmName: 'a', state: { value: 'OK' } } });
    expect(s.previousState).toBe('UNKNOWN');
    expect(s.reason).toBe('');
  });
});

import { agentPayload } from '../lambda/alarm-router';

describe('agentPayload', () => {
  const base = { alarmName: 'a', state: 'ALARM', previousState: 'OK', reason: 'r', description: 'd', region: 'us-east-1' };
  test('normalizes the CloudWatch timestamp to ISO-8601 and drops fields the agent does not accept', () => {
    const p = agentPayload({ ...base, time: '2026-12-14T02:04:49.336+0000' });
    expect(p.time).toBe('2026-12-14T02:04:49.336Z');
    expect(p).not.toHaveProperty('region');
  });
  test('keeps an unparseable time as given instead of throwing', () => {
    expect(agentPayload({ ...base, time: 'not a time' }).time).toBe('not a time');
  });
});

import { executionName } from '../lambda/alarm-router';

describe('executionName', () => {
  test('is a valid, bounded Step Functions name and unique per call', () => {
    const a = executionName('aiops-db-read-saturation', '2026-12-14T02:04:49.336+0000');
    expect(a).toMatch(/^[0-9A-Za-z_-]{1,80}$/);
    expect(executionName('x'.repeat(200) + ' !', '2026-12-14T02:04:49Z').length).toBeLessThanOrEqual(80);
    expect(a).not.toBe(executionName('aiops-db-read-saturation', '2026-12-14T02:04:49.336+0000'));
  });
});
