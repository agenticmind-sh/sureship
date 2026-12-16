import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatPrice } from '../src/format.js';

test('a price has two decimals', () => {
  assert.equal(formatPrice(42.5), '$42.50');
  assert.equal(formatPrice(18), '$18.00');
});
