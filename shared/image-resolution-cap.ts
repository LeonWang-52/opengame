export type ResolutionTier = '1K' | '2K' | '4K';

export interface ImageResolutionLimits {
  default?: ResolutionTier;
  models?: Record<string, ResolutionTier>;
}

function isTier(value: unknown): value is ResolutionTier {
  return value === '1K' || value === '2K' || value === '4K';
}

/** The account service supplies selector hints. Unsupported values never infer a tier. */
export function parseImageResolutionLimits(raw: unknown): ImageResolutionLimits | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const limits = raw as Record<string, unknown>;
  const result: ImageResolutionLimits = {};
  if (isTier(limits.default)) result.default = limits.default;
  if (limits.models && typeof limits.models === 'object' && !Array.isArray(limits.models)) {
    const models = Object.entries(limits.models).filter((entry): entry is [string, ResolutionTier] =>
      Boolean(entry[0].trim()) && entry[0] !== '__proto__' && isTier(entry[1]));
    if (models.length) result.models = Object.fromEntries(models);
  }
  return result.default || result.models ? result : undefined;
}

export function imageResolutionCapForModel(limits?: ImageResolutionLimits, modelId?: string): ResolutionTier | undefined {
  if (modelId && limits?.models && Object.hasOwn(limits.models, modelId)) return limits.models[modelId];
  return limits?.default;
}

const RESOLUTION_RANK: Record<ResolutionTier, number> = { '1K': 1, '2K': 2, '4K': 4 };

function parseResolutionScore(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().toUpperCase();
  const kMatch = /^(\d+(?:\.\d+)?)K$/.exec(trimmed);
  if (kMatch) {
    const score = Number.parseFloat(kMatch[1]!);
    return Number.isFinite(score) && score > 0 ? score : undefined;
  }
  const dimMatch = /^(\d{3,5})\s*[X×]\s*(\d{3,5})$/.exec(trimmed);
  if (dimMatch) {
    const longest = Math.max(Number.parseInt(dimMatch[1]!, 10), Number.parseInt(dimMatch[2]!, 10));
    if (Number.isFinite(longest) && longest > 0) return longest / 1024;
  }
  return undefined;
}

export function exceedsResolutionCap(selectedResolution: unknown, cap: ResolutionTier | undefined): boolean {
  if (!cap) return false;
  const score = parseResolutionScore(selectedResolution);
  return Boolean(score !== undefined && score > RESOLUTION_RANK[cap]);
}
