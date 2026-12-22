const express = require('express');
const router = express.Router();
const { renderMapPicker, renderRouteViewer } = require('../controllers/mapsEmbedController');

router.get('/picker', renderMapPicker);
router.get('/route-viewer', renderRouteViewer);

module.exports = router;
