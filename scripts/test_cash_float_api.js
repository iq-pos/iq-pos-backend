const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const db = require('../config/db');
const {
  getCashFloatStatus,
  getCurrentShift,
  openShift,
  addTransaction,
  closeShift,
  getShiftsHistory,
  getShiftDetails,
  getShiftSummary,
  getDailyConsolidated,
} = require('../controllers/cashFloatController');

// Mock Express req & res
function mockReqRes(options = {}) {
  const req = {
    user: {
      id: 1,
      business_id: options.user?.business_id || '988',
      username: 'admin',
      role: 'Admin',
      ...options.user,
    },
    query: options.query || {},
    params: options.params || {},
    body: options.body || {},
    headers: options.headers || {},
  };

  const res = {
    statusCode: 200,
    data: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.data = payload;
      return this;
    },
  };

  return { req, res };
}

async function runTests() {
  console.log('🚀 Starting Cash Float API Controller Tests...');

  // Find primary and sub terminals
  const [terminals] = await db.execute('SELECT * FROM terminals ORDER BY id ASC');
  const primaryTerm = terminals.find((t) => t.terminal_type === 'Primary') || terminals[0];
  const subTerm = terminals.find((t) => t.terminal_type === 'Sub') || { id: 999, terminal_type: 'Sub' };
  const businessId = primaryTerm.business_id || '988';

  console.log(`Business ID: ${businessId}`);
  console.log(`Primary Terminal ID: ${primaryTerm.id} (${primaryTerm.terminal_name})`);
  console.log(`Subterminal ID: ${subTerm.id} (${subTerm.terminal_name || 'Sub'})`);

  // Update default user business_id
  const testUser = {
    id: 1,
    business_id: businessId,
    username: 'admin',
    role: 'Admin',
  };

  // 1. Initial Status check (clean state)
  {
    const { req, res } = mockReqRes();
    await getCashFloatStatus(req, res);
    console.log('1. getCashFloatStatus:', res.statusCode, 'isOpen:', res.data.isOpen);
  }

  // 2. Try opening from Subterminal (MUST FAIL with 403)
  {
    const { req, res } = mockReqRes({
      body: {
        terminal_id: subTerm.id,
        opening_float: 1000,
      },
    });
    await openShift(req, res);
    console.log('2. openShift from Subterminal status:', res.statusCode, 'message:', res.data.message);
    if (res.statusCode !== 403 && res.statusCode !== 404) {
      throw new Error('Subterminal should not be allowed to open shift!');
    }
  }

  // 3. Open shift from Primary Terminal (MUST SUCCEED)
  let activeShiftId;
  {
    const { req, res } = mockReqRes({
      body: {
        terminal_id: primaryTerm.id,
        opening_float: 2000.00,
        opening_notes: 'Morning shift opening float test',
        denominations: { '500': 2, '200': 4, '100': 2 },
      },
    });
    await openShift(req, res);
    console.log('3. openShift from Primary status:', res.statusCode, 'shift_number:', res.data.shift_number);
    if (res.statusCode !== 201) {
      throw new Error('Primary terminal openShift failed: ' + JSON.stringify(res.data));
    }
    activeShiftId = res.data.shift_id;
  }

  // 4. Try opening duplicate shift while active (MUST FAIL with 409)
  {
    const { req, res } = mockReqRes({
      body: {
        terminal_id: primaryTerm.id,
        opening_float: 1500.00,
      },
    });
    await openShift(req, res);
    console.log('4. Duplicate openShift status:', res.statusCode, 'message:', res.data.message);
    if (res.statusCode !== 409) {
      throw new Error('Duplicate openShift should be rejected with 409!');
    }
  }

  // 5. Status check now (MUST BE OPEN)
  {
    const { req, res } = mockReqRes();
    await getCashFloatStatus(req, res);
    console.log('5. getCashFloatStatus isOpen:', res.data.isOpen, 'shift_number:', res.data.activeShift?.shift_number);
    if (!res.data.isOpen) throw new Error('Status should be open');
  }

  // 6. Record Cash In (+500)
  {
    const { req, res } = mockReqRes({
      body: {
        shift_id: activeShiftId,
        terminal_id: primaryTerm.id,
        transaction_type: 'Cash In',
        amount: 500.00,
        reason: 'Change replenishment from safe',
      },
    });
    await addTransaction(req, res);
    console.log('6. addTransaction (Cash In):', res.statusCode, 'amount:', res.data.amount);
    if (res.statusCode !== 201) throw new Error('Cash In failed');
  }

  // 7. Record Cash Out (-150)
  {
    const { req, res } = mockReqRes({
      body: {
        shift_id: activeShiftId,
        terminal_id: primaryTerm.id,
        transaction_type: 'Cash Out',
        amount: 150.00,
        reason: 'Emergency milk purchase for tea/coffee',
      },
    });
    await addTransaction(req, res);
    console.log('7. addTransaction (Cash Out):', res.statusCode, 'amount:', res.data.amount);
    if (res.statusCode !== 201) throw new Error('Cash Out failed');
  }

  // 8. getCurrentShift: verify live calculations
  {
    const { req, res } = mockReqRes();
    await getCurrentShift(req, res);
    const s = res.data.shift;
    console.log('8. getCurrentShift:');
    console.log(`   Opening Float: ₹${s.opening_float}`);
    console.log(`   Cash In: ₹${s.live_cash_in}`);
    console.log(`   Cash Out: ₹${s.live_cash_out}`);
    console.log(`   Live Cash Sales: ₹${s.live_cash_sales}`);
    console.log(`   Live Cash Refunds: ₹${s.live_cash_refunds}`);
    console.log(`   Expected Cash: ₹${s.expected_cash}`);
    const expected = 2000 + 500 - 150 + s.live_cash_sales - s.live_cash_refunds;
    if (Math.abs(s.expected_cash - expected) > 0.01) {
      throw new Error(`Expected cash mismatch: got ${s.expected_cash}, calculated ${expected}`);
    }
  }

  // 9. Close shift with physical count (exact match / balanced)
  {
    // Fetch latest expected cash
    const { req: cReq, res: cRes } = mockReqRes();
    await getCurrentShift(cReq, cRes);
    const currentExpected = cRes.data.shift.expected_cash;

    const { req, res } = mockReqRes({
      user: { id: 2, username: 'closing_cashier' }, // User 2 closing shift!
      body: {
        shift_id: activeShiftId,
        actual_cash: currentExpected, // Exactly balanced
        denominations_json: { '500': 4, '200': 1, '100': 1 },
        closing_notes: 'All matched, shift reconciled smoothly',
      },
    });
    await closeShift(req, res);
    console.log('9. closeShift status:', res.statusCode);
    console.log('   Expected:', res.data.shift.expected_cash);
    console.log('   Actual:', res.data.shift.actual_cash);
    console.log('   Discrepancy:', res.data.shift.discrepancy);
    console.log('   Closed By:', res.data.shift.closed_by);
    if (res.statusCode !== 200) throw new Error('closeShift failed');
    if (res.data.shift.discrepancy !== 0) throw new Error('Discrepancy should be 0');
  }

  // 10. Verify Shift is now closed
  {
    const { req, res } = mockReqRes();
    await getCashFloatStatus(req, res);
    console.log('10. getCashFloatStatus after close: isOpen =', res.data.isOpen);
    if (res.data.isOpen) throw new Error('Should not be open');
  }

  // 11. Test Shift Summary (Z-Report payload)
  {
    const { req, res } = mockReqRes({ params: { id: activeShiftId } });
    await getShiftSummary(req, res);
    console.log('11. getShiftSummary status:', res.statusCode, 'shift_number:', res.data.summary?.shift_number);
    if (res.statusCode !== 200) throw new Error('getShiftSummary failed');
  }

  // 12. Test Daily Consolidated Report
  {
    const { req, res } = mockReqRes();
    await getDailyConsolidated(req, res);
    console.log('12. getDailyConsolidated: total_shifts =', res.data.total_shifts, 'summary =', res.data.summary);
    if (res.statusCode !== 200) throw new Error('getDailyConsolidated failed');
  }

  console.log('\n🎉 ALL PHASE 1 & PHASE 2 TESTS PASSED PERFECTLY!');
  process.exit(0);
}

runTests().catch((err) => {
  console.error('\n❌ TEST FAILED:', err);
  process.exit(1);
});