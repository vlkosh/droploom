import fs from 'node:fs/promises';
import path from 'node:path';
import { HOME_DIRNAME, INDEX_FILENAME, isSlug, resolveWithin } from './artifacts.js';

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.pdf': 'application/pdf',
  '.wasm': 'application/wasm',
};

const HTML_CACHE_CONTROL = 'public, max-age=60';
const STATIC_CACHE_CONTROL = 'public, max-age=86400';

export type ResolvedArtifactFile = {
  readonly filePath: string;
};

export const isHtmlFile = (filePath: string): boolean => {
  const extension = path.extname(filePath).toLowerCase();
  return extension === '.html' || extension === '.htm';
};

export const contentTypeFor = (filePath: string): string =>
  CONTENT_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';

export const cacheControlFor = (filePath: string): string =>
  isHtmlFile(filePath) ? HTML_CACHE_CONTROL : STATIC_CACHE_CONTROL;

export const decodeRequestPath = (rawPath: string): string | null => {
  try {
    const decoded = decodeURIComponent(rawPath);
    return decoded.includes('\0') ? null : decoded;
  } catch {
    return null;
  }
};

/**
 * Находит файл по URL-пути внутри baseDir. Возвращает null для path traversal и отсутствующих
 * файлов — наружу это всегда 404.
 */
const resolveFileInDir = async (baseDir: string, requestPath: string): Promise<ResolvedArtifactFile | null> => {
  const decoded = decodeRequestPath(requestPath);
  if (decoded === null) return null;

  const relative = decoded.replace(/^\/+/, '');
  const requested = relative === '' || relative.endsWith('/') ? `${relative}${INDEX_FILENAME}` : relative;

  let target: string;
  try {
    target = resolveWithin(baseDir, requested);
  } catch {
    return null;
  }

  const stats = await fs.stat(target).catch(() => null);
  if (!stats) return null;

  if (stats.isDirectory()) {
    const indexFile = path.join(target, INDEX_FILENAME);
    const indexStats = await fs.stat(indexFile).catch(() => null);
    return indexStats?.isFile() ? { filePath: indexFile } : null;
  }

  return stats.isFile() ? { filePath: target } : null;
};

/** Находит файл артефакта по slug и URL-пути. */
export const resolveArtifactFile = async (
  dataDir: string,
  slug: string,
  requestPath: string,
): Promise<ResolvedArtifactFile | null> => {
  if (!isSlug(slug)) return null;

  let artifactDir: string;
  try {
    artifactDir = resolveWithin(path.resolve(dataDir), slug);
  } catch {
    return null;
  }

  return resolveFileInDir(artifactDir, requestPath);
};

/** Находит файл главной страницы, отдаваемой в корне PUBLIC_BASE_URL. */
export const resolveHomeFile = async (
  dataDir: string,
  requestPath: string,
): Promise<ResolvedArtifactFile | null> => resolveFileInDir(path.join(path.resolve(dataDir), HOME_DIRNAME), requestPath);
