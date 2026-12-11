const express = require('express');
const router = express.Router();
const {
  getLatestRelease,
  downloadReleaseAsset,
} = require('../controllers/appUpdateController');

// Public startup update endpoints — invoked before login/business selection.
// Private GitHub repository credentials live strictly in server environment variables.
router.get('/latest', getLatestRelease);
router.get('/download/:assetId', downloadReleaseAsset);
router.get('/download', downloadReleaseAsset);

module.exports = router;
