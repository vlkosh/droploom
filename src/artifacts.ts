import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { appError } from './errors.js';
import { collectDirectoryStats, readTextIfExists, writeFileAtomic } from './fs-utils.js';

export const SLUG_PATTERN = /^[a-z0-9-]{2,64}$/;
export const SLUG_EXAMPLE = '/^[a-z0-9-]{2,64}$/';
export const ADS_TXT_FILENAME = 'ads.txt';
export const INDEX_FILENAME = 'index.html';
/** Директория главной страницы. Не подходит под SLUG_PATTERN, поэтому не видна как артефакт. */
export const HOME_DIRNAME = '.home';

/** Содержимое файла артефакта: текст (UTF-8) или бинарные данные. */
export type FileContent = string | Uint8Array;

export type ArtifactSummary = {
  readonly slug: string;
  readonly url: string;
  readonly updatedAt: string;
  readonly sizeBytes: number;
  readonly fileCount: number;
};

export type WriteFilesInput = {
  readonly dataDir: string;
  /** Имя директории внутри dataDir: slug артефакта или HOME_DIRNAME. */
  readonly dirName: string;
  readonly files: Readonly<Record<string, FileContent>>;
  readonly maxBytes: number;
};

export type PublishedFiles = {
  readonly files: readonly string[];
  readonly sizeBytes: number;
  readonly updatedAt: string;
};

export type PublishArtifactInput = {
  readonly dataDir: string;
  readonly slug: string;
  readonly files: Readonly<Record<string, FileContent>>;
  readonly maxBytes: number;
};

export type PublishArtifactResult = PublishedFiles & {
  readonly slug: string;
};

const errnoCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code;

/** Приводит содержимое к Buffer без лишнего копирования бинарных данных. */
const toBuffer = (content: FileContent): Buffer => {
  if (typeof content === 'string') return Buffer.from(content, 'utf8');
  if (Buffer.isBuffer(content)) return content;
  return Buffer.from(content.buffer, content.byteOffset, content.byteLength);
};

export const isSlug = (value: string): boolean => SLUG_PATTERN.test(value);

export const assertSlug = (value: string): string => {
  if (!isSlug(value)) {
    throw appError(400, `Invalid slug "${value}": must match ${SLUG_EXAMPLE}`);
  }
  return value;
};

/** Приводит ключ файла к безопасному относительному пути или бросает 400. */
export const normalizeRelativePath = (input: string): string => {
  if (input.trim() === '') throw appError(400, 'File path must not be empty');
  if (input.includes('\0')) throw appError(400, `File path contains a null byte: ${input}`);

  const raw = input.replace(/\\/g, '/');

  if (raw.startsWith('/') || /^[a-zA-Z]:/.test(raw)) {
    throw appError(400, `File path must be relative: ${input}`);
  }

  const segments = raw.split('/').filter((segment) => segment !== '' && segment !== '.');

  if (segments.length === 0) throw appError(400, `Invalid file path: ${input}`);
  if (segments.some((segment) => segment === '..')) {
    throw appError(400, `File path must not contain "..": ${input}`);
  }

  return segments.join('/');
};

/** Резолвит путь внутри baseDir и гарантирует, что он не выходит за пределы директории. */
export const resolveWithin = (baseDir: string, relativePath: string): string => {
  const base = path.resolve(baseDir);
  const target = path.resolve(base, relativePath);

  if (target !== base && !target.startsWith(base + path.sep)) {
    throw appError(400, `Path escapes the base directory: ${relativePath}`);
  }

  return target;
};

const removeQuietly = async (target: string): Promise<void> => {
  await fs.rm(target, { recursive: true, force: true }).catch(() => undefined);
};

/**
 * Пишет файлы в staging-директорию и подменяет целевую папку.
 * Старая версия сохраняется до успешной подмены и удаляется только после неё.
 */
const writeArtifactDirectory = async ({
  dataDir,
  dirName,
  files,
  maxBytes,
}: WriteFilesInput): Promise<PublishedFiles> => {
  const rootDir = path.resolve(dataDir);
  await fs.mkdir(rootDir, { recursive: true });

  const normalized = new Map<string, Buffer>();

  for (const [rawPath, content] of Object.entries(files)) {
    if (typeof content !== 'string' && !(content instanceof Uint8Array)) {
      throw appError(400, `Content of "${rawPath}" must be a string or binary data`);
    }

    const relPath = normalizeRelativePath(rawPath);

    if (normalized.has(relPath)) {
      throw appError(400, `Duplicate file path: ${relPath}`);
    }

    normalized.set(relPath, toBuffer(content));
  }

  if (!normalized.has(INDEX_FILENAME)) {
    throw appError(400, `Artifact must contain "${INDEX_FILENAME}"`);
  }

  let totalBytes = 0;

  for (const [relPath, content] of normalized) {
    const bytes = content.byteLength;

    if (bytes > maxBytes) {
      throw appError(413, `File "${relPath}" is too large: ${bytes} bytes > ${maxBytes}`);
    }

    totalBytes += bytes;
  }

  if (totalBytes > maxBytes) {
    throw appError(413, `Artifact is too large: ${totalBytes} bytes > ${maxBytes}`);
  }

  const targetDir = resolveWithin(rootDir, dirName);
  const stagingDir = path.join(rootDir, `.staging-${dirName}-${randomUUID()}`);
  const backupDir = path.join(rootDir, `.backup-${dirName}-${randomUUID()}`);

  await fs.mkdir(stagingDir, { recursive: true });

  try {
    for (const [relPath, content] of normalized) {
      const destination = resolveWithin(stagingDir, relPath);
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.writeFile(destination, content);
    }
  } catch (error) {
    await removeQuietly(stagingDir);
    throw error;
  }

  let hadPrevious = false;

  try {
    await fs.rename(targetDir, backupDir);
    hadPrevious = true;
  } catch (error) {
    if (errnoCode(error) !== 'ENOENT') {
      await removeQuietly(stagingDir);
      throw error;
    }
  }

  try {
    await fs.rename(stagingDir, targetDir);
  } catch (error) {
    if (hadPrevious) {
      await fs.rename(backupDir, targetDir).catch(() => undefined);
    }
    await removeQuietly(stagingDir);
    throw error;
  }

  if (hadPrevious) {
    await removeQuietly(backupDir);
  }

  const stats = await fs.stat(targetDir);

  return {
    files: [...normalized.keys()].sort(),
    sizeBytes: totalBytes,
    updatedAt: stats.mtime.toISOString(),
  };
};

/** Публикует артефакт по slug. */
export const publishArtifact = async (input: PublishArtifactInput): Promise<PublishArtifactResult> => {
  assertSlug(input.slug);
  const published = await writeArtifactDirectory({ ...input, dirName: input.slug });

  return { slug: input.slug, ...published };
};

/** Публикует главную страницу, отдаваемую в корне PUBLIC_BASE_URL. */
export const publishHomeArtifact = async (
  input: Omit<WriteFilesInput, 'dirName'>,
): Promise<PublishedFiles> => writeArtifactDirectory({ ...input, dirName: HOME_DIRNAME });

export const listArtifacts = async (dataDir: string, publicBaseUrl: string): Promise<ArtifactSummary[]> => {
  const rootDir = path.resolve(dataDir);

  let entries;

  try {
    entries = await fs.readdir(rootDir, { withFileTypes: true });
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return [];
    throw error;
  }

  const artifacts: ArtifactSummary[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || !isSlug(entry.name)) continue;

    const stats = await collectDirectoryStats(path.join(rootDir, entry.name));

    artifacts.push({
      slug: entry.name,
      url: `${publicBaseUrl}/${entry.name}/`,
      updatedAt: stats.updatedAt.toISOString(),
      sizeBytes: stats.sizeBytes,
      fileCount: stats.fileCount,
    });
  }

  return artifacts.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
};

export const deleteArtifact = async (dataDir: string, slug: string): Promise<boolean> => {
  assertSlug(slug);

  const rootDir = path.resolve(dataDir);
  const targetDir = resolveWithin(rootDir, slug);

  try {
    await fs.rm(targetDir, { recursive: true });
    return true;
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return false;
    throw error;
  }
};

export const adsTxtPath = (dataDir: string): string => path.join(path.resolve(dataDir), ADS_TXT_FILENAME);

export const readAdsTxt = (dataDir: string): Promise<string | null> => readTextIfExists(adsTxtPath(dataDir));

export const writeAdsTxt = (dataDir: string, content: string): Promise<number> =>
  writeFileAtomic(adsTxtPath(dataDir), content);

export const readAdSnippet = (adSnippetPath: string): Promise<string | null> =>
  readTextIfExists(path.resolve(adSnippetPath));

export const writeAdSnippet = (adSnippetPath: string, html: string): Promise<number> =>
  writeFileAtomic(path.resolve(adSnippetPath), html);
