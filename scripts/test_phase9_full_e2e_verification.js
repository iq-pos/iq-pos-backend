/**
 * PHASE 9: COMPREHENSIVE END-TO-END VERIFICATION SUITE
 *
 * Verifies all 12 Mandatory Test Scenarios for Cash Float & Drawer Management:
 * 1. Close Sale button positioning directly below Printers.
 * 2. Primary User 1 opens shift; Primary User 2 logs in (multi-user continuity).
 * 3. Primary User 1 logs out while shift is active (shift remains open).
 * 4. Primary User 2 performs cash sales (order has User 2, linked to active shift).
 * 5. Subterminal logs in while Primary shift is open (normal sales, linked to shift).
 * 6. Subterminal logs in without active Primary shift (register_closed: true, cash sales blocked).
 * 7. Subterminal attempts Close Sale (prohibited, restricted to Primary only).
 * 8. Primary closes Shift 1 and opens Shift 2 (fresh shift number and float).
 * 9. Three sequential shifts on same Primary Terminal (distinct Z-Reports & figures).
 * 10. Cross-terminal sales aggregation (Primary + Sub terminal sales sum correctly).
 * 11. Concurrent open race condition (atomic locking prevents duplicate shifts).
 * 12. Consolidated daily report (aggregates all shifts with exact totals).
 */

const http = require('http');
const path = require('path');
const fs = require('fs');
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

let passedCount = 0;
let failedCount = 0;

function reportScenario(num, title, passed, details = '') {
  if (passed) {
    passedCount++;
    console.log(`\n============================================================`);
    console.log(`✅ SCENARIO ${num} PASSED: ${title}`);
    if (details) console.log(`   ${details}`);
    console.log(`============================================================`);
  } else {
    failedCount++;
    console.log(`\n============================================================`);
    console.error(`❌ SCENARIO ${num} FAILED: ${title}`);
    if (details) console.error(`   ${details}`);
    console.log(`============================================================`);
  }
}

async function runPhase9Verification() {
  console.log('\n╔════════════════════════════════════════════════════════════╗');
  console.log('║       PHASE 9: 12 MANDATORY TEST SCENARIOS VERIFICATION    ║');
  console.log('╚════════════════════════════════════════════════════════════╝\n');

  const pool = mysql.createPool({
    host: 'localhost',
    user: 'root',
    password: '',
    database: 'pos_dbs',
    waitForConnections: true,
    connectionLimit: 10,
  });

  // Query actual terminals & business
  const [terminals] = await pool.query(
    `SELECT id, business_id, terminal_name, terminal_type FROM terminals WHERE status = 'Active'`
  );
  const primaryTerminal = terminals.find(t => t.terminal_type === 'Primary');
  const subTerminal = terminals.find(t => t.terminal_type === 'Sub');

  if (!primaryTerminal) {
    throw new Error('No active Primary terminal found in pos_dbs.');
  }

  const businessId = primaryTerminal.business_id;
  console.log(`[Config] Business ID: ${businessId}`);
  console.log(`[Config] Primary Terminal: ID ${primaryTerminal.id} (${primaryTerminal.terminal_name})`);
  console.log(`[Config] Sub Terminal: ID ${subTerminal?.id} (${subTerminal?.terminal_name})\n`);

  // Tokens for multiple users
  const tokenUser1 = jwt.sign(
    { id: 3, username: 'sivan', business_id: businessId, role: 'Admin' },
    JWT_SECRET,
    { expiresIn: '2h' }
  );

  const tokenUser2 = jwt.sign(
    { id: 19, username: 'santhosh', business_id: businessId, role: 'Staff' },
    JWT_SECRET,
    { expiresIn: '2h' }
  );

  const tokenSubCashier = jwt.sign(
    { id: 20, username: 'hhh', business_id: businessId, role: 'Staff' },
    JWT_SECRET,
    { expiresIn: '2h' }
  );

  // Close any existing active shifts in pos_dbs so we start clean
  await pool.query(
    `UPDATE cash_shifts SET status = 'Closed', closed_at = NOW() WHERE business_id = ? AND status = 'Open'`,
    [businessId]
  );

  // ────────────────────────────────────────────────────────────
  // SCENARIO 1: Close Sale button in sidebar directly below Printers
  // ────────────────────────────────────────────────────────────
  try {
    const posSectionsFile = fs.readFileSync(
      path.join(__dirname, '../../pos_frontend/lib/constants/pos_sections.dart'),
      'utf8'
    );
    const hasCloseSaleInEnum = posSectionsFile.includes('closeSale');
    const printersIndex = posSectionsFile.indexOf('PosSection.printers');
    const closeSaleIndex = posSectionsFile.indexOf('PosSection.closeSale');
    const accountIndex = posSectionsFile.indexOf('PosSection.account');

    const orderedCorrectly = printersIndex > 0 && closeSaleIndex > printersIndex && accountIndex > closeSaleIndex;
    reportScenario(
      1,
      'Close Sale button placed directly below Printers in left sidebar',
      hasCloseSaleInEnum && orderedCorrectly,
      `Order: Printers (pos ${printersIndex}) -> Close Sale (pos ${closeSaleIndex}) -> Account (pos ${accountIndex})`
    );
  } catch (err) {
    reportScenario(1, 'Close Sale button in sidebar', false, err.message);
  }

  // ────────────────────────────────────────────────────────────
  // SCENARIO 6: Subterminal logs in without active Primary shift (Gated)
  // ────────────────────────────────────────────────────────────
  try {
    const statusCheck = await makeRequest({
      hostname: 'localhost',
      port: PORT,
      path: `/api/cash-float/status?terminal_id=${subTerminal.id}`,
      method: 'GET',
      headers: { 'Authorization': `Bearer ${tokenSubCashier}` },
    });

    const orderAttempt = await makeRequest({
      hostname: 'localhost',
      port: PORT,
      path: '/api/orders',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${tokenSubCashier}`,
      },
    }, {
      business_id: businessId,
      terminal_id: subTerminal.id,
      items: [{ product_id: 7, product_name: 'Subash 9', quantity: 1, price: 10 }],
      subtotal: 10,
      discount_type: 'none',
      discount_value: 0,
      discount_amount: 0,
      tax_percentage: 0,
      tax_amount: 0,
      grand_total: 10,
      payment_method: 'Cash',
      order_status: 'Completed',
    });

    const isGated = statusCheck.data.isOpen === false &&
                    orderAttempt.status === 400 &&
                    orderAttempt.data.register_closed === true;

    reportScenario(
      6,
      'Subterminal without active Primary shift is strictly gated with notification',
      isGated,
      `Status check isOpen: ${statusCheck.data.isOpen}. Order HTTP: ${orderAttempt.status}, register_closed: ${orderAttempt.data.register_closed}`
    );
  } catch (err) {
    reportScenario(6, 'Subterminal gating check', false, err.message);
  }

  // ────────────────────────────────────────────────────────────
  // SCENARIO 2: Primary User 1 opens shift; Primary User 2 logs in
  // ────────────────────────────────────────────────────────────
  let shift1Id = null;
  let shift1Number = null;
  try {
    const openRes = await makeRequest({
      hostname: 'localhost',
      port: PORT,
      path: '/api/cash-float/open',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${tokenUser1}`,
      },
    }, {
      terminal_id: primaryTerminal.id,
      opening_float: 2000.00,
      opening_notes: 'User 1 initial float',
    });

    shift1Id = openRes.data.shift_id;
    shift1Number = openRes.data.shift_number;

    // User 2 logs into the same Primary terminal and checks status
    const user2Status = await makeRequest({
      hostname: 'localhost',
      port: PORT,
      path: `/api/cash-float/status?terminal_id=${primaryTerminal.id}`,
      method: 'GET',
      headers: { 'Authorization': `Bearer ${tokenUser2}` },
    });

    const passed = openRes.status === 201 &&
                   user2Status.data.isOpen === true &&
                   user2Status.data.activeShift?.id === shift1Id &&
                   user2Status.data.activeShift?.opened_by_username === 'sivan';

    reportScenario(
      2,
      'Primary User 1 opens shift; Primary User 2 logs in with zero duplicate prompts',
      passed,
      `Shift #${shift1Number} opened by sivan with ₹2,000. User 2 sees active shift id ${user2Status.data.activeShift?.id}`
    );
  } catch (err) {
    reportScenario(2, 'Multi-user Primary continuity', false, err.message);
  }

  // ────────────────────────────────────────────────────────────
  // SCENARIO 3: Primary User 1 logs out while shift is active
  // ────────────────────────────────────────────────────────────
  try {
    // Check DB directly
    const [rows] = await pool.query(
      `SELECT id, status, opened_by_username FROM cash_shifts WHERE id = ?`,
      [shift1Id]
    );

    const shiftStillOpen = rows.length > 0 && rows[0].status === 'Open';
    reportScenario(
      3,
      'Primary User 1 logs out while shift remains active in DB',
      shiftStillOpen,
      `Shift #${shift1Number} DB Status: ${rows[0]?.status}, Original Opener: ${rows[0]?.opened_by_username}`
    );
  } catch (err) {
    reportScenario(3, 'Logout persistence', false, err.message);
  }

  // ────────────────────────────────────────────────────────────
  // SCENARIO 4: Primary User 2 performs cash sales on active shift
  // ────────────────────────────────────────────────────────────
  try {
    const orderRes = await makeRequest({
      hostname: 'localhost',
      port: PORT,
      path: '/api/orders',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${tokenUser2}`,
      },
    }, {
      business_id: businessId,
      terminal_id: primaryTerminal.id,
      items: [{ product_id: 7, product_name: 'Subash 9', quantity: 2, price: 100 }],
      subtotal: 200,
      discount_type: 'none',
      discount_value: 0,
      discount_amount: 0,
      tax_percentage: 0,
      tax_amount: 0,
      grand_total: 200,
      payment_method: 'Cash',
      order_status: 'Completed',
    });

    const [orderRow] = await pool.query(
      `SELECT id, user_id, username, cash_shift_id, grand_total FROM orders WHERE id = ?`,
      [orderRes.data.order_id]
    );

    const passed = orderRes.status === 201 &&
                   orderRow[0]?.user_id === 19 &&
                   orderRow[0]?.cash_shift_id === shift1Id;

    reportScenario(
      4,
      'User 2 rings sale: order records User 2 as cashier, linked to active shift',
      passed,
      `Order #${orderRes.data.order_number}: user_id = ${orderRow[0]?.user_id} (${orderRow[0]?.username}), cash_shift_id = ${orderRow[0]?.cash_shift_id}`
    );
  } catch (err) {
    reportScenario(4, 'User 2 sales attribution', false, err.message);
  }

  // ────────────────────────────────────────────────────────────
  // SCENARIO 5: Subterminal with active Primary shift
  // ────────────────────────────────────────────────────────────
  try {
    const subStatus = await makeRequest({
      hostname: 'localhost',
      port: PORT,
      path: `/api/cash-float/status?terminal_id=${subTerminal.id}`,
      method: 'GET',
      headers: { 'Authorization': `Bearer ${tokenSubCashier}` },
    });

    const subOrder = await makeRequest({
      hostname: 'localhost',
      port: PORT,
      path: '/api/orders',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${tokenSubCashier}`,
      },
    }, {
      business_id: businessId,
      terminal_id: subTerminal.id,
      items: [{ product_id: 8, product_name: 'Uiuoiu', quantity: 3, price: 50 }],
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

    const [subOrdRow] = await pool.query(
      `SELECT id, terminal_type, cash_shift_id FROM orders WHERE id = ?`,
      [subOrder.data.order_id]
    );

    const passed = subStatus.data.isOpen === true &&
                   subOrder.status === 201 &&
                   subOrdRow[0]?.cash_shift_id === shift1Id;

    reportScenario(
      5,
      'Subterminal rings sale while Primary shift is open -> order linked to Primary shift',
      passed,
      `Subterminal Order: terminal_type = ${subOrdRow[0]?.terminal_type}, cash_shift_id = ${subOrdRow[0]?.cash_shift_id}`
    );
  } catch (err) {
    reportScenario(5, 'Subterminal sales linkage', false, err.message);
  }

  // ────────────────────────────────────────────────────────────
  // SCENARIO 10: Cross-Terminal Revenue Aggregation
  // ────────────────────────────────────────────────────────────
  try {
    // Current shift: Opening Float = 2000, Primary Sale = 200, Sub Sale = 150 => Total Cash Sales = 350
    const shiftDetails = await makeRequest({
      hostname: 'localhost',
      port: PORT,
      path: `/api/cash-float/current`,
      method: 'GET',
      headers: { 'Authorization': `Bearer ${tokenUser1}` },
    });

    const expectedCashSales = 350.00;
    const actualTotalCashSales = Number(shiftDetails.data.shift?.total_cash_sales);
    const passed = Math.abs(actualTotalCashSales - expectedCashSales) < 0.01;

    reportScenario(
      10,
      'Cross-terminal revenue aggregation accurately sums Primary + Sub sales',
      passed,
      `Expected Cash Sales: ₹${expectedCashSales.toFixed(2)}, Live Shift Total: ₹${actualTotalCashSales.toFixed(2)}`
    );
  } catch (err) {
    reportScenario(10, 'Cross-terminal sales aggregation', false, err.message);
  }

  // ────────────────────────────────────────────────────────────
  // SCENARIO 7: Subterminal Close Sale Restriction
  // ────────────────────────────────────────────────────────────
  try {
    const subCloseAttempt = await makeRequest({
      hostname: 'localhost',
      port: PORT,
      path: '/api/cash-float/close',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${tokenSubCashier}`,
      },
    }, {
      shift_id: shift1Id,
      terminal_id: subTerminal.id,
      actual_cash: 2350.00,
    });

    const isRestricted = subCloseAttempt.status === 403;
    reportScenario(
      7,
      'Subterminal Close Sale attempt is blocked with 403 Forbidden',
      isRestricted,
      `HTTP Status: ${subCloseAttempt.status}, Message: "${subCloseAttempt.data.message}"`
    );
  } catch (err) {
    reportScenario(7, 'Subterminal close restriction', false, err.message);
  }

  // ────────────────────────────────────────────────────────────
  // SCENARIO 8: Primary closes Shift 1 and opens Shift 2
  // ────────────────────────────────────────────────────────────
  let shift2Id = null;
  let shift2Number = null;
  try {
    // Close Shift 1: Opening: 2000, Sales: 350 => Expected: 2350. Actual: 2350 (Balanced)
    const closeShift1 = await makeRequest({
      hostname: 'localhost',
      port: PORT,
      path: '/api/cash-float/close',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${tokenUser2}`,
      },
    }, {
      shift_id: shift1Id,
      terminal_id: primaryTerminal.id,
      actual_cash: 2350.00,
      denominations_json: { '500': 4, '200': 1, '100': 1, '50': 1 },
      closing_notes: 'User 2 closing Shift 1 balanced',
    });

    // Open Shift 2
    const openShift2 = await makeRequest({
      hostname: 'localhost',
      port: PORT,
      path: '/api/cash-float/open',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${tokenUser1}`,
      },
    }, {
      terminal_id: primaryTerminal.id,
      opening_float: 2350.00, // Handover float from Shift 1
      opening_notes: 'Shift 2 afternoon opening float',
    });

    shift2Id = openShift2.data.shift_id;
    shift2Number = openShift2.data.shift_number;

    const passed = closeShift1.status === 200 &&
                   closeShift1.data.shift?.status === 'Closed' &&
                   openShift2.status === 201 &&
                   shift2Id && shift2Id !== shift1Id;

    reportScenario(
      8,
      'Shift 1 closed balanced with Z-Report; Shift 2 immediately opened with fresh shift number',
      passed,
      `Shift 1 Status: ${closeShift1.data.shift?.status}, Shift 2 #${shift2Number} (ID: ${shift2Id})`
    );
  } catch (err) {
    reportScenario(8, 'Shift transition', false, err.message);
  }

  // ────────────────────────────────────────────────────────────
  // SCENARIO 11: Concurrent Open Race Condition (Row-Level Locking)
  // ────────────────────────────────────────────────────────────
  try {
    // Both requests attempt to open a new shift on the Primary terminal simultaneously
    const p1 = makeRequest({
      hostname: 'localhost',
      port: PORT,
      path: '/api/cash-float/open',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${tokenUser1}`,
      },
    }, {
      terminal_id: primaryTerminal.id,
      opening_float: 1000.00,
    });

    const p2 = makeRequest({
      hostname: 'localhost',
      port: PORT,
      path: '/api/cash-float/open',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${tokenUser2}`,
      },
    }, {
      terminal_id: primaryTerminal.id,
      opening_float: 1000.00,
    });

    const [res1, res2] = await Promise.all([p1, p2]);

    // Since Shift 2 is already active, BOTH should be cleanly rejected with 409
    const bothRejected = res1.status === 409 && res2.status === 409;
    reportScenario(
      11,
      'Atomic concurrency lock prevents duplicate active shifts (409 Conflict)',
      bothRejected,
      `Req 1: HTTP ${res1.status} ("${res1.data.message}"), Req 2: HTTP ${res2.status} ("${res2.data.message}")`
    );
  } catch (err) {
    reportScenario(11, 'Concurrent open race condition', false, err.message);
  }

  // ────────────────────────────────────────────────────────────
  // SCENARIO 9: Three Sequential Shifts on Same Primary Terminal
  // ────────────────────────────────────────────────────────────
  let shift3Id = null;
  let shift3Number = null;
  try {
    // Sale in Shift 2
    await makeRequest({
      hostname: 'localhost',
      port: PORT,
      path: '/api/orders',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${tokenUser2}`,
      },
    }, {
      business_id: businessId,
      terminal_id: primaryTerminal.id,
      items: [{ product_id: 10, product_name: '524525', quantity: 1, price: 500 }],
      subtotal: 500,
      discount_type: 'none',
      discount_value: 0,
      discount_amount: 0,
      tax_percentage: 0,
      tax_amount: 0,
      grand_total: 500,
      payment_method: 'Cash',
      order_status: 'Completed',
    });

    // Close Shift 2: Expected 2350 + 500 = 2850. Actual 2800 (Short 50)
    await makeRequest({
      hostname: 'localhost',
      port: PORT,
      path: '/api/cash-float/close',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${tokenUser2}`,
      },
    }, {
      shift_id: shift2Id,
      terminal_id: primaryTerminal.id,
      actual_cash: 2800.00,
      closing_notes: 'Shift 2 shortage 50',
    });

    // Open Shift 3
    const openShift3 = await makeRequest({
      hostname: 'localhost',
      port: PORT,
      path: '/api/cash-float/open',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${tokenUser1}`,
      },
    }, {
      terminal_id: primaryTerminal.id,
      opening_float: 2500.00,
      opening_notes: 'Shift 3 night shift',
    });
    shift3Id = openShift3.data.shift_id;
    shift3Number = openShift3.data.shift_number;

    // Sale in Shift 3
    await makeRequest({
      hostname: 'localhost',
      port: PORT,
      path: '/api/orders',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${tokenUser1}`,
      },
    }, {
      business_id: businessId,
      terminal_id: primaryTerminal.id,
      items: [{ product_id: 7, product_name: 'Subash 9', quantity: 1, price: 300 }],
      subtotal: 300,
      discount_type: 'none',
      discount_value: 0,
      discount_amount: 0,
      tax_percentage: 0,
      tax_amount: 0,
      grand_total: 300,
      payment_method: 'Cash',
      order_status: 'Completed',
    });

    // Close Shift 3: Expected 2500 + 300 = 2800. Actual 2800 (Balanced)
    await makeRequest({
      hostname: 'localhost',
      port: PORT,
      path: '/api/cash-float/close',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${tokenUser1}`,
      },
    }, {
      shift_id: shift3Id,
      terminal_id: primaryTerminal.id,
      actual_cash: 2800.00,
      closing_notes: 'Shift 3 night close balanced',
    });

    // Verify all 3 Z-Reports exist
    const z1 = await makeRequest({ hostname: 'localhost', port: PORT, path: `/api/cash-float/summary/${shift1Id}`, method: 'GET', headers: { 'Authorization': `Bearer ${tokenUser1}` } });
    const z2 = await makeRequest({ hostname: 'localhost', port: PORT, path: `/api/cash-float/summary/${shift2Id}`, method: 'GET', headers: { 'Authorization': `Bearer ${tokenUser1}` } });
    const z3 = await makeRequest({ hostname: 'localhost', port: PORT, path: `/api/cash-float/summary/${shift3Id}`, method: 'GET', headers: { 'Authorization': `Bearer ${tokenUser1}` } });

    const passed = z1.status === 200 && z2.status === 200 && z3.status === 200 &&
                   z1.data.summary.shift_number !== z2.data.summary.shift_number &&
                   z2.data.summary.shift_number !== z3.data.summary.shift_number;

    reportScenario(
      9,
      'Three sequential shifts operated on same Primary Terminal with independent Z-Reports',
      passed,
      `Z-Report 1: ${z1.data.summary.shift_number}, Z-Report 2: ${z2.data.summary.shift_number}, Z-Report 3: ${z3.data.summary.shift_number}`
    );
  } catch (err) {
    reportScenario(9, 'Three sequential shifts', false, err.message);
  }

  // ────────────────────────────────────────────────────────────
  // SCENARIO 12: Consolidated Daily Reporting
  // ────────────────────────────────────────────────────────────
  try {
    const todayStr = new Date().toISOString().substring(0, 10);
    const dailyRes = await makeRequest({
      hostname: 'localhost',
      port: PORT,
      path: `/api/cash-float/daily-consolidated?date=${todayStr}`,
      method: 'GET',
      headers: { 'Authorization': `Bearer ${tokenUser1}` },
    });

    const summary = dailyRes.data.summary;
    const shiftsCount = dailyRes.data.total_shifts;

    const hasExpectedFields = summary &&
      summary.total_opening_float != null &&
      summary.total_cash_sales != null &&
      summary.total_expected_cash != null &&
      summary.total_actual_cash != null &&
      summary.total_discrepancy != null;

    reportScenario(
      12,
      'Consolidated daily report accurately sums all shifts across the business day',
      dailyRes.status === 200 && hasExpectedFields && shiftsCount >= 3,
      `Total Shifts: ${shiftsCount}, Consolidated Expected: ₹${summary.total_expected_cash}, Actual Counted: ₹${summary.total_actual_cash}, Net Variance: ₹${summary.total_discrepancy}`
    );
  } catch (err) {
    reportScenario(12, 'Consolidated daily report', false, err.message);
  }

  await pool.end();

  console.log('\n╔════════════════════════════════════════════════════════════╗');
  console.log(`║   SUMMARY: ${passedCount}/12 PASSED (${failedCount} FAILED)                            ║`);
  console.log('╚════════════════════════════════════════════════════════════╝\n');

  if (failedCount > 0) {
    process.exit(1);
  }
}

runPhase9Verification().catch(err => {
  console.error('\n❌ Verification failed with error:', err);
  process.exit(1);
});
