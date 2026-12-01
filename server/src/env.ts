import fs from 'node:fs';
import path from 'node:path';

// Loads .env from the working directory or the repository root; variables already set win.
for (const f of [path.resolve('.env'), path.resolve('../.env')]) {
  if (fs.existsSync(f)) {
    process.loadEnvFile(f);
    break;
  }
}

function num(name: string, def: number) {
  const v = process.env[name];
  return v ? Number(v) : def;
}

export const env = {
  nodeEnv: process.env.NODE_ENV ?? 'development',
  port: num('PORT', 3000),
  host: process.env.HOST ?? '0.0.0.0',
  // tolerate whitespace and quotes pasted into hosting dashboards
  databaseUrl: (process.env.DATABASE_URL ?? 'postgresql://fr:fr@localhost:5432/fastresponse').trim().replace(/^['"]|['"]$/g, ''),
  uploadDir: path.resolve(process.env.UPLOAD_DIR ?? './data/uploads'),
  maxUploadMb: num('MAX_UPLOAD_MB', 15),
  /** Login attempts per IP every 5 minutes. */
  loginRateLimit: num('LOGIN_RATE_LIMIT', 20),
  /** Requests per IP per minute on every route (the whole factory may share one public IP). 0 turns it off. */
  globalRateLimit: num('GLOBAL_RATE_LIMIT', process.env.NODE_ENV === 'test' ? 0 : 1200),
  /** Push to administrators when the server sends more than this per day / per month. */
  bandwidthAlertDayMb: num('BANDWIDTH_ALERT_DAY_MB', 300),
  bandwidthAlertMonthMb: num('BANDWIDTH_ALERT_MONTH_MB', 4096),
  sessionDays: num('SESSION_DAYS', 7),
  cookieSecure: process.env.COOKIE_SECURE === 'true',
  appUrl: process.env.APP_URL ?? 'http://localhost:3000',
  webDist: process.env.WEB_DIST ?? path.resolve(process.cwd(), '../web/dist'),
  jobsEnabled: process.env.JOBS_ENABLED !== 'false',
  jobIntervalSeconds: num('JOB_INTERVAL_SECONDS', 60),
  supabase: {
    url: process.env.SUPABASE_URL ?? '',
    secretKey: process.env.SUPABASE_SECRET_KEY ?? '',
    bucket: process.env.SUPABASE_BUCKET ?? 'anexos',
  },
  smtp: {
    host: process.env.SMTP_HOST ?? '',
    port: num('SMTP_PORT', 587),
    secure: process.env.SMTP_SECURE === 'true',
    user: process.env.SMTP_USER ?? '',
    pass: process.env.SMTP_PASS ?? '',
    from: process.env.SMTP_FROM ?? 'Fast Response <fastresponse@localhost>',
  },
  /** e-mail by HTTPS (Brevo): Render's free plan blocks the SMTP ports (João, 01/12/2026) */
  brevo: {
    apiKey: process.env.BREVO_API_KEY ?? '',
    from: process.env.EMAIL_FROM ?? '',
    fromName: process.env.EMAIL_FROM_NAME ?? 'Fast Response',
  },
};
