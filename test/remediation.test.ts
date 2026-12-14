import { judge, approvalLinks, approvalEmail, notifyEmail, replicaPreflight } from '../lambda/remediation/logic';

describe('judge', () => {
  test('inconclusive when load was not high before', () => {
    expect(judge({ cpuAvg: 20 }, { cpuAvg: 5 }).verdict).toBe('inconclusive');
    expect(judge({}, { cpuAvg: 5 }).verdict).toBe('inconclusive');
  });
  test('inconclusive when there is no data after, or traffic stopped', () => {
    expect(judge({ cpuAvg: 99 }, {}).verdict).toBe('inconclusive');
    expect(judge({ cpuAvg: 99, reqPerMin: 1000 }, { cpuAvg: 3, reqPerMin: 10 }).verdict).toBe('inconclusive');
  });
  test('improved when primary CPU and latency both fall', () => {
    const j = judge({ cpuAvg: 99, p95: 3.5, reqPerMin: 900 }, { cpuAvg: 20, p95: 1.0, reqPerMin: 900 }, 60);
    expect(j.verdict).toBe('improved');
    expect(j.reason).toContain('replica CPU 60%');
  });
  test('partial when the primary is relieved but latency is unchanged', () => {
    const j = judge({ cpuAvg: 99, p95: 3.5 }, { cpuAvg: 5, p95: 3.6 }, 99);
    expect(j.verdict).toBe('partial');
    expect(j.reason).toContain('replica is now doing the read work');
  });
  test('not improved when primary CPU stays high', () => {
    expect(judge({ cpuAvg: 99 }, { cpuAvg: 90 }).verdict).toBe('not_improved');
  });
});

describe('emails', () => {
  const input = {
    alarm: { alarmName: 'aiops-db-read-saturation', time: '2026-12-14T02:04:49Z' },
    proposal: { hypothesis: 'h', confidence: 'high', recommendation: { action: 'create_read_replica', rationale: 'r' },
      evidence: [{ claim: 'c', detail: 'd' }], risk: 'risk', rollback: 'rb', incident_ids_cited: ['INC-001'] },
  };
  test('links encode the task token so it survives a URL', () => {
    const l = approvalLinks('https://x.example/', 'a+b/c=d&e');
    expect(l.approve).toBe('https://x.example/?decision=approve&token=a%2Bb%2Fc%3Dd%26e');
    expect(l.reject).toContain('decision=reject');
  });
  test('approval email names the action, evidence, cost warning and both links', () => {
    const t = approvalEmail(input, 'https://x.example/', 'tok', 'aiops-orders-db-replica');
    for (const s of ['create_read_replica', 'INC-001', 'aiops-orders-db-replica', 'bills like the primary', 'APPROVE:', 'REJECT:', 'Nothing happens until you press the button']) expect(t).toContain(s);
  });
  test('notify subjects stay within the SNS limit', () => {
    expect(notifyEmail('failed', 'x'.repeat(200), 'd').subject.length).toBeLessThanOrEqual(100);
  });
});

import { confirmPage, esc } from '../lambda/remediation/approval';

describe('approval page', () => {
  test('GET page contains a POST form and escapes the token', () => {
    const r = confirmPage('approve', '"><script>x</script>');
    expect(r.body).toContain('method="POST"');
    expect(r.body).not.toContain('<script>x</script>');
    expect(r.statusCode).toBe(200);
  });
  test('esc handles all five HTML specials', () => {
    expect(esc(`&<>"'`)).toBe('&#38;&#60;&#62;&#34;&#39;');
  });
});

import { verificationWindows } from '../lambda/remediation/logic';

describe('verificationWindows', () => {
  const t = (s: string) => new Date(`2026-12-14T${s}Z`);
  test('before ends when the rollout started; after starts a minute after it was stable and ends two minutes ago', () => {
    const w = verificationWindows(t('07:11:00'), t('07:12:38'), t('07:19:40'));
    expect(w.before.from).toEqual(t('07:06:00'));
    expect(w.before.to).toEqual(t('07:11:00'));
    expect(w.after!.from).toEqual(t('07:13:38'));
    expect(w.after!.to).toEqual(t('07:17:40'));
    expect(w.after!.minutes).toBeCloseTo(4, 1);
  });
  test('the after window never reaches back before the settled period, even long afterwards', () => {
    const w = verificationWindows(t('07:11:00'), t('07:12:38'), t('08:30:00'));
    expect(w.after!.to.getTime() - w.after!.from.getTime()).toBe(5 * 60000);
  });
  test('there is no after window when less than two minutes have settled', () => {
    expect(verificationWindows(t('07:11:00'), t('07:12:38'), t('07:15:00')).after).toBeUndefined();
  });
});

describe('replica preflight', () => {
  const good = { DBInstanceStatus: 'available', Engine: 'postgres', BackupRetentionPeriod: 1 };
  test('passes a normal primary', () => {
    expect(replicaPreflight(good)).toEqual({ ok: true, problems: [] });
  });
  test('catches the managed master password defect found in the first real run', () => {
    const r = replicaPreflight({ ...good, MasterUserSecret: { SecretArn: 'arn' } });
    expect(r.ok).toBe(false);
    expect(r.problems[0]).toMatch(/manages the master password/);
  });
  test('does not apply the managed-password rule to other engines', () => {
    expect(replicaPreflight({ ...good, Engine: 'mysql', MasterUserSecret: {} }).ok).toBe(true);
  });
  test('catches backups off, a busy primary, a missing primary, and a replica as source', () => {
    expect(replicaPreflight({ ...good, BackupRetentionPeriod: 0 }).problems.join()).toMatch(/backups/);
    expect(replicaPreflight({ ...good, DBInstanceStatus: 'modifying' }).problems.join()).toMatch(/modifying/);
    expect(replicaPreflight(undefined).problems).toEqual(['the primary database was not found']);
    expect(replicaPreflight({ ...good, ReadReplicaSourceDBInstanceIdentifier: 'x' }).ok).toBe(false);
  });
  test('reports every problem, not just the first', () => {
    expect(replicaPreflight({ ...good, BackupRetentionPeriod: 0, MasterUserSecret: {} }).problems).toHaveLength(2);
  });
  test('blocked notification has its own subject', () => {
    expect(notifyEmail('blocked', 'a', 'why').subject).toBe('AIOps: fix cannot be applied for a');
  });
});
