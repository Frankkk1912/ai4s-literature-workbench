import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path) => readFileSync(path, "utf8");

test("literature skills document exactly four user-confirmation pauses", () => {
	const research = read("skills/literature-research/SKILL.md");
	const manager = read("skills/literature-manager/SKILL.md");
	const writing = read("skills/literature-writing/SKILL.md");
	const sync = read("skills/literature-manager/references/project-sync.md");
	const semantic = read("skills/literature-manager/references/semantic-tags.md");
	const contract = read("skills/literature-research/references/workflow-contract.md");

	assert.match(research, /### Pause 1 — after the search plan, before searching/);
	assert.match(research, /### Pause 2 — after the ranked shortlist, before Zotero/);
	assert.match(research, /\*\*Proceed with this plan\*\* \(default\)/);
	assert.match(research, /\*\*Import this shortlist\*\* \(default\)/);
	assert.match(research, /Do not paste the full ranked shortlist/);

	assert.match(manager, /\*\*Pause 3\*\*/);
	assert.match(manager, /Recommend \/ preview Agent Tags next/);
	assert.match(manager, /Fetch fulltext first/);
	assert.match(manager, /Sync never writes Agent\s+Tags/);
	assert.match(manager, /does \*\*not\*\* write\s+Agent Tags/);
	assert.match(manager, /`zotero_sync_literature_project` does not write Agent Tags/);
	assert.match(sync, /does not write Agent Tags/);
	assert.match(semantic, /Wait for an explicit go-ahead before applying/);
	assert.match(
		semantic,
		/Do not run\s+this workflow automatically at the end of `zotero_sync_literature_project`/,
	);

	assert.match(writing, /## User confirmation pause \(Pause 4\)/);
	assert.match(writing, /Close-read selected papers first/);
	assert.match(writing, /Draft the outline/);
	assert.match(writing, /honor \*\*Pause 4\*\*/);

	assert.match(contract, /\| 1 \| Search plan files \|/);
	assert.match(contract, /\| 2 \| Ranked shortlist \+ Priority \|/);
	assert.match(contract, /\| 3 \| Import \+ Priority tags \|/);
	assert.match(contract, /\| 4 \| Fulltext \/ corpus status \|/);
});
