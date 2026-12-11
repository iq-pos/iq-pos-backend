const db = require('../config/db');

async function run() {
  console.log('--- Starting Customer Table Integration Verification ---');

  try {
    // 1. Verify schema
    console.log('\n[1] Verifying schema...');
    const [cols] = await db.query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders'`
    );
    const colNames = cols.map((c) => c.COLUMN_NAME);

    const hasCustomerId = colNames.includes('customer_id');
    const hasCustomerName = colNames.includes('customer_name');
    const hasCustomerPhone = colNames.includes('customer_phone');

    console.log(`orders.customer_id exists: ${hasCustomerId}`);
    console.log(`orders.customer_name exists: ${hasCustomerName}`);
    console.log(`orders.customer_phone exists: ${hasCustomerPhone}`);

    if (!hasCustomerId || hasCustomerName || hasCustomerPhone) {
      throw new Error(
        `Schema check failed! hasCustomerId=${hasCustomerId}, hasCustomerName=${hasCustomerName}, hasCustomerPhone=${hasCustomerPhone}`
      );
    }

    const [fks] = await db.query(`
      SELECT CONSTRAINT_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME
      FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = 'orders'
        AND COLUMN_NAME = 'customer_id'
        AND REFERENCED_TABLE_NAME IS NOT NULL
    `);
    console.log('Foreign key on orders.customer_id:', fks);
    if (fks.length === 0 || fks[0].REFERENCED_TABLE_NAME !== 'customers') {
      throw new Error('Foreign key referencing customers table is missing on orders.customer_id!');
    }

    // 2. Test Customer insertion and Order linkage via customer_id
    console.log('\n[2] Testing order creation with customer_id...');
    const testPhone = '9998880001';
    await db.query(`DELETE FROM customers WHERE phone = ?`, [testPhone]);

    const [custRes] = await db.query(
      `INSERT INTO customers (name, phone, status) VALUES (?, ?, 'active')`,
      ['Centralized John Doe', testPhone]
    );
    const customerId = custRes.insertId;
    console.log(`Created test customer ID: ${customerId}`);

    // Create an order referencing customer_id
    const orderNumber = `TEST-E2E-${Date.now()}`;
    const [orderRes] = await db.query(
      `INSERT INTO orders (order_number, business_id, customer_id, order_type, order_status, subtotal, grand_total, payment_method)
       VALUES (?, '100', ?, 'QuickSale', 'Completed', 100.0, 105.0, 'Cash')`,
      [orderNumber, customerId]
    );
    const orderId = orderRes.insertId;
    console.log(`Created test order ID: ${orderId} with customer_id: ${customerId}`);

    // 3. Test Order retrieval via JOIN
    console.log('\n[3] Testing order retrieval with LEFT JOIN customers...');
    const [retrievedOrders] = await db.query(
      `SELECT o.id, o.order_number, o.customer_id, c.name AS customer_name, c.phone AS customer_phone
       FROM orders o
       LEFT JOIN customers c ON o.customer_id = c.id
       WHERE o.id = ?`,
      [orderId]
    );

    if (retrievedOrders.length === 0) {
      throw new Error(`Order ${orderId} not found!`);
    }
    const retrieved = retrievedOrders[0];
    console.log('Retrieved order row:', retrieved);

    if (
      retrieved.customer_id !== customerId ||
      retrieved.customer_name !== 'Centralized John Doe' ||
      retrieved.customer_phone !== testPhone
    ) {
      throw new Error('Customer details mismatch in retrieved order!');
    }

    // 4. Test Customer resolution helper
    console.log('\n[4] Testing resolveCustomerRecord logic from orderController...');
    const orderController = require('../controllers/orderController');
    if (typeof orderController.resolveCustomerRecord === 'function') {
      const conn = await db.getConnection();
      try {
        // Test resolving an existing customer by phone
        const resolved1 = await orderController.resolveCustomerRecord(conn, {
          customerId: null,
          customerName: 'Different Name',
          customerPhone: testPhone,
        });
        console.log(`Resolved by existing phone:`, resolved1);
        if (resolved1.customerId !== customerId) {
          throw new Error(`Expected resolved1.customerId to be ${customerId}, got ${resolved1.customerId}`);
        }

        // Test auto-registering a new customer by phone
        const newPhone = '9998880002';
        await conn.query(`DELETE FROM customers WHERE phone = ?`, [newPhone]);
        const resolved2 = await orderController.resolveCustomerRecord(conn, {
          customerId: null,
          customerName: 'New Smart Ordering User',
          customerPhone: newPhone,
        });
        console.log(`Auto-registered new customer:`, resolved2);
        if (!resolved2.customerId) {
          throw new Error('Failed to auto-register customer by phone!');
        }

        const [newCustCheck] = await conn.query(`SELECT * FROM customers WHERE id = ?`, [resolved2.customerId]);
        console.log('Auto-registered customer in DB:', newCustCheck[0]);
        if (newCustCheck[0].name !== 'New Smart Ordering User') {
          throw new Error('Customer name mismatch on auto-registration!');
        }

        // Clean up new customer
        await conn.query(`DELETE FROM customers WHERE id = ?`, [resolved2.customerId]);
      } finally {
        conn.release();
      }
    } else {
      console.log('resolveCustomerRecord is not exported, skipped direct function test.');
    }

    // 5. Cleanup test data
    console.log('\n[5] Cleaning up test records...');
    await db.query(`DELETE FROM orders WHERE id = ?`, [orderId]);
    await db.query(`DELETE FROM customers WHERE id = ?`, [customerId]);
    console.log('Cleanup completed successfully.');

    console.log('\n✅ ALL CUSTOMER TABLE INTEGRATION VERIFICATIONS PASSED SUCCESSFULLY!');
  } catch (err) {
    console.error('\n❌ Verification failed:', err);
    process.exit(1);
  } finally {
    process.exit(0);
  }
}

run();
