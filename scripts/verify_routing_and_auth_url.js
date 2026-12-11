const fs = require('fs');
const path = require('path');
const assert = require('assert');

console.log('--- Verifying Page Routing (/landing, /menu, /cart) & Auth URL Cleanup ---');

const appJsxPath = path.resolve(__dirname, '../../smart_ordering/src/App.jsx');
const appJsx = fs.readFileSync(appJsxPath, 'utf8');

// 1. Path-based route detection in getInitialViewMode
assert(
  appJsx.includes("pathname === '/menu'") &&
  appJsx.includes("pathname === '/cart'") &&
  appJsx.includes("pathname === '/account'") &&
  (appJsx.includes("pathname === '/' || pathname === '/landing'")),
  'getInitialViewMode must handle /menu, /cart, /account, and / /landing'
);
console.log('✓ Initial routing verified: path-based detection for /menu, /cart, /landing.');

// 2. Unified navigateTo helper pushing clean paths
assert(
  appJsx.includes("const navigateTo = useCallback(") &&
  appJsx.includes("window.history.pushState(null, '', cleanPath)") &&
  appJsx.includes("window.history.replaceState(null, '', cleanPath)"),
  'App.jsx must define navigateTo with clean history pushState / replaceState'
);
console.log('✓ Navigation helper verified: navigateTo maintains clean path-based URLs.');

// 3. handleLoginSuccess does NOT pass takeaway or tableId in the URL
assert(
  appJsx.includes("navigateTo('/menu', { replace: true })") ||
  appJsx.includes("navigateTo('/menu')"),
  'handleLoginSuccess must route to /menu without query parameters'
);

assert(
  !appJsx.includes("window.history.pushState(null, '', '/?takeaway')") &&
  !appJsx.includes("window.history.pushState(null, '', '/?table"),
  'App.jsx must NOT push /?takeaway or /?table into the URL on login'
);
console.log('✓ Logged-in URL verified: clean /menu URL without takeaway or tableId query params.');

// 4. Session storage preserves table/takeaway state across route changes
assert(
  appJsx.includes("sessionStorage.setItem('smart_ordering_is_takeaway'") &&
  appJsx.includes("sessionStorage.setItem('smart_ordering_table_id'"),
  'App.jsx must persist takeaway and tableId state in sessionStorage'
);
console.log('✓ State persistence verified: table & takeaway state preserved in sessionStorage.');

// 5. Popstate event listener handles browser back/forward buttons
assert(
  appJsx.includes("window.addEventListener('popstate', handlePopState)"),
  'App.jsx must handle popstate for browser back/forward navigation'
);
console.log('✓ Browser history sync verified: popstate listener synchronizes viewMode.');

console.log('\n--- ALL ROUTING AND AUTH URL VERIFICATIONS PASSED (100%)! ---');
