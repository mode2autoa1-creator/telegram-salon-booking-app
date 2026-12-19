# Telegram Salon Booking & Appointment Management

**Telegram Mini App for online booking, staff scheduling and client management, with Google Sheets reporting.**

![Telegram Mini App](https://img.shields.io/badge/Telegram-Mini%20App-26A5E4?logo=telegram&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![Fastify](https://img.shields.io/badge/Fastify-5-000000?logo=fastify&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-4169E1?logo=postgresql&logoColor=white)
![Status](https://img.shields.io/badge/status-implemented%20%26%20tested-success)

![Cover](docs/screenshots/cover.png)

> **Implemented and tested · Demo deployment with synthetic data.** Automated tests cover the booking engine; the live-verified and not-yet-verified parts are listed under [Verification status](#verification-status). All salon names, staff, clients and phone numbers are fictional. No secrets or production data are included in this repository.

---

Double bookings are the one failure a salon feels immediately, so I put that guarantee in the database rather than in application code. Everything else in this project (the Mini App, the bot, the Sheets reporting) is built around keeping a single schedule honest. The price of that choice is a hard dependency on PostgreSQL, which I accepted on purpose.

## At a glance

| | |
|---|---|
| **Business outcome** | One schedule for every booking channel: no double bookings, clients book themselves 24/7 inside Telegram, and the owner sees load, sources and revenue. |
| **Core business rules** | Multi-service bookings with per-service duration and buffer time · slot occupancy enforced by the database · optional deposit holds a slot for a configurable time, then expires automatically · one status state machine shared by bot and Mini App · reminders and a daily staff digest · time-zone-aware for clients and specialists. |
| **Security by design** | Telegram `initData` HMAC verification with freshness window and constant-time comparison · role checks on every request · webhook secret token · single-use, hashed staff invites with 24-hour expiry · audit log for admin actions · GDPR-style client data export and anonymisation. |
| **Quality evidence** | 125 offline tests plus PostgreSQL integration tests with concurrent booking requests · acceptance script for the full booking lifecycle · strict TypeScript. |
| **Start reading here** | [`apps/server/src/booking.ts`](apps/server/src/booking.ts) → [`apps/server/src/availability.ts`](apps/server/src/availability.ts) → [`packages/shared/src/status.ts`](packages/shared/src/status.ts) → [`apps/server/src/initdata.ts`](apps/server/src/initdata.ts) → [`apps/server/migrations/`](apps/server/migrations) |

---

## The problem

Small salons take bookings from Telegram, Instagram, phone calls and walk-ins. The schedule lives in a paper notebook or a chat, double bookings happen, and the owner has no clear view of the week, the staff load or where clients come from.

## The solution

A single-tenant Telegram Mini App with a bot and a staff workspace:

- **Clients** pick one or more services, see real availability per specialist and the total price, and confirm a booking in a few taps inside Telegram.
- **Staff** confirm, reschedule or cancel visits, keep client records and notes, and record bookings from other channels (Instagram, phone, walk-in) so the schedule stays the single source of truth.
- **Owners** manage staff, services and settings, and get one-way reporting in Google Sheets: booking journal, weekly and monthly dashboards, sources and specialists.
- **The bot** sends confirmations, reminders and a daily digest to staff.

## Screenshots

| Self-service booking | Smart scheduling |
|---|---|
| ![](docs/screenshots/02_Self_Service_Booking.png) | ![](docs/screenshots/03_Smart_Scheduling.png) |
| **Client management** | **Staff & services** |
| ![](docs/screenshots/04_Client_Management_and_Booking_History.png) | ![](docs/screenshots/05_Staff_and_Service_Management.png) |
| **Multiple booking channels** | **Google Sheets reporting** |
| ![](docs/screenshots/06_Multiple_Booking_Channels.png) | ![](docs/screenshots/07_Google_Sheets_Reporting.png) |

## Architecture

```mermaid
flowchart LR
    C[Client in Telegram] -->|Mini App, HTTPS| API
    S[Staff / Owner] -->|Mini App + bot buttons| API
    B[Telegram bot · grammY] --> API
    API[Fastify API<br/>roles · booking · lifecycle] -->|Kysely| DB[(PostgreSQL 16)]
    API --> W[Background workers]
    W -->|reminders · digest · expiry| B
    W -->|sync_outbox| L{Ledger sink}
    L --> X[Local XLSX]
    L --> G[Google Sheets]
```

### Decisions and trade-offs

| Decision | Why I chose it |
|---|---|
| **The database guarantees slot occupancy** with an `EXCLUDE USING gist` constraint on `tstzrange(start_at, occupied_end)` | Two clients booking the same slot at the same time get one success and one `409 slot_taken` with fresh alternatives. No race conditions in application code. |
| **Idempotent booking** with a client-generated `idempotency_key` | Network retries return the original receipt instead of creating duplicates. |
| **Role is resolved on every request** from a verified Telegram ID (`initData` HMAC check, freshness check, `timingSafeEqual`) | Clients never see other people's data; foreign records return `404`, not `403`. |
| **One state machine for appointment status** (`packages/shared/src/status.ts`) | Bot buttons and the Mini App use the same transition table, so statuses stay consistent. |
| **Transactional outbox for reporting** | A Google Sheets outage never blocks a booking; rows are re-synced by ID. |
| **Time in UTC, time zones as IANA names, money in minor units** | Correct across DST changes and different client/specialist time zones; prices are always computed on the server. |

## Security & privacy

| Threat or failure | Control in this build |
|---|---|
| Forged or replayed Mini App sessions | `initData` HMAC is verified with `timingSafeEqual`, `auth_date` must be fresh, and future-dated tokens are rejected. |
| Users reading other people's data | Role is resolved from the verified Telegram ID on every request; foreign records return `404`, not `403`, so their existence is not revealed. |
| Spoofed Telegram updates | Webhook mode requires Telegram's secret token header. |
| Hijacked staff invitations | Invite tokens are 256-bit random, stored only as SHA-256 hashes, single-use and expire after 24 hours; every invite action is audited. |
| Personal data obligations | Booking consent is recorded; a client can export their data or have it anonymised; phone numbers can be masked in Google Sheets; logs exclude personal data. |
| Development shortcuts reaching production | Mocked Telegram login works only with explicit dev flags under `NODE_ENV=development`. |
| Concurrent bookings and retries | PostgreSQL exclusion constraint on occupied time ranges, idempotency keys, `SKIP LOCKED` workers and advisory locks. |

## Tech stack

- **Frontend:** React 19, TanStack Query, Vite, i18n via JSON locales (English and Ukrainian)
- **Backend:** Node.js 22, TypeScript, Fastify 5, grammY (Telegram Bot API), Zod, Kysely, Luxon, Pino
- **Data:** PostgreSQL 16 (`btree_gist`), SQL migrations with node-pg-migrate
- **Reporting:** Google Sheets API or local XLSX (ExcelJS)
- **Tooling:** pnpm monorepo, Vitest, Docker Compose

## Repository structure

```
apps/
  miniapp/          React Mini App (client booking + staff/owner workspace)
  server/           Fastify API, Telegram bot, workers, SQL migrations, demo seed
packages/
  shared/           Zod contracts, slot calculation, status transitions
docs/
  screenshots/      Portfolio screenshots (synthetic data)
  ru/               Original engineering docs (Russian): decisions, acceptance, design, payments plan, Sheets
```

## Quality

- Automated test suite with Vitest: offline tests (slots, DST, statuses, auth, XLSX export, localisation) and integration tests on a real PostgreSQL schema, including **concurrent booking requests** through Fastify.
- Acceptance script (`pnpm accept`) covering the full booking lifecycle.
- **125 offline tests** (`pnpm test:offline`, re-run and passing); with the PostgreSQL integration and acceptance suites the author's last full run on 2026-11-30 was **189 of 189**.

## Verification status

| Verified automatically (PostgreSQL, fake Telegram and Google) | Verified live | Not yet verified live | Out of scope by design |
|---|---|---|---|
| Concurrent bookings (one success, the rest `409`) · idempotency · cancel and reschedule windows · deposit holds · manual bookings · reporting failure without losing a booking · `initData` signature · roles · reminders and digest logic · DST · client data export and anonymisation · adding a language by file | Telegram login on desktop · booking · owner workspace · export to Google Sheets with a service account | Reminder and digest delivery in real Telegram · `requestContact` · staff invite by link · webhook mode on a public server · restore from a dump · load testing | Payment provider (manual prepayment by bank details, plan in `docs/ru/PAYMENTS.md`) · several businesses in one install (single-tenant) · web version without Telegram · stable public address (the demo ran through a quick tunnel) |

## Run locally

Requirements: Node 22, pnpm (via Corepack), Docker.

```bash
cp .env.example .env        # local development values only
pnpm install
pnpm db:up                  # PostgreSQL in Docker
pnpm migrate && pnpm seed   # schema + synthetic demo data
pnpm dev                    # API on 127.0.0.1:3000, Mini App on localhost:5173
pnpm test:offline
```

Local development uses a mocked Telegram login (`ALLOW_DEV_AUTH=1`, `VITE_MOCK_TELEGRAM=1`); it is disabled outside `NODE_ENV=development`.

## My role

I designed and built the whole product: requirements and data model, booking engine and scheduling rules, API and roles, Telegram bot and Mini App UI, Google Sheets reporting, tests and documentation.

I built it with Claude Code as my pair programmer. The requirements, business rules, design decisions and testing are mine.

## Can be adapted for

Other appointment-based businesses (clinics, barbershops, tutors, repair services), online prepayment through a payment provider, multi-location setups, CRM integration.

---

*This repository is a portfolio showcase. See [LICENSE](LICENSE).*
