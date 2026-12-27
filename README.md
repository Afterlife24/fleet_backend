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

Live API: https://d19fig1bl2t74s.cloudfront.net/api/v1 (AWS Lambda + API Gateway HTTP API, ap-south-1).
Every push to `main` runs `.github/workflows/deploy.yml`: typecheck, tests, build, database bootstrap and
migrations (RDS), then `serverless deploy`. AWS access uses GitHub OIDC (role `fleet-backend-github-deploy`,
defined in `infra/github-deploy-role.yml`). The Lambda entry point is `src/lambda.ts`; settings are in `serverless.yml`.

AWS account `796197769743`, region `ap-south-1`. Infrastructure stacks (CloudFormation, `infra/`):

| Stack | Template | What it holds |
|---|---|---|
| `fleet-data-prod` | `database.yml` | RDS PostgreSQL 16 (`db.t4g.micro`), passwords in Secrets Manager (`fleet/prod/db-*`) |
| `fleet-auth-prod` | `cognito.yml` | Cognito user pool and web client (the API's OIDC issuer) |
| `fleet-backend-api-prod` | `serverless.yml` | Lambda, HTTP API, uploads bucket |
| `fleet-backend-api-malware-prod` | `malware-protection.yml` | GuardDuty virus scan of every upload (created by the deploy pipeline) |

**Virus scanning.** Every uploaded file is scanned by Amazon GuardDuty Malware Protection for S3, which tags the object
`GuardDutyMalwareScanStatus`. The upload returns at once with the file `Pending`; the next `GET /files/:id` after the tag
exists records the verdict (`Clean`, or `Rejected` when malware is found; a file that could not be scanned is `Failed`).
Only `Clean` files can be attached or downloaded. Measured on a test bucket in `ap-south-1`: files up to 10 MB were
scanned in 1 to 3 seconds and a test virus (EICAR) was rejected in about 2 seconds. AWS publishes no guaranteed scan time,
so the app waits up to 3 minutes before asking the user to try again.

The database accepts connections from any address on port 5432, but only over verified TLS with generated 32-character
passwords (the Lambda has no fixed IP). Narrow `AllowedCidr` in `database.yml`, or move the Lambda into a VPC, to restrict it.

### Sign-up and users

**New companies sign themselves up.** The Cognito user pool allows self-registration (`AllowAdminCreateUserOnly: false`
in `infra/cognito.yml`, deployed with `aws cloudformation deploy --stack-name fleet-auth-prod --template-file infra/cognito.yml`;
the deploy pipeline does not deploy that stack). On the sign-up page a person enters their email and password, the
company profile, and the 6-digit code Cognito emails them. `POST /signup/complete` then creates the company and makes
them its Managing Director. The API only accepts a login whose email Cognito has verified, and one person cannot be in
two companies. Cognito's built-in email sender allows about 50 emails a day, so connect Amazon SES (`EmailConfiguration`
in `cognito.yml`) before many people sign up.

To create a user or company by hand (for example the first admin, or staff for an existing company), with AWS credentials
for the account:

```powershell
$env:AWS_REGION='ap-south-1'; $env:USER_POOL_ID='<UserPoolId of fleet-auth-prod>'
$env:DB_HOST='<DbEndpoint of fleet-data-prod>'; $env:MIGRATOR_SECRET_ARN='<MigratorSecretArn of fleet-data-prod>'
$env:USER_PASSWORD='<10+ chars with upper, lower and a digit>'
npm run user:add -- --email jane@example.com --name "Jane Doe" --company "Example Rentals LLC"
```

Later users of the same company: `npm run user:add -- --email sam@example.com --name "Sam Lee" --role "Sales Manager" --org-code example-rentals-llc`.

### Elastic Beanstalk (alternative)

`npm run package:aws` writes an API-only Elastic Beanstalk ZIP (`dist/`, `Procfile`, `package.json`, `.platform/`).
Set `FRONTEND_DIR` to a built frontend if the API should also serve it.
