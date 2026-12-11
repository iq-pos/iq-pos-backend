const fs = require('fs');
const path = require('path');
const assert = require('assert');

console.log('--- Verifying Fixed Bottom Buttons (View Cart & Place Order) ---');

// 1. Verify CSS styles in smart_ordering/src/App.css
const appCssPath = path.resolve(__dirname, '../../smart_ordering/src/App.css');
const appCss = fs.readFileSync(appCssPath, 'utf8');

assert(
  appCss.includes('.floating-cart-wrapper,\n.fixed-cart-action-wrapper') ||
  appCss.includes('.floating-cart-wrapper,\r\n.fixed-cart-action-wrapper'),
  'App.css must have unified .floating-cart-wrapper and .fixed-cart-action-wrapper rules'
);

assert(
  appCss.includes('position: fixed;') &&
  appCss.includes('bottom: 72px;') &&
  appCss.includes('z-index: 950;'),
  'Fixed bottom button wrappers must have position: fixed, bottom: 72px, and z-index: 950'
);

assert(
  appCss.includes('.fixed-cart-action-btn'),
  'App.css must include .fixed-cart-action-btn styling'
);

assert(
  appCss.includes('max-width: 500px;'),
  'Buttons must be constrained to max-width: 500px to match bottom navigation'
);

console.log('✓ CSS verified: .floating-cart-wrapper & .fixed-cart-action-wrapper configured with position: fixed, bottom: 72px, max-width: 500px.');

// 2. Verify MenuOrderingView.jsx using React Portal to document.body
const menuOrderingViewPath = path.resolve(__dirname, '../../smart_ordering/src/pages/MenuOrderingView.jsx');
const menuView = fs.readFileSync(menuOrderingViewPath, 'utf8');

assert(
  menuView.includes("createPortal(") && menuView.includes("document.body"),
  'MenuOrderingView.jsx must use createPortal to mount floating-cart-wrapper directly to document.body'
);

assert(
  menuView.includes('className="floating-cart-wrapper"') &&
  menuView.includes('className="floating-cart-btn animate-floating-bar"'),
  'MenuOrderingView.jsx must render floating-cart-wrapper with animate-floating-bar'
);

assert(
  menuView.includes("paddingBottom: cartCount > 0 ? '70px' : '0px'"),
  'MenuOrderingView.jsx must provide extra bottom padding when cart items exist'
);

console.log('✓ MenuOrderingView verified: View Cart button is portaled to document.body and stays fixed above menu items.');

// 3. Verify CartView.jsx using React Portal to document.body
const cartViewPath = path.resolve(__dirname, '../../smart_ordering/src/pages/CartView.jsx');
const cartView = fs.readFileSync(cartViewPath, 'utf8');

assert(
  cartView.includes("createPortal(") && cartView.includes("document.body"),
  'CartView.jsx must use createPortal to mount fixed-cart-action-wrapper directly to document.body'
);

assert(
  cartView.includes('className="fixed-cart-action-wrapper"') &&
  cartView.includes('className="fixed-cart-action-btn animate-floating-bar"'),
  'CartView.jsx must use fixed-cart-action-btn animate-floating-bar'
);

assert(
  cartView.includes('padding: cart.length > 0 && !isLoadingConfig && !configError ? \'0 16px 140px\' : \'0 16px 60px\''),
  'CartView.jsx must provide 140px bottom padding when action button is displayed'
);

console.log('✓ CartView verified: Place Order CTA is portaled to document.body with clearance.');

// 4. Verify index.css transform clearing
const indexCssPath = path.resolve(__dirname, '../../smart_ordering/src/index.css');
const indexCss = fs.readFileSync(indexCssPath, 'utf8');

assert(
  indexCss.includes('transform: none;'),
  'index.css must clear transform on fadeIn end to eliminate containing block traps'
);

console.log('✓ Animation verified: transform is cleared after fade-in animation.');

console.log('\n--- ALL VERIFICATIONS PASSED SUCCESSFULLY! ---');
