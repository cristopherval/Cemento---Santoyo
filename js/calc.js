/* Calc — pure calculation helpers. Mirrors the Excel formulas. */
(function (global) {
  const num = (v) => {
    const n = parseFloat(v);
    return Number.isFinite(n) ? n : 0;
  };

  const Calc = {
    /* Concrete cubic yards: (L_ft * W_ft * (D_in/12)) / 27 */
    concreteCuYd(lengthFt, widthFt, depthIn) {
      return (num(lengthFt) * num(widthFt) * (num(depthIn) / 12)) / 27;
    },

    /* Concrete cubic yards from a known area: (area_ft2 * (D_in/12)) / 27.
       Used when the customer only gave the area + thickness (no length/width). */
    concreteCuYdFromArea(areaSqFt, depthIn) {
      return (num(areaSqFt) * (num(depthIn) / 12)) / 27;
    },

    /* Footing cubic yards: length in ft, width & depth in inches.
       (L_ft * (W_in/12) * (D_in/12)) / 27 */
    footingCuYd(lengthFt, widthIn, depthIn) {
      return (num(lengthFt) * (num(widthIn) / 12) * (num(depthIn) / 12)) / 27;
    },

    /* Area square feet = L * W */
    areaSqFt(lengthFt, widthFt) {
      return num(lengthFt) * num(widthFt);
    },

    /* Estimated rebar count = area / spacing (Excel uses area/16) */
    rebarEstimate(areaSqFt, spacing) {
      const s = num(spacing) || 16;
      return num(areaSqFt) / s;
    },

    sqftPrice(areaSqFt, pricePerSqFt) {
      return num(areaSqFt) * num(pricePerSqFt);
    },

    /* What the quote charges the customer: Sq.Ft. price + demolition.
       Older quotes have no demoTotal → just the Sq.Ft. price. */
    quoteCharged(calc) {
      const c = calc || {};
      return num(c.sqftTotal) + num(c.demoTotal);
    },

    lineTotal(qty, unitPrice) {
      return num(qty) * num(unitPrice);
    },

    /* Today as YYYY-MM-DD in the phone's own time zone. Not toISOString(): that
       is UTC, which in Texas already says "tomorrow" after 6–7 PM. */
    todayISO() {
      return this.localDateOf(new Date());
    },

    /* YYYY-MM-DD of a moment (Date or ISO timestamp) in local time; '' if invalid. */
    localDateOf(when) {
      const d = when instanceof Date ? when : new Date(when);
      if (isNaN(d.getTime())) return '';
      const p = (n) => (n < 10 ? '0' : '') + n;
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
    },

    round2(n) {
      return Math.round((num(n) + Number.EPSILON) * 100) / 100;
    },

    fmtNum(n, decimals) {
      const d = decimals == null ? 2 : decimals;
      return num(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
    },

    /* Sign before the dollar sign: -$1,438.75 (not $-1,438.75). Rounded first,
       so a tiny negative like -0.001 shows as $0.00, not -$0.00. */
    fmtMoney(n) {
      const v = this.round2(n);
      return (v < 0 ? '-$' : '$') + this.fmtNum(Math.abs(v), 2);
    },

    num
  };

  global.Calc = Calc;
})(window);
