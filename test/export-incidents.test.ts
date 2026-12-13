import { incidentToMarkdown, incidentToMetadata } from '../scripts/export-incidents';
import incidents from '../data/incidents.json';

describe('incident export', () => {
  test('does not leak demo_relevance into docs', () => {
    for (const i of incidents as any[]) expect(incidentToMarkdown(i)).not.toContain(i.demo_relevance ?? '\u0000');
  });
  test('metadata is scalar-only', () => {
    for (const i of incidents as any[]) {
      for (const v of Object.values(incidentToMetadata(i).metadataAttributes)) expect(typeof v).toBe('string');
    }
  });
});
