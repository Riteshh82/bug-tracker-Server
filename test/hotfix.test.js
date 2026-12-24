'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { toObjectIds } = require('../utils/access');

test('toObjectIds casts string ids so aggregation $match can match ObjectId fields', () => {
  const hex = new mongoose.Types.ObjectId().toHexString();
  const [cast] = toObjectIds([hex]);
  assert.ok(cast instanceof mongoose.Types.ObjectId);
  assert.equal(String(cast), hex);
});

test('toObjectIds drops invalid values and accepts ObjectIds/documents', () => {
  const oid = new mongoose.Types.ObjectId();
  const out = toObjectIds([oid, { _id: oid }, 'not-an-id', null, undefined, '']);
  assert.equal(out.length, 2);
  assert.ok(out.every((id) => id instanceof mongoose.Types.ObjectId));
});
