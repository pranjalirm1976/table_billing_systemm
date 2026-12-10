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
export const DEVICE_KINDS = ['pos', 'waiter', 'kds', 'print_agent'] as const;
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

// ── Menu ────────────────────────────────────────────────────────────────────
const price = z
  .number('Enter a price, like 280 or 99.50')
  .int()
  .min(0)
  .max(100_000_00, 'The highest possible price is ₹1,00,000');
const uniqueNames = <T extends { name: string }>(list: T[], ctx: z.RefinementCtx) => {
  const seen = new Set<string>();
  list.forEach(({ name }, i) => {
    const key = name.toLowerCase();
    if (seen.has(key)) ctx.addIssue({ code: 'custom', path: [i, 'name'], message: 'This name is used twice' });
    seen.add(key);
  });
};
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Enter a time, like 18:30');
const version = z.number().int().min(1);
export const FOOD_TYPES = ['veg', 'non_veg', 'egg'] as const;

export const categoryBody = z
  .object({
    name: text(80),
    name_hi: optionalText(80),
    tax_group_id: z.uuid().nullable(),
    /** Both or neither. Until may be earlier than from: 22:00 to 02:00. */
    serve_from: clock.nullable(),
    serve_until: clock.nullable(),
  })
  .refine((c) => (c.serve_from === null) === (c.serve_until === null), {
    message: 'Enter both times, or none',
    path: ['serve_until'],
  })
  .refine((c) => c.serve_from === null || c.serve_from !== c.serve_until, {
    message: 'The two times must differ',
    path: ['serve_until'],
  });
const shortCode = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9-]{0,12}$/, 'Use up to 12 letters and digits')
  .transform((v) => v || null)
  .nullable();
const variantName = text(40);
export const dishBody = z.object({
  category_id: z.uuid('Choose a category'),
  name: text(120),
  name_hi: optionalText(120),
  description: optionalText(600),
  food_type: z.enum(FOOD_TYPES, 'Choose one'),
  short_code: shortCode,
  /** Null: the category decides. */
  tax_group_id: z.uuid().nullable(),
  image_path: z.string().max(200).nullable(),
  /** A dish without sizes has one variant called 'Regular'. The first one is preselected. */
  variants: z
    .array(z.object({ id: z.uuid().optional(), name: variantName, price_paise: price }))
    .min(1, 'Enter a price')
    .max(12)
    .superRefine(uniqueNames),
  modifier_group_ids: z.array(z.uuid()).max(12),
  /** Where it is cooked in one branch. Null: the default station. */
  station: z.object({ branch_id: z.uuid(), station_id: z.uuid().nullable() }).optional(),
});
export const dishUpdateBody = dishBody.extend({ version });
const modifierGroupShape = z.object({
  name: text(80),
  min_select: z.number().int().min(0).max(20),
  max_select: z.number().int().min(1).max(20),
  options: z
    .array(z.object({ id: z.uuid().optional(), name: text(60), price_paise: price }))
    .min(1, 'Add at least one option')
    .max(40)
    .superRefine(uniqueNames),
});
const selectable = (g: z.output<typeof modifierGroupShape>, ctx: z.RefinementCtx) => {
  if (g.min_select > g.max_select)
    ctx.addIssue({ code: 'custom', path: ['max_select'], message: 'This is less than the minimum' });
  if (g.max_select > g.options.length)
    ctx.addIssue({ code: 'custom', path: ['max_select'], message: 'There are fewer options than this' });
};
export const modifierGroupBody = modifierGroupShape.superRefine(selectable);
export const modifierGroupUpdateBody = modifierGroupShape.extend({ version }).superRefine(selectable);
export const menuQuery = z.object({ branch_id: z.uuid() });
export const sortOrderBody = z.object({
  kind: z.enum(['categories', 'dishes']),
  ids: z.array(z.uuid()).min(1).max(1000),
});
export const categoryStationBody = z.object({ branch_id: z.uuid(), station_id: z.uuid().nullable() });
export const availabilityBody = z.object({ state: z.enum(['available', 'sold_out_today', 'sold_out']) });
export const availabilityParams = z.object({ id: z.uuid(), itemId: z.uuid() });
export const importBody = z.object({
  dishes: z
    .array(
      z.object({
        category: text(80),
        name: text(120),
        name_hi: optionalText(120),
        description: optionalText(600),
        short_code: shortCode,
        food_type: z.enum(FOOD_TYPES),
        variants: z
          .array(z.object({ name: variantName, price_paise: price }))
          .min(1)
          .max(12)
          .superRefine(uniqueNames),
      }),
    )
    .min(1)
    .max(1000, 'Import at most 1,000 dishes at once'),
});

// ── Taxes ───────────────────────────────────────────────────────────────────
const date = z.iso.date('Choose a date');
export const taxRateBody = z.object({
  /** GST is charged half as CGST and half as SGST. */
  kind: z.enum(['gst', 'vat']),
  rate_bps: z.number('Enter a rate, like 5 or 2.5').int().min(0).max(10_000, 'A rate is at most 100'),
  effective_from: date,
});
export const taxGroupBody = z.object({
  name: text(60),
  hsn_sac: z
    .string()
    .trim()
    .regex(/^(\d{4}|\d{6}|\d{8})?$/, 'An HSN or SAC code has 4, 6 or 8 digits')
    .transform((v) => v || null)
    .nullable(),
});
export const taxGroupCreateBody = taxGroupBody.extend({ rate: taxRateBody });
export const taxGroupUpdateBody = taxGroupBody.partial().extend({ is_default: z.literal(true).optional() });

// ── Kitchen stations ────────────────────────────────────────────────────────
export const stationBody = z.object({
  branch_id: z.uuid(),
  name: text(40),
  late_after_minutes: z.number('Enter minutes').int().min(1, 'At least 1 minute').max(240),
});
export const stationUpdateBody = stationBody
  .omit({ branch_id: true })
  .partial()
  .extend({ is_default: z.literal(true).optional(), is_active: z.literal(false).optional() });

// ── Tables ──────────────────────────────────────────────────────────────────
const tableLabel = z.string().trim().min(1, 'Enter a name or number').max(12, 'At most 12 characters');
const seats = z.number('Enter a number').int().min(1, 'At least 1').max(100);
export const areaBody = z.object({ branch_id: z.uuid(), name: text(40) });
export const areaUpdateBody = areaBody.omit({ branch_id: true });
export const tablesCreateBody = z.object({
  branch_id: z.uuid(),
  area_id: z.uuid().nullable(),
  seats,
  labels: z.array(tableLabel).min(1).max(100, 'Add at most 100 tables at once'),
});
export const tableUpdateBody = z.object({
  label: tableLabel.optional(),
  seats: seats.optional(),
  area_id: z.uuid().nullable().optional(),
});
export const MANUAL_STATUSES = ['none', 'reserved', 'cleaning', 'blocked'] as const;
export const manualStatusBody = z.object({ status: z.enum(MANUAL_STATUSES) });
const guestCount = z.number('Enter a number').int().min(1).max(200);
export const seatBody = z.object({ guest_count: guestCount });
export const sessionUpdateBody = z.object({ guest_count: guestCount });
export const transferBody = z.object({
  /** Only needed when the party sits at several tables. */
  from_table_id: z.uuid().nullable(),
  to_table_id: z.uuid(),
});
/** `session_id` is the visit the waiter saw at that table, or null if it looked free. */
export const mergeBody = z.object({ table_id: z.uuid(), session_id: z.uuid().nullable() });
export const releaseBody = z.object({ table_id: z.uuid() });

// ── QR ordering ─────────────────────────────────────────────────────────────
export const APPROVAL_MODES = ['approve_first', 'approve_all', 'auto'] as const;
export const qrOrderingBody = z.object({
  enabled: z.boolean().optional(),
  approval_mode: z.enum(APPROVAL_MODES).optional(),
  /** A larger order waits for staff, whatever the mode. */
  max_order_paise: z.number('Enter an amount').int().min(100_00, 'At least ₹100').max(1_000_000_00).optional(),
  /** 0 ends a pause. */
  pause_minutes: z.number().int().min(0).max(720).optional(),
});
export const qrParams = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{22,64}$/) });

// ── Orders ──────────────────────────────────────────────────────────────────
const orderLines = (most: number) =>
  z
    .array(
      z.object({
        variant_id: z.uuid(),
        quantity: z.number().int().min(1).max(most, `At most ${most} of one dish`),
        option_ids: z.array(z.uuid()).max(40),
        instructions: optionalText(200),
      }),
    )
    .min(1, 'Choose something first')
    .max(40, 'At most 40 different dishes in one order');
export const guestOrderBody = z.object({
  /** Made once per cart. Sending it again returns the first order. */
  client_request_id: z.uuid(),
  items: orderLines(20),
  /** What the guest saw. Never used as a price. */
  expected_total_paise: z.number().int().min(0),
  confirm_repeat: z.boolean(),
});
/** From a waiter's phone or the till, possibly some time after it was taken. */
export const waiterOrderBody = z.object({
  client_request_id: z.uuid(),
  table_id: z.uuid(),
  /** The visit the waiter saw at that table, or null if it looked free. */
  session_id: z.uuid().nullable(),
  guest_count: guestCount.nullable(),
  items: orderLines(99),
  /** An age, not a time: clocks of cheap phones are often wrong. */
  taken_seconds_ago: z.number().int().min(0).max(86_400),
  /** Who took it, when someone else is signed in by the time it can be sent. */
  taken_by: z.uuid().nullable(),
});
/** A manager confirms one action by typing their PIN on the device of the person asking. */
const approval = z.object({ staff_id: z.uuid(), pin: z.string().regex(/^\d{4,6}$/, 'A PIN has 4 to 6 digits') });
export const approvalBody = z.object({ approval: approval.optional() });
export const cancelOrderBody = approvalBody.extend({ reason: text(120) });
export const cancelItemBody = cancelOrderBody.extend({ quantity: z.number().int().min(1).max(99) });
export const orderHistoryQuery = z.object({
  /** Today when left out. */
  date: z.iso.date().optional(),
  before: z.coerce.number().int().min(1).optional(),
});
export const approveBody = z.object({ order_ids: z.array(z.uuid()).min(1).max(50) });
export const rejectBody = z.object({ reason: text(120) });
export const SERVICE_KINDS = ['call_waiter', 'request_bill'] as const;
export const serviceRequestBody = z.object({ kind: z.enum(SERVICE_KINDS) });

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
  /** ending: a trial or plan that ends within 7 days. */
  filter: z.enum(['trialing', 'active', 'past_due', 'restricted', 'ending', 'suspended']).optional(),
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

export type FoodType = (typeof FOOD_TYPES)[number];
export type MenuCategory = {
  id: string;
  name: string;
  name_hi: string | null;
  tax_group_id: string | null;
  serve_from: string | null;
  serve_until: string | null;
};
export type Dish = {
  id: string;
  version: number;
  category_id: string;
  name: string;
  name_hi: string | null;
  description: string | null;
  food_type: FoodType;
  short_code: string | null;
  tax_group_id: string | null;
  image_path: string | null;
  image_url: string | null;
  variants: { id: string; name: string; price_paise: number }[];
  modifier_group_ids: string[];
  station_id: string | null;
  /** Null: available. `until` null: sold out until someone changes it. */
  sold_out: { until: string | null } | null;
};
export type ModifierGroup = {
  id: string;
  version: number;
  name: string;
  min_select: number;
  max_select: number;
  options: { id: string; name: string; price_paise: number }[];
};
/** In display order. */
export type Menu = { categories: MenuCategory[]; dishes: Dish[]; modifier_groups: ModifierGroup[] };
export type TaxRate = { kind: 'gst' | 'vat'; rate_bps: number; effective_from: string };
export type TaxGroup = {
  id: string;
  name: string;
  hsn_sac: string | null;
  is_default: boolean;
  /** Null when no rate has started yet. */
  current: TaxRate | null;
  planned: TaxRate | null;
  /** The newest rate is planned, or was entered less than a day ago. */
  can_withdraw: boolean;
};
export type Station = { id: string; name: string; late_after_minutes: number; is_default: boolean };
export type TableStatus = 'available' | 'occupied' | 'billing' | 'reserved' | 'cleaning' | 'blocked';
export type FloorTable = {
  id: string;
  area_id: string | null;
  label: string;
  seats: number;
  status: TableStatus;
  session: { id: string; opened_at: string; guest_count: number | null; total_paise: number } | null;
  /** Guests' orders that wait for a person. */
  waiting: { order_ids: string[]; total_paise: number } | null;
  requests: { id: string; kind: ServiceKind }[];
};
export type Floor = { areas: { id: string; name: string }[]; tables: FloorTable[] };

export type ServiceKind = (typeof SERVICE_KINDS)[number];
export type OrderStatus = 'pending_approval' | 'confirmed' | 'rejected' | 'cancelled';
export type OrderItem = {
  id: string;
  name: string;
  /** Null when the dish has only one size. */
  size: string | null;
  food_type: FoodType;
  /** Without the cancelled ones. */
  quantity: number;
  cancelled: { quantity: number; reason: string } | null;
  options: string[];
  instructions: string | null;
  total_paise: number;
  /** How far the kitchen is with it. */
  status: PrepStatus;
};
export type Order = {
  id: string;
  order_no: number;
  status: OrderStatus;
  status_reason: string | null;
  placed_at: string;
  total_paise: number;
  items: OrderItem[];
};
/** `table` names all tables of the party, like "4 + 5". */
export type StaffOrder = Order & {
  table: string;
  source: 'qr' | 'waiter';
  decided_by: string | null;
  /** The waiter, for orders that did not come from a guest's phone. */
  taken_by: string | null;
};
export type ServiceRequest = { id: string; kind: ServiceKind; table: string; created_at: string };
/** Cooked and waiting to be carried to the table. */
export type ReadyTicket = {
  id: string;
  ticket_no: number;
  table: string;
  station: string;
  ready_at: string;
  items: { name: string; quantity: number }[];
};
export type Inbox = { waiting: StaffOrder[]; requests: ServiceRequest[]; ready: ReadyTicket[] };
/** Newest first. `next` continues with older ones. */
export type OrderHistory = { date: string; orders: StaffOrder[]; next: number | null };
export type Approver = { id: string; display_name: string; role_name: string };
export type WaiterOrderResult = { order_id: string; order_no: number; session_id: string };

export type QrOrdering = {
  enabled: boolean;
  approval_mode: (typeof APPROVAL_MODES)[number];
  max_order_paise: number;
  paused_until: string | null;
  /** Whether guests can order at this moment, and if not, why. */
  state: 'open' | 'off' | 'plan' | 'paused' | 'offline';
  /** Null for people who may not see them. */
  codes: { table_id: string; label: string; area_id: string | null; url: string }[] | null;
};

// What a guest's phone gets. Deliberately less than staff see.
export type GuestDish = {
  id: string;
  name: string;
  name_hi: string | null;
  description: string | null;
  food_type: FoodType;
  image_url: string | null;
  available: boolean;
  variants: { id: string; name: string; price_paise: number }[];
  choices: {
    id: string;
    name: string;
    min_select: number;
    max_select: number;
    options: { id: string; name: string; price_paise: number }[];
  }[];
};
export type GuestMenu = {
  categories: { id: string; name: string; name_hi: string | null; served: string | null; dishes: GuestDish[] }[];
};
export type GuestVisit = {
  table: string;
  can_order: boolean;
  /** Null until this phone has ordered. */
  status: 'open' | 'billing' | 'closed' | null;
  orders: (Order & { mine: boolean; waiting_seconds: number })[];
  total_paise: number;
  requests: ServiceKind[];
};
export type GuestHome = {
  restaurant: string;
  /** Tax comes on top of the menu prices. */
  tax_added: boolean;
  menu: GuestMenu;
  visit: GuestVisit;
};

/** Whether a category is served at `now`, a time like '18:30'. From 22:00 to 02:00 passes midnight. */
export function isServed(category: Pick<MenuCategory, 'serve_from' | 'serve_until'>, now: string) {
  const { serve_from: from, serve_until: until } = category;
  if (!from || !until) return true;
  return from < until ? from <= now && now < until : now >= from || now < until;
}

/** True when a dish can be ordered now. A dish that is sold out for today returns by itself. */
export const isAvailable = (dish: Pick<Dish, 'sold_out'>, now = Date.now()) =>
  !dish.sold_out || (dish.sold_out.until !== null && Date.parse(dish.sold_out.until) <= now);

// ── Kitchen ─────────────────────────────────────────────────────────────────
export const PREP_STATUSES = ['new', 'accepted', 'preparing', 'ready', 'served', 'cancelled'] as const;
export type PrepStatus = (typeof PREP_STATUSES)[number];
/** The steps a ticket can be moved to. "accepted" is skipped by the kitchen screen. */
export const ADVANCE_TO = ['preparing', 'ready', 'served'] as const;

export const kitchenQuery = z.object({ branch_id: z.uuid(), station_id: z.uuid().optional() });

/** Who can confirm with a PIN: managers who may take dishes back, give a big discount or void a bill. */
export const approversQuery = z.object({
  permission: z
    .enum(['orders.cancel_any', 'bills.discount', 'bills.void', 'payments.refund'])
    .default('orders.cancel_any'),
});
export const advanceBody = z.object({
  /** Where the dishes go. Dishes already there or further stay as they are. */
  to: z.enum(ADVANCE_TO),
  /** Only these dishes of the ticket; all of them when left out. */
  item_ids: z.array(z.uuid()).min(1).max(99).optional(),
});
export const cannotMakeBody = z.object({ sold_out: z.boolean() });
export const kitchenSettingsBody = z.object({ one_tap: z.boolean() });

export type KitchenItem = {
  id: string;
  name: string;
  size: string | null;
  food_type: FoodType;
  options: string[];
  instructions: string | null;
  /** Still to make, without the cancelled ones. */
  quantity: number;
  cancelled_quantity: number;
  status: PrepStatus;
};
export type KitchenTicket = {
  id: string;
  ticket_no: number;
  order_no: number;
  station_id: string;
  station: string;
  table: string;
  /** The waiter who took it; null for a guest's own order. */
  taken_by: string | null;
  status: PrepStatus;
  created_at: string;
  ready_at: string | null;
  /** Until then the last tap can be taken back. */
  undo_until: string | null;
  items: KitchenItem[];
};
export type KitchenBoard = {
  one_tap: boolean;
  /** Oldest first: new, started and ready ones that nobody has carried out yet. */
  tickets: KitchenTicket[];
};

// ── Printing ────────────────────────────────────────────────────────────────
export const PAPER_WIDTHS = [58, 80] as const;
const printerAddress = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9.-]{1,253}(:\d{1,5})?$/, "Enter the printer's address, like 192.168.1.50 or 192.168.1.50:9100");
export const printerBody = z.object({
  branch_id: z.uuid(),
  name: text(60),
  address: printerAddress,
  paper_mm: z.union([z.literal(58), z.literal(80)]),
  /** Null: the printer for bills (Phase 6). */
  station_id: z.uuid().nullable(),
});
export const printerUpdateBody = printerBody
  .omit({ branch_id: true })
  .partial()
  .extend({ is_active: z.literal(false).optional() });

export type Printer = {
  id: string;
  name: string;
  address: string;
  paper_mm: 58 | 80;
  station_id: string | null;
  /** Jobs that have not printed yet, and those that could not be printed. */
  waiting: number;
  failed: number;
  last_error: string | null;
  last_printed_at: string | null;
};
export type PrintAgent = { id: string; name: string; last_seen_at: string | null };
export type Printing = { printers: Printer[]; agents: PrintAgent[] };

/** One line on the paper. Printers get text only; the agent turns it into printer commands. */
export type PrintLine =
  | { text: string; big?: boolean; bold?: boolean; center?: boolean; right?: string }
  | { rule: true };
export type AgentJob = {
  id: string;
  address: string;
  paper_mm: 58 | 80;
  /** Printed already once, as far as anyone knows: the paper says DUPLICATE. */
  duplicate: boolean;
  lines: PrintLine[];
};
export const agentJobsQuery = z.object({ wait: z.coerce.number().int().min(0).max(30).default(0) });
export const agentResultBody = z.object({
  ok: z.boolean(),
  error: z.string().trim().max(200).optional(),
});

// ── Bills ───────────────────────────────────────────────────────────────────
export const DOCUMENT_TYPES = ['tax_invoice', 'bill_of_supply', 'receipt'] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];
export const PAYMENT_METHODS = ['cash', 'upi', 'card', 'other'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

const paise = z.number().int().min(0).max(100_000_000_00);
const gstin = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]{3}$/, 'A GSTIN has 15 characters, like 29ABCDE1234F1Z5');

export const billDiscountBody = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('percent'), value: z.number().int().min(1).max(10_000), reason: text(120) }),
  z.object({ kind: z.literal('fixed'), value: paise.min(1), reason: text(120) }),
]);
const billPart = z.object({
  items: z
    .array(z.object({ order_item_id: z.uuid(), quantity: z.number().int().min(1).max(99) }))
    .min(1, 'Choose at least one dish')
    .max(200),
});
export const billPreviewBody = z.object({
  /** One bill for everything not billed yet, or one bill per part (split by dish). */
  mode: z.enum(['single', 'by_item']).default('single'),
  parts: z.array(billPart).min(1).max(20).optional(),
  discount: billDiscountBody.nullable().optional(),
  buyer: z
    .object({ name: text(120), gstin: gstin.nullable() })
    .nullable()
    .optional(),
});
export const issueBillsBody = billPreviewBody.extend({
  /** What the cashier saw. If the table changed since, nothing is issued. */
  expected_total_paise: paise,
  print: z.boolean().default(true),
});
/** Closing with dishes unbilled or money unpaid needs a manager and a reason. */
export const closeSessionBody = z.object({ unpaid_reason: text(120).optional() });
export const voidBillBody = z.object({
  reason: text(120),
  /** Issue a new bill at once, with a new number, for the same dishes. */
  reissue: z.boolean().default(false),
});
/** Gives back dishes of an issued bill, and usually the money for them in the same step. */
export const creditNoteBody = z.object({
  reason: text(120),
  items: z
    .array(z.object({ bill_item_id: z.uuid(), quantity: z.number().int().min(1).max(99) }))
    .min(1, 'Choose at least one dish')
    .max(200),
  /** Hand the money back from this payment. Without it, the bill shows a refund still owed. */
  refund_payment_id: z.uuid().nullable().default(null),
  print: z.boolean().default(true),
});
// ── Payment gateway ─────────────────────────────────────────────────────────
export const PAYMENT_PROVIDERS = ['razorpay', 'fake'] as const;
export const paymentAccountBody = z.object({
  provider: z.enum(PAYMENT_PROVIDERS),
  key_id: z.string().trim().min(1, 'Enter the key id').max(80),
  key_secret: z.string().trim().min(8, 'Enter the key secret').max(200),
  webhook_secret: z.string().trim().min(8, 'Enter the webhook secret').max(200),
});
export type PaymentAccount = {
  id: string;
  provider: (typeof PAYMENT_PROVIDERS)[number];
  key_id: string;
  is_active: boolean;
  /** Paste this into the gateway's dashboard. */
  webhook_url: string;
  created_at: string;
};
export const paymentQrBody = z.object({ amount_paise: paise.min(1, 'Enter the amount') });
export type GatewayQr = { payment_id: string; upi: string; amount_paise: number; expires_at: string };
/** Tests and demonstrations: a guest pays the fake gateway's QR. Not in production. */
export const fakePayBody = z.object({ amount_paise: paise.min(1).optional(), deliver: z.boolean().default(true) });
/** A QR of the fake gateway, or "latest": the newest one still open. */
export const fakeQrParams = z.object({ qr: z.string().regex(/^(latest|qr_fake_\w{6,40})$/) });

/** The guest's phone, for a WhatsApp message. Ten digits, with or without +91. */
export const shareBillBody = z.object({
  phone: z
    .string()
    .trim()
    .transform((v) => v.replace(/[\s-]/g, ''))
    .pipe(z.string().regex(/^(\+?91)?[6-9]\d{9}$/, 'A mobile number has 10 digits'))
    .nullable()
    .optional(),
});
export type BillShare = { url: string; pdf_url: string; whatsapp_text: string; whatsapp_url: string };
/** The receipt a guest opens from the link: the printed bill, and any credit notes after it. */
export type Receipt = {
  restaurant: string;
  doc_number: string;
  total_paise: number;
  issued_at: string;
  lines: PrintLine[];
  pdf_url: string;
};

/** What a credit note would give back, before anyone confirms it. */
export const creditPreviewBody = creditNoteBody.pick({ items: true });
/** Bills of one business day, newest first; or one bill by its number, any day. */
export const billsQuery = z.object({
  branch_id: z.uuid(),
  date: z.iso.date().optional(),
  number: z.string().trim().max(16).optional(),
});
/** Money handed back without a new credit note: a refund still owed, or a payment made twice. */
export const refundBody = z.object({ amount_paise: paise.min(1, 'Enter the amount'), reason: text(120) });

export type BillTaxLine = { component: string; rate_bps: number; taxable_paise: number; amount_paise: number };
export type BillItem = {
  id: string;
  order_item_id: string;
  description: string;
  quantity: number;
  unit_price_paise: number;
  gross_paise: number;
  discount_paise: number;
  taxable_paise: number;
  /** Given back on credit notes. Always 0 on a preview. */
  credited_quantity: number;
};
export type BillTotalsView = {
  doc_type: DocumentType;
  items: BillItem[];
  taxes: BillTaxLine[];
  items_paise: number;
  discount_paise: number;
  taxable_paise: number;
  tax_paise: number;
  round_off_paise: number;
  total_paise: number;
};
export type Payment = {
  id: string;
  method: PaymentMethod;
  status: 'initiated' | 'pending' | 'succeeded' | 'failed' | 'cancelled';
  verification: 'none' | 'staff' | 'gateway';
  amount_paise: number;
  tip_paise: number;
  cash_tendered_paise: number | null;
  reference: string | null;
  recorded_by: string | null;
  created_at: string;
  /** Paid twice, or paid after the bill was settled another way: to be handed back. */
  is_excess: boolean;
  /** What can still be handed back from this payment. */
  refundable_paise: number;
};
export type CreditNote = {
  id: string;
  doc_number: string;
  reason: string;
  issued_at: string;
  issued_by: string | null;
  items: { bill_item_id: string; description: string; quantity: number; taxable_paise: number }[];
  taxes: BillTaxLine[];
  taxable_paise: number;
  tax_paise: number;
  round_off_paise: number;
  total_paise: number;
};
export type Refund = {
  id: string;
  payment_id: string;
  credit_note_id: string | null;
  method: PaymentMethod;
  amount_paise: number;
  reason: string;
  by: string | null;
  created_at: string;
};
export type Bill = BillTotalsView & {
  id: string;
  status: 'issued' | 'void';
  doc_number: string;
  table: string;
  table_session_id: string | null;
  issued_at: string;
  issued_by: string | null;
  discount_reason: string | null;
  buyer_name: string | null;
  buyer_gstin: string | null;
  /** Received and kept: payments less refunds. */
  paid_paise: number;
  /** Total less credit notes less what was paid. Never below zero. */
  due_paise: number;
  credited_paise: number;
  refunded_paise: number;
  /** Credit notes gave back more than was refunded: money the guest is still owed. */
  refund_due_paise: number;
  payments: Payment[];
  credit_notes: CreditNote[];
  refunds: Refund[];
  void_reason: string | null;
  replaces_bill_id: string | null;
};
export type BillPreview = { bills: BillTotalsView[]; total_paise: number; unbilled: number };
export type SessionBills = {
  bills: Bill[];
  /** Dishes served and not on any bill yet. */
  unbilled_items: number;
  unbilled_paise: number;
};

// ── Payments and cash shifts ────────────────────────────────────────────────
export const paymentBody = z
  .object({
    id: z.uuid(),
    method: z.enum(PAYMENT_METHODS),
    amount_paise: paise.min(1, 'Enter the amount'),
    tip_paise: paise.default(0),
    /** Cash: what the guest handed over. The change is worked out from it. */
    cash_tendered_paise: paise.nullable().optional(),
    /** UPI reference or card slip number, to check against the bank later. */
    reference: z.string().trim().max(60).nullable().optional(),
  })
  .refine((p) => p.method !== 'cash' || (p.cash_tendered_paise ?? 0) >= p.amount_paise + p.tip_paise, {
    message: 'The cash handed over is less than the amount',
    path: ['cash_tendered_paise'],
  });
export const openShiftBody = z.object({ opening_float_paise: paise });
export const cashMovementBody = z.object({
  /** Positive: put into the drawer. Negative: taken out. */
  amount_paise: z
    .number()
    .int()
    .min(-100_000_00)
    .max(100_000_00)
    .refine((v) => v !== 0, 'Enter an amount'),
  reason: text(120),
});
export const closeShiftBody = z.object({
  counted_cash_paise: paise,
  note: z.string().trim().max(300).nullable().optional(),
});
export type CashShift = {
  id: string;
  device: string;
  opened_by: string;
  opened_at: string;
  opening_float_paise: number;
  cash_sales_paise: number;
  cash_tips_paise: number;
  movements_paise: number;
  /** Float + cash sales + tips + movements. */
  expected_cash_paise: number;
  counted_cash_paise: number | null;
  closed_at: string | null;
  closed_by: string | null;
  closing_note: string | null;
};

// ── Reports, dashboard, feedback ──

export const REPORTS = [
  'sales',
  'items',
  'hours',
  'tables',
  'staff',
  'payments',
  'discounts',
  'sources',
  'gst',
  'leakage',
  'feedback',
] as const;
export type ReportName = (typeof REPORTS)[number];
export const reportParams = z.object({ name: z.enum(REPORTS) });
/** Business days, both included. At most a year and a day, so 1 April to 1 April fits. */
export const reportQuery = z
  .object({
    branch_id: z.uuid(),
    from: z.iso.date(),
    to: z.iso.date(),
    format: z.enum(['json', 'csv']).default('json'),
  })
  .refine((q) => q.from <= q.to, { message: 'The first day must come before the last', path: ['to'] })
  .refine((q) => Date.parse(q.to) - Date.parse(q.from) <= 366 * 86_400_000, {
    message: 'Choose at most a year',
    path: ['from'],
  });
export type ReportCell = string | number | null;
export type ReportColumn = {
  key: string;
  label: string;
  /** paise: money; int: a count; date: YYYY-MM-DD; time: an ISO timestamp; percent: 0–100. */
  kind: 'text' | 'int' | 'paise' | 'date' | 'time' | 'percent' | 'minutes' | 'rating';
};
export type ReportSection = {
  title: string;
  note?: string;
  columns: ReportColumn[];
  rows: Record<string, ReportCell>[];
  /** The sum of the rows, where a sum means something. */
  total?: Record<string, ReportCell>;
};
export type Report = {
  name: ReportName;
  title: string;
  branch: string;
  from: string;
  to: string;
  sections: ReportSection[];
};

export const dashboardQuery = z.object({ branch_id: z.uuid() });
export type Dashboard = {
  business_date: string;
  /** Today so far, and the same weekday last week up to the same time. */
  today: DashboardDay;
  last_week: DashboardDay;
  /** The last 30 days before today, oldest first, from the daily summaries. */
  days: { date: string; total_paise: number; bills: number }[];
  attention: {
    waiting_orders: number;
    open_calls: number;
    failed_prints: number;
    unpaid_bills: { id: string; number: string; table: string | null; due_paise: number }[];
    /** Drawers still open from an earlier day. */
    old_drawers: number;
    /** Money to hand back: credit notes not refunded yet, payments made twice. */
    owed_back_paise: number;
  };
  open_tables: number;
  guests_now: number;
  /** Orders on tables not billed yet. */
  running_paise: number;
  selling: { name: string; quantity: number; paise: number }[];
  leaking: {
    voids: number;
    voids_paise: number;
    discounts_paise: number;
    cancelled_after_start: number;
    cancelled_after_start_paise: number;
    unpaid_closes: number;
    credit_notes_paise: number;
    reprints: number;
  };
  recent_payments: { id: string; at: string; method: string; amount_paise: number; table: string | null }[];
};
export type DashboardDay = {
  total_paise: number;
  bills: number;
  orders: number;
  qr_orders: number;
  guests: number;
  paid_paise: number;
};

export const feedbackBody = z.object({
  rating: z.number().int().min(1).max(5),
  comment: z.string().trim().max(1000).nullable().default(null),
});

// ── Running the platform (Phase 7) ──────────────────────────────────────────
export const SUBSCRIPTION_METHODS = ['upi', 'bank_transfer', 'card', 'cheque', 'cash'] as const;
/** A renewal paid outside the app: the plan runs to period_end from the old end or today. */
export const platformPaymentBody = z.object({
  plan_key: z.string().min(1).max(40),
  interval: z.enum(['month', 'year']),
  amount_paise: z.number().int().min(1).max(100_000_000_00),
  tax_paise: z.number().int().min(0).max(100_000_000_00),
  method: z.enum(SUBSCRIPTION_METHODS),
  reference: z.string().trim().max(80).nullable().default(null),
  period_end: z.iso.datetime({ offset: true }),
});
export const planKeyParams = z.object({ key: z.string().regex(/^[a-z_]{1,40}$/) });
/** A price change is a new version: restaurants already on the plan keep theirs. */
export const planVersionBody = z.object({
  name: text(60),
  monthly_paise: z.number().int().min(0).max(100_000_000_00),
  annual_paise: z.number().int().min(0).max(100_000_000_00),
  entitlements: z.record(z.string().regex(/^[a-z_]{1,40}$/), z.union([z.boolean(), z.number().int().min(0)])),
});
export const TICKET_STATUSES = ['open', 'waiting', 'resolved'] as const;
export const supportTicketBody = z.object({
  subject: text(120),
  body: text(5000),
  priority: z.enum(['normal', 'urgent']).default('normal'),
});
export const supportMessageBody = z.object({ body: text(5000) });
export const ticketStatusBody = z.object({ status: z.enum(TICKET_STATUSES) });
export const platformTicketsQuery = z.object({ status: z.enum(TICKET_STATUSES).optional() });
/** The owner lets support look for a few hours; it ends by itself. */
export const supportAccessBody = z.object({
  reason: text(300),
  hours: z.number().int().min(1).max(24),
});
export const platformAuditQuery = z.object({
  restaurant_id: z.uuid().optional(),
  before: z
    .string()
    .regex(/^\d{1,18}$/)
    .optional(),
});

export type SupportTicket = {
  id: string;
  restaurant_id: string;
  restaurant_name?: string;
  subject: string;
  status: (typeof TICKET_STATUSES)[number];
  priority: 'normal' | 'urgent';
  opened_by: string | null;
  created_at: string;
  updated_at: string;
  messages_count: number;
  /** Who wrote last: a ticket waits on whoever did not. */
  last_from_platform: boolean;
};
export type SupportMessage = {
  id: string;
  from_platform: boolean;
  author_name: string;
  body: string;
  created_at: string;
};
export type SupportAccess = {
  id: string;
  reason: string;
  granted_by: string;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
};
export type SubscriptionPayment = {
  id: string;
  amount_paise: number;
  tax_paise: number;
  status: string;
  method: string | null;
  reference: string | null;
  period_start: string;
  period_end: string;
  created_at: string;
};
export type Reminder = {
  id: string;
  restaurant_id: string;
  restaurant_name?: string;
  kind: 'expiry_7' | 'expiry_3' | 'expiry_1';
  to_email: string;
  subject: string;
  created_at: string;
  sent_at: string | null;
  error: string | null;
};
export type MySubscription = {
  plan_key: string;
  plan_name: string;
  status: Me['subscription']['status'];
  interval: 'month' | 'year' | null;
  current_period_start: string;
  current_period_end: string;
  entitlements: Record<string, boolean | number>;
  payments: SubscriptionPayment[];
  reminders: Reminder[];
};
export type PlatformToday = {
  ending: PlatformRestaurant[];
  past_due: PlatformRestaurant[];
  restricted: PlatformRestaurant[];
  new_restaurants: PlatformRestaurant[];
  tickets: SupportTicket[];
  unsent_reminders: Reminder[];
  /** Restaurants that signed up a week or more ago and have not billed yet. */
  stuck: (PlatformRestaurant & { step: string })[];
};
export type Onboarding = {
  tables: number;
  dishes: number;
  staff: number;
  devices: number;
  first_order_at: string | null;
  first_bill_at: string | null;
  last_order_at: string | null;
  owner_name: string | null;
  owner_email: string | null;
  owner_phone: string | null;
};
export type PlatformProfile = {
  restaurant: PlatformRestaurant;
  onboarding: Onboarding;
  usage: { date: string; orders: number; qr_orders: number; bills: number; devices: number }[];
  payments: SubscriptionPayment[];
  tickets: SupportTicket[];
  access: (SupportAccess & { active: boolean })[];
  reminders: Reminder[];
};
export type PlatformPlan = Plan & {
  id: string;
  version: number;
  created_at: string;
  entitlements: Record<string, boolean | number>;
  restaurants: number;
};
export type PlatformAnalytics = {
  /** Monthly recurring revenue: yearly plans count as a twelfth. */
  mrr_paise: number;
  by_status: { status: string; count: number }[];
  by_plan: { plan_key: string; plan_name: string; count: number; mrr_paise: number }[];
  signups: { month: string; count: number }[];
  /** Trials that ended in the month, and how many became paying. */
  conversion: { month: string; ended: number; paid: number }[];
  usage: { date: string; restaurants: number; orders: number; qr_orders: number; bills: number }[];
  collected: { month: string; amount_paise: number }[];
};
export type PlatformAuditEntry = {
  id: string;
  created_at: string;
  admin: string | null;
  restaurant_id: string;
  restaurant_name: string | null;
  action: string;
  before: unknown;
  after: unknown;
  reason: string | null;
};
