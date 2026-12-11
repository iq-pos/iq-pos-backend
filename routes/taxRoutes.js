const express = require('express');
const router = express.Router();
const {
  getTaxesAndGroups,
  createTax,
  updateTax,
  deleteTax,
  getTaxGroups,
  createTaxGroup,
  updateTaxGroup,
  deleteTaxGroup,
  setActiveTaxGroup,
} = require('../controllers/taxController');

// Business Active Tax Group route (must stay above /:id)
router.put('/active-group', setActiveTaxGroup);

// Tax Groups routes (must stay above /:id)
router.get('/groups', getTaxGroups);
router.post('/groups', createTaxGroup);
router.put('/groups/:id', updateTaxGroup);
router.delete('/groups/:id', deleteTaxGroup);

// Individual Taxes routes
router.get('/', getTaxesAndGroups);
router.post('/', createTax);
router.put('/:id', updateTax);
router.delete('/:id', deleteTax);

module.exports = router;
