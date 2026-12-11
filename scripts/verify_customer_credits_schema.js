require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const db = require('../config/db');
const { ensureCustomerSchema } = require('../config/ensureSchema');

async function testCreditsImplementation() {
  console.log('=== Customer Credits Management - Database Verification ===\n');

  try {
    await ensureCustomerSchema();
    // 1. Verify customers.credits column
    console.log('[1] Checking customers table schema...');
    const [custCols] = await db.query(
      `SELECT COLUMN_NAME, DATA_TYPE, COLUMN_DEFAULT, IS_NULLABLE
       FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'customers' AND COLUMN_NAME = 'credits'`
    );

    if (custCols.length === 0) {
      throw new Error("Missing 'credits' column in 'customers' table!");
    }
    console.log('customers.credits column definition:', custCols[0]);

    // 2. Verify customer_credit_transactions table
    console.log('\n[2] Checking customer_credit_transactions table schema...');
    const [txCols] = await db.query(
      `SELECT COLUMN_NAME, DATA_TYPE, COLUMN_DEFAULT, IS_NULLABLE
       FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'customer_credit_transactions'`
    );

    const txColNames = txCols.map((c) => c.COLUMN_NAME);
    console.log('customer_credit_transactions columns:', txColNames);

    const requiredCols = ['id', 'customer_id', 'amount', 'payment_method', 'created_at'];
    for (const reqCol of requiredCols) {
      if (!txColNames.includes(reqCol)) {
        throw new Error(`Missing required column '${reqCol}' in 'customer_credit_transactions'!`);
      }
    }
    if (txColNames.includes('payment_reference')) {
      throw new Error("Removed column 'payment_reference' still exists in 'customer_credit_transactions'!");
    }

    // 3. Verify Foreign Key constraint
    console.log('\n[3] Checking foreign key constraint on customer_credit_transactions.customer_id...');
    const [fks] = await db.query(
      `SELECT CONSTRAINT_NAME, TABLE_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME
       FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'customer_credit_transactions'
         AND COLUMN_NAME = 'customer_id'
         AND REFERENCED_TABLE_NAME IS NOT NULL`
    );

    console.log('Foreign keys on customer_credit_transactions:', fks);
    if (fks.length === 0 || fks[0].REFERENCED_TABLE_NAME !== 'customers') {
      throw new Error("Foreign key from customer_credit_transactions(customer_id) to customers(id) is missing!");
    }

    // 4. Test Customer Creation (Verify credits initializes to 0)
    console.log('\n[4] Testing new customer creation (credits initialized to 0)...');
    const testPhone = '9991112223';
    await db.query(`DELETE FROM customers WHERE phone = ?`, [testPhone]);

    const [insCust] = await db.query(
      `INSERT INTO customers (name, phone, status) VALUES (?, ?, 'Active')`,
      ['Credits Test Customer', testPhone]
    );
    const customerId = insCust.insertId;

    const [createdCust] = await db.query(
      `SELECT id, name, phone, credits FROM customers WHERE id = ?`,
      [customerId]
    );

    console.log('Newly created customer:', createdCust[0]);
    const initCredits = parseFloat(createdCust[0].credits);
    if (initCredits !== 0) {
      throw new Error(`Expected newly created customer credits to be 0, got ${initCredits}`);
    }
    console.log('✅ Credit balance correctly initialized to 0 for new customer.');

    // 5. Test Customer Credit Top-Up Transaction
    console.log('\n[5] Testing credit top-up transaction insertion & balance update...');
    const topup1 = 500.00;
    const [insTx1] = await db.query(
      `INSERT INTO customer_credit_transactions (customer_id, amount, payment_method)
       VALUES (?, ?, 'Cash')`,
      [customerId, topup1]
    );
    await db.query(`UPDATE customers SET credits = credits + ? WHERE id = ?`, [topup1, customerId]);

    const tx1Id = insTx1.insertId;
    console.log(`Created credit top-up transaction 1 (ID: ${tx1Id}, Amount: ${topup1}, Payment Method: Cash)`);

    // Top-Up 2
    const topup2 = 250.50;
    const [insTx2] = await db.query(
      `INSERT INTO customer_credit_transactions (customer_id, amount, payment_method)
       VALUES (?, ?, 'Card')`,
      [customerId, topup2]
    );
    await db.query(`UPDATE customers SET credits = credits + ? WHERE id = ?`, [topup2, customerId]);

    const tx2Id = insTx2.insertId;
    console.log(`Created credit top-up transaction 2 (ID: ${tx2Id}, Amount: ${topup2}, Payment Method: Card)`);

    // Verify updated customer balance
    const [updatedCust] = await db.query(`SELECT id, credits FROM customers WHERE id = ?`, [customerId]);
    const expectedBalance = 750.50;
    const actualBalance = parseFloat(updatedCust[0].credits);
    console.log(`Customer updated balance: ${actualBalance} (expected: ${expectedBalance})`);
    if (actualBalance !== expectedBalance) {
      throw new Error(`Customer balance mismatch: expected ${expectedBalance}, got ${actualBalance}`);
    }

    // Verify transactions in customer_credit_transactions
    const [records] = await db.query(
      `SELECT id, customer_id, amount, payment_method, created_at
       FROM customer_credit_transactions
       WHERE customer_id = ?
       ORDER BY id ASC`,
      [customerId]
    );
    console.log('Customer credit top-up transactions stored in database:');
    console.table(records);

    if (records.length !== 2) {
      throw new Error(`Expected 2 credit top-up transactions, found ${records.length}`);
    }

    // 6. Test controller endpoints
    console.log('\n[6] Testing customerController topupCustomerCredits and getCustomerCreditTransactions...');
    const customerController = require('../controllers/customerController');

    // Mock Express req/res for topup
    let topupResStatus = null;
    let topupResData = null;
    const mockTopupReq = {
      body: {
        customer_id: customerId,
        amount: 100.00,
        payment_method: 'UPI',
      },
    };
    const mockTopupRes = {
      status: (code) => {
        topupResStatus = code;
        return {
          json: (data) => {
            topupResData = data;
            return data;
          },
        };
      },
    };

    await customerController.topupCustomerCredits(mockTopupReq, mockTopupRes);
    console.log(`Controller top-up response status: ${topupResStatus}`);
    console.log('Controller top-up response body:', topupResData);

    if (topupResStatus !== 201 || !topupResData.success || topupResData.customer.credits !== 850.50) {
      throw new Error(`topupCustomerCredits endpoint check failed!`);
    }

    // Mock Express req/res for get transactions
    let getResStatus = null;
    let getResData = null;
    const mockGetReq = {
      params: { customerId: customerId },
    };
    const mockGetRes = {
      status: (code) => {
        getResStatus = code;
        return {
          json: (data) => {
            getResData = data;
            return data;
          },
        };
      },
    };

    await customerController.getCustomerCreditTransactions(mockGetReq, mockGetRes);
    console.log(`Controller get transactions status: ${getResStatus}`);
    console.log(`Transactions retrieved: ${getResData.transactions.length}`);

    if (getResStatus !== 200 || !getResData.success || getResData.transactions.length !== 3) {
      throw new Error('getCustomerCreditTransactions endpoint check failed!');
    }

    // 7. Cleanup
    console.log('\n[7] Cleaning up test records...');
    await db.query(`DELETE FROM customer_credit_transactions WHERE customer_id = ?`, [customerId]);
    await db.query(`DELETE FROM customers WHERE id = ?`, [customerId]);
    console.log('Cleanup completed successfully.');

    console.log('\n✅ ALL CUSTOMER CREDITS DATABASE & TOP-UP VERIFICATIONS PASSED SUCCESSFULLY!');
  } catch (err) {
    console.error('\n❌ Verification failed:', err);
    process.exit(1);
  } finally {
    process.exit(0);
  }
}

testCreditsImplementation();
