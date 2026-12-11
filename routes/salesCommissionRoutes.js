const express = require('express');
const router = express.Router();
const {
  getConfig,
  upsertConfig,
  listGroups,
  createGroup,
  updateGroup,
  updateGroupStatus,
  deleteGroup,
  getStaffCommissionSummary,
  getStaffCommissionDetails,
} = require('../controllers/salesCommissionController');
const { requireAuth } = require('../middleware/requireAuth');
const { requireAdmin } = require('../middleware/requireAdmin');

// Business config & group management (Admin Panel only)
router.get('/config', requireAuth, requireAdmin, getConfig);
router.put('/config', requireAuth, requireAdmin, upsertConfig);

router.get('/groups', requireAuth, requireAdmin, listGroups);
router.post('/groups', requireAuth, requireAdmin, createGroup);
router.put('/groups/:id', requireAuth, requireAdmin, updateGroup);
router.patch('/groups/:id/status', requireAuth, requireAdmin, updateGroupStatus);
router.delete('/groups/:id', requireAuth, requireAdmin, deleteGroup);

// POS Staff Commission reporting (authenticated business users, REST only)
router.get('/staff-summary', requireAuth, getStaffCommissionSummary);
router.get('/staff/:userId/details', requireAuth, getStaffCommissionDetails);

module.exports = router;
