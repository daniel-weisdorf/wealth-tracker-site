/* "If I withdrew everything today": an estimate of the taxes due, US federal + a flat state rate.
 *
 * Account types:
 *   pretax  - Traditional 401k/IRA: the whole balance is ordinary income (+10% penalty before 59½).
 *   roth    - Roth 401k/IRA: tax-free, except earnings withdrawn before 59½ (income tax + 10%).
 *   taxable - brokerage, RSUs: capital gains on each remaining lot (FIFO), short or long term.
 *
 * Only the tax caused by the withdrawal is counted: tax on `otherIncome` alone is subtracted.
 * Federal 2026 figures from IRS Rev. Proc. 2025-32.
 */
(function (root) {
const YEAR = 2026;
const LAW = {
  single: { label: 'Single', std: 16100, niit: 200000, ltcg: [49450, 545500],
    brackets: [[12400, .10], [50400, .12], [105700, .22], [201775, .24], [256225, .32], [640600, .35], [Infinity, .37]] },
  mfj: { label: 'Married filing jointly', std: 32200, niit: 250000, ltcg: [98900, 613700],
    brackets: [[24800, .10], [100800, .12], [211400, .22], [403550, .24], [512450, .32], [768700, .35], [Infinity, .37]] },
};

function ordinaryTax(x, brackets) {
  let t = 0, lo = 0;
  for (const [hi, r] of brackets) { if (x > lo) t += (Math.min(x, hi) - lo) * r; lo = hi; }
  return t;
}
// Long-term gains sit on top of taxable ordinary income: 0% / 15% / 20% by where they land.
function gainsTax(ordTaxable, gains, [t0, t15]) {
  const a = ordTaxable, b = ordTaxable + gains;
  const seg = (lo, hi) => Math.max(0, Math.min(b, hi) - Math.max(a, lo));
  return seg(t0, t15) * .15 + seg(t15, Infinity) * .20;
}
function federal(ordinary, longTerm, investmentIncome, law) {
  const ordTaxable = Math.max(0, ordinary - law.std);
  const ltTaxable = Math.max(0, longTerm - Math.max(0, law.std - ordinary)); // unused deduction shelters gains
  const magi = ordinary + longTerm;
  return {
    income: ordinaryTax(ordTaxable, law.brackets),
    gains: gainsTax(ordTaxable, ltTaxable, law.ltcg),
    niit: .038 * Math.max(0, Math.min(investmentIncome, magi - law.niit)),
  };
}

function guessType(name) {
  if (/roth/i.test(name)) return 'roth';
  if (/trad|401|403|457|\bira\b|hsa|sep|pension/i.test(name)) return 'pretax';
  return 'taxable';
}

/**
 * accounts: [{ name, type, value, invested, lots: [{ date, value, basis }] }]
 *   invested = net money put in (buys minus sells, at their prices): a Roth's contributions.
 *   lots     = remaining purchase lots of a taxable account, with today's value and their cost.
 * s: { filing: 'single'|'mfj', otherIncome, stateRate (percent), under59 }
 */
function estimate(accounts, s, today) {
  const law = LAW[s.filing] || LAW.single;
  const y = +today.slice(0, 4) - 1, yearAgo = y + today.slice(4);
  let value = 0, pre = 0, roth = 0, rothEarnings = 0, taxable = 0, st = 0, lt = 0;
  const rows = accounts.map(a => {
    value += a.value;
    if (a.type === 'pretax') { pre += a.value; return { ...a, gain: null, taxed: a.value }; }
    if (a.type === 'roth') {
      const e = Math.max(0, a.value - Math.max(0, a.invested));
      roth += a.value; rothEarnings += e;
      return { ...a, gain: e, taxed: s.under59 ? e : 0 };
    }
    let gs = 0, gl = 0;
    for (const l of a.lots) (l.date > yearAgo ? (gs += l.value - l.basis) : (gl += l.value - l.basis));
    st += gs; lt += gl; taxable += a.value;
    return { ...a, gain: gs + gl, shortTerm: gs, longTerm: gl, taxed: Math.max(0, gs + gl) };
  });

  // Net short- and long-term results against each other; up to $3,000 of net loss offsets income.
  let ST = st, LT = lt, lossDeduction = 0;
  if (ST < 0 && LT > 0) { const n = ST + LT; ST = Math.min(0, n); LT = Math.max(0, n); }
  else if (LT < 0 && ST > 0) { const n = ST + LT; ST = Math.max(0, n); LT = Math.min(0, n); }
  if (ST + LT < 0) lossDeduction = Math.min(3000, -(ST + LT));
  ST = Math.max(0, ST); LT = Math.max(0, LT);

  const other = Math.max(0, +s.otherIncome || 0);
  const early = s.under59 ? rothEarnings : 0;
  const ordinary = Math.max(0, other + pre + early + ST - lossDeduction);
  const base = federal(other, 0, 0, law), all = federal(ordinary, LT, ST + LT, law);
  const incomeTax = all.income - base.income; // negative when a net loss lowers tax
  const gainsTaxAmt = all.gains - base.gains;
  const niit = all.niit - base.niit;
  const state = (Math.max(0, +s.stateRate || 0) / 100) * Math.max(0, ordinary - other + LT);
  const penalty = s.under59 ? .10 * (pre + rothEarnings) : 0;
  const total = incomeTax + gainsTaxAmt + niit + state + penalty;
  return { year: YEAR, law, value, pre, roth, rothEarnings, taxable, shortTerm: st, longTerm: lt, lossDeduction,
    incomeTax, gainsTax: gainsTaxAmt, niit, state, penalty, total, keep: value - total, rows };
}

const api = { estimate, guessType, ordinaryTax, gainsTax, LAW, YEAR };
if (typeof module !== 'undefined') module.exports = api; else root.Tax = api;
})(this);
