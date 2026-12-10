import type { Complexity, Priority, Role } from './constants.js';
import type { Shift } from './shifts.js';
import { OEE_MACHINES_DEFAULT } from './oeeGroups.js';

/** Company configuration, editable by administrators. Stored in the `settings` table. */
export interface AppConfig {
  timezone: string;
  /** Work shifts by start time; orders are counted in the shift they were opened. */
  shifts: Shift[];
  deadline: {
    /** Calendar days added to the opening day (D + days). */
    days: number;
    /** Local time (HH:mm) at which the due day ends. */
    time: string;
    /** When true, Saturdays, Sundays and holidays are skipped. */
    skipWeekends: boolean;
    /** Holidays as YYYY-MM-DD, skipped when skipWeekends is true. */
    holidays: string[];
    /** Critical safety issues get due = opened + N hours. */
    criticalSafetyHours: number;
    /** "Prazo próximo" warning window, in hours. */
    dueSoonHours: number;
  };
  /** PCP e Setup (30/11/2026): while not released only the administrator (and the Setup profile, on the board) uses them */
  pcp: {
    /** the plant manager and the gestor of Produção program; the líderes of Produção also run setups */
    released: boolean;
    /** Desempenho de setup in Indicadores for Processos and the Plant Manager (João, 01/12/2026: "por enquanto só pra mim") */
    setupDashboard?: boolean;
    /** people released one by one (João, 04/12/2026: the Logística leader): Planejamento diário and Carga máquina like the
     *  PCP, plus the Produção tab (plan, conferência, OEE; no launch) and the Produção dashboard in Indicadores */
    users: string[];
    /** people released one by one to launch production too (João, 04/12/2026: Leandro B, gestor de Processos) */
    launchers: string[];
    /** people released one by one to see the Indicadores of maintenance, adjustments and production (João, 08/12/2026: Jose Domingues) */
    indicators?: string[];
  };
  /** Ficha Técnica de Processo (João, 09/12/2026): only the administrator while it is being built */
  fichas: {
    /** process technicians, the Processos area and the plant manager fill the fichas */
    released: boolean;
    /** who is warned of every saved ficha, to upload it to the SGI (João and Dyego); empty = the administrators */
    notify: string[];
  };
  /** Produção (João, 10/12/2026): which machines make the "OEE Máquina"; every other line or montagem is "OEE Montagem" */
  production: {
    /** machine codes as registered (17, 18, 19, 21 also cover their heads A and B) */
    oeeMachines: string[];
  };
  workflow: {
    requireValidation: boolean;
    /** Whoever completed the issue may not validate it (unless true). */
    allowSelfValidation: boolean;
    /** Priorities for which closing evidence (attachment) is mandatory. */
    evidenceRequiredForPriorities: Priority[];
    /** Roles whose deadline changes need approval by a leader/manager. */
    deadlineChangeRequiresApprovalFor: Role[];
  };
  escalation: {
    notifyLeadersOnOverdue: boolean;
    /** Managers are notified once an issue has been overdue for N hours. */
    managerAfterOverdueHours: number;
    notifyManagersOnCriticalSafety: boolean;
  };
  /** Maintenance (OS) and adjustment (OA) orders: who is warned, and the reminders while nobody accepts. */
  orders: {
    /** Warn the team (technicians and leaders of the area) of every new order; orders with the machine stopped always warn. */
    notifyTeamOnEveryOpen: boolean;
    /** Machine stopped and nobody accepted: remind the team and the leaders after N minutes (0 = off). */
    stoppedRemindMinutes: number;
    /** Machine stopped and still nobody accepted: warn the gestores of the area and the plant managers after N minutes (0 = off). */
    stoppedManagerMinutes: number;
    /** Machine running and nobody accepted: remind the team and the leaders after N minutes (0 = off). */
    runningRemindMinutes: number;
    /** Machine running and still nobody accepted: warn the gestores and the plant managers after N minutes (0 = off). */
    runningManagerMinutes: number;
    /**
     * Escalation ladder for an order (OS/OA) whose machine is stopped, counted from the opening while the order is not
     * finished, accepted or not (João, 01/12/2026: 45 min, 1 h, 2 h). Each level warns its people plus the people of
     * the levels before it. Empty = off.
     */
    stoppedLadder: { minutes: number; userIds: string[] }[];
  };
  /** which notifications also go by e-mail (João, 01/12/2026: e-mail instead of WhatsApp for the escalation) */
  email: { types: string[] };
  complexity: {
    /** Number of mandatory steps from which the issue is "moderada". */
    moderateMinSteps: number;
    /** Number of mandatory steps from which the issue is "complexa". */
    complexMinSteps: number;
  };
  recurrence: {
    /** Window to auto-detect a recurrence (same asset + same category). */
    windowDays: number;
  };
  scoring: {
    base: Record<Complexity, number>;
    onTimeBonusPct: number;
    latePenaltyPct: number;
    reopenPenalty: number;
    recurrencePenalty: number;
    stepPoints: number;
    /** Self-opened simple issues closed faster than this earn no points. */
    quickSelfCloseMinutes: number;
    /** Simple issues beyond this count in a month earn no points. */
    maxSimplePerMonth: number;
    /** Minimum validated issues to be eligible for "campeão do mês". */
    minIssuesForChampion: number;
  };
}

export const DEFAULT_CONFIG: AppConfig = {
  timezone: 'America/Sao_Paulo',
  // plant calendar given by João on 27/11/2026: Monday to Friday in three shifts, a short Saturday, stopped from
  // Saturday 16:00 to Monday 06:00 (the 3rd shift works Monday to Friday nights)
  shifts: [
    { name: '1º turno', start: '06:00', days: [1, 2, 3, 4, 5], saturday: { start: '06:00', end: '11:00' } },
    { name: '2º turno', start: '14:00', days: [1, 2, 3, 4, 5], saturday: { start: '11:00', end: '16:00' } },
    { name: '3º turno', start: '22:00', days: [1, 2, 3, 4, 5] },
  ],
  deadline: {
    days: 1,
    time: '23:59',
    skipWeekends: false,
    holidays: [],
    criticalSafetyHours: 4,
    dueSoonHours: 4,
  },
  pcp: { released: false, setupDashboard: false, users: [], launchers: [], indicators: [] },
  fichas: { released: false, notify: [] },
  production: { oeeMachines: OEE_MACHINES_DEFAULT },
  workflow: {
    requireValidation: true,
    allowSelfValidation: false,
    evidenceRequiredForPriorities: ['critica'],
    deadlineChangeRequiresApprovalFor: ['colaborador'],
  },
  escalation: {
    notifyLeadersOnOverdue: true,
    managerAfterOverdueHours: 24,
    notifyManagersOnCriticalSafety: true,
  },
  orders: {
    notifyTeamOnEveryOpen: true,
    stoppedRemindMinutes: 10,
    stoppedManagerMinutes: 30,
    runningRemindMinutes: 60,
    runningManagerMinutes: 240,
    stoppedLadder: [],
  },
  email: { types: ['os_cobranca', 'escalonamento', 'seguranca_critica', 'atrasada'] },
  complexity: { moderateMinSteps: 2, complexMinSteps: 5 },
  recurrence: { windowDays: 90 },
  scoring: {
    base: { simples: 10, moderada: 20, complexa: 35 },
    onTimeBonusPct: 30,
    latePenaltyPct: 40,
    reopenPenalty: 15,
    recurrencePenalty: 10,
    stepPoints: 3,
    quickSelfCloseMinutes: 30,
    maxSimplePerMonth: 40,
    minIssuesForChampion: 3,
  },
};

/** the notifications that can also go by e-mail, as the administrator sees them in Configurações */
export const EMAIL_NOTIFICATION_OPTIONS: { type: string; label: string }[] = [
  { type: 'os_cobranca', label: 'Cobrança de OS/OA sem aceite (equipe, líderes, gestores e Plant Manager)' },
  { type: 'os_aberta', label: 'OS/OA nova aberta' },
  { type: 'escalonamento', label: 'Pendência atrasada escalonada para gestores' },
  { type: 'atrasada', label: 'Pendência atrasada' },
  { type: 'seguranca_critica', label: 'Segurança crítica' },
  { type: 'prazo_proximo', label: 'Prazo de pendência perto de vencer' },
  { type: 'atribuida', label: 'Pendência atribuída' },
  { type: 'validacao_solicitada', label: 'Validação solicitada' },
  { type: 'os_finalizada', label: 'OS/OA finalizada' },
];

/** Deep-merges a stored partial config over the defaults. */
export function mergeConfig(stored: unknown): AppConfig {
  const merge = (base: any, over: any): any => {
    if (Array.isArray(base)) return Array.isArray(over) ? over : base;
    if (base && typeof base === 'object') {
      const out: any = { ...base };
      if (over && typeof over === 'object' && !Array.isArray(over)) {
        for (const k of Object.keys(base)) if (k in over) out[k] = merge(base[k], over[k]);
      }
      return out;
    }
    return over === undefined || over === null || typeof over !== typeof base ? base : over;
  };
  return merge(DEFAULT_CONFIG, stored);
}
