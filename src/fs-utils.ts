import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export type DirectoryStats = {
  readonly sizeBytes: number;
  readonly fileCount: number;
  readonly updatedAt: Date;
};

const errnoCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code;

/** Читает UTF-8 файл, возвращая null, если файла нет. */
export const readTextIfExists = async (filePath: string): Promise<string | null> => {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return null;
    throw error;
  }
};

/** Атомарная запись: временный файл рядом с целевым + rename. Возвращает число записанных байт. */
export const writeFileAtomic = async (filePath: string, content: string): Promise<number> => {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });

  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp-${randomUUID()}`);

  try {
    await fs.writeFile(tmpPath, content, 'utf8');
    await fs.rename(tmpPath, filePath);
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }

  return Buffer.byteLength(content, 'utf8');
};

/** Суммарный размер, количество файлов и самая свежая дата модификации внутри директории. */
export const collectDirectoryStats = async (directory: string): Promise<DirectoryStats> => {
  let sizeBytes = 0;
  let fileCount = 0;
  let updatedAt = new Date(0);

  const pending: string[] = [directory];

  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined) break;

    const entries = await fs.readdir(current, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);

      if (entry.isDirectory()) {
        pending.push(fullPath);
        continue;
      }

      if (!entry.isFile()) continue;

      const stats = await fs.stat(fullPath);
      sizeBytes += stats.size;
      fileCount += 1;
      if (stats.mtime > updatedAt) updatedAt = stats.mtime;
    }
  }

  return { sizeBytes, fileCount, updatedAt };
};
