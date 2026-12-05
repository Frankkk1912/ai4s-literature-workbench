// The two tool servers the Claude plugin manifest loads, as this repository's
// release .mcpb downloads. Claude Code downloads and extracts a bundle named by
// an https URL in plugin.json `mcpServers`, so a marketplace install from GitHub
// works without building dist/. The URL must name the same version as the
// manifest; package-release and the tests check that.
export const RELEASE_DOWNLOAD_BASE = 'https://github.com/Frankkk1912/ai4s-literature-workbench/releases/download';

export const MCPB_SERVERS = ['ai4s-literature-zotero', 'ai4s-literature-fulltext'];

export function claudeMcpbUrls(version) {
  return MCPB_SERVERS.map((name) => `${RELEASE_DOWNLOAD_BASE}/v${version}/${name}-${version}.mcpb`);
}
