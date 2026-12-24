export type AppError = Error & { readonly statusCode: number; readonly expose: true };

export const appError = (statusCode: number, message: string): AppError =>
  Object.assign(new Error(message), { statusCode, expose: true as const });

export const isAppError = (value: unknown): value is AppError =>
  value instanceof Error &&
  (value as { expose?: unknown }).expose === true &&
  typeof (value as { statusCode?: unknown }).statusCode === 'number';
