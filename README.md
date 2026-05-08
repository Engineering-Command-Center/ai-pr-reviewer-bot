# AI PR Reviewer Bot

## Features
- Runs automatically on internal pull requests
- Posts line-level advisory comments directly on changed lines
- Uses Anthropic Claude for review generation
- Adds/updates one summary comment to avoid PR spam
- GitHub Actions based

## Current Model
- Claude Sonnet 4 (Anthropic)

## Setup

### 1. Add GitHub Secrets
- ANTHROPIC_API_KEY
- BOT_GITHUB_TOKEN

### 1.1 Optional GitHub Repository Variable
- AI_REVIEW_MAX_PR_CHANGED_LINES (example: 1200)
	- If PR changed lines (additions + deletions) exceed this value, bot skips review.
	- If not set, default threshold is 1200.

### 2. Install dependencies
npm install

### 3. Push code
git add .
git commit -m "Add AI PR reviewer"
git push

### 4. Create PR
The bot will automatically review PRs.

## Behavior
- Trigger: `pull_request` on `opened`, `synchronize`, `reopened`
- Scope: Internal PRs only (fork PRs are skipped)
- Output: Inline advisory comments (`COMMENT` review event)
- Non-blocking: No merge blocking or required status logic

## Notes
- Findings are validated against changed lines before posting.
- Prompts are sent in per-file batches to improve reliability on large PRs.
- Oversized PRs are skipped using a configurable changed-lines threshold.
- Large PRs are limited to a bounded number of files and inline comments.
- Generated and lock files are skipped to reduce noise.

## Customization
You can customize:
- prompts
- coding standards
- architecture rules
- severity levels
- noise limits (max files/comments)

## Recommended Additions
- SonarQube
- CodeQL
- Reviewdog
