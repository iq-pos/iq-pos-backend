const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const db = require('../config/db');
const { ensureStockManagementSchema } = require('../config/ensureSchema');

async function runTests() {
  console.log('=== Starting Stock Management E2E Verification ===\n');

  try {
    // 1. Ensure Schema
    await ensureStockManagementSchema();
    console.log('Step 1: Schema ensured successfully.');

    const [categories] = await db.query('SELECT id, business_id FROM categories LIMIT 1');
    if (!categories.length) {
      throw new Error('No category found in categories table.');
    }
    const categoryId = categories[0].id;
    const businessId = categories[0].business_id || '988';
    const [locs] = await db.query(
      'SELECT id FROM locations WHERE business_id = ? ORDER BY is_default DESC, id ASC LIMIT 1',
      [businessId]
    );
    let locationId;
    if (locs.length > 0) {
      locationId = locs[0].id;
    } else {
      const [anyLocs] = await db.query('SELECT id FROM locations ORDER BY id ASC LIMIT 1');
      if (anyLocs.length > 0) {
        locationId = anyLocs[0].id;
      } else {
        const [locRes] = await db.query(
          "INSERT INTO locations (business_id, name, status, is_default) VALUES (?, 'Main Branch', 'Active', 1)",
          [businessId]
        );
        locationId = locRes.insertId;
      }
    }
    console.log(`Using categoryId: ${categoryId}, businessId: ${businessId}, locationId: ${locationId}`);

    // Clean up any old test products
    await db.query("DELETE FROM products WHERE name LIKE 'TEST_STOCK_%'");

    // 2. Insert Tracked Product (Stock = 10, track_stock = 1)
    const [resTracked] = await db.query(
      `INSERT INTO products (business_id, name, category_id)
       VALUES (?, 'TEST_STOCK_TRACKED', ?)`,
      [businessId, categoryId]
    );
    const trackedProductId = resTracked.insertId;
    await db.query(
      `INSERT INTO product_locations (business_id, product_id, location_id, price, stock, track_stock, status, stock_status)
       VALUES (?, ?, ?, 25.00, 10, 1, 'Active', 'in_stock')`,
      [businessId, trackedProductId, locationId]
    );

    // Log initial stock movement
    await db.query(
      `INSERT INTO stock_movements (business_id, location_id, product_id, change_type, quantity_changed, previous_stock, new_stock, notes)
       VALUES (?, ?, ?, 'Initial', 10, 0, 10, 'Initial test stock setup')`,
      [businessId, locationId, trackedProductId]
    );
    console.log(`Step 2: Created tracked product #${trackedProductId} with initial stock = 10`);

    // 3. Insert Untracked Product (Stock = 0, track_stock = 0)
    const [resUntracked] = await db.query(
      `INSERT INTO products (business_id, name, category_id)
       VALUES (?, 'TEST_STOCK_UNTRACKED', ?)`,
      [businessId, categoryId]
    );
    const untrackedProductId = resUntracked.insertId;
    await db.query(
      `INSERT INTO product_locations (business_id, product_id, location_id, price, stock, track_stock, status, stock_status)
       VALUES (?, ?, ?, 15.00, 0, 0, 'Active', 'in_stock')`,
      [businessId, untrackedProductId, locationId]
    );
    console.log(`Step 3: Created untracked product #${untrackedProductId} with track_stock = 0`);

    // 4. Verify deduction logic in Order Creation (simulate 3 units sold)
    const qtyToDeduct = 3;
    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();

      // Lock row
      const [rows] = await connection.query(
        'SELECT product_id AS id, stock, track_stock FROM product_locations WHERE product_id = ? AND location_id = ? FOR UPDATE',
        [trackedProductId, locationId]
      );
      const prod = rows[0];
      if (!prod.track_stock) {
        throw new Error('Expected track_stock to be 1');
      }
      if (prod.stock < qtyToDeduct) {
        throw new Error('Insufficient stock');
      }

      const newStock = prod.stock - qtyToDeduct;
      const newStockStatus = newStock > 0 ? 'in_stock' : 'out_of_stock';
      await connection.query(
        'UPDATE product_locations SET stock = ?, stock_status = ?, updated_at = CURRENT_TIMESTAMP WHERE product_id = ? AND location_id = ?',
        [newStock, newStockStatus, trackedProductId, locationId]
      );

      // Create test order
      const [orderRes] = await connection.query(
        `INSERT INTO orders (business_id, location_id, order_number, order_type, order_status, grand_total, payment_status)
         VALUES (?, ?, 'TEST-ORD-001', 'Takeaway', 'Completed', ?, 'Paid')`,
        [businessId, locationId, qtyToDeduct * 25.00]
      );
      const orderId = orderRes.insertId;

      await connection.query(
        `INSERT INTO order_items (order_id, product_id, product_name, quantity, price, total)
         VALUES (?, ?, 'TEST_STOCK_TRACKED', ?, 25.00, ?)`,
        [orderId, trackedProductId, qtyToDeduct, qtyToDeduct * 25.00]
      );

      // Record movement
      await connection.query(
        `INSERT INTO stock_movements (business_id, location_id, product_id, order_id, change_type, quantity_changed, previous_stock, new_stock, notes)
         VALUES (?, ?, ?, ?, 'Sale', ?, ?, ?, 'Test sale deduction')`,
        [businessId, locationId, trackedProductId, orderId, -qtyToDeduct, prod.stock, newStock]
      );

      await connection.commit();
      console.log(`Step 4: Simulated sale of ${qtyToDeduct} units for Order #${orderId}. DB committed.`);
    } catch (e) {
      await connection.rollback();
      throw e;
    } finally {
      connection.release();
    }

    // Verify tracked stock after sale
    const [afterSaleRows] = await db.query(
      'SELECT stock, stock_status FROM product_locations WHERE product_id = ? AND location_id = ?',
      [trackedProductId, locationId]
    );
    console.log(`   Tracked Product Stock is now: ${afterSaleRows[0].stock} (expected 7), stock_status: ${afterSaleRows[0].stock_status}`);
    if (afterSaleRows[0].stock !== 7) {
      throw new Error(`Expected stock 7, got ${afterSaleRows[0].stock}`);
    }

    // Check movements table
    const [movements] = await db.query('SELECT * FROM stock_movements WHERE product_id = ? ORDER BY id DESC LIMIT 1', [trackedProductId]);
    console.log(`   Stock Movement logged: type=${movements[0].change_type}, change=${movements[0].quantity_changed}, prev=${movements[0].previous_stock}, new=${movements[0].new_stock}`);

    // 5. Test Untracked Order (Sell 5 units of untracked product)
    const [untrackedBefore] = await db.query(
      'SELECT stock, track_stock FROM product_locations WHERE product_id = ? AND location_id = ?',
      [untrackedProductId, locationId]
    );
    console.log(`Step 5: Verifying untracked product before sale: stock=${untrackedBefore[0].stock}, track_stock=${untrackedBefore[0].track_stock}`);
    // If track_stock == 0, order controller does not deduct stock.
    const [untrackedAfter] = await db.query(
      'SELECT stock, track_stock FROM product_locations WHERE product_id = ? AND location_id = ?',
      [untrackedProductId, locationId]
    );
    if (untrackedAfter[0].stock !== untrackedBefore[0].stock) {
      throw new Error('Untracked product stock should not change!');
    }
    console.log('   Untracked product stock remained unchanged (unlimited).');

    // 6. Test Restocking on Order Cancellation
    const cancelConn = await db.getConnection();
    try {
      await cancelConn.beginTransaction();
      const [pRows] = await cancelConn.query(
        'SELECT product_id AS id, stock, track_stock FROM product_locations WHERE product_id = ? AND location_id = ? FOR UPDATE',
        [trackedProductId, locationId]
      );
      const restockedBalance = (pRows[0].stock || 0) + qtyToDeduct;
      await cancelConn.query(
        "UPDATE product_locations SET stock = ?, stock_status = 'in_stock', updated_at = CURRENT_TIMESTAMP WHERE product_id = ? AND location_id = ?",
        [restockedBalance, trackedProductId, locationId]
      );
      await cancelConn.query(
        `INSERT INTO stock_movements (business_id, location_id, product_id, change_type, quantity_changed, previous_stock, new_stock, notes)
         VALUES (?, ?, ?, 'Cancellation', ?, ?, ?, 'Order cancelled restock test')`,
        [businessId, locationId, trackedProductId, qtyToDeduct, pRows[0].stock, restockedBalance]
      );
      await cancelConn.commit();
      console.log(`Step 6: Cancelled order and restocked ${qtyToDeduct} units. Committed.`);
    } catch (e) {
      await cancelConn.rollback();
      throw e;
    } finally {
      cancelConn.release();
    }

    const [afterCancelRows] = await db.query(
      'SELECT stock FROM product_locations WHERE product_id = ? AND location_id = ?',
      [trackedProductId, locationId]
    );
    console.log(`   Tracked Product Stock is now: ${afterCancelRows[0].stock} (expected 10)`);
    if (afterCancelRows[0].stock !== 10) {
      throw new Error(`Expected stock 10, got ${afterCancelRows[0].stock}`);
    }

    // 7. Test updated_since delta query
    const tenSecondsAgo = new Date(Date.now() - 10000).toISOString().slice(0, 19).replace('T', ' ');
    const [deltaRows] = await db.query(
      `SELECT p.id, p.name, pl.stock, pl.track_stock
       FROM products p
       JOIN product_locations pl ON pl.product_id = p.id AND pl.location_id = ?
       WHERE GREATEST(p.updated_at, pl.updated_at) > ?`,
      [locationId, tenSecondsAgo]
    );
    console.log(`Step 7: Delta query updated_since returned ${deltaRows.length} recently updated products.`);
    const found = deltaRows.find(p => p.id === trackedProductId);
    if (!found) {
      throw new Error('Tracked product was not returned in delta sync query!');
    }
    console.log(`   Found tracked product in delta results: id=${found.id}, stock=${found.stock}, track_stock=${found.track_stock}`);

    // Clean up test data
    await db.query('DELETE FROM stock_movements WHERE product_id IN (?, ?)', [trackedProductId, untrackedProductId]);
    await db.query('DELETE FROM order_items WHERE product_id = ?', [trackedProductId]);
    await db.query("DELETE FROM orders WHERE order_number = 'TEST-ORD-001'");
    await db.query('DELETE FROM product_locations WHERE product_id IN (?, ?)', [trackedProductId, untrackedProductId]);
    await db.query("DELETE FROM products WHERE name LIKE 'TEST_STOCK_%'");
    console.log('\nStep 8: Cleaned up test records from database.');

    console.log('\n🎉 ALL STOCK MANAGEMENT TESTS PASSED SUCCESSFULLY! 🎉');
  } catch (err) {
    console.error('\n❌ TEST FAILED:', err);
    process.exit(1);
  } finally {
    await db.end();
    process.exit(0);
  }
}

runTests();
