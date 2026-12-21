/**
 * Secret redaction utilities. Used before sending any content to AI providers, before
 * persisting logs/job configs, and when displaying diagnostic output.
 */

export interface RedactionResult {
  text: string;
  redactedCount: number;
  categories: string[];
}

interface RedactionRule {
  category: string;
  pattern: RegExp;
  replace: (match: string, ...groups: string[]) => string;
}

const REDACTED = '[REDACTED]';

const RULES: RedactionRule[] = [
  {
    category: 'private-key',
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: () => `[REDACTED PRIVATE KEY]`,
  },
  { category: 'github-token', pattern: /\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g, replace: () => REDACTED },
  { category: 'github-token', pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, replace: () => REDACTED },
  { category: 'groq-key', pattern: /\bgsk_[A-Za-z0-9]{16,}\b/g, replace: () => REDACTED },
  { category: 'api-key', pattern: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g, replace: () => REDACTED },
  { category: 'aws-key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, replace: () => REDACTED },
  { category: 'slack-token', pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, replace: () => REDACTED },
  { category: 'google-api-key', pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/g, replace: () => REDACTED },
  { category: 'npm-token', pattern: /\bnpm_[A-Za-z0-9]{30,}\b/g, replace: () => REDACTED },
  {
    category: 'jwt',
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replace: () => REDACTED,
  },
  {
    category: 'bearer-token',
    pattern: /\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{12,})/g,
    replace: (_m, scheme) => `${scheme} ${REDACTED}`,
  },
  {
    category: 'url-credentials',
    pattern: /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/g,
    replace: (_m, scheme) => `${scheme}${REDACTED}@`,
  },
  {
    category: 'assigned-secret',
    pattern:
      /\b((?:[A-Za-z0-9_.-]*?)(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|client[_-]?secret|private[_-]?key|auth[_-]?key|session[_-]?id))(\s*[:=]\s*)(["']?)([^\s"',;]{6,})\3/gi,
    replace: (_m, key, sep, quote) => `${key}${sep}${quote}${REDACTED}${quote}`,
  },
  {
    category: 'env-secret-line',
    pattern: /^(\s*(?:export\s+)?[A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_KEY|APIKEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIALS?)[A-Z0-9_]*\s*=\s*)(.+)$/gm,
    replace: (_m, prefix) => `${prefix}${REDACTED}`,
  },
];

/**
 * Redact secrets from a block of text. Deterministic and dependency-free so it can run
 * in both Node.js and the browser.
 */
export function redactSecrets(input: string): RedactionResult {
  let text = input;
  let redactedCount = 0;
  const categories = new Set<string>();
  for (const rule of RULES) {
    text = text.replace(rule.pattern, (...args: unknown[]) => {
      const groups = args.slice(0, -2).map((g) => (typeof g === 'string' ? g : ''));
      const replaced = rule.replace(groups[0] ?? '', ...groups.slice(1));
      if (replaced !== groups[0]) {
        redactedCount += 1;
        categories.add(rule.category);
      }
      return replaced;
    });
  }
  return { text, redactedCount, categories: [...categories] };
}

const SENSITIVE_KEY_PATTERN =
  /^(?:.*[_-])?(?:password|passwd|pwd|secret|token|apikey|api_key|api-key|access_key|accesskey|private_key|privatekey|client_secret|clientsecret|authorization|cookie|credentials?|pairingcode|claimsecret|session_?id|auth)$/i;

/** True when an object key name is conventionally sensitive. */
export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key);
}

/**
 * Deep-redact sensitive values in an object/array. Keys matching known secret names are
 * replaced by `[REDACTED]`; all other strings are passed through `redactSecrets`.
 */
export function redactValue<T>(value: T, depth = 0): T {
  if (depth > 12) return REDACTED as unknown as T;
  if (typeof value === 'string') {
    const original = value;
    const redacted = redactSecrets(original).text;
    // Redact query-string secrets even when they appear as standalone values.
    const queryRedacted = redacted.replace(
      /([?&](?:token|access_token|api_key|apikey|key|secret|password|auth|sig|signature)=)([^&#\s]+)/gi,
      (_m, prefix: string) => `${prefix}${REDACTED}`,
    );
    return queryRedacted as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, depth + 1)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    if (value instanceof Date) return value;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveKey(key) && item !== null && item !== undefined && typeof item !== 'object') {
        out[key] = REDACTED;
      } else if (isSensitiveKey(key) && item && typeof item === 'object') {
        out[key] = REDACTED;
      } else {
        out[key] = redactValue(item, depth + 1);
      }
    }
    return out as T;
  }
  return value;
}
