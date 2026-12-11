const db = require('../config/db');

async function migrate() {
  try {
    const [cols] = await db.execute("SHOW COLUMNS FROM products LIKE 'business_id'");
    if (cols.length === 0) {
      const [bizRows] = await db.execute(
        "SELECT business_id FROM terminals WHERE business_id IS NOT NULL AND business_id != '' LIMIT 1"
      );
      const activeBiz = (bizRows.length > 0 && bizRows[0].business_id)
        ? String(bizRows[0].business_id).trim()
        : null;
      console.log('Active business from terminals:', activeBiz);

      if (activeBiz) {
        await db.execute(
          `ALTER TABLE products ADD COLUMN business_id VARCHAR(50) NOT NULL DEFAULT '${activeBiz}' AFTER id`
        );
      } else {
        await db.execute('ALTER TABLE products ADD COLUMN business_id VARCHAR(50) NOT NULL AFTER id');
      }
      console.log('Added business_id column to products table.');
    } else {
      console.log('business_id column already exists.');
    }

    const [idx] = await db.execute(
      "SHOW INDEX FROM products WHERE Key_name = 'idx_products_business_id'"
    );
    if (idx.length === 0) {
      await db.execute('CREATE INDEX idx_products_business_id ON products (business_id)');
      console.log('Created index idx_products_business_id.');
    } else {
      console.log('idx_products_business_id index already exists.');
    }

    const [verifyCols] = await db.execute("SHOW COLUMNS FROM products LIKE 'business_id'");
    console.log('VERIFY COLUMN:', verifyCols);
    const [verifyIdx] = await db.execute(
      "SHOW INDEX FROM products WHERE Key_name = 'idx_products_business_id'"
    );
    console.log(
      'VERIFY INDEX:',
      verifyIdx.map((i) => ({ Key_name: i.Key_name, Column_name: i.Column_name }))
    );
    const [prodCounts] = await db.execute(
      'SELECT business_id, COUNT(*) as count FROM products GROUP BY business_id'
    );
    console.log('PRODUCT COUNTS PER BIZ:', prodCounts);
    process.exit(0);
  } catch (error) {
    console.error('Migration failed:', error);
    process.exit(1);
  }
}

migrate();
