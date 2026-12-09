/** Link modes that store PDF bytes in the library (not a bare URL). */
export const STORED_PDF_LINK_MODES = ['imported_file', 'imported_url', 'linked_file'] as const;

export function isPdfContentType(value: unknown): boolean {
  return String(value ?? '').toLowerCase().split(';')[0]?.trim() === 'application/pdf';
}

/**
 * A Zotero-downloaded PDF uses linkMode `imported_url` and content type
 * `application/pdf`. That is a stored file, the same as `imported_file`.
 * A webpage snapshot is `imported_url` with an HTML content type and is not
 * a PDF. A `linked_url` points at a remote file and has no local bytes.
 */
export function isStoredFilePdf(data: { itemType?: unknown; contentType?: unknown; linkMode?: unknown }): boolean {
  return String(data.itemType ?? '') === 'attachment'
    && isPdfContentType(data.contentType)
    && (STORED_PDF_LINK_MODES as readonly string[]).includes(String(data.linkMode ?? ''));
}
