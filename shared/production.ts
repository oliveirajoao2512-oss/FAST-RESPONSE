/**
 * Conferência de produção (stage 1, João 27/11/2026): the leader reports how many pieces a machine made in a period;
 * the system compares it with what the standard cycle allows and checks whether the stops already registered
 * (OS/OA with the machine stopped, setups) explain the difference. Pure functions, shared by server and web.
 */

/** Below this many minutes a difference is treated as noise (rounding, a few slow cycles). */
export const PRODUCTION_TOLERANCE_MIN = 5;
/** A single report covers at most this many hours. */
export const PRODUCTION_MAX_HOURS = 12;

/**
 * Was an admin-only preview; João released it to the leaders of Produção on 27/11/2026 (adminOnly = false). Turning it
 * back on hides the module from everyone but the administrator.
 */
export const productionAccess = { adminOnly: false };

/** who reports production and sees the conferência: leadership of Produção, plant manager and administrator */
export const canReportProduction = (a: { role: string }, areaSlug: string | null | undefined, launcher = false) =>
  a.role === 'admin' || launcher || (!productionAccess.adminOnly && (a.role === 'plant_manager' || ((a.role === 'lider' || a.role === 'gestor') && areaSlug === 'producao')));
/** who edits the standard cycles: administrator, plant manager and the gestor of Produção */
export const canEditStandards = (a: { role: string }, areaSlug: string | null | undefined) =>
  a.role === 'admin' || (!productionAccess.adminOnly && (a.role === 'plant_manager' || (a.role === 'gestor' && areaSlug === 'producao')));

/** the Produção dashboard in Indicadores (plano × realizado): administrator, plant manager and the gestor of Produção, like OS/OA */
export const canSeeProductionPanel = (a: { role: string }, areaSlug: string | null | undefined, granted = false) =>
  granted || canEditStandards(a, areaSlug);
/** who opens the Produção tab: whoever reports, plus the people released in Configurações (pcp.users), who only look */
export const canViewProduction = (a: { role: string }, areaSlug: string | null | undefined, granted = false, launcher = false) =>
  granted || canReportProduction(a, areaSlug, launcher);

export const machineKey = (code: string) => code.trim().toUpperCase().replace(/\s+/g, '');

/** `outro`: a stop the leader tells when reporting (no MP, packaging, components…), with no OS/OA/setup behind it */
export type StopSource = 'manutencao' | 'ajuste' | 'setup' | 'outro';
export const STOP_SOURCE_LABEL: Record<StopSource, string> = { manutencao: 'Manutenção', ajuste: 'Ajuste de processo', setup: 'Setup', outro: 'Parada informada' };
/** the plant's stop codes that can explain a missed target before it becomes scrap (João, 27/11/2026) */
export const OTHER_STOP_GROUPS: { group: string; reasons: string[] }[] = [
  { group: 'Áreas de apoio', reasons: [
    '09 Falta energia elétrica', '11 Falta matéria-prima', '13 Falta de embalagem', '15 Ajuste no Injet', '22 Falta de componente',
    '26 Aguardando processo', '32 Falta água / ar comprimido', '34 Falta peça de reposição', '41 Falta rebitadeira', '42 Falta dispositivo',
  ] },
  { group: 'Ajustes', reasons: ['06 Ajuste início de produção', '16 Ajuste de processo', '20 Fechador de parison', '31 Ajuste molde / ferramenta', '37 Ajuste após manutenção'] },
];
export const OTHER_STOP_REASONS = OTHER_STOP_GROUPS.flatMap((g) => g.reasons);
/**
 * The machine had nothing programmed in the hour (João, 01/12/2026: máquina 11 "sem programação" had been typed as 72
 * pieces of scrap). It is planned time off, like the meal: it leaves the planned time, it is not a loss nor scrap.
 */
export const NO_PROGRAM_REASON = 'Máquina sem programação';

export interface StopInput { source: StopSource; ref: string; label: string; start: number; end: number; /** OS/OA opened with the machine running: counts only when the leader ticks it */ optional?: boolean }
export interface StopInPeriod extends StopInput {
  /** minutes of this stop inside the period */
  minutes: number;
  /** of those, minutes already covered by an earlier stop (counted only once) */
  overlapMinutes: number;
}

export type CheckStatus = 'sem_padrao' | 'meta' | 'justificada' | 'divergencia';
export const CHECK_STATUS: Record<CheckStatus, { label: string; tone: 'gray' | 'green' | 'blue' | 'red' }> = {
  sem_padrao: { label: 'Sem ciclo padrão', tone: 'gray' },
  meta: { label: 'Meta atingida', tone: 'green' },
  justificada: { label: 'Diferença justificada', tone: 'blue' },
  divergencia: { label: 'Tempo não justificado', tone: 'red' },
};
export const UNJUSTIFIED_MESSAGE = 'PRODUÇÃO COM TEMPO NÃO JUSTIFICADO — NECESSÁRIA IDENTIFICAÇÃO DO MOTIVO.';

export interface CheckInput {
  start: number; end: number; quantity: number;
  cycleSeconds: number | null; cavities: number | null;
  stops: StopInput[];
  toleranceMin?: number;
  /** meal break inside the period, told by the leader (the time is not standard: it depends on who covers) */
  breakMin?: number;
  /** stop told by the leader with no OS/OA/setup behind it (minutes inside the period, with its reason) */
  otherStop?: { minutes: number; reason: string; ref: string } | null;
}
export interface CheckResult {
  status: CheckStatus;
  periodMin: number;
  breakMin: number;
  /** period minus the meal break: the time the machine was supposed to produce */
  plannedMin: number;
  /** pieces per hour at the standard cycle */
  ratePerHour: number | null;
  expected: number | null;
  quantity: number;
  lossPieces: number | null;
  lossMin: number | null;
  /** registered stop time inside the period, overlaps counted once */
  stopMin: number;
  justifiedMin: number | null;
  unjustifiedMin: number | null;
  unjustifiedPieces: number | null;
  /** produced more than the standard allows: cycle, cavities or period may be wrong */
  aboveStandard: boolean;
  /** registered stops are longer than the loss: the machine produced while a stop was open */
  stopsExceedLoss: boolean;
  stops: StopInPeriod[];
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/** stops clipped to the period, sorted by start; each one tells how much of it was already covered by earlier ones */
export function clipStops(stops: StopInput[], start: number, end: number): { stops: StopInPeriod[]; totalMin: number } {
  const inside = stops
    .map((s) => ({ ...s, a: Math.max(s.start, start), b: Math.min(s.end, end) }))
    .filter((s) => s.b > s.a)
    .sort((x, y) => x.a - y.a || y.b - x.b);
  let coveredTo = start;
  let total = 0;
  const out: StopInPeriod[] = inside.map((s) => {
    const fresh = Math.max(0, s.b - Math.max(s.a, coveredTo));
    total += fresh;
    coveredTo = Math.max(coveredTo, s.b);
    const minutes = (s.b - s.a) / 60000;
    return { source: s.source, ref: s.ref, label: s.label, start: s.start, end: s.end, minutes: round1(minutes), overlapMinutes: round1(minutes - fresh / 60000) };
  });
  return { stops: out, totalMin: total / 60000 };
}

export function checkProduction(i: CheckInput): CheckResult {
  const tol = i.toleranceMin ?? PRODUCTION_TOLERANCE_MIN;
  const periodMin = Math.max(0, (i.end - i.start) / 60000);
  const clipped = clipStops(i.stops, i.start, i.end);
  const stops = clipped.stops;
  let totalMin = clipped.totalMin;
  // "sem programação" is planned time off (like the meal), not a stop that explains a loss
  const noProgram = i.otherStop && i.otherStop.reason === NO_PROGRAM_REASON ? Math.max(0, i.otherStop.minutes) : 0;
  const breakMin = Math.min(periodMin, Math.max(0, i.breakMin ?? 0) + noProgram);
  // the told stop adds to the registered ones, never beyond the time the machine should have run
  if (i.otherStop && i.otherStop.minutes > 0 && !noProgram) {
    const add = Math.max(0, Math.min(i.otherStop.minutes, periodMin - breakMin - totalMin));
    totalMin += add;
    stops.push({ source: 'outro', ref: i.otherStop.ref, label: i.otherStop.reason, start: i.end, end: i.end, minutes: round1(add), overlapMinutes: 0 });
  }
  const stopMin = round1(totalMin);
  const plannedMin = periodMin - breakMin;
  const base = { periodMin: round1(periodMin), breakMin: round1(breakMin), plannedMin: round1(plannedMin), quantity: i.quantity, stopMin, stops };
  if (!i.cycleSeconds || i.cycleSeconds <= 0) {
    return {
      ...base, status: 'sem_padrao', ratePerHour: null, expected: null, lossPieces: null, lossMin: null,
      justifiedMin: null, unjustifiedMin: null, unjustifiedPieces: null, aboveStandard: false, stopsExceedLoss: false,
    };
  }
  const perMin = (60 / i.cycleSeconds) * (i.cavities || 1);
  const expectedExact = plannedMin * perMin;
  const lossPieces = Math.max(0, expectedExact - i.quantity);
  const lossMin = lossPieces / perMin;
  const justifiedMin = Math.min(lossMin, totalMin);
  const unjustifiedMin = lossMin - justifiedMin;
  const status: CheckStatus = lossMin <= tol ? 'meta' : unjustifiedMin <= tol ? 'justificada' : 'divergencia';
  return {
    ...base,
    status,
    ratePerHour: round1(perMin * 60),
    expected: Math.floor(expectedExact + 1e-9),
    lossPieces: Math.round(lossPieces),
    lossMin: round1(lossMin),
    justifiedMin: round1(justifiedMin),
    unjustifiedMin: round1(unjustifiedMin),
    unjustifiedPieces: Math.round(unjustifiedMin * perMin),
    aboveStandard: i.quantity > expectedExact + tol * perMin,
    stopsExceedLoss: totalMin > lossMin + tol,
  };
}

/* ------------------------------------------------------------------ refugo e OEE (João, 27/11/2026) */

/**
 * Pieces missing with no registered stop: the leader says whether they were scrap (bad pieces, how many and why) or
 * pieces not made (rhythm: no operator, no packaging…). Scrap is the Quality of the OEE; rhythm is its Performance.
 */
export type GapKind = 'refugo' | 'ritmo';
/** OEE target of the plant (João, 27/11/2026) */
export const OEE_TARGET = 0.85;
/** the plant's scrap codes (Consulta Coletor Injet + Alerta Manual, sent by João 27/11/2026) */
export const SCRAP_REASONS = [
  '01 Contaminação', '02 Excesso de material interno', '03 Dimensões fora do especificado', '04 Deformação de peças',
  '05 Corte de faca pelo operador', '06 Danificadas pelo trim die', '07 Contração excessiva', '08 Parison grudando na peça',
  '09 Riscos externos excessivos', '10 Apresentando colapso', '11 Excesso de rebarba/bocal', '12 Peso fora do especificado',
  '13 Problemas com molde', '14 Datadores ilegíveis', '15 Falha no sopro/murcha/peça', '16 Abrindo na linha de fechamento',
  '17 Rachadura externa no bocal menor', '18 Marcas pelo dispositivo/acabamento', '19 Corte irregular', '20 Danificado pelo dispositivo',
  '21 Falha na região da solda', '22 Reprovado na estanqueidade', '23 Furo/estampo fora de posição', '24 Rebarbas excessivas nos estampos',
  '25 Problemas com componentes', '26 Teste de qualidade', '27 Ajuste de processo/manutenção', '28 Aguardando operação posterior', '29 Ajuste de saldo',
];
export const RHYTHM_REASONS = ['Falta de M.O', 'Falta de embalagem', 'Falta de componente', 'Microparadas', 'Ciclo acima do padrão', 'Refeição'];

export type LossKey = StopSource | 'refugo' | 'ritmo' | 'pendente' | 'nao_lancado';
export const LOSS_LABEL: Record<LossKey, string> = {
  manutencao: 'Parada: manutenção', ajuste: 'Parada: ajuste de processo', setup: 'Parada: setup', outro: 'Parada informada pelo líder (código)',
  refugo: 'Refugo', ritmo: 'Perda de ritmo', pendente: 'Refugo sem motivo informado', nao_lancado: 'Hora planejada não lançada',
};
/**
 * João, 04/12/2026: an hour of a planned machine (or assembly) that no leader launched counts in the OEE as planned
 * time with nothing made. Counted from this moment on, so the days before the new launch screen are not punished.
 * Moved to 05/12 06:00 (João, 04/12/2026 15h): the montagens came into the plan in the middle of 04/12 and the T1 of
 * that day must stay as it was measured before.
 */
export const MISSING_HOURS_FROM = '2026-12-05T06:00:00-03:00';

/** one report split into the OEE times, all in minutes of the standard cycle (`scrapMin` + `pendingMin` = all the scrap) */
export interface OeeParts {
  plannedMin: number;
  /** stop minutes by source, overlaps counted once */
  stop: Record<StopSource, number>;
  runMin: number;
  /** minutes the good pieces and the scrap take at the standard cycle */
  goodMin: number; scrapMin: number;
  /** running but slower than the standard; `pendingMin` is scrap still without its defect */
  rhythmMin: number; pendingMin: number;
  good: number; scrap: number;
}

/**
 * OEE = Disponibilidade × Performance × Qualidade, from one checked report:
 * - Disponibilidade: (planned − registered stops) / planned;
 * - Performance: (good + scrap) at the standard cycle / running time;
 * - Qualidade: good / (good + scrap).
 * So the OEE is the good pieces at the standard cycle over the planned time. A report with no standard cycle is left out.
 */
export function oeeParts(c: CheckResult, gap: { kind: GapKind | null; scrap: number | null; reason: string | null }): OeeParts | null {
  if (!c.ratePerHour || c.plannedMin <= 0) return null;
  const perMin = c.ratePerHour / 60;
  const planned = c.plannedMin;
  const good = c.quantity;
  // time with no stop and no answer yet is scrap too (João, 27/11/2026): its pieces wait for the defect
  const pending = c.status === 'divergencia' && !gap.reason && gap.kind == null ? Math.max(0, c.unjustifiedPieces ?? 0) : 0;
  const scrap = (gap.kind === 'refugo' ? Math.max(0, gap.scrap ?? 0) : 0) + pending;
  // more pieces than the standard allows (wrong cycle or count): capped at the planned time, never above 100%
  const goodMin = Math.min(planned, good / perMin), scrapMin = Math.min(planned - goodMin, scrap / perMin);
  const stop: Record<StopSource, number> = { manutencao: 0, ajuste: 0, setup: 0, outro: 0 };
  for (const s of c.stops) stop[s.source] += Math.max(0, s.minutes - s.overlapMinutes);
  let stopTotal = Math.min(planned, c.stopMin);
  // made more pieces than the running time allows: part of the "stop" was running (an OS open with production going on)
  const room = planned - (goodMin + scrapMin);
  if (stopTotal > room) stopTotal = Math.max(0, room);
  const raw = stop.manutencao + stop.ajuste + stop.setup + stop.outro;
  if (raw > 0) for (const k of Object.keys(stop) as StopSource[]) stop[k] = (stop[k] / raw) * stopTotal;
  const runMin = planned - stopTotal;
  const rhythmMin = Math.max(0, runMin - goodMin - scrapMin);
  const pendingMin = Math.min(scrapMin, pending / perMin);
  return { plannedMin: planned, stop, runMin, goodMin, scrapMin: scrapMin - pendingMin, rhythmMin, pendingMin, good, scrap };
}

export interface OeeSum { missingMin: number; plannedMin: number; runMin: number; goodMin: number; scrapMin: number; good: number; scrap: number; stop: Record<StopSource, number>; rhythmMin: number; pendingMin: number; entries: number }
export const emptyOee = (): OeeSum => ({ missingMin: 0, plannedMin: 0, runMin: 0, goodMin: 0, scrapMin: 0, good: 0, scrap: 0, stop: { manutencao: 0, ajuste: 0, setup: 0, outro: 0 }, rhythmMin: 0, pendingMin: 0, entries: 0 });
export function addOee(t: OeeSum, p: OeeParts) {
  t.plannedMin += p.plannedMin; t.runMin += p.runMin; t.goodMin += p.goodMin; t.scrapMin += p.scrapMin;
  t.good += p.good; t.scrap += p.scrap; t.rhythmMin += p.rhythmMin; t.pendingMin += p.pendingMin; t.entries++;
  for (const k of Object.keys(p.stop) as StopSource[]) t.stop[k] += p.stop[k];
  return t;
}
/** the four indicators of a sum, 0–1 (null when there is no planned time) */
export function oeeOf(t: OeeSum) {
  if (t.plannedMin <= 0) return { oee: null, availability: null, performance: null, quality: null };
  const made = t.goodMin + t.scrapMin + t.pendingMin;
  return {
    availability: t.runMin / t.plannedMin,
    performance: t.runMin > 0 ? Math.min(1, made / t.runMin) : null,
    quality: made > 0 ? t.goodMin / made : null,
    oee: t.goodMin / t.plannedMin,
  };
}

/** a machine of the shift with the operators (MOD) the plan asks for it */
export interface StaffLine { machine: string; operators: number; seq: number | null; critical: boolean }

/**
 * Mão de obra do turno (João, 02/12/2026): the leader tells one number, the operators he has; the machines are covered
 * in the PCP's order (crítico first, then priority #1, #2…, then the rest) until the operators run out. What is left
 * is where the PCP decides to move people or to stop. Without a number told, nothing is marked as uncovered.
 */
export function staffCoverage(lines: StaffLine[], headcount: number | null) {
  const order = [...lines].sort((a, b) => Number(b.critical) - Number(a.critical) || (a.seq ?? 999) - (b.seq ?? 999)
    || a.machine.localeCompare(b.machine, 'pt-BR', { numeric: true }));
  const needed = order.reduce((s, l) => s + l.operators, 0);
  let left = headcount ?? Infinity;
  const machines = order.map((l) => {
    const covered = l.operators <= left + 1e-9;
    // a machine that does not fit is skipped: the people left still go to the next ones that fit
    if (covered) left -= l.operators;
    return { ...l, covered };
  });
  return {
    needed: Math.round(needed * 10) / 10,
    headcount,
    missing: headcount == null ? null : Math.max(0, Math.round((needed - headcount) * 10) / 10),
    spare: headcount == null ? null : Math.max(0, Math.round((headcount - needed) * 10) / 10),
    machines,
  };
}

/* ------------------------------------------------------------------ novo apontamento (João, 03/12/2026) */

/** stop codes of the new launch screen; `oee: false` = planned time off (out of the OEE), like the meal */
export const LAUNCH_STOP_CODES = [
  { code: 2, name: 'Refeição', oee: false },
  { code: 3, name: 'Falta de energia', oee: false },
  { code: 4, name: 'Falta de embalagem', oee: true },
  { code: 5, name: 'Falta de componente', oee: true },
  { code: 6, name: 'Ajuste início de produção', oee: true },
  { code: 7, name: 'Try out', oee: false },
  { code: 8, name: 'Falta de mão de obra', oee: true },
  { code: 9, name: 'Falta de matéria-prima', oee: true },
  // no minutes (João, 04/12/2026): what is missing in the hour becomes performance loss ("perda de ritmo")
  { code: 10, name: 'Máquina não atinge o ciclo', oee: true, auto: 'ritmo' },
  // the machine waited after (or without) an order: João's leaders asked for them back, 04/12/2026
  { code: 12, name: 'Aguardando processo', oee: true },
  { code: 13, name: 'Aguardando manutenção', oee: true },
  // João, 04/12/2026: spare parts (PA) often run with worn tooling; what is missing leaves the planned time, not the OEE
  { code: 11, name: 'Itens PA (reposição)', oee: false, auto: 'fora' },
] as const;
export const PA_CODE = 11;

/**
 * Double-head machines (João, 04/12/2026): 17A/17B, 18A/18B, 19A/19B and 21A/21B are the two heads of one machine.
 * An OS/OA with the machine stopped stops both heads; an OS on a dispositivo or trim die stops only the head it was
 * opened on.
 */
export const DOUBLE_HEADS = ['17', '18', '19', '21'];
export function twinHead(key: string): string | null {
  const m = /^(\d+)([AB])$/.exec(key.trim().toUpperCase().replace(/\s+/g, ''));
  return m && DOUBLE_HEADS.includes(m[1]) ? `${m[1]}${m[2] === 'A' ? 'B' : 'A'}` : null;
}
/**
 * Lines whose PNs are launched one by one (João, 08/12/2026: "os wip honda pode separar todos"): each planned PN becomes
 * its own montagem "WIP/HONDA <PN>"; an OS/OA opened on the line itself ("WIP/HONDA") counts for all of them.
 */
export const SPLIT_LINES = ['WIP/HONDA'];
const splitKey = (s: string) => s.trim().toUpperCase().replace(/\s+/g, '');
export function splitLineOf(line: string): string | null {
  return SPLIT_LINES.find((l) => splitKey(l) === splitKey(line)) ?? null;
}
/** the split line a montagem belongs to ("WIP/HONDA 10001076208M" → "WIP/HONDA"), as a machine key */
export function parentLineKey(key: string): string | null {
  const k = splitKey(key);
  const l = SPLIT_LINES.map(splitKey).find((x) => k.startsWith(x) && k.length > x.length);
  return l ?? null;
}
/** a leader's complement of an order's time inside one hour (the order closed earlier than the machine came back) */
/**
 * Where the leader's complement of an order sits in the hour (João, 04/12/2026: OA closed at 08:56, the leader adds
 * 13 min and the hour must count all of them): in free minutes of the hour [a, b), first right after the order closed,
 * then going back from there, never on top of another stop of the hour. Returns the pieces as [start, end] in ms.
 */
export function placeComplement(busy: { start: number; end: number }[], a: number, b: number, from: number, minutes: number): [number, number][] {
  // exact free gaps of the hour, to the second (João, 11/12/2026: OA 11:28:41–11:36:26 + 52 min still left 1 piece
  // missing, because whole-minute slots from 11:36:26 lost the seconds at both ends of every gap)
  const cut = busy.map((x) => [Math.max(a, x.start), Math.min(b, x.end)] as [number, number]).filter(([x, y]) => y > x).sort((p, q) => p[0] - q[0]);
  const gaps: [number, number][] = [];
  let t = a;
  for (const [x, y] of cut) { if (x > t) gaps.push([t, x]); t = Math.max(t, y); }
  if (b > t) gaps.push([t, b]);
  let left = Math.max(0, minutes) * 60_000;
  const at = Math.min(Math.max(from, a), b);
  const out: [number, number][] = [];
  // first forward from where the order closed, then going back from there
  for (const [x, y] of gaps) {
    if (left <= 0) break;
    const s0 = Math.max(x, at);
    if (y <= s0) continue;
    const e0 = Math.min(y, s0 + left);
    out.push([s0, e0]); left -= e0 - s0;
  }
  for (const [x, y] of [...gaps].reverse()) {
    if (left <= 0) break;
    const e0 = Math.min(y, at);
    if (e0 <= x) continue;
    const s0 = Math.max(x, e0 - left);
    out.push([s0, e0]); left -= e0 - s0;
  }
  out.sort((p, q) => p[0] - q[0]);
  const merged: [number, number][] = [];
  for (const [x, y] of out) {
    const last = merged[merged.length - 1];
    if (last && last[1] >= x) last[1] = Math.max(last[1], y); else merged.push([x, y]);
  }
  return merged;
}
/** a PN without its revision letter (10001050001B → 10001050001), for numeric PNs */
export const pnBase = (x: string) => x.trim().toUpperCase().replace(/^(\d{8,})[A-Z]{1,2}$/, '$1');
const editDistance = (x: string, y: string) => {
  const d = Array.from({ length: x.length + 1 }, (_, i) => [i, ...Array(y.length).fill(0)]);
  for (let j = 1; j <= y.length; j++) d[0][j] = j;
  for (let i = 1; i <= x.length; i++) for (let j = 1; j <= y.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
  return d[x.length][y.length];
};
/** is this PN one of the machine's carga máquina (revision letter optional)? returns the carga's spelling */
export function cargaMatch(pn: string, carga: string[]) {
  const P = pn.trim().toUpperCase();
  return carga.find((x) => x.toUpperCase() === P) ?? carga.find((x) => pnBase(x) === pnBase(P)) ?? null;
}
/**
 * The carga máquina PNs closest to one typed wrong (João, 07/12/2026: 10001031804 for 10001031807; 10001039908 for
 * 8102039908), best first: few typed digits apart, or the same last six digits.
 */
export function nearestPns(pn: string, carga: string[], max = 4) {
  const P = pnBase(pn);
  if (P.length < 4) return [];
  return carga.map((x) => {
    const X = pnBase(x);
    const d = editDistance(P, X);
    const tail = P.length >= 6 && X.slice(-6) === P.slice(-6);
    return { x, score: tail ? Math.min(d, 1.5) : d };
  }).filter((r) => r.score <= Math.max(3, Math.ceil(P.length / 4))).sort((a, b) => a.score - b.score).slice(0, max).map((r) => r.x);
}
/** the one carga PN a wrong PN surely means: a single candidate at most 2 digits away or with the same last six digits */
export function surePn(pn: string, carga: string[]) {
  if (cargaMatch(pn, carga)) return cargaMatch(pn, carga);
  const P = pnBase(pn);
  const close = carga.filter((x) => { const X = pnBase(x); return editDistance(P, X) <= 2 || (P.length >= 6 && X.slice(-6) === P.slice(-6)); });
  return close.length === 1 ? close[0] : null;
}
export const COMPLEMENT_SUFFIX = '#lider';
export const SLOW_CYCLE_CODE = 10;
export const SLOW_CYCLE_REASON = '10 Máquina não atinge o ciclo';
/** scrap letters: list 1 for the blow-moulding machines, list 2 for the assembly lines */
export const DEFECTS_SOPRO: [string, string][] = [['A', 'Contaminação'], ['B', 'Excesso de material interno'], ['C', 'Dimensões fora do especificado'], ['D', 'Deformação de peças / travas / orelhas'], ['E', 'Corte de faca pelo operador'], ['F', 'Danificadas pelo trim die'], ['G', 'Contração excessiva'], ['H', 'Parison grudando na peça'], ['I', 'Riscos externos excessivos'], ['J', 'Apresentando colapso'], ['K', 'Excesso de rebarbas / bocal'], ['L', 'Schimidt gap / Konegen gap / oil canning'], ['M', 'Peso fora do especificado'], ['N', 'Defeitos na área de transição'], ['O', 'Problemas com o molde'], ['P', 'Datadores ilegíveis'], ['Q', 'Falha no sopro / murcha'], ['R', 'Abrindo na linha de fechamento'], ['S', 'Rachadura externa no bocal menor']];
export const DEFECTS_MONTAGEM: [string, string][] = [['A', 'Contaminação / furo'], ['B', 'Marcas de dispositivo / acabamento'], ['C', 'Corte irregular'], ['D', 'Danificado no dispositivo'], ['E', 'Falha de solda'], ['F', 'Estanqueidade'], ['G', 'Corte de faca'], ['H', 'Furos / estampo fora'], ['I', 'Rebarbas dos estampos'], ['J', 'Abrindo linha após corte'], ['K', 'Componente'], ['L', 'Teste de qualidade'], ['M', 'Ajuste de processo / manutenção']];
