import type { FastifyRequest } from 'fastify';
import { INDEX_FILENAME } from './artifacts.js';
import type { FilePart } from './api.js';
import { appError } from './errors.js';

/** Текстовые поля multipart-запроса: те же имена, что и в JSON-теле. */
const TEXT_FIELDS = new Set(['slug', 'title', 'html']);

/** Имена частей, для которых путь файла берётся из filename, а не из имени части. */
const GENERIC_FILE_FIELDS = new Set(['file', 'files']);

export type MultipartInput = {
  readonly meta: Record<string, string>;
  readonly files: FilePart[];
};

const FILE_TOO_LARGE_CODE = 'FST_REQ_FILE_TOO_LARGE';

const errorCode = (error: unknown): string | undefined => (error as { code?: string } | undefined)?.code;

/**
 * Путь файла в артефакте: имя части (`assets/logo.png=@logo.png`), для частей `file`/`files` —
 * `filename`, для части `html` — index.html.
 */
const pathOf = (fieldname: string, filename: string | undefined): string => {
  if (fieldname === 'html') return INDEX_FILENAME;
  if (!GENERIC_FILE_FIELDS.has(fieldname)) return fieldname;
  if (!filename) {
    throw appError(400, `Part "${fieldname}" must have a filename: it is used as the relative file path`);
  }
  return filename;
};

/**
 * Разбирает multipart/form-data: текстовые части (slug, title, html) попадают в meta,
 * файловые — в список «относительный путь + содержимое» (текст или бинарные данные).
 * Размеры ограничены лимитами плагина @fastify/multipart.
 */
export const readMultipart = async (request: FastifyRequest, maxFileBytes: number): Promise<MultipartInput> => {
  const meta: Record<string, string> = {};
  const files: FilePart[] = [];
  let currentPath: string | null = null;

  try {
    for await (const part of request.parts()) {
      if (part.type === 'file') {
        currentPath = pathOf(part.fieldname, part.filename);
        files.push([currentPath, await part.toBuffer()]);
        currentPath = null;

        continue;
      }

      if (!TEXT_FIELDS.has(part.fieldname)) {
        throw appError(
          400,
          `Unknown form field "${part.fieldname}": expected one of slug, title, html or a file part`,
        );
      }

      if (part.valueTruncated) throw appError(413, `Field "${part.fieldname}" is too large`);
      if (typeof part.value !== 'string') throw appError(400, `Field "${part.fieldname}" must be a string`);

      meta[part.fieldname] = part.value;
    }
  } catch (error) {
    if (errorCode(error) !== FILE_TOO_LARGE_CODE) throw error;

    const subject = currentPath === null ? 'File' : `File "${currentPath}"`;
    throw appError(413, `${subject} is too large: limit is ${maxFileBytes} bytes`);
  }

  return { meta, files };
};
