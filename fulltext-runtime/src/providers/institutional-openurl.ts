import type { Candidate, FetchRecord } from '../domain.js';
import { FulltextError } from '../errors.js';
import { normalizeDoi } from '../lib/canonical.js';
import { classifyUrl, parseHttpUrl } from '../lib/safe-fetch.js';

const PLACEHOLDER = /\{(doi|doi_encoded|pmid|pmid_encoded|url|url_encoded|openurl_query)\}/g;

export class InstitutionalOpenUrl {
  readonly origin: string;

  constructor(private readonly template: string, readonly name = 'institutional') {
    const fixedAuthority = /^https?:\/\/[^/?#{}\\]+(?=[/?#]|$)/i.exec(template);
    if (!fixedAuthority || /[{}]/.test(template.replace(PLACEHOLDER, 'value'))) {
      throw new FulltextError('INSTITUTION_ACCESS_UNAVAILABLE', 'The institutional resolver template requires a fixed HTTP(S) origin and supported placeholders.');
    }
    this.origin = parseHttpUrl(fixedAuthority[0]).origin;
  }

  resolve(record: FetchRecord): Candidate[] {
    const doi = normalizeDoi(record.doi ?? '');
    const pmid = record.pmid ?? '';
    const url = doi ? `https://doi.org/${doi.split('/').map(encodeURIComponent).join('/')}`
      : pmid ? `https://pubmed.ncbi.nlm.nih.gov/${pmid}/` : '';
    const query = new URLSearchParams({ url_ver: 'Z39.88-2004' });
    if (doi) query.append('rft_id', `info:doi/${doi}`);
    if (pmid) query.append('rft_id', `info:pmid/${pmid}`);
    const values: Record<string, string> = {
      doi, doi_encoded: encodeURIComponent(doi),
      pmid, pmid_encoded: encodeURIComponent(pmid),
      url, url_encoded: encodeURIComponent(url),
      openurl_query: doi || pmid ? query.toString() : '',
    };
    let missing = false;
    const expanded = this.template.replace(PLACEHOLDER, (_match, placeholder: string) => {
      const value = values[placeholder] ?? '';
      if (!value) missing = true;
      return value;
    });
    if (missing) return [];
    const target = parseHttpUrl(expanded);
    if (target.origin !== this.origin) throw new FulltextError('UNSAFE_DOWNLOAD_URL');
    return [{
      provider: 'institutional-openurl', url: target.href, accessMode: 'direct_entitled_network',
      documentVersion: 'unknown', fileRole: classifyUrl(target),
    }];
  }
}
