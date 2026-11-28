/** Refuses the run before any agent spends when its forge source cannot act; see `.shared/forge-check.ts`. */

import { checkForgeAccess } from '../../.shared/forge-check.ts';
import { emit, note, refuse } from '../../.shared/io.ts';

try {
  const { source, detail } = await checkForgeAccess(
    process.env,
    undefined,
    process.env.INPUTS_WORK_ORDER_MODE
  );
  note(detail);
  emit({ source, factory_ci: process.env.INPUTS_FACTORY_CI === 'true' });
} catch (error) {
  refuse(`forge-check: ${error instanceof Error ? error.message : String(error)}`);
}
