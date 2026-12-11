const express = require('express');
const router = express.Router();
const {
  getPrinterGroups,
  getPrinterGroupById,
  addPrinterGroup,
  updatePrinterGroup,
  deletePrinterGroup,
} = require('../controllers/printerGroupController');

router.get('/', getPrinterGroups);
router.get('/:id', getPrinterGroupById);
router.post('/', addPrinterGroup);
router.put('/:id', updatePrinterGroup);
router.delete('/:id', deletePrinterGroup);

module.exports = router;
