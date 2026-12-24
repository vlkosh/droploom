import { z } from 'zod';
import {
  INDEX_FILENAME,
  SLUG_EXAMPLE,
  SLUG_PATTERN,
  assertSlug,
  deleteArtifact,
  listArtifacts,
  normalizeRelativePath,
  publishArtifact,
} from './artifacts.js';
import type { ServerConfig } from './config.js';
import { appError } from './errors.js';
import { injectTitle } from './html.js';

const slugSchema = z.string().regex(SLUG_PATTERN, `slug must match ${SLUG_EXAMPLE}`);

export const publishBodySchema = z
  .object({
    slug: slugSchema,
    html: z.string().optional(),
    files: z.record(z.string(), z.string()).optional(),
    title: z.string().max(300).optional(),
  })
  .refine((value) => value.html !== undefined || value.files !== undefined, {
    message: 'Either "html" or "files" must be provided',
    path: ['html'],
  });

export const adSnippetBodySchema = z.object({ html: z.string() });

export const adsTxtBodySchema = z.object({ content: z.string() });

export type PublishBody = z.infer<typeof publishBodySchema>;

export const parseWith = <S extends z.ZodType>(schema: S, body: unknown): z.infer<S> => {
  const parsed = schema.safeParse(body);

  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.map(String).join('.') || 'body'}: ${issue.message}`)
      .join('; ');
    throw appError(400, details);
  }

  return parsed.data;
};

export const assertByteLimit = (value: string, limit: number, label: string): number => {
  const bytes = Buffer.byteLength(value, 'utf8');
  if (bytes > limit) throw appError(413, `${label} is too large: ${bytes} bytes > ${limit}`);
  return bytes;
};

/** Собирает итоговую карту файлов: нормализует пути, добавляет html как index.html и title. */
export const collectFiles = (body: PublishBody): Map<string, string> => {
  const merged = new Map<string, string>();

  for (const [rawPath, content] of Object.entries(body.files ?? {})) {
    const relPath = normalizeRelativePath(rawPath);
    if (merged.has(relPath)) throw appError(400, `Duplicate file path: ${relPath}`);
    merged.set(relPath, content);
  }

  if (body.html !== undefined && !merged.has(INDEX_FILENAME)) {
    merged.set(INDEX_FILENAME, body.html);
  }

  const indexHtml = merged.get(INDEX_FILENAME);

  if (indexHtml === undefined) {
    throw appError(400, `Artifact must contain "${INDEX_FILENAME}": pass "html" or files["${INDEX_FILENAME}"]`);
  }

  if (body.title !== undefined) {
    merged.set(INDEX_FILENAME, injectTitle(indexHtml, body.title));
  }

  return merged;
};

export type PublishPayload = {
  readonly ok: true;
  readonly slug: string;
  readonly url: string;
  readonly files: readonly string[];
};

export const publishFromBody = async (config: ServerConfig, rawBody: unknown): Promise<PublishPayload> => {
  const body = parseWith(publishBodySchema, rawBody);
  const files = collectFiles(body);

  const result = await publishArtifact({
    dataDir: config.dataDir,
    slug: body.slug,
    files: Object.fromEntries(files),
    maxBytes: config.maxHtmlBytes,
  });

  return {
    ok: true,
    slug: result.slug,
    url: `${config.publicBaseUrl}/${result.slug}/`,
    files: result.files,
  };
};

export const listArtifactsPayload = async (config: ServerConfig) => ({
  ok: true as const,
  artifacts: await listArtifacts(config.dataDir, config.publicBaseUrl),
});

export const deleteArtifactBySlug = async (config: ServerConfig, rawSlug: string) => {
  const slug = assertSlug(rawSlug);
  const removed = await deleteArtifact(config.dataDir, slug);

  if (!removed) throw appError(404, `Artifact "${slug}" not found`);

  return { ok: true as const, slug, deleted: true as const };
};
