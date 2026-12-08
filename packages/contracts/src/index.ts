// Request and response shapes shared by the API and the web apps.
import { z } from 'zod';

// ── Permissions ─────────────────────────────────────────────────────────────
// The database holds the same list (migration 0002); a test compares the two.
export const PERMISSIONS = [
  'dashboard.view',
  'tables.operate',
  'tables.manage',
  'menu.manage',
  'menu.availability',
  'orders.create',
  'orders.approve',
  'orders.cancel_new',
  'orders.cancel_any',
  'kitchen.update',
  'orders.serve',
  'bills.create',
  'bills.discount',
  'bills.void',
  'payments.record',
  'payments.refund',
  'shifts.operate',
  'reports.view',
  'staff.manage',
  'settings.manage',
  'subscription.manage',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

// ── Indian states (GST state codes) ─────────────────────────────────────────
export const STATES: Record<string, string> = {
  '01': 'Jammu and Kashmir',
  '02': 'Himachal Pradesh',
  '03': 'Punjab',
  '04': 'Chandigarh',
  '05': 'Uttarakhand',
  '06': 'Haryana',
  '07': 'Delhi',
  '08': 'Rajasthan',
  '09': 'Uttar Pradesh',
  '10': 'Bihar',
  '11': 'Sikkim',
  '12': 'Arunachal Pradesh',
  '13': 'Nagaland',
  '14': 'Manipur',
  '15': 'Mizoram',
  '16': 'Tripura',
  '17': 'Meghalaya',
  '18': 'Assam',
  '19': 'West Bengal',
  '20': 'Jharkhand',
  '21': 'Odisha',
  '22': 'Chhattisgarh',
  '23': 'Madhya Pradesh',
  '24': 'Gujarat',
  '26': 'Dadra and Nagar Haveli and Daman and Diu',
  '27': 'Maharashtra',
  '29': 'Karnataka',
  '30': 'Goa',
  '31': 'Lakshadweep',
  '32': 'Kerala',
  '33': 'Tamil Nadu',
  '34': 'Puducherry',
  '35': 'Andaman and Nicobar Islands',
  '36': 'Telangana',
  '37': 'Andhra Pradesh',
  '38': 'Ladakh',
};
/** Union territories without a legislature charge UTGST instead of SGST. */
export const UTGST_STATES = ['04', '26', '31', '35', '38'];

// ── Building blocks ─────────────────────────────────────────────────────────
const text = (max: number) => z.string().trim().min(1).max(max);
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((v) => v || null)
    .nullable();
const email = z.string().trim().toLowerCase().pipe(z.email().max(254));
const password = z.string().min(10, 'Use at least 10 characters').max(72);
const emailCode = z
  .string()
  .trim()
  .regex(/^\d{6}$/, 'Enter the 6 digits from the email');
const totp = z
  .string()
  .trim()
  .regex(/^\d{6}$/, 'Enter the 6 digits from your authenticator app');
export const pinSchema = z
  .string()
  .regex(/^\d{4,6}$/, 'A PIN has 4 to 6 digits')
  .refine((p) => !/^(\d)\1+$/.test(p) && !'0123456789'.includes(p) && !'9876543210'.includes(p), {
    message: 'This PIN is too easy to guess',
  });
export const idParams = z.object({ id: z.uuid() });

// ── Login ───────────────────────────────────────────────────────────────────
export const restaurantDraft = z.object({
  name: text(120),
  branch_name: text(120).default('Main'),
  state_code: z.string().refine((c) => c in STATES, 'Choose a state'),
});
export const signupBody = z.object({ email, password, full_name: text(80) });
export const signupVerifyBody = signupBody.extend({
  code: emailCode,
  /** Left out by people who were invited to an existing restaurant. */
  restaurant: restaurantDraft.optional(),
});
export const loginBody = z.object({
  email,
  password: z.string().min(1).max(72),
  totp: totp.optional(),
  restaurant_id: z.uuid().optional(),
});
export const createRestaurantBody = loginBody.omit({ restaurant_id: true }).extend({ restaurant: restaurantDraft });
export const resetRequestBody = z.object({ email });
export const resetConfirmBody = z.object({ email, code: emailCode, password, totp: totp.optional() });
export const mfaEnrolBody = z.object({ email, password: z.string().min(1).max(72) });
export const mfaConfirmBody = mfaEnrolBody.extend({ factor_id: z.uuid(), totp });
export const mfaDisableBody = mfaEnrolBody.extend({ totp });

// ── Staff ───────────────────────────────────────────────────────────────────
export const staffCreateBody = z
  .object({
    display_name: text(80),
    phone: optionalText(20).optional(),
    role_id: z.uuid(),
    branch_ids: z.array(z.uuid()).max(50),
    /** People who use a laptop or phone of their own sign in by email. */
    email: email.optional(),
    /** Floor staff sign in with a PIN on an enrolled device. */
    pin: pinSchema.optional(),
  })
  .refine((s) => Boolean(s.email) !== Boolean(s.pin), {
    message: 'Choose one way to sign in: an email address or a PIN',
    path: ['pin'],
  });
export const staffUpdateBody = z.object({
  display_name: text(80).optional(),
  phone: optionalText(20).optional(),
  role_id: z.uuid().optional(),
  branch_ids: z.array(z.uuid()).max(50).optional(),
  status: z.enum(['active', 'disabled']).optional(),
});
export const staffPinBody = z.object({ pin: pinSchema });

// ── Devices ─────────────────────────────────────────────────────────────────
export const DEVICE_KINDS = ['pos', 'waiter', 'kds'] as const;
export const enrolmentCodeBody = z.object({
  name: text(60),
  kind: z.enum(DEVICE_KINDS),
  branch_id: z.uuid(),
});
export const enrolBody = z.object({
  code: z
    .string()
    .transform((c) => c.toUpperCase().replace(/[^A-Z0-9]/g, ''))
    .pipe(z.string().length(8, 'The code has 8 characters')),
});
export const pinLoginBody = z.object({ staff_id: z.uuid(), pin: z.string().regex(/^\d{4,6}$/) });

// ── Restaurant settings ─────────────────────────────────────────────────────
export const restaurantUpdateBody = z.object({
  name: text(120).optional(),
  prices_include_tax: z.boolean().optional(),
});
export const branchUpdateBody = z.object({
  name: text(120).optional(),
  address: optionalText(400).optional(),
  phone: optionalText(20).optional(),
  fssai_number: z
    .string()
    .trim()
    .regex(/^(\d{14})?$/, 'An FSSAI licence number has 14 digits')
    .transform((v) => v || null)
    .nullable()
    .optional(),
  business_day_start: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
    .optional(),
  upi_vpa: z
    .string()
    .trim()
    .regex(/^([\w.-]{2,}@[A-Za-z]{2,})?$/, 'A UPI ID looks like name@bank')
    .transform((v) => v || null)
    .nullable()
    .optional(),
});
export const taxRegistrationBody = z
  .object({
    scheme: z.enum(['regular', 'composition', 'unregistered']),
    gstin: z
      .string()
      .trim()
      .toUpperCase()
      .transform((v) => v || null)
      .nullable(),
    legal_name: text(160),
    state_code: z.string().refine((c) => c in STATES, 'Choose a state'),
  })
  .superRefine((t, ctx) => {
    if (t.scheme === 'unregistered') {
      if (t.gstin) ctx.addIssue({ code: 'custom', path: ['gstin'], message: 'Leave empty if not registered' });
      return;
    }
    if (!t.gstin || !/^\d{2}[A-Z]{5}\d{4}[A-Z][0-9A-Z]{3}$/.test(t.gstin)) {
      ctx.addIssue({ code: 'custom', path: ['gstin'], message: 'A GSTIN has 15 characters, like 27ABCDE1234F1Z5' });
    } else if (gstinCheckCharacter(t.gstin) !== t.gstin[14]) {
      ctx.addIssue({ code: 'custom', path: ['gstin'], message: 'This GSTIN has a typing mistake' });
    } else if (!t.gstin.startsWith(t.state_code)) {
      ctx.addIssue({ code: 'custom', path: ['gstin'], message: `This GSTIN is not from ${STATES[t.state_code]}` });
    }
  });

/** The last character of a GSTIN is a checksum of the first 14. */
export function gstinCheckCharacter(gstin: string): string {
  const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const product = alphabet.indexOf(gstin.charAt(i)) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return alphabet.charAt((36 - (sum % 36)) % 36);
}

// ── Lists ───────────────────────────────────────────────────────────────────
export const auditQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  before: z
    .string()
    .regex(/^\d{1,18}$/)
    .optional(),
});
export const changesQuery = z.object({ after: z.coerce.number().int().min(0) });

// ── Platform (Super Admin) ──────────────────────────────────────────────────
export const platformRestaurantsQuery = z.object({
  search: z.string().trim().max(80).optional(),
});
export const platformStatusBody = z.object({
  status: z.enum(['active', 'suspended']),
  reason: text(300),
});
export const platformSubscriptionBody = z.object({
  plan_key: z.string().min(1).max(40),
  status: z.enum(['trialing', 'active', 'past_due', 'restricted']),
  interval: z.enum(['month', 'year']).nullable(),
  current_period_end: z.iso.datetime({ offset: true }),
  reason: text(300),
});

// ── Responses ───────────────────────────────────────────────────────────────
export type ApiError = {
  error: { code: string; message: string; details?: unknown; request_id: string };
};
export type Branch = {
  id: string;
  name: string;
  address: string | null;
  phone: string | null;
  fssai_number: string | null;
  business_day_start: string;
  upi_vpa: string | null;
  tax_registration_id: string;
};
export type Me = {
  staff: { id: string; display_name: string; role_key: string; role_name: string };
  /** Present when the person signed in by email. */
  email: string | null;
  restaurant: { id: string; name: string; prices_include_tax: boolean };
  branches: Branch[];
  permissions: Permission[];
  device: { id: string; name: string; kind: string } | null;
  subscription: {
    status: 'trialing' | 'active' | 'past_due' | 'restricted' | 'cancelled';
    plan_name: string;
    current_period_end: string;
    entitlements: Record<string, boolean | number>;
  };
};
export type StaffMember = {
  id: string;
  display_name: string;
  phone: string | null;
  role_id: string;
  role_name: string;
  status: 'invited' | 'active' | 'disabled';
  email: string | null;
  has_pin: boolean;
  branch_ids: string[];
};
export type Role = {
  id: string;
  key: string;
  name: string;
  max_discount_bps: number;
  permissions: Permission[];
  /** False when the role has more rights than the person asking. */
  can_assign: boolean;
};
export type Device = {
  id: string;
  name: string;
  kind: string;
  branch_id: string;
  last_seen_at: string | null;
  created_at: string;
};
export type DeviceHome = {
  device: { id: string; name: string; kind: string };
  restaurant_name: string;
  branch_name: string;
  staff: { id: string; display_name: string; role_name: string }[];
};
export type TaxRegistration = {
  id: string;
  scheme: 'regular' | 'composition' | 'unregistered';
  gstin: string | null;
  legal_name: string;
  state_code: string;
};
export type AuditEntry = {
  id: string;
  created_at: string;
  actor_type: string;
  actor_name: string | null;
  action: string;
  entity_type: string;
  before: unknown;
  after: unknown;
  reason: string | null;
};
export type BranchEvent = {
  seq: number;
  type: string;
  entity_id: string | null;
  payload: unknown;
};
export type PlatformRestaurant = {
  id: string;
  name: string;
  status: 'active' | 'suspended' | 'closed';
  created_at: string;
  plan_key: string | null;
  plan_name: string | null;
  subscription_status: string | null;
  interval: 'month' | 'year' | null;
  current_period_end: string | null;
};
export type Plan = { key: string; name: string; monthly_paise: number; annual_paise: number };
