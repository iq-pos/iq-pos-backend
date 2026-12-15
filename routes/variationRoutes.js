const express = require('express');
const router = express.Router();
const {
  getVariationAttributes,
  createVariationAttribute,
  updateVariationAttribute,
  deleteVariationAttribute,
  createVariationOption,
  updateVariationOption,
  deleteVariationOption,
  getProductVariations,
  saveProductVariations,
  generateVariationCodes,
  adjustVariationStock,
  updateVariationStockStatus,
} = require('../controllers/variationController');

// Static paths must precede parameterized /:variationId routes
router.get('/attributes', getVariationAttributes);
router.post('/attributes', createVariationAttribute);
router.put('/attributes/:id', updateVariationAttribute);
router.delete('/attributes/:id', deleteVariationAttribute);

router.post('/attributes/:id/options', createVariationOption);
router.put('/options/:optionId', updateVariationOption);
router.delete('/options/:optionId', deleteVariationOption);

router.get('/products/:productId', getProductVariations);
router.put('/products/:productId', saveProductVariations);

router.post('/generate-codes', generateVariationCodes);
router.patch('/:variationId/adjust-stock', adjustVariationStock);
router.patch('/:variationId/stock-status', updateVariationStockStatus);

module.exports = router;
