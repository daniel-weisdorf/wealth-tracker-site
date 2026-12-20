// Run: node --test tests/   (hand-computed cases for site/tax.js)
const test = require('node:test'), assert = require('node:assert');
const Tax = require('../site/tax.js');
const near = (a, b) => assert.ok(Math.abs(a - b) < 0.01, `${a} != ${b}`);
const S = (o = {}) => ({ filing: 'single', otherIncome: 0, stateRate: 0, under59: false, ...o });
const T = '2026-12-20';

test('pre-tax only: brackets after the standard deduction', () => {
  // taxable 83,900: 12,400*10% + 38,000*12% + 33,500*22% = 1,240 + 4,560 + 7,370
  const r = Tax.estimate([{ name: 'Trad', type: 'pretax', value: 100000, invested: 0, lots: [] }], S(), T);
  near(r.incomeTax, 13170); near(r.penalty, 0); near(r.keep, 86830);
});
test('long-term gains use the unused deduction and the 0% band', () => {
  // gain 100k, deduction leaves 83,900; 49,450 at 0%, 34,450 at 15%
  const r = Tax.estimate([{ name: 'B', type: 'taxable', value: 150000, invested: 0, lots: [{ date: '2020-01-01', value: 150000, basis: 50000 }] }], S(), T);
  near(r.gainsTax, 5167.5); near(r.incomeTax, 0); near(r.niit, 0);
});
test('gains stack on other income; NIIT above the threshold; only the extra tax counts', () => {
  const r = Tax.estimate([{ name: 'B', type: 'taxable', value: 300000, invested: 0, lots: [{ date: '2020-01-01', value: 300000, basis: 100000 }] }], S({ otherIncome: 150000 }), T);
  // ordinary taxable 133,900 is above 49,450, so all 200k of gains at 15% = 30,000
  near(r.gainsTax, 30000); near(r.incomeTax, 0);
  // MAGI 350k - 200k = 150k < 200k of gains, so NIIT on 150k
  near(r.niit, 5700);
});
test('short-term gains are ordinary income; losses net and cap at 3k', () => {
  const r = Tax.estimate([{ name: 'B', type: 'taxable', value: 20000, invested: 0, lots: [
    { date: '2026-06-01', value: 10000, basis: 5000 }, { date: '2020-01-01', value: 10000, basis: 20000 }] }], S({ otherIncome: 50000 }), T);
  // ST +5k, LT -10k -> net -5k loss: 3k deduction against income
  near(r.lossDeduction, 3000); near(r.gainsTax, 0);
  near(r.incomeTax, Tax.ordinaryTax(50000 - 3000 - 16100, Tax.LAW.single.brackets) - Tax.ordinaryTax(50000 - 16100, Tax.LAW.single.brackets));
});
test('under 59½: penalty on pre-tax and Roth earnings; Roth contributions are free', () => {
  const accts = [{ name: 'Trad', type: 'pretax', value: 50000, invested: 0, lots: [] }, { name: 'Roth', type: 'roth', value: 30000, invested: 20000, lots: [] }];
  const young = Tax.estimate(accts, S({ under59: true }), T), old = Tax.estimate(accts, S(), T);
  near(young.penalty, 6000); near(young.rothEarnings, 10000);
  near(young.incomeTax, Tax.ordinaryTax(60000 - 16100, Tax.LAW.single.brackets));
  near(old.incomeTax, Tax.ordinaryTax(50000 - 16100, Tax.LAW.single.brackets)); near(old.penalty, 0);
});
test('state tax is a flat rate on the withdrawn income and gains', () => {
  const r = Tax.estimate([{ name: 'Trad', type: 'pretax', value: 100000, invested: 0, lots: [] }], S({ stateRate: 5 }), T);
  near(r.state, 5000);
});
test('joint filers get the wider brackets', () => {
  const r = Tax.estimate([{ name: 'Trad', type: 'pretax', value: 100000, invested: 0, lots: [] }], S({ filing: 'mfj' }), T);
  near(r.incomeTax, 24800 * .10 + (67800 - 24800) * .12); // taxable 67,800
});
test('account type guesses', () => {
  assert.deepStrictEqual(['Roth IRA', 'Roth 401k', 'Traditional 401k', 'Brokerage', 'RSUs', 'HSA'].map(Tax.guessType),
    ['roth', 'roth', 'pretax', 'taxable', 'taxable', 'pretax']);
});
