// Redaction for anything agent-fuse writes down about what an agent did: tool-call logs,
// trip records and incident reports. Commands often carry secrets (tokens in env vars,
// Authorization headers, passwords in URLs), so they are masked before they reach disk.

import os from 'node:os';

const MASK = '***';
const SECRET_NAME = '(?:token|secret|passwd|password|pwd|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth[_-]?token|session[_-]?key)';

const RULES: [RegExp, string][] = [
  // https://user:password@host
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, `$1${MASK}@`],
  // Authorization / API key headers
  [/\b(authorization|x-api-key|api-key|x-auth-token|cookie)(\s*:\s*)[^'"\n]+/gi, `$1$2${MASK}`],
  // Bearer tokens
  [/\b(bearer)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${MASK}`],
  // NAME=value and name: value where the name looks secret
  [new RegExp(`\\b([A-Za-z0-9_-]*${SECRET_NAME}[A-Za-z0-9_-]*)(\\s*[=:]\\s*)(['"]?)[^\\s'"]+`, 'gi'), `$1$2$3${MASK}`],
  // --name value
  [new RegExp(`(--?[A-Za-z0-9_-]*${SECRET_NAME}[A-Za-z0-9_-]*)(\\s+)(['"]?)[^\\s'"-][^\\s'"]*`, 'gi'), `$1$2$3${MASK}`],
  // Well-known token shapes
  [/\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, MASK],
  [/\b(ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{16,}/g, MASK],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, MASK],
  [/\bAKIA[0-9A-Z]{16}\b/g, MASK],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, MASK], // JWT
  // Any other long opaque string (keys, tokens): 40+ characters without separators. No `/`,
  // so long file paths stay readable.
  [/\b[A-Za-z0-9_-]{40,}={0,2}/g, MASK],
];

/** Mask secrets and shorten the home folder to `~`. */
export function redact(text: string, home = os.homedir()): string {
  let out = text;
  if (home && home !== '/') out = out.split(home).join('~');
  for (const [re, to] of RULES) out = out.replace(re, to);
  return out;
}

/** Redact and cut to `max` characters. */
export function redactShort(text: string, max = 300, home = os.homedir()): string {
  const r = redact(text.replace(/\s+/g, ' ').trim(), home);
  return r.length > max ? `${r.slice(0, max - 1)}…` : r;
}
