import { invokeForge, parsePrRecord, record, sameRepo, type ForgeSource } from '../../.shared/forge.ts';
import { emit, text } from '../../.shared/io.ts';
import { ghGraphql, viewPr } from '../../.shared/pr.ts';

type State = 'pending' | 'green' | 'red' | 'unavailable';

type PublishedPr = ReturnType<typeof parsePrRecord>;

const CODE_REVIEWER_APP_ID = 5898096;
const CODE_REVIEWER_CHECK = 'code-reviewer';

function sameReadyHead(published: PublishedPr, source: ForgeSource, head: string): boolean {
  const { pr } = viewPr(published, source);
  return pr.state === 'open' && !pr.is_draft && pr.head_revision === head &&
    pr.head === published.head && pr.head_repo !== null && sameRepo(pr.head_repo, published.repo);
}

function githubChecks(published: PublishedPr, head: string): State {
  const [owner, repo] = published.repo.path.split('/');
  if (!owner || !repo) return 'unavailable';
  const data = ghGraphql(
    published.repo.host,
    `query($owner:String!,$repo:String!,$number:Int!){
      repository(owner:$owner,name:$repo){
        pullRequest(number:$number){
          headRefOid
          commits(last:1){nodes{commit{oid statusCheckRollup{
            contexts(first:100){
              pageInfo{hasNextPage}
              nodes{
                __typename
                ... on CheckRun{name status conclusion checkSuite{app{databaseId}}}
                ... on StatusContext{state}
              }
            }
          }}}}
        }
      }
    }`,
    { owner, repo, number: published.number },
  );
  return githubCheckState(data, head);
}

export function githubCheckState(data: Record<string, unknown>, head: string): State {
  const pr = record(record(data.repository)?.pullRequest);
  const commits = record(pr?.commits)?.nodes;
  const commit = Array.isArray(commits) && commits.length === 1
    ? record(record(commits[0])?.commit)
    : undefined;
  if (pr?.headRefOid !== head || commit?.oid !== head) return 'unavailable';
  if (commit.statusCheckRollup === null) return 'pending';
  const contexts = record(record(commit.statusCheckRollup)?.contexts);
  if (record(contexts?.pageInfo)?.hasNextPage !== false || !Array.isArray(contexts?.nodes)) {
    return 'unavailable';
  }
  const states = contexts.nodes.map(node => record(node)).filter(row => {
    // Factory verifies declared CI sources before and after this probe. The
    // independent review service's verdict belongs to Factory scrutiny.
    const app = record(record(row?.checkSuite)?.app);
    return !(row?.__typename === 'CheckRun' && row.name === CODE_REVIEWER_CHECK &&
      app?.databaseId === CODE_REVIEWER_APP_ID);
  }).map(githubContext);
  if (states.includes('unavailable')) return 'unavailable';
  if (!states.length || states.includes('pending')) return 'pending';
  if (states.includes('red')) return 'red';
  return states.includes('green') ? 'green' : 'pending';
}

function githubContext(row: Record<string, unknown> | undefined): State | 'skipped' {
  if (row?.__typename === 'StatusContext') {
    switch (row.state) {
      case 'SUCCESS': return 'green';
      case 'PENDING':
      case 'EXPECTED': return 'pending';
      case 'FAILURE':
      case 'ERROR': return 'red';
      default: return 'unavailable';
    }
  }
  if (row?.__typename !== 'CheckRun') return 'unavailable';
  if (['QUEUED', 'IN_PROGRESS', 'PENDING', 'REQUESTED', 'WAITING'].includes(String(row.status))) {
    return 'pending';
  }
  if (row.status !== 'COMPLETED') return 'unavailable';
  if (row.conclusion === 'SUCCESS') return 'green';
  if (row.conclusion === 'NEUTRAL' || row.conclusion === 'SKIPPED') return 'skipped';
  if (['ACTION_REQUIRED', 'CANCELLED', 'FAILURE', 'STALE', 'STARTUP_FAILURE', 'TIMED_OUT'].includes(
    String(row.conclusion)
  )) return 'red';
  return 'unavailable';
}

function forgeChecks(published: PublishedPr, head: string): State {
  const result = invokeForge('checks.state', { ref: { repo: published.repo, number: published.number } });
  const summary = record(result?.summary);
  const pending = record(summary?.counts)?.pending;
  if (result?.revision !== head || typeof pending !== 'number') return 'unavailable';
  if (summary?.state === 'none' || pending > 0) return 'pending';
  if (summary?.state === 'green' || summary?.state === 'red') return summary.state;
  return 'unavailable';
}

if (import.meta.main) {
  const published = parsePrRecord(JSON.parse(text(process.env.INPUTS_PR)));
  const source = text(process.env.INPUTS_SOURCE);
  const head = text(process.env.INPUTS_HEAD);
  let state: State = 'unavailable';
  try {
    if ((source === 'forge' || source === 'gh') && sameReadyHead(published, source, head)) {
      const observed = source === 'forge' ? forgeChecks(published, head) : githubChecks(published, head);
      if (sameReadyHead(published, source, head)) state = observed;
    }
  } catch {
    // Unknown reads never become a successful CI verdict.
  }
  emit({ state });
}
