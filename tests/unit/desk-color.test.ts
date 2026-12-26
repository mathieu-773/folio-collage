import { describe, expect, it } from 'vitest';
import { deskColorForPage, parseColor, relativeLuminance } from '../../src/state/deskColor';

const lumOf = (c: string) => relativeLuminance(parseColor(c)!);

describe('deskColorForPage', () => {
  it('dark page gets a clearly lighter desk in dark theme', () => {
    expect(lumOf(deskColorForPage('#000000', 'dark'))).toBeGreaterThan(0.04);
    expect(lumOf(deskColorForPage('#111214', 'dark'))).toBeGreaterThan(lumOf('#111214') + 0.03);
  });
  it('light page keeps the normal dark desk', () => {
    expect(lumOf(deskColorForPage('#ffffff', 'dark'))).toBeLessThan(0.02);
  });
  it('mid page sits between', () => {
    const mid = lumOf(deskColorForPage('#777777', 'dark'));
    expect(mid).toBeGreaterThan(lumOf(deskColorForPage('#ffffff', 'dark')));
    expect(mid).toBeLessThan(lumOf(deskColorForPage('#000000', 'dark')));
  });
  it('light theme: dark page darkens desk but stays lighter than page', () => {
    const desk = deskColorForPage('#000000', 'light');
    expect(lumOf(desk)).toBeGreaterThan(0.15);
    expect(lumOf(desk)).toBeLessThan(lumOf(deskColorForPage('#ffffff', 'light')));
  });
  it('unparseable colour falls back to theme desk', () => {
    expect(deskColorForPage('banana', 'dark')).toBe('#111214');
    expect(deskColorForPage('banana', 'light')).toBe('#dde1e7');
  });
});
