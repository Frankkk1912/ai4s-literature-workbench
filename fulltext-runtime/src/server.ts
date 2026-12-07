import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { FulltextBroker } from './broker.js';
import { asFulltextError } from './errors.js';
import { TERMINAL_JOB_STATES, type FetchRequest, type JobState } from './domain.js';

const requestId = z.string().regex(/^[a-f0-9]{64}$/i, 'request_id must be a SHA-256 hex digest.');
const itemKey = z.string().regex(/^[A-Z0-9]{8}$/);
const url = z.string().url().max(2_048).refine((value) => URL.canParse(value) && ['http:', 'https:'].includes(new URL(value).protocol), 'candidate URL must use http or https');

function result(structured: Record<string, unknown>, message: string) {
  return { content: [{ type: 'text' as const, text: message }, { type: 'text' as const, text: JSON.stringify(structured, null, 2) }], structuredContent: structured };
}

function errorResult(error: unknown) {
  const value = asFulltextError(error);
  return { content: [{ type: 'text' as const, text: JSON.stringify({ error_code: value.code, message: value.message }) }], structuredContent: { error_code: value.code, message: value.message }, isError: true };
}

export function createServer(broker: FulltextBroker): McpServer {
  const server = new McpServer(
    { name: 'ai4s-literature-fulltext', version: '0.10.0' },
    { capabilities: { tools: { listChanged: false } }, instructions: 'This MCP retrieves PDFs through legal OA routes and optional institution-configured HTTP, verifies exact DOI and title, and emits compact hashed handoffs. The visible system browser works independently of HTTP retrieval and shares no cookies. Submit an asynchronous job then poll its status.' },
  );
  server.registerTool('fulltext_capabilities', {
    title: 'Get Fulltext MCP capabilities', description: 'Read-only capability registry; it does not make network requests.', inputSchema: {}, annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  }, async () => result(broker.capabilities(), 'Reported verified Fulltext MCP capabilities.'));
  server.registerTool('fulltext_access_status', {
    title: 'Get Fulltext MCP access status', description: 'Read-only local status. It never starts a browser or checks external identity.', inputSchema: {}, annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  }, async () => result(broker.accessStatus(), 'Reported Fulltext MCP access status.'));
  server.registerTool('fulltext_session_open', {
    title: 'Open institutional fulltext session', description: 'Opens the configured gateway in the system browser. Browser sign-in does not share cookies with Fulltext HTTP jobs.',
    inputSchema: { institution: z.string().trim().min(1).max(300).optional() }, annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
  }, async () => {
    const session = await broker.openSession();
    return { ...result(session, String(session.message)), ...(session.error_code ? { isError: true } : {}) };
  });
  server.registerTool('fulltext_fetch_submit', {
    title: 'Submit an asynchronous OA-first fulltext job',
    description: 'Queues up to 50 selected Zotero-parent targets. Every record still needs a stable identifier (DOI, PMID, arXiv ID, or repository ID). Optional candidate_urls are explicit manual OA PDF links; when they are supplied, PDF identity may accept a title-only (weak_title) match. Institutional policies try the configured resolver after OA. Poll fulltext_job_status for the result and handoff.',
    inputSchema: {
      request_id: requestId,
      route_policy: z.enum(['oa_only', 'oa_then_current_entitlement', 'oa_then_institutional']),
      records: z.array(z.object({
        evidence_id: z.string().trim().min(1).max(300), zotero_item_key: itemKey,
        doi: z.string().trim().min(1).max(300).optional().describe('Parent DOI when known.'),
        pmid: z.string().trim().regex(/^\d{1,20}$/).optional().describe('PubMed ID when known.'),
        arxiv_id: z.string().trim().min(3).max(100).optional().describe('arXiv id when known.'),
        repository_id: z.string().trim().min(3).max(300).optional().describe('Repository id such as arxiv:… or biorxiv:….'),
        title: z.string().trim().min(1).max(2_000), year: z.number().int().min(1000).max(3000).optional(), item_type: z.string().trim().min(1).max(100),
        candidate_urls: z.array(url).max(20).optional()
          .describe('Optional explicit OA PDF URLs. An identifier is still required; candidate_urls alone are rejected. When supplied, verification may accept weak_title (title match without DOI in the PDF) because the caller confirmed the URL.'),
      }).refine(
        (record) => Boolean(record.doi || record.pmid || record.arxiv_id || record.repository_id),
        'Each record requires an identifier (DOI, PMID, arXiv ID, or repository ID); candidate_urls alone are not enough.',
      )).min(1).max(50)
        .refine((records) => new Set(records.map((record) => record.evidence_id)).size === records.length
          && new Set(records.map((record) => record.zotero_item_key)).size === records.length,
        'Record evidence IDs and Zotero item keys must be unique.'),
    }, annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
  }, async (args) => {
    try {
      const request: FetchRequest = {
        requestId: args.request_id, routePolicy: args.route_policy,
        records: args.records.map((record) => ({
          evidenceId: record.evidence_id, zoteroItemKey: record.zotero_item_key, doi: record.doi, pmid: record.pmid,
          arxivId: record.arxiv_id, repositoryId: record.repository_id, title: record.title, year: record.year,
          itemType: record.item_type, candidateUrls: record.candidate_urls ?? [],
        })),
      };
      const accepted = await broker.submit(request);
      const state = accepted.reused ? (await broker.status(accepted.jobId)).state as JobState : 'queued';
      const message = accepted.reused
        ? TERMINAL_JOB_STATES.has(state)
          ? 'Reused the existing fulltext job. If campus VPN/IP access may have changed, submit only unverified items with a new request_id.'
          : 'Reused the existing fulltext job for this request_id. Poll fulltext_job_status.'
        : 'Queued an OA-first fulltext job. Poll fulltext_job_status.';
      return result({ job_id: accepted.jobId, state, reused: accepted.reused, message }, message);
    } catch (error) { return errorResult(error); }
  });
  server.registerTool('fulltext_job_status', {
    title: 'Get Fulltext job status', description: 'Read-only compact job status. It never returns PDF bytes, browser traces, paths, signed URLs, or full text.', inputSchema: { job_id: z.string().regex(/^ft-[A-Za-z0-9-]{8,128}$/) }, annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  }, async (args) => {
    try { return result(await broker.status(args.job_id), `Reported fulltext job ${args.job_id}.`); } catch (error) { return errorResult(error); }
  });
  server.registerTool('fulltext_job_cancel', {
    title: 'Cancel a Fulltext job', description: 'Cancels queued or running work. Already-staged bytes may remain private for diagnostics, but canceled jobs never create a handoff.', inputSchema: { job_id: z.string().regex(/^ft-[A-Za-z0-9-]{8,128}$/) }, annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
  }, async (args) => {
    try { return result(await broker.cancel(args.job_id), `Canceled fulltext job ${args.job_id}.`); } catch (error) { return errorResult(error); }
  });
  return server;
}
