const SECRET_PATTERNS = [
  {
    type: 'pem_private_key',
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu,
    replace: '[REDACTED:PEM_PRIVATE_KEY]',
  },
  {
    type: 'github_token',
    re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/gu,
    replace: '[REDACTED:GITHUB_TOKEN]',
  },
  {
    type: 'aws_access_key',
    re: /\bAKIA[0-9A-Z]{16}\b/gu,
    replace: '[REDACTED:AWS_ACCESS_KEY]',
  },
  {
    type: 'google_api_key',
    re: /\bAIza[0-9A-Za-z_-]{35}\b/gu,
    replace: '[REDACTED:GOOGLE_API_KEY]',
  },
  {
    type: 'slack_token',
    re: /\bxox[baprs]-[0-9A-Za-z-]{16,}\b/gu,
    replace: '[REDACTED:SLACK_TOKEN]',
  },
  {
    type: 'api_key',
    re: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/gu,
    replace: '[REDACTED:API_KEY]',
  },
  {
    type: 'bearer_token',
    re: /(\bAuthorization\s*:\s*Bearer\s+)([A-Za-z0-9._~+/=-]{16,})/giu,
    replace: '$1[REDACTED:BEARER_TOKEN]',
  },
];

export function redactSensitiveText(raw) {
  if (typeof raw !== 'string' || !raw) return raw;
  let out = raw;
  for (const rule of SECRET_PATTERNS) {
    out = out.replace(rule.re, rule.replace);
  }
  return out;
}

export function detectSensitiveMatches(raw) {
  if (typeof raw !== 'string' || !raw) return { count: 0, types: [] };
  const types = new Set();
  let count = 0;
  for (const rule of SECRET_PATTERNS) {
    const matches = raw.match(rule.re);
    if (matches && matches.length > 0) {
      count += matches.length;
      types.add(rule.type);
    }
  }
  return { count, types: [...types] };
}
