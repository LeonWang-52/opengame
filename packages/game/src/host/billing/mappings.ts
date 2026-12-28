import type { HostMapping } from "../../../build/resolve-host.ts";

export default [
  { from: "studio/src/motion/campaignAttribution.ts", to: "./campaignAttribution.ts",
    exports: ["YEAR_END_CAMPAIGN", "campaignPlansAttribution", "campaignPricingHref", "campaignPricingUrl",
      "campaignRechargeUrl", "newCampaignEntryId", "pricingLinkTargetProps", "productCampaignSource", "publishUnlistedSource", "useBlackFridayActive"] },
  { from: "studio/src/motion/entitlementModalBus.ts", to: "./upgrade.ts",
    exports: ["hasEntitlementModalListeners", "openEntitlementModal", "markExternalCheckoutPending", "isCloudWebMode", "useCloudWebMode"] },
  { from: "studio/src/motion/entitlementAttribution.ts", to: "./attribution.ts",
    exports: ["readAccountPlan", "useCheckoutReturnRefresh", "rememberActiveTemplateAttribution", "clearActiveTemplateAttribution", "syncTemplateAttributionForProject", "resolveTemplateAttribution", "templateTrackingIds"] },
  { from: "studio/src/motion/upgradeRouting.ts", to: "./upgrade.ts", exports: ["openPlansDialogWith", "routeUpgradeClick"] },
  { from: "studio/src/motion/upgradeIntent.ts", to: "./upgrade.ts", exports: ["clearUpgradeIntent"] },
  { from: "studio/src/motion/BalanceEntry.tsx", to: "./balance.ts", exports: ["formatBalance", "quotaShare"] },
  { from: "studio/src/motion/monetization/monetizationGateBus.ts", to: "./gates.ts",
    exports: ["openMonetizationGate", "openBalanceGate", "openConcurrencyGate", "openResolutionGate", "failureCardHookId", "handleMonetizationGateError", "detectMonetizationGateFromError", "resolveWorkspaceBillingNotice"] },
  { from: "studio/src/motion/monetization/SignupGrantRescueHint.tsx", to: "./SignupGrantRescueHint.tsx",
    exports: ["SignupGrantRescueHint"] },
  { from: "studio/src/motion/monetization/MonthlyToAnnualNudgeBar.tsx", to: "./MonthlyToAnnualNudgeBar.tsx",
    exports: ["MonthlyToAnnualNudgeBar"] },
] as const satisfies readonly HostMapping[];
