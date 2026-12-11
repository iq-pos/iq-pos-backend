const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const db = require('../config/db');

async function main() {
  try {
    const [methods] = await db.execute('SELECT * FROM payment_methods ORDER BY id ASC');
    console.log('Payment Methods in DB:');
    console.table(methods);
    process.exit(0);
  } catch (err) {
    console.error('Error:', err);
    process.exit(1);
  }
}

main();
