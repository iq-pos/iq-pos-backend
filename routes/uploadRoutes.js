const express = require('express');
const router = express.Router();
const { upload, handleUpload, handleUploadError } = require('../controllers/uploadController');

// handleUploadError sits after the multer middleware so a rejected file
// (wrong type, too large) answers with JSON instead of an HTML error page.
router.post('/', upload.single('image'), handleUploadError, handleUpload);

module.exports = router;
