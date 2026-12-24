import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { SLUG_EXAMPLE, SLUG_PATTERN } from './artifacts.js';

export const SERVER_NAME = 'droploom';
export const SERVER_VERSION = '1.0.0';

export const SERVER_INSTRUCTIONS = [
  'droploom публикует статические HTML-артефакты и отдаёт их по публичному URL.',
  '',
  'Когда какой инструмент вызывать:',
  '- пользователь просит опубликовать страницу, отчёт, дашборд или лендинг по ссылке — publish_artifact; в ответе верни пользователю поле url;',
  '- нужно понять, что уже опубликовано, или найти slug — list_artifacts;',
  '- нужно снять публикацию — delete_artifact.',
  '',
  'Правила:',
  '- slug — только строчные латинские буквы, цифры и дефис, 2–64 символа (например, "sales-report-2026"); повторная публикация с тем же slug полностью заменяет предыдущую версию;',
  '- передавай либо html целиком (одиночная страница), либо files — карту относительных путей { "index.html": "...", "app.js": "...", "styles/main.css": "..." }, где index.html обязателен;',
  '- внешние ресурсы (CDN-скрипты, шрифты, картинки по URL) работают: жёсткого CSP и sandbox-iframe нет; рекламный сниппет сервер подмешивает сам перед </body>, вставлять его в html не нужно;',
  '- лимит — MAX_HTML_BYTES (по умолчанию 5 МБ) на артефакт; через MCP передаются только текстовые файлы (html, css, js, json, svg, txt), бинарные (картинки, шрифты и т.п.) загружаются в HTTP API через multipart/form-data;',
  '- главная страница сервиса отдаётся в корне PUBLIC_BASE_URL, её файлы — по /<путь> (например, /assets/logo.png); публикуется запросом POST /api/home (JSON или multipart), в MCP-инструменты не входит; список артефактов доступен без токена: GET /api/artifacts;',
  '- опубликованная страница доступна без авторизации по полю url из ответа.',
].join('\n');

export type ApiResult = {
  readonly ok: boolean;
  readonly status: number;
  readonly data: unknown;
};

/** Транспорт-независимый доступ к операциям droploom: HTTP-вызовы в stdio-адаптере или прямые вызовы в /mcp. */
export type DroploomApi = {
  readonly publish: (body: Record<string, unknown>) => Promise<ApiResult>;
  readonly list: () => Promise<ApiResult>;
  readonly remove: (slug: string) => Promise<ApiResult>;
};

const textResult = (text: string, isError: boolean): CallToolResult => ({
  content: [{ type: 'text', text }],
  isError,
});

const toCallResult = async (call: () => Promise<ApiResult>): Promise<CallToolResult> => {
  try {
    const response = await call();
    const payload = response.ok ? response.data : { status: response.status, response: response.data };
    return textResult(JSON.stringify(payload, null, 2), !response.ok);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return textResult(reason, true);
  }
};

const slugSchema = z
  .string()
  .regex(SLUG_PATTERN, `slug must match ${SLUG_EXAMPLE}`)
  .describe('URL-идентификатор артефакта, например "my-report"');

export const registerDroploomTools = (server: McpServer, api: DroploomApi): void => {
  server.registerTool(
    'publish_artifact',
    {
      title: 'Publish HTML artifact',
      description:
        'Публикует или обновляет статический HTML-артефакт на droploom и возвращает публичный URL. ' +
        'Передайте либо html целиком, либо files (карта относительных путей, обязателен index.html).',
      inputSchema: {
        slug: slugSchema,
        html: z
          .string()
          .optional()
          .describe('Полный HTML-документ. Используется как index.html, если в files его нет.'),
        files: z
          .record(z.string(), z.string())
          .optional()
          .describe('Файлы артефакта: { "index.html": "...", "app.js": "..." }'),
        title: z
          .string()
          .optional()
          .describe('Заголовок страницы. Вставляется в index.html, если в нём нет <title>.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      const body: Record<string, unknown> = { slug: args.slug };
      if (args.html !== undefined) body.html = args.html;
      if (args.files !== undefined) body.files = args.files;
      if (args.title !== undefined) body.title = args.title;
      return toCallResult(() => api.publish(body));
    },
  );

  server.registerTool(
    'list_artifacts',
    {
      title: 'List artifacts',
      description:
        'Возвращает опубликованные артефакты: slug, публичный URL, дату изменения, размер и число файлов.',
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => toCallResult(() => api.list()),
  );

  server.registerTool(
    'delete_artifact',
    {
      title: 'Delete artifact',
      description: 'Удаляет опубликованный артефакт по slug.',
      inputSchema: {
        slug: slugSchema,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args) => toCallResult(() => api.remove(args.slug)),
  );
};
