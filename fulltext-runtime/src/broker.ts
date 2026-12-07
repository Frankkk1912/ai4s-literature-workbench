import { randomUUID } from 'node:crypto';
import { asFulltextError, FulltextError } from './errors.js';
import { canonicalJson, normalizeDoi, sha256 } from './lib/canonical.js';
import type {
  BrokerIndex, Candidate, ErrorCode, FetchRecord, FetchRequest, FulltextAdapter, JobRecord, JobState, PdfVerification, RecordState, RetrievalAttempt, VerifiedRecord,
} from './domain.js';
import { TERMINAL_JOB_STATES } from './domain.js';
import type { InstitutionalOpenUrl } from './providers/institutional-openurl.js';
import { INSTITUTIONAL_NEXT_ACTION, type BrowserLauncher } from './session/system-browser.js';
import { compactLegacyJob, FulltextStore } from './store.js';
import { arxivIdFromDoi, normalizeArxivId, verifyPdf } from './verification.js';

type PdfVerifier = (bytes: Uint8Array, target: { doi: string; title: string; arxivId?: string }) => Promise<PdfVerification>;

function identifierMatched(verification: PdfVerification): boolean {
  return verification.doiMatch || Boolean(verification.arxivMatch);
}

/** Keep host+path for diagnosis; drop query/hash so signed tokens never land in receipts. */
function attemptUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return url;
  }
}

function now(): string { return new Date().toISOString(); }
function jobId(): string { return `ft-${randomUUID()}`; }
function handoffId(): string { return `fth-${randomUUID()}`; }
function requestFingerprint(input: FetchRequest): string { return sha256(canonicalJson(input)); }

function summary(job: JobRecord): Record<string, number> {
  const count = (predicate: (state: RecordState) => boolean) => job.records.filter((record) => predicate(record.state)).length;
  return {
    requested: job.records.length,
    verified: count((state) => state === 'verified'),
    auth_required: count((state) => state === 'auth_required'),
    unavailable: count((state) => ['unavailable', 'not_entitled', 'unverified'].includes(state)),
    failed: count((state) => state === 'failed'),
    canceled: count((state) => state === 'canceled'),
  };
}

interface InstitutionalAccess {
  resolver?: InstitutionalOpenUrl;
  loginUrl?: string;
  browser?: BrowserLauncher;
}

function needsInstitutionalAction(code?: ErrorCode): boolean {
  return code === 'AUTH_REQUIRED' || code === 'CAPTCHA_OR_CHALLENGE';
}

export class FulltextBroker {
  private initialization?: Promise<BrokerIndex>;
  private mutation = Promise.resolve();

  constructor(
    private readonly store: FulltextStore,
    private readonly adapter: FulltextAdapter,
    private readonly verifier: PdfVerifier = verifyPdf,
    private readonly institutional: InstitutionalAccess = {},
  ) {}

  async init(): Promise<void> {
    await this.initializeIndex();
  }

  private initializeIndex(): Promise<BrokerIndex> {
    this.initialization ??= this.recoverJobs().catch((error: unknown) => {
      this.initialization = undefined;
      throw error;
    });
    return this.initialization;
  }

  private async recoverJobs(): Promise<BrokerIndex> {
    const index = await this.store.init();
    for (const job of await this.store.listJobs()) {
      if (compactLegacyJob(job)) await this.store.saveJob(job);
      if (TERMINAL_JOB_STATES.has(job.state)) continue;
      job.state = 'stale';
      job.updatedAt = now();
      job.message = 'Fulltext MCP restarted before this job completed. Submit a new request after reviewing its compact result.';
      job.userActionRequired = false;
      for (const record of job.records) if (!['verified', 'unavailable', 'failed', 'canceled'].includes(record.state)) record.state = 'failed';
      await this.store.saveJob(job);
      await this.store.saveJobReceipt(job);
    }
    return index;
  }

  private accessFlags() {
    return {
      institutional_resolver_configured: Boolean(this.institutional.resolver),
      institutional_browser_available: this.institutional.browser?.available() ?? false,
      institutional_login_configured: Boolean(this.institutional.loginUrl),
      institutional_session_mode: 'system_default_browser',
      institutional_cookie_jar: false,
    };
  }

  capabilities(): Record<string, unknown> {
    return {
      schema_version: 1,
      providers: [...this.adapter.providerNames(), ...(this.institutional.resolver ? ['institutional-openurl'] : [])],
      access_modes: ['open_access_http', ...(this.institutional.resolver ? ['direct_entitled_network'] : [])],
      ...this.accessFlags(),
      institutional_resolver_name: this.institutional.resolver?.name ?? null,
      max_records_per_job: 50,
      pdf_validation: 'pdfjs-parse-plus-doi-and-title-match',
      ...(this.adapter.rateLimitPolicy ? { rate_limit: this.adapter.rateLimitPolicy() } : {}),
    };
  }

  accessStatus(): Record<string, unknown> {
    return {
      state: this.institutional.resolver ? 'institutional_http_configured' : 'oa_only_ready',
      ...this.accessFlags(),
      message: this.institutional.resolver
        ? 'OA HTTP retrieval is ready. The configured institutional HTTP route requires campus network or VPN access.'
        : 'OA HTTP retrieval is ready. No institutional HTTP resolver is configured.',
    };
  }

  async openSession(): Promise<Record<string, unknown>> {
    const { loginUrl, browser, resolver } = this.institutional;
    const availability = () => ({
      resolver_configured: Boolean(resolver),
      desktop_launcher_available: browser?.available() ?? false,
      institutional_cookie_jar: false,
    });
    if (!loginUrl) return {
      ...availability(), browser_launch_accepted: false,
      state: 'unavailable', error_code: 'INSTITUTION_ACCESS_UNAVAILABLE',
      message: 'Configure an institutional login URL or a resolver template with a fixed origin.',
    };
    try {
      if (!browser) throw new FulltextError('BROWSER_LAUNCH_FAILED');
      await browser.openUrl(loginUrl);
    } catch {
      return {
        ...availability(), browser_launch_accepted: false,
        state: 'unavailable', error_code: 'BROWSER_LAUNCH_FAILED',
        message: new FulltextError('BROWSER_LAUNCH_FAILED').message,
      };
    }
    return {
      ...availability(), browser_launch_accepted: true, state: 'visible_browser_ready',
      message: 'The system browser accepted the gateway launch.',
      next_action: INSTITUTIONAL_NEXT_ACTION,
    };
  }

  async submit(input: FetchRequest): Promise<{ jobId: string; reused: boolean }> {
    const index = await this.initializeIndex();
    const fingerprint = requestFingerprint(input);
    return this.withMutation(async () => {
      const existing = index.requestIds[input.requestId];
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw new FulltextError('REQUEST_ID_CONFLICT', 'This request_id is already bound to a different fulltext request.');
        return { jobId: existing.jobId, reused: true };
      }
      const timestamp = now();
      const id = jobId();
      const job: JobRecord = {
        schemaVersion: 1, jobId: id, request: { requestId: input.requestId, routePolicy: input.routePolicy }, state: 'queued', createdAt: timestamp, updatedAt: timestamp,
        userActionRequired: false,
        records: input.records.map((record) => ({ evidenceId: record.evidenceId, zoteroItemKey: record.zoteroItemKey, state: 'queued' })),
      };
      await this.store.createJob(job);
      index.requestIds[input.requestId] = { fingerprint, jobId: id };
      try { await this.store.saveIndex(index); }
      catch (error) {
        delete index.requestIds[input.requestId];
        throw error;
      }
      const records = structuredClone(input.records);
      queueMicrotask(() => void this.run(id, records));
      return { jobId: id, reused: false };
    });
  }

  async status(id: string): Promise<Record<string, unknown>> {
    await this.init();
    const job = await this.requireJob(id);
    const status: Record<string, unknown> = {
      job_id: job.jobId,
      state: job.state,
      counts: summary(job),
      user_action_required: job.userActionRequired,
      next_action: job.userActionRequired ? INSTITUTIONAL_NEXT_ACTION : null,
      handoff_id: job.handoffId ?? null,
      handoff_hash: job.handoffHash ?? null,
    };
    if (job.message) status.message = job.message;
    status.records = job.records.map((record) => ({
      evidence_id: record.evidenceId, zotero_item_key: record.zoteroItemKey,
      state: record.state,
      ...(record.errorCode ? { error_code: record.errorCode, message: new FulltextError(record.errorCode).message } : {}),
      ...(record.state === 'auth_required' ? { next_action: INSTITUTIONAL_NEXT_ACTION } : {}),
    }));
    return status;
  }

  async cancel(id: string): Promise<Record<string, unknown>> {
    await this.init();
    return this.withMutation(async () => {
      const job = await this.requireJob(id);
      if (!TERMINAL_JOB_STATES.has(job.state)) {
        job.state = 'canceled';
        job.updatedAt = now();
        job.userActionRequired = false;
        job.message = 'Job canceled by request; no handoff will be generated.';
        for (const record of job.records) if (!['verified', 'unavailable', 'failed'].includes(record.state)) record.state = 'canceled';
        await this.store.saveJobReceipt(job);
        await this.store.saveJob(job);
      }
      return { job_id: job.jobId, state: job.state, canceled: job.state === 'canceled' };
    });
  }

  private async run(id: string, records: FetchRecord[]): Promise<void> {
    let rateLimited = false;
    const noteRateLimit = (code?: ErrorCode): void => {
      const warnings = this.adapter.drainRateLimitWarnings?.() ?? [];
      if (code === 'RATE_LIMITED' || warnings.length) rateLimited = true;
    };
    try {
      const { request } = await this.requireJob(id);
      for (const record of records) {
        if ((await this.requireJob(id)).state === 'canceled') return;
        await this.transition(id, 'resolving_open_access', 'Resolving legal OA candidates.');
        await this.setRecord(id, record.evidenceId, 'resolving');
        if (!normalizeDoi(record.doi ?? '')) {
          await this.setRecord(id, record.evidenceId, 'unavailable', 'ZOTERO_PARENT_DOI_REQUIRED');
          continue;
        }

        let code = await this.tryRoute(id, record, () => this.adapter.resolveCandidates(record), false, noteRateLimit);
        if (code && request.routePolicy !== 'oa_only' && (await this.requireJob(id)).state !== 'canceled') {
          await this.transition(id, 'retrieving_institutional_pdf', 'Trying the configured institutional HTTP resolver.');
          code = await this.tryRoute(id, record, () => this.institutional.resolver?.resolve(record) ?? [], true, noteRateLimit);
        }
        if (code) {
          const state: RecordState = needsInstitutionalAction(code) ? 'auth_required'
            : ['IDENTITY_MISMATCH', 'MAIN_ARTICLE_NOT_VERIFIED', 'DOWNLOAD_NOT_PDF', 'PDF_INVALID'].includes(code)
              ? 'unverified' : 'unavailable';
          await this.setRecord(id, record.evidenceId, state, code);
        }
      }
      noteRateLimit();
      await this.transition(id, 'building_handoff', 'Finalizing the fulltext job.');
      await this.withMutation(async () => {
        const job = await this.requireJob(id);
        if (job.state === 'canceled') return;
        const verified = job.records.flatMap((record) => record.verified ? [record.verified] : []);
        const oaOnly = request.routePolicy === 'oa_only';
        let message: string;
        if (verified.length) {
          const handoff = this.makeHandoff(job, verified);
          await this.store.writeHandoff(handoff);
          job.handoffId = handoff.handoff_id;
          job.handoffHash = handoff.handoff_hash;
          job.state = verified.length === records.length ? 'complete' : 'partial';
          message = `Verified ${verified.length} ${oaOnly ? 'OA ' : ''}main-article PDF(s).`;
        } else {
          job.state = job.userActionRequired ? 'auth_required' : 'failed';
          message = job.userActionRequired ? 'Institutional access requires user action for at least one record.'
            : `No selected record produced a verified ${oaOnly ? 'OA ' : ''}main-article PDF.`;
        }
        job.updatedAt = now();
        job.message = rateLimited ? `${message} Rate-limit warning: ${new FulltextError('RATE_LIMITED').message}` : message;
        await this.store.saveJobReceipt(job);
        await this.store.saveJob(job);
      });
    } catch (error) {
      await this.withMutation(async () => {
        const job = await this.requireJob(id);
        if (job.state === 'canceled') return;
        job.state = 'failed';
        job.updatedAt = now();
        job.message = asFulltextError(error).message;
        await this.store.saveJobReceipt(job);
        await this.store.saveJob(job);
      }).catch(() => {
        process.stderr.write('[literature-fulltext-mcp] Could not save the failed job result.\n');
      });
    }
  }

  private async tryRoute(
    id: string, record: FetchRecord, resolve: () => Candidate[] | Promise<Candidate[]>,
    institutional: boolean, noteRateLimit: (code?: ErrorCode) => void,
  ): Promise<ErrorCode | undefined> {
    let candidates: Candidate[];
    try {
      candidates = await resolve();
    } catch (error) {
      const { code } = asFulltextError(error);
      noteRateLimit(code);
      return code;
    }
    noteRateLimit();
    if (!candidates.length) {
      return institutional ? 'INSTITUTION_ACCESS_UNAVAILABLE' : 'NO_MATCHING_PROVIDER';
    }
    let lastCode: ErrorCode = institutional ? 'INSTITUTION_ACCESS_UNAVAILABLE' : 'NO_OPEN_ACCESS_COPY';
    const attempts: RetrievalAttempt[] = [];
    const pushAttempt = async (attempt: RetrievalAttempt): Promise<void> => {
      attempts.push(attempt);
      await this.setRecord(id, record.evidenceId, undefined, undefined, undefined, attempts);
    };
    for (const candidate of candidates) {
      if ((await this.requireJob(id)).state === 'canceled') return;
      if (candidate.fileRole !== 'main_article') {
        lastCode = 'MAIN_ARTICLE_NOT_VERIFIED';
        await pushAttempt({
          provider: candidate.provider, url: attemptUrl(candidate.url), http_status: null, outcome: lastCode,
        });
        continue;
      }
      await this.setRecord(id, record.evidenceId, 'candidate_found', undefined, undefined, attempts);
      try {
        await this.setRecord(id, record.evidenceId, 'downloading', undefined, undefined, attempts);
        const download = await this.adapter.download(candidate);
        await this.transition(id, institutional ? 'validating_institutional_candidate' : 'validating_oa_candidates',
          'Validating downloaded PDF artifacts.');
        await this.setRecord(id, record.evidenceId, 'validating', undefined, undefined, attempts);
        const doi = normalizeDoi(record.doi ?? '');
        const arxivId = normalizeArxivId(record.arxivId) ?? arxivIdFromDoi(record.doi) ?? undefined;
        const verification = await this.verifier(download.bytes, { doi, title: record.title, arxivId });
        const idOk = identifierMatched(verification);
        const explicitCandidate = record.candidateUrls.length > 0;
        // Explicit candidate_urls are a manual confirmation: accept weak_title
        // (title match without DOI/arXiv in the PDF) instead of IDENTITY_MISMATCH.
        const acceptWeakTitle = explicitCandidate && verification.level === 'weak_title' && verification.titleMatch;
        const acceptStrong = verification.level === 'strong_identifier' && idOk && verification.titleMatch;
        const httpStatus = download.httpStatus ?? 200;
        if (!acceptStrong && !acceptWeakTitle) {
          lastCode = idOk ? 'MAIN_ARTICLE_NOT_VERIFIED' : 'IDENTITY_MISMATCH';
          await pushAttempt({
            provider: candidate.provider, url: attemptUrl(candidate.url), http_status: httpStatus, outcome: lastCode,
          });
          continue;
        }
        await this.store.writeArtifact(verification.sha256, download.bytes);
        const { provider, accessMode, documentVersion, fileRole } = candidate;
        await pushAttempt({
          provider: candidate.provider, url: attemptUrl(candidate.url), http_status: httpStatus, outcome: 'verified',
        });
        await this.setRecord(id, record.evidenceId, 'verified', undefined, {
          evidenceId: record.evidenceId, zoteroItemKey: record.zoteroItemKey, doi, title: record.title,
          source: { provider, accessMode, documentVersion, fileRole }, verification,
        }, attempts);
        return;
      } catch (error) {
        const fulltextError = asFulltextError(error);
        lastCode = fulltextError.code;
        noteRateLimit(lastCode);
        await pushAttempt({
          provider: candidate.provider,
          url: attemptUrl(candidate.url),
          http_status: fulltextError.httpStatus ?? null,
          outcome: lastCode,
        });
      }
    }
    return lastCode;
  }

  private makeHandoff(job: JobRecord, verified: VerifiedRecord[]): Record<string, unknown> & { handoff_id: string; handoff_hash: string } {
    const base: Record<string, unknown> = {
      schema_version: 1,
      handoff_id: handoffId(),
      job_id: job.jobId,
      request_id: job.request.requestId,
      created_at: now(),
      records: verified.map((record) => ({
        evidence_id: record.evidenceId,
        zotero_item_key: record.zoteroItemKey,
        expected_parent: { doi: record.doi, title: record.title },
        retrieval: {
          status: 'verified', provider: record.source.provider, access_mode: record.source.accessMode,
          document_version: record.source.documentVersion, file_role: record.source.fileRole, retrieved_at: now(),
        },
        artifact: {
          artifact_id: `sha256:${record.verification.sha256}`, sha256: record.verification.sha256,
          md5: record.verification.md5, bytes: record.verification.bytes,
          content_type: 'application/pdf', page_count: record.verification.pageCount,
        },
        verification: {
          level: record.verification.level === 'weak_title' ? 'weak_title' : 'strong_identifier',
          doi_match: identifierMatched(record.verification),
          title_match: true,
        },
      })),
    };
    const handoffHash = `sha256:${sha256(canonicalJson(base))}`;
    return { ...base, handoff_hash: handoffHash } as Record<string, unknown> & { handoff_id: string; handoff_hash: string };
  }

  private async transition(id: string, state: JobState, message: string): Promise<void> {
    await this.withMutation(async () => {
      const job = await this.requireJob(id);
      if (job.state === 'canceled') return;
      job.state = state;
      job.updatedAt = now();
      job.message = message;
      await this.store.saveJob(job);
    });
  }

  private async setRecord(
    id: string,
    evidenceId: string,
    state?: RecordState,
    errorCode?: ErrorCode,
    verified?: VerifiedRecord,
    attempts?: RetrievalAttempt[],
  ): Promise<void> {
    await this.withMutation(async () => {
      const job = await this.requireJob(id);
      if (job.state === 'canceled') return;
      const record = job.records.find((entry) => entry.evidenceId === evidenceId);
      if (!record) throw new Error('Missing record in fulltext job.');
      if (state !== undefined) {
        record.state = state;
        record.errorCode = errorCode;
        record.message = errorCode ? new FulltextError(errorCode).message : undefined;
        if (state === 'auth_required') job.userActionRequired = true;
      }
      if (verified) record.verified = verified;
      if (attempts) record.attempts = attempts.map((attempt) => ({ ...attempt }));
      job.updatedAt = now();
      await this.store.saveJob(job);
    });
  }

  private async requireJob(id: string): Promise<JobRecord> {
    const job = await this.store.loadJob(id);
    if (!job) throw new FulltextError('JOB_NOT_FOUND', `No fulltext job exists with id ${id}.`);
    return job;
  }

  private async withMutation<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.mutation;
    let release: (() => void) | undefined;
    this.mutation = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await operation();
    } finally { release?.(); }
  }
}
