# Environment variables for the new features

Set these in the Vercel project for the **Backend** (and the ones marked
*frontend* in the **skipthegames** project). Nothing breaks if an optional one
is missing; the "required" ones are needed for the feature to work.

| Variable | Where | Needed for |
|---|---|---|
| `GOOGLE_CLIENT_ID` | Backend, **required** | Google login. Same value the frontend uses. Without it login returns an error (on purpose). |
| `CRON_SECRET` | Backend, **required** | The daily cleanup job. Without it the job refuses to run. Vercel sends it automatically as a Bearer token. |
| `JWT_SECRET` | Backend | Already set. Change it to log everyone out. |
| `REQUIRE_ID_VERIFICATION` | Backend, optional | `false` turns the "verify your ID before posting" rule off. Default: on. |
| `STORAGE_POOL` | Backend, optional | JSON list of free S3-compatible storage providers (see `utils/storagePool.js`). Turns on multi-provider storage and oldest-first deletion. Run `node scripts/syncStorageUsage.js` once after setting it. |
| `STORAGE_SECRET_KEY` | Backend, **recommended** | Any long random text. Encrypts the Cloudflare R2 keys that are added in the admin **Storage** page (they are saved in the database). If unset, `JWT_SECRET` is used instead, but then changing `JWT_SECRET` makes the saved keys unreadable and they must be entered again. Set this once and never change it. |
| `R2_QUOTA_BYTES` | Backend, optional | Size of your R2 plan in bytes, for the percentage on the admin **Storage** page. Default 10 GB (the free plan). Not used when `STORAGE_POOL` is set (each provider has its own `quotaBytes`). |
| `SIGHTENGINE_USER`, `SIGHTENGINE_SECRET` | Backend, optional | Adult-image detection (free plan, 2,000 checks/month). Without them adult images are not detected. |
| `IMAGE_MODERATION_REQUIRED` | Backend, optional | `true` refuses all uploads when the image checker is missing or down. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM` | Backend, optional | Sending email (Trustpilot link). |
| `TRUSTPILOT_REVIEW_URL` | Backend, optional | The review link emailed by the admin "Send link" button. |
| `R2_PRIVATE_BUCKET` | Backend, **needed for ID photos** | Name of a second R2 bucket with **no public access** (no r2.dev URL, no custom domain). ID photos go there and only an admin can open them, with a 10-minute signed link. Uses the same `R2_*` keys. Without it ID photos fall back to the public bucket (a warning is logged). |
| `SITE_URL` | Backend, optional | Used in password-reset emails. Default `https://parag.live`. |
| `NEXT_PUBLIC_API_URL` | frontend, optional | Backend address, if it ever changes. |

Password reset and the Trustpilot email both need the `SMTP_*` variables.

## Deploy order for the login fix
1. Add `GOOGLE_CLIENT_ID` to the Backend project.
2. Deploy the **frontend** (skipthegames).
3. Deploy the **Backend**.

Doing it the other way round stops everyone logging in until both are live.

## One-off clean-up script
`node scripts/removeAdultDatingData.js --before=<ISO date>` is a dry run.
Add `--execute --backup-dir=<folder>` to delete. See the header of the script.
