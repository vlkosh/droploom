import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import {
  adSnippetBodySchema,
  adsTxtBodySchema,
  assertByteLimit,
  deleteArtifactBySlug,
  listArtifactsPayload,
  parseWith,
  publishFromBody,
} from './api.js';
import { isSlug, readAdSnippet, readAdsTxt, writeAdSnippet, writeAdsTxt } from './artifacts.js';
import type { ServerConfig } from './config.js';
import { isAppError } from './errors.js';
import { applyAdSnippet } from './html.js';
import { handleMcpRequest } from './mcp-http.js';
import { cacheControlFor, contentTypeFor, isHtmlFile, resolveArtifactFile } from './static.js';

export type BuildServerOptions = {
  readonly logger?: boolean;
};

const safeTokenEquals = (provided: string, expected: string): boolean => {
  const left = createHash('sha256').update(provided).digest();
  const right = createHash('sha256').update(expected).digest();
  return timingSafeEqual(left, right);
};

const extractBearerToken = (header: string | undefined): string | null => {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header.trim());
  const token = match?.[1];
  return token ?? null;
};

const isAuthorized = (header: string | undefined, expected: string): boolean => {
  const provided = extractBearerToken(header);
  return provided !== null && safeTokenEquals(provided, expected);
};

const sendNotFound = (reply: FastifyReply, message = 'Not found'): FastifyReply =>
  reply.code(404).type('text/plain; charset=utf-8').send(message);

const methodNotAllowed = (reply: FastifyReply): FastifyReply =>
  reply
    .code(405)
    .header('allow', 'POST')
    .send({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method Not Allowed: this stateless MCP endpoint only accepts POST' },
      id: null,
    });

const unauthorized = (reply: FastifyReply): FastifyReply =>
  reply
    .code(401)
    .header('www-authenticate', 'Bearer')
    .send({ ok: false, error: 'Unauthorized' });

export const buildServer = (config: ServerConfig, options: BuildServerOptions = {}): FastifyInstance => {
  const app = Fastify({
    logger: options.logger ?? true,
    trustProxy: true,
    bodyLimit: config.bodyLimitBytes,
  });

  app.get('/health', async () => ({ ok: true }));

  app.get('/ads.txt', async (_request, reply) => {
    const content = await readAdsTxt(config.dataDir);

    if (content === null) return sendNotFound(reply, 'ads.txt not found');

    return reply
      .code(200)
      .type('text/plain; charset=utf-8')
      .header('cache-control', 'public, max-age=60')
      .send(content);
  });

  app.get<{ Params: { slug: string } }>('/:slug', async (request, reply) => {
    const { slug } = request.params;

    if (!isSlug(slug)) return sendNotFound(reply);

    const rawUrl = request.raw.url ?? `/${slug}`;
    const queryIndex = rawUrl.indexOf('?');
    const query = queryIndex === -1 ? '' : rawUrl.slice(queryIndex);

    return reply.redirect(`/${slug}/${query}`, 301);
  });

  const serveArtifact = async (
    request: FastifyRequest<{ Params: { slug: string; '*': string } }>,
    reply: FastifyReply,
  ): Promise<FastifyReply> => {
    const resolved = await resolveArtifactFile(config.dataDir, request.params.slug, request.params['*']);

    if (!resolved) return sendNotFound(reply);

    const fileBuffer = await fs.readFile(resolved.filePath);
    let payload = fileBuffer;

    if (isHtmlFile(resolved.filePath)) {
      const snippet = await readAdSnippet(config.adSnippetPath);
      payload = Buffer.from(applyAdSnippet(fileBuffer.toString('utf8'), snippet), 'utf8');
    }

    reply
      .code(200)
      .type(contentTypeFor(resolved.filePath))
      .header('cache-control', cacheControlFor(resolved.filePath))
      .header('content-length', payload.byteLength);

    return reply.send(payload);
  };

  app.get<{ Params: { slug: string; '*': string } }>('/:slug/*', serveArtifact);

  app.register(
    async (api) => {
      api.addHook('onRequest', async (request, reply) => {
        if (!isAuthorized(request.headers.authorization, config.publishToken)) {
          return unauthorized(reply);
        }
      });

      api.post('/publish', async (request, reply) =>
        reply.code(200).send(await publishFromBody(config, request.body)),
      );

      api.get('/artifacts', async () => listArtifactsPayload(config));

      api.delete<{ Params: { slug: string } }>('/artifacts/:slug', async (request) =>
        deleteArtifactBySlug(config, request.params.slug),
      );

      api.put('/ad-snippet', async (request) => {
        const body = parseWith(adSnippetBodySchema, request.body);
        const bytes = assertByteLimit(body.html, config.maxHtmlBytes, 'Ad snippet');

        await writeAdSnippet(config.adSnippetPath, body.html);

        return { ok: true, bytes, active: body.html.trim() !== '' };
      });

      api.put('/ads-txt', async (request) => {
        const body = parseWith(adsTxtBodySchema, request.body);
        const bytes = assertByteLimit(body.content, config.maxHtmlBytes, 'ads.txt');

        await writeAdsTxt(config.dataDir, body.content);

        return { ok: true, bytes };
      });
    },
    { prefix: '/api' },
  );

  // MCP поверх Streamable HTTP. Сервер stateless: SSE-поток и сессии не поддерживаются,
  // поэтому на GET/DELETE отвечаем 405 (как требует спецификация), работает только POST.
  app.register(async (mcp) => {
    mcp.addHook('onRequest', async (request, reply) => {
      if (!isAuthorized(request.headers.authorization, config.publishToken)) {
        return unauthorized(reply);
      }
    });

    mcp.post('/mcp', async (request, reply) => handleMcpRequest(config, request, reply));

    mcp.get('/mcp', async (_request, reply) => methodNotAllowed(reply));
    mcp.delete('/mcp', async (_request, reply) => methodNotAllowed(reply));
  });

  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    if (isAppError(error)) {
      return reply.code(error.statusCode).send({ ok: false, error: error.message });
    }

    const statusCode = typeof error.statusCode === 'number' ? error.statusCode : 500;

    if (statusCode >= 400 && statusCode < 500) {
      return reply.code(statusCode).send({ ok: false, error: error.message });
    }

    request.log.error({ err: error }, 'unhandled error');

    return reply.code(500).send({ ok: false, error: 'Internal Server Error' });
  });

  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ ok: false, error: 'Not found' }));

  return app;
};
