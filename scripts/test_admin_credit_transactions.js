// pos_backend/scripts/test_admin_credit_transactions.js
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const db = require('../config/db');
const { getAllCreditTransactions } = require('../controllers/customerController');

async function testAdminCreditTransactions() {
  console.log('--- Testing Admin Customer Credit Transactions API ---');

  // Insert test customer & top-up if none exist
  const [existing] = await db.execute('SELECT COUNT(*) AS cnt FROM customer_credit_transactions');
  if (existing[0].cnt === 0) {
    const [custRes] = await db.execute(
      `INSERT INTO customers (name, phone, credits, points, created_at, updated_at)
       VALUES ('Alice Test', '9888877771', 250.00, 10, NOW(), NOW())`
    );
    await db.execute(
      `INSERT INTO customer_credit_transactions (customer_id, amount, payment_method, created_at)
       VALUES (?, 250.00, 'Cash', NOW())`,
      [custRes.insertId]
    );
  }

  // Simulate req / res for getAllCreditTransactions
  let responseData = null;
  let responseStatus = 200;

  const req = {
    query: {
      page: '1',
      limit: '20',
      search: '',
    },
  };

  const res = {
    status: function (code) {
      responseStatus = code;
      return this;
    },
    json: function (data) {
      responseData = data;
      return this;
    },
  };

  await getAllCreditTransactions(req, res);

  console.log('Status code:', responseStatus);
  if (responseStatus !== 200 || !responseData || !responseData.success) {
    throw new Error(`API failed: status ${responseStatus}, body: ${JSON.stringify(responseData)}`);
  }

  console.log('Total transactions in DB:', responseData.pagination.total);
  console.log('Page:', responseData.pagination.page);
  console.log('Limit:', responseData.pagination.limit);
  console.log('Total pages:', responseData.pagination.totalPages);
  console.log('Transactions returned:', responseData.transactions.length);

  if (responseData.transactions.length > 0) {
    const sample = responseData.transactions[0];
    console.log('Sample transaction record:');
    console.log(' - Customer Name:', sample.customer_name);
    console.log(' - Phone Number:', sample.customer_phone);
    console.log(' - Credit Amount:', sample.credit_amount);
    console.log(' - Payment Method:', sample.payment_method);
    console.log(' - Transaction Date:', sample.created_at);

    if (!sample.customer_name || !sample.customer_phone || sample.credit_amount === undefined || !sample.payment_method || !sample.created_at) {
      throw new Error(`Sample record missing required columns: ${JSON.stringify(sample)}`);
    }
  }

  console.log('✓ Admin Customer Credit Transactions API verified successfully!');
  process.exit(0);
}

testAdminCreditTransactions().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});
