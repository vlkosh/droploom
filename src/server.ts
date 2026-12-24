import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import multipart from '@fastify/multipart';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import {
  adSnippetBodySchema,
  adsTxtBodySchema,
  assertByteLimit,
  deleteArtifactBySlug,
  listArtifactsPayload,
  parseWith,
  publishFromBody,
  publishFromParts,
  publishHomeFromBody,
  publishHomeFromParts,
} from './api.js';
import { isSlug, readAdSnippet, readAdsTxt, writeAdSnippet, writeAdsTxt } from './artifacts.js';
import type { ServerConfig } from './config.js';
import { isAppError } from './errors.js';
import { applyAdSnippet } from './html.js';
import { handleMcpRequest } from './mcp-http.js';
import { readMultipart } from './multipart.js';
import {
  cacheControlFor,
  contentTypeFor,
  isHtmlFile,
  resolveArtifactFile,
  resolveHomeFile,
} from './static.js';

export type BuildServerOptions = {
  readonly logger?: boolean;
};

/** Лимиты multipart сверх размера файла: число файлов, полей и частей в одном запросе. */
const MULTIPART_MAX_FILES = 500;
const MULTIPART_MAX_FIELDS = 8;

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

  // Плагин разбирает multipart/form-data: текстовые части — поля, файловые — поток с байтами.
  // Лимит на файл и на поле равен лимиту артефакта; суммарный размер проверяется при публикации.
  app.register(multipart, {
    limits: {
      fileSize: config.maxHtmlBytes,
      fieldSize: config.maxHtmlBytes,
      fields: MULTIPART_MAX_FIELDS,
      files: MULTIPART_MAX_FILES,
      parts: MULTIPART_MAX_FILES + MULTIPART_MAX_FIELDS,
    },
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

  const sendArtifactFile = async (filePath: string, reply: FastifyReply): Promise<FastifyReply> => {
    const fileBuffer = await fs.readFile(filePath);
    let payload = fileBuffer;

    if (isHtmlFile(filePath)) {
      const snippet = await readAdSnippet(config.adSnippetPath);
      payload = Buffer.from(applyAdSnippet(fileBuffer.toString('utf8'), snippet), 'utf8');
    }

    reply
      .code(200)
      .type(contentTypeFor(filePath))
      .header('cache-control', cacheControlFor(filePath))
      .header('content-length', payload.byteLength);

    return reply.send(payload);
  };

  /** Главная страница сервиса: файлы из ${DATA_DIR}/.home отдаются в корне PUBLIC_BASE_URL. */
  app.get('/', async (_request, reply) => {
    const resolved = await resolveHomeFile(config.dataDir, '');

    return resolved ? sendArtifactFile(resolved.filePath, reply) : sendNotFound(reply, 'Home page is not published');
  });

  app.get<{ Params: { slug: string } }>('/:slug', async (request, reply) => {
    const { slug } = request.params;

    if (isSlug(slug)) {
      const rawUrl = request.raw.url ?? `/${slug}`;
      const queryIndex = rawUrl.indexOf('?');
      const query = queryIndex === -1 ? '' : rawUrl.slice(queryIndex);

      return reply.redirect(`/${slug}/${query}`, 301);
    }

    // Не slug — значит файл главной страницы в корне, например /favicon.ico.
    const resolved = await resolveHomeFile(config.dataDir, slug);

    return resolved ? sendArtifactFile(resolved.filePath, reply) : sendNotFound(reply);
  });

  app.get<{ Params: { slug: string; '*': string } }>('/:slug/*', async (request, reply) => {
    const { slug } = request.params;
    const rest = request.params['*'];

    const resolved =
      (await resolveArtifactFile(config.dataDir, slug, rest)) ??
      // Файлы главной страницы лежат в корне: ищем их, если в артефакте slug ничего нет.
      (isSlug(slug) ? await resolveHomeFile(config.dataDir, `${slug}/${rest}`) : null);

    return resolved ? sendArtifactFile(resolved.filePath, reply) : sendNotFound(reply);
  });

  /** Публикация из JSON-тела (text/plain-файлы) или multipart (файлы любого типа, в том числе бинарные). */
  const publishArtifactRequest = async (request: FastifyRequest) => {
    if (!request.isMultipart()) return publishFromBody(config, request.body);

    const { meta, files } = await readMultipart(request, config.maxHtmlBytes);

    return publishFromParts(config, meta, files);
  };

  const publishHomeRequest = async (request: FastifyRequest) => {
    if (!request.isMultipart()) return publishHomeFromBody(config, request.body);

    const { meta, files } = await readMultipart(request, config.maxHtmlBytes);

    return publishHomeFromParts(config, meta, files);
  };

  app.register(
    async (api) => {
      // Список артефактов публичный: он описывает и так общедоступные страницы /:slug/.
      api.get('/artifacts', async () => listArtifactsPayload(config));

      api.register(async (secured) => {
        secured.addHook('onRequest', async (request, reply) => {
          if (!isAuthorized(request.headers.authorization, config.publishToken)) {
            return unauthorized(reply);
          }
        });

        secured.post('/publish', async (request, reply) =>
          reply.code(200).send(await publishArtifactRequest(request)),
        );

        secured.post('/home', async (request, reply) => reply.code(200).send(await publishHomeRequest(request)));

        secured.delete<{ Params: { slug: string } }>('/artifacts/:slug', async (request) =>
          deleteArtifactBySlug(config, request.params.slug),
        );

        secured.put('/ad-snippet', async (request) => {
          const body = parseWith(adSnippetBodySchema, request.body);
          const bytes = assertByteLimit(body.html, config.maxHtmlBytes, 'Ad snippet');

          await writeAdSnippet(config.adSnippetPath, body.html);

          return { ok: true, bytes, active: body.html.trim() !== '' };
        });

        secured.put('/ads-txt', async (request) => {
          const body = parseWith(adsTxtBodySchema, request.body);
          const bytes = assertByteLimit(body.content, config.maxHtmlBytes, 'ads.txt');

          await writeAdsTxt(config.dataDir, body.content);

          return { ok: true, bytes };
        });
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
