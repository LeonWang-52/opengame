/**
 * Pure validation & sanitization helpers for `@opendesignai/game-sdk/cloud`.
 * Zero Node or DOM dependencies.
 */
import type { CustomMetricChartType, CustomMetricDeclaration } from './types.ts';

export const DEFAULT_MAX_ENTRY_BYTES = 262_144; // 256 KiB
export const DEFAULT_MAX_KEYS_PER_PLAYER = 32;
export const DEFAULT_DEBOUNCE_MS = 1_500;
export const MAX_CUSTOM_METRICS_PER_GAME = 10;
export const MAX_SUMMARY_CHARS = 120;

const SLOT_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SNAKE_CASE_RE = /^[a-z][a-z0-9_]{0,47}$/;
const VALID_CHART_TYPES: ReadonlySet<CustomMetricChartType> = new Set(['line', 'funnel', 'pie']);

export function sanitizeSlotKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!SLOT_KEY_RE.test(trimmed)) return null;
  return trimmed;
}

/**
 * Strips HTML tags and control characters so summaries and display names can never
 * carry HTML/script injection into conflict cards or dashboards.
 */
export function sanitizePlainText(raw: unknown, maxLen = MAX_SUMMARY_CHARS): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const stripped = raw
    .replace(/<[^>]*>/g, '')
    .replace(/[<>]/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!stripped) return undefined;
  return stripped.slice(0, maxLen);
}

/**
 * UTF-8 byte length calculation safe across ES2019 runtimes without Node `Buffer`.
 */
export function utf8ByteLength(input: string): number {
  let bytes = 0;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export function normalizeRuntimeOrigin(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  if (/^https:\/\//i.test(trimmed) || /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/[^?#]*)?$/i.test(trimmed)) {
    return trimmed;
  }
  return null;
}

export function generateLocalId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  const ts = Date.now().toString(36);
  return `${prefix}_${ts}${rand}`;
}

export interface CustomMetricValidationResult {
  readonly valid: readonly CustomMetricDeclaration[];
  readonly errors: readonly string[];
}

/**
 * Validates SuperAgent-generated custom metric declarations against PRD 3.3 limits:
 * - Hard cap of 10 declarations per game
 * - Unique snake_case `metricKey` and `eventName`
 * - Allowed chart types: `line | funnel | pie`
 */
export function validateCustomMetricDeclarations(
  raw: unknown,
): CustomMetricValidationResult {
  if (!Array.isArray(raw)) {
    return { valid: [], errors: ['customMetrics must be an array'] };
  }
  const valid: CustomMetricDeclaration[] = [];
  const errors: string[] = [];
  const seenKeys = new Set<string>();

  if (raw.length > MAX_CUSTOM_METRICS_PER_GAME) {
    errors.push(`customMetrics exceeds hard cap of ${MAX_CUSTOM_METRICS_PER_GAME}; extra items dropped`);
  }

  for (let i = 0; i < Math.min(raw.length, MAX_CUSTOM_METRICS_PER_GAME); i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push(`item[${i}] must be an object`);
      continue;
    }
    const rec = item as Record<string, unknown>;
    const metricKey = typeof rec.metricKey === 'string' ? rec.metricKey.trim() : '';
    const eventName = typeof rec.eventName === 'string' ? rec.eventName.trim() : '';
    const title = sanitizePlainText(rec.title, 64);
    const chartType = rec.chartType as CustomMetricChartType;

    if (!SNAKE_CASE_RE.test(metricKey)) {
      errors.push(`item[${i}].metricKey must be snake_case`);
      continue;
    }
    if (seenKeys.has(metricKey)) {
      errors.push(`item[${i}].metricKey "${metricKey}" is duplicated`);
      continue;
    }
    if (!SNAKE_CASE_RE.test(eventName)) {
      errors.push(`item[${i}].eventName must be snake_case`);
      continue;
    }
    if (!title) {
      errors.push(`item[${i}].title is required`);
      continue;
    }
    if (!VALID_CHART_TYPES.has(chartType)) {
      errors.push(`item[${i}].chartType must be line | funnel | pie`);
      continue;
    }

    const groupByField = typeof rec.groupByField === 'string' && SNAKE_CASE_RE.test(rec.groupByField.trim())
      ? rec.groupByField.trim()
      : undefined;
    const steps = Array.isArray(rec.steps)
      ? rec.steps
          .map((step) => sanitizePlainText(step, 48))
          .filter((step): step is string => Boolean(step))
          .slice(0, 20)
      : undefined;

    seenKeys.add(metricKey);
    valid.push({
      metricKey,
      title,
      eventName,
      chartType,
      ...(groupByField ? { groupByField } : {}),
      ...(steps && steps.length > 0 ? { steps } : {}),
    });
  }

  return { valid, errors };
}
