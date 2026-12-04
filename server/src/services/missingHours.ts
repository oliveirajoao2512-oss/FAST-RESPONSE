import { DateTime } from 'luxon';
import { machineKey, MISSING_HOURS_FROM } from '../../../shared/production.js';
import { OFF_SHIFT, shiftOf, type Shift } from '../../../shared/shifts.js';
import { q } from '../db.js';
import { planMachineKey } from './productionPlanImport.js';

/**
 * Hours a planned machine or assembly line was not launched (João, 04/12/2026: "se algum turno não lançar um horário,
 * faça afetar o OEE"). A unit is planned in a shift when the date's last plan has a line for it in that shift with a
 * quantity; every finished hour of that shift without any launch of the unit is missing. Only from MISSING_HOURS_FROM.
 */
export interface MissingHour { machine: string; start: string; shift: string }

function shiftAt(start: DateTime, shifts: Shift[], zone: string) {
  const name = shiftOf(start.toJSDate(), shifts, zone);
  if (!name || name === OFF_SHIFT) return null;
  const index = shifts.findIndex((s) => s.name === name) + 1;
  const sh = shifts[index - 1];
  const local = start.setZone(zone);
  const st = local.weekday === 6 && sh.saturday ? sh.saturday.start : sh.start;
  const date = local.toFormat('HH:mm') < st ? local.minus({ days: 1 }) : local;
  return { name, index, date: date.toISODate()! };
}

export async function missingHours(o: {
  from: DateTime; to: DateTime; zone: string; shifts: Shift[]; units: string[];
  machine?: string | null; shift?: string | null; pn?: string | null; now?: DateTime;
}): Promise<MissingHour[]> {
  const now = (o.now ?? DateTime.now()).setZone(o.zone);
  const first = DateTime.max(o.from, DateTime.fromISO(MISSING_HOURS_FROM)).setZone(o.zone).startOf('hour');
  // only hours that already ended
  const last = DateTime.min(o.to.setZone(o.zone).endOf('hour'), now.startOf('hour'));
  if (last <= first) return [];

  const plans = await q<{ id: number; date: string }>(
    `SELECT DISTINCT ON (plan_date) id, to_char(plan_date, 'YYYY-MM-DD') AS date
       FROM production_plans WHERE plan_date BETWEEN $1::date AND $2::date ORDER BY plan_date, uploaded_at DESC`,
    [first.minus({ days: 1 }).toISODate(), last.toISODate()]);
  if (!plans.length) return [];
  const items = await q<{ plan_id: number; machine: string; pn: string; shifts: number[]; qty: (number | null)[] | null }>(
    `SELECT plan_id, machine, pn, shifts, planned_qty::float8[] AS qty FROM production_plan_items WHERE plan_id = ANY($1::int[])`,
    [plans.map((p) => p.id)]);
  const codes = new Map(o.units.map((c) => [planMachineKey(c), c]));
  const planned = new Map<string, Set<string>>(); // `${date}|${shift}` → unit codes
  const dateOf = new Map(plans.map((p) => [p.id, p.date]));
  for (const it of items) {
    const code = codes.get(planMachineKey(it.machine));
    if (!code) continue;
    if (o.machine && machineKey(code) !== machineKey(o.machine)) continue;
    if (o.pn && !it.pn.toUpperCase().includes(o.pn.toUpperCase())) continue;
    for (const t of it.shifts ?? []) {
      const qty = it.qty?.[t - 1];
      if (qty != null && qty <= 0) continue;
      const k = `${dateOf.get(it.plan_id)}|${t}`;
      (planned.get(k) ?? planned.set(k, new Set()).get(k)!).add(code);
    }
  }
  if (!planned.size) return [];

  const launched = new Set((await q<{ k: string }>(
    `SELECT DISTINCT upper(replace(machine, ' ', '')) || '|' || (extract(epoch FROM date_trunc('hour', period_start)) * 1000)::bigint AS k
       FROM production_entries WHERE period_start >= $1 AND period_start < $2`,
    [first.toJSDate(), last.toJSDate()])).map((r) => r.k));

  const out: MissingHour[] = [];
  for (let h = first; h < last; h = h.plus({ hours: 1 })) {
    const sh = shiftAt(h, o.shifts, o.zone);
    if (!sh || (o.shift && sh.name !== o.shift)) continue;
    for (const code of planned.get(`${sh.date}|${sh.index}`) ?? []) {
      if (!launched.has(`${machineKey(code)}|${h.toMillis()}`)) out.push({ machine: code, start: h.toUTC().toISO()!, shift: sh.name });
    }
  }
  return out;
}
