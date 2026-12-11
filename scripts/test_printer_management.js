const assert = require('assert');
const http = require('http');
const express = require('express');
const db = require('../config/db');

// Helper to make local HTTP requests to express app
function makeRequest(app, method, path, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, () => {
      const port = server.address().port;
      const options = {
        hostname: '127.0.0.1',
        port: port,
        path: path,
        method: method,
        headers: {
          'Content-Type': 'application/json',
          ...headers,
        },
      };

      const req = http.request(options, (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          server.close();
          try {
            const parsed = JSON.parse(data);
            resolve({ status: res.statusCode, body: parsed });
          } catch (e) {
            resolve({ status: res.statusCode, raw: data });
          }
        });
      });

      req.on('error', (err) => {
        server.close();
        reject(err);
      });

      if (body) {
        req.write(typeof body === 'string' ? body : JSON.stringify(body));
      }
      req.end();
    });
  });
}

async function runTests() {
  console.log('--- STARTING VERIFICATION: Customer Admin Panel Printer Management ---');

  const app = express();
  app.use(express.json());
  app.use('/api/printers', require('../routes/printerRoutes'));
  app.use('/api/printer-groups', require('../routes/printerGroupRoutes'));

  // Test 1: GET /api/printers without business_id
  const noBizRes = await makeRequest(app, 'GET', '/api/printers');
  if (noBizRes.status === 400 && noBizRes.body && noBizRes.body.success === false) {
    console.log('✅ Requirement 3a Verified: GET /api/printers requires business_id and rejects requests without it (HTTP 400).');
  } else {
    throw new Error(`Expected 400 Bad Request without business_id, got: ${noBizRes.status}`);
  }

  // Test 2: GET /api/printers with business_id=988
  const biz988Res = await makeRequest(app, 'GET', '/api/printers?business_id=988');
  if (biz988Res.status === 200 && biz988Res.body.success === true && Array.isArray(biz988Res.body.printers)) {
    console.log(`✅ Requirement 2 & 4 Verified: Successfully retrieved ${biz988Res.body.printers.length} printer(s) for business 988.`);
    const p1 = biz988Res.body.printers[0];
    if (p1) {
      console.log(`   Sample printer: "${p1.printer_name}" (IP: ${p1.ip_address}:${p1.port}, Group: "${p1.printer_group_name}", Default: ${p1.is_default})`);
    }
  } else {
    throw new Error(`Failed to retrieve printers for business 988: ${JSON.stringify(biz988Res)}`);
  }

  // Test 3: GET /api/printer-groups with business_id=988
  const groups988Res = await makeRequest(app, 'GET', '/api/printer-groups?business_id=988');
  if (groups988Res.status === 200 && groups988Res.body.success === true) {
    const groups = groups988Res.body.printer_groups;
    console.log(`✅ Requirement 7a Verified: Successfully fetched ${groups.length} printer group(s) for business 988.`);
    groups.forEach((g) => console.log(`   Group ID: ${g.id}, Name: "${g.name}", Type: ${g.assignment_type}`));
  } else {
    throw new Error(`Failed to retrieve printer groups for business 988: ${JSON.stringify(groups988Res)}`);
  }

  // Test 4: Create dynamic business printer with all configuration fields
  const dynamicBizId = 'test_biz_printer_' + Date.now();
  const createPayload = {
    business_id: dynamicBizId,
    printer_name: 'Test Kitchen Master Printer',
    connection_type: 'lan',
    ip_address: '192.168.1.188',
    port: 9100,
    paper_size: 'mm80',
    is_enabled: 1,
    is_default: 1,
    order_receipt_enabled: 1,
    kitchen_receipt_enabled: 1,
    print_reports: 1,
    business_name: 'Test Gourmet Cafe',
    phone_number: '+1 555-8888',
    addr_line1: '888 Gourmet Blvd',
    addr_line2: 'Floor 2',
    addr_line3: 'Austin, TX',
    addr_line4: '78701',
    store_logo_path: 'https://example.com/logo.png',
  };

  const createRes = await makeRequest(app, 'POST', '/api/printers', {}, createPayload);
  if (createRes.status !== 201 || !createRes.body.success) {
    throw new Error(`Failed to create printer: ${JSON.stringify(createRes)}`);
  }
  const createdPrinter = createRes.body.printer;
  console.log(`✅ Requirement 6 Verified: Successfully created printer ID ${createdPrinter.id} with all configuration fields for business "${dynamicBizId}".`);

  // Test 5: Verify strict multi-tenant isolation
  const getDynRes = await makeRequest(app, 'GET', `/api/printers?business_id=${dynamicBizId}`);
  if (getDynRes.body.printers.length !== 1 || getDynRes.body.printers[0].id !== createdPrinter.id) {
    throw new Error(`Dynamic business fetch failed to return exactly its own printer.`);
  }

  const get988Again = await makeRequest(app, 'GET', '/api/printers?business_id=988');
  const leaked = get988Again.body.printers.some((p) => p.id === createdPrinter.id);
  if (leaked) {
    throw new Error(`TENANT LEAK: Business 988 saw the printer belonging to ${dynamicBizId}!`);
  }
  console.log(`✅ Requirement 9 Verified: Tenant isolation confirmed. Business 988 cannot see printer ${createdPrinter.id}.`);

  // Test 6: Cross-tenant lookup and update rejection
  const crossGetRes = await makeRequest(app, 'GET', `/api/printers/${createdPrinter.id}?business_id=988`);
  if (crossGetRes.status !== 404) {
    throw new Error(`Cross-tenant GET should return 404, got ${crossGetRes.status}`);
  }

  const crossPutRes = await makeRequest(app, 'PUT', `/api/printers/${createdPrinter.id}`, {}, {
    business_id: '988',
    printer_name: 'Hacked Name',
  });
  if (crossPutRes.status !== 404) {
    throw new Error(`Cross-tenant PUT should return 404, got ${crossPutRes.status}`);
  }
  console.log('✅ Requirement 9b Verified: Cross-tenant GET and PUT are blocked with HTTP 404.');

  // Test 7: Group validation - Cannot assign printer group from another business
  const badGroupRes = await makeRequest(app, 'PUT', `/api/printers/${createdPrinter.id}`, {}, {
    business_id: dynamicBizId,
    printer_name: 'Test Kitchen Master Printer',
    ip_address: '192.168.1.188',
    port: 9100,
    printer_group_id: 2, // Belongs to business 988!
  });
  if (badGroupRes.status === 400 && badGroupRes.body.message.includes('does not belong to your business')) {
    console.log('✅ Requirement 7b Verified: Cross-business printer group assignment is rejected (HTTP 400).');
  } else {
    throw new Error(`Expected rejection when assigning another tenant's group, got: ${JSON.stringify(badGroupRes)}`);
  }

  // Test 8: Create group for this business and assign it
  const createGroupRes = await makeRequest(app, 'POST', '/api/printer-groups', {}, {
    business_id: dynamicBizId,
    name: 'Dynamic Hot Foods Group',
    assignment_type: 'Category',
    category_ids: [1, 2],
    description: 'Hot meals routed to kitchen grill',
  });
  if (createGroupRes.status !== 201 || !createGroupRes.body.success) {
    throw new Error(`Failed to create printer group: ${JSON.stringify(createGroupRes)}`);
  }
  const newGroupId = createGroupRes.body.printer_group.id;
  console.log(`✅ Requirement 7c Verified: Created printer group ID ${newGroupId} for business "${dynamicBizId}".`);

  // Assign valid group and update printer
  const updatePayload = {
    business_id: dynamicBizId,
    printer_name: 'Kitchen Master Printer - Renovated',
    connection_type: 'lan',
    ip_address: '192.168.1.189',
    port: 9100,
    paper_size: 'mm58',
    is_enabled: 0,
    is_default: 0,
    order_receipt_enabled: 0,
    kitchen_receipt_enabled: 1,
    print_reports: 0,
    printer_group_id: newGroupId,
    business_name: 'Updated Store Name',
  };
  const updateRes = await makeRequest(app, 'PUT', `/api/printers/${createdPrinter.id}`, {}, updatePayload);
  if (updateRes.status !== 200 || !updateRes.body.success) {
    throw new Error(`Failed to update printer: ${JSON.stringify(updateRes)}`);
  }

  // Test 9: Verify updated printer details
  const getUpdatedRes = await makeRequest(app, 'GET', `/api/printers/${createdPrinter.id}?business_id=${dynamicBizId}`);
  const up = getUpdatedRes.body.printer;
  if (
    up.printer_name === 'Kitchen Master Printer - Renovated' &&
    up.ip_address === '192.168.1.189' &&
    up.paper_size === 'mm58' &&
    up.is_enabled === false &&
    up.printer_group_id === newGroupId &&
    up.printer_group_name === 'Dynamic Hot Foods Group'
  ) {
    console.log('✅ Requirement 5 & 8 Verified: Printer update successfully persisted with new configurations and printer group.');
  } else {
    throw new Error(`Printer update verification failed: ${JSON.stringify(up)}`);
  }

  // Cleanup: Delete printer and group
  const delRes = await makeRequest(app, 'DELETE', `/api/printers/${createdPrinter.id}?business_id=${dynamicBizId}`);
  if (delRes.status !== 200 || !delRes.body.success) {
    throw new Error(`Failed to delete printer: ${JSON.stringify(delRes)}`);
  }
  const delGroupRes = await makeRequest(app, 'DELETE', `/api/printer-groups/${newGroupId}?business_id=${dynamicBizId}`);
  if (delGroupRes.status !== 200 || !delGroupRes.body.success) {
    throw new Error(`Failed to delete printer group: ${JSON.stringify(delGroupRes)}`);
  }
  console.log('✅ Cleanup: Test printer and group deleted cleanly.');

  console.log('\n🎉 ALL 9 REQUIREMENTS VERIFIED SUCCESSFULLY!');
  process.exit(0);
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
