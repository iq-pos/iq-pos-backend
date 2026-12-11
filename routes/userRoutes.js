const express = require('express');
const router = express.Router();
const {
  getUsers,
  addUser,
  updateUser,
  updateUserStatus,
  deleteUser,
} = require('../controllers/userController');
const { requireAuth } = require('../middleware/requireAuth');
const { requireAdmin } = require('../middleware/requireAdmin');

// Managing POS accounts is owner-only from end to end, including the listing —
// a Staff account has no reason to enumerate its colleagues.
router.use(requireAuth, requireAdmin);

router.get('/', getUsers);
router.post('/', addUser);
router.put('/:id', updateUser);
router.patch('/:id/status', updateUserStatus);
router.delete('/:id', deleteUser);

module.exports = router;
