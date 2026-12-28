const multer = require('multer');
const path = require('path');
const fs = require('fs');

// Ensure uploads directory exists
const uploadDir = path.join(__dirname, '../uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

// Multer Storage Configuration
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, uploadDir);
  },
  filename: function (req, file, cb) {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    const ext = path.extname(file.originalname) || '.png';
    cb(null, 'product-' + uniqueSuffix + ext);
  },
});

// Only real image types are accepted — the field takes files straight from a
// user's device, so the extension alone is not trusted.
const ALLOWED_MIME = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

const MAX_IMAGE_SIZE = 1 * 1024 * 1024; // 1MB limit

const upload = multer({
  storage: storage,
  limits: { fileSize: MAX_IMAGE_SIZE }, // 1MB limit
  fileFilter: function (req, file, cb) {
    if (ALLOWED_MIME.includes(file.mimetype)) return cb(null, true);
    cb(new Error('UNSUPPORTED_FILE_TYPE'));
  },
});

function handleUpload(req, res) {
  if (!req.file) {
    return res.status(400).json({
      success: false,
      message: 'No image file uploaded.',
    });
  }

  const host = req.get('host') || 'localhost:5000';
  const protocol = req.protocol || 'http';
  // Relative path is what lives on disk; the absolute URL is what clients
  // store and render. Both are returned so either can be persisted.
  const path = `/uploads/${req.file.filename}`;

  return res.status(200).json({
    success: true,
    message: 'Image uploaded successfully.',
    imageUrl: `${protocol}://${host}${path}`,
    path,
    filename: req.file.filename,
    size: req.file.size,
  });
}

/// Turns multer's rejections into the JSON shape the client already handles.
function handleUploadError(err, req, res, next) {
  if (!err) return next();

  if (err.message === 'UNSUPPORTED_FILE_TYPE') {
    return res.status(400).json({
      success: false,
      message: 'Only PNG, JPG, WEBP and GIF images are supported.',
    });
  }

  if (err.code === 'LIMIT_FILE_SIZE') {
    return res.status(400).json({
      success: false,
      message: 'Image must be 1 MB or smaller. Please pick a smaller file.',
    });
  }

  console.error('upload error:', err);
  return res.status(500).json({
    success: false,
    message: 'Image upload failed.',
  });
}

module.exports = {
  upload,
  handleUpload,
  handleUploadError,
};
