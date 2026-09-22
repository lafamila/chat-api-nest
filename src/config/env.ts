export function env(key: string, fallback?: string): string {
  const value = process.env[key]?.trim();
  if (value) {
    return value;
  }
  if (fallback !== undefined) {
    return fallback;
  }
  throw new Error(`${key} is required`);
}

export function intEnv(key: string, fallback: number, min = 1): number {
  const value = process.env[key];
  if (!value) {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min) {
    throw new Error(`${key} must be an integer >= ${min}`);
  }
  return parsed;
}

export function listEnv(key: string, fallback = ''): string[] {
  return env(key, fallback)
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}
