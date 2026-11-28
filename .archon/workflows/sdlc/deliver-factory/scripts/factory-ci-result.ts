import { emit, text } from '../../.shared/io.ts';

const delivery = JSON.parse(text(process.env.INPUTS_DELIVERY)) as {
  ci_head?: string;
  reason: string;
  pr_url: string;
  summary: string;
};
const checks = text(process.env.INPUTS_CHECKS);
const judgment = text(process.env.INPUTS_JUDGMENT);
const pinnedHead = text(process.env.INPUTS_HEAD);
const head = /^[0-9a-f]{40}$/.test(pinnedHead) ? pinnedHead : null;
if (delivery.reason !== 'awaiting_ci') {
  emit({
    ...delivery,
    ready: false,
    reason: delivery.reason === 'ci_pr_caused' ? 'pr_caused' : delivery.reason,
    head: delivery.ci_head ?? null,
  });
} else {
  emit({
    pr_url: delivery.pr_url,
    head,
    ready: head !== null && checks === 'green',
    reason: checks === 'red' ? judgment : checks,
    summary: `${delivery.summary}
CI on ${head}: ${checks}.`,
  });
}
