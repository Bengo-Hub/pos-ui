// Modifier choices sent to pos-api (src/lib/pos/modifiers.ts).
// Run from pos-ui/: node --experimental-strip-types --test node-tests/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  choiceLines, defaultSelections, groupIsComplete, groupsByKind, modifiersTotal, selectedModifierDetails,
} from '../src/lib/pos/modifiers.ts';

const groups = [
  { id: 'size', name: 'Size', options: [{ id: 'm', name: 'Medium', price: 0 }, { id: 'l', name: 'Large', price: 150, sku: 'LRG' }] },
  { id: 'milk', name: 'Milk', options: [{ id: 'oat', name: 'Oat', price: 60 }] },
];

test('chosen options carry their name, price and sku in menu order', () => {
  const details = selectedModifierDetails(groups as never, { milk: ['oat'], size: ['l'] });
  assert.deepEqual(details.map((d) => [d.group_name, d.option_name, d.price_adjustment, d.sku]), [
    ['Size', 'Large', 150, 'LRG'],
    ['Milk', 'Oat', 60, undefined],
  ]);
  assert.equal(modifiersTotal(details), 210);
});

test('nothing chosen, no groups or an option that left the menu give nothing', () => {
  assert.deepEqual(selectedModifierDetails(groups as never, {}), []);
  assert.deepEqual(selectedModifierDetails(undefined, { size: ['l'] }), []);
  assert.deepEqual(selectedModifierDetails(groups as never, { size: ['xl'] }), []);
  assert.equal(modifiersTotal([]), 0);
});

const dish = [
  {
    id: 'style', name: 'Cooking style', kind: 'preparation', kindLabel: 'Cooking style', lineLabel: '',
    isRequired: true, minSelections: 0, maxSelections: 1,
    options: [{ id: 'dry', name: 'Dry fry', price: 0 }, { id: 'wet', name: 'Wet fry', price: 0 }],
  },
  {
    id: 'side', name: 'Choose your accompaniment', kind: 'accompaniment', kindLabel: 'Accompaniment', lineLabel: 'With',
    isRequired: true, minSelections: 1, maxSelections: 1,
    options: [
      { id: 'chips', name: 'Chips', price: 0, isDefault: true },
      { id: 'rice', name: 'Rice', price: 0, isDefault: true },
    ],
  },
  {
    id: 'salad', name: 'Salad', kind: 'accompaniment', kindLabel: 'Accompaniment', lineLabel: 'With',
    isRequired: false, minSelections: 0, maxSelections: 2,
    options: [{ id: 'kach', name: 'Kachumbari', price: 0 }],
  },
];

test('the kind and its printed words go with each chosen option', () => {
  const details = selectedModifierDetails(dish as never, { style: ['wet'], side: ['chips'] });
  assert.deepEqual(details.map((d) => [d.kind, d.line_label]), [['preparation', undefined], ['accompaniment', 'With']]);
  assert.deepEqual(choiceLines(details), ['Wet fry', 'With: Chips']);
});

test('two defaults in a pick-one group leave one chosen', () => {
  assert.deepEqual(defaultSelections(dish as never), { side: ['chips'] });
});

test('a required group needs a choice even when its minimum was left at 0', () => {
  assert.equal(groupIsComplete(dish[0] as never, undefined), false);
  assert.equal(groupIsComplete(dish[0] as never, ['wet']), true);
  assert.equal(groupIsComplete(dish[2] as never, []), true);
});

test('groups of one kind share a heading, and groups without a kind have none', () => {
  assert.deepEqual(
    groupsByKind([...dish, ...groups] as never).map((s) => [s.label, s.groups.map((g) => g.id)]),
    [['Cooking style', ['style']], ['Accompaniment', ['side', 'salad']], ['', ['size', 'milk']]],
  );
});

// The same case as TestLinesPrintOneLinePerKind in pos-api, so the till and the docket agree.
test('one line per kind, cooking style first, without repeating the printed word', () => {
  const entry = (kind: string, line_label: string, group_name: string, option_name: string) =>
    ({ kind, line_label, group_name, option_name });
  assert.deepEqual(
    choiceLines([
      entry('extra', 'Extra', 'Extras', 'Extra cheese'),
      entry('removal', 'No', 'Leave out', 'Onions'),
      entry('accompaniment', 'With', 'Choose your accompaniment', 'Chips'),
      entry('extra', 'Extra', 'Sauces', 'Add honey'),
      entry('choice', 'Size', 'Size', 'Large'),
      entry('accompaniment', 'With', 'Salad', 'Kachumbari'),
      entry('preparation', '', 'Cooking style', 'Wet fry'),
      entry('removal', 'No', 'Leave out', 'No chilli'),
    ]),
    ['Wet fry', 'With: Chips, Kachumbari', 'Size: Large', 'Extra: Cheese, Honey', 'No: Onions, Chilli'],
  );
});

test('lines sold before kinds existed keep their group and option, and nothing gives nothing', () => {
  assert.deepEqual(choiceLines([{ group_name: 'Milk', option_name: 'Oat' }, 'No sugar']), ['Milk: Oat', 'No sugar']);
  assert.deepEqual(choiceLines(undefined), []);
});
