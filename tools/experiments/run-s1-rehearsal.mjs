import { parseArgs } from 'node:util';
import { launchReviewedRehearsal } from './rehearsal-environment.mjs';

export { observeRehearsalEnvironment } from './rehearsal-environment.mjs';

export async function launchS1Rehearsal(request, options) {
  return launchReviewedRehearsal(request, {
    assignment: { scenario: 'S1', arm: 'H' }, authorized: request.authorizeS1H, authorizationFlag: '--authorize-s1-h'
  }, options);
}

if (import.meta.main) {
  try {
    const { positionals, values } = parseArgs({ allowPositionals: true, options: {
      session: { type: 'string' }, 'git-revision': { type: 'string' },
      fingerprint: { type: 'string' }, 'authorize-s1-h': { type: 'boolean' }
    } });
    if (positionals.length !== 1) {
      throw new Error('Usage: run-s1-rehearsal.mjs check|execute --session ID --git-revision SHA');
    }
    const result = await launchS1Rehearsal({ action: positionals[0], sessionId: values.session,
      gitRevision: values['git-revision'], fingerprint: values.fingerprint, authorizeS1H: values['authorize-s1-h'] });
    console.log(JSON.stringify(result, null, 2));
    if (result.action === 'execute' && result.status !== 'collection_complete') process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
