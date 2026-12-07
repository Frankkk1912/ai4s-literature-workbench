import type { ErrorCode } from './domain.js';

const MESSAGES: Record<ErrorCode, string> = {
  NO_STABLE_IDENTIFIER: 'Provide a stable identifier for the selected record.',
  NO_OPEN_ACCESS_COPY: 'No legal open-access copy was found.',
  NO_MATCHING_PROVIDER: 'No fulltext provider matched this identifier, so no open-access candidate URL was attempted.',
  INSTITUTION_ACCESS_UNAVAILABLE: 'Institutional HTTP retrieval is unavailable for this record. Check the resolver configuration and required identifiers.',
  AUTH_REQUIRED: 'The institutional route requires sign-in.',
  CAPTCHA_OR_CHALLENGE: 'The institutional route returned an interactive challenge.',
  RATE_LIMITED: 'An HTTP host was paused or a request budget was reached. Wait for the cooldown or budget to reset before trying again.',
  PUBLISHER_ROUTE_CHANGED: 'The HTTP request could not be completed. Check network access or try another legal source.',
  DOWNLOAD_NOT_PDF: 'The download did not contain a PDF.',
  PDF_INVALID: 'The downloaded PDF could not be validated.',
  IDENTITY_MISMATCH: 'The PDF did not match the selected parent DOI and title.',
  MAIN_ARTICLE_NOT_VERIFIED: 'The PDF could not be verified as the main article for the selected parent.',
  REQUEST_ID_CONFLICT: 'This request_id is already bound to a different fulltext request.',
  JOB_NOT_FOUND: 'No fulltext job exists with the supplied ID.',
  UNSAFE_DOWNLOAD_URL: 'The route used an invalid, credentialed, or non-public download address.',
  DOWNLOAD_TOO_LARGE: 'The response exceeded the allowed download size.',
  ZOTERO_PARENT_DOI_REQUIRED: 'An exact parent DOI and title are required to create a handoff.',
  BROWSER_LAUNCH_FAILED: 'The system browser could not be launched. Open your institution’s gateway in your browser or use Zotero Find Available PDF.',
};

export class FulltextError extends Error {
  readonly httpStatus?: number | null;

  constructor(
    readonly code: ErrorCode,
    message = MESSAGES[code],
    options?: { httpStatus?: number | null },
  ) {
    super(message);
    this.name = 'FulltextError';
    this.httpStatus = options?.httpStatus;
  }
}

export function asFulltextError(error: unknown): FulltextError {
  if (error instanceof FulltextError) return error;
  return new FulltextError('PUBLISHER_ROUTE_CHANGED');
}
