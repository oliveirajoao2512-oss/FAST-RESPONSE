import { describe, expect, it } from 'vitest';
import { cargaMatch, nearestPns, surePn } from '../../shared/production.js';

const carga4 = ['10001031807', '10001032007', '10001072414', '10001072814'];
const carga18A = ['8102039908', '8101032508'];

describe('PN divergente × carga máquina', () => {
  it('reconhece o PN com ou sem letra de revisão', () => {
    expect(cargaMatch('10001050001', ['10001050001B'])).toBe('10001050001B');
    expect(cargaMatch('10001031804', carga4)).toBeNull();
  });
  it('sugere o PN mais parecido', () => {
    expect(nearestPns('10001031804', carga4)[0]).toBe('10001031807');
    expect(nearestPns('10001039908', carga18A)[0]).toBe('8102039908');
  });
  it('troca sozinho só quando há um único candidato certo', () => {
    expect(surePn('10001039908', carga18A)).toBe('8102039908');
    expect(surePn('10001031804', carga4)).toBe('10001031807');
    expect(surePn('10001031800', ['10001031807', '10001031808'])).toBeNull();
  });
});
