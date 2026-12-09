/** A dish with the least a form sends. */
export const dish = (category_id: string, name: string, more: object = {}) => ({
  category_id,
  name,
  name_hi: null,
  description: null,
  food_type: 'veg',
  short_code: null,
  tax_group_id: null,
  image_path: null,
  variants: [{ name: 'Regular', price_paise: 28000 }],
  modifier_group_ids: [],
  ...more,
});
export const category = (name: string, more: object = {}) => ({
  name,
  name_hi: null,
  tax_group_id: null,
  serve_from: null,
  serve_until: null,
  ...more,
});
