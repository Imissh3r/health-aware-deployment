import { parseArgs } from 'node:util';
import { launchReviewedRehearsal } from './rehearsal-environment.mjs';

export async function launchS3HRehearsal(request, options) {
  if (request.sessionId === 'd2-first') throw new Error('Select a new S3 rehearsal session ID');
  if (request.action === 'check' && (request.authorizeS3H !== undefined || request.fingerprint !== undefined)) {
    throw new Error('Check does not accept --authorize-s3-h or --fingerprint');
  }
  return launchReviewedRehearsal(request, {
    assignment: { scenario: 'S3', arm: 'H' }, authorized: request.authorizeS3H, authorizationFlag: '--authorize-s3-h'
  }, options);
}

if (import.meta.main) {
  try {
    const { positionals, values } = parseArgs({ allowPositionals: true, options: {
      session: { type: 'string' }, 'git-revision': { type: 'string' },
      fingerprint: { type: 'string' }, 'authorize-s3-h': { type: 'boolean' }
    } });
    if (positionals.length !== 1) {
      throw new Error('Usage: run-s3-h-rehearsal.mjs check|execute --session ID --git-revision SHA');
    }
    const result = await launchS3HRehearsal({ action: positionals[0], sessionId: values.session,
      gitRevision: values['git-revision'], fingerprint: values.fingerprint, authorizeS3H: values['authorize-s3-h'] });
    console.log(JSON.stringify(result, null, 2));
    if (result.action === 'execute' && result.status !== 'collection_complete') process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
