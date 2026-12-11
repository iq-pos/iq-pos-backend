/**
 * The customer registry held in Firestore.
 *
 * Firestore is the shared surface between this server and the IQ Admin console,
 * and it is used for exactly two conversations: a new registration waiting to be
 * approved, and a renewal waiting to be approved. Everything else — day-to-day
 * login, orders, staff — lives in MySQL and never touches this file.
 *
 * `customerId` is the identity that survives both: it is minted once at
 * registration, written into Firestore and MySQL, and never changes, so an
 * approval landing months later still refers to the right restaurant.
 */
const db = require('../config/db');
const { CUSTOMERS_COLLECTION } = require('../config/firebaseConfig');
const firestore = require('./firestoreService');
const { toDateString } = require('../utils/license');

const STATUS = {
  pending: 'Pending',
  accepted: 'Accepted',
  rejected: 'Rejected',
};

const RENEWAL = {
  none: 'None',
  pending: 'Pending',
  approved: 'Approved',
  rejected: 'Rejected',
};

// ── Customer id ───────────────────────────────────────

/**
 * Mints an unused `C####` id.
 *
 * Checked against both stores: Firestore holds ids that were never approved and
 * so never reached MySQL, MySQL holds ids from before this collection existed.
 * The real guarantee is the create itself — [createRegistration] writes at a
 * chosen document id, which Firestore rejects if it is taken — so this loop only
 * has to make collisions rare, not impossible.
 */
async function generateCustomerId() {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const candidate = `C${Math.floor(1000 + Math.random() * 9000)}`;

    const [rows] = await db.execute(
      'SELECT id FROM users WHERE customer_id = ? LIMIT 1',
      [candidate]
    );
    if (rows.length > 0) continue;

    const existing = await firestore.getDocument(
      CUSTOMERS_COLLECTION,
      candidate
    );
    if (!existing) return candidate;
  }

  throw new Error('Could not allocate a unique customer ID.');
}

// ── Registration (Phase 1) ────────────────────────────

/**
 * Writes a pending registration.
 *
 * The document id *is* the customer id, so the admin console's approval writes
 * back to a known path and no lookup is needed to find it again.
 *
 * `passwordHash` is the bcrypt hash of the password the customer chose. It has
 * to be carried here because the MySQL account is not created until an admin
 * approves, which may be days later and will not have the customer present to
 * re-enter it. It is a hash, never the password itself, and the admin console
 * does not display it.
 */
async function createRegistration({
  customerId,
  businessName,
  ownerName,
  username,
  email,
  phone,
  industry,
  passwordHash,
}) {
  const now = new firestore.ServerDate();

  return firestore.createDocument(CUSTOMERS_COLLECTION, customerId, {
    customerId,
    businessName,
    ownerName,
    username,
    email,
    phone,
    industry,
    passwordHash,
    status: STATUS.pending,
    expirationDate: null,
    renewalRequested: false,
    renewalStatus: RENEWAL.none,
    renewalRequestedAt: null,
    provisioned: false,
    createdAt: now,
    updatedAt: now,
  });
}

/** The registration document for `customerId`, or null. */
async function getByCustomerId(customerId) {
  if (!customerId) return null;
  return firestore.getDocument(CUSTOMERS_COLLECTION, customerId);
}

/**
 * Finds a registration by whatever the customer typed into the login box.
 *
 * Tried in the order a person is most likely to mean: the customer id (which is
 * also the document id, so it costs a direct read), then email, then username.
 */
async function findByIdentifier(identifier) {
  const value = String(identifier || '').trim();
  if (!value) return null;

  if (/^C\d+$/i.test(value)) {
    const direct = await firestore.getDocument(
      CUSTOMERS_COLLECTION,
      value.toUpperCase()
    );
    if (direct) return direct;
  }

  const byEmail = await firestore.findOneByField(
    CUSTOMERS_COLLECTION,
    'email',
    value.toLowerCase()
  );
  if (byEmail) return byEmail;

  return firestore.findOneByField(CUSTOMERS_COLLECTION, 'username', value);
}

/**
 * True when `email`, `username` or `phone` is already spoken for by a pending
 * or accepted registration.
 *
 * Registration writes nothing to MySQL, so without this a customer could
 * register the same email ten times over while waiting for approval, and the
 * admin console would show ten identical cards.
 */
async function findConflict({ email, username, phone }) {
  const checks = [
    ['email', String(email || '').toLowerCase()],
    ['username', String(username || '').trim()],
    ['phone', String(phone || '').trim()],
  ];

  for (const [field, value] of checks) {
    if (!value) continue;
    const matches = await firestore.queryByField(
      CUSTOMERS_COLLECTION,
      field,
      value,
      5
    );
    const live = matches.find((row) => row.status !== STATUS.rejected);
    if (live) return { field, record: live };
  }

  return null;
}

/**
 * Marks a registration as having been turned into a MySQL account.
 *
 * Only bookkeeping — the login path decides by looking in MySQL, not by reading
 * this flag — but it lets the admin console tell an approval that has been
 * collected from one that is still waiting for the customer's first sign-in.
 */
async function markProvisioned(customerId, businessId) {
  return firestore.updateDocument(CUSTOMERS_COLLECTION, customerId, {
    provisioned: true,
    businessId: String(businessId),
    provisionedAt: new firestore.ServerDate(),
    updatedAt: new firestore.ServerDate(),
  });
}

// ── Renewal (Phase 6) ─────────────────────────────────

/**
 * Records a renewal request against an existing customer.
 *
 * Accounts created before licensing existed have no Firestore document at all,
 * so one is written here rather than failing — otherwise those customers could
 * never renew.
 */
async function requestRenewal({
  customerId,
  businessName,
  ownerName,
  email,
  phone,
  currentExpiration,
}) {
  const now = new firestore.ServerDate();
  const existing = await getByCustomerId(customerId);

  const renewalFields = {
    renewalRequested: true,
    renewalStatus: RENEWAL.pending,
    renewalRequestedAt: now,
    updatedAt: now,
  };

  if (existing) {
    return firestore.updateDocument(
      CUSTOMERS_COLLECTION,
      customerId,
      renewalFields
    );
  }

  return firestore.createDocument(CUSTOMERS_COLLECTION, customerId, {
    customerId,
    businessName: businessName || '',
    ownerName: ownerName || '',
    username: '',
    email: email || '',
    phone: phone || '',
    industry: '',
    status: STATUS.accepted,
    expirationDate: toDateString(currentExpiration),
    provisioned: true,
    createdAt: now,
    ...renewalFields,
  });
}

/**
 * Clears a renewal once its new date has been copied into MySQL, so the next
 * expiry starts from a clean `None` rather than a stale `Approved`.
 */
async function clearRenewal(customerId) {
  return firestore.updateDocument(CUSTOMERS_COLLECTION, customerId, {
    renewalRequested: false,
    renewalStatus: RENEWAL.none,
    renewalSyncedAt: new firestore.ServerDate(),
    updatedAt: new firestore.ServerDate(),
  });
}

module.exports = {
  STATUS,
  RENEWAL,
  generateCustomerId,
  createRegistration,
  getByCustomerId,
  findByIdentifier,
  findConflict,
  markProvisioned,
  requestRenewal,
  clearRenewal,
};
