/**
 * Deterministic unit test suite for Product-Wise Tax (4 configurations, mixed carts,
 * discounts, coupons, immutable snapshots, partial & final refunds including 0% exempt,
 * Z-Report aggregation, and permission/settings validation).
 */
const assert = require('node:assert/strict');
const { computeOrderTotals, computeMultiTaxBreakdown } = require('../utils/couponValidator');
const { computeOrderRefundSnapshot, normalizeTaxBreakdownArray } = require('../utils/refundCalculator');
const {
  deriveLocationTaxMode,
  formatProductTaxFields,
  parseBoolSettingFlag,
} = require('../utils/taxHelper');
const { computeZReportRevenueFromOrders, mergeZReportRevenues } = require('../controllers/cashFloatController');

function approx(actual, expected, msg) {
  assert(
    Math.abs(Number(actual) - Number(expected)) <= 0.011,
    `${msg || 'Expected approx equality'}: actual=${actual}, expected=${expected}`
  );
}

function testFourModeDerivationAndFormatting() {
  console.log('1. Testing deriveLocationTaxMode (all 4 modes) & formatProductTaxFields...');
  const grp = { id: 5, name: 'GST 5%', taxes: [{ id: 1, name: 'CGST', percentage: 2.5 }] };

  assert.equal(
    deriveLocationTaxMode({ activeTaxGroup: grp, activeTaxGroupId: 5, productBasedTaxAllowed: false, productBasedTaxEnabled: false }),
    'tax_group_only'
  );
  assert.equal(
    deriveLocationTaxMode({ activeTaxGroup: grp, activeTaxGroupId: 5, productBasedTaxAllowed: false, productBasedTaxEnabled: true }),
    'tax_group_only',
    'Disabled permission must force off product tax'
  );
  assert.equal(
    deriveLocationTaxMode({ activeTaxGroup: null, activeTaxGroupId: null, productBasedTaxAllowed: false, productBasedTaxEnabled: false }),
    'overall_tax_only'
  );
  assert.equal(
    deriveLocationTaxMode({ activeTaxGroup: grp, activeTaxGroupId: 5, productBasedTaxAllowed: true, productBasedTaxEnabled: true }),
    'tax_group_with_product_tax'
  );
  assert.equal(
    deriveLocationTaxMode({ activeTaxGroup: null, activeTaxGroupId: null, productBasedTaxAllowed: true, productBasedTaxEnabled: true }),
    'overall_tax_with_product_tax'
  );

  assert.equal(parseBoolSettingFlag('true'), true);
  assert.equal(parseBoolSettingFlag('0'), false);
  assert.deepEqual(formatProductTaxFields({ product_tax_enabled: 0, product_tax_percentage: 12 }), {
    product_tax_enabled: false,
    product_tax_type: null,
    product_tax_id: null,
    product_tax_group_id: null,
    product_tax_name: null,
    product_tax_percentage: null,
  });
  assert.deepEqual(
    formatProductTaxFields({
      product_tax_enabled: 1,
      product_tax_type: 'custom',
      product_tax_name: 'Luxury',
      product_tax_percentage: 18,
    }),
    {
      product_tax_enabled: true,
      product_tax_type: 'custom',
      product_tax_id: null,
      product_tax_group_id: null,
      product_tax_name: 'Luxury',
      product_tax_percentage: 18,
    }
  );
  console.log('   OK All 4 modes & formatting verified.');
}

function testConfig1And2NoRegression() {
  console.log('2. Testing Config 1 (Tax Group only) & Config 2 (Overall Tax only) with productBasedTaxEnabled=false...');
  const gstGroup = {
    id: 10,
    name: 'GST 5%',
    taxes: [
      { id: 1, name: 'CGST', percentage: 2.5, status: 'Active' },
      { id: 2, name: 'SGST', percentage: 2.5, status: 'Active' },
    ],
  };

  const items = [
    { product_id: 1, line_subtotal: 200, product_tax_enabled: true, product_tax_name: 'Ignored 18%', product_tax_percentage: 18 },
    { product_id: 2, line_subtotal: 100, product_tax_enabled: false },
  ];

  // Config 1: Tax Group only ignores item-level product_tax_enabled even if stale flag exists on item
  const c1 = computeOrderTotals({
    subtotal: 300,
    taxPercentage: 12,
    taxGroup: gstGroup,
    items,
    productBasedTaxEnabled: false,
  });
  approx(c1.tax_amount, 15.0, 'Config 1 total tax');
  approx(c1.grand_total, 315.0, 'Config 1 grand total');
  assert.equal(c1.tax_breakdown.length, 2);

  // Config 2: Overall Tax only ignores item-level product_tax_enabled
  const c2 = computeOrderTotals({
    subtotal: 300,
    taxPercentage: 6,
    taxGroup: null,
    items,
    productBasedTaxEnabled: false,
  });
  approx(c2.tax_amount, 18.0, 'Config 2 total tax');
  approx(c2.grand_total, 318.0, 'Config 2 grand total');
  assert.equal(c2.tax_breakdown.length, 1);
  console.log('   OK Config 1 & 2 exact behavior verified.');
}

function testConfig3MixedTaxGroupAndProductWiseDiscountsCoupons() {
  console.log('3. Testing Config 3 (Tax Group + Product-Wise Mixed Cart + Normal Disc + Before/After Coupons)...');
  const gstGroup = {
    id: 10,
    name: 'GST 5%',
    taxes: [
      { id: 1, name: 'CGST', percentage: 2.5, status: 'Active' },
      { id: 2, name: 'SGST', percentage: 2.5, status: 'Active' },
    ],
  };
  const items = [
    // Custom 12%: 200 -> 160 taxable -> 19.20
    {
      product_id: 1,
      quantity: 2,
      price: 100,
      line_subtotal: 200,
      product_tax_enabled: true,
      product_tax_type: 'custom',
      product_tax_name: 'Luxury Cess',
      product_tax_percentage: 12,
    },
    // Exempt 0%: 100 -> 80 taxable -> 0.00
    {
      product_id: 2,
      quantity: 1,
      price: 100,
      line_subtotal: 100,
      product_tax_enabled: true,
      product_tax_type: 'custom',
      product_tax_name: 'Exempt',
      product_tax_percentage: 0,
    },
    // Disabled -> falls back to Tax Group (CGST 2.5% + SGST 2.5%): 100 -> 80 taxable -> 4.00
    {
      product_id: 3,
      quantity: 1,
      price: 100,
      line_subtotal: 100,
      product_tax_enabled: false,
    },
    // Linked Tax Group (VAT 8% + Eco 2% = 10%): 100 -> 80 taxable -> 8.00
    {
      product_id: 4,
      quantity: 1,
      price: 100,
      line_subtotal: 100,
      product_tax_enabled: true,
      product_tax_type: 'tax_group',
      product_tax_group_id: 99,
      product_tax_name: 'Hospitality 10%',
      product_tax_percentage: 10,
      product_tax_components: [
        { tax_id: 51, name: 'VAT', percentage: 8, product_tax_type: 'tax_group', tax_group_id: 99 },
        { tax_id: 52, name: 'Eco Tax', percentage: 2, product_tax_type: 'tax_group', tax_group_id: 99 },
      ],
    },
  ];

  const res = computeOrderTotals({
    subtotal: 500,
    normalDiscountType: 'fixed',
    normalDiscountValue: 50,
    normalDiscountAmountOverride: 50,
    taxPercentage: 5,
    taxGroup: gstGroup,
    coupons: [
      { coupon_type: 'Discount', discount_type: 'fixed', discount_value: 50 },
      { coupon_type: 'Voucher', discount_type: 'fixed', discount_value: 20 },
    ],
    items,
    productBasedTaxEnabled: true,
  });

  approx(res.taxable_subtotal, 400, 'Config 3 taxable_subtotal (500 - 50 norm - 50 before_gst coupon)');
  approx(res.tax_amount, 31.20, 'Config 3 tax_amount (19.20 + 0 + 4.00 + 8.00)');
  approx(res.total_including_gst, 431.20, 'Config 3 total_including_gst');
  approx(res.grand_total, 411.20, 'Config 3 grand_total after Rs 20 Voucher');

  assert.equal(res.item_tax_breakdowns[0].source, 'product_wise');
  approx(res.item_tax_breakdowns[0].total_tax_amount, 19.20);
  assert.equal(res.item_tax_breakdowns[1].source, 'product_wise');
  approx(res.item_tax_breakdowns[1].total_tax_amount, 0.00);
  assert.equal(res.item_tax_breakdowns[2].source, 'tax_group');
  approx(res.item_tax_breakdowns[2].total_tax_amount, 4.00);
  assert.equal(res.item_tax_breakdowns[3].source, 'product_wise');
  approx(res.item_tax_breakdowns[3].total_tax_amount, 8.00);

  // Sum of item taxes === total tax_amount
  const itemTaxSum = res.item_tax_breakdowns.reduce((s, x) => s + x.total_tax_amount, 0);
  approx(itemTaxSum, res.tax_amount, 'Exact sum of item taxes === order tax_amount');
  console.log('   OK Config 3 mixed cart verified.');
}

function testConfig4MixedOverallAndRefunds() {
  console.log('4. Testing Config 4 (Overall 5% + Product-Wise Mixed Cart) & Partial/Final/0% Refunds + Z-Report...');
  const items = [
    {
      product_id: 11,
      quantity: 2,
      price: 100,
      line_subtotal: 200,
      product_tax_enabled: true,
      product_tax_type: 'custom',
      product_tax_name: 'Premium 18%',
      product_tax_percentage: 18,
    },
    {
      product_id: 12,
      quantity: 1,
      price: 100,
      line_subtotal: 100,
      product_tax_enabled: true,
      product_tax_type: 'custom',
      product_tax_name: 'Exempt',
      product_tax_percentage: 0,
    },
    {
      product_id: 13,
      quantity: 1,
      price: 100,
      line_subtotal: 100,
      product_tax_enabled: false,
    },
  ];

  const calc = computeOrderTotals({
    subtotal: 400,
    taxPercentage: 5,
    taxGroup: null,
    items,
    productBasedTaxEnabled: true,
  });

  approx(calc.tax_amount, 41.00, 'Config 4 tax: 36.00 (18% of 200) + 0.00 + 5.00 (5% of 100)');
  approx(calc.grand_total, 441.00);

  // Simulate persisted order + order_items
  const orderItems = [
    {
      id: 1001,
      product_id: 11,
      quantity: 2,
      refunded_quantity: 0,
      price: 100,
      total: 200,
      tax_breakdown: calc.item_tax_breakdowns[0],
      refunded_tax_breakdown: null,
    },
    {
      id: 1002,
      product_id: 12,
      quantity: 1,
      refunded_quantity: 0,
      price: 100,
      total: 100,
      tax_breakdown: calc.item_tax_breakdowns[1],
      refunded_tax_breakdown: null,
    },
    {
      id: 1003,
      product_id: 13,
      quantity: 1,
      refunded_quantity: 0,
      price: 100,
      total: 100,
      tax_breakdown: calc.item_tax_breakdowns[2],
      refunded_tax_breakdown: null,
    },
  ];

  const order = {
    id: 9001,
    subtotal: 400,
    discount_amount: 0,
    coupon_discount_amount: 0,
    tax_percentage: calc.tax_percentage,
    tax_amount: calc.tax_amount,
    tax_breakdown: calc.tax_breakdown,
    grand_total: calc.grand_total,
    payable_amount: calc.grand_total,
    refund_status: 'None',
    refunded_subtotal: 0,
    refunded_discount_amount: 0,
    refunded_coupon_amount: 0,
    refunded_tax_amount: 0,
    refunded_tax_breakdown: null,
    total_refunded_amount: 0,
    items: orderItems,
  };

  // Step 1: Refund ONLY 0% Exempt item -> MUST refund 0.00 tax, NOT leak from 18% or 5% items!
  const snap1 = computeOrderRefundSnapshot(order, {
    currentRefundSubtotal: 100,
    isAllRefunded: false,
    refundItems: [{ order_item_id: 1002, refund_quantity: 1 }],
  });
  approx(snap1.current_reduction.tax_amount, 0.00, 'Step 1 (0% Exempt item) must refund Rs 0.00 tax');
  approx(snap1.current_reduction.final_total, 100.00);
  approx(snap1.new_remaining.tax_amount, 41.00);

  // Apply step 1 mutations to simulated DB rows
  orderItems[1].refunded_quantity = 1;
  orderItems[1].refunded_tax_breakdown = snap1.item_tax_refunds[1002].taxes;
  order.refund_status = 'Partially Refunded';
  order.refunded_subtotal = snap1.cumulative_refunded.subtotal;
  order.refunded_tax_amount = snap1.cumulative_refunded.tax_amount;
  order.refunded_tax_breakdown = snap1.cumulative_refunded_tax_breakdown;
  order.total_refunded_amount = snap1.cumulative_refunded.final_total;

  // Step 2: Refund 1 of 2 Premium 18% items -> MUST refund Rs 18.00 tax!
  const snap2 = computeOrderRefundSnapshot(order, {
    currentRefundSubtotal: 100,
    isAllRefunded: false,
    refundItems: [{ order_item_id: 1001, refund_quantity: 1 }],
  });
  approx(snap2.current_reduction.tax_amount, 18.00, 'Step 2 (1x 18% item) must refund Rs 18.00 tax');
  approx(snap2.current_reduction.final_total, 118.00);
  approx(snap2.new_remaining.tax_amount, 23.00);

  // Z-Report check after Step 2 (18.00 + 5.00 = 23.00 tax left)
  orderItems[0].refunded_quantity = 1;
  orderItems[0].refunded_tax_breakdown = snap2.item_tax_refunds[1001].taxes;
  order.refunded_subtotal = snap2.cumulative_refunded.subtotal;
  order.refunded_tax_amount = snap2.cumulative_refunded.tax_amount;
  order.refunded_tax_breakdown = snap2.cumulative_refunded_tax_breakdown;
  order.total_refunded_amount = snap2.cumulative_refunded.final_total;

  const zRev = computeZReportRevenueFromOrders([order]);
  approx(zRev.gross_sales, 200.00, 'Z-report remaining gross_sales');
  approx(zRev.gst, 23.00, 'Z-report remaining GST after exempt & partial refunds');
  approx(zRev.total_collection, 223.00);
  const zByName = Object.fromEntries(zRev.tax_breakdown.map((t) => [t.name, t.tax_amount]));
  approx(zByName['Premium 18%'], 18.00);
  approx(zByName.Tax, 5.00);

  // Step 3: Final remaining refund (1x Premium 18% + 1x Overall 5%) -> nowAllRefunded = true!
  const snap3 = computeOrderRefundSnapshot(order, {
    currentRefundSubtotal: 200,
    isAllRefunded: true,
    refundItems: [
      { order_item_id: 1001, refund_quantity: 1 },
      { order_item_id: 1003, refund_quantity: 1 },
    ],
  });
  approx(snap3.current_reduction.tax_amount, 23.00, 'Step 3 final refund tax = 18.00 + 5.00');
  approx(snap3.current_reduction.final_total, 223.00);
  approx(snap3.new_remaining.final_total, 0.00);
  approx(snap3.cumulative_refunded.tax_amount, 41.00);
  approx(snap3.cumulative_refunded.final_total, 441.00);
  assert.ok(snap3.item_tax_refunds[1001] && snap3.item_tax_refunds[1003], 'Final refund must still populate item_tax_refunds');
  approx(snap3.item_tax_refunds[1001].total_tax_amount, 18.00);
  approx(snap3.item_tax_refunds[1003].total_tax_amount, 5.00);

  // Collision isolation: Product-wise tax_id=7 + Global tax_id=7 in same order
  const sameIdItems = [
    {
      product_id: 21,
      quantity: 1,
      price: 100,
      line_subtotal: 100,
      product_tax_enabled: true,
      product_tax_type: 'tax',
      product_tax_id: 7,
      product_tax_components: [{ tax_id: 7, name: 'GST 18', percentage: 18, product_tax_type: 'tax' }],
    },
    {
      product_id: 22,
      quantity: 1,
      price: 100,
      line_subtotal: 100,
      product_tax_enabled: false,
    },
  ];
  const sameIdCalc = computeOrderTotals({
    subtotal: 200,
    taxGroup: { id: 1, name: 'SameId Group', taxes: [{ id: 7, name: 'GST 18', percentage: 18, status: 'Active' }] },
    items: sameIdItems,
    productBasedTaxEnabled: true,
  });
  assert.equal(sameIdCalc.tax_breakdown.length, 2, 'Global tax_id=7 and pw tax_id=7 stay distinct buckets in snapshot');
  const norm = normalizeTaxBreakdownArray(sameIdCalc.tax_breakdown);
  assert.equal(norm.length, 2, 'normalizeTaxBreakdownArray keeps pw: and global keys separate');

  const mergedZ = mergeZReportRevenues([
    { gross_sales: 100, gst: 12, tax_breakdown: [{ tax_id: null, name: 'Luxury 12%', percentage: 12, tax_amount: 12 }] },
    { gross_sales: 100, gst: 5, tax_breakdown: [{ tax_id: null, name: 'Tax', percentage: 5, tax_amount: 5 }] },
  ]);
  approx(mergedZ.gst, 17.0);
  console.log('   OK Config 4, 0% Exempt isolation, Partial -> Final refunds & Z-Report verified.');
}

function main() {
  testFourModeDerivationAndFormatting();
  testConfig1And2NoRegression();
  testConfig3MixedTaxGroupAndProductWiseDiscountsCoupons();
  testConfig4MixedOverallAndRefunds();
  console.log('\nALL PRODUCT-WISE TAX UNIT TESTS PASSED!');
  process.exit(0);
}

main();
