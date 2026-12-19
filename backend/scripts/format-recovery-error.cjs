// Prints a sanitized, truncated reason for a failed recovery CLI invocation.
// Reads the CLI's JSON stdout from stdin and never echoes raw upstream/source content.
const { appendFileSync } = require('node:fs');

function sanitizeRecoveryReason(value, maxLength = 300) {
  const raw = value instanceof Error ? value.message : typeof value === 'string' ? value : String(value ?? '');
  let text = raw
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[redacted-url]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/=-]+/gi, '[redacted]')
    .replace(/\b(?:set-cookie|cookie|authorization|token|secret|password|api[_-]?key)\b\s*[:=]?\s*[^\s,;]+/gi, '[redacted]')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) text = 'Crawl recovery failed validation or execution; do not publish';
  if (text.length > maxLength) text = `${text.slice(0, Math.max(0, maxLength - 12))}...[truncated]`;
  return text;
}

function run(input) {
  let reason = 'Crawl recovery failed validation or execution; do not publish';
  try {
    const parsed = JSON.parse(input);
    if (parsed && typeof parsed.error === 'string' && parsed.error.trim()) reason = parsed.error;
  } catch { /* Keep the generic sanitized reason. */ }
  reason = sanitizeRecoveryReason(reason);
  console.error(`::error::恢复 CLI 失败: ${reason}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n### Crawl recovery failed\n\n\`\`\`text\n${reason.replace(/`/g, "'")}\n\`\`\`\n`);
  }
  return reason;
}

if (require.main === module) {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { input += chunk; });
  process.stdin.on('end', () => { run(input); });
}
module.exports = { sanitizeRecoveryReason, run };
