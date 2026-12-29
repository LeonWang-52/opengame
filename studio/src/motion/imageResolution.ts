import { imageResolutionCapForModel, type ResolutionTier } from '../../../shared/image-resolution-cap';
import type { CloudAccountSummary } from './cloudAccountTypes';

export { exceedsResolutionCap } from '../../../shared/image-resolution-cap';

export function imageResolutionCap(account: CloudAccountSummary | null | undefined, modelId?: string): ResolutionTier | undefined {
  if (account?.state !== 'signed-in' || account.billingUnavailable) return undefined;
  return imageResolutionCapForModel(account.imageResolutionLimits, modelId);
}
