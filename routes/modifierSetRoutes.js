const express = require('express');
const router = express.Router();
const {
  getModifierSets,
  getModifierSetById,
  createModifierSet,
  updateModifierSet,
  deleteModifierSet,
} = require('../controllers/modifierController');

router.get('/', getModifierSets);
router.get('/:id', getModifierSetById);
router.post('/', createModifierSet);
router.put('/:id', updateModifierSet);
router.delete('/:id', deleteModifierSet);

module.exports = router;
