/** Plan catalog. Prices are the proposal from the product blueprint and are easy to change here. */
export type PlanId = "trial" | "starter" | "growth" | "pro";

export type LimitKey =
  | "seats"
  | "whatsappNumbers"
  | "smsNumbers"
  | "contacts"
  | "broadcastSendsPerMonth"
  | "activeAutomations"
  | "aiDraftsPerMonth";

export type FeatureKey =
  | "aiAutoReplies"
  | "aiDocumentReading"
  | "brandedPortal"
  | "customDomain"
  | "fullAnalytics"
  | "teamScorecards"
  | "customFields"
  | "customRoles"
  | "auditLog"
  | "integrations"
  | "eSignature"
  | "aiAgentMode";

export interface Plan {
  id: PlanId;
  name: string;
  priceMonthlyUsd: number;
  extraSeatUsd: number;
  limits: Record<LimitKey, number>; // Infinity = unlimited
  features: FeatureKey[];
}

const growthFeatures: FeatureKey[] = [
  "aiAutoReplies",
  "aiDocumentReading",
  "brandedPortal",
  "fullAnalytics",
  "integrations",
];

export const PLANS: Record<PlanId, Plan> = {
  starter: {
    id: "starter",
    name: "Starter",
    priceMonthlyUsd: 79,
    extraSeatUsd: 29,
    limits: {
      seats: 2,
      whatsappNumbers: 1,
      smsNumbers: 1,
      contacts: 1_000,
      broadcastSendsPerMonth: 500,
      activeAutomations: 5,
      aiDraftsPerMonth: 300,
    },
    features: [],
  },
  growth: {
    id: "growth",
    name: "Growth",
    priceMonthlyUsd: 199,
    extraSeatUsd: 25,
    limits: {
      seats: 5,
      whatsappNumbers: 2,
      smsNumbers: 2,
      contacts: 10_000,
      broadcastSendsPerMonth: 5_000,
      activeAutomations: 25,
      aiDraftsPerMonth: 2_000,
    },
    features: growthFeatures,
  },
  pro: {
    id: "pro",
    name: "Pro",
    priceMonthlyUsd: 449,
    extraSeatUsd: 19,
    limits: {
      seats: 15,
      whatsappNumbers: 5,
      smsNumbers: 5,
      contacts: Infinity,
      broadcastSendsPerMonth: 25_000,
      activeAutomations: Infinity,
      aiDraftsPerMonth: 10_000,
    },
    features: [
      ...growthFeatures,
      "customDomain",
      "teamScorecards",
      "customFields",
      "customRoles",
      "auditLog",
      "eSignature",
      "aiAgentMode",
    ],
  },
  // A 14-day trial runs on Growth features and limits.
  trial: {
    id: "trial",
    name: "Trial",
    priceMonthlyUsd: 0,
    extraSeatUsd: 0,
    limits: {
      seats: 5,
      whatsappNumbers: 1,
      smsNumbers: 1,
      contacts: 10_000,
      broadcastSendsPerMonth: 200,
      activeAutomations: 25,
      aiDraftsPerMonth: 200,
    },
    features: growthFeatures,
  },
};

export const TRIAL_DAYS = 14;

export function planLimit(plan: PlanId, key: LimitKey): number {
  return PLANS[plan].limits[key];
}

export function planHasFeature(plan: PlanId, feature: FeatureKey): boolean {
  return PLANS[plan].features.includes(feature);
}
