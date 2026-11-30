import type { Server, Socket } from 'node:net';
import { DateTime } from 'luxon';
import { one, q } from './db.js';
import { env } from './env.js';
import { pushToUser } from './push.js';

/**
 * Counts the bytes the server sends (what the host bills as outbound bandwidth) and warns the
 * administrators by push when a day or a month goes past the alert levels. Totals are kept in
 * settings('bandwidth') so a restart does not reset them.
 */
interface State { day: string; dayBytes: number; month: string; monthBytes: number; alerts: string[] }

const MB = 1024 * 1024;
const zone = () => process.env.TZ || 'America/Sao_Paulo';
const today = () => DateTime.now().setZone(zone()).toISODate()!;
const thisMonth = () => today().slice(0, 7);

let state: State = { day: today(), dayBytes: 0, month: thisMonth(), monthBytes: 0, alerts: [] };
let pending = 0;
const seen = new Map<Socket, number>();

function take(sock: Socket) {
  const now = sock.bytesWritten;
  const before = seen.get(sock) ?? 0;
  if (now > before) pending += now - before;
  seen.set(sock, now);
}

function roll() {
  const d = today();
  if (state.day !== d) { state.day = d; state.dayBytes = 0; state.alerts = state.alerts.filter((a) => a.startsWith('m')); }
  const m = d.slice(0, 7);
  if (state.month !== m) { state.month = m; state.monthBytes = 0; state.alerts = state.alerts.filter((a) => a.startsWith('d')); }
}

export function bandwidthNow() {
  for (const s of seen.keys()) take(s);
  roll();
  return { day: state.day, dayMb: (state.dayBytes + pending) / MB, month: state.month, monthMb: (state.monthBytes + pending) / MB, alertDayMb: env.bandwidthAlertDayMb, alertMonthMb: env.bandwidthAlertMonthMb };
}

async function alert(key: string, title: string, body: string) {
  if (state.alerts.includes(key)) return;
  state.alerts.push(key);
  const admins = await q<{ id: string }>(`SELECT id FROM users WHERE role = 'admin' AND active`);
  for (const a of admins) await pushToUser(a.id, { title, body, url: '/', tag: 'banda', urgent: true }).catch(() => undefined);
}

async function flush() {
  for (const s of seen.keys()) take(s);
  roll();
  state.dayBytes += pending;
  state.monthBytes += pending;
  pending = 0;
  await q(`INSERT INTO settings (key, value) VALUES ('bandwidth', $1) ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = now()`, [JSON.stringify(state)]);
  const dayMb = state.dayBytes / MB, monthMb = state.monthBytes / MB;
  for (const k of [1, 3]) {
    if (dayMb >= env.bandwidthAlertDayMb * k) {
      await alert(`d${k}:${state.day}`, 'Consumo de banda alto hoje', `O app já enviou ${Math.round(dayMb)} MB hoje (aviso a partir de ${env.bandwidthAlertDayMb * k} MB). Pode ser acesso anormal.`);
    }
  }
  if (monthMb >= env.bandwidthAlertMonthMb) {
    await alert(`m:${state.month}`, 'Banda do mês perto do limite grátis', `O app já enviou ${(monthMb / 1024).toFixed(2)} GB este mês (o Render dá 5 GB grátis).`);
  }
}

let timer: NodeJS.Timeout | null = null;

export async function startBandwidthMeter(server: Server, log: { error: (o: unknown, m: string) => void }) {
  try {
    const row = await one<{ value: State }>(`SELECT value FROM settings WHERE key = 'bandwidth'`);
    if (row?.value?.day) state = { ...state, ...row.value, alerts: row.value.alerts ?? [] };
    roll();
  } catch (e) { log.error(e, 'falha ao ler o contador de banda'); }
  server.on('connection', (sock: Socket) => {
    seen.set(sock, 0);
    sock.on('close', () => { take(sock); seen.delete(sock); });
  });
  timer = setInterval(() => { flush().catch((e) => log.error(e, 'falha ao salvar o contador de banda')); }, 60_000);
  timer.unref();
}
