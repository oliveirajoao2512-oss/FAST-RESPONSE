import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG, EMAIL_NOTIFICATION_OPTIONS, mergeConfig } from '../../shared/config.js';
import { env } from '../src/env.js';
import { emailEnabled, emailProvider, sendEmail } from '../src/mailer.js';

describe('e-mail por Brevo (HTTPS)', () => {
  const saved = { ...env.brevo };
  afterEach(() => { Object.assign(env.brevo, saved); vi.unstubAllGlobals(); });

  it('desligado sem chave e remetente', () => {
    env.brevo.apiKey = ''; env.brevo.from = '';
    expect(emailProvider()).toBe(env.smtp.host ? 'smtp' : null);
  });

  it('envia pela API do Brevo com a chave e o remetente', async () => {
    env.brevo.apiKey = 'chave-teste'; env.brevo.from = 'avisos@exemplo.com';
    const fetchMock = vi.fn(async () => new Response('{}', { status: 201 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(emailEnabled()).toBe(true);
    await sendEmail('pessoa@exemplo.com', 'Assunto', 'Texto');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.brevo.com/v3/smtp/email');
    expect((init.headers as Record<string, string>)['api-key']).toBe('chave-teste');
    const body = JSON.parse(String(init.body));
    expect(body.sender.email).toBe('avisos@exemplo.com');
    expect(body.to).toEqual([{ email: 'pessoa@exemplo.com' }]);
    expect(body.textContent).toBe('Texto');
  });

  it('erro do Brevo vira falha (para tentar de novo)', async () => {
    env.brevo.apiKey = 'chave-teste'; env.brevo.from = 'avisos@exemplo.com';
    vi.stubGlobal('fetch', vi.fn(async () => new Response('sender not verified', { status: 400 })));
    await expect(sendEmail('pessoa@exemplo.com', 'A', 'B')).rejects.toThrow(/Brevo 400/);
  });

  it('por padrão só cobranças, escalonamento, atrasos e segurança crítica vão por e-mail', () => {
    expect([...DEFAULT_CONFIG.email.types].sort()).toEqual(['atrasada', 'escalonamento', 'os_cobranca', 'seguranca_critica']);
    expect(DEFAULT_CONFIG.email.types.every((t) => EMAIL_NOTIFICATION_OPTIONS.some((o) => o.type === t))).toBe(true);
    expect(mergeConfig({ email: { types: ['os_aberta'] } }).email.types).toEqual(['os_aberta']);
    expect(mergeConfig({}).email.types.length).toBe(4);
  });
});
