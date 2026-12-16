import { test } from 'node:test';
import assert from 'node:assert/strict';
import { orderRows } from '../src/orders.js';

test('every order becomes one row', () => {
  const rows = orderRows();
  assert.equal(rows.length, 3);
  assert.deepEqual(Object.keys(rows[0]), ['id', 'customer', 'total', 'placed']);
});
