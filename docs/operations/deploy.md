# Deploying: Supabase, Render and Vercel

The three web apps are static sites on Vercel. The API and the worker run on Render from the Docker image in `apps/api/Dockerfile`, because the API keeps live connections open, runs timers and listens to the database, which Vercel functions cannot do. The database, logins and photos are a Supabase project in Mumbai.

Each Vercel site forwards `/v1/…` to the API (`vercel.json` in each app), so browsers only ever talk to the site's own address. Cookies stay first-party and no cross-site setup is needed.

```text
guest phone ─┐
till, waiter ─┼─► Vercel (pos, guest, admin) ──/v1──► Render: restaurant-pos-api ──► Supabase, Mumbai
Super Admin ─┘                                       Render: restaurant-pos-worker ─┘
```

## 1. Supabase

1. At supabase.com create a project in **South Asia (Mumbai)**. Keep the database password.
2. Under Project Settings, API, note the **Project URL** and the **publishable key**.
3. Under Connect, note two addresses:
   - the **session pooler** (port 5432), used for migrations and live updates;
   - the **transaction pooler** (port 6543), used for requests.

   Render cannot reach the direct address, which is IPv6 only.
4. Under Storage, S3, create an access key, and note the endpoint and region. Create a public bucket named `dishes` that allows only `image/webp`.
5. On your computer, with the session pooler address, choose one strong password for the three app roles:

   ```powershell
   $env:MIGRATION_DATABASE_URL = 'postgresql://postgres.<ref>:<db password>@aws-0-ap-south-1.pooler.supabase.com:5432/postgres'
   $env:APP_ROLE_PASSWORD = '<a new long random password>'
   node database/migrate.ts
   ```

6. Create yourself as Super Admin with `npm run admin:create`, as in the README. Use the project's secret key and URL.

## 2. GitHub

Render deploys from a Git repository. Create a **private** repository and push `main` to it. `.env` is ignored, so no secret goes with it.

## 3. Render

1. In Render, choose New, Blueprint, and pick the repository. `render.yaml` creates `restaurant-pos-api` (web) and `restaurant-pos-worker`, both in Singapore, which is the closest region to Mumbai.
2. Fill in the `restaurant-pos` environment group:

| Name | Value |
|---|---|
| `WEB_ORIGINS` | `https://<pos>.vercel.app,https://<admin>.vercel.app,https://<guest>.vercel.app` |
| `GUEST_URL` | `https://<guest>.vercel.app`. It is printed in every QR code, so a custom domain is better before the first codes are printed |
| `DATABASE_URL` | Transaction pooler, user `app_api.<ref>`, the `APP_ROLE_PASSWORD` |
| `PLATFORM_DATABASE_URL` | Transaction pooler, user `app_platform.<ref>` |
| `WORKER_DATABASE_URL` | Session pooler, user `app_worker.<ref>` |
| `LISTEN_DATABASE_URL` | **Session** pooler, user `app_api.<ref>`. Live updates need it; the transaction pooler drops them |
| `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` | From step 1.2 |
| `IMAGE_S3_URL` | The S3 endpoint with the bucket on the end: `https://<ref>.supabase.co/storage/v1/s3/dishes` |
| `IMAGE_S3_REGION`, `IMAGE_S3_KEY_ID`, `IMAGE_S3_SECRET` | From step 1.4 |
| `IMAGE_PUBLIC_URL` | `https://<ref>.supabase.co/storage/v1/object/public/dishes` |
| `PIN_PEPPER` | 48 random characters. **Never change it**: every PIN depends on it |
| `PAYMENT_SECRETS_KEY` | 32 random bytes in base64. Keep a copy offline |

To make random values in PowerShell: `[Convert]::ToBase64String((1..32 | % { Get-Random -Max 256 }))`.

3. When the API is live, `https://restaurant-pos-api.onrender.com/health` answers `{"status":"ok"}`. If Render gave the service another address, change it in the three `vercel.json` files.

## 4. Vercel

Create three projects from the same repository, with these root directories:

| Project | Root directory |
|---|---|
| POS | `apps/pos` |
| Guest menu | `apps/guest` |
| Super Admin | `apps/admin` |

Everything else comes from each `vercel.json`. Then put the three addresses into `WEB_ORIGINS` and `GUEST_URL` on Render; it redeploys by itself.

From the command line instead: `npx vercel login`, then `npx vercel --prod` in each app folder.

## 5. Check

1. Open the POS site, sign up a test restaurant, and read the email code. Supabase sends it; its built-in mailer is limited to a few emails an hour, so add your own SMTP under Authentication before real sign-ups.
2. Add the sample menu and tables from Setup, open a table, and send an order.
3. Open a QR code from Settings, QR ordering, on a phone using mobile data.
4. Sign in to the Super Admin site.

## Known limits of this setup

- Render's Singapore region is about 30–40 ms from Mumbai each way. Requests make several database calls, so pages are slower than they would be on a server in Mumbai. Moving the API to AWS Mumbai later needs only another Docker host.
- Live updates pass through Vercel's proxy. If it cuts long connections, screens reconnect by themselves and reload what they show. Watch for this in the first week.
- The `starter` plans cost about $7 a month each. The free plan sleeps after 15 minutes, which a restaurant cannot accept.
