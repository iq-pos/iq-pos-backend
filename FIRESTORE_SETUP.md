# Firestore setup for POS licensing

The POS backend and the IQ Admin console meet in one Firestore collection,
`pos_customers`, in the **iq-vision** project. The backend reaches it over the
Firestore REST API using the project id and web API key already used by the
admin app — there is no service-account key file and no extra npm package.

## 1. Configuration

`.env` in `pos_backend`:

```
FIREBASE_PROJECT_ID=iq-vision
FIREBASE_API_KEY=AIzaSyCKks71niB_rF5-ntSc2SDlhyQnmpfJJt4
FIREBASE_DATABASE_ID=(default)
FIREBASE_CUSTOMERS_COLLECTION=pos_customers
```

These are the values from `IQ-Admin/lib/firebase_options.dart` and
`IQ-Admin/android/app/google-services.json`. Both apps must point at the same
project or the console will never see what the POS writes.

The POS **frontend** needs no Firebase configuration at all: it talks only to
this Node server, which is the single client of Firestore.

## 2. Security rules

The backend calls Firestore with an API key and no signed-in user, so its
requests arrive with `request.auth == null`. The default rules deny everything,
which will make every registration fail with `REGISTRY_UNAVAILABLE`.

In the Firebase console → Firestore Database → Rules:

```
rules_version = '2';

service cloud.firestore {
  match /databases/{database}/documents {

    // IQ Admin console accounts.
    match /users/{userId} {
      allow read, write: if true;
    }

    // POS customer registrations and license renewals.
    // Written by the POS backend, read and approved by the IQ Admin app.
    match /pos_customers/{customerId} {
      allow read, write: if true;
    }

    match /{document=**} {
      allow read, write: if false;
    }
  }
}
```

`if true` matches how the `users` collection is already used by the admin app.
It is open access — anyone with the project id can read the collection. If you
want that closed later, the change is to put the backend behind a service
account (`firebase-admin` + a key file) and require Firebase Auth in the admin
app; `services/firestoreService.js` is the only file that would need swapping.

Note that `passwordHash` in each document is a bcrypt hash, never a password.

## 3. Document shape

Document id **is** the customer id, so an approval always writes back to a known
path.

```
pos_customers/C4821
  customerId         "C4821"
  businessName       "ABC Restaurant"
  ownerName          "John"
  username           "abcrestaurant"
  email              "abc@gmail.com"
  phone              "9999999999"
  industry           "Food & Beverage"
  passwordHash       "$2a$10$..."      bcrypt, set at registration
  status             "Pending" | "Accepted" | "Rejected"
  expirationDate     "2027-12-31" | null
  renewalRequested   false
  renewalStatus      "None" | "Pending" | "Approved" | "Rejected"
  renewalRequestedAt timestamp | null
  provisioned        false             true once the MySQL account exists
  businessId         "482"             assigned at provisioning
  createdAt          timestamp
  updatedAt          timestamp
```

## 4. When Firestore is actually contacted

Three moments per customer, and no others:

| Moment | Direction |
| --- | --- |
| Registration | POS backend writes a `Pending` document |
| First login after approval | POS backend reads it once, then creates the MySQL user |
| Renewal request / approval pickup | POS backend writes `renewalStatus: Pending`, reads it back once after the admin approves |

Every other login is MySQL-only, including logins with the wrong password.

## 5. MySQL columns

Added automatically at startup by `config/ensureSchema.js` →
`ensureLicenseSchema()`:

| Column | Type |
| --- | --- |
| `users.customer_id` | `VARCHAR(20) NULL`, indexed |
| `users.owner_name` | `VARCHAR(150) NULL` |
| `users.expiration_date` | `DATE NULL` |
| `users.renewal_status` | `ENUM('None','Pending','Approved','Rejected')` |

The license belongs to the business's **Admin** row. Every login resolves that
row and judges its `expiration_date`, so an expired license locks out staff too.
