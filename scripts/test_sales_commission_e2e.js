const assert = require('assert');
const path = require('path');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const db = require('../config/db');
const ensureSchema = require('../config/ensureSchema');
const userController = require('../controllers/userController');
const salesCommissionController = require('../controllers/salesCommissionController');
const orderController = require('../controllers/orderController');
const { calculateAndPersistOrderCommission } = require('../services/commissionService');
const { resetOrderTransactionsHelperCache } = require('../utils/orderTransactionsHelper');

const BIZ_A = 'C91';
const BIZ_B = 'C92';

function mockReqRes({
  businessId = BIZ_A,
  user = null,
  query = {},
  params = {},
  body = {},
  headers = {},
} = {}) {
  const req = {
    businessId,
    user: user || { id: 99201, business_id: businessId, username: 'admin_c91', role: 'Admin' },
    query,
    params,
    body,
    headers,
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

async function cleanup() {
  for (const biz of [BIZ_A, BIZ_B]) {
    await db.execute('DELETE FROM order_commissions WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM commission_group_products WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM commission_group_categories WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM commission_groups WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM sales_commission_configs WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM order_refund_payments WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM order_refunds WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM order_payments WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM kitchen_tickets WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE oi FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE oi FROM order_items oi JOIN transactions t ON t.id = oi.order_id WHERE t.business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM orders WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM transactions WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM cash_shifts WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM products WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM categories WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM tables WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM floors WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM terminals WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM settings WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM pos_modules WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM user_locations WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM locations WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM users WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM businesses WHERE business_id = ?', [biz]).catch(() => {});
  }
}

async function run() {
  try {
    resetOrderTransactionsHelperCache();
    await ensureSchema.ensureRefundSchema();
    await ensureSchema.ensureCashFloatSchema();
    await ensureSchema.ensureSplitPaymentsSchema();
    await ensureSchema.ensureSalesCommissionSchema();
    await ensureSchema.ensureTransactionsSchema();
    await cleanup();

    // Verify products & categories tables were NOT altered for commission
    const [prodCols] = await db.execute(
      `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'products' AND COLUMN_NAME LIKE '%commission%'`
    );
    const [catCols] = await db.execute(
      `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'categories' AND COLUMN_NAME LIKE '%commission%'`
    );
    assert.strictEqual(prodCols.length, 0, 'products table must not have commission columns');
    assert.strictEqual(catCols.length, 0, 'categories table must not have commission columns');

    // Seed Businesses A & B (with Sales Commission module enabled)
    await ensureSchema.ensureMandatoryBusinessIdSchema().catch(() => {});
    await ensureSchema.ensureBusinessModulesSchema().catch(() => {});
    await ensureSchema.ensureLocationSchema().catch(() => {});
    const { getDefaultLocationForBusiness } = require('../utils/locationValidator');
    await db.execute(
      `INSERT INTO businesses (business_id, company_name, owner_name, email, status)
       VALUES (?, 'Commission Cafe A', 'Owner A', 'comm_a@example.com', 'Active'),
              (?, 'Commission Cafe B', 'Owner B', 'comm_b@example.com', 'Active')`,
      [BIZ_A, BIZ_B]
    );
    const defLocA = await getDefaultLocationForBusiness(BIZ_A, db);
    const defLocB = await getDefaultLocationForBusiness(BIZ_B, db);
    await db.execute(
      'UPDATE locations SET module_sales_commission = 1 WHERE business_id IN (?, ?)',
      [BIZ_A, BIZ_B]
    );
    await db.execute(
      `INSERT INTO settings (business_id, setting_key, setting_value)
       VALUES (?, 'tax_percentage', '0'), (?, 'round_off_enabled', 'false'),
              (?, 'tax_percentage', '0'), (?, 'round_off_enabled', 'false')`,
      [BIZ_A, BIZ_A, BIZ_B, BIZ_B]
    );
    await db.execute(
      `INSERT INTO users (id, business_id, company_name, username, email, password, role)
       VALUES (99201, ?, 'Commission Cafe A', 'admin_c91', 'admin_c91@example.com', 'hash', 'Admin'),
              (99202, ?, 'Commission Cafe B', 'admin_c92', 'admin_c92@example.com', 'hash', 'Admin')`,
      [BIZ_A, BIZ_B]
    );
    await db.execute(
      `INSERT INTO user_locations (business_id, user_id, location_id, status, commission_mode)
       VALUES (?, 99201, ?, 'Active', 'none'),
              (?, 99202, ?, 'Active', 'none')`,
      [BIZ_A, defLocA.id, BIZ_B, defLocB.id]
    );

    const [tResA] = await db.execute(
      `INSERT INTO terminals (business_id, terminal_name, terminal_code, terminal_type, status, print_receipt)
       VALUES (?, 'Primary A', 'C91P', 'Primary', 'Active', 1)`,
      [BIZ_A]
    );
    const termA = tResA.insertId;
    const [shResA] = await db.execute(
      `INSERT INTO cash_shifts (shift_number, business_id, terminal_id, terminal_name, terminal_type, opened_by_user_id, opened_by_username, opening_float, status)
       VALUES ('SHIFT-C91', ?, ?, 'Primary A', 'Primary', 99201, 'admin_c91', 100, 'Open')`,
      [BIZ_A, termA]
    );
    const shiftA = shResA.insertId;

    const [flResA] = await db.execute(`INSERT INTO floors (business_id, name) VALUES (?, 'Floor C91')`, [BIZ_A]);
    const floorA = flResA.insertId;
    const [tbResA] = await db.execute(`INSERT INTO tables (business_id, floor_id, table_name, status) VALUES (?, ?, 'T-C1', 'Available')`, [BIZ_A, floorA]);
    const tableA = tbResA.insertId;

    // 1. Test Add User with NULL commission vs numeric 5% commission & commission_mode
    const addNullUser = mockReqRes({
      body: {
        username: 'staff_null_c91',
        email: 'staff_null_c91@example.com',
        password: 'Password123',
        status: 'Active',
        commission_mode: 'business',
        sales_commission_percentage: null,
      },
    });
    await userController.addUser(addNullUser.req, addNullUser.res);
    assert.strictEqual(addNullUser.res.statusCode, 201);
    assert.strictEqual(addNullUser.res.data.user.sales_commission_percentage, null);
    assert.strictEqual(addNullUser.res.data.user.commission_mode, 'business');
    const staffNullId = addNullUser.res.data.user.id;

    // 2. Enable Business Commission master toggle and configure Product & Category groups
    const enableCfg = mockReqRes({
      body: {
        is_commission_enabled: true,
        commission_type: 'None',
        status: 'Active',
      },
    });
    await salesCommissionController.upsertConfig(enableCfg.req, enableCfg.res);
    assert.strictEqual(enableCfg.res.statusCode, 200);
    assert.strictEqual(enableCfg.res.data.config.is_commission_enabled, true);

    // Seed Categories & Products for Priority Testing
    const [cSpecial] = await db.execute(`INSERT INTO categories (business_id, name) VALUES (?, 'Specials')`, [BIZ_A]);
    const [cRegular] = await db.execute(`INSERT INTO categories (business_id, name) VALUES (?, 'Regular')`, [BIZ_A]);
    const catSpecialId = cSpecial.insertId;
    const catRegularId = cRegular.insertId;
    await db.execute(
      `INSERT INTO category_locations (business_id, category_id, location_id, status, display_order)
       VALUES (?, ?, ?, 'Active', 0), (?, ?, ?, 'Active', 0)`,
      [BIZ_A, catSpecialId, defLocA.id, BIZ_A, catRegularId, defLocA.id]
    );

    const insProd = async (name, price, catId) => {
      const [r] = await db.execute(
        `INSERT INTO products (business_id, category_id, name) VALUES (?, ?, ?)`,
        [BIZ_A, catId, name]
      );
      await db.execute(
        `INSERT INTO product_locations (business_id, product_id, location_id, price, status, stock_status)
         VALUES (?, ?, ?, ?, 'Active', 'InStock')`,
        [BIZ_A, r.insertId, defLocA.id, price]
      );
      return r.insertId;
    };
    const prodA = await insProd('Prod A (Product Fixed Group)', 200, catSpecialId); // Also in catSpecial to test Product > Category precedence!
    const prodB = await insProd('Prod B (Category 12% Group)', 200, catSpecialId);
    const prodD = await insProd('Prod D (No Group)', 400, catRegularId);

    const createProdGrp = mockReqRes({
      body: {
        name: 'Product Fixed Group',
        target_type: 'Product',
        commission_type: 'Fixed',
        minimum_units: 1,
        minimum_amount: 0,
        commission_value: 30,
        status: 'Active',
        product_ids: [prodA],
      },
    });
    await salesCommissionController.createGroup(createProdGrp.req, createProdGrp.res);
    assert.strictEqual(createProdGrp.res.statusCode, 201);
    const prodGroupId = createProdGrp.res.data.group.id;

    const createCatGrp = mockReqRes({
      body: {
        name: 'Category 12% Group',
        target_type: 'Category',
        commission_type: 'Percentage',
        minimum_units: 1,
        minimum_amount: 0,
        commission_value: 12,
        status: 'Active',
        category_ids: [catSpecialId],
      },
    });
    await salesCommissionController.createGroup(createCatGrp.req, createCatGrp.res);
    assert.strictEqual(createCatGrp.res.statusCode, 201);
    const catGroupId = createCatGrp.res.data.group.id;

    const addStaffUser = mockReqRes({
      body: {
        username: 'waiter_5pct_c91',
        email: 'waiter_5pct_c91@example.com',
        password: 'Password123',
        status: 'Active',
        commission_mode: 'user',
        sales_commission_percentage: 5,
        commission_group_ids: [prodGroupId, catGroupId],
      },
    });
    await userController.addUser(addStaffUser.req, addStaffUser.res);
    assert.strictEqual(addStaffUser.res.statusCode, 201);
    assert.strictEqual(Number(addStaffUser.res.data.user.sales_commission_percentage), 5);
    assert.strictEqual(addStaffUser.res.data.user.commission_mode, 'user');
    assert.strictEqual(addStaffUser.res.data.user.commission_group_ids.length, 2);
    const staff5Id = addStaffUser.res.data.user.id;

    // Duplicate assignment to another active Product group must reject with 409
    const dupGrp = mockReqRes({
      body: {
        name: 'Conflicting Product Group',
        target_type: 'Product',
        commission_type: 'Fixed',
        commission_value: 50,
        status: 'Active',
        product_ids: [prodA],
      },
    });
    await salesCommissionController.createGroup(dupGrp.req, dupGrp.res);
    assert.strictEqual(dupGrp.res.statusCode, 409);

    // 3. Quick Sale Order with waiter_5pct_c91:
    // - Prod A x2 (price 200 = 400): Product Group Fixed ₹30 * 2 = ₹60 (beats Category 12%!)
    // - Prod B x1 (price 200 = 200): Category 12% of 200 = ₹24
    // - Prod D x1 (price 400 = 400): No Group -> Staff 5% of 400 = ₹20
    // Expected Total Commission = 60 + 24 + 20 = ₹104.00 ('Mixed')
    const qsOrder = mockReqRes({
      user: { id: staff5Id, business_id: BIZ_A, username: 'waiter_5pct_c91', role: 'Staff' },
      body: {
        business_id: BIZ_A,
        terminal_id: termA,
        shift_id: shiftA,
        order_type: 'QuickSale',
        order_status: 'Completed',
        payment_method: 'Cash',
        tax_percentage: 0,
        sales_commission_enabled: true,
        items: [
          { product_id: prodA, product_name: 'Prod A (Product Fixed Group)', quantity: 2, price: 200 },
          { product_id: prodB, product_name: 'Prod B (Category 12% Group)', quantity: 1, price: 200 },
          { product_id: prodD, product_name: 'Prod D (No Group)', quantity: 1, price: 400 },
        ],
      },
    });
    await orderController.createOrder(qsOrder.req, qsOrder.res);
    assert.strictEqual(qsOrder.res.statusCode, 201);
    assert.strictEqual(qsOrder.res.data.commission_type, 'Mixed');
    assert.strictEqual(qsOrder.res.data.commission_amount, 104);
    const qsOrderId = qsOrder.res.data.order_id;

    // Check idempotency: calling calculateAndPersistOrderCommission again MUST skip
    const conn = await db.getConnection();
    await conn.beginTransaction();
    const dupCalc = await calculateAndPersistOrderCommission(conn, {
      orderId: qsOrderId,
      businessId: BIZ_A,
    });
    await conn.commit();
    conn.release();
    assert.strictEqual(dupCalc.skipped, true);

    // 4. Global Business Config Fixed ₹100 with Minimum Order Amount ₹500 on staff_null_c91 (mode 'business')
    const setFixedCfg = mockReqRes({
      body: {
        is_commission_enabled: true,
        commission_type: 'Fixed',
        minimum_order_amount: 500,
        fixed_commission_amount: 100,
        status: 'Active',
      },
    });
    await salesCommissionController.upsertConfig(setFixedCfg.req, setFixedCfg.res);
    assert.strictEqual(setFixedCfg.res.statusCode, 200);

    // Order below minimum (₹400 < ₹500) -> Commission saved MUST be 0
    const lowDineIn = mockReqRes({
      user: { id: staffNullId, business_id: BIZ_A, username: 'staff_null_c91', role: 'Staff' },
      body: {
        business_id: BIZ_A,
        terminal_id: termA,
        shift_id: shiftA,
        order_type: 'DineIn',
        order_status: 'KitchenIn',
        floor_id: floorA,
        floor_name: 'Floor C91',
        table_id: tableA,
        table_name: 'T-C1',
        tax_percentage: 0,
        items: [{ product_id: prodD, product_name: 'Prod D (No Group)', quantity: 1, price: 400 }],
      },
    });
    await orderController.createOrder(lowDineIn.req, lowDineIn.res);
    assert.strictEqual(lowDineIn.res.statusCode, 201);
    const lowDineInId = lowDineIn.res.data.order_id;

    const completeLowDineIn = mockReqRes({
      user: { id: staffNullId, business_id: BIZ_A, username: 'staff_null_c91', role: 'Staff' },
      params: { id: String(lowDineInId) },
      body: { order_status: 'Completed', payment_method: 'Cash', business_id: BIZ_A, sales_commission_enabled: true },
    });
    await orderController.updateOrderStatus(completeLowDineIn.req, completeLowDineIn.res);
    assert.strictEqual(completeLowDineIn.res.statusCode, 200);
    assert.strictEqual(completeLowDineIn.res.data.commission_type, 'Fixed');
    assert.strictEqual(completeLowDineIn.res.data.commission_amount, 0);

    // Dine-In Order meeting minimum (₹800 >= ₹500) -> Fixed ₹100 earned!
    const qualifyDineIn = mockReqRes({
      user: { id: staffNullId, business_id: BIZ_A, username: 'staff_null_c91', role: 'Staff' },
      body: {
        business_id: BIZ_A,
        terminal_id: termA,
        shift_id: shiftA,
        order_type: 'DineIn',
        order_status: 'KitchenIn',
        floor_id: floorA,
        floor_name: 'Floor C91',
        table_id: tableA,
        table_name: 'T-C1',
        tax_percentage: 0,
        items: [{ product_id: prodD, product_name: 'Prod D (No Group)', quantity: 2, price: 400 }],
      },
    });
    await orderController.createOrder(qualifyDineIn.req, qualifyDineIn.res);
    assert.strictEqual(qualifyDineIn.res.statusCode, 201);
    const qualifyDineInId = qualifyDineIn.res.data.order_id;

    const completeQualifyDineIn = mockReqRes({
      user: { id: staffNullId, business_id: BIZ_A, username: 'staff_null_c91', role: 'Staff' },
      params: { id: String(qualifyDineInId) },
      body: { order_status: 'Completed', payment_method: 'Cash', business_id: BIZ_A, sales_commission_enabled: true },
    });
    await orderController.updateOrderStatus(completeQualifyDineIn.req, completeQualifyDineIn.res);
    assert.strictEqual(completeQualifyDineIn.res.statusCode, 200);
    assert.strictEqual(completeQualifyDineIn.res.data.commission_type, 'Fixed');
    assert.strictEqual(completeQualifyDineIn.res.data.commission_amount, 100);

    // 5. Historical Immutability: change global config & delete groups -> past orders stay untouched!
    const changeCfg = mockReqRes({
      body: {
        commission_type: 'Percentage',
        minimum_order_amount: 0,
        commission_percentage: 25,
        status: 'Active',
      },
    });
    await salesCommissionController.upsertConfig(changeCfg.req, changeCfg.res);

    // 6. Refund Independence: partial refund then full refund on qualifyDineInId (earned ₹100 commission)
    const [qualifyItems] = await db.execute(
      `SELECT id, quantity FROM order_items WHERE order_id = ?`,
      [qualifyDineInId]
    );
    const partialRefundReq = mockReqRes({
      user: { id: staffNullId, business_id: BIZ_A, username: 'staff_null_c91', role: 'Staff' },
      params: { id: String(qualifyDineInId) },
      body: {
        business_id: BIZ_A,
        terminal_id: termA,
        refund_type: 'Partial',
        refund_reason: 'Customer changed mind on 1 item',
        refund_payment_method: 'Cash',
        items: [{ order_item_id: qualifyItems[0].id, refund_quantity: 1 }],
      },
    });
    await orderController.processRefund(partialRefundReq.req, partialRefundReq.res);
    assert.strictEqual(partialRefundReq.res.statusCode, 201);

    const fullRefundReq = mockReqRes({
      user: { id: staffNullId, business_id: BIZ_A, username: 'staff_null_c91', role: 'Staff' },
      params: { id: String(qualifyDineInId) },
      body: {
        business_id: BIZ_A,
        terminal_id: termA,
        refund_type: 'Full',
        refund_reason: 'Full refund remaining',
        refund_payment_method: 'Cash',
        items: [{ order_item_id: qualifyItems[0].id, refund_quantity: 1 }],
      },
    });
    await orderController.processRefund(fullRefundReq.req, fullRefundReq.res);
    assert.strictEqual(fullRefundReq.res.statusCode, 201);

    // Assert orders.commission_* and order_commissions remained 100% untouched (still ₹100!)
    const [[ordAfterRefund]] = await db.execute(
      `SELECT order_status, refund_status, commission_type, commission_amount FROM orders WHERE id = ?`,
      [qualifyDineInId]
    );
    assert.strictEqual(ordAfterRefund.order_status, 'Completed');
    assert.strictEqual(ordAfterRefund.refund_status, 'Fully Refunded');
    assert.strictEqual(ordAfterRefund.commission_type, 'Fixed');
    assert.strictEqual(Number(ordAfterRefund.commission_amount), 100);

    // 7. Staff Summary & Details Reporting (and Cross-Business Isolation)
    const sumReq = mockReqRes({ businessId: BIZ_A });
    await salesCommissionController.getStaffCommissionSummary(sumReq.req, sumReq.res);
    assert.strictEqual(sumReq.res.statusCode, 200);
    assert.strictEqual(sumReq.res.data.total_commission_amount, 204);

    const detStaff5 = mockReqRes({ businessId: BIZ_A, params: { userId: String(staff5Id) } });
    await salesCommissionController.getStaffCommissionDetails(detStaff5.req, detStaff5.res);
    assert.strictEqual(detStaff5.res.statusCode, 200);
    assert.strictEqual(detStaff5.res.data.summary.product_based_commission_earned, 84); // 60 + 24
    assert.strictEqual(detStaff5.res.data.summary.fixed_amount_commission_earned, 0);
    assert.strictEqual(detStaff5.res.data.summary.percentage_based_commission_earned, 20);
    assert.strictEqual(detStaff5.res.data.summary.total_commission_earned, 104);

    const detStaffNull = mockReqRes({ businessId: BIZ_A, params: { userId: String(staffNullId) } });
    await salesCommissionController.getStaffCommissionDetails(detStaffNull.req, detStaffNull.res);
    assert.strictEqual(detStaffNull.res.statusCode, 200);
    assert.strictEqual(detStaffNull.res.data.summary.fixed_amount_commission_earned, 100);
    assert.strictEqual(detStaffNull.res.data.summary.total_commission_earned, 100);

    // Cross-business check: BIZ_B sees zero of BIZ_A staff or commissions
    const sumBizB = mockReqRes({ businessId: BIZ_B });
    await salesCommissionController.getStaffCommissionSummary(sumBizB.req, sumBizB.res);
    assert.strictEqual(sumBizB.res.statusCode, 200);
    assert.strictEqual(sumBizB.res.data.total_commission_amount, 0);
    const crossDet = mockReqRes({ businessId: BIZ_B, params: { userId: String(staff5Id) } });
    await salesCommissionController.getStaffCommissionDetails(crossDet.req, crossDet.res);
    assert.strictEqual(crossDet.res.statusCode, 404);

    // 8. Super Admin disabling module_sales_commission turns OFF Enable Business Sales Commission automatically
    const superAdminController = require('../controllers/superAdminController');
    const saDisableRes = mockReqRes({
      businessId: BIZ_A,
      params: { id: BIZ_A },
      body: {
        module_dine_in: true,
        module_quick_sale: true,
        module_analytics_dashboard: true,
        module_printers: true,
        module_barcode: true,
        module_email_configuration: true,
        module_stock_management: true,
        module_smart_ordering: true,
        module_sales_commission: false,
      },
    });
    await superAdminController.updateBusinessModules(saDisableRes.req, saDisableRes.res);
    assert.strictEqual(saDisableRes.res.statusCode, 200);
    assert.strictEqual(saDisableRes.res.data.modules.module_sales_commission, false);

    const [[cfgAfterModuleOff]] = await db.execute(
      'SELECT is_commission_enabled FROM sales_commission_configs WHERE business_id = ?',
      [BIZ_A]
    );
    assert.strictEqual(Number(cfgAfterModuleOff.is_commission_enabled), 0, 'is_commission_enabled must turn OFF automatically when module disabled');

    const getCfgOff = mockReqRes({ businessId: BIZ_A });
    await salesCommissionController.getConfig(getCfgOff.req, getCfgOff.res);
    assert.strictEqual(getCfgOff.res.data.config.module_enabled, false);
    assert.strictEqual(getCfgOff.res.data.config.is_commission_enabled, false);

    const reEnableAttempt = mockReqRes({
      businessId: BIZ_A,
      body: { is_commission_enabled: true, commission_type: 'Fixed', fixed_commission_amount: 5 },
    });
    await salesCommissionController.upsertConfig(reEnableAttempt.req, reEnableAttempt.res);
    assert.strictEqual(reEnableAttempt.res.statusCode, 403);

    // 9. Customer Admin Business Details module toggle sync via accountController
    const accountController = require('../controllers/accountController');
    const saReEnableRes = mockReqRes({
      businessId: BIZ_A,
      params: { id: BIZ_A },
      body: {
        module_dine_in: true,
        module_quick_sale: true,
        module_analytics_dashboard: true,
        module_printers: true,
        module_barcode: true,
        module_email_configuration: true,
        module_stock_management: true,
        module_smart_ordering: true,
        module_sales_commission: true,
      },
    });
    await superAdminController.updateBusinessModules(saReEnableRes.req, saReEnableRes.res);
    assert.strictEqual(saReEnableRes.res.statusCode, 200);

    const custEnableRes = mockReqRes({
      businessId: BIZ_A,
      body: {
        module_dine_in: true,
        module_quick_sale: true,
        module_analytics_dashboard: true,
        module_printers: true,
        module_barcode: true,
        module_email_configuration: true,
        module_stock_management: true,
        module_smart_ordering: true,
        module_sales_commission: true,
      },
    });
    await accountController.updateBusinessModules(custEnableRes.req, custEnableRes.res);
    assert.strictEqual(custEnableRes.res.statusCode, 200);
    assert.strictEqual(custEnableRes.res.data.effective_modules.module_sales_commission, true);

    const enableCfgAgain = mockReqRes({
      businessId: BIZ_A,
      body: { is_commission_enabled: true, commission_type: 'Fixed', fixed_commission_amount: 10 },
    });
    await salesCommissionController.upsertConfig(enableCfgAgain.req, enableCfgAgain.res);
    assert.strictEqual(enableCfgAgain.res.statusCode, 200);
    assert.strictEqual(enableCfgAgain.res.data.config.is_commission_enabled, true);

    // Customer Admin turns OFF Sales Commission in Business Details -> Enable Business Sales Commission turns OFF
    const custDisableRes = mockReqRes({
      businessId: BIZ_A,
      body: {
        module_dine_in: true,
        module_quick_sale: true,
        module_analytics_dashboard: true,
        module_printers: true,
        module_barcode: true,
        module_email_configuration: true,
        module_stock_management: true,
        module_smart_ordering: true,
        module_sales_commission: false,
      },
    });
    await accountController.updateBusinessModules(custDisableRes.req, custDisableRes.res);
    assert.strictEqual(custDisableRes.res.statusCode, 200);
    assert.strictEqual(custDisableRes.res.data.effective_modules.module_sales_commission, false);

    const [[cfgAfterCustOff]] = await db.execute(
      'SELECT is_commission_enabled FROM sales_commission_configs WHERE business_id = ?',
      [BIZ_A]
    );
    assert.strictEqual(Number(cfgAfterCustOff.is_commission_enabled), 0);

    console.log('✅ ALL SALES COMMISSION E2E & REFUND INDEPENDENCE TESTS PASSED!');
  } finally {
    await cleanup();
    if (typeof db.end === 'function') {
      await db.end().catch(() => {});
    }
  }
}

run().catch((err) => {
  console.error('❌ Sales Commission E2E failed:', err);
  process.exit(1);
});
