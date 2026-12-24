#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadMcpConfig, type McpConfig } from '../src/config.js';
import {
  registerDroploomTools,
  SERVER_INSTRUCTIONS,
  SERVER_NAME,
  SERVER_VERSION,
  type ApiResult,
  type DroploomApi,
} from '../src/mcp-tools.js';

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

const callApi = async (
  config: McpConfig,
  method: HttpMethod,
  apiPath: string,
  body?: unknown,
): Promise<ApiResult> => {
  const response = await fetch(`${config.publicBaseUrl}${apiPath}`, {
    method,
    headers: {
      authorization: `Bearer ${config.publishToken}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const raw = await response.text();
  let data: unknown = raw;

  if (raw !== '') {
    try {
      data = JSON.parse(raw);
    } catch {
      data = raw;
    }
  }

  return { ok: response.ok, status: response.status, data };
};

const createHttpApi = (config: McpConfig): DroploomApi => ({
  publish: (body) => callApi(config, 'POST', '/api/publish', body),
  home: (body) => callApi(config, 'POST', '/api/home', body),
  list: () => callApi(config, 'GET', '/api/artifacts'),
  remove: (slug) => callApi(config, 'DELETE', `/api/artifacts/${encodeURIComponent(slug)}`),
});

const main = async (): Promise<void> => {
  const config = loadMcpConfig();
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: SERVER_INSTRUCTIONS },
  );

  registerDroploomTools(server, createHttpApi(config));

  await server.connect(new StdioServerTransport());
  console.error(`droploom MCP server connected to ${config.publicBaseUrl}`);
};

main().catch((error: unknown) => {
  console.error('droploom MCP server failed to start:', error);
  process.exit(1);
});
