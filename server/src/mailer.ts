import nodemailer from 'nodemailer';
import { env } from './env.js';

let transport: ReturnType<typeof nodemailer.createTransport> | null = null;

/** Brevo (HTTPS) when its key and sender are set, else SMTP; Render's free plan blocks the SMTP ports */
export function emailProvider(): 'brevo' | 'smtp' | null {
  if (env.brevo.apiKey && env.brevo.from) return 'brevo';
  if (env.smtp.host) return 'smtp';
  return null;
}

export function emailEnabled() {
  return emailProvider() !== null;
}

export async function sendEmail(to: string, subject: string, text: string) {
  const provider = emailProvider();
  if (!provider) throw new Error('E-mail não configurado');
  if (provider === 'brevo') {
    const res = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': env.brevo.apiKey, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ sender: { email: env.brevo.from, name: env.brevo.fromName }, to: [{ email: to }], subject, textContent: text }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`Brevo ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return;
  }
  transport ??= nodemailer.createTransport({
    host: env.smtp.host,
    port: env.smtp.port,
    secure: env.smtp.secure,
    auth: env.smtp.user ? { user: env.smtp.user, pass: env.smtp.pass } : undefined,
  });
  await transport.sendMail({ from: env.smtp.from, to, subject, text });
}
