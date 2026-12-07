const assert = require('node:assert/strict');
const test = require('node:test');
const {step} = require('../official-confirmation-research');

const start = Date.parse('2026-12-07T02:00:00Z');
const zone = (low, high) => ({low, high, center: (low + high) / 2});
const base = {
 score: 55, hardVeto: false, environmentScore: 55, health: {score: 55}, history: {atr14: 1},
 raw: {first: zone(99, 100), second: zone(97, 98), third: zone(95, 96)}
};
function observe(code, prior, seconds, last, overrides = {}, recheck = false, executionFresh = true) {
 const nowMs = start + seconds * 1000;
 return step({
  code, prior, nowMs, recheck, executionFresh, sessionOpen: true, ceiling: 100,
  r: {...base, price: last, ...overrides},
  quote: {date: '2026-12-07', time: new Date(nowMs).toISOString(), prevClose: 100, last}
 });
}

for (const code of ['0050', '0056', '00878', '00919']) {
 test(code + ' confirms from successive observations and immediately respects Gate changes on the same quote', () => {
  let result = observe(code, null, 0, 99.5);
  for (const seconds of [10, 20]) {
   result = observe(code, result.model, seconds, 99.5);
   assert.deepEqual(result.permissions, [false, false, false]);
  }
  const lit = observe(code, result.model, 30, 99.6);
  assert.deepEqual(lit.permissions, [true, false, false]);
  const blocked = observe(code, lit.model, 30, 99.6, {hardVeto: true}, true);
  assert.deepEqual(blocked.permissions, [false, false, false]);
  const relit = observe(code, blocked.model, 30, 99.6, {}, true);
  assert.deepEqual(relit.permissions, [true, false, false]);
  assert.deepEqual(relit.model, lit.model);
  assert.deepEqual(observe(code, relit.model, 30, 99.6, {}, true, false).permissions, [false, false, false]);
  assert.deepEqual(observe(code, relit.model, 40, 100.5).permissions, [false, false, false]);
  assert.deepEqual(observe(code, null, 30, 99.6).permissions, [false, false, false]);
 });
}

test('repeating an exchange observation cannot create confirmation', () => {
 const first = observe('0050', null, 0, 99.5);
 let result = first;
 for (let i = 0; i < 10; i++) result = observe('0050', result.model, 0, 99.5, {}, true);
 assert.deepEqual(result, first);
});
