import { describe, expect, it } from 'vitest';
import { OEE_MACHINES_DEFAULT, oeeGroupOf } from '../../shared/oeeGroups.js';

describe('OEE Máquina × OEE Montagem (João, 10/12/2026)', () => {
  const g = (m: string) => oeeGroupOf(m, OEE_MACHINES_DEFAULT);
  it('the listed machines and the heads of 17, 18, 19 and 21 are OEE Máquina', () => {
    for (const m of ['1A', '1C', '1E', '2', '22', '25', '17A', '17B', '18B', '19A', '21B', 'INJETORA 470 T', 'Injetora 120T']) expect(g(m), m).toBe('maquina');
  });
  it('everything else is OEE Montagem', () => {
    for (const m of ['5', 'PREDIAL', 'WIP/HONDA 10001064808', 'RETRABALHO', 'ROBO 1', '0509 / 510', '10001031507', 'EJECTOR TEE', '1B']) expect(g(m), m).toBe('montagem');
  });
});
