import type { Model } from '../../shared/gateway.ts';

export function normalizeCapabilities(row: Record<string, unknown>): Partial<Model> {
  const result = normalizeNativeCapabilities(row);
  if (row.kind === 'image') {
    if (row.image_access === 'grant' || row.signup_grant_only === true) result.imageAccess = 'grant';
    else if (row.image_access === 'catalog') result.imageAccess = 'catalog';
  }
  return result;
}

function normalizeNativeCapabilities(row: Record<string, unknown>): Partial<Model> {
  const rawCaps = row.capabilities;
  const capabilities =
    rawCaps && typeof rawCaps === 'object' && !Array.isArray(rawCaps)
      ? (rawCaps as Record<string, unknown>)
      : undefined;
  if (!capabilities) return {};

  const max =
    typeof capabilities.max_input_images === 'number' &&
    Number.isSafeInteger(capabilities.max_input_images) &&
    capabilities.max_input_images > 0
      ? capabilities.max_input_images
      : undefined;

  const grant = row.signup_grant_options;
  const grantReference = grant && typeof grant === 'object' && 'image_to_image' in grant
    && grant.image_to_image === true && 'max_input_images' in grant
    && typeof grant.max_input_images === 'number' && Number.isSafeInteger(grant.max_input_images)
    && grant.max_input_images >= 1 && (capabilities.max_input_images === undefined || max !== undefined);
  if (row.kind === 'image' && grantReference && capabilities.edits !== true) {
    return { nativeOptions: capabilities, supportsImageReference: false, supportsSignupGrantReference: true };
  }
  if (row.kind === 'image' && capabilities.edits === true) {
    return {
      nativeOptions: capabilities,
      supportsImageReference: true,
      maxInputImages: max ?? 1,
    };
  }
  if (row.kind === 'video' && max) {
    return { nativeOptions: capabilities, maxInputImages: max };
  }
  return {
    nativeOptions: capabilities,
    ...(row.kind === 'image' && capabilities.edits === false
      ? { supportsImageReference: false }
      : {}),
  };
}
