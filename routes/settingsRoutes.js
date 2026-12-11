const express = require('express');
const router = express.Router();
const { getSettings, updateSetting, syncSettings, getTaxSettings } = require('../controllers/settingsController');

router.get('/', getSettings);
router.get('/tax', getTaxSettings);
router.get('/sync', syncSettings);
router.post('/', updateSetting);

module.exports = router;
