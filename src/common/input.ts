import { BadRequestException } from '@nestjs/common';
import { intEnv } from '../config/env';

export function requiredString(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string') {
    throw new BadRequestException(`${field} is required`);
  }
  const normalized = value.trim();
  if (!normalized || normalized.length > maxLength) {
    throw new BadRequestException(`${field} must be between 1 and ${maxLength} characters`);
  }
  return normalized;
}

export function optionalString(value: unknown, field: string, maxLength: number): string | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  return requiredString(value, field, maxLength);
}

export function pageLimit(value: unknown): number {
  const fallback = intEnv('CHAT_DEFAULT_PAGE_LIMIT', 30);
  const max = intEnv('CHAT_MAX_PAGE_LIMIT', 100);
  if (value === undefined) {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw new BadRequestException(`limit must be between 1 and ${max}`);
  }
  return parsed;
}

export function boundedJson(value: unknown, field: string, maxBytes: number): unknown {
  if (value === undefined) {
    throw new BadRequestException(`${field} is required`);
  }
  let encoded: string;
  try {
    encoded = JSON.stringify(value);
  } catch {
    throw new BadRequestException(`${field} must be JSON serializable`);
  }
  if (Buffer.byteLength(encoded) > maxBytes) {
    throw new BadRequestException(`${field} is too large`);
  }
  return value;
}
