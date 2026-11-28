import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parsePrRecord, sameRepo } from '../../.shared/forge.ts';
import { git, gitOrThrow } from '../../.shared/git.ts';
import { artifactsDir, emit, text } from '../../.shared/io.ts';
import { setPrDraft, viewPr } from '../../.shared/pr.ts';
import { fetchDefaultBranch } from '../../.shared/remote.ts';
import { isWorkOrderMode } from '../../.shared/work-order.ts';

const published = parsePrRecord(JSON.parse(text(process.env.INPUTS_PR)));
const source = text(process.env.INPUTS_SOURCE);
if (!isWorkOrderMode(process.env.INPUTS_WORK_ORDER_MODE) || (source !== 'gh' && source !== 'forge')) {
  throw new Error('Factory CI preparation requires a work order and its selected forge source');
}
const head = gitOrThrow('rev-parse', 'HEAD');

function exactPullRequest() {
  const { pr } = viewPr(published, source as 'gh' | 'forge');
  if (pr.state !== 'open' || pr.head_revision !== head || !pr.head_repo ||
      !sameRepo(pr.head_repo, published.repo) || !pr.head.startsWith('archon/') ||
      pr.head !== published.head || pr.base !== published.base) {
    throw new Error('Factory CI preparation could not prove the exact reviewed pull request');
  }
  return pr;
}

exactPullRequest();
const base = fetchDefaultBranch(published.repo);
if (base.branch !== published.base) throw new Error('Factory CI requires the protected default base');

const tree = git('merge-tree', '--write-tree', base.sha, head);
if (tree.code === 1) {
  const summary = `The reviewed head conflicts with ${base.branch}. Merge ${base.branch} into the branch.`;
  writeFileSync(join(artifactsDir(), 'ci.md'), `${summary}\n\n${tree.stdout}\n`);
  emit({ state: 'pr_caused', head, summary });
} else {
  if (tree.code !== 0) throw new Error('Factory CI could not verify a clean merge tree');
  if (exactPullRequest().is_draft) setPrDraft(published, false, source);
  if (exactPullRequest().is_draft) throw new Error('Factory CI could not confirm the ready transition');
  emit({ state: 'awaiting_ci', head, summary: `Ready to read CI for ${head}.` });
}
