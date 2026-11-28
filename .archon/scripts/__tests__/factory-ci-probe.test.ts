import { expect, test } from 'bun:test';
import { githubCheckState } from '../../workflows/sdlc/deliver-factory/scripts/factory-ci-probe';

const head = 'a'.repeat(40);
const moved = 'b'.repeat(40);
const pass = { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' };
const fail = { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'FAILURE' };
const pending = { __typename: 'CheckRun', status: 'IN_PROGRESS', conclusion: null };

function checks(nodes: unknown[], options: { remote?: string; commit?: string; more?: boolean } = {}) {
  return {
    repository: {
      pullRequest: {
        headRefOid: options.remote ?? head,
        commits: {
          nodes: [{
            commit: {
              oid: options.commit ?? head,
              statusCheckRollup: { contexts: { nodes, pageInfo: { hasNextPage: options.more ?? false } } },
            },
          }],
        },
      },
    },
  };
}

test('only complete checks on the exact reviewed head can be conclusive', () => {
  expect(githubCheckState(checks([]), head)).toBe('pending');
  expect(githubCheckState(checks([{ ...pass, conclusion: 'SKIPPED' }]), head)).toBe('pending');
  expect(githubCheckState(checks([fail, pending]), head)).toBe('pending');
  expect(githubCheckState(checks([pass, fail]), head)).toBe('red');
  expect(githubCheckState(checks([pass, { __typename: 'StatusContext', state: 'SUCCESS' }]), head))
    .toBe('green');
  expect(githubCheckState(checks([pass], { remote: moved }), head)).toBe('unavailable');
  expect(githubCheckState(checks([pass], { commit: moved }), head)).toBe('unavailable');
  expect(githubCheckState(checks([pass], { more: true }), head)).toBe('unavailable');
  expect(githubCheckState(checks([pass, {}]), head)).toBe('unavailable');
});
