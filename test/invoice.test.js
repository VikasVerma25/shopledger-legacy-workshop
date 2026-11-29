var assert = require('node:assert/strict');
var test = require('node:test');
var coupons = require('../lib/coupons');
var invoice = require('../lib/invoice');
var ledger = require('../lib/ledger');
var orders = require('../lib/orders');
var pricing = require('../lib/pricing');
var reports = require('../lib/reports');

function item(id, name, hsn, price, qty) {
  return { id: id, name: name, hsn: hsn, price: price, qty: qty };
}

function recordOrder(db, items, coupon, billing, customer) {
  return orders.add(db, {
    date: '15/06/2025',
    items: items,
    coupon: coupon,
    subtotal: billing.subtotal,
    discount: billing.discount,
    tax: billing.tax,
    total: billing.total,
    customer: customer && customer.name,
    customerId: customer && customer.id,
    paymentMode: customer ? 'khata' : 'cash'
  });
}

test('regression: a mixed-GST SAVE10 invoice shows the amount billed and the GST on each line', function () {
  var db = { orders: [], nextOrderId: 1 };
  var items = [item(1, 'Rice', '1006', 500, 2), item(2, 'Tea', '0902', 1000, 1)];
  var billing = pricing.computeTotals(items, 'SAVE10');
  var order = recordOrder(db, items, 'SAVE10', billing);
  var figures = invoice.computeInvoiceFigures(order);

  assert.equal(order.total, 2062.75);
  assert.equal(figures.total, order.total, 'invoice total must match the billed total');
  assert.equal(figures.tax, 212.75);
  assert.deepEqual(figures.rows.map(function (row) { return [row.gstPercent, row.lineTax]; }),
    [[5, 46.25], [18, 166.5]]);
});

test('regression: an invoice honors the recorded discount after the coupon expires', function () {
  var db = { orders: [], nextOrderId: 1 };
  var items = [item(1, 'Tea', '0902', 1000, 1)];
  var order = recordOrder(db, items, 'DIWALI20', { subtotal: 1000, discount: 200, tax: 144, total: 944 });

  assert.equal(coupons.validate(order.coupon, order.subtotal).valid, false);
  var figures = invoice.computeInvoiceFigures(order);
  assert.equal(figures.total, 944);
  assert.equal(figures.discount, 200);
  assert.equal(figures.tax, 144);
  assert.equal(figures.rows[0].lineTax, 144);
  assert.equal(reports.getGstReconciliation(db).rows[0].matched, true);
});

test('regression: a pre-slab invoice preserves the billed flat GST on lines with HSN codes', function () {
  var db = { orders: [], nextOrderId: 1 };
  var items = [item(1, 'Rice', '1006', 100, 1), item(2, 'Ghee', '0405', 0.03, 1), item(3, 'Tea', '0902', 0.03, 1)];
  var order = recordOrder(db, items, '', { subtotal: 100.06, discount: 0, tax: 18.01, total: 118.07 });
  order.date = '15/06/2021';
  var figures = invoice.computeInvoiceFigures(order);

  assert.deepEqual([figures.tax, figures.cgst, figures.sgst, figures.total], [18.01, 9.01, 9, 118.07]);
  assert.deepEqual(figures.rows.map(function (row) { return row.gstPercent; }), [18, 18, 18]);
  assert.equal(figures.rows.reduce(function (sum, row) { return sum + row.lineTax; }, 0), 18.01);
  assert.equal(reports.getGstReconciliation(db).rows[0].matched, true);
});

test('regression: pre-slab percentage coupons keep tax billed before the discount was rounded', function () {
  var order = {
    items: [item(1, 'Rice', '1006', 500.03, 1)], coupon: 'SAVE10',
    subtotal: 500.03, discount: 50, tax: 81, total: 531.03
  };
  ['15/06/2021', '22/07/2021'].forEach(function (date) {
    order.date = date;
    var figures = invoice.computeInvoiceFigures(order);
    assert.deepEqual([figures.total, figures.tax, figures.rows[0].gstPercent, figures.rows[0].lineTax],
      [531.03, 81, 18, 81]);
  });
});

test('regression: a pre-slab invoice shows the flat rate even when rounded amounts also match slab billing', function () {
  var order = {
    date: '2021-06-15', items: [item(1, 'Tea', '0902', 100, 1), item(2, 'Rice', '1006', 0.01, 1)],
    subtotal: 100.01, discount: 0, tax: 18, total: 118.01
  };
  var figures = invoice.computeInvoiceFigures(order);

  assert.deepEqual(figures.rows.map(function (row) { return row.gstPercent; }), [18, 18]);
  assert.equal(figures.total, 118.01);
});

test('regression: reconciliation flags an unexplained paisa on a pre-slab order', function () {
  var order = {
    id: 1, date: '15/06/2021', items: [item(1, 'Rice', '1006', 100, 1)],
    subtotal: 100, discount: 0, tax: 18.01, total: 118.01
  };
  var row = reports.getGstReconciliation({ orders: [order] }).rows[0];

  assert.equal(row.invoiceTax, 18);
  assert.equal(row.invoiceTotal, 118);
  assert.equal(row.delta, -0.01);
  assert.equal(row.matched, false);
});

test('regression: reconciliation flags a post-slab order recorded at the old flat rate', function () {
  var order = {
    id: 1, date: '15/06/2025', items: [item(1, 'Rice', '1006', 1000, 1)], coupon: 'SAVE10',
    subtotal: 1000, discount: 100, tax: 162, total: 1062
  };
  var row = reports.getGstReconciliation({ orders: [order] }).rows[0];

  assert.equal(row.invoiceTax, 45);
  assert.equal(row.invoiceTotal, 945);
  assert.equal(row.matched, false);
});

test('regression: recorded figures distinguish legacy 1% GST from a decimal rate of 100%', function () {
  var order = {
    date: '15/06/2021', items: [{ id: 1, name: 'Tea', price: 100, qty: 1, gstRate: 1 }],
    subtotal: 100, discount: 0, tax: 1, total: 101
  };
  var figures = invoice.computeInvoiceFigures(order);
  assert.deepEqual([figures.rows[0].gstPercent, figures.tax, figures.total], [1, 1, 101]);

  order.tax = 100;
  order.total = 200;
  figures = invoice.computeInvoiceFigures(order);
  assert.deepEqual([figures.rows[0].gstPercent, figures.tax, figures.total], [100, 100, 200]);
});

test('regression: legacy overrides support numeric strings and aggregate GST rounding', function () {
  var orders = [
    { items: [{ price: 100, qty: 1, gstRate: '5' }], subtotal: 100, discount: 0, tax: '5', total: '105' },
    { items: [{ price: 0.5, qty: 1, gstRate: 1 }, { price: 0.5, qty: 1, gstRate: 1 }],
      subtotal: 1, discount: 0, tax: 0.01, total: 1.01 },
    { items: [{ price: 100, qty: 1, hsn: '0902', gstRate: '5' }, { price: 100, qty: 1, hsn: '1006', gstRate: '18' }],
      subtotal: 200, discount: 0, tax: 23, total: 223 },
    { items: [{ price: 1.0049, qty: 1, gstRate: '5' }], subtotal: 1, discount: 0, tax: 0.05, total: 1.06 }
  ];
  orders.forEach(function (order) {
    var figures = invoice.computeInvoiceFigures(order);
    assert.equal(figures.total, Number(order.total));
    assert.equal(figures.tax, Number(order.tax));
    assert.equal(figures.rows.reduce(function (sum, row) { return sum + row.lineTax; }, 0), Number(order.tax));
    assert.deepEqual(figures.rows.map(function (row) { return row.gstPercent; }),
      order.items.map(function (it) { return Number(it.gstRate); }));
  });
});

test('regression: a legacy invoice explains the rounding difference in its printed totals', function () {
  var order = {
    date: '15/06/2021', items: [item(1, 'Rice', '1006', 500.05, 1)], coupon: 'SAVE10',
    subtotal: 500.05, discount: 50.01, tax: 81.01, total: 531.06
  };
  var html = invoice.render(order);

  assert.ok(html.includes('Rounding Adjustment</td><td class="r">+₹0.01'));
  assert.ok(html.includes('Invoice Total</td><td class="r">₹531.06'));
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
});

test('invoice and billing agree on an undiscounted order at the default GST rate', function () {
  var db = { orders: [], nextOrderId: 1 };
  var items = [item(1, 'Tea', '0902', 100, 2)];
  var billing = pricing.computeTotals(items, '');
  var order = recordOrder(db, items, '', billing);
  var figures = invoice.computeInvoiceFigures(order);

  assert.equal(order.total, 236);
  assert.deepEqual(figures, {
    subtotal: 200,
    discount: 0,
    tax: 36,
    cgst: 18,
    sgst: 18,
    total: 236,
    rows: [{ name: 'Tea', sku: '-', hsn: '0902', qty: 2, price: 100, gstPercent: 18, line: 200, lineTax: 36 }]
  });
  assert.equal(reports.getGstReconciliation(db).rows[0].matched, true);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice|Rounding Adjustment/);
});

test('invoice uses the billed 5%, 12%, and 18% GST slabs for stored HSN lines', function () {
  var db = { orders: [], nextOrderId: 1 };
  var items = [item(1, 'Rice', '1006', 100, 1), item(2, 'Ghee', '0405', 100, 1), item(3, 'Tea', '0902', 100, 1)];
  var billing = pricing.computeTotals(items, '');
  var order = recordOrder(db, items, '', billing);
  var figures = invoice.computeInvoiceFigures(order);

  assert.deepEqual(billing.lines.map(function (line) { return [line.gstPercent, line.tax]; }), [[5, 5], [12, 12], [18, 18]]);
  assert.deepEqual([order.tax, billing.cgst, billing.sgst, order.total], [35, 17.5, 17.5, 335]);
  assert.deepEqual(figures.rows.map(function (row) { return [row.gstPercent, row.lineTax]; }), [[5, 5], [12, 12], [18, 18]]);
  assert.deepEqual([figures.tax, figures.cgst, figures.sgst, figures.total], [35, 17.5, 17.5, 335]);
});

test('invoice shows the capped percentage coupon and amount charged to Khata', function () {
  var customer = { id: 1, name: 'Test Customer', creditLimit: 5000 };
  var db = { orders: [], nextOrderId: 1, customers: [customer] };
  var items = [item(1, 'Rice', '1006', 500, 2), item(2, 'Tea', '0902', 1000, 1)];
  var coupon = coupons.normalizeCode(' save10 ');
  var billing = pricing.computeTotals(items, coupon);

  assert.equal(coupons.validate(coupon, billing.subtotal).discount, 150);
  assert.deepEqual(billing.lines, [
    { id: 1, name: 'Rice', hsn: '1006', gstPercent: 5, gross: 1000, discount: 75, taxable: 925, tax: 46.25, net: 971.25 },
    { id: 2, name: 'Tea', hsn: '0902', gstPercent: 18, gross: 1000, discount: 75, taxable: 925, tax: 166.5, net: 1091.5 }
  ]);
  assert.equal(ledger.chargeOrderToKhata(db, customer.id, billing.total).ok, true);
  var order = recordOrder(db, items, coupon, billing, customer);
  assert.equal(customer.totalBilled, 2062.75);
  assert.equal(customer.balance, 2062.75);

  var figures = invoice.computeInvoiceFigures(order);
  assert.deepEqual([figures.subtotal, figures.discount, figures.tax, figures.cgst, figures.sgst, figures.total],
    [2000, 150, 212.75, 106.38, 106.37, 2062.75]);

  var html = invoice.render(order);
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">₹212\.75/);
  assert.match(html, /Coupon Discount \(SAVE10\)<\/td><td[^>]*>-₹150\.00/);
  assert.match(html, /Invoice Total<\/td><td class="r">₹2062\.75/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);

  assert.deepEqual(reports.getGstReconciliation(db), {
    totalChecked: 1,
    mismatchCount: 0,
    totalDelta: 0,
    rows: [{
      orderId: 1, date: '15/06/2025', customer: 'Test Customer', coupon: 'SAVE10',
      ledgerSubtotal: 2000, ledgerDiscount: 150, ledgerTax: 212.75, ledgerTotal: 2062.75,
      invoiceDiscount: 150, invoiceTax: 212.75, invoiceTotal: 2062.75, delta: 0, matched: true
    }]
  });
});

test('a flat coupon reduces the taxable value used for invoice GST', function () {
  var db = { orders: [], nextOrderId: 1 };
  var items = [item(1, 'Tea', '0902', 300, 1)];
  var billing = pricing.computeTotals(items, 'FLAT50');
  var order = recordOrder(db, items, 'FLAT50', billing);
  var figures = invoice.computeInvoiceFigures(order);

  assert.deepEqual([billing.discount, billing.taxable, billing.tax, billing.total], [50, 250, 45, 295]);
  assert.deepEqual([figures.discount, figures.tax, figures.total], [50, 45, 295]);
});

test('reconciliation matches both GST and total for an uncapped percentage coupon', function () {
  var db = { orders: [], nextOrderId: 1 };
  var items = [item(1, 'Tea', '0902', 1000, 1)];
  var billing = pricing.computeTotals(items, 'SAVE10');
  var order = recordOrder(db, items, 'SAVE10', billing);
  var reconciliation = reports.getGstReconciliation(db);
  var row = reconciliation.rows[0];

  assert.deepEqual([row.ledgerDiscount, row.ledgerTax, row.ledgerTotal], [100, 162, 1062]);
  assert.deepEqual([row.invoiceDiscount, row.invoiceTax, row.invoiceTotal], [100, 162, 1062]);
  assert.equal(row.delta, 0);
  assert.equal(row.matched, true);
  assert.equal(reconciliation.mismatchCount, 0);
  assert.equal(reconciliation.totalDelta, 0);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('invoice total GST sums the same rounded line taxes as billing', function () {
  var db = { orders: [], nextOrderId: 1 };
  var items = [item(1, 'Tea', '0902', 0.03, 1), item(2, 'Coffee', '0901', 0.03, 1)];
  var billing = pricing.computeTotals(items, '');
  var order = recordOrder(db, items, '', billing);
  var figures = invoice.computeInvoiceFigures(order);

  assert.deepEqual([billing.tax, billing.cgst, billing.sgst, billing.total], [0.02, 0.01, 0.01, 0.08]);
  assert.deepEqual(figures.rows.map(function (row) { return row.lineTax; }), [0.01, 0.01]);
  assert.deepEqual([figures.tax, figures.cgst, figures.sgst, figures.total], [0.02, 0.01, 0.01, 0.08]);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('invoice assigns an odd paisa of GST to CGST, as billing does', function () {
  var db = { orders: [], nextOrderId: 1 };
  var items = [item(1, 'Tea', '0902', 0.05, 1)];
  var billing = pricing.computeTotals(items, '');
  var order = recordOrder(db, items, '', billing);
  var figures = invoice.computeInvoiceFigures(order);

  assert.deepEqual([billing.tax, billing.cgst, billing.sgst, billing.total], [0.01, 0.01, 0, 0.06]);
  assert.deepEqual([figures.tax, figures.cgst, figures.sgst, figures.total], [0.01, 0.01, 0, 0.06]);
  assert.equal(reports.getGstReconciliation(db).rows[0].matched, true);
});

test('invoice honors legacy percentage, decimal, and zero GST overrides', function () {
  var items = [
    { id: 1, name: 'Tea', price: 100, qty: 1, gstRate: 5 },
    { id: 2, name: 'Ghee', price: 100, qty: 1, gstRate: 0.12 },
    { id: 3, name: 'Rice', price: 100, qty: 1, gstRate: 0 }
  ];
  var billing = pricing.computeTotals(items, '');
  var figures = invoice.computeInvoiceFigures({ items: items });

  assert.deepEqual(billing.lines.map(function (line) { return [line.gstPercent, line.tax]; }), [[5, 5], [12, 12], [0, 0]]);
  assert.deepEqual(figures.rows.map(function (row) { return [row.gstPercent, row.lineTax]; }), [[5, 5], [12, 12], [0, 0]]);
  assert.deepEqual([billing.tax, billing.total, figures.tax, figures.total], [17, 317, 17, 317]);
});
