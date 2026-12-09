import fs from 'node:fs';
import path from 'node:path';
import compress from '@fastify/compress';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyError } from 'fastify';
import type { Role } from '../../shared/constants.js';
import { loadSessionUser } from './auth.js';
import { env } from './env.js';
import { AppError } from './errors.js';
import { adminRoutes } from './routes/admin.js';
import { analyticsRoutes } from './routes/analytics.js';
import { authRoutes } from './routes/auth.js';
import { issueRoutes } from './routes/issues.js';
import { metaRoutes } from './routes/meta.js';
import { qualityRoutes } from './routes/quality.js';
import { qualityActionRoutes } from './routes/qualityActions.js';
import { pushRoutes } from './routes/push.js';
import { statusBoardRoutes } from './routes/statusBoard.js';
import { productionRoutes } from './routes/production.js';
import { productionPanelRoutes } from './routes/productionPanel.js';
import { pcpRoutes } from './routes/pcp.js';
import { fichaRoutes } from './routes/fichas.js';
import { setupRoutes } from './routes/setup.js';
import { productionRoundRoutes } from './routes/productionRound.js';
import { productionStaffRoutes } from './routes/productionStaff.js';
import { productionLaunchRoutes, productionTestRoutes } from './routes/productionTest.js';
import { workOrderRoutes } from './routes/workOrders.js';

/**
 * API routes each order profile may call. Maintainers work on the maintenance orders and process technicians on the
 * adjustment orders; since 19/11/2026 each one may also open (and follow) an order of the other module, as any user can,
 * without working on it (the order routes check who works on each domain).
 */
const ORDER_ONLY: Partial<Record<Role, { routes: RegExp; message: string }>> = {
  manutentor: {
    routes: /^\/api\/(auth\/|os(\/|\?|$)|oa(\/|\?|$)|events(\?|$)|notifications(\/|\?|$)|push\/|health(\?|$))/,
    message: 'Seu acesso é somente às Ordens de Manutenção e de Ajuste.',
  },
  tecnico_processo: {
    routes: /^\/api\/(auth\/|oa(\/|\?|$)|os(\/|\?|$)|fichas(\/|\?|$)|events(\?|$)|notifications(\/|\?|$)|push\/|health(\?|$))/,
    message: 'Seu acesso é somente às Ordens de Ajuste e de Manutenção.',
  },
  // the setup team: the Setup board, the ficha técnica of the change just done (read only), and opening (and following)
  // maintenance and adjustment orders
  setupista: {
    routes: /^\/api\/(auth\/|setup(\/|\?|$)|fichas\/(para-setup|\d+|models\/versions\/\d+\/(layout|media\/))|os(\/|\?|$)|oa(\/|\?|$)|events(\?|$)|notifications(\/|\?|$)|push\/|health(\?|$))/,
    message: 'Seu acesso é somente ao Setup e à abertura de Ordens de Manutenção e de Ajuste.',
  },
};

/** Cookie set by the web app while an administrator previews another profile: "role" or "role:areaId". */
const PREVIEW_COOKIE = 'fr_view_as';
const PREVIEW = /^(gestor|lider|colaborador|manutentor|tecnico_processo|setupista)(?::(\d{1,6}))?$/;

export async function buildApp(opts: { logger?: boolean } = {}) {
  const app = Fastify({
    logger: opts.logger ?? false,
    trustProxy: true,
    bodyLimit: 1024 * 1024,
  });

  // gzip/brotli for API JSON and the web bundle: the host bills outbound bandwidth
  await app.register(compress, { global: true, threshold: 1024, encodings: ['br', 'gzip'] });
  await app.register(cookie);
  // global per-IP ceiling against abusive traffic (bandwidth is billed); specific routes keep their own stricter limits
  await app.register(rateLimit, env.globalRateLimit > 0
    ? { global: true, max: env.globalRateLimit, timeWindow: '1 minute', allowList: (req) => req.url === '/api/health',
        errorResponseBuilder: () => ({ statusCode: 429, erro: 'Muitas requisições em pouco tempo. Aguarde um minuto.', codigo: 'limite' }) }
    : { global: false });
  await app.register(multipart, { limits: { fileSize: env.maxUploadMb * 1024 * 1024, files: 10 } });

  app.decorateRequest('user', null);

  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/')) return;
    // CSRF: state-changing requests must carry a custom header, which browsers
    // never attach to cross-site requests without CORS (which is not enabled).
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.headers['x-requested-with'] !== 'fast-response') {
      return reply.code(403).send({ erro: 'Requisição recusada (cabeçalho de segurança ausente).', codigo: 'csrf' });
    }
    req.user = await loadSessionUser(req);
    // "Visualizar como": an administrator sees the system with another profile's permissions, read-only.
    const view = req.user?.role === 'admin' ? PREVIEW.exec(req.cookies[PREVIEW_COOKIE] ?? '') : null;
    if (req.user && view) {
      req.user = { ...req.user, role: view[1] as Role, areaId: view[2] ? Number(view[2]) : null, preview: true };
      if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !req.url.startsWith('/api/auth/')) {
        return reply.code(403).send({ erro: 'Modo de visualização: somente leitura. Saia da visualização para fazer alterações.', codigo: 'visualizacao' });
      }
    }
    // Maintainers and process technicians only use their order module: everything else is refused here, not just hidden.
    const only = req.user ? ORDER_ONLY[req.user.role] : undefined;
    if (only && !only.routes.test(req.url)) {
      return reply.code(403).send({ erro: only.message, codigo: 'sem_permissao' });
    }
  });

  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'same-origin');
    return payload;
  });

  app.setErrorHandler((err: FastifyError | AppError | Error, req, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.status).send({ erro: err.message, codigo: err.code, detalhes: err.details });
    }
    const fe = err as FastifyError & { code?: string };
    if (fe.statusCode === 429) return reply.code(429).send({ erro: 'Muitas tentativas. Aguarde alguns minutos.', codigo: 'limite' });
    if (fe.code === 'FST_REQ_FILE_TOO_LARGE') return reply.code(413).send({ erro: `Arquivo maior que ${env.maxUploadMb} MB.`, codigo: 'arquivo_grande' });
    if (fe.statusCode && fe.statusCode < 500) return reply.code(fe.statusCode).send({ erro: fe.message, codigo: 'requisicao_invalida' });
    // Postgres errors raised by our immutability triggers
    if ((err as any).code === 'P0001') return reply.code(422).send({ erro: err.message, codigo: 'regra_de_negocio' });
    if ((err as any).code === '23505') return reply.code(409).send({ erro: 'Registro duplicado.', codigo: 'duplicado' });
    req.log.error(err);
    return reply.code(500).send({ erro: 'Erro interno. A operação não foi concluída; tente novamente.', codigo: 'erro_interno' });
  });

  app.get('/api/health', async () => {
    const { pool } = await import('./db.js');
    await pool.query('SELECT 1');
    return { ok: true, time: new Date().toISOString() };
  });

  await app.register(authRoutes);
  await app.register(issueRoutes);
  await app.register(analyticsRoutes);
  await app.register(adminRoutes);
  await app.register(metaRoutes);
  await app.register(qualityRoutes);
  await app.register(qualityActionRoutes);
  await app.register(workOrderRoutes);
  await app.register(pushRoutes);
  await app.register(statusBoardRoutes);
  await app.register(productionRoutes);
  await app.register(productionRoundRoutes);
  await app.register(productionPanelRoutes);
  await app.register(productionStaffRoutes);
  await app.register(productionTestRoutes);
  await app.register(productionLaunchRoutes);
  await app.register(pcpRoutes);
  await app.register(setupRoutes);
  await app.register(fichaRoutes);

  app.all('/api/*', async (_req, reply) => reply.code(404).send({ erro: 'Rota não encontrada.', codigo: 'nao_encontrado' }));

  // Serve the built web app (single-page app) when available.
  if (fs.existsSync(path.join(env.webDist, 'index.html'))) {
    await app.register(fastifyStatic, {
      root: env.webDist, wildcard: false, index: false, maxAge: '1h',
      // hashed assets may be cached; the page, service worker and manifest must be revalidated after each deploy
      setHeaders: (res, file) => {
        if (/(index\.html|sw\.js|manifest\.webmanifest)$/.test(file)) res.header('Cache-Control', 'no-cache');
        // file names under assets/ carry a content hash, so they never change: cache for a year
        else if (/[\\/]assets[\\/]/.test(file)) res.header('Cache-Control', 'public, max-age=31536000, immutable');
      },
    });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/')) {
        reply.header('Cache-Control', 'no-cache');
        return reply.sendFile('index.html');
      }
      return reply.code(404).send({ erro: 'Rota não encontrada.' });
    });
    app.get('/*', (req, reply) => {
      const p = (req.params as any)['*'] as string;
      if (p && fs.existsSync(path.join(env.webDist, p)) && !p.includes('..')) return reply.sendFile(p);
      reply.header('Cache-Control', 'no-cache');
      return reply.sendFile('index.html');
    });
  }
  return app;
}
