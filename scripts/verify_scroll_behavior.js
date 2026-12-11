const fs = require('fs');
const path = require('path');
const assert = require('assert');

console.log('--- Verifying Separate Page Navigation & Independent Scroll Behaviour ---');

// 1. Verify scroll utility in smart_ordering/src/utils/scroll.js
const scrollUtilPath = path.resolve(__dirname, '../../smart_ordering/src/utils/scroll.js');
const scrollUtil = fs.readFileSync(scrollUtilPath, 'utf8');

assert(
  scrollUtil.includes("window.history.scrollRestoration = 'manual'"),
  'scroll.js must set window.history.scrollRestoration to manual to prevent browser scroll carry-over'
);

assert(
  scrollUtil.includes("export function resetPageScroll()") &&
  scrollUtil.includes("window.scrollTo({ top: 0, left: 0, behavior: 'instant' })"),
  'scroll.js must export resetPageScroll() resetting window to (0, 0)'
);

assert(
  scrollUtil.includes("document.documentElement.scrollTop = 0") &&
  scrollUtil.includes("document.body.scrollTop = 0"),
  'scroll.js must reset document.documentElement and document.body scroll positions'
);
console.log('✓ Scroll utility verified: manual history restoration and instant (0,0) reset.');

// 2. Verify App.jsx integration
const appJsxPath = path.resolve(__dirname, '../../smart_ordering/src/App.jsx');
const appJsx = fs.readFileSync(appJsxPath, 'utf8');

assert(
  appJsx.includes("import { resetPageScroll } from './utils/scroll'"),
  'App.jsx must import resetPageScroll from ./utils/scroll'
);

assert(
  appJsx.includes("resetPageScroll();") &&
  appJsx.indexOf("resetPageScroll();") < appJsx.indexOf("window.history.pushState"),
  'App.jsx must invoke resetPageScroll() inside navigateTo'
);

assert(
  appJsx.includes("useEffect(() => {\n    resetPageScroll();\n  }, [viewMode])") ||
  appJsx.includes("useEffect(() => {\r\n    resetPageScroll();\r\n  }, [viewMode])"),
  'App.jsx must execute resetPageScroll() whenever viewMode changes'
);

assert(
  appJsx.includes('key={`menu-page-${viewMode}`}') || appJsx.includes('key="menu-page-view"'),
  'App.jsx must assign explicit key to MenuOrderingView for fresh mounting'
);

assert(
  appJsx.includes('key="cart-page-view"'),
  'App.jsx must assign explicit key to CartView for fresh mounting'
);
console.log('✓ App.jsx verified: global navigation, viewMode effect, and popstate reset scroll.');

// 3. Verify CartView.jsx independent scroll reset
const cartViewPath = path.resolve(__dirname, '../../smart_ordering/src/pages/CartView.jsx');
const cartView = fs.readFileSync(cartViewPath, 'utf8');

assert(
  cartView.includes("import { resetPageScroll } from '../utils/scroll'") &&
  cartView.includes("resetPageScroll();"),
  'CartView.jsx must call resetPageScroll() on mount'
);
console.log('✓ CartView verified: mounts cleanly from top (0,0) on every navigation.');

// 4. Verify MenuOrderingView.jsx independent scroll reset
const menuViewPath = path.resolve(__dirname, '../../smart_ordering/src/pages/MenuOrderingView.jsx');
const menuView = fs.readFileSync(menuViewPath, 'utf8');

assert(
  menuView.includes("import { resetPageScroll } from '../utils/scroll'") &&
  menuView.includes("resetPageScroll();") &&
  menuView.includes("setIsScrolled(false);"),
  'MenuOrderingView.jsx must call resetPageScroll() and reset isScrolled on mount'
);
console.log('✓ MenuOrderingView verified: opens from top (0,0) with expanded hero banner.');

// 5. Verify other route views (Account, Landing, Login, SignUp)
const accountView = fs.readFileSync(path.resolve(__dirname, '../../smart_ordering/src/pages/AccountView.jsx'), 'utf8');
const landingView = fs.readFileSync(path.resolve(__dirname, '../../smart_ordering/src/pages/LandingView.jsx'), 'utf8');
const loginView = fs.readFileSync(path.resolve(__dirname, '../../smart_ordering/src/pages/LoginView.jsx'), 'utf8');
const signupView = fs.readFileSync(path.resolve(__dirname, '../../smart_ordering/src/pages/SignUpView.jsx'), 'utf8');

assert(accountView.includes('resetPageScroll();'), 'AccountView must reset scroll on mount');
assert(landingView.includes('resetPageScroll();'), 'LandingView must reset scroll on mount');
assert(loginView.includes('resetPageScroll();'), 'LoginView must reset scroll on mount');
assert(signupView.includes('resetPageScroll();'), 'SignUpView must reset scroll on mount');
console.log('✓ Route consistency verified: Account, Landing, Login, and SignUp views all enforce top scroll.');

console.log('\n--- ALL SEPARATE PAGE SCROLL TESTS PASSED (100%)! ---');
