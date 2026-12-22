/**
 * DI token for the ordered list of active corporate-action providers.
 *
 * Consumers inject `CorporateActionProvider[]` against this token — never a
 * concrete adapter class — so adding, removing or reordering sources is a
 * one-line change in CorporateActionsModule's `providers` array. The array's
 * ORDER is the fallback order (PART 32) and, combined with each adapter's
 * declared tier, decides which source wins a merge.
 */
export const CORPORATE_ACTION_PROVIDERS = Symbol('CORPORATE_ACTION_PROVIDERS');
