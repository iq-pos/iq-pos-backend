/**
 * Required-field validation for the account routes.
 *
 * Presence only — format rules (email, phone, password policy) and uniqueness
 * live in the controller, where the current user's own record is in scope.
 */

const { requireFields } = require('./validateAuth');
const { EDITABLE_FIELDS } = require('../controllers/accountController');

const PASSWORD_FIELDS = ['current_password', 'new_password', 'confirm_password'];

module.exports = {
  validateAccountUpdate: requireFields(EDITABLE_FIELDS),
  validatePasswordChange: requireFields(PASSWORD_FIELDS),
};
