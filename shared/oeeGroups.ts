/**
 * OEE Máquina × OEE Montagem (João, 10/12/2026: "tudo que se enquadrar dentro de 1A 1C 1E 2 3 4 6 22 8 10 11 12 25 14
 * 15 16 17 18 19 20 21 24 23 injetora 470 / 120 ... oee máquina, fora isso montagem"). The list is edited in
 * Administração → Configurações → Produção; this is only the starting value.
 */
export const OEE_MACHINES_DEFAULT = [
  '1A', '1C', '1E', '2', '3', '4', '6', '8', '10', '11', '12', '14', '15', '16', '17', '18', '19', '20', '21', '22', '23', '24', '25',
  'INJETORA 470 T', 'INJETORA 120 T',
];

export type OeeGroup = 'maquina' | 'montagem';
export const OEE_GROUP_LABEL: Record<OeeGroup, string> = { maquina: 'OEE Máquina', montagem: 'OEE Montagem' };

const key = (s: string) => s.trim().toUpperCase().replace(/\s+/g, '');

/** a code in the list is a machine; so is a head (17A, 21B…) of a listed number. Everything else is montagem. */
export function oeeGroupOf(machine: string, list: string[]): OeeGroup {
  const k = key(machine);
  const set = new Set(list.map(key));
  if (set.has(k)) return 'maquina';
  const head = /^(\d+)[AB]$/.exec(k);
  return head && set.has(head[1]) ? 'maquina' : 'montagem';
}
