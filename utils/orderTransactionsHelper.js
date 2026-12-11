const db = require('../config/db');

const TRANSACTION_STATUSES = ['Pending', 'KitchenIn'];

let _cachedSharedColumns = null;
let _lastAllocatedOrderId = 0;
let _idAllocChain = Promise.resolve();

/**
 * Returns true if the given order_status belongs in the active `transactions` table.
 */
function isTransactionStatus(status) {
  const s = String(status || '').trim();
  return s === 'Pending' || s === 'KitchenIn';
}

/**
 * Clears cached schema metadata (used in tests after schema resets).
 */
function resetOrderTransactionsHelperCache() {
  _cachedSharedColumns = null;
  _lastAllocatedOrderId = 0;
}

/**
 * Returns the intersecting non-generated columns between `orders` and `transactions`
 * together with whether each column is JSON-typed (for safe serialization on copy).
 */
async function getSharedOrderColumns(runner = db) {
  if (_cachedSharedColumns && _cachedSharedColumns.length > 0) {
    return _cachedSharedColumns;
  }

  const [rows] = await runner.execute(
    `SELECT c1.COLUMN_NAME AS column_name,
            c1.DATA_TYPE   AS data_type
       FROM information_schema.COLUMNS c1
       INNER JOIN information_schema.COLUMNS c2
         ON c2.TABLE_SCHEMA = c1.TABLE_SCHEMA
        AND c2.TABLE_NAME   = 'transactions'
        AND c2.COLUMN_NAME  = c1.COLUMN_NAME
      WHERE c1.TABLE_SCHEMA = DATABASE()
        AND c1.TABLE_NAME   = 'orders'
        AND COALESCE(c1.EXTRA, '') NOT LIKE '%GENERATED%'
        AND COALESCE(c2.EXTRA, '') NOT LIKE '%GENERATED%'
      ORDER BY c1.ORDINAL_POSITION ASC`
  );

  if (rows.length > 0) {
    _cachedSharedColumns = rows.map((r) => ({
      name: r.column_name,
      isJson: String(r.data_type || '').toLowerCase() === 'json',
    }));
  }
  return _cachedSharedColumns || [];
}

/**
 * Serializes a single column value safely before writing back to MySQL.
 */
function normalizeColumnValueForInsert(val, isJson) {
  if (val === undefined) return null;
  if (val === null) return null;
  if (val instanceof Date || Buffer.isBuffer(val)) return val;
  if (typeof val === 'object') {
    return JSON.stringify(val);
  }
  if (isJson && typeof val === 'string') {
    const trimmed = val.trim();
    return trimmed === '' ? null : trimmed;
  }
  return val;
}

/**
 * Allocates the next globally unique order ID across both `orders` and `transactions`.
 * Uses both an in-process promise queue and a MySQL advisory lock so concurrent
 * requests across tables can never collide or overwrite an existing `order_id`.
 */
async function withIdAllocationLock(fn) {
  const prev = _idAllocChain;
  let release;
  _idAllocChain = new Promise((res) => {
    release = res;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

async function computeNextUnifiedOrderId(runner) {
  const [[row]] = await runner.execute(
    `SELECT GREATEST(
       COALESCE((SELECT MAX(id) FROM orders), 0),
       COALESCE((SELECT MAX(id) FROM transactions), 0)
     ) AS max_id`
  );
  const dbMax = parseInt(row?.max_id, 10) || 0;
  const nextId = Math.max(dbMax, _lastAllocatedOrderId) + 1;
  _lastAllocatedOrderId = nextId;
  return nextId;
}

/**
 * Inserts a new order row into `targetTable` ('orders' or 'transactions') while
 * guaranteeing a collision-free `id` across both tables.
 */
async function insertUnifiedOrderRow(conn, targetTable, columnValues) {
  if (targetTable !== 'orders' && targetTable !== 'transactions') {
    throw new Error(`Invalid target table: ${targetTable}`);
  }

  return withIdAllocationLock(async () => {
    let lockAcquired = false;
    try {
      try {
        const [[lockRow]] = await conn.execute("SELECT GET_LOCK('pos_unified_order_id', 10) AS got");
        lockAcquired = lockRow && Number(lockRow.got) === 1;
      } catch (_) {
        lockAcquired = false;
      }

      const entries = Object.entries(columnValues).filter(([, v]) => v !== undefined);
      const colNames = entries.map(([k]) => `\`${k}\``);
      const colVals = entries.map(([, v]) => v);
      const placeholders = entries.map(() => '?').join(', ');

      for (let attempt = 0; attempt < 5; attempt++) {
        const nextId = await computeNextUnifiedOrderId(conn);
        try {
          const [res] = await conn.execute(
            `INSERT INTO \`${targetTable}\` (\`id\`, ${colNames.join(', ')}) VALUES (?, ${placeholders})`,
            [nextId, ...colVals]
          );
          const insertedId = nextId || res.insertId;
          if (insertedId > _lastAllocatedOrderId) {
            _lastAllocatedOrderId = insertedId;
          }
          return { insertId: insertedId, result: res };
        } catch (err) {
          if (err && (err.code === 'ER_DUP_ENTRY' || err.errno === 1062)) {
            continue;
          }
          throw err;
        }
      }
      throw new Error(`Failed to allocate unique order ID in ${targetTable}.`);
    } finally {
      if (lockAcquired) {
        try {
          await conn.execute("SELECT RELEASE_LOCK('pos_unified_order_id')");
        } catch (_) { /* ignore lock release cleanup */ }
      }
    }
  });
}

/**
 * Finds an order row by ID (and optional business_id) across `transactions` first,
 * then `orders`. Supports row locking (`FOR UPDATE`) inside an active transaction.
 */
async function findOrderAcrossTables(runner, orderId, { businessId = null, forUpdate = false } = {}) {
  const lockSuffix = forUpdate ? ' FOR UPDATE' : '';
  const whereSql = businessId ? 'WHERE id = ? AND business_id = ?' : 'WHERE id = ?';
  const params = businessId ? [orderId, businessId] : [orderId];

  const [txRows] = await runner.execute(
    `SELECT * FROM transactions ${whereSql} LIMIT 1${lockSuffix}`,
    params
  );
  if (txRows.length > 0) {
    return { table: 'transactions', row: txRows[0] };
  }

  const [ordRows] = await runner.execute(
    `SELECT * FROM orders ${whereSql} LIMIT 1${lockSuffix}`,
    params
  );
  if (ordRows.length > 0) {
    return { table: 'orders', row: ordRows[0] };
  }

  return null;
}

/**
 * Atomically transfers an order record from `transactions` to `orders`,
 * preserving original `id` (`order_id`), `business_id`, and `created_at`,
 * applying `updates` (including target `order_status` such as `'Completed'`),
 * and deleting from `transactions` ONLY after confirming successful insertion into `orders`.
 */
async function transferTransactionToOrders(conn, txRow, updates = {}) {
  const sharedCols = await getSharedOrderColumns(conn);
  if (sharedCols.length === 0) {
    throw new Error('Could not resolve shared columns between orders and transactions.');
  }

  const merged = {
    ...txRow,
    ...updates,
    id: txRow.id,
    business_id: txRow.business_id,
    created_at: txRow.created_at,
  };

  const insertCols = [];
  const insertVals = [];
  for (const col of sharedCols) {
    if (!Object.prototype.hasOwnProperty.call(merged, col.name)) continue;
    const rawVal = merged[col.name];
    if (rawVal === undefined) continue;
    insertCols.push(`\`${col.name}\``);
    insertVals.push(normalizeColumnValueForInsert(rawVal, col.isJson));
  }

  const placeholders = insertCols.map(() => '?').join(', ');
  const [insertRes] = await conn.execute(
    `INSERT INTO orders (${insertCols.join(', ')}) VALUES (${placeholders})`,
    insertVals
  );

  if (!insertRes || insertRes.affectedRows !== 1) {
    throw new Error(`Failed to insert order #${txRow.id} into orders table.`);
  }

  // Verify the row is visibly persisted in `orders` before removing from `transactions`.
  const [verifyRows] = await conn.execute(
    'SELECT id FROM orders WHERE id = ? LIMIT 1',
    [txRow.id]
  );
  if (verifyRows.length === 0) {
    throw new Error(`Verification failed after inserting order #${txRow.id} into orders.`);
  }

  const [delRes] = await conn.execute(
    'DELETE FROM transactions WHERE id = ?',
    [txRow.id]
  );

  return {
    orderId: txRow.id,
    businessId: txRow.business_id,
    inserted: true,
    deletedFromTransactions: Boolean(delRes && delRes.affectedRows === 1),
  };
}

/**
 * Returns true if `orderNumber` is currently unused in both `orders` and `transactions`.
 */
async function isOrderNumberAvailable(runner, orderNumber, businessId = null) {
  let ordSql = 'SELECT id FROM orders WHERE order_number = ?';
  let txSql = 'SELECT id FROM transactions WHERE order_number = ?';
  const params = [orderNumber];
  if (businessId) {
    ordSql += ' AND business_id = ?';
    txSql += ' AND business_id = ?';
    params.push(businessId);
  }
  const [ordRows] = await runner.execute(`${ordSql} LIMIT 1`, params);
  if (ordRows.length > 0) return false;
  const [txRows] = await runner.execute(`${txSql} LIMIT 1`, params);
  return txRows.length === 0;
}

module.exports = {
  TRANSACTION_STATUSES,
  isTransactionStatus,
  resetOrderTransactionsHelperCache,
  getSharedOrderColumns,
  insertUnifiedOrderRow,
  findOrderAcrossTables,
  transferTransactionToOrders,
  isOrderNumberAvailable,
};
