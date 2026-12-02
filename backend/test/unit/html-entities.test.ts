import { describe, it, expect } from 'vitest';
import { decodeHtmlEntities } from '../../src/util/html-entities.js';
import { friendlySummary } from '../../src/process/sql/pipeline.js';
import { normalizeDecisionSummary } from '../../src/process/process-service.js';

describe('decodeHtmlEntities', () => {
  it('turns escaped comparison signs back into text', () => {
    expect(decodeHtmlEntities('compare the total against the switch branches (&lt;500, 500–1000, &gt;1000).')).toBe(
      'compare the total against the switch branches (<500, 500–1000, >1000).',
    );
    expect(decodeHtmlEntities('&lt;= 3 &amp;&amp; &ge; 2 &#39;Late&#39; &#x3C;5')).toBe("<= 3 && ≥ 2 'Late' <5");
  });

  it('decodes text escaped twice, and leaves plain text and unknown entities alone', () => {
    expect(decodeHtmlEntities('&amp;lt;500')).toBe('<500');
    expect(decodeHtmlEntities('A & B; R&D')).toBe('A & B; R&D');
    expect(decodeHtmlEntities('&bogus; &#0;')).toBe('&bogus; &#0;');
  });

  it('is applied to the SCO AI Assistant\'s summary and the Workbench AI\'s decision summary before they are stored', () => {
    expect(friendlySummary('Counts lines with quantity &gt;= 10.', [], 'SalesOrder')).toBe('Counts lines with quantity >= 10.');
    expect(normalizeDecisionSummary('Branches: &lt;500, 500–1000, &gt;1000.')).toBe('Branches: <500, 500–1000, >1000.');
  });
});
