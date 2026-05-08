import crypto from 'node:crypto';
import express from 'express';
import { createAppAuth } from '@octokit/auth-app';
import { Octokit } from '@octokit/rest';
import { reviewPullRequest } from './scripts/review.js';

const PORT = Number(process.env.PORT || 8080);
const APP_ID = process.env.GITHUB_APP_ID;
const PRIVATE_KEY = process.env.GITHUB_PRIVATE_KEY;
const WEBHOOK_SECRET = process.env.GITHUB_WEBHOOK_SECRET;
const ALLOWED_ACTIONS = new Set(['opened', 'synchronize', 'reopened']);

function requireConfig() {
  const missing = [];
  if (!APP_ID) missing.push('GITHUB_APP_ID');
  if (!PRIVATE_KEY) missing.push('GITHUB_PRIVATE_KEY');
  if (!WEBHOOK_SECRET) missing.push('GITHUB_WEBHOOK_SECRET');
  if (!process.env.ANTHROPIC_API_KEY) missing.push('ANTHROPIC_API_KEY');
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }
}

function verifyWebhookSignature(rawBody, signature) {
  if (!signature) {
    return false;
  }

  const expected = `sha256=${crypto
    .createHmac('sha256', WEBHOOK_SECRET)
    .update(rawBody)
    .digest('hex')}`;

  const expectedBuffer = Buffer.from(expected);
  const signatureBuffer = Buffer.from(signature);
  if (expectedBuffer.length !== signatureBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(expectedBuffer, signatureBuffer);
}

async function createInstallationOctokit(installationId) {
  const auth = createAppAuth({
    appId: APP_ID,
    privateKey: PRIVATE_KEY,
  });

  const installationAuthentication = await auth({
    type: 'installation',
    installationId,
  });

  return new Octokit({ auth: installationAuthentication.token });
}

function shouldSkipPullRequest(payload) {
  if (!payload.pull_request) return { skip: true, reason: 'missing_pull_request' };
  if (!ALLOWED_ACTIONS.has(payload.action)) return { skip: true, reason: 'unsupported_action' };

  const isInternal = payload.pull_request.head?.repo?.full_name === payload.repository?.full_name;
  if (!isInternal) return { skip: true, reason: 'fork_pull_request' };

  if (!payload.installation?.id) return { skip: true, reason: 'missing_installation_id' };
  return { skip: false };
}

requireConfig();

const app = express();

app.get('/healthz', (_req, res) => {
  res.status(200).json({ ok: true });
});

app.post('/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  const signature = req.get('x-hub-signature-256');
  const eventName = req.get('x-github-event');
  const deliveryId = req.get('x-github-delivery');
  const rawBody = req.body;

  if (!Buffer.isBuffer(rawBody) || !verifyWebhookSignature(rawBody, signature)) {
    res.status(401).json({ ok: false, error: 'invalid_signature' });
    return;
  }

  const payload = JSON.parse(rawBody.toString('utf8'));

  if (eventName !== 'pull_request') {
    res.status(202).json({ ok: true, skipped: 'unsupported_event' });
    return;
  }

  const decision = shouldSkipPullRequest(payload);
  if (decision.skip) {
    res.status(202).json({ ok: true, skipped: decision.reason });
    return;
  }

  res.status(202).json({ ok: true, accepted: true, deliveryId });

  try {
    const octokit = await createInstallationOctokit(payload.installation.id);
    await reviewPullRequest({
      octokit,
      owner: payload.repository.owner.login,
      repo: payload.repository.name,
      pullNumber: payload.pull_request.number,
      logger: console,
    });
  } catch (error) {
    console.error(`Webhook processing failed for delivery ${deliveryId}:`, error);
  }
});

app.listen(PORT, () => {
  console.log(`GitHub App webhook server listening on port ${PORT}`);
});