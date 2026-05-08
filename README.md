# AI PR Reviewer Bot

This repo now runs as a GitHub App webhook service instead of a per-repo GitHub Action. You deploy it once, install the GitHub App on the organization, and it reviews internal pull requests across all selected repositories.

## What It Does
- Receives `pull_request` webhooks from a GitHub App
- Reviews internal PRs on `opened`, `synchronize`, and `reopened`
- Uses Anthropic Claude to generate advisory review findings
- Posts inline review comments on changed lines only
- Adds or updates one summary comment per PR
- Skips fork PRs, generated files, lockfiles, and oversized PRs

## Runtime
- Node.js 20+
- Express webhook server
- GitHub App installation authentication
- Claude Sonnet 4 by default

## Required Environment Variables
- `GITHUB_APP_ID`
- `GITHUB_PRIVATE_KEY`
- `GITHUB_WEBHOOK_SECRET`
- `ANTHROPIC_API_KEY`

On Cloud Run, the recommended setup is:
- `GITHUB_APP_ID` as a normal environment variable
- `GITHUB_PRIVATE_KEY` from Secret Manager
- `GITHUB_WEBHOOK_SECRET` from Secret Manager
- `ANTHROPIC_API_KEY` from Secret Manager

## Optional Environment Variables
- `PORT`
	- Default: `8080`
- `MAX_PR_CHANGED_LINES`
	- Default: `1200`
- `ANTHROPIC_MODEL`
	- Default: `claude-sonnet-4-20250514`

## Local Run
1. Install dependencies.

```bash
npm install
```

2. Export the required environment variables.

```bash
export GITHUB_APP_ID="123456"
export GITHUB_PRIVATE_KEY="-----BEGIN RSA PRIVATE KEY-----\n...\n-----END RSA PRIVATE KEY-----"
export GITHUB_WEBHOOK_SECRET="replace-me"
export ANTHROPIC_API_KEY="replace-me"
```

3. Start the webhook server.

```bash
npm start
```

4. Health check locally.

```bash
curl http://localhost:8080/healthz
```

## Webhook Endpoint
- `POST /webhook`
- `GET /healthz`

## Cloud Run Deployment
1. Authenticate with GCP.

```bash
gcloud auth login
gcloud config set project YOUR_GCP_PROJECT_ID
```

2. Create the required secrets in Secret Manager.

```bash
gcloud secrets create github-app-private-key --replication-policy=automatic
gcloud secrets versions add github-app-private-key --data-file=/path/to/your-private-key.pem

printf '%s' 'YOUR_GITHUB_WEBHOOK_SECRET' | gcloud secrets create github-webhook-secret --data-file=- --replication-policy=automatic
printf '%s' 'YOUR_ANTHROPIC_API_KEY' | gcloud secrets create anthropic-api-key --data-file=- --replication-policy=automatic
```

If the webhook secret or Anthropic secret already exists, add a new version instead:

```bash
printf '%s' 'YOUR_GITHUB_WEBHOOK_SECRET' | gcloud secrets versions add github-webhook-secret --data-file=-
printf '%s' 'YOUR_ANTHROPIC_API_KEY' | gcloud secrets versions add anthropic-api-key --data-file=-
```

3. Deploy from source.

```bash
gcloud run deploy ai-pr-reviewer \
	--source . \
	--region us-central1 \
	--allow-unauthenticated \
	--set-env-vars GITHUB_APP_ID=YOUR_APP_ID,MAX_PR_CHANGED_LINES=1200 \
	--set-secrets GITHUB_PRIVATE_KEY=github-app-private-key:latest,GITHUB_WEBHOOK_SECRET=github-webhook-secret:latest,ANTHROPIC_API_KEY=anthropic-api-key:latest
```

4. Copy the generated service URL. Your webhook URL is:

```text
https://YOUR-CLOUD-RUN-URL/webhook
```

5. Optional: map a custom domain like `dev-prreview.hikeapp.com` to the Cloud Run service, then use:

```text
https://dev-prreview.hikeapp.com/webhook
```

## One-Command Deploy With Cloud Build
1. Make sure these secrets already exist in Secret Manager:
- `github-app-private-key`
- `github-webhook-secret`
- `anthropic-api-key`

2. Run this from the repo root:

```bash
gcloud builds submit \
	--config cloudbuild.yaml \
	--substitutions=_SERVICE_NAME=ai-pr-reviewer,_REGION=us-central1,_GITHUB_APP_ID=YOUR_APP_ID,_MAX_PR_CHANGED_LINES=1200,_GITHUB_PRIVATE_KEY_SECRET=github-app-private-key,_GITHUB_WEBHOOK_SECRET_SECRET=github-webhook-secret,_ANTHROPIC_API_KEY_SECRET=anthropic-api-key
```

3. After the build finishes, Cloud Build deploys the latest source directly to Cloud Run.

4. Get the deployed URL:

```bash
gcloud run services describe ai-pr-reviewer \
	--region us-central1 \
	--format='value(status.url)'
```

5. Your webhook URL is that output plus `/webhook`.

## GitHub App Setup
1. Create a GitHub App.
2. Set the webhook URL to your Cloud Run `/webhook` endpoint.
3. Set the webhook secret to match `GITHUB_WEBHOOK_SECRET`.
4. Repository permissions:
	 - Pull requests: Read and write
	 - Contents: Read-only
	 - Metadata: Read-only
	 - Issues: Read and write
5. Subscribe to the `Pull request` event.
6. Generate a private key and store it as `GITHUB_PRIVATE_KEY`.
7. Install the app on the target organization repositories.

## Behavior Notes
- Findings are validated against changed lines before posting.
- Reviews are batched per file to reduce malformed model output.
- Large PRs are skipped using `MAX_PR_CHANGED_LINES`.
- Inline comments are capped to reduce noise.
- One summary comment is reused instead of posting duplicates.

## Architecture Notes
- The review engine lives in `scripts/review.js`.
- The webhook server entrypoint is `server.js`.
- The webhook handler verifies the GitHub signature before processing.

## Recommended Production Follow-Ups
- Keep all sensitive runtime values in Secret Manager.
- Add Cloud Logging metrics and alerting for webhook failures.
- Add a queue if you expect long-running reviews or high PR volume.
