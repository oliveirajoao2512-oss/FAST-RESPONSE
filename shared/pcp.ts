/**
 * PCP and Setup inside Fast Response (João, 30/11/2026). The PCP writes the daily program here (machine × PN × shift ×
 * quantity, priority, OP) instead of the "PLANEJAMENTO APONTAMENTO" spreadsheet; publishing it makes it the plan of the
 * day and creates the setups that its changes of PN require. Pure rules shared by server and web.
 */

/**
 * Preview: only the administrator sees PCP and Setup until it is released. The release is a setting the administrator
 * turns on in Administração → Configurações ("pcp.released"), not a code change; the server sends it with the session.
 */
/** who writes and publishes the daily program */
export const canProgram = (a: { role: string }, areaSlug: string | null | undefined, released = false) =>
  a.role === 'admin' || (released && (a.role === 'plant_manager' || (a.role === 'gestor' && areaSlug === 'producao')));
/** who runs setups (start, finish, release production); the Setup profile always, even during the preview */
export const canRunSetup = (a: { role: string }, areaSlug: string | null | undefined, released = false) =>
  a.role === 'admin' || a.role === 'setupista' || (released && (a.role === 'plant_manager' || ((a.role === 'gestor' || a.role === 'lider') && areaSlug === 'producao')));

/** the spreadsheet's factor: pieces per shift = pieces per hour × productive hours × 0,82 */
export const PCP_EFFICIENCY = 0.82;
/** productive hours per shift in the spreadsheet: 7 on weekdays, 5 on Saturday (no 3º turno) */
export const defaultHours = (weekday: number) => (weekday === 6 ? [5, 5, 0] : weekday === 7 ? [0, 0, 0] : [7, 7, 7]);

export const PRIORITY_LABEL = ['Normal', 'Crítico', 'Super crítico'] as const;
/** "SUPER CRÍTICO / RISCO DE RUPTURA" → 2, "crítico" → 1 */
export function priorityFromNote(note: string | null | undefined): 0 | 1 | 2 {
  if (!note) return 0;
  const t = note.normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase();
  if (/SUPER ?CRITIC/.test(t)) return 2;
  if (/CRITIC/.test(t)) return 1;
  return 0;
}

export const piecesPerHour = (cycleSeconds: number | null | undefined, cavities: number | null | undefined) =>
  cycleSeconds && cycleSeconds > 0 ? (3600 / cycleSeconds) * (cavities || 1) : null;

/** pieces of one shift from the standard cycle, like the spreadsheet (rounded to one decimal) */
export function shiftQty(cycleSeconds: number | null | undefined, cavities: number | null | undefined, hours: number) {
  const ph = piecesPerHour(cycleSeconds, cavities);
  return ph == null ? 0 : Math.round(ph * hours * PCP_EFFICIENCY * 10) / 10;
}

export interface ProgramLine {
  machine: string; pn: string; shifts: number[];
}

export interface SetupNeed {
  machine: string;
  /** PN(s) going in, joined with " / " when one mold makes several */
  pn: string;
  fromPn: string | null;
  shift: number;
}

const key = (m: string) => m.trim().toUpperCase().replace(/\s+/g, '');
const same = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

/**
 * Which setups a program needs. For each machine the PNs mounted before the day (`before`: what ran in its last shift
 * of the previous program, or what was listed for it while stopped) are compared shift by shift with the PNs it runs:
 * a shift whose PNs are not all already mounted needs a setup before it starts. A machine with nothing known before
 * gets no setup (we cannot tell what is mounted). Only codes in `machines` (the plant's machines) are considered.
 */
export function setupNeeds(lines: ProgramLine[], before: Map<string, string[]>, machines: Set<string>): SetupNeed[] {
  const byMachine = new Map<string, ProgramLine[]>();
  for (const l of lines) {
    const k = key(l.machine);
    if (!machines.has(k)) continue;
    byMachine.set(k, [...(byMachine.get(k) ?? []), l]);
  }
  const out: SetupNeed[] = [];
  for (const [k, ls] of byMachine) {
    let mounted = before.get(k) ?? [];
    for (const t of [1, 2, 3]) {
      const pns = [...new Set(ls.filter((l) => l.shifts.includes(t)).map((l) => l.pn.toUpperCase()))];
      if (!pns.length) continue;
      if (mounted.length && !pns.every((p) => mounted.includes(p))) {
        const incoming = pns.filter((p) => !mounted.includes(p));
        out.push({ machine: ls[0].machine, pn: incoming.join(' / '), fromPn: mounted.join(' / '), shift: t });
      }
      if (!same(pns, mounted)) mounted = pns;
    }
  }
  return out;
}

/** what is mounted on each machine at the end of a program: PNs of its last shift run, else the PNs listed while stopped */
export function mountedAfter(lines: ProgramLine[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const byMachine = new Map<string, ProgramLine[]>();
  for (const l of lines) byMachine.set(key(l.machine), [...(byMachine.get(key(l.machine)) ?? []), l]);
  for (const [k, ls] of byMachine) {
    let pns: string[] = [];
    for (const t of [3, 2, 1]) {
      pns = [...new Set(ls.filter((l) => l.shifts.includes(t)).map((l) => l.pn.toUpperCase()))];
      if (pns.length) break;
    }
    if (!pns.length) pns = [...new Set(ls.map((l) => l.pn.toUpperCase()))];
    out.set(k, pns);
  }
  return out;
}

// ---------------------------------------------------------------- setup (was the "Controle de Setup" app)

export type SetupState = 'programado' | 'em_andamento' | 'aguardando_producao' | 'finalizado' | 'cancelado';
export const SETUP_STATE_LABEL: Record<SetupState, string> = {
  programado: 'Programado', em_andamento: 'Em andamento', aguardando_producao: 'Aguardando produção', finalizado: 'Finalizado', cancelado: 'Cancelado',
};
/** a tool change longer than this needs a justification (the old app's rule) */
export const SETUP_TARGET_MIN = 150;
export const SETUP_CHECKLIST = [
  { key: 'molde', label: 'Molde e trim die estão devidamente fixados?' },
  { key: 'trefila', label: 'Trefila com aquecimento correto?' },
  { key: 'liberado', label: 'Setup liberado para produção?' },
] as const;
export const TOOL_DELAY_REASONS = [
  'Ajuste fino de centralização / altura do molde',
  'Aquecimento ou equalização térmica da trefila',
  'Dificuldade no aperto / fixação dos parafusos do cabeçote',
  'Vazamento hidráulico ou pneumático no sistema',
  'Regulagem do perfil de espessura (parison/trim die)',
  'Troca de insertos ou bicos com rebarba',
  'Aguardando apoio da ferramentaria / manutenção mecânica',
  'Outro motivo operacional',
];
export const AFTER_SETUP_STOPS = ['Falta de M.O', 'Falta de Embalagem', 'Refeição', 'Manutenção', 'Falta de componente'];
