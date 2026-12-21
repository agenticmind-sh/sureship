# Rules for this project

Not confirmed yet: a person reads the sections below and runs `sureship rules confirm` in a terminal.

Every Sureship stage reads this file. The six house-rule sections below say how this project
is built. A person confirms them with `sureship rules confirm`; editing any of them makes
them unconfirmed again, and new work (the idea stage) waits until they are confirmed.

## Stack

- A made-up field-service product, written as an example of a larger filled-in rule file:
  repair companies book visits, send technicians, and bill customers for the work.
- Python 3.12 and Django 5 for the API in `server/`; Celery 5 with Redis for background jobs.
- PostgreSQL 16; one database for every company, with a `company` foreign key on every
  company-owned table.
- TypeScript 5 for both clients: a React 19 dashboard for office staff in `dashboard/`, and an
  Expo (React Native) app for technicians in `mobile/`, released to the app stores.
- Texts to customers go through an SMS provider; card payments through a processor's hosted
  payment page, so the product never sees a card number.
- Runs on: containers on a managed cloud, deployed by the `deploy` GitHub workflow after a
  merge to `main`, once `sureship verify-deploy` passes. The mobile app ships through the
  stores, so old versions stay in use for weeks.
- CI: GitHub Actions runs `pytest`, `ruff check`, `python manage.py makemigrations --check`,
  `npm test` in `dashboard/` and `mobile/`, and `npm run schema:diff`, which fails when the
  API schema in `shared/schema/` loses a field, on every pull request.
- Track: Program (several teams; big changes are planned as programs with phases).

## Naming

- Django apps are plural nouns (`visits`, `invoices`, `messages`); models are singular (`Visit`,
  `InvoiceLine`).
- API routes are under `/api/v1/` and use kebab-case plurals (`/api/v1/visit-notes/`).
- React components are PascalCase files (`VisitCard.tsx`); hooks start with `use`.
- Celery tasks are verbs ending in `_task` (`send_reminder_task`).
- Branches are the ones Sureship makes: `sureship/<name>` for a fix or a build, and
  `sureship/<name>/<phase>` for a phase of a program.

## Folders

- `server/<app>/`: one Django app per area (`companies`, `visits`, `invoices`, `messages`).
  `server/core/` holds shared code and never imports from an app.
- `server/api/v1/`: serializers and views for the public API. A new version goes in `v2/`
  beside it.
- `dashboard/src/` and `mobile/src/`: each has `screens/`, `components/` and `api/`. Both
  read the API only through their `api/` folder.
- `shared/schema/`: the OpenAPI schema made from the server, which both clients generate
  their types from.

## Migrations

- Django migrations in each app's `migrations/` folder, made with
  `python manage.py makemigrations <app>`.
- A migration that has shipped is never edited; a fix is a new migration.
- A column is removed in two releases: first stop using it, then drop it in a later release,
  because the old containers keep running during a deploy.
- A data migration that touches every company's rows runs as a Celery job in batches, not
  inside the migration.

## Brand

- Colours: #0E7490, #F97316, #111827, #F3F4F6, #FFFFFF
- Logo files: dashboard/public/logo.svg, mobile/assets/icon.png
- Fonts: Source Sans 3 for text, IBM Plex Mono for job and invoice numbers

## Off-limits

- Never commit `.env` files, keys, or customer names, addresses, phone numbers or photos,
  even in test fixtures; use the made-up fixtures in `server/core/fixtures/`.
- Never edit a shipped migration, and never run one against production by hand.
- Never change anything under `server/invoices/` or `server/companies/permissions.py`
  without a person's sign-off (see below).
- Never commit to `main` directly, and never weaken or delete a test or a CI step to make a
  change pass.

## Rules

Sureship's reviewer reads these on every pull request, after its generic checks (tests,
security, whether the change does what it says). They are the rules that are true for this
codebase and that a newcomer would get wrong.

### Companies and data

- **Every query on a company-owned model goes through `Model.objects.for_company(company)`.**
  Why: all companies share one database, so a plain `.objects.filter()` can return another
  company's customers. See: `server/core/managers.py` and its tests.
- **A technician sees only the visits assigned to them.** Why: technicians are often
  contractors who work for several companies. See: `VisitPermission` in
  `server/companies/permissions.py`.
- **Customer phone numbers and addresses never go into logs, error reports or analytics.**
  Why: those tools are kept longer and read by more people than the customer records. See:
  `server/core/logging.py`, which masks them.

### Time

- **Visit times are stored in UTC, with the time zone of the customer's site.** Why: the
  office, the technician and the customer can be in different zones, and the visit window
  the customer was promised is in the site's zone. See: `server/visits/timing.py`.
- **Reminder texts are scheduled from the site's time zone, never the server's.** Why: a
  reminder computed in the server's zone reaches customers at night. See:
  `server/messages/schedule.py`.

### Money

- **Amounts are integers in minor units, with their currency.** Why: a float rounds, and the
  error reaches invoices and the company's accounts. See: `server/invoices/amounts.py`.
- **An issued invoice is never changed; a correction is a credit note.** Why: companies send
  invoices to their own accountants, and a changed invoice no longer matches what they sent.
  See: `server/invoices/models.py` and the credit note tests.

### Background jobs

- **Every Celery task can run twice without doing the work twice.** Why: a task can run
  again, after a retry, or when Redis hands a reminder scheduled for later to a second worker
  once it has waited past the visibility timeout, and a text then reaches the customer twice. See: the `once_per` key in
  `server/messages/tasks.py`.
- **A task takes ids, not model objects.** Why: the object is out of date by the time the
  task runs. See: `server/core/tasks.py`.

### Mobile app and API

- **An API change works for the two mobile versions before the latest.** Why: technicians
  update the app late, and a visit they can't close in the field costs the company a day.
  See: the version checks in `server/api/v1/compat.py`.
- **A new field in a request is optional, and no field is removed from a `v1` response.**
  Why: an old app version doesn't send the new field, and fails to read a response that lacks
  a field it expects. See: `shared/schema/` and `npm run schema:diff`.
- **Customer photos are uploaded to private storage and shown through links that expire.**
  Why: the photos show the inside of people's homes. See: `server/visits/photos.py`.

### Process

- **In a program, a phase that changes the API and the app ships the API change first, in
  its own phase.** Why: the app can only use a field once the server that sends it is live.
  See: `/sureship:program`.
- **A change to what a screen shows comes with a before and an after screenshot.** Why: the
  reviewer can't see the screen from the diff. See: `/sureship:polish`.

## Paths that need a person's sign-off

The `risk.humanSignoff` list in .sureship/config.json names them. Changes there merge
only after a person approves the pull request on its latest commit.

- `server/*/migrations/**`: a migration runs once on every company's data and can't be taken
  back.
- `server/invoices/**`: invoices and credit notes are money that companies report.
- `server/companies/permissions.py` and `server/core/managers.py`: who can see which
  company's data.
- `server/api/v1/compat.py`: what the technicians' installed app versions can still do.

```json
{
  "risk": {
    "humanSignoff": [
      "server/*/migrations/**",
      "server/invoices/**",
      "server/companies/permissions.py",
      "server/core/managers.py",
      "server/api/v1/compat.py"
    ]
  }
}
```
