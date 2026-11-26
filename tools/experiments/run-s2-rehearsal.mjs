import { parseArgs } from 'node:util';
import { launchReviewedRehearsal } from './rehearsal-environment.mjs';

export async function launchS2Rehearsal(request, options) {
  if (request.sessionId === 'd2-first') throw new Error('Select a new S2 rehearsal session ID');
  return launchReviewedRehearsal(request, {
    assignment: { scenario: 'S2', arm: 'C' }, authorized: request.authorizeS2C, authorizationFlag: '--authorize-s2-c'
  }, options);
}

if (import.meta.main) {
  try {
    const { positionals, values } = parseArgs({ allowPositionals: true, options: {
      session: { type: 'string' }, 'git-revision': { type: 'string' },
      fingerprint: { type: 'string' }, 'authorize-s2-c': { type: 'boolean' }
    } });
    if (positionals.length !== 1) {
      throw new Error('Usage: run-s2-rehearsal.mjs check|execute --session ID --git-revision SHA');
    }
    const result = await launchS2Rehearsal({ action: positionals[0], sessionId: values.session,
      gitRevision: values['git-revision'], fingerprint: values.fingerprint, authorizeS2C: values['authorize-s2-c'] });
    console.log(JSON.stringify(result, null, 2));
    if (result.action === 'execute' && result.status !== 'collection_complete') process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
