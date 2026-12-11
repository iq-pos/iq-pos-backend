/**
 * A minimal Cloud Firestore client built on the REST API.
 *
 * The admin SDK would need a service-account key file that this project does
 * not ship; the REST API needs only the Firebase project id and web API key the
 * IQ Admin app is already built with, so the two apps stay configured from one
 * place. Node 18+ has global `fetch`, so there is no dependency to install.
 *
 * Only the handful of operations the licensing flow needs are implemented:
 * get one document, create with a chosen id, patch some fields, and run a
 * single-field equality query.
 */
const { firebaseConfig } = require('../config/firebaseConfig');

const BASE = 'https://firestore.googleapis.com/v1';

/** `projects/{p}/databases/{d}/documents` — the parent every path hangs off. */
function documentsRoot() {
  const { projectId, databaseId } = firebaseConfig;
  return `projects/${projectId}/databases/${databaseId}/documents`;
}

function urlFor(pathSuffix, params = {}) {
  const url = new URL(`${BASE}/${documentsRoot()}${pathSuffix}`);
  url.searchParams.set('key', firebaseConfig.apiKey);
  for (const [key, value] of Object.entries(params)) {
    if (Array.isArray(value)) {
      for (const item of value) url.searchParams.append(key, item);
    } else if (value !== undefined && value !== null) {
      url.searchParams.set(key, value);
    }
  }
  return url.toString();
}

// ── Value encoding ────────────────────────────────────
// Firestore's REST shape wraps every scalar in a one-key object naming its
// type, so plain JS objects have to be translated in both directions.

/** Marks a value so [encodeValue] writes it as a Firestore timestamp. */
class ServerDate {
  constructor(date = new Date()) {
    this.date = date;
  }
}

function encodeValue(value) {
  if (value === null || value === undefined) return { nullValue: null };
  if (value instanceof ServerDate) {
    return { timestampValue: value.date.toISOString() };
  }
  if (value instanceof Date) return { timestampValue: value.toISOString() };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') {
    return Number.isInteger(value)
      ? { integerValue: String(value) }
      : { doubleValue: value };
  }
  if (typeof value === 'string') return { stringValue: value };
  if (Array.isArray(value)) {
    return { arrayValue: { values: value.map(encodeValue) } };
  }
  if (typeof value === 'object') return { mapValue: { fields: encodeFields(value) } };
  return { stringValue: String(value) };
}

function encodeFields(data) {
  const fields = {};
  for (const [key, value] of Object.entries(data)) {
    fields[key] = encodeValue(value);
  }
  return fields;
}

function decodeValue(value) {
  if (!value || typeof value !== 'object') return null;
  if ('nullValue' in value) return null;
  if ('stringValue' in value) return value.stringValue;
  if ('booleanValue' in value) return value.booleanValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return value.doubleValue;
  if ('timestampValue' in value) return value.timestampValue;
  if ('arrayValue' in value) {
    return (value.arrayValue.values || []).map(decodeValue);
  }
  if ('mapValue' in value) return decodeFields(value.mapValue.fields);
  return null;
}

function decodeFields(fields) {
  const data = {};
  for (const [key, value] of Object.entries(fields || {})) {
    data[key] = decodeValue(value);
  }
  return data;
}

/** Turns a REST document into `{ id, ...fields }`. */
function toRecord(doc) {
  if (!doc || !doc.name) return null;
  const id = doc.name.split('/').pop();
  return { id, ...decodeFields(doc.fields) };
}

// ── Transport ─────────────────────────────────────────

/** Raised for any non-2xx answer from Firestore, carrying the HTTP status. */
class FirestoreError extends Error {
  constructor(message, status, detail) {
    super(message);
    this.name = 'FirestoreError';
    this.status = status;
    this.detail = detail;
  }
}

async function request(method, url, body) {
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      // Firestore is a hard dependency of registration, but it must never hang
      // a POS terminal: 15s then fail loudly.
      signal: AbortSignal.timeout(15000),
    });
  } catch (error) {
    throw new FirestoreError(
      `Could not reach Firestore: ${error.message}`,
      503,
      error
    );
  }

  const text = await response.text();
  const payload = text ? JSON.parse(text) : {};

  if (!response.ok) {
    const detail = payload.error || {};
    throw new FirestoreError(
      detail.message || `Firestore request failed (${response.status})`,
      response.status,
      detail
    );
  }

  return payload;
}

// ── Operations ────────────────────────────────────────

/** The document at `collection/docId`, or null when it does not exist. */
async function getDocument(collection, docId) {
  try {
    const doc = await request('GET', urlFor(`/${collection}/${docId}`));
    return toRecord(doc);
  } catch (error) {
    if (error instanceof FirestoreError && error.status === 404) return null;
    throw error;
  }
}

/**
 * Creates `collection/docId` with `data`.
 *
 * Fails with 409 when the id is already taken, which is what makes the
 * customer-id generator safe against two registrations racing for the same id.
 */
async function createDocument(collection, docId, data) {
  const doc = await request(
    'POST',
    urlFor(`/${collection}`, { documentId: docId }),
    { fields: encodeFields(data) }
  );
  return toRecord(doc);
}

/**
 * Updates only the keys present in `data`, leaving the rest of the document
 * alone. Without the update mask a PATCH would delete every field not sent.
 */
async function updateDocument(collection, docId, data) {
  const doc = await request(
    'PATCH',
    urlFor(`/${collection}/${docId}`, {
      'updateMask.fieldPaths': Object.keys(data),
    }),
    { fields: encodeFields(data) }
  );
  return toRecord(doc);
}

/** Every record in `collection` whose `field` equals `value`. */
async function queryByField(collection, field, value, limit = 10) {
  const rows = await request('POST', urlFor(':runQuery'), {
    structuredQuery: {
      from: [{ collectionId: collection }],
      where: {
        fieldFilter: {
          field: { fieldPath: field },
          op: 'EQUAL',
          value: encodeValue(value),
        },
      },
      limit,
    },
  });

  // runQuery streams one entry per match and a single entry with no `document`
  // when nothing matched.
  return rows
    .filter((row) => row.document)
    .map((row) => toRecord(row.document));
}

/** The first match of [queryByField], or null. */
async function findOneByField(collection, field, value) {
  const [first] = await queryByField(collection, field, value, 1);
  return first || null;
}

module.exports = {
  ServerDate,
  FirestoreError,
  getDocument,
  createDocument,
  updateDocument,
  queryByField,
  findOneByField,
};
