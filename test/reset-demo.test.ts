import { withoutReadHost } from '../scripts/reset-demo';

const defs = [
  { name: 'orders-api', environment: [{ name: 'PORT', value: '3000' }, { name: 'READ_DB_HOST', value: 'replica.example' }] },
  { name: 'sidecar', environment: [{ name: 'READ_DB_HOST', value: 'keep-me' }] },
];

test('removes READ_DB_HOST from orders-api only, and keeps its other variables', () => {
  const r = withoutReadHost(defs);
  expect(r.removed).toBe(true);
  expect(r.defs[0].environment).toEqual([{ name: 'PORT', value: '3000' }]);
  expect(r.defs[1].environment).toEqual([{ name: 'READ_DB_HOST', value: 'keep-me' }]);
});

test('reports nothing to do when the variable is already absent', () => {
  const r = withoutReadHost([{ name: 'orders-api', environment: [{ name: 'PORT', value: '3000' }] }]);
  expect(r.removed).toBe(false);
  expect(withoutReadHost([{ name: 'orders-api' }]).removed).toBe(false);
});
