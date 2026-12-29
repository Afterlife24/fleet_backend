// What a department may do follows from the apps it is given: each app needs read and write actions on the API.
// Keys are app catalog ids (src/constants/appCatalog.ts) plus the `team` capability (members and departments).
// Every department also gets company.read (company profile, branches and apps lists are needed by every screen).
import { ACTION_CODES, type ActionCode } from '../../auth/principal.js';
import { APP_CODES } from '../../constants/appCatalog.js';

/** Not a catalog app: lets the department's members manage members and departments (users.manage). */
export const TEAM_CAPABILITY = 'team';

const FILES: ActionCode[] = ['files.read', 'files.write'];
const READ_ALL: ActionCode[] = ['customers.read', 'machines.read', 'quotations.read', 'bookings.read', 'invoices.read', 'transport.read'];

export const APP_ACTIONS: Readonly<Record<string, readonly ActionCode[]>> = {
  dashboard: ['machines.read', 'bookings.read', 'quotations.read'],
  fleet: ['machines.read', 'machines.write', ...FILES],
  cross_hire: ['machines.read', 'bookings.read'],
  planner: ['bookings.read', 'bookings.write', 'bookings.start_hire', 'machines.read', 'customers.read', 'quotations.read'],
  workshop: ['machines.read', 'machines.write'],
  job_cards: ['machines.read', 'machines.write'],
  breakdowns: ['machines.read', 'machines.write'],
  transport: ['transport.read', 'transport.write', 'bookings.read', 'machines.read', 'documents.read'],
  truck_tracking: ['transport.read'],
  job_tracking: ['transport.read', 'bookings.read'],
  board: ['bookings.read', 'machines.read', 'transport.read'],
  map: ['machines.read', 'transport.read'],
  gate: ['gate.read', 'gate.write', 'gate.approve', 'bookings.read', 'bookings.start_hire', 'machines.read', ...FILES],
  branches: [],
  machine_models: ['machines.read', 'machines.write'],
  phi: ['inspections.read', 'inspections.write', 'inspections.release_hold', 'machines.read', 'bookings.read', ...FILES],
  mandatory_checks: ['machines.read', 'machines.write', ...FILES],
  mqd: ['collection.read', 'collection.write', 'machines.read', 'bookings.read', ...FILES],
  quotation: [
    'quotations.read', 'quotations.write', 'quotations.reopen', 'hire_agreements.read', 'hire_agreements.write',
    'customers.read', 'machines.read', 'documents.read', ...FILES,
  ],
  lpo: ['lpos.read', 'lpos.write', 'quotations.read', 'hire_agreements.read', 'customers.read', ...FILES],
  delivery_note: ['documents.read', 'documents.write', 'bookings.read', 'transport.read', 'machines.read', ...FILES],
  collection_note: ['collection.read', 'collection.write', 'documents.read', 'documents.write', 'bookings.read', 'machines.read', ...FILES],
  invoice: [
    'invoices.read', 'invoices.write', 'invoices.transport_repeat', 'invoices.report_payment', 'quotations.read', 'customers.read',
    'bookings.read', 'documents.read',
  ],
  soa: ['invoices.read', 'customers.read'],
  payment_receipt: ['invoices.read', 'invoices.report_payment', 'customers.read'],
  customer_ani: ['customers.read', 'customers.write', ...FILES],
  crm: [
    'customers.read', 'customers.write', 'quotations.read', 'quotations.write', 'quotations.reopen', 'hire_agreements.read',
    'hire_agreements.write', 'lpos.read', 'lpos.write', 'machines.read', 'documents.read', ...FILES,
  ],
  reports: READ_ALL,
  tripbase: ['transport.read'],
  sales: ['customers.read', 'customers.write', 'quotations.read', 'quotations.write', 'machines.read'],
  six_sigma: READ_ALL,
  statistics: READ_ALL,
  [TEAM_CAPABILITY]: ['users.manage'],
};

/** App codes a department may hold: the catalog apps plus `team`. */
export const DEPARTMENT_APP_CODES: readonly string[] = [...APP_CODES, TEAM_CAPABILITY];

export function isDepartmentAppCode(code: string): boolean {
  return DEPARTMENT_APP_CODES.includes(code);
}

/** The actions a department with these apps gets, in ACTION_CODES order (always includes company.read). */
export function actionsForApps(appCodes: readonly string[]): ActionCode[] {
  const wanted = new Set<ActionCode>(['company.read']);
  for (const app of appCodes) for (const a of APP_ACTIONS[app] ?? []) wanted.add(a);
  return ACTION_CODES.filter((a) => wanted.has(a));
}
