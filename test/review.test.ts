import { formatReport, unknownFiles, type Review } from '../agent/src/review/findings';

const review: Review = {
  summary: 'Needs work.',
  verdict: 'recommend_changes',
  findings: [
    { check: 'logging' as never, severity: 'low', file: 'app/src/a.ts', line_hint: 'x', problem: 'p1', suggestion: 's1' },
    { check: 'health_checks', severity: 'high', file: 'app/src/ghost.ts', line_hint: 'y', problem: 'p2', suggestion: 's2' },
  ],
  checks_passed: ['read_write_split'],
};

test('unknownFiles flags findings that point at files that were not reviewed', () => {
  expect(unknownFiles(review, ['app/src/a.ts'])).toEqual(['app/src/ghost.ts']);
  expect(unknownFiles(review, ['app/src/a.ts', 'app/src/ghost.ts'])).toEqual([]);
});

test('formatReport lists the highest severity first and includes warnings', () => {
  const text = formatReport(review, { commit: 'abc12345', files: 2, warnings: ['w1'] });
  expect(text.indexOf('[HIGH]')).toBeLessThan(text.indexOf('[LOW]'));
  expect(text).toContain('abc12345');
  expect(text).toContain('WARNING: w1');
  expect(text).toContain('Passed: read_write_split');
});
