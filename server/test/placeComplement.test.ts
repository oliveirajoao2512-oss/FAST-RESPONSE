import { describe, expect, it } from 'vitest';
import { placeComplement } from '../../shared/production.js';

const m = (hh: number, mm: number) => Date.UTC(2026, 11, 4, hh, mm);

describe('complemento do líder dentro da hora', () => {
  it('OA 08:54–08:56 + 13 min: usa 08:56–09:00 e volta antes da OA, somando os 13 min', () => {
    const oa = { start: m(8, 54), end: m(8, 56) };
    const out = placeComplement([oa], m(8, 0), m(9, 0), oa.end, 13);
    const total = out.reduce((s, [x, y]) => s + (y - x), 0) / 60_000;
    expect(total).toBe(13);
    expect(out).toEqual([[m(8, 45), m(8, 54)], [m(8, 56), m(9, 0)]]);
  });
  it('não passa do tempo livre da hora', () => {
    const out = placeComplement([{ start: m(8, 0), end: m(8, 50) }], m(8, 0), m(9, 0), m(8, 50), 30);
    expect(out).toEqual([[m(8, 50), m(9, 0)]]);
  });
});
