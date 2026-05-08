import Anthropic from '@anthropic-ai/sdk';
import { Octokit } from '@octokit/rest';

const BOT_MARKER = '<!-- ai-pr-reviewer-bot -->';
const MAX_FILES = 40;
const MAX_PATCH_CHARS = 12000;
const MAX_COMMENTS = 20;
const DEFAULT_MAX_PR_CHANGED_LINES = 1200;

function getPositiveIntEnv(name, defaultValue) {
  const raw = process.env[name];
  const parsed = Number(raw);
  if (!raw || !Number.isFinite(parsed) || parsed <= 0) {
    return defaultValue;
  }
  return Math.floor(parsed);
}

const MAX_PR_CHANGED_LINES = getPositiveIntEnv('MAX_PR_CHANGED_LINES', DEFAULT_MAX_PR_CHANGED_LINES);

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
});

const octokit = new Octokit({
  auth: process.env.GITHUB_TOKEN,
});

const repoSlug = process.env.GITHUB_REPOSITORY || '';
const pullNumber = Number(process.env.PR_NUMBER);
const [owner, repo] = repoSlug.split('/');

function requireEnv() {
  const missing = [];
  if (!process.env.ANTHROPIC_API_KEY) missing.push('ANTHROPIC_API_KEY');
  if (!process.env.GITHUB_TOKEN) missing.push('GITHUB_TOKEN');
  if (!repoSlug.includes('/')) missing.push('GITHUB_REPOSITORY');
  if (!pullNumber || Number.isNaN(pullNumber)) missing.push('PR_NUMBER');
  if (missing.length > 0) {
    throw new Error(`Missing/invalid environment variables: ${missing.join(', ')}`);
  }
}

async function getPullRequest() {
  const response = await octokit.pulls.get({
    owner,
    repo,
    pull_number: pullNumber,
  });

  return response.data;
}

async function getPullRequestFiles() {
  const files = await octokit.paginate(octokit.pulls.listFiles, {
    owner,
    repo,
    pull_number: pullNumber,
    per_page: 100,
  });

  return files;
}

function parsePatchLines(patch) {
  const validLines = new Set();
  if (!patch) return validLines;

  const lines = patch.split('\n');
  let newLine = 0;

  for (const line of lines) {
    const hunk = line.match(/^@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,(\d+))?\s+@@/);
    if (hunk) {
      newLine = Number(hunk[1]);
      continue;
    }

    if (line.startsWith('+') && !line.startsWith('+++')) {
      validLines.add(newLine);
      newLine += 1;
      continue;
    }

    if (line.startsWith('-') && !line.startsWith('---')) {
      continue;
    }

    if (!line.startsWith('\\')) {
      newLine += 1;
    }
  }

  return validLines;
}

function isReviewableFile(file) {
  if (!file.filename || file.status === 'removed' || !file.patch) return false;
  if (file.filename.endsWith('.lock')) return false;
  if (file.filename.includes('package-lock.json')) return false;
  if (file.filename.includes('yarn.lock')) return false;
  if (file.filename.includes('pnpm-lock.yaml')) return false;
  if (file.filename.includes('dist/')) return false;
  if (file.filename.includes('build/')) return false;
  if (file.filename.includes('node_modules/')) return false;
  return true;
}

function buildPrompt(files) {
  const guidance = [
    'You are a principal engineer reviewing a pull request.',
    'Return ONLY strict JSON with this exact top-level schema:',
    '{"findings":[{"path":"string","line":number,"severity":"low|medium|high","title":"string","comment":"string","suggested_fix":"string"}]}',
    'Rules:',
    '- Only include actionable findings tied to changed lines in provided patch hunks.',
    '- Keep findings concise and specific.',
    '- If there are no issues, return {"findings":[]}.',
    '- Do not include markdown fences or extra text.',
  ].join('\n');

  const fileSections = files.map((file, idx) => {
    const patch = file.patch.length > MAX_PATCH_CHARS
      ? `${file.patch.slice(0, MAX_PATCH_CHARS)}\n... [truncated]`
      : file.patch;

    return [
      `### File ${idx + 1}`,
      `path: ${file.filename}`,
      'patch:',
      patch,
    ].join('\n');
  });

  return `${guidance}\n\n${fileSections.join('\n\n')}`;
}

function chunk(items, size) {
  const out = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

function extractJson(text) {
  const trimmed = text.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) return trimmed;

  const fenceMatch = trimmed.match(/```json\s*([\s\S]*?)\s*```/i);
  if (fenceMatch) return fenceMatch[1].trim();

  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first >= 0 && last > first) return trimmed.slice(first, last + 1);

  throw new Error('Model did not return JSON payload');
}

async function reviewFiles(files) {
  if (files.length === 0) {
    return { findings: [] };
  }

  const batches = chunk(files, 1);
  const allFindings = [];
  const batchErrors = [];

  for (const [index, batch] of batches.entries()) {
    const prompt = buildPrompt(batch);
    try {
      const response = await anthropic.messages.create({
        model: 'claude-sonnet-4-20250514',
        max_tokens: 4000,
        temperature: 0.1,
        messages: [{ role: 'user', content: prompt }],
      });

      const textBlocks = (response.content || [])
        .filter((b) => b.type === 'text')
        .map((b) => b.text)
        .join('\n');

      const parsed = JSON.parse(extractJson(textBlocks));
      if (!parsed || !Array.isArray(parsed.findings)) {
        throw new Error('Model response missing findings array');
      }

      allFindings.push(...parsed.findings);
      console.log(`Reviewed batch ${index + 1}/${batches.length}: ${batch[0].filename}`);
    } catch (err) {
      batchErrors.push({ batch: index + 1, file: batch[0].filename, error: err.message });
      console.warn(`Skipping failed batch ${index + 1}/${batches.length} (${batch[0].filename}): ${err.message}`);
    }
  }

  return { findings: allFindings, batchErrors };
}

function validateFindings(findings, fileMap) {
  const dedupe = new Set();
  const valid = [];
  const dropped = [];

  for (const f of findings) {
    const path = typeof f.path === 'string' ? f.path.trim() : '';
    const line = Number(f.line);
    const severity = String(f.severity || '').toLowerCase();
    const title = String(f.title || '').trim();
    const comment = String(f.comment || '').trim();
    const suggestedFix = String(f.suggested_fix || '').trim();
    const fileMeta = fileMap.get(path);

    if (!fileMeta) {
      dropped.push({ reason: 'unknown_path', finding: f });
      continue;
    }
    if (!Number.isInteger(line) || line < 1 || !fileMeta.validLines.has(line)) {
      dropped.push({ reason: 'invalid_line', finding: f });
      continue;
    }
    if (!['low', 'medium', 'high'].includes(severity)) {
      dropped.push({ reason: 'invalid_severity', finding: f });
      continue;
    }
    if (!title || !comment) {
      dropped.push({ reason: 'missing_text', finding: f });
      continue;
    }

    const key = `${path}:${line}:${title}`;
    if (dedupe.has(key)) continue;
    dedupe.add(key);

    valid.push({ path, line, severity, title, comment, suggestedFix });
  }

  return { valid, dropped };
}

async function postLineLevelReview(pr, findings) {
  if (findings.length === 0) return;

  const comments = findings.slice(0, MAX_COMMENTS).map((f) => ({
    path: f.path,
    line: f.line,
    side: 'RIGHT',
    body: [
      `**${f.severity.toUpperCase()}** - ${f.title}`,
      f.comment,
      f.suggestedFix ? `Suggested fix: ${f.suggestedFix}` : null,
    ].filter(Boolean).join('\n\n'),
  }));

  await octokit.pulls.createReview({
    owner,
    repo,
    pull_number: pullNumber,
    event: 'COMMENT',
    commit_id: pr.head.sha,
    comments,
    body: `AI advisory review posted inline (${comments.length} comment${comments.length === 1 ? '' : 's'}).`,
  });
}

function buildSummaryBody({ reviewedCount, validCount, droppedCount, note }) {
  return [
    BOT_MARKER,
    '## AI PR Review Summary (Advisory)',
    `- Files reviewed: ${reviewedCount}`,
    `- Inline comments posted: ${validCount}`,
    `- Dropped findings: ${droppedCount}`,
    note ? `- Note: ${note}` : null,
  ].filter(Boolean).join('\n');
}

async function upsertSummaryComment(body) {
  const comments = await octokit.paginate(octokit.issues.listComments, {
    owner,
    repo,
    issue_number: pullNumber,
    per_page: 100,
  });

  const existing = comments.find((c) => typeof c.body === 'string' && c.body.includes(BOT_MARKER));

  if (existing) {
    await octokit.issues.updateComment({ owner, repo, comment_id: existing.id, body });
    return;
  }

  await octokit.issues.createComment({
    owner,
    repo,
    issue_number: pullNumber,
    body,
  });
}

async function main() {
  requireEnv();

  console.log('Fetching pull request metadata...');
  const pr = await getPullRequest();

  const totalChangedLines = Number(pr.additions || 0) + Number(pr.deletions || 0);
  if (totalChangedLines > MAX_PR_CHANGED_LINES) {
    await upsertSummaryComment(buildSummaryBody({
      reviewedCount: 0,
      validCount: 0,
      droppedCount: 0,
      note: `Skipped: PR is too large (${totalChangedLines} changed lines > threshold ${MAX_PR_CHANGED_LINES}).`,
    }));
    console.log(`Skipping review: changed lines ${totalChangedLines} exceed threshold ${MAX_PR_CHANGED_LINES}.`);
    return;
  }

  console.log('Fetching changed files...');
  const allFiles = await getPullRequestFiles();
  const reviewFilesInput = allFiles.filter(isReviewableFile).slice(0, MAX_FILES);
  const fileMap = new Map(
    reviewFilesInput.map((f) => [f.filename, { validLines: parsePatchLines(f.patch) }]),
  );

  if (reviewFilesInput.length === 0) {
    await upsertSummaryComment(buildSummaryBody({
      reviewedCount: 0,
      validCount: 0,
      droppedCount: 0,
      note: 'No reviewable changed files in this PR.',
    }));
    console.log('No reviewable files. Summary updated.');
    return;
  }

  console.log(`Generating AI review for ${reviewFilesInput.length} file(s)...`);
  const aiResult = await reviewFiles(reviewFilesInput);
  const { valid, dropped } = validateFindings(aiResult.findings, fileMap);

  console.log(`Posting ${Math.min(valid.length, MAX_COMMENTS)} inline advisory comment(s)...`);
  await postLineLevelReview(pr, valid);

  await upsertSummaryComment(buildSummaryBody({
    reviewedCount: reviewFilesInput.length,
    validCount: Math.min(valid.length, MAX_COMMENTS),
    droppedCount: dropped.length,
    note: [
      valid.length > MAX_COMMENTS ? `Limited to ${MAX_COMMENTS} inline comments to reduce noise.` : null,
      aiResult.batchErrors && aiResult.batchErrors.length > 0
        ? `Skipped ${aiResult.batchErrors.length} failed batch(es).`
        : null,
    ].filter(Boolean).join(' ') || null,
  }));

  console.log('Done.');
}

main().catch(async (err) => {
  console.error(err);

  try {
    if (owner && repo && pullNumber) {
      await upsertSummaryComment(buildSummaryBody({
        reviewedCount: 0,
        validCount: 0,
        droppedCount: 0,
        note: `Review bot failed: ${err.message}`,
      }));
    }
  } catch (commentErr) {
    console.error('Failed to post failure summary comment:', commentErr);
  }

  process.exit(1);
});
