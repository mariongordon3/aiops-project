import { MIX, percentile, pickKind } from '../loadtest/load';

describe('load test helpers', () => {
  test('mix probabilities sum to 1', () => {
    expect(MIX.reduce((a, [, p]) => a + p, 0)).toBeCloseTo(1);
  });
  test('pickKind covers the range and is read-heavy', () => {
    expect(pickKind(0)).toBe('report');
    expect(pickKind(0.9999)).toBe('write');
    const n = 10000;
    const writes = Array.from({ length: n }, (_, i) => pickKind(i / n)).filter((k) => k === 'write').length;
    expect(writes / n).toBeLessThan(0.1);
  });
  test('percentile', () => {
    const s = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(percentile(s, 50)).toBe(5);
    expect(percentile(s, 95)).toBe(10);
    expect(percentile([], 95)).toBe(0);
  });
});
