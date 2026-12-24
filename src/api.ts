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
  publishHomeArtifact,
  type FileContent,
  type PublishedFiles,
} from './artifacts.js';
import type { ServerConfig } from './config.js';
import { appError } from './errors.js';
import { injectTitle } from './html.js';

export type { FileContent };

const slugSchema = z.string().regex(SLUG_PATTERN, `slug must match ${SLUG_EXAMPLE}`);
const titleSchema = z.string().max(300);

/** Метаданные артефакта: одинаковы для JSON-тела и текстовых частей multipart-запроса. */
const artifactMetaSchema = z.object({
  slug: slugSchema,
  html: z.string().optional(),
  title: titleSchema.optional(),
});

const homeMetaSchema = artifactMetaSchema.omit({ slug: true });

const textFilesSchema = z.record(z.string(), z.string()).optional();

export const publishBodySchema = artifactMetaSchema
  .extend({ files: textFilesSchema })
  .refine((value) => value.html !== undefined || value.files !== undefined, {
    message: 'Either "html" or "files" must be provided',
    path: ['html'],
  });

export const homeBodySchema = homeMetaSchema
  .extend({ files: textFilesSchema })
  .refine((value) => value.html !== undefined || value.files !== undefined, {
    message: 'Either "html" or "files" must be provided',
    path: ['html'],
  });

export const adSnippetBodySchema = z.object({ html: z.string() });

export const adsTxtBodySchema = z.object({ content: z.string() });

export type PublishBody = z.infer<typeof publishBodySchema>;
export type HomeBody = z.infer<typeof homeBodySchema>;

/** Пара «относительный путь + содержимое» — так файлы приходят из multipart-запроса. */
export type FilePart = readonly [path: string, content: FileContent];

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

const asText = (content: FileContent): string =>
  typeof content === 'string'
    ? content
    : Buffer.from(content.buffer, content.byteOffset, content.byteLength).toString('utf8');

/** Собирает итоговую карту файлов: нормализует пути, добавляет html как index.html и title. */
export const collectFiles = (
  meta: { readonly html?: string; readonly title?: string },
  parts: Iterable<FilePart>,
): Map<string, FileContent> => {
  const merged = new Map<string, FileContent>();

  for (const [rawPath, content] of parts) {
    const relPath = normalizeRelativePath(rawPath);
    if (merged.has(relPath)) throw appError(400, `Duplicate file path: ${relPath}`);
    merged.set(relPath, content);
  }

  if (meta.html !== undefined && !merged.has(INDEX_FILENAME)) {
    merged.set(INDEX_FILENAME, meta.html);
  }

  const indexHtml = merged.get(INDEX_FILENAME);

  if (indexHtml === undefined) {
    throw appError(400, `Artifact must contain "${INDEX_FILENAME}": pass "html" or files["${INDEX_FILENAME}"]`);
  }

  if (meta.title !== undefined) {
    merged.set(INDEX_FILENAME, injectTitle(asText(indexHtml), meta.title));
  }

  return merged;
};

export type PublishPayload = {
  readonly ok: true;
  readonly slug: string;
  readonly url: string;
  readonly files: readonly string[];
};

export type HomePayload = {
  readonly ok: true;
  readonly url: string;
  readonly files: readonly string[];
  readonly sizeBytes: number;
};

const artifactPayload = (
  config: ServerConfig,
  slug: string,
  result: PublishedFiles,
): PublishPayload => ({
  ok: true,
  slug,
  url: `${config.publicBaseUrl}/${slug}/`,
  files: result.files,
});

const homePayload = (config: ServerConfig, result: PublishedFiles): HomePayload => ({
  ok: true,
  url: `${config.publicBaseUrl}/`,
  files: result.files,
  sizeBytes: result.sizeBytes,
});

const publishFiles = (config: ServerConfig, slug: string, files: ReadonlyMap<string, FileContent>): Promise<PublishedFiles> =>
  publishArtifact({
    dataDir: config.dataDir,
    slug,
    files: Object.fromEntries(files),
    maxBytes: config.maxHtmlBytes,
  });

const publishHomeFiles = (config: ServerConfig, files: ReadonlyMap<string, FileContent>): Promise<PublishedFiles> =>
  publishHomeArtifact({
    dataDir: config.dataDir,
    files: Object.fromEntries(files),
    maxBytes: config.maxHtmlBytes,
  });

/** Публикация артефакта из JSON-тела: files — карта текстовых файлов. */
export const publishFromBody = async (config: ServerConfig, rawBody: unknown): Promise<PublishPayload> => {
  const body = parseWith(publishBodySchema, rawBody);
  const files = collectFiles(body, Object.entries(body.files ?? {}));

  return artifactPayload(config, body.slug, await publishFiles(config, body.slug, files));
};

/** Публикация артефакта из multipart-запроса: метаданные — текстовые части, файлы — бинарные. */
export const publishFromParts = async (
  config: ServerConfig,
  rawMeta: unknown,
  parts: readonly FilePart[],
): Promise<PublishPayload> => {
  const meta = parseWith(artifactMetaSchema, rawMeta);
  const files = collectFiles(meta, parts);

  return artifactPayload(config, meta.slug, await publishFiles(config, meta.slug, files));
};

/** Публикация главной страницы из JSON-тела. */
export const publishHomeFromBody = async (config: ServerConfig, rawBody: unknown): Promise<HomePayload> => {
  const body = parseWith(homeBodySchema, rawBody);
  const files = collectFiles(body, Object.entries(body.files ?? {}));

  return homePayload(config, await publishHomeFiles(config, files));
};

/** Публикация главной страницы из multipart-запроса. */
export const publishHomeFromParts = async (
  config: ServerConfig,
  rawMeta: unknown,
  parts: readonly FilePart[],
): Promise<HomePayload> => {
  const meta = parseWith(homeMetaSchema, rawMeta);
  const files = collectFiles(meta, parts);

  return homePayload(config, await publishHomeFiles(config, files));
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
