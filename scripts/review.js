import { GoogleGenAI } from '@google/genai';

const BOT_MARKER = '<!-- ai-pr-reviewer-bot -->';
const MAX_FILES = 40;
const MAX_PATCH_CHARS = 12000;
const MAX_COMMENTS = 20;
const DEFAULT_MAX_PR_CHANGED_LINES = 1200;
const DEFAULT_MODEL = 'gemini-2.5-flash';
const GITHUB_API_MAX_ATTEMPTS = 3;

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isRetryableGitHubError(error) {
  if (!error) return false;

  if (typeof error.status === 'number' && error.status >= 500) {
    return true;
  }

  const causeCode = error.cause?.code;
  if (causeCode === 'UND_ERR_SOCKET') {
    return true;
  }

  const message = String(error.message || '').toLowerCase();
  return message.includes('fetch failed') || message.includes('other side closed');
}

async function withGitHubRetry(operation, logger, label) {
  let attempt = 0;
  let lastError;

  while (attempt < GITHUB_API_MAX_ATTEMPTS) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      attempt += 1;

      if (attempt >= GITHUB_API_MAX_ATTEMPTS || !isRetryableGitHubError(error)) {
        throw error;
      }

      const delayMs = 1000 * attempt;
      logger.warn(`${label} failed on attempt ${attempt}/${GITHUB_API_MAX_ATTEMPTS}: ${error.message}. Retrying in ${delayMs}ms.`);
      await sleep(delayMs);
    }
  }

  throw lastError;
}

function getPositiveInt(value, defaultValue) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return defaultValue;
  }
  return Math.floor(parsed);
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

async function reviewFiles({ genai, files, model, logger }) {
  if (files.length === 0) {
    return { findings: [] };
  }

  const batches = chunk(files, 1);
  const allFindings = [];
  const batchErrors = [];

  for (const [index, batch] of batches.entries()) {
    const prompt = buildPrompt(batch);
    try {
      const response = await genai.models.generateContent({
        model,
        contents: prompt,
        config: {
          maxOutputTokens: 4000,
          temperature: 0.1,
        },
      });

      const textBlocks = typeof response.text === 'string' ? response.text : '';

      const parsed = JSON.parse(extractJson(textBlocks));
      if (!parsed || !Array.isArray(parsed.findings)) {
        throw new Error('Model response missing findings array');
      }

      allFindings.push(...parsed.findings);
      logger.info(`Reviewed batch ${index + 1}/${batches.length}: ${batch[0].filename}`);
    } catch (error) {
      batchErrors.push({ batch: index + 1, file: batch[0].filename, error: error.message });
      logger.warn(`Skipping failed batch ${index + 1}/${batches.length} (${batch[0].filename}): ${error.message}`);
    }
  }

  return { findings: allFindings, batchErrors };
}

function validateFindings(findings, fileMap) {
  const dedupe = new Set();
  const valid = [];
  const dropped = [];

  for (const finding of findings) {
    const path = typeof finding.path === 'string' ? finding.path.trim() : '';
    const line = Number(finding.line);
    const severity = String(finding.severity || '').toLowerCase();
    const title = String(finding.title || '').trim();
    const comment = String(finding.comment || '').trim();
    const suggestedFix = String(finding.suggested_fix || '').trim();
    const fileMeta = fileMap.get(path);

    if (!fileMeta) {
      dropped.push({ reason: 'unknown_path', finding });
      continue;
    }
    if (!Number.isInteger(line) || line < 1 || !fileMeta.validLines.has(line)) {
      dropped.push({ reason: 'invalid_line', finding });
      continue;
    }
    if (!['low', 'medium', 'high'].includes(severity)) {
      dropped.push({ reason: 'invalid_severity', finding });
      continue;
    }
    if (!title || !comment) {
      dropped.push({ reason: 'missing_text', finding });
      continue;
    }

    const key = `${path}:${line}:${title}`;
    if (dedupe.has(key)) continue;
    dedupe.add(key);

    valid.push({ path, line, severity, title, comment, suggestedFix });
  }

  return { valid, dropped };
}

async function postLineLevelReview({ octokit, owner, repo, pullNumber, pr, findings }) {
  if (findings.length === 0) return;

  const comments = findings.slice(0, MAX_COMMENTS).map((finding) => ({
    path: finding.path,
    line: finding.line,
    side: 'RIGHT',
    body: [
      `**${finding.severity.toUpperCase()}** - ${finding.title}`,
      finding.comment,
      finding.suggestedFix ? `Suggested fix: ${finding.suggestedFix}` : null,
    ].filter(Boolean).join('\n\n'),
  }));

  await withGitHubRetry(() => octokit.pulls.createReview({
    owner,
    repo,
    pull_number: pullNumber,
    event: 'COMMENT',
    commit_id: pr.head.sha,
    comments,
    body: `AI advisory review posted inline (${comments.length} comment${comments.length === 1 ? '' : 's'}).`,
  }), console, 'createReview');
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

async function upsertSummaryComment({ octokit, owner, repo, pullNumber, body }) {
  const comments = await withGitHubRetry(() => octokit.paginate(octokit.issues.listComments, {
    owner,
    repo,
    issue_number: pullNumber,
    per_page: 100,
  }), console, 'listComments');

  const existing = comments.find((comment) => typeof comment.body === 'string' && comment.body.includes(BOT_MARKER));

  if (existing) {
    await withGitHubRetry(() => octokit.issues.updateComment({ owner, repo, comment_id: existing.id, body }), console, 'updateComment');
    return;
  }

  await withGitHubRetry(() => octokit.issues.createComment({
    owner,
    repo,
    issue_number: pullNumber,
    body,
  }), console, 'createComment');
}

export async function reviewPullRequest({
  octokit,
  owner,
  repo,
  pullNumber,
  geminiApiKey = process.env.GEMINI_API_KEY,
  maxPrChangedLines = process.env.MAX_PR_CHANGED_LINES,
  model = process.env.GEMINI_MODEL || DEFAULT_MODEL,
  logger = console,
}) {
  if (!octokit) throw new Error('octokit is required');
  if (!owner) throw new Error('owner is required');
  if (!repo) throw new Error('repo is required');
  if (!Number.isInteger(pullNumber) || pullNumber < 1) throw new Error('pullNumber must be a positive integer');
  if (!geminiApiKey) throw new Error('GEMINI_API_KEY is required');

  const genai = new GoogleGenAI({ apiKey: geminiApiKey });
  const changedLineLimit = getPositiveInt(maxPrChangedLines, DEFAULT_MAX_PR_CHANGED_LINES);

  logger.info(`Fetching pull request metadata for ${owner}/${repo}#${pullNumber}...`);
  const prResponse = await withGitHubRetry(() => octokit.pulls.get({
    owner,
    repo,
    pull_number: pullNumber,
  }), logger, 'getPullRequest');
  const pr = prResponse.data;

  const totalChangedLines = Number(pr.additions || 0) + Number(pr.deletions || 0);
  if (totalChangedLines > changedLineLimit) {
    await upsertSummaryComment({
      octokit,
      owner,
      repo,
      pullNumber,
      body: buildSummaryBody({
        reviewedCount: 0,
        validCount: 0,
        droppedCount: 0,
        note: `Skipped: PR is too large (${totalChangedLines} changed lines > threshold ${changedLineLimit}).`,
      }),
    });
    logger.info(`Skipping review: changed lines ${totalChangedLines} exceed threshold ${changedLineLimit}.`);
    return { skipped: true, reason: 'pr_too_large', totalChangedLines, threshold: changedLineLimit };
  }

  logger.info('Fetching changed files...');
  const allFiles = await withGitHubRetry(() => octokit.paginate(octokit.pulls.listFiles, {
    owner,
    repo,
    pull_number: pullNumber,
    per_page: 100,
  }), logger, 'listPullRequestFiles');

  const reviewFilesInput = allFiles.filter(isReviewableFile).slice(0, MAX_FILES);
  const fileMap = new Map(
    reviewFilesInput.map((file) => [file.filename, { validLines: parsePatchLines(file.patch) }]),
  );

  if (reviewFilesInput.length === 0) {
    await upsertSummaryComment({
      octokit,
      owner,
      repo,
      pullNumber,
      body: buildSummaryBody({
        reviewedCount: 0,
        validCount: 0,
        droppedCount: 0,
        note: 'No reviewable changed files in this PR.',
      }),
    });
    logger.info('No reviewable files. Summary updated.');
    return { skipped: true, reason: 'no_reviewable_files' };
  }

  logger.info(`Generating AI review for ${reviewFilesInput.length} file(s)...`);
  const aiResult = await reviewFiles({ genai, files: reviewFilesInput, model, logger });
  const { valid, dropped } = validateFindings(aiResult.findings, fileMap);

  logger.info(`Posting ${Math.min(valid.length, MAX_COMMENTS)} inline advisory comment(s)...`);
  await postLineLevelReview({ octokit, owner, repo, pullNumber, pr, findings: valid });

  await upsertSummaryComment({
    octokit,
    owner,
    repo,
    pullNumber,
    body: buildSummaryBody({
      reviewedCount: reviewFilesInput.length,
      validCount: Math.min(valid.length, MAX_COMMENTS),
      droppedCount: dropped.length,
      note: [
        valid.length > MAX_COMMENTS ? `Limited to ${MAX_COMMENTS} inline comments to reduce noise.` : null,
        aiResult.batchErrors && aiResult.batchErrors.length > 0
          ? `Skipped ${aiResult.batchErrors.length} failed batch(es).`
          : null,
      ].filter(Boolean).join(' ') || null,
    }),
  });

  logger.info('Done.');
  return {
    skipped: false,
    reviewedCount: reviewFilesInput.length,
    inlineCommentsPosted: Math.min(valid.length, MAX_COMMENTS),
    droppedCount: dropped.length,
    batchErrorCount: aiResult.batchErrors?.length || 0,
  };
}
