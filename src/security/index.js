import { scanInjection } from './injection.js';
import { scanSandbox } from './sandbox.js';
import { scanSecrets } from './secrets.js';

/** Run the built-in security checks before a result can be reviewed or returned. */
export async function securityScan({ answer, cwd }) {
  for (const scan of [scanSandbox({ cwd }), scanSecrets(answer), scanInjection(answer)]) {
    if (!scan.ok) return scan;
  }
  return { ok: true };
}
