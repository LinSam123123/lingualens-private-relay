export type FailureKind = 'budget' | 'relayLimit' | 'relayUsage' | 'missing' | 'format' | 'rate' | 'configuration' | 'unknown' | 'channel' | 'timeout' | 'page' | 'storage' | 'other';

/** Only fixed categories reach the UI, never raw provider error bodies. */
export function failureKind(code: string | undefined, status: string): FailureKind {
  if (code === 'PAGE_BUDGET_EXCEEDED') return 'budget';
  if (code === 'RELAY_USAGE_LIMIT_REACHED') return 'relayLimit';
  if (code === 'RELAY_USAGE_UNAVAILABLE') return 'relayUsage';
  if (/quota/i.test(code ?? '')) return 'storage';
  if (code === 'REQUEST_TIMEOUT_UNKNOWN') return 'timeout';
  if (['STALE_PAGE', 'TOP_CONTENT_SCRIPT_REQUIRED'].includes(code ?? '')) return 'page';
  if (['BACKGROUND_UNAVAILABLE', 'BACKGROUND_INTERRUPTED', 'DOCUMENT_JOURNAL_LOST', 'BACKGROUND_INITIALIZATION_FAILED'].includes(code ?? '')) return 'channel';
  if (status === 'interrupted/unknown') return 'unknown';
  if (code === 'RESPONSE_MISSING_ITEM') return 'missing';
  if (['RESPONSE_FORMAT_INCOMPATIBLE', 'RESPONSE_TRUNCATED', 'MISSING_TEXT', 'NOT_STRING', 'EMPTY_TEXT', 'TEXT_TOO_LONG'].includes(code ?? '')) return 'format';
  if (code === 'RATE_LIMITED') return 'rate';
  if (['AUTH_FAILED', 'HTTP_401', 'HTTP_403', 'FAST_MODE_REJECTED', 'REASONING_EFFORT_REJECTED', 'REQUEST_ID_HEADER_REJECTED', 'NO_API_KEY', 'HOST_PERMISSION_REQUIRED'].includes(code ?? '')) return 'configuration';
  return 'other';
}
