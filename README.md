# IQ POS backend

Express 5 and MySQL API for IQ POS. It also serves the Admin Panel (`/portal`) and the Super Admin portal (`/superadmin`).

## Run locally

```powershell
npm ci
Copy-Item .env.example .env
npm run dev
```

Fill in `.env` before starting. The server creates missing tables and updates existing ones at startup, so point it only at a database you are happy to change.

## Website enquiries

The form on iqpos.in posts to this API. Super admins manage the results at `/superadmin/enquiries`.

| Endpoint | Access |
|---|---|
| `POST /api/public/enquiries` | Public: listed origins only, 16 KB limit, rate limit, honeypot |
| `GET /api/superadmin/enquiries` | Super admin: `page`, `limit`, `search`, `status`, `from`, `to` |
| `GET /api/superadmin/enquiries/export` | Super admin: CSV with the same filters |
| `GET /api/superadmin/enquiries/:id` | Super admin |
| `PATCH /api/superadmin/enquiries/:id` | Super admin: `status`, `notes` |

`from` and `to` are Indian calendar days (`YYYY-MM-DD`).

### Migration

The change only adds one table, `enquiries`. The server creates it at the next start. To create it yourself first, run `migrations/create_enquiries.sql`.

### Tests

```powershell
npm run test:enquiries
```

The tests create a temporary database and drop it afterwards. They run only when `DB_HOST` is this machine, and `DB_USER` needs permission to create databases.

## Deploy

1. On the server, add `SUPERADMIN_REGISTRATION_KEY` to `.env`, and check that `JWT_SECRET` is set. The server does not start without `JWT_SECRET`.
2. Check that the nginx site for admin.iqpos.in sends the visitor's address. Without it, all visitors share one rate limit.

   ```nginx
   proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
   ```

3. Merge to `main`, then run the "Deploy IQ Restaurant POS Backend" workflow in GitHub Actions.
4. Open `/superadmin/enquiries` and check that the page loads.

Deploy the backend before the website, so the form has somewhere to send enquiries.

## Security

Keep secrets in `.env` only, never in the code.
