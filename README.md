# Fleet backend

Express + PostgreSQL API for the fleet rental app (`/api/v1`). Frontend: https://github.com/Afterlife24/fleet_frontend

## Run locally

```bash
cp .env.example .env        # fill in the database URLs and dev auth settings
npm install --legacy-peer-deps
npm run db:setup:local      # once: roles and databases (needs PG_SUPERUSER_URL)
npm run db:migrate
npm run db:seed:demo        # optional: XYZ Rentals demo data and logins
npm run dev                 # http://127.0.0.1:3000
```

Demo login after the seed: `abc@xyzrentals.test` / `Xyz@12345` (development only).

## Checks

`npm run typecheck`, `npm test`, `npm run test:integration` (uses the `fleet_test` database), `npm run build`.

Two unit tests compare the API with the frontend's API calls; they run only when the frontend repo is checked out
next to this one as `../frontend`, and are skipped otherwise.

## Deploy

`npm run package:aws` writes an API-only Elastic Beanstalk ZIP (`dist/`, `Procfile`, `package.json`, `.platform/`).
Set `FRONTEND_DIR` to a built frontend if the API should also serve it.
