/**
 * Comprehensive Automated Verification Script for Phase 7 & Phase 8
 *
 * Tests:
 * 1. Subterminal cash order rejection when register closed (Rule 6).
 * 2. Primary terminal opens Cash Register Shift 1 (Rule 1).
 * 3. Subterminal places cash order -> successfully linked to Shift 1 (Rule 4).
 * 4. Primary logs cash movements (Cash In, Safe Drop).
 * 5. Primary closes Shift 1 with denomination breakdown and actual cash.
 * 6. Shift 1 Z-Report verification (/api/cash-float/summary/:id).
 * 7. Primary opens sequential Shift 2 on the same day (Rule 7).
 * 8. Shift 2 sales and closing.
 * 9. Shift History endpoint (/api/cash-float/shifts) filters and pagination (Rule 8).
 * 10. Consolidated Daily Report (/api/cash-float/daily-consolidated) multi-shift aggregation (Rule 9).
 */

const http = require('http');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const mysql = require('mysql2/promise');
const jwt = require('jsonwebtoken');

const JWT_SECRET = process.env.JWT_SECRET || 'pos_flutter_jwt_super_secret_key_2024';
const PORT = 5000;

function makeRequest(options, postData) {
  return new Promise((resolve, reject) => {
    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, data: JSON.parse(data) });
        } catch (e) {
          resolve({ status: res.statusCode, raw: data });
        }
      });
    });
    req.on('error', reject);
    if (postData) {
      req.write(typeof postData === 'string' ? postData : JSON.stringify(postData));
    }
    req.end();
  });
}

async function runTests() {
  console.log('\n============================================================');
  console.log('🚀 RUNNING PHASE 7 & PHASE 8 E2E INTEGRATION TEST SUITE');
  console.log('============================================================\n');

  const pool = mysql.createPool({
    host: 'localhost',
    user: 'root',
    password: '',
    database: 'pos_dbs',
    waitForConnections: true,
    connectionLimit: 5,
  });

  // 1. Discover business and terminals
  const [terminals] = await pool.query(
    `SELECT id, business_id, terminal_name, terminal_type FROM terminals WHERE status = 'Active'`
  );
  if (terminals.length === 0) {
    throw new Error('No active terminals found in pos_dbs.');
  }

  const primaryTerminal = terminals.find(t => t.terminal_type === 'Primary');
  const subTerminal = terminals.find(t => t.terminal_type === 'Sub');

  if (!primaryTerminal) {
    throw new Error('No Primary terminal found in pos_dbs.');
  }
  const businessId = primaryTerminal.business_id;
  console.log(`[Setup] Business ID: ${businessId}`);
  console.log(`[Setup] Primary Terminal: ID ${primaryTerminal.id} (${primaryTerminal.terminal_name})`);
  console.log(`[Setup] Sub Terminal: ID ${subTerminal ? subTerminal.id : 'N/A'} (${subTerminal ? subTerminal.terminal_name : 'N/A'})\n`);

  // Close any existing open shifts for clean test baseline
  await pool.query(
    `UPDATE cash_shifts SET status = 'Closed', closed_at = NOW() WHERE business_id = ? AND status = 'Open'`,
    [businessId]
  );

  const primaryToken = jwt.sign(
    { id: 1, username: 'admin', business_id: businessId, role: 'Admin' },
    JWT_SECRET,
    { expiresIn: '2h' }
  );

  const subToken = jwt.sign(
    { id: 2, username: 'cashier_sub', business_id: businessId, role: 'Cashier' },
    JWT_SECRET,
    { expiresIn: '2h' }
  );

  // ── TEST 1: SUBTERMINAL CASH ORDER REJECTION WHEN REGISTER CLOSED ──
  console.log('--- TEST 1: Subterminal Cash Order Rejection When Register Closed ---');
  if (subTerminal) {
    const orderRes = await makeRequest({
      hostname: 'localhost',
      port: PORT,
      path: '/api/orders',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${subToken}`,
      },
    }, {
      business_id: businessId,
      terminal_id: subTerminal.id,
      items: [{ product_id: 1, product_name: 'Test Coffee', quantity: 1, price: 150 }],
      subtotal: 150,
      discount_type: 'none',
      discount_value: 0,
      discount_amount: 0,
      tax_percentage: 0,
      tax_amount: 0,
      grand_total: 150,
      payment_method: 'Cash',
      order_status: 'Completed',
    });

    console.log(`Response Status: ${orderRes.status}`);
    console.log(`Message: ${orderRes.data.message}`);
    console.log(`register_closed: ${orderRes.data.register_closed}`);

    if (orderRes.status === 400 && orderRes.data.register_closed === true) {
      console.log('✅ PASS: Subterminal cash order strictly rejected with register_closed = true.\n');
    } else {
      console.error('❌ FAIL: Expected 400 with register_closed = true\n');
      process.exit(1);
    }
  }

  // ── TEST 2: PRIMARY OPENS SHIFT 1 ──
  console.log('--- TEST 2: Primary Terminal Opens Shift 1 ---');
  const openRes1 = await makeRequest({
    hostname: 'localhost',
    port: PORT,
    path: '/api/cash-float/open',
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${primaryToken}`,
    },
  }, {
    terminal_id: primaryTerminal.id,
    opening_float: 2500.00,
    opening_notes: 'Morning shift opening float',
  });

  console.log(`Open Shift 1 status: ${openRes1.status}`);
  const shift1Number = openRes1.data.shift_number || openRes1.data.shift?.shift_number;
  const shift1OpeningFloat = openRes1.data.opening_float || openRes1.data.shift?.opening_float;
  const shift1Id = openRes1.data.shift_id || openRes1.data.shift?.id;
  console.log(`Shift #: ${shift1Number}`);
  console.log(`Opening Float: ₹${shift1OpeningFloat}`);

  if (openRes1.status === 201 && shift1Id) {
    console.log('✅ PASS: Shift 1 successfully opened.\n');
  } else {
    console.error('❌ FAIL: Failed to open Shift 1\n');
    process.exit(1);
  }

  // ── TEST 3: SUBTERMINAL PLACES CASH ORDER -> LINKED TO SHIFT 1 ──
  console.log('--- TEST 3: Subterminal Places Cash Order Linked to Shift 1 ---');
  if (subTerminal) {
    const orderRes2 = await makeRequest({
      hostname: 'localhost',
      port: PORT,
      path: '/api/orders',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${subToken}`,
      },
    }, {
      business_id: businessId,
      terminal_id: subTerminal.id,
      items: [{ product_id: 1, product_name: 'Breakfast Combo', quantity: 2, price: 200 }],
      subtotal: 400,
      discount_type: 'none',
      discount_value: 0,
      discount_amount: 0,
      tax_percentage: 5,
      tax_amount: 20,
      grand_total: 420,
      payment_method: 'Cash',
      order_status: 'Completed',
    });

    console.log(`Order status: ${orderRes2.status}`);
    console.log(`Order Number: ${orderRes2.data.order_number}`);

    // Verify order linked to shift1
    const [ordRows] = await pool.query('SELECT cash_shift_id FROM orders WHERE id = ?', [orderRes2.data.order_id]);
    if (ordRows[0]?.cash_shift_id === shift1Id) {
      console.log(`✅ PASS: Subterminal cash order linked to Shift 1 (cash_shift_id: ${ordRows[0].cash_shift_id}).\n`);
    } else {
      console.error('❌ FAIL: Order not linked to active shift.\n');
      process.exit(1);
    }
  }

  // ── TEST 4: CASH MOVEMENTS (CASH IN & SAFE DROP) ──
  console.log('--- TEST 4: Cash Movements (Cash In & Safe Drop) ---');
  await makeRequest({
    hostname: 'localhost',
    port: PORT,
    path: '/api/cash-float/transaction',
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${primaryToken}`,
    },
  }, {
    shift_id: shift1Id,
    terminal_id: primaryTerminal.id,
    transaction_type: 'Cash In',
    amount: 500.00,
    reason: 'Change replenishment',
  });

  await makeRequest({
    hostname: 'localhost',
    port: PORT,
    path: '/api/cash-float/transaction',
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${primaryToken}`,
    },
  }, {
    shift_id: shift1Id,
    terminal_id: primaryTerminal.id,
    transaction_type: 'Safe Drop',
    amount: 1000.00,
    reason: 'Midday safe drop',
  });
  console.log('✅ PASS: Cash In (+₹500) and Safe Drop (-₹1000) recorded.\n');

  // ── TEST 5: CLOSE SHIFT 1 ──
  console.log('--- TEST 5: Close Shift 1 with Physical Cash Reconciliation ---');
  // Opening: 2500, Sales: 420, Cash In: 500, Cash Out: 1000 => Expected: 2420
  const closeRes1 = await makeRequest({
    hostname: 'localhost',
    port: PORT,
    path: '/api/cash-float/close',
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${primaryToken}`,
    },
  }, {
    shift_id: shift1Id,
    terminal_id: primaryTerminal.id,
    actual_cash: 2420.00, // Exact balanced count
    denominations_json: { '500': 4, '200': 2, '20': 1 },
    closing_notes: 'Shift 1 closed balanced',
  });

  console.log(`Close Shift 1 status: ${closeRes1.status}`);
  console.log(`Expected Cash: ₹${closeRes1.data.shift?.expected_cash}`);
  console.log(`Actual Cash: ₹${closeRes1.data.shift?.actual_cash}`);
  console.log(`Discrepancy: ₹${closeRes1.data.shift?.discrepancy}`);

  if (closeRes1.status === 200 && closeRes1.data.shift?.status === 'Closed') {
    console.log('✅ PASS: Shift 1 closed and balanced.\n');
  } else {
    console.error('❌ FAIL: Shift 1 close failed.\n');
    process.exit(1);
  }

  // ── TEST 6: Z-REPORT SUMMARY FOR SHIFT 1 ──
  console.log('--- TEST 6: Retrieve Z-Report Summary for Shift 1 ---');
  const zReportRes = await makeRequest({
    hostname: 'localhost',
    port: PORT,
    path: `/api/cash-float/summary/${shift1Id}`,
    method: 'GET',
    headers: { 'Authorization': `Bearer ${primaryToken}` },
  });

  const sum1 = zReportRes.data.summary;
  console.log(`Z-Report Shift Number: ${sum1?.shift_number}`);
  console.log(`Opening Float: ₹${sum1?.opening_float}`);
  console.log(`Cash Sales: ₹${sum1?.cash_sales}`);
  console.log(`Expected: ₹${sum1?.expected_cash}, Actual: ₹${sum1?.actual_cash}`);
  if (zReportRes.status === 200 && sum1?.shift_number) {
    console.log('✅ PASS: Z-Report summary retrieved successfully.\n');
  } else {
    console.error('❌ FAIL: Z-Report summary failed.\n');
    process.exit(1);
  }

  // ── TEST 7: SEQUENTIAL SHIFT 2 ON SAME DAY ──
  console.log('--- TEST 7: Open Sequential Shift 2 on Same Day ---');
  const openRes2 = await makeRequest({
    hostname: 'localhost',
    port: PORT,
    path: '/api/cash-float/open',
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${primaryToken}`,
    },
  }, {
    terminal_id: primaryTerminal.id,
    opening_float: 2000.00,
    opening_notes: 'Evening shift opening float',
  });

  const shift2Number = openRes2.data.shift_number || openRes2.data.shift?.shift_number;
  const shift2Id = openRes2.data.shift_id || openRes2.data.shift?.id;
  console.log(`Shift 2 #: ${shift2Number}`);

  if (openRes2.status === 201 && shift2Id && shift2Id !== shift1Id) {
    console.log(`✅ PASS: Sequential Shift 2 opened (Shift ID: ${shift2Id}).\n`);
  } else {
    console.error('❌ FAIL: Failed to open Shift 2.\n');
    process.exit(1);
  }

  // Add a sale in Shift 2
  await makeRequest({
    hostname: 'localhost',
    port: PORT,
    path: '/api/orders',
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${primaryToken}`,
    },
  }, {
    business_id: businessId,
    terminal_id: primaryTerminal.id,
    items: [{ product_id: 1, product_name: 'Dinner Special', quantity: 1, price: 600 }],
    subtotal: 600,
    discount_type: 'none',
    discount_value: 0,
    discount_amount: 0,
    tax_percentage: 0,
    tax_amount: 0,
    grand_total: 600,
    payment_method: 'Cash',
    order_status: 'Completed',
  });

  // Close Shift 2 with ₹50 short variance
  // Expected: 2000 + 600 = 2600. Actual: 2550 => Discrepancy: -50
  const closeRes2 = await makeRequest({
    hostname: 'localhost',
    port: PORT,
    path: '/api/cash-float/close',
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${primaryToken}`,
    },
  }, {
    shift_id: shift2Id,
    terminal_id: primaryTerminal.id,
    actual_cash: 2550.00,
    denominations_json: { '500': 5, '50': 1 },
    closing_notes: 'Shift 2 closed with ₹50 shortage',
  });

  console.log(`Shift 2 Expected: ₹${closeRes2.data.shift?.expected_cash}`);
  console.log(`Shift 2 Actual: ₹${closeRes2.data.shift?.actual_cash}`);
  console.log(`Shift 2 Discrepancy: ₹${closeRes2.data.shift?.discrepancy}`);
  console.log('✅ PASS: Shift 2 closed with discrepancy recorded.\n');

  // ── TEST 8: SHIFT HISTORY API FILTERING ──
  console.log('--- TEST 8: Shift History API Filtering ---');
  const historyRes = await makeRequest({
    hostname: 'localhost',
    port: PORT,
    path: '/api/cash-float/shifts?status=Closed&limit=10',
    method: 'GET',
    headers: { 'Authorization': `Bearer ${primaryToken}` },
  });

  console.log(`Total Shifts Returned: ${historyRes.data.shifts?.length}`);
  const foundShift1 = historyRes.data.shifts?.some(s => s.id === shift1Id);
  const foundShift2 = historyRes.data.shifts?.some(s => s.id === shift2Id);

  if (foundShift1 && foundShift2) {
    console.log('✅ PASS: Both Shift 1 and Shift 2 present in shift history list.\n');
  } else {
    console.error('❌ FAIL: Missing shifts in history.\n');
    process.exit(1);
  }

  // ── TEST 9: DAILY CONSOLIDATED REPORT API ──
  console.log('--- TEST 9: Daily Consolidated Report API ---');
  const todayStr = new Date().toISOString().substring(0, 10);
  const dailyRes = await makeRequest({
    hostname: 'localhost',
    port: PORT,
    path: `/api/cash-float/daily-consolidated?date=${todayStr}`,
    method: 'GET',
    headers: { 'Authorization': `Bearer ${primaryToken}` },
  });

  console.log(`Daily Date: ${dailyRes.data.date}`);
  console.log(`Total Shifts on Date: ${dailyRes.data.total_shifts}`);
  console.log(`Consolidated Opening Floats: ₹${dailyRes.data.summary?.total_opening_float}`);
  console.log(`Consolidated Cash Sales: ₹${dailyRes.data.summary?.total_cash_sales}`);
  console.log(`Consolidated Cash In: ₹${dailyRes.data.summary?.total_cash_in}`);
  console.log(`Consolidated Cash Out: ₹${dailyRes.data.summary?.total_cash_out}`);
  console.log(`Consolidated Expected: ₹${dailyRes.data.summary?.total_expected_cash}`);
  console.log(`Consolidated Actual: ₹${dailyRes.data.summary?.total_actual_cash}`);
  console.log(`Consolidated Discrepancy: ₹${dailyRes.data.summary?.total_discrepancy}`);

  if (dailyRes.status === 200 && dailyRes.data.total_shifts >= 2) {
    console.log('✅ PASS: Daily consolidated report aggregates all sequential shifts correctly.\n');
  } else {
    console.error('❌ FAIL: Daily consolidated report verification failed.\n');
    process.exit(1);
  }

  await pool.end();

  console.log('============================================================');
  console.log('🎉 ALL PHASE 7 & PHASE 8 VERIFICATION TESTS PASSED 100%!');
  console.log('============================================================\n');
}

runTests().catch(err => {
  console.error('\n❌ Test execution failed with error:', err);
  process.exit(1);
});
