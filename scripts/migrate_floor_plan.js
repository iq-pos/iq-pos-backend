require('dotenv').config();
const db = require('../config/db');

async function migrate() {
  try {
    const [tableCols] = await db.query('SHOW COLUMNS FROM tables');
    const existingTableCols = tableCols.map(c => c.Field);
    console.log('Existing tables columns:', existingTableCols);

    if (!existingTableCols.includes('shape')) {
      await db.query("ALTER TABLE tables ADD COLUMN shape ENUM('Square', 'Rectangle', 'Circle') NOT NULL DEFAULT 'Square' AFTER table_name");
      console.log('Added shape column to tables.');
    }
    if (!existingTableCols.includes('position_x')) {
      await db.query("ALTER TABLE tables ADD COLUMN position_x DOUBLE NOT NULL DEFAULT 0.0 AFTER status");
      console.log('Added position_x column to tables.');
    }
    if (!existingTableCols.includes('position_y')) {
      await db.query("ALTER TABLE tables ADD COLUMN position_y DOUBLE NOT NULL DEFAULT 0.0 AFTER position_x");
      console.log('Added position_y column to tables.');
    }
    if (!existingTableCols.includes('width')) {
      await db.query("ALTER TABLE tables ADD COLUMN width DOUBLE NOT NULL DEFAULT 100.0 AFTER position_y");
      console.log('Added width column to tables.');
    }
    if (!existingTableCols.includes('height')) {
      await db.query("ALTER TABLE tables ADD COLUMN height DOUBLE NOT NULL DEFAULT 100.0 AFTER width");
      console.log('Added height column to tables.');
    }

    const [floorCols] = await db.query('SHOW COLUMNS FROM floors');
    const existingFloorCols = floorCols.map(c => c.Field);
    console.log('Existing floors columns:', existingFloorCols);

    if (!existingFloorCols.includes('canvas_width')) {
      await db.query("ALTER TABLE floors ADD COLUMN canvas_width INT NOT NULL DEFAULT 1200 AFTER name");
      console.log('Added canvas_width column to floors.');
    }
    if (!existingFloorCols.includes('canvas_height')) {
      await db.query("ALTER TABLE floors ADD COLUMN canvas_height INT NOT NULL DEFAULT 800 AFTER canvas_width");
      console.log('Added canvas_height column to floors.');
    }

    console.log('Migration completed successfully!');
    process.exit(0);
  } catch (e) {
    console.error('Migration error:', e.message);
    process.exit(1);
  }
}

migrate();

