// Filesystem and child process errors carry a code, unlike arbitrary thrown values.
export function errorCode(error: unknown): string | undefined {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') return error.code
  return undefined
}
