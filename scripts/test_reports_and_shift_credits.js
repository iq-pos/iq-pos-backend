// pos_backend/scripts/test_reports_and_shift_credits.js
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const db = require('../config/db');
const { getTodaysReport, getHourlyReport } = require('../controllers/reportController');
const { getShiftSummary } = require('../controllers/cashFloatController');

async function testCreditsInReports() {
  console.log('--- Testing Credits in Shift and Reports Controllers ---');

  // Verify DB connection
  const [testRow] = await db.execute('SELECT 1 AS alive');
  if (!testRow || testRow[0].alive !== 1) {
    throw new Error('Database connection failed.');
  }

  // 1. Test getTodaysReport
  let todaysData = null;
  let todaysStatus = 200;
  const todaysReq = {
    user: { business_id: '100' },
    query: {
      startDate: new Date().toISOString().substring(0, 10),
      endDate: new Date().toISOString().substring(0, 10),
    },
  };
  const todaysRes = {
    status(code) {
      todaysStatus = code;
      return this;
    },
    json(data) {
      todaysData = data;
      return this;
    },
  };

  await getTodaysReport(todaysReq, todaysRes);
  console.log("getTodaysReport status:", todaysStatus);
  if (todaysStatus !== 200 || !todaysData?.success) {
    throw new Error(`getTodaysReport failed: ${JSON.stringify(todaysData)}`);
  }
  const todaySummary = todaysData.summary;
  console.log("getTodaysReport summary.credits:", todaySummary?.credits);
  console.log("getTodaysReport summary.total_credits_sales:", todaySummary?.total_credits_sales);
  console.log("getTodaysReport z_report_revenue.credits:", todaySummary?.z_report_revenue?.credits);

  if (todaySummary.credits === undefined) {
    throw new Error("summary.credits is undefined in getTodaysReport");
  }

  // 2. Test getHourlyReport
  let hourlyData = null;
  let hourlyStatus = 200;
  const hourlyReq = {
    user: { business_id: '100' },
    query: {
      startDate: new Date().toISOString().substring(0, 10),
      endDate: new Date().toISOString().substring(0, 10),
    },
  };
  const hourlyRes = {
    status(code) {
      hourlyStatus = code;
      return this;
    },
    json(data) {
      hourlyData = data;
      return this;
    },
  };

  await getHourlyReport(hourlyReq, hourlyRes);
  console.log("getHourlyReport status:", hourlyStatus);
  if (hourlyStatus !== 200 || !hourlyData?.success) {
    throw new Error(`getHourlyReport failed: ${JSON.stringify(hourlyData)}`);
  }
  console.log("getHourlyReport summary.credits:", hourlyData.summary?.credits);
  console.log("getHourlyReport summary.total_credits:", hourlyData.summary?.total_credits);
  if (hourlyData.summary.credits === undefined) {
    throw new Error("summary.credits is undefined in getHourlyReport");
  }
  if (hourlyData.hours.length > 0) {
    console.log("Sample hour credits field:", hourlyData.hours[0].credits);
    if (hourlyData.hours[0].credits === undefined) {
      throw new Error("hour.credits is undefined in getHourlyReport");
    }
  }

  // 3. Test getShiftSummary (if there's an existing shift)
  const [shifts] = await db.execute("SELECT id FROM cash_shifts ORDER BY id DESC LIMIT 1");
  if (shifts.length > 0) {
    const shiftId = shifts[0].id;
    let shiftData = null;
    let shiftStatus = 200;
    const shiftReq = {
      user: { business_id: '100' },
      params: { id: shiftId },
      query: {},
    };
    const shiftRes = {
      status(code) {
        shiftStatus = code;
        return this;
      },
      json(data) {
        shiftData = data;
        return this;
      },
    };

    await getShiftSummary(shiftReq, shiftRes);
    console.log(`getShiftSummary for shift ${shiftId} status:`, shiftStatus);
    if (shiftStatus === 200 && shiftData?.success) {
      console.log("Shift summary credits:", shiftData.summary?.credits);
      console.log("Shift z_report_revenue credits:", shiftData.summary?.z_report_revenue?.credits);
      if (shiftData.summary?.credits === undefined) {
        throw new Error("shift summary.credits is undefined");
      }
    }
  }

  console.log('✅ ALL BACKEND SHIFT & REPORTS CREDITS TESTS PASSED!');
  process.exit(0);
}

testCreditsInReports().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
