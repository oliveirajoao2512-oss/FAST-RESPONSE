/**
 * PCP and Setup inside Fast Response (João, 30/11/2026). The PCP writes the daily program here (machine × PN × shift ×
 * quantity, priority, OP) instead of the "PLANEJAMENTO APONTAMENTO" spreadsheet; publishing it makes it the plan of the
 * day and creates the setups that its changes of PN require. Pure rules shared by server and web.
 */

/**
 * Preview: only the administrator sees PCP and Setup until it is released. The release is a setting the administrator
 * turns on in Administração → Configurações ("pcp.released"), not a code change; the server sends it with the session.
 */
/** a person released one by one in Configurações (pcp.users) */
export const pcpGranted = (a: { id: string }, users: string[] | undefined) => !!users?.includes(a.id);
/** who writes and publishes the daily program */
export const canProgram = (a: { role: string }, areaSlug: string | null | undefined, released = false, granted = false) =>
  a.role === 'admin' || granted || (released && (a.role === 'plant_manager' || (a.role === 'gestor' && areaSlug === 'producao')));
/** who runs setups (start, finish, release production); the Setup profile always, even during the preview */
/** Desempenho de setup (Indicadores): the administrator; once released, the Plant Manager and the Processos area */
export const canSeeSetupDashboard = (a: { role: string }, areaSlug: string | null | undefined, released = false) =>
  a.role === 'admin' || (released && (a.role === 'plant_manager' || areaSlug === 'processos'));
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
  // whole pieces, rounded down (João, 04/12/2026: no decimals in the quantities)
  return ph == null ? 0 : Math.floor(ph * hours * PCP_EFFICIENCY + 1e-9);
}

export interface ProgramLine {
  machine: string; pn: string; shifts: number[];
  /**
   * "HH:MM" when the line starts inside the day (João, 01/12/2026: two setups on machine 10, at 11h and at 21h). From
   * that time on it replaces the lines of the machine that started before it. Empty: it starts with its first shift.
   */
  startTime?: string | null;
}

export interface SetupNeed {
  machine: string;
  /** PN(s) going in, joined with " / " when one mold makes several */
  pn: string;
  fromPn: string | null;
  shift: number;
  /** minutes from midnight of the program's day (past 1440 = the next morning, 3rd shift) */
  at: number;
}

/** start of the 1st, 2nd and 3rd shifts of the day, in minutes from midnight */
export type DayStarts = [number, number, number];
export const DEFAULT_STARTS: DayStarts = [360, 840, 1320];
export const START_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** "HH:MM" → minutes from midnight of the program's day (before the 1st shift = the next morning) */
export function timeToMin(t: string, starts: DayStarts = DEFAULT_STARTS) {
  const [h, m] = t.split(':').map(Number);
  const v = h * 60 + m;
  return v < starts[0] ? v + 1440 : v;
}
export function minToTime(v: number) {
  const x = ((Math.round(v) % 1440) + 1440) % 1440;
  return `${String(Math.floor(x / 60)).padStart(2, '0')}:${String(x % 60).padStart(2, '0')}`;
}
/** the shift (1, 2, 3) running at a minute of the day */
export function shiftAtMin(v: number, starts: DayStarts = DEFAULT_STARTS) {
  return v >= starts[0] && v < starts[1] ? 1 : v >= starts[1] && v < starts[2] ? 2 : 3;
}
/** when the line starts: its "começa às", else the start of its first shift */
export function lineStart(l: ProgramLine, starts: DayStarts = DEFAULT_STARTS) {
  if (l.startTime && START_TIME_RE.test(l.startTime)) return timeToMin(l.startTime, starts);
  const first = Math.min(...(l.shifts.length ? l.shifts : [1]));
  return starts[first - 1];
}
/**
 * Lines of one machine running in [a, b): the shift of `a` is one of theirs (or the one their "começa às" falls in),
 * they started before `b`, and no line with a later "começa às" took the machine by `a`.
 */
export function activeLines<T extends ProgramLine>(ls: T[], a: number, b: number, starts: DayStarts = DEFAULT_STARTS): T[] {
  const t = shiftAtMin(a, starts);
  return ls.filter((l) => {
    const s = lineStart(l, starts);
    const own = l.shifts.includes(t) || (!!l.startTime && shiftAtMin(s, starts) === t && s < b);
    if (!own || s >= b) return false;
    return !ls.some((o) => o !== l && o.startTime && lineStart(o, starts) > s && lineStart(o, starts) <= a && (o.shifts.includes(t) || shiftAtMin(lineStart(o, starts), starts) === t));
  });
}
/** the moments a machine may change what it runs: the shift starts it uses and the "começa às" of its lines */
function changePoints(ls: ProgramLine[], starts: DayStarts) {
  const pts = new Set<number>();
  for (const l of ls) {
    for (const t of l.shifts) pts.add(starts[t - 1]);
    if (l.startTime && START_TIME_RE.test(l.startTime)) pts.add(lineStart(l, starts));
  }
  return [...pts].sort((x, y) => x - y);
}

const key = (m: string) => m.trim().toUpperCase().replace(/\s+/g, '');
const same = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

/**
 * Which setups a program needs. For each machine the PNs mounted before the day (`before`: what ran in its last shift
 * of the previous program, or what was listed for it while stopped) are compared shift by shift with the PNs it runs:
 * a shift whose PNs are not all already mounted needs a setup before it starts. A machine with nothing known before
 * gets no setup (we cannot tell what is mounted). Only codes in `machines` (the plant's machines) are considered.
 */
export function setupNeeds(lines: ProgramLine[], before: Map<string, string[]>, machines: Set<string>, starts: DayStarts = DEFAULT_STARTS): SetupNeed[] {
  const byMachine = new Map<string, ProgramLine[]>();
  for (const l of lines) {
    const k = key(l.machine);
    if (!machines.has(k)) continue;
    byMachine.set(k, [...(byMachine.get(k) ?? []), l]);
  }
  const out: SetupNeed[] = [];
  for (const [k, ls] of byMachine) {
    let mounted = before.get(k) ?? [];
    for (const at of changePoints(ls, starts)) {
      const pns = [...new Set(activeLines(ls, at, at + 1, starts).map((l) => l.pn.toUpperCase()))];
      if (!pns.length) continue;
      if (mounted.length && !pns.every((p) => mounted.includes(p))) {
        const incoming = pns.filter((p) => !mounted.includes(p));
        out.push({ machine: ls[0].machine, pn: incoming.join(' / '), fromPn: mounted.join(' / '), shift: shiftAtMin(at, starts), at });
      }
      if (!same(pns, mounted)) mounted = pns;
    }
  }
  return out;
}

/** what is mounted on each machine at the end of a program: PNs of its last run, else the PNs listed while stopped */
export function mountedAfter(lines: ProgramLine[], starts: DayStarts = DEFAULT_STARTS): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const byMachine = new Map<string, ProgramLine[]>();
  for (const l of lines) byMachine.set(key(l.machine), [...(byMachine.get(key(l.machine)) ?? []), l]);
  for (const [k, ls] of byMachine) {
    let pns: string[] = [];
    for (const at of changePoints(ls, starts).reverse()) {
      pns = [...new Set(activeLines(ls, at, at + 1, starts).map((l) => l.pn.toUpperCase()))];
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

/**
 * How long the line's pieces take and when they are done (João, 01/12/2026: "o tempo que levará para concluir as
 * peças"): planned quantity ÷ (pieces per hour × 0,82), walked over the line's shifts from its start, each shift giving
 * its productive hours. `at` in minutes from the day's midnight; null when the shifts do not give enough hours.
 */
export function lineFinish(
  l: ProgramLine & { hours: number[]; plannedQty: number[]; cycleSeconds?: number | null; cavities?: number | null },
  starts: DayStarts = DEFAULT_STARTS,
): { needHours: number; at: number | null } | null {
  const ph = piecesPerHour(l.cycleSeconds, l.cavities);
  const qty = l.plannedQty.reduce((a, b) => a + (b || 0), 0);
  if (!ph || qty <= 0 || !l.shifts.length) return null;
  let need = qty / (ph * PCP_EFFICIENCY);
  const needHours = Math.round(need * 10) / 10;
  const begin = lineStart(l, starts);
  for (const t of [...l.shifts].sort()) {
    const from = Math.max(starts[t - 1], begin), to = t === 1 ? starts[1] : t === 2 ? starts[2] : starts[0] + 1440;
    const h = l.hours[t - 1] || 0;
    if (to <= from || h <= 0) continue;
    if (need <= h) return { needHours, at: Math.round(from + (need / h) * (to - from)) };
    need -= h;
  }
  return { needHours, at: null };
}

/** filters of the setup dashboard (the old app's: machine, PN, operator, status, only above 2h30) */
export interface SetupFilter { machine?: string; pn?: string; operator?: string; status?: string; late?: boolean }
export function matchSetup(
  s: { machine: string; pn: string; status: string; operatorName: string | null; responsible: string | null; setupMin: number | null; toolDelay?: boolean },
  f: SetupFilter,
) {
  const k = (x: string) => x.trim().toUpperCase().replace(/\s+/g, '');
  if (f.machine && k(s.machine) !== k(f.machine)) return false;
  if (f.pn && !s.pn.toUpperCase().includes(f.pn.trim().toUpperCase())) return false;
  if (f.operator && (s.operatorName ?? s.responsible ?? '') !== f.operator) return false;
  if (f.status && s.status !== f.status) return false;
  if (f.late && !((s.setupMin ?? 0) > SETUP_TARGET_MIN)) return false;
  return true;
}
