import { describe, expect, it } from 'vitest';
import { parseMenu, parseRupees } from './index.ts';

const short = (rows: Parameters<typeof parseMenu>[0]) =>
  parseMenu(rows).dishes.map(
    (d) =>
      `${d.category}: ${d.name} [${d.food_type}] ${d.variants.map((v) => `${v.name} ${v.price_paise / 100}`).join(', ')}`,
  );

describe('parseRupees', () => {
  it.each([
    ['280', 28000],
    ['₹ 1,280.50', 128050],
    ['Rs. 280/-', 28000],
    ['99.9', 9990],
    ['0.07', 7],
    ['', null],
    ['APS', null],
    ['-5', null],
    ['1.234', null],
  ])('%s', (text, paise) => expect(parseRupees(text)).toBe(paise));
});

describe('parseMenu', () => {
  it('reads our own template', () => {
    const { dishes, problems } = parseMenu([
      ['Category', 'Name', 'Price', 'Veg / Non-veg', 'Description', 'Code'],
      ['Starters', 'Paneer Tikka', 280, 'Veg', 'From the tandoor', 104],
    ]);
    expect(problems).toEqual([]);
    expect(dishes).toEqual([
      {
        line: 2,
        category: 'Starters',
        name: 'Paneer Tikka',
        name_hi: null,
        description: 'From the tandoor',
        short_code: '104',
        food_type: 'veg',
        food_type_guessed: false,
        variants: [{ name: 'Regular', price_paise: 28000 }],
      },
    ]);
  });

  it('gives a dish with one price no size, although the sheet has half and full', () => {
    expect(
      short([
        ['Item', 'Half', 'Full'],
        ['Dal Fry', 110, 180],
        ['Tomato Soup', '-', 120],
      ]),
    ).toEqual(['Menu: Dal Fry [veg] Half 110, Full 180', 'Menu: Tomato Soup [veg] Regular 120']);
  });

  it('calms names in capitals and keeps abbreviations', () => {
    expect(
      short([
        ['ITEM', 'PRICE'],
        ["CHEF'S BBQ", ''],
        ['PANEER TIKKA (NV)', 280],
        ['Paneer BBQ', 290],
      ]),
    ).toEqual(["Chef's BBQ: Paneer Tikka [non_veg] Regular 280", "Chef's BBQ: Paneer BBQ [veg] Regular 290"]);
  });

  it('reports a lonely name that is followed by no dishes', () => {
    const { dishes, problems } = parseMenu([
      ['Item', 'Price'],
      ['Chef Special', ''],
      ['BREADS', ''],
      ['Naan', 45],
      ['Fish Platter', ''],
    ]);
    expect(dishes.map((d) => `${d.category}: ${d.name}`)).toEqual(['Breads: Naan']);
    expect(problems).toEqual([
      { line: 2, message: '"Chef Special" has no price.' },
      { line: 5, message: '"Fish Platter" has no price.' },
    ]);
  });

  it('finds the headings below a title, and sections written as single lines', () => {
    expect(
      short([
        ['SPICE GARDEN'],
        [],
        ['S.No', 'ITEM NAME', 'RATE (Rs.)'],
        ['TANDOOR'],
        [1, 'Chicken Tikka', '₹320/-'],
        [null, null, null],
        ['', 'SOUPS', ''],
        [2, 'Hot & Sour (V)', '120 only'],
        ['S.No', 'ITEM NAME', 'RATE (Rs.)'],
        [3, 'Manchow', 130],
      ]),
    ).toEqual([
      'Tandoor: Chicken Tikka [non_veg] Regular 320',
      'Soups: Hot & Sour [veg] Regular 120',
      'Soups: Manchow [veg] Regular 130',
    ]);
  });

  it('understands half and full in three ways of writing', () => {
    expect(
      short([
        ['Section', 'Item', 'Half', 'Full Price', 'Swiggy Price'],
        ['Mains', 'Dal Makhani', 180, 320, 400],
        ['', 'Kadhai Paneer', '-', 340, 450],
      ]),
    ).toEqual(['Mains: Dal Makhani [veg] Half 180, Full 320', 'Mains: Kadhai Paneer [veg] Regular 340']);
    expect(
      short([
        ['Item', 'Price'],
        ['Mutton Curry', '250/450'],
      ]),
    ).toEqual(['Menu: Mutton Curry [non_veg] Half 250, Full 450']);
    expect(
      short([
        ['Category', 'Item', 'Size', 'Price'],
        ['Bar', 'Old Monk', '30 ml', 90],
        ['Bar', 'Old Monk', '60 ml', 170],
      ]),
    ).toEqual(['Bar: Old Monk [veg] 30 ml 90, 60 ml 170']);
  });

  it('says when it only guesses whether a dish is vegetarian', () => {
    const guess = (name: string, category = 'Menu') =>
      parseMenu([
        ['Category', 'Name', 'Price'],
        [category, name, 100],
      ]).dishes[0];
    expect(guess('Fish Amritsari')).toMatchObject({ food_type: 'non_veg', food_type_guessed: true });
    expect(guess('Masala Omelette')).toMatchObject({ food_type: 'egg', food_type_guessed: true });
    expect(guess('Eggplant Parmigiana')?.food_type).toBe('veg');
    expect(guess('Hyderabadi Biryani', 'Non-Veg Biryani')?.food_type).toBe('non_veg');
    expect(guess('Veg Biryani', 'Chicken and Veg Biryani')?.food_type).toBe('veg');
  });

  it('reads many ways to write veg and non-veg', () => {
    const types = (heading: string, values: string[]) =>
      parseMenu([['Name', heading, 'Price'], ...values.map((v, i) => [`Dish ${i}`, v, 10])]).dishes.map((d) =>
        d.food_type_guessed ? 'guess' : d.food_type,
      );
    expect(types('Type', ['Veg', 'NON-VEG', 'nv', 'Egg', 'V', 'Eggless', ''])).toEqual([
      'veg',
      'non_veg',
      'non_veg',
      'egg',
      'veg',
      'veg',
      'guess',
    ]);
    expect(types('Veg', ['Yes', 'No'])).toEqual(['veg', 'non_veg']);
  });

  it('reports what it leaves out, with the row number', () => {
    const { dishes, problems } = parseMenu([
      ['Category', 'Name', 'Price', 'Code'],
      ['Fish', 'Pomfret', 'As per size', 1],
      ['Fish', 'Surmai', null, 2],
      ['Fish', 'Rawas', 500, 3],
      ['Fish', 'rawas', 550, 4],
      ['Fish', 'Bangda', 300, 3],
      ['Fish', null, 300, 9],
    ]);
    expect(dishes.map((d) => [d.name, d.short_code])).toEqual([
      ['Rawas', '3'],
      ['Bangda', null],
    ]);
    expect(problems.map((p) => p.line)).toEqual([2, 3, 5, 6, 7]);
  });

  it('asks for headings when there are none', () => {
    expect(parseMenu([['Dal', 200]]).problems[0]?.message).toContain('headings');
    expect(parseMenu([]).dishes).toEqual([]);
  });
});
