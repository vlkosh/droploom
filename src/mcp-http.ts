import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { deleteArtifactBySlug, listArtifactsPayload, publishFromBody, publishHomeFromBody } from './api.js';
import type { ServerConfig } from './config.js';
import { isAppError } from './errors.js';
import {
  registerDroploomTools,
  SERVER_INSTRUCTIONS,
  SERVER_NAME,
  SERVER_VERSION,
  type ApiResult,
  type DroploomApi,
} from './mcp-tools.js';

const toApiResult = async (call: () => Promise<unknown>): Promise<ApiResult> => {
  try {
    const data = await call();
    return { ok: true, status: 200, data };
  } catch (error) {
    if (isAppError(error)) {
      return { ok: false, status: error.statusCode, data: { ok: false, error: error.message } };
    }
    throw error;
  }
};

/** Прямой доступ к операциям droploom в обход HTTP — используется эндпоинтом /mcp. */
export const createDirectApi = (config: ServerConfig): DroploomApi => ({
  publish: (body) => toApiResult(() => publishFromBody(config, body)),
  home: (body) => toApiResult(() => publishHomeFromBody(config, body)),
  list: () => toApiResult(() => listArtifactsPayload(config)),
  remove: (slug) => toApiResult(() => deleteArtifactBySlug(config, slug)),
});

export const createMcpServer = (api: DroploomApi): McpServer => {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: SERVER_INSTRUCTIONS },
  );
  registerDroploomTools(server, api);
  return server;
};

/**
 * Обработчик /mcp: Streamable HTTP в stateless-режиме (новый сервер и транспорт на каждый запрос).
 * Авторизация (Bearer PUBLISH_TOKEN) проверяется хуком до вызова.
 */
export const handleMcpRequest = async (
  config: ServerConfig,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> => {
  const server = createMcpServer(createDirectApi(config));
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  reply.hijack();
  reply.raw.on('close', () => {
    void transport.close();
    void server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(request.raw, reply.raw, request.body);
  } catch (error) {
    request.log.error({ err: error }, 'mcp request failed');

    if (!reply.raw.headersSent) {
      reply.raw.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      reply.raw.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal Server Error' }, id: null }));
    } else if (!reply.raw.writableEnded) {
      reply.raw.end();
    }
  }
};
