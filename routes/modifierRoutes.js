const express = require('express');
const router = express.Router();
const {
  getModifiers,
  getModifierById,
  createModifier,
  updateModifier,
  deleteModifier,
  getSyncBundle,
} = require('../controllers/modifierController');

// Static paths must precede /:id
router.get('/sync-bundle', getSyncBundle);

router.get('/', getModifiers);
router.get('/:id', getModifierById);
router.post('/', createModifier);
router.put('/:id', updateModifier);
router.delete('/:id', deleteModifier);

module.exports = router;
