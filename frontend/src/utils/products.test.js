import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateItemBreakdown } from './products.js';

const members = [{ id: 1, name: 'A' }, { id: 2, name: 'B' }, { id: 3, name: 'C' }];
const expense = (items, amount = 360) => ({
  amount, split_type: 'ITEMS', notes: JSON.stringify({ split_mode: 'ITEMIZED', items }),
});
test('weighted item details and tax follow the 2:1:1 ratio', () => {
  const result = calculateItemBreakdown(expense([
    { name: 'Milk', price: 300, split_type: 'ALL', assigned_member_ids: [1, 2, 3], shares: { 1: 2 } },
  ]), members, 1);
  assert.deepEqual(result.items[0].assignedShares, { 1: 150, 2: 75, 3: 75 });
  assert.equal(result.mySubtotalProducts, 150);
  assert.equal(result.myFeeShare, 30);
  assert.equal(result.myTotalShare, 180);
});
test('legacy items still split equally', () => {
  const result = calculateItemBreakdown(expense([
    { name: 'Milk', price: 300, split_type: 'ALL', assigned_member_ids: [1, 2, 3] },
  ]), members, 2);
  assert.equal(result.myTotalShare, 120);
});
test('weighted item snapshots exclude inactive or later-added members', () => {
  const exp = expense([
    { name: 'Milk', price: 300, split_type: 'ALL', assigned_member_ids: [1, 2], shares: { 1: 2, 2: 1 } },
  ], 300);
  assert.equal(calculateItemBreakdown(exp, members, 1).myTotalShare, 200);
  assert.equal(calculateItemBreakdown(exp, members, 3).myTotalShare, 0);
});
test('discounts remain proportional to weighted item costs', () => {
  const result = calculateItemBreakdown(expense([
    { name: 'Milk', price: 300, split_type: 'SPECIFIC', assigned_member_ids: [1, 2], shares: { 1: 2, 2: 1 } },
  ], 270), members, 1);
  assert.equal(result.myTotalShare, 180);
});
