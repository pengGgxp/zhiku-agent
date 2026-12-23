export type AdminModelPolicy = {
  default_model: string | null;
  billing_multiplier_percent: number;
  version: number;
};

export type AdminModelPolicyWrite = Pick<AdminModelPolicy, "version"> &
  Partial<Omit<AdminModelPolicy, "version">>;

type PreferenceDraft = { defaultModel: string; multiplierPercent: string };

export function preferenceDraft(policy: AdminModelPolicy): PreferenceDraft {
  return { defaultModel: policy.default_model ?? "", multiplierPercent: String(policy.billing_multiplier_percent) };
}

export function validMultiplier(value: string) {
  return /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 10000;
}

export function preferenceUpdate(policy: AdminModelPolicy, draft: PreferenceDraft): AdminModelPolicyWrite | null {
  if (!validMultiplier(draft.multiplierPercent)) return null;
  const defaultModel = draft.defaultModel || null;
  const multiplier = Number(draft.multiplierPercent);
  const changed: AdminModelPolicyWrite = { version: policy.version };
  if (defaultModel !== policy.default_model) changed.default_model = defaultModel;
  if (multiplier !== policy.billing_multiplier_percent) changed.billing_multiplier_percent = multiplier;
  return Object.keys(changed).length > 1 ? changed : null;
}
