/**
 * Validation middleware for auth routes.
 */

const REGISTER_FIELDS = [
  'company_name',
  // The person the license is issued to. Shown on the admin console's approval
  // card, so it is required rather than inferred from the company name.
  'owner_name',
  'username',
  'email',
  'phone',
  'password',
  'confirm_password',
  'industry',
];

const LOGIN_FIELDS = ['email_or_username', 'password'];

/**
 * Validates that all required fields are present and non-empty.
 * Returns 400 with a descriptive message on failure.
 */
function requireFields(fields) {
  return (req, res, next) => {
    const missing = fields.filter(
      (f) => req.body[f] === undefined || String(req.body[f]).trim() === ''
    );

    if (missing.length > 0) {
      return res.status(400).json({
        success: false,
        message: `Missing required fields: ${missing.join(', ')}`,
      });
    }

    next();
  };
}

module.exports = {
  requireFields,
  validateRegister: requireFields(REGISTER_FIELDS),
  validateLogin: requireFields(LOGIN_FIELDS),
};
