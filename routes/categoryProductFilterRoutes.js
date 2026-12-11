const express = require('express');
const router = express.Router();
const { getProductsByCategory } = require('../controllers/categoryProductFilterController');

// GET /api/category-products?category_id=...&page=...&limit=...
router.get('/', getProductsByCategory);

// GET /api/category-products/:categoryId?page=...&limit=...
router.get('/:categoryId', getProductsByCategory);

module.exports = router;
