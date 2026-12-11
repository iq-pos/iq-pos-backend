const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const db = require('../config/db');

function round2(num) {
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

function randInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function randChoice(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

async function seed1000Orders() {
  const conn = await db.getConnection();
  await conn.beginTransaction();

  try {
    console.log('Fetching active products and reference metadata...');
    const [products] = await conn.query(
      `SELECT p.id, p.name, MIN(pl.price) AS price
       FROM products p
       INNER JOIN product_locations pl ON pl.product_id = p.id
       WHERE COALESCE(pl.price, 0) > 0
       GROUP BY p.id, p.name`
    );
    if (!products || products.length === 0) {
      throw new Error('No products found to seed orders.');
    }

    const [floors] = await conn.query('SELECT id, name FROM floors');
    const [tables] = await conn.query(
      'SELECT t.id, t.table_name, t.floor_id, f.name as floor_name FROM tables t JOIN floors f ON t.floor_id = f.id'
    );
    const [users] = await conn.query('SELECT id, username, business_id FROM users WHERE username IN ("sivan", "santhosh")');
    const defaultUser = users[0] || { id: 3, username: 'sivan', business_id: '988' };

    const [terminals] = await conn.query('SELECT id, terminal_name, terminal_type FROM terminals');
    const primaryTerm = terminals.find(t => t.terminal_type === 'Primary') || { id: 3, terminal_name: 'New Terminal', terminal_type: 'Primary' };
    const subTerm = terminals.find(t => t.terminal_type === 'Sub') || { id: 4, terminal_name: 'New Terminal EEE', terminal_type: 'Sub' };

    const customerNames = [
      null, null, null,
      'John Doe', 'Alice Smith', 'Rahul Sharma', 'Priya Patel', 
      'Michael Brown', 'Sophia Chen', 'David Wilson', 'Emma Davis', 
      'Arun Kumar', 'Kavitha R', 'Suresh Raina', 'Deepak Verma'
    ];

    const paymentMethods = ['Cash', 'Credit Card', 'UPI / QR Pay', 'Cash', 'UPI / QR Pay'];

    console.log('Generating 1,000 orders for Nov 9, 2026...');

    // Time window for Nov 9: 08:00 AM to 23:00 PM local time (IST +05:30)
    // Converted to UTC: 02:30:00 UTC to 17:30:00 UTC
    const startUtcMs = new Date('2026-11-09T02:30:00.000Z').getTime();
    const endUtcMs   = new Date('2026-11-09T17:30:00.000Z').getTime();
    const timeSpan = endUtcMs - startUtcMs;

    const TOTAL_ORDERS = 1000;
    let totalItemsCreated = 0;

    const CHUNK_SIZE = 100;

    for (let chunkIdx = 0; chunkIdx < TOTAL_ORDERS; chunkIdx += CHUNK_SIZE) {
      const ordersChunk = [];

      for (let i = chunkIdx + 1; i <= chunkIdx + CHUNK_SIZE; i++) {
        const progress = i / TOTAL_ORDERS;
        const randomJitter = (Math.random() - 0.5) * (timeSpan / TOTAL_ORDERS) * 2;
        const orderTimeMs = Math.min(endUtcMs, Math.max(startUtcMs, startUtcMs + (progress * timeSpan) + randomJitter));
        const orderDate = new Date(orderTimeMs);
        const createdAtStr = orderDate.toISOString().replace('T', ' ').substring(0, 19);

        const orderNumber = `ORD-261109-${String(i).padStart(4, '0')}`;

        const statusRoll = Math.random();
        let orderStatus = 'Completed';
        let paymentStatus = 'Paid';
        if (statusRoll < 0.04) {
          orderStatus = 'Cancelled';
          paymentStatus = 'Cancelled';
        } else if (statusRoll < 0.10) {
          orderStatus = 'Pending';
          paymentStatus = 'Pending';
        } else if (statusRoll < 0.13) {
          orderStatus = 'KitchenIn';
          paymentStatus = 'Paid';
        }

        const isDineIn = Math.random() < 0.40 && tables.length > 0;
        const orderType = isDineIn ? 'DineIn' : 'QuickSale';
        const assignedTable = isDineIn ? randChoice(tables) : null;

        const assignedUser = randChoice(users.length > 0 ? users : [defaultUser]);
        const assignedTerm = Math.random() < 0.7 ? primaryTerm : subTerm;
        const paymentMethod = randChoice(paymentMethods);
        const customerName = randChoice(customerNames);

        // Pick 1 to 4 distinct products
        const itemCount = randInt(1, 4);
        const pickedProducts = [];
        const usedProductIds = new Set();

        while (pickedProducts.length < itemCount) {
          const p = randChoice(products);
          if (!usedProductIds.has(p.id)) {
            usedProductIds.add(p.id);
            const qty = randInt(1, 3);
            const unitPrice = parseFloat(p.price) || 10.0;
            const itemTotal = round2(unitPrice * qty);
            pickedProducts.push({
              product_id: p.id,
              product_name: p.name,
              quantity: qty,
              price: unitPrice,
              total: itemTotal,
            });
          }
        }

        const subtotal = round2(pickedProducts.reduce((sum, item) => sum + item.total, 0));

        let discountType = 'none';
        let discountValue = 0.00;
        let discountAmount = 0.00;

        const discRoll = Math.random();
        if (discRoll < 0.10 && subtotal > 30) {
          discountType = 'fixed';
          discountValue = Math.min(subtotal * 0.2, randChoice([5, 10, 15, 20]));
          discountAmount = round2(discountValue);
        } else if (discRoll < 0.20 && subtotal > 30) {
          discountType = 'percentage';
          discountValue = randChoice([5, 10]);
          discountAmount = round2((subtotal * discountValue) / 100);
        }

        const taxable = Math.max(0, round2(subtotal - discountAmount));
        const taxPercentage = randChoice([5.00, 7.00]);
        const taxAmount = round2((taxable * taxPercentage) / 100);
        const grandTotal = round2(taxable + taxAmount);

        ordersChunk.push({
          order_number: orderNumber,
          business_id: defaultUser.business_id || '988',
          subtotal: subtotal,
          discount_type: discountType,
          discount_value: discountValue,
          discount_amount: discountAmount,
          tax_percentage: taxPercentage,
          tax_amount: taxAmount,
          grand_total: grandTotal,
          payment_status: paymentStatus,
          created_at: createdAtStr,
          order_status: orderStatus,
          floor_id: assignedTable ? assignedTable.floor_id : null,
          floor_name: assignedTable ? assignedTable.floor_name : null,
          table_id: assignedTable ? assignedTable.id : null,
          table_name: assignedTable ? assignedTable.table_name : null,
          order_type: orderType,
          customer_name: customerName,
          payment_method: paymentMethod,
          terminal_id: assignedTerm.id,
          terminal_name: assignedTerm.terminal_name,
          terminal_type: assignedTerm.terminal_type,
          user_id: assignedUser.id,
          username: assignedUser.username,
          kitchen_printed_at: orderStatus === 'Completed' || orderStatus === 'KitchenIn' ? createdAtStr : null,
          refund_status: 'No Refund',
          total_refunded_amount: 0.00,
          refunded_subtotal: 0.00,
          refunded_discount_amount: 0.00,
          refunded_tax_amount: 0.00,
          items: pickedProducts
        });
      }

      for (const ord of ordersChunk) {
        const [insertRes] = await conn.execute(
          `INSERT INTO orders (
            order_number, business_id, subtotal, discount_type, discount_value, discount_amount,
            tax_percentage, tax_amount, grand_total, payment_status, created_at, order_status,
            floor_id, floor_name, table_id, table_name, order_type, customer_id,
            payment_method, terminal_id, terminal_name, terminal_type, user_id, username,
            kitchen_printed_at, refund_status, total_refunded_amount, refunded_subtotal,
            refunded_discount_amount, refunded_tax_amount
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            ord.order_number, ord.business_id, ord.subtotal, ord.discount_type, ord.discount_value, ord.discount_amount,
            ord.tax_percentage, ord.tax_amount, ord.grand_total, ord.payment_status, ord.created_at, ord.order_status,
            ord.floor_id, ord.floor_name, ord.table_id, ord.table_name, ord.order_type, null,
            ord.payment_method, ord.terminal_id, ord.terminal_name, ord.terminal_type, ord.user_id, ord.username,
            ord.kitchen_printed_at, ord.refund_status, ord.total_refunded_amount, ord.refunded_subtotal,
            ord.refunded_discount_amount, ord.refunded_tax_amount
          ]
        );

        const newOrderId = insertRes.insertId;

        for (const item of ord.items) {
          await conn.execute(
            `INSERT INTO order_items (order_id, product_id, product_name, quantity, price, total, refunded_quantity)
             VALUES (?, ?, ?, ?, ?, ?, 0)`,
            [newOrderId, item.product_id, item.product_name, item.quantity, item.price, item.total]
          );
          totalItemsCreated++;
        }
      }

      console.log(`Progress: inserted ${Math.min(chunkIdx + CHUNK_SIZE, TOTAL_ORDERS)} / ${TOTAL_ORDERS} orders...`);
    }

    await conn.commit();
    console.log(`✅ Successfully seeded ${TOTAL_ORDERS} orders and ${totalItemsCreated} order items for Nov 9, 2026!`);
  } catch (err) {
    await conn.rollback();
    console.error('❌ Failed to seed orders, rolled back:', err);
    throw err;
  } finally {
    conn.release();
  }
}

seed1000Orders()
  .then(() => process.exit(0))
  .catch(() => process.exit(1));

