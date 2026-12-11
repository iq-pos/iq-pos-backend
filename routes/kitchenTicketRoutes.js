const express = require('express');
const router  = express.Router();
const { attachUser } = require('../middleware/attachUser');
const {
  getKitchenTickets,
  markTicketReady,
  closeTicket,
} = require('../controllers/kitchenTicketController');

// Token is optional — kitchen displays may not have a user session,
// but when a token is present attachUser enriches req.user.
router.use(attachUser);

// GET  /api/kitchen-tickets          — list non-Closed tickets
// POST /api/kitchen-tickets/:id/ready — KitchenIn → Ready
// POST /api/kitchen-tickets/:id/close — any → Closed
router.get('/',           getKitchenTickets);
router.post('/:id/ready', markTicketReady);
router.post('/:id/close', closeTicket);

module.exports = router;
