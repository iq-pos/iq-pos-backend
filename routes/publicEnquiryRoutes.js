const express = require('express');
const { rateLimit } = require('express-rate-limit');
const { createEnquiry } = require('../controllers/enquiryController');

/**
 * POST /api/public/enquiries — the iqpos.in contact form.
 *
 * This is a small Express app rather than a router because index.js must mount
 * it before the global cors() and express.json(). Those reflect every origin
 * and accept 50 MB bodies; this endpoint is public, so it brings its own rules.
 */

const SITE_ORIGINS = ['https://iqpos.in', 'https://www.iqpos.in'];
const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/;
const BODY_LIMIT = '16kb';
const WINDOW_MS = 15 * 60 * 1000;

// ENQUIRY_PREVIEW_ORIGINS: comma-separated exact origins, e.g. a Vercel preview.
const previewOrigins = String(process.env.ENQUIRY_PREVIEW_ORIGINS || '')
  .split(',')
  .map((origin) => origin.trim().replace(/\/+$/, ''))
  .filter(Boolean);
const allowedOrigins = new Set([...SITE_ORIGINS, ...previewOrigins]);

function isAllowedOrigin(origin) {
  return allowedOrigins.has(origin) || LOCAL_ORIGIN.test(origin);
}

const app = express();
app.disable('x-powered-by');
// nginx runs on the same machine, so only its X-Forwarded-For is trusted.
app.set('trust proxy', 'loopback');

app.use((req, res, next) => {
  const { origin } = req.headers;
  res.vary('Origin');
  res.setHeader('Cache-Control', 'no-store');

  if (origin && !isAllowedOrigin(origin)) {
    // Reply here. Falling through would reach the global CORS rule, which
    // allows every origin.
    return res.status(403).json({ success: false, message: 'Origin not allowed.' });
  }
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Expose-Headers', 'Retry-After');
  }
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', 'POST');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Max-Age', '600');
    return res.status(204).end();
  }
  if (req.path !== '/') {
    return res.status(404).json({ success: false, message: 'Route not found.' });
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    return res.status(405).json({ success: false, message: 'Method not allowed.' });
  }
  return next();
});

app.post(
  '/',
  rateLimit({
    windowMs: WINDOW_MS,
    limit: parseInt(process.env.ENQUIRY_RATE_LIMIT_MAX, 10) || 10,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: {
      success: false,
      message: 'Too many enquiries from this connection. Please try again in 15 minutes.',
    },
  }),
  express.json({ limit: BODY_LIMIT }),
  createEnquiry
);

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ success: false, message: 'The enquiry is too long.' });
  }
  if (err.status >= 400 && err.status < 500) {
    return res.status(err.status).json({ success: false, message: 'The request could not be read.' });
  }
  console.error('Public enquiry error:', err.message);
  return res.status(500).json({ success: false, message: 'Internal server error.' });
});

module.exports = app;
