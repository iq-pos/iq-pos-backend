/**
 * Role gate for the Terminal Management Portal.
 *
 * Sits behind requireAuth, so `req.user.role` came out of a verified token and
 * cannot be set by the caller. Managing terminals and users is an owner-level
 * action — a Staff account that logs into the POS must not reach these routes
 * even though its token is perfectly valid.
 */

function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'Admin') {
    return res.status(403).json({
      success: false,
      message: 'Administrator access is required for this action.',
    });
  }

  return next();
}

module.exports = { requireAdmin };
