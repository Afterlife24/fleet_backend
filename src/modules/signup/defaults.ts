// Defaults for a new company: used by self sign-up (POST /signup/complete) and by `npm run user:add`.
import { withDependencies } from '../../constants/appCatalog.js';

/** Same role names as the frontend (UserRole) and the server permission table (auth/principal.ts). */
export const COMPANY_ROLE_NAMES = [
  'Security', 'Site Supervisor', 'Field Technician', 'PHI/PDI Checker', 'Workshop Coordinator', 'Workshop Manager',
  'Procurement', 'Ops Executive', 'Operations Manager', 'Sales Executive', 'Sales Manager', 'Finance',
  'Executive Manager', 'Managing Director', 'Driver', 'Operator',
] as const;

/** The owner who signs a company up. */
export const OWNER_ROLE_NAME = 'Managing Director';

/** Apps backed by the API (same set the development seed activates). */
export const COMPANY_ACTIVE_APPS: readonly string[] = [...new Set([
  'dashboard', 'fleet', 'quotation', 'lpo', 'crm', 'customer_ani', 'invoice',
  'planner', 'transport', 'gate', 'delivery_note', 'collection_note', 'mqd', 'phi',
  'branches', 'machine_models',
].flatMap(withDependencies))];

export const COMPANY_GATING_RULES = {
  requireQuote: true, requireHaSent: true, requireHaReceived: true, requireLpo: false,
  blockCreditHold: true, requireTpcValid: true, warnOverdueInspection: true,
};

/** Company settings a new company starts with (editable later in Settings). */
export const COMPANY_DEFAULTS = { timezone: 'Asia/Dubai', currencyCode: 'AED', vatRate: '0.05' } as const;
