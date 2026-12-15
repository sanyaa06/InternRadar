import { describe, expect, it } from 'vitest';
import { classifyOpportunity } from './classify';

describe('classifyOpportunity', () => {
  it('classifies internship openings', () => {
    expect(classifyOpportunity('Summer internship for software engineering')).toBe('Internship opening');
  });

  it('classifies funding before generic startup language', () => {
    expect(classifyOpportunity('We raised a $5M seed round')).toBe('Funding announcement');
  });

  it('falls back to Other', () => {
    expect(classifyOpportunity('A personal update about an office move')).toBe('Other');
  });
});
