// Plain values the browser apps use at run time. Kept apart from the schemas, so an app that
// needs a list of states does not download the whole validation library.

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

/** A dish is on sale unless sold out; a sold-out with an end time ends by itself. */
export const isAvailable = (dish: { sold_out: { until: string | null } | null }, now = Date.now()) =>
  !dish.sold_out || (dish.sold_out.until !== null && Date.parse(dish.sold_out.until) <= now);
