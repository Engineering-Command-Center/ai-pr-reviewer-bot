# AI PR Reviewer Bot

## Workflow Architecture

The following diagram and steps describe how the AI PR Reviewer Bot operates from the moment a pull request is opened to when review comments are posted:

1. **Pull Request Event**: A developer opens, updates, or reopens a PR in any repository where the GitHub App is installed.
2. **GitHub Webhook**: GitHub sends a `pull_request` event webhook to the Cloud Run service endpoint (`/webhook`).
3. **Signature Verification**: The service verifies the webhook signature using the shared secret to ensure authenticity.
4. **App Authentication**: The service authenticates as the GitHub App installation for the target repository using the private key and App ID.
5. **PR Data Fetch**: The service fetches PR metadata and changed files using the GitHub API.
6. **File Filtering**: Non-reviewable files (e.g., lockfiles, build outputs, large PRs) are skipped.
7. **AI Review**: For each reviewable file, the service sends the diff/patch to the Gemini model (or other configured AI provider) for analysis.
8. **Findings Validation**: The AI’s findings are validated to ensure comments only target changed lines in the PR.
9. **Comment Posting**: The service posts inline review comments and a summary comment directly on the PR using the GitHub API.
10. **Retries & Error Handling**: Transient errors (e.g., API failures, malformed AI output) are retried or skipped with logging.

### Sequence Diagram

```mermaid
sequenceDiagram
	participant Dev as Developer
	participant GitHub as GitHub
	participant CloudRun as Cloud Run Service
	participant Gemini as Gemini AI

	Dev->>GitHub: Open/Update PR
	GitHub->>CloudRun: Send pull_request webhook
	CloudRun->>CloudRun: Verify signature
	CloudRun->>GitHub: Authenticate as App, fetch PR data
	CloudRun->>CloudRun: Filter files
	loop For each reviewable file
		CloudRun->>Gemini: Send file diff for review
		Gemini-->>CloudRun: Return findings
		CloudRun->>CloudRun: Validate findings
	end
	CloudRun->>GitHub: Post inline comments & summary
	CloudRun-->>Dev: PR updated with AI review
```

AI PR Reviewer Bot is a GitHub App webhook service that reviews pull requests with Google Gemini and posts advisory review comments directly on the PR.

You deploy it once, install the GitHub App on one or more repositories in your organization, and it starts reviewing internal pull requests without adding workflow files to every repo.

## What This Tool Does

When a pull request is opened, updated, or reopened, the service:

1. Receives the GitHub `pull_request` webhook.
2. Verifies the webhook signature.
3. Authenticates as the GitHub App installation for that repository.
4. Loads the PR metadata and changed files.
5. Sends each reviewable file patch to Gemini.
6. Validates Gemini findings so comments are only posted on changed lines.
7. Posts inline review comments and one reusable summary comment.

## What It Intentionally Skips

- Fork-based PRs
- Unsupported webhook actions
- Removed files
- Lockfiles and generated dependency files
- Files under common build output paths like `dist/`, `build/`, and `node_modules/`
- PRs larger than the configured changed-line threshold

## Tech Stack

- Node.js 20+
- Express for the webhook server
- `@octokit/auth-app` for GitHub App authentication
- `@octokit/rest` for GitHub API calls
- `@google/genai` for Gemini content generation
- Dockerfile-based Cloud Run deployment
- Google Secret Manager for runtime secrets

## Project Structure

- `server.js`
	Handles HTTP requests, verifies webhook signatures, creates the installation-scoped Octokit client, and triggers PR review processing.
- `scripts/review.js`
	Implements PR fetching, file filtering, Gemini prompting, finding validation, summary comment upsert, inline review posting, and retry handling for transient GitHub API failures.
- `cloudbuild.yaml`
	Supports one-command deployment to Cloud Run using substitutions and Secret Manager-backed runtime variables.
- `Dockerfile`
	Defines the production container image used by Cloud Run builds.

## Runtime Behavior

Current behavior in code:

- Reviews `opened`, `synchronize`, and `reopened` pull request actions
- Uses `gemini-2.5-flash` by default
- Reviews up to 40 files per PR
- Sends one file per Gemini request for simpler validation and safer failure handling
- Caps inline review comments at 20 per PR
- Reuses a single summary comment instead of posting duplicate status comments
- Retries transient GitHub API failures such as 5xx responses and socket disconnects

## Environment Variables

### Required

- `GITHUB_APP_ID`
	GitHub App ID.
- `GITHUB_PRIVATE_KEY`
	Private key generated from the GitHub App settings page.
- `GITHUB_WEBHOOK_SECRET`
	Shared secret used to validate webhook payload signatures.
- `GEMINI_API_KEY`
	Google Gemini API key used for review generation.

### Optional

- `PORT`
	Default: `8080`
- `MAX_PR_CHANGED_LINES`
	Default: `1200`
- `GEMINI_MODEL`
	Default: `gemini-2.5-flash`

## Secrets You Need

For production deployment, keep secrets outside the repo and inject them at runtime.

Recommended Secret Manager values:

- `github-app-private-key`
	Value: the GitHub App private key PEM contents
- `github-webhook-secret`
	Value: the same webhook secret configured in the GitHub App
- `gemini-api-key`
	Value: your Gemini API key

Recommended non-secret environment variable:

- `GITHUB_APP_ID`

## Local Development

1. Install dependencies.

```bash
npm install
```

2. Export environment variables in your local shell. Do not commit real values.

```bash
export GITHUB_APP_ID="YOUR_APP_ID"
export GITHUB_PRIVATE_KEY="$(cat /absolute/path/to/github-app-private-key.pem)"
export GITHUB_WEBHOOK_SECRET="YOUR_GITHUB_WEBHOOK_SECRET"
export GEMINI_API_KEY="YOUR_GEMINI_API_KEY"
export GEMINI_MODEL="gemini-2.5-flash"
```

3. Start the service.

```bash
npm start
```

4. Check health.

```bash
curl http://localhost:8080/healthz
```

Available endpoints:

- `GET /healthz`
- `POST /webhook`

## How To Create The GitHub App

Create a GitHub App from GitHub Developer Settings and configure it like this:

1. Set the webhook URL to your deployed service URL plus `/webhook`.
2. Set the webhook secret to the same value as `GITHUB_WEBHOOK_SECRET`.
3. Subscribe to the `Pull request` webhook event.
4. Grant repository permissions:
	 - Pull requests: Read and write
	 - Issues: Read and write
	 - Contents: Read-only
	 - Metadata: Read-only
5. Generate a private key.
6. Install the app on selected repositories first.
7. After validation, expand installation to more repositories or the full organization.

## Deploy To Cloud Run

This repo is designed to run well on Cloud Run as a stateless webhook service.

### 1. Set your GCP project

```bash
gcloud auth login
gcloud config set project YOUR_GCP_PROJECT_ID
```

### 2. Create or update required secrets

Create the secret containers if they do not exist yet:

```bash
gcloud secrets create github-app-private-key --replication-policy=automatic
gcloud secrets create github-webhook-secret --replication-policy=automatic
gcloud secrets create gemini-api-key --replication-policy=automatic
```

Add secret values:

```bash
gcloud secrets versions add github-app-private-key --data-file=/absolute/path/to/github-app-private-key.pem
printf '%s' 'YOUR_GITHUB_WEBHOOK_SECRET' | gcloud secrets versions add github-webhook-secret --data-file=-
printf '%s' 'YOUR_GEMINI_API_KEY' | gcloud secrets versions add gemini-api-key --data-file=-
```

### 3. Deploy from source

```bash
gcloud run deploy ai-pr-reviewer \
	--source . \
	--project YOUR_GCP_PROJECT_ID \
	--region us-central1 \
	--allow-unauthenticated \
	--set-env-vars GITHUB_APP_ID=YOUR_APP_ID,MAX_PR_CHANGED_LINES=1200,GEMINI_MODEL=gemini-2.5-flash \
	--set-secrets GITHUB_PRIVATE_KEY=github-app-private-key:latest,GITHUB_WEBHOOK_SECRET=github-webhook-secret:latest,GEMINI_API_KEY=gemini-api-key:latest
```

After deploy, your webhook URL is:

```text
https://YOUR_CLOUD_RUN_URL/webhook
```

### Switching AI model provider

The service is wired to Gemini by default. If you want to swap to a different provider such as Claude (Anthropic) or OpenAI, these are all the places you need to change:

**1. Replace the SDK in `package.json`**

Remove `@google/genai` and install the replacement.

Claude example:
```bash
npm uninstall @google/genai
npm install @anthropic-ai/sdk
```

OpenAI example:
```bash
npm uninstall @google/genai
npm install openai
```

Then run `npm install` and commit the updated `package.json` and `package-lock.json`.

**2. Rewrite the Gemini call in `scripts/review.js`**

The entire AI interaction lives in the `generateReviewBatch` function. Replace:
- the `import { GoogleGenAI } from '@google/genai'` import at the top
- the `new GoogleGenAI({ apiKey })` instantiation in `reviewPullRequest`
- the `genai.models.generateContent(...)` call inside `generateReviewBatch`

The function must still return an object with a `findings` array matching this shape:
```json
{
  "findings": [
    { "path": "src/foo.js", "line": 12, "severity": "high", "title": "...", "comment": "...", "suggested_fix": "..." }
  ]
}
```

Claude example snippet:
```js
import Anthropic from '@anthropic-ai/sdk';
// inside generateReviewBatch:
const client = new Anthropic({ apiKey });
const message = await client.messages.create({
  model: 'claude-opus-4-5',
  max_tokens: 4000,
  messages: [{ role: 'user', content: prompt }],
});
const parsed = JSON.parse(message.content[0].text);
```

**3. Update Secret Manager**

Create a new secret for the new API key and remove the Gemini one if no longer needed:

```bash
printf '%s' 'YOUR_NEW_API_KEY' | gcloud secrets create your-ai-api-key --data-file=- --replication-policy=automatic
```

**4. Redeploy with the new secret and env var names**

```bash
gcloud run deploy ai-pr-reviewer \
  --source . \
  --project YOUR_GCP_PROJECT_ID \
  --region us-central1 \
  --allow-unauthenticated \
  --set-env-vars GITHUB_APP_ID=YOUR_APP_ID,MAX_PR_CHANGED_LINES=1200 \
  --set-secrets GITHUB_PRIVATE_KEY=github-app-private-key:latest,GITHUB_WEBHOOK_SECRET=github-webhook-secret:latest,AI_API_KEY=your-ai-api-key:latest
```

Update the env var name read in `reviewPullRequest` in `scripts/review.js` to match (e.g. `process.env.AI_API_KEY`).

**5. Update `cloudbuild.yaml` substitutions** if you use the Cloud Build path, replacing `_GEMINI_API_KEY_SECRET` with the name of your new secret.

## Deploy With Cloud Build

This repo also includes `cloudbuild.yaml` for a single Cloud Build-driven deployment.

Run:

```bash
gcloud builds submit \
	--config cloudbuild.yaml \
	--substitutions=_SERVICE_NAME=ai-pr-reviewer,_REGION=us-central1,_GITHUB_APP_ID=YOUR_APP_ID,_MAX_PR_CHANGED_LINES=1200,_GITHUB_PRIVATE_KEY_SECRET=github-app-private-key,_GITHUB_WEBHOOK_SECRET_SECRET=github-webhook-secret,_GEMINI_API_KEY_SECRET=gemini-api-key
```

Default substitutions currently defined in `cloudbuild.yaml`:

- `_SERVICE_NAME=ai-pr-reviewer`
- `_REGION=us-central1`
- `_MAX_PR_CHANGED_LINES=1200`
- `_GITHUB_PRIVATE_KEY_SECRET=github-app-private-key`
- `_GITHUB_WEBHOOK_SECRET_SECRET=github-webhook-secret`
- `_GEMINI_API_KEY_SECRET=gemini-api-key`

## Docker Details

The repo includes a production Dockerfile that:

1. Uses `node:20-slim`
2. Installs production dependencies with `npm ci --omit=dev`
3. Copies the application source into `/app`
4. Exposes port `8080`
5. Starts the app with `npm start`

This avoids buildpack-specific issues and gives Cloud Run a predictable image build path.

## Operational Notes

- The service acknowledges supported webhook events with HTTP `202` and processes the review asynchronously.
- Invalid webhook signatures are rejected with HTTP `401`.
- If Gemini returns malformed output or a batch fails, the service skips that batch and continues processing other files.
- If GitHub transiently returns a socket or 5xx failure, the service retries before giving up.
- The summary comment includes reviewed file count, inline comment count, and dropped finding count.

## Recommended Production Setup

- Store all secrets in Secret Manager, not in source control.
- Grant the Cloud Run runtime service account access to Secret Manager.
- Monitor Cloud Run logs for webhook failures and Gemini quota issues.
- Start with selected repositories before enabling the app across the full organization.
- Consider adding queueing if review volume grows and webhook traffic becomes bursty.

## Quick Start Checklist

1. Create the GitHub App.
2. Generate the private key.
3. Create the three secrets in Secret Manager.
4. Deploy the service to Cloud Run.
5. Copy the Cloud Run URL into the GitHub App webhook settings.
6. Install the app on one test repository.
7. Open a PR and confirm the bot posts inline comments and a summary.
