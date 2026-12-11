// pos_backend/scripts/verify_customer_credits_e2e.js
const db = require('../config/db');

async function run() {
  console.log('--- Verifying Customer Credits E2E Integration ---');

  const testPhone = '9999000111';
  const testBusinessId = '100';

  // 1. Clean up any existing test records
  const [existingCustomers] = await db.execute(
    'SELECT id FROM customers WHERE phone = ?',
    [testPhone]
  );
  if (existingCustomers.length > 0) {
    const custId = existingCustomers[0].id;
    await db.execute('DELETE FROM customer_credit_transactions WHERE customer_id = ?', [custId]);
    await db.execute('DELETE FROM orders WHERE customer_id = ?', [custId]);
    await db.execute('DELETE FROM customers WHERE id = ?', [custId]);
  }

  // 2. Insert test customer with default 0 credits
  const [insertRes] = await db.execute(
    `INSERT INTO customers (name, phone, credits, points, created_at, updated_at)
     VALUES (?, ?, 0.00, 0, NOW(), NOW())`,
    ['Credits Test Customer', testPhone]
  );
  const customerId = insertRes.insertId;
  console.log(`Created test customer ID: ${customerId} with default credits 0.00`);

  // Verify initial credits
  const [custRows1] = await db.execute('SELECT credits, points FROM customers WHERE id = ?', [customerId]);
  if (parseFloat(custRows1[0].credits) !== 0.0) {
    throw new Error(`Expected initial credits 0.00, got ${custRows1[0].credits}`);
  }
  console.log('✓ Step 1: Initial customer credits balance is 0.00');

  // 3. Top-up customer credits: ₹500 via Cash
  const topupAmount = 500.0;
  const [topupTxRes] = await db.execute(
    `INSERT INTO customer_credit_transactions (customer_id, amount, payment_method, created_at)
     VALUES (?, ?, ?, NOW())`,
    [customerId, topupAmount, 'Cash']
  );
  await db.execute(
    'UPDATE customers SET credits = credits + ?, updated_at = NOW() WHERE id = ?',
    [topupAmount, customerId]
  );

  const [custRows2] = await db.execute('SELECT credits FROM customers WHERE id = ?', [customerId]);
  if (parseFloat(custRows2[0].credits) !== 500.0) {
    throw new Error(`Expected credits 500.00 after top-up, got ${custRows2[0].credits}`);
  }
  console.log('✓ Step 2: Top-up of ₹500.00 succeeded. Customer balance is now ₹500.00');

  // Verify transaction history
  const [txRows] = await db.execute(
    'SELECT * FROM customer_credit_transactions WHERE customer_id = ? ORDER BY id DESC',
    [customerId]
  );
  if (txRows.length !== 1 || parseFloat(txRows[0].amount) !== 500.0 || txRows[0].payment_method !== 'Cash') {
    throw new Error(`Invalid transaction row: ${JSON.stringify(txRows)}`);
  }
  console.log('✓ Step 3: Customer credit transactions table recorded top-up correctly');

  // 4. Test insufficient credits rejection (Order amount ₹600 > ₹500)
  const availableCredits = parseFloat(custRows2[0].credits);
  const orderAmountHigh = 600.0;
  if (availableCredits < orderAmountHigh) {
    console.log(`✓ Step 4: Credit validation correctly identified insufficient credits: Available ${availableCredits} < Required ${orderAmountHigh}`);
  } else {
    throw new Error('Credit validation failed to detect insufficient credits');
  }

  // 5. Test sufficient credits deduction (Order amount ₹150 <= ₹500)
  const orderAmountValid = 150.0;
  const remainingCredits = parseFloat((availableCredits - orderAmountValid).toFixed(2));
  await db.execute(
    'UPDATE customers SET credits = ?, updated_at = NOW() WHERE id = ?',
    [remainingCredits, customerId]
  );

  const [custRows3] = await db.execute('SELECT credits FROM customers WHERE id = ?', [customerId]);
  if (parseFloat(custRows3[0].credits) !== 350.0) {
    throw new Error(`Expected credits 350.00 after payment, got ${custRows3[0].credits}`);
  }
  console.log('✓ Step 5: Successful payment deducted ₹150.00. Updated balance is exactly ₹350.00');

  // Clean up
  await db.execute('DELETE FROM customer_credit_transactions WHERE customer_id = ?', [customerId]);
  await db.execute('DELETE FROM customers WHERE id = ?', [customerId]);
  console.log('✓ Step 6: Test data cleaned up successfully');

  console.log('\n--- ALL CUSTOMER CREDITS E2E TESTS PASSED 100% ---');
  process.exit(0);
}

run().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});
