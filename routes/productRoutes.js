const express = require('express');
const multer = require('multer');
const path = require('path');
const router = express.Router();
const { attachUser } = require('../middleware/attachUser');
const {
  addProduct,
  bulkAddProducts,
  downloadExcelTemplate,
  validateExcelUpload,
  importExcelProducts,
  exportFailedExcelRows,
  getProducts,
  getProductById,
  getProductByBarcode,
  updateProduct,
  updateStockStatus,
  adjustStock,
  deleteProduct,
  getProductSyncStatus,
  getProductSyncDelta,
  acknowledgeProductSync,
} = require('../controllers/productController');

const excelUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file?.originalname || '').toLowerCase();
    if (ext === '.xlsx' || ext === '.xls') {
      return cb(null, true);
    }
    const err = new Error('Only .xlsx and .xls Excel files are supported.');
    err.statusCode = 400;
    return cb(err);
  },
});

function handleExcelUploadMiddleware(req, res, next) {
  excelUpload.single('file')(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({
        success: false,
        message: 'Excel file exceeds the 25 MB limit.',
      });
    }
    return res.status(err.statusCode || 400).json({
      success: false,
      message: err.message || 'Could not process the uploaded Excel file.',
    });
  });
}

const largeJsonParser = express.json({ limit: '25mb' });

// Attach authenticated user (and business_id) when JWT is provided so
// product_sync_tracking scopes accurately to the caller's business.
router.use(attachUser);

router.post('/', addProduct);
router.post('/bulk', bulkAddProducts);
router.get('/excel/template', downloadExcelTemplate);
router.post('/excel/validate', handleExcelUploadMiddleware, validateExcelUpload);
router.post('/excel/import', largeJsonParser, handleExcelUploadMiddleware, importExcelProducts);
router.post('/excel/errors-export', largeJsonParser, exportFailedExcelRows);
router.get('/', getProducts);

// Terminal-based product synchronization tracking routes (ahead of `/:id`).
router.get('/sync-status', getProductSyncStatus);
router.get('/sync-delta', getProductSyncDelta);
router.post('/sync-ack', acknowledgeProductSync);

// Registered ahead of `/:id` — Express matches in order, and a barcode is all
// digits, so `/barcode/8901234567890` would otherwise be read as id "barcode".
router.get('/barcode/:barcode', getProductByBarcode);
router.get('/:id', getProductById);
router.put('/:id', updateProduct);
// Inline availability toggle from the Inventory list.
router.patch('/:id/stock-status', updateStockStatus);
// Fast stock adjustment endpoint
router.patch('/:id/adjust-stock', adjustStock);
router.delete('/:id', deleteProduct);

module.exports = router;
