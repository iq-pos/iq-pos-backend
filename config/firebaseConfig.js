/**
 * Firebase project the licensing flow talks to.
 *
 * These are the same values the IQ Admin Flutter app is built with
 * (IQ-Admin/lib/firebase_options.dart and android/app/google-services.json) —
 * both sides have to be pointed at one project or the admin console would never
 * see the registrations this server writes.
 *
 * The API key here is a Firebase *web* key, not a secret: it identifies the
 * project, and Firestore security rules — not the key — decide what may be read
 * or written. See FIRESTORE_SETUP.md for the rules this server needs.
 */
require('dotenv').config();

const firebaseConfig = {
  projectId: process.env.FIREBASE_PROJECT_ID || 'iq-vision',
  apiKey: process.env.FIREBASE_API_KEY || 'AIzaSyCKks71niB_rF5-ntSc2SDlhyQnmpfJJt4',
  databaseId: process.env.FIREBASE_DATABASE_ID || '(default)',
};

/**
 * The one collection this server touches.
 *
 * Deliberately not `users` — that collection belongs to the IQ Admin app's own
 * console accounts, and mixing POS customers into it would let an admin sign in
 * as a restaurant.
 */
const CUSTOMERS_COLLECTION =
  process.env.FIREBASE_CUSTOMERS_COLLECTION || 'pos_customers';

module.exports = { firebaseConfig, CUSTOMERS_COLLECTION };
