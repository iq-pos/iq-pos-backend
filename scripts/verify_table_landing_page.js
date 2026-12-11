const fs = require('fs');
const path = require('path');
const assert = require('assert');

console.log('--- Verifying Landing Page Design for Table URLs & Available Tables ---');

const appJsxPath = path.resolve(__dirname, '../../smart_ordering/src/App.jsx');
const appJsx = fs.readFileSync(appJsxPath, 'utf8');

// 1. App.jsx renders LandingView for landing and table_available
assert(
  appJsx.includes("viewMode === 'landing' || viewMode === 'table_available'"),
  'App.jsx must render LandingView when viewMode is landing or table_available'
);
console.log('✓ LandingView rendering verified: active for landing & table_available.');

// 2. checkActiveOrder does NOT overwrite landing with table_available
assert(
  appJsx.includes("current === 'landing' ? 'landing' : 'table_reserved'") &&
  appJsx.includes(": 'landing'"),
  'checkActiveOrder must preserve or default to landing when table has no active order'
);
console.log('✓ Active order check verified: preserves landing state without overriding to table_available.');

// 3. TableAvailableView.jsx delegates to LandingView as fallback safeguard
const tableAvailablePath = path.resolve(__dirname, '../../smart_ordering/src/pages/TableAvailableView.jsx');
const tableAvailable = fs.readFileSync(tableAvailablePath, 'utf8');

assert(
  tableAvailable.includes("import LandingView from './LandingView'") &&
  tableAvailable.includes("<LandingView"),
  'TableAvailableView.jsx must render LandingView design'
);
assert(
  !tableAvailable.includes("Table is available") &&
  !tableAvailable.includes("Instant Kitchen Sync"),
  'TableAvailableView.jsx must not contain the old static status card'
);
console.log('✓ TableAvailableView verified: delegates directly to LandingView with zero legacy status card text.');

// 4. Header & BottomNav are hidden on landing / table_available
assert(
  appJsx.includes("viewMode !== 'landing' && viewMode !== 'table_available'"),
  'Header and BottomNav must be hidden on landing and table_available'
);
console.log('✓ Layout verified: Header & BottomNav hidden to display full landing design.');

console.log('\n--- ALL TABLE LANDING DESIGN VERIFICATIONS PASSED (100%)! ---');
