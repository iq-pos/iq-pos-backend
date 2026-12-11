const db = require('../config/db');
const { ensureFloorTableSchema } = require('../config/ensureSchema');
const tableController = require('../controllers/tableController');
const settingsController = require('../controllers/settingsController');

function mockRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    },
  };
  return res;
}

async function runTests() {
  console.log('--- Testing Table Pax Count Implementation ---');

  // 1. Ensure schema runs without errors and ensures `pax` column
  console.log('1. Testing schema migration...');
  await ensureFloorTableSchema();
  const [cols] = await db.query("SHOW COLUMNS FROM tables LIKE 'pax'");
  if (cols.length === 0) {
    throw new Error("pax column was not found in 'tables' table");
  }
  console.log('✅ tables table has pax column:', cols[0]);

  // 2. Fetch or create a test floor
  const [floors] = await db.execute('SELECT id, business_id FROM floors LIMIT 1');
  if (floors.length === 0) {
    throw new Error('No floors found in database');
  }
  const floorId = floors[0].id;
  const floorBiz = floors[0].business_id || '988';

  // 3. Test addTable with valid pax
  console.log('2. Testing addTable with valid pax...');
  const addReq = {
    body: {
      floor_id: floorId,
      table_name: `Test Pax Table ${Date.now()}`,
      status: 'Available',
      pax: 6,
      shape: 'Square',
    },
  };
  const addRes = mockRes();
  await tableController.addTable(addReq, addRes);

  if (addRes.statusCode !== 201 || !addRes.body.success) {
    throw new Error(`addTable failed: ${JSON.stringify(addRes.body)}`);
  }
  const createdTable = addRes.body.table;
  console.log('Created table ID:', createdTable.id, 'pax:', createdTable.pax);
  if (parseInt(createdTable.pax, 10) !== 6) {
    throw new Error(`Expected pax 6, got ${createdTable.pax}`);
  }
  console.log('✅ addTable with pax succeeded');

  // 4. Test addTable with invalid pax (negative or non-numeric)
  console.log('3. Testing addTable with invalid pax (validation rejection)...');
  const invalidPaxReq = {
    body: {
      floor_id: floorId,
      table_name: `Invalid Pax Table ${Date.now()}`,
      pax: -5,
    },
  };
  const invalidPaxRes = mockRes();
  await tableController.addTable(invalidPaxReq, invalidPaxRes);
  if (invalidPaxRes.statusCode !== 400) {
    throw new Error(`Expected status 400 for negative pax, got ${invalidPaxRes.statusCode}`);
  }
  console.log('✅ addTable rejected negative pax with 400');

  // 5. Test updateTable pax
  console.log('4. Testing updateTable pax update...');
  const updateReq = {
    params: { id: createdTable.id },
    body: {
      table_name: createdTable.table_name,
      pax: 10,
    },
  };
  const updateRes = mockRes();
  await tableController.updateTable(updateReq, updateRes);
  if (updateRes.statusCode !== 200 || !updateRes.body.success) {
    throw new Error(`updateTable failed: ${JSON.stringify(updateRes.body)}`);
  }
  if (parseInt(updateRes.body.table.pax, 10) !== 10) {
    throw new Error(`Expected updated pax 10, got ${updateRes.body.table.pax}`);
  }
  console.log('✅ updateTable updated pax to 10 successfully');

  // 6. Test getTableById
  console.log('5. Testing getTableById pax...');
  const getByIdReq = { params: { id: createdTable.id } };
  const getByIdRes = mockRes();
  await tableController.getTableById(getByIdReq, getByIdRes);
  if (getByIdRes.statusCode !== 200 || !getByIdRes.body.success) {
    throw new Error(`getTableById failed: ${JSON.stringify(getByIdRes.body)}`);
  }
  if (parseInt(getByIdRes.body.table.pax, 10) !== 10) {
    throw new Error(`Expected getTableById pax 10, got ${getByIdRes.body.table.pax}`);
  }
  console.log('✅ getTableById returns pax correctly');

  // 7. Test getTables
  console.log('6. Testing getTables pax...');
  const getTablesReq = { query: { floor_id: floorId } };
  const getTablesRes = mockRes();
  await tableController.getTables(getTablesReq, getTablesRes);
  const found = getTablesRes.body.tables.find((t) => t.id === createdTable.id);
  if (!found || parseInt(found.pax, 10) !== 10) {
    throw new Error(`Expected getTables to include table with pax 10, got: ${JSON.stringify(found)}`);
  }
  console.log('✅ getTables includes pax correctly');

  // 8. Test settingsController.syncSettings
  console.log('7. Testing syncSettings pax...');
  const syncReq = { query: { business_id: floorBiz }, headers: {} };
  const syncRes = mockRes();
  await settingsController.syncSettings(syncReq, syncRes);
  if (syncRes.statusCode !== 200 || !syncRes.body.tables) {
    throw new Error(`syncSettings failed: ${JSON.stringify(syncRes.body)}`);
  }
  const syncFound = syncRes.body.tables.find((t) => t.id === createdTable.id);
  if (!syncFound || parseInt(syncFound.pax, 10) !== 10) {
    throw new Error(`Expected syncSettings to include table with pax 10, got: ${JSON.stringify(syncFound)}`);
  }
  console.log('✅ syncSettings returns pax correctly for all tables');

  // Cleanup test table
  await db.execute('DELETE FROM tables WHERE id = ?', [createdTable.id]);
  console.log('🧹 Cleaned up test table');

  console.log('\n🎉 ALL BACKEND TABLE PAX TESTS PASSED!');
  process.exit(0);
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
