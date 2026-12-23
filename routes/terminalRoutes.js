const express = require('express');
const router = express.Router();
const {
  getTerminals,
  addTerminal,
  updateTerminal,
  updateTerminalStatus,
  updateTerminalPrintReceipt,
  deleteTerminal,
  checkDevice,
  pairDevice,
} = require('../controllers/terminalController');
const { requireAuth } = require('../middleware/requireAuth');
const { requireAdmin } = require('../middleware/requireAdmin');

// Every terminal route needs a signed-in user; the controllers read the
// business scope off req.user rather than the request body.
router.use(requireAuth);

// Readable by any signed-in user — the POS and Mobile POS both need this list
// to render their terminal selection screen.
router.get('/', getTerminals);

// Device pairing & approval validation (accessible to any signed-in POS user).
router.post('/check-device', checkDevice);
router.post('/pair-device', pairDevice);

// Managing terminals is an owner-level action.
router.post('/', requireAdmin, addTerminal);
router.put('/:id', requireAdmin, updateTerminal);
router.patch('/:id/status', requireAdmin, updateTerminalStatus);
router.patch('/:id/print-receipt', updateTerminalPrintReceipt);
router.delete('/:id', requireAdmin, deleteTerminal);

module.exports = router;
