# Atlas PMS — API

Backend for the **Orbit360** portfolio management system. It handles clients, the transaction ledger, holdings, pricing, corporate actions, performance (XIRR), reports, research feeds, broker sync and subscriptions, for an **Indian book (INR)** and a **US book (USD)**.

The web app lives in [DS-Advisory-PMS](https://github.com/devshah120/DS-Advisory-PMS).

## Tech stack

- **NestJS 10** with TypeScript; scheduled jobs use `@nestjs/schedule`
- **MongoDB** through **Prisma 5** (`prisma/schema.prisma`)
- **JWT auth** with passport; two-factor sign-in (TOTP) via `otplib` in `users/security.service.ts`
- **Market data:** Yahoo Finance (prices and caps), AMFI (mutual fund NAVs), NSE and BSE (bhavcopy, filings), OpenFIGI (CUSIP and ISIN lookup), FMP (events and corporate actions)
- **Documents:** jsPDF for PDFs and `xlsx` for workbooks; pdf.js and a Python extractor for contract notes and CAS statements
- **Other services:** Gemini for review-pack commentary (optional), Nodemailer for OTP email, Zerodha Kite for broker sync

## Getting started

Prerequisites: **Node 20**, a MongoDB database, and optionally Python 3 (needed only to parse mutual fund CAS PDFs).

```bash
npm install                 # also runs `prisma generate`
cp .env.example .env        # then fill it in (see below)
npx prisma db push          # create collections and indexes in YOUR database
npm run create:super-admin  # first login (reads SUPER_ADMIN_* from .env)
npm run dev                 # http://localhost:5000/api, with watch mode
```

> ⚠️ **Never develop against the production database.** If `DATABASE_URL` points at the shared Atlas cluster (`atlas_pms`), every UI action and every script writes to production, and the free Atlas tier keeps no backups. Use a local MongoDB, or a scratch database on the cluster (change the database name in the URL), and drop it afterwards.

### Environment

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | MongoDB connection string, including the database name |
| `PORT` | Defaults to `5000`. The Docker image exposes `3001`, so set `PORT` to match |
| `NODE_ENV`, `CORS_ORIGIN` | Runtime mode; the frontend origin(s) allowed to call the API |
| `JWT_SECRET`, `JWT_EXPIRATION` | Access-token signing |
| `SETTINGS_ENCRYPTION_KEY` | Encrypts stored settings secrets. Falls back to `JWT_SECRET` if unset, but set it explicitly in production |
| `SUPER_ADMIN_EMAIL`, `SUPER_ADMIN_PASSWORD`, `SUPER_ADMIN_FIRST_NAME`, `SUPER_ADMIN_LAST_NAME` | Used by `npm run create:super-admin`. An existing user's password changes only if `SUPER_ADMIN_PASSWORD` is set |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM_NAME`, `SMTP_FROM_EMAIL` | Forgot-password OTP email. The code reads `SMTP_PASS`, not the `SMTP_PASSWORD` in `.env.example` |
| `FMP_API_KEY`, `OPENFIGI_API_KEY` | Events, corporate actions, identifier resolution |
| `SEC_USER_AGENT` | Turns on the SEC EDGAR name lookup for CUSIPs OpenFIGI does not know. SEC refuses requests without a contact, so give a firm name and an email, e.g. `Firm Name ops@firm.com`. Unset: the lookup is off |
| `COMMENTARY_PROVIDER` (`gemini` \| `fallback` \| `disabled`), `COMMENTARY_ENABLED`, `GEMINI_API_KEY`, `GEMINI_MODEL` | Review-pack AI commentary. Defaults to a deterministic template that needs no key |
| `MF_PYTHON`, `MF_EXTRACTOR` | Python interpreter and extractor for mutual fund statements (`python/mf_extract.py`) |
| `KITE_API_BASE` | Zerodha Kite endpoint override |
| `SBI_FX_CSV_URL` | SBI TT rates source for Schedule FA |
| `PDF_FONT_DIR` | Where the server-side PDFs load Perpetua from |
| `AUTH_BYPASS` | `true` skips login with a stand-in identity that owns no clients. Development only; never set it in production |

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Start with watch mode |
| `npm run build` / `node dist/main` | Production build and run |
| `npm test` | Jest unit tests (`src/**/*.spec.ts`) |
| `npm run create:super-admin` | Seed the first Super Admin |
| `npm run zerodha:status` | Check connected Zerodha accounts |
| `npm run process:due-actions` | Book due corporate actions now (the scheduler normally does this hourly) |
| `npm run reconcile:ledger` | Compare stored holdings with a replay of the ledger |
| `npm run backfill:*`, `repair:*`, `seed:*` | One-off data maintenance. **Read a script before you run it; they write to whatever `DATABASE_URL` points at** |

## Modules (`src/`)

| Module | Responsibility |
|---|---|
| `auth`, `users`, `subscription` | Login, sessions, TOTP, roles, Super Admin impersonation, manager seats and Razorpay |
| `clients`, `families` | Mandates, cash, fee schedules; households merged into one view |
| `transactions`, `holdings`, `imports` | The ledger, positions derived from it (`ledger-replay.ts`), bulk and contract-note import |
| `market`, `historical-price` | Quotes, market caps, daily closes, security-master price overrides |
| `services` | Security master, sector classifier, OpenFIGI resolver |
| `corporate-actions`, `events` | Splits, bonuses, dividends, demergers: detection, gates, auto-booking, audit log |
| `portfolio-reconstruction`, `analytics` | As-of-date holdings, daily snapshots, XIRR and period performance, benchmarks |
| `reports`, `review-pack` | Fee and tax reports; the quarterly Client Review Pack with commentary |
| `reconciliation`, `broker` | Demat-file reconciliation; Zerodha Kite sync |
| `dashboard`, `research`, `watchlist`, `news`, `market-scanner` | Desk and research features |
| `common` | Prisma service, ownership scope (`ownership-scope.ts`), market scope, security master vocabulary |

## Scheduled jobs

| Job | When |
|---|---|
| Corporate-action sweep | Hourly |
| Portfolio snapshots | 21:30 on weekdays and 22:00 daily (server time) |
| Zerodha trade pull | 16:10 and 20:30 IST |
| Market scanner | India 19:00, 21:00 and 23:00 IST; US 16:30 and 18:30 ET on weekdays |
| News refresh | 03:30, 09:30, 13:30 and 21:30 on weekdays |
| Fee close | 02:00 daily |
| Security master and sector classifier | Sundays 02:00 and 02:30 |

## Rules that are easy to break

- **The ledger is the source of truth.** A holding summarises its transactions. Correct the transaction and recompute; never patch a `Holding` row directly.
- **Every query must be scoped to its owner.** A Portfolio Manager sees only their own clients, so filter every query (including firm-wide corporate-action views) through `clientWhere` / `assertCanAccessClient` in `common/ownership-scope.ts`.
- **Returns are money-weighted (XIRR)**, never `(close − open) / open`. A household's return is one XIRR over the combined cash flows, not an average of its members.
- **Every client opens on the 30 June 2026 close.** History before that rolls into one synthetic opening buy.
- **Ratio direction:** corporate-action ratios are stored as old:new, and a `SPLIT` row's quantity is the change in share count, not the ratio.
- **Yahoo closes are split-adjusted.** Value a ledger quantity at the raw close (`rawClose`).
- **Prisma `@@unique` / `@@index` do nothing on MongoDB until you run `npx prisma db push`.** Duplicate rows already in the collection can block that push.
- **Deploy before adding new enum values.** Writing a new enum value to the database before the new build is deployed makes the old build's queries crash on that row.

## Deployment

Every push to `main` runs `.github/workflows/deploy.yml`: the tests and a build on GitHub, then, only if they pass, the deploy on the server over SSH. A pull request runs the checks without deploying. If the install, the build or the restart fails, the previous version is put back and the run shows red.

- **Repository secrets:** `SERVER_HOST`, `SERVER_USER`, `SERVER_SSH_KEY` and `SERVER_PORT`. All four are required.
- **Going back:** open an earlier green run under Actions and choose "Re-run all jobs". It deploys that run's commit.
- **Not automatic:** database indexes. When a change adds one, run its `scripts/create-*-indexes.ts` on the server.
- **Both repositories changed?** Push the API first and wait for its run to finish, then push the frontend.

`Dockerfile` builds a Node 20 Alpine image with a Python virtualenv for the CAS extractor (`casparser`, `pdfplumber`), runs `npm run build`, and starts `node dist/main`. Provide the environment variables above, and keep `PORT` consistent with the exposed port.
