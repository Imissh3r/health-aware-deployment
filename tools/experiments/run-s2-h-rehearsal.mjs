import { parseArgs } from 'node:util';
import { launchReviewedRehearsal } from './rehearsal-environment.mjs';

export async function launchS2HRehearsal(request, options) {
  if (request.sessionId === 'd2-first') throw new Error('Select a new S2 rehearsal session ID');
  if (request.action === 'check' && (request.authorizeS2H !== undefined || request.fingerprint !== undefined)) {
    throw new Error('Check does not accept --authorize-s2-h or --fingerprint');
  }
  return launchReviewedRehearsal(request, {
    assignment: { scenario: 'S2', arm: 'H' }, authorized: request.authorizeS2H, authorizationFlag: '--authorize-s2-h'
  }, options);
}

if (import.meta.main) {
  try {
    const { positionals, values } = parseArgs({ allowPositionals: true, options: {
      session: { type: 'string' }, 'git-revision': { type: 'string' },
      fingerprint: { type: 'string' }, 'authorize-s2-h': { type: 'boolean' }
    } });
    if (positionals.length !== 1) {
      throw new Error('Usage: run-s2-h-rehearsal.mjs check|execute --session ID --git-revision SHA');
    }
    const result = await launchS2HRehearsal({ action: positionals[0], sessionId: values.session,
      gitRevision: values['git-revision'], fingerprint: values.fingerprint, authorizeS2H: values['authorize-s2-h'] });
    console.log(JSON.stringify(result, null, 2));
    if (result.action === 'execute' && result.status !== 'collection_complete') process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
