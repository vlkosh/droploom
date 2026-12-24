import path from 'node:path';
import { z } from 'zod';

export type ServerConfig = {
  readonly host: string;
  readonly port: number;
  readonly publicBaseUrl: string;
  readonly publishToken: string;
  readonly dataDir: string;
  readonly adSnippetPath: string;
  readonly maxHtmlBytes: number;
  readonly bodyLimitBytes: number;
};

export type McpConfig = {
  readonly publicBaseUrl: string;
  readonly publishToken: string;
};

type IssueLike = { readonly path?: readonly PropertyKey[]; readonly message: string };

const httpUrl = z
  .string()
  .min(1)
  .refine((value) => /^https?:\/\/\S+$/i.test(value), 'must be an absolute http(s) URL');

const serverEnvSchema = z.object({
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  PUBLIC_BASE_URL: httpUrl.default('http://localhost:3000'),
  PUBLISH_TOKEN: z.string().min(1, 'PUBLISH_TOKEN is required and must not be empty'),
  DATA_DIR: z.string().min(1).default('/data/public'),
  AD_SNIPPET_PATH: z.string().min(1).default('/data/ad-snippet.html'),
  MAX_HTML_BYTES: z.coerce.number().int().positive().default(5 * 1024 * 1024),
});

const mcpEnvSchema = z.object({
  PUBLIC_BASE_URL: httpUrl,
  PUBLISH_TOKEN: z.string().min(1, 'PUBLISH_TOKEN is required and must not be empty'),
});

const describeIssues = (issues: readonly IssueLike[]): string =>
  issues
    .map((issue) => `${(issue.path ?? []).map(String).join('.') || 'env'}: ${issue.message}`)
    .join('; ');

const trimTrailingSlashes = (value: string): string => value.replace(/\/+$/, '');

export const loadServerConfig = (env: NodeJS.ProcessEnv = process.env): ServerConfig => {
  const parsed = serverEnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid environment configuration: ${describeIssues(parsed.error.issues)}`);
  }

  const value = parsed.data;

  return {
    host: value.HOST,
    port: value.PORT,
    publicBaseUrl: trimTrailingSlashes(value.PUBLIC_BASE_URL),
    publishToken: value.PUBLISH_TOKEN,
    dataDir: path.resolve(value.DATA_DIR),
    adSnippetPath: path.resolve(value.AD_SNIPPET_PATH),
    maxHtmlBytes: value.MAX_HTML_BYTES,
    // JSON-экранирование HTML раздувает тело запроса, поэтому лимит тела берём с запасом.
    bodyLimitBytes: Math.ceil(value.MAX_HTML_BYTES * 2) + 64 * 1024,
  };
};

export const loadMcpConfig = (env: NodeJS.ProcessEnv = process.env): McpConfig => {
  const parsed = mcpEnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid MCP environment: ${describeIssues(parsed.error.issues)}`);
  }

  return {
    publicBaseUrl: trimTrailingSlashes(parsed.data.PUBLIC_BASE_URL),
    publishToken: parsed.data.PUBLISH_TOKEN,
  };
};
