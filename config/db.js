const mysql2 = require('mysql2');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

const pool = mysql2.createPool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT, 10) || 3306,
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'pos_dbs',
  charset: 'utf8mb4',
  waitForConnections: true,
  connectionLimit: 10,
  maxIdle: 10,
  idleTimeout: 60000,
  enableKeepAlive: true,
  keepAliveInitialDelay: 10000,
  queueLimit: 0,
});

pool.on('error', (err) => {
  console.error('⚠️ MySQL Pool Error:', err.message);
});

const promisePool = pool.promise();

// Transparent auto-retry on transient disconnects (ECONNRESET, PROTOCOL_CONNECTION_LOST, EPIPE)
const isTransientError = (err) => {
  if (!err) return false;
  const code = err.code || '';
  const msg = err.message || '';
  return (
    code === 'ECONNRESET' ||
    code === 'PROTOCOL_CONNECTION_LOST' ||
    code === 'EPIPE' ||
    code === 'ETIMEDOUT' ||
    err.fatal === true ||
    msg.includes('ECONNRESET') ||
    msg.includes('Connection lost')
  );
};

const originalExecute = promisePool.execute.bind(promisePool);
const originalQuery = promisePool.query.bind(promisePool);

promisePool.execute = async function (...args) {
  try {
    return await originalExecute(...args);
  } catch (err) {
    if (isTransientError(err)) {
      console.warn('⚠️ Transient MySQL execute error, retrying once:', err.code || err.message);
      return await originalExecute(...args);
    }
    throw err;
  }
};

promisePool.query = async function (...args) {
  try {
    return await originalQuery(...args);
  } catch (err) {
    if (isTransientError(err)) {
      console.warn('⚠️ Transient MySQL query error, retrying once:', err.code || err.message);
      return await originalQuery(...args);
    }
    throw err;
  }
};

promisePool
  .getConnection()
  .then((conn) => {
    console.log('✅ MySQL connected successfully');
    conn.release();
  })
  .catch((err) => {
    console.error('❌ MySQL connection error:', err.message);
  });

module.exports = promisePool;

