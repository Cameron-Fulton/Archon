import { parsePrRecord, sameRepo } from '../../.shared/forge.ts';
import { gitOrThrow } from '../../.shared/git.ts';
import { emit, text } from '../../.shared/io.ts';
import { viewPr } from '../../.shared/pr.ts';

const published = parsePrRecord(JSON.parse(text(process.env.INPUTS_PR)));
const source = text(process.env.INPUTS_SOURCE);
if (source !== 'gh' && source !== 'forge') throw new Error('Factory CI forge source is unavailable');
const { pr } = viewPr(published, source);
const head = gitOrThrow('rev-parse', 'HEAD');
const preparedHead = text(process.env.INPUTS_PREPARED_HEAD);
if (
  pr.state !== 'open' || pr.is_draft || !pr.head_repo || !sameRepo(pr.head_repo, published.repo) ||
  pr.head !== published.head || !pr.head.startsWith('archon/') || pr.head_revision !== head ||
  head !== preparedHead || !/^[0-9a-f]{40}$/.test(head)
) {
  throw new Error('Factory CI target is not the exact ready work-order pull request');
}
emit({ head, event: `factory.ci.${pr.number}.${head}` });
