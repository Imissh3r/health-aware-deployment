import { readdirSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import { canonical, digest, identity, insist, isDigest, isId, parseLedgerRecord, parseRecord, publishOnce,
  readVerified, verifiedPath } from './provenance-records.mjs';

const kinds = new Set(['genesis', 'blocked', 'admission', 'terminal', 'decision', 'closure']);
const suffix = {
  blocked: ['preflight_blocked'], admission: ['start'], terminal: ['outcome', 'interrupted'],
  decision: ['pair_decision', 'reconcile'], closure: ['final_closure']
};
const fileName = sequence => String(sequence).padStart(12, '0') + '.json';
const exactKeys = (value, keys) => value && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
const outside = (root, protectedRoot) => {
  const path = relative(protectedRoot, root);
  return path === '..' || path.startsWith('../') || isAbsolute(path);
};

export function ledgerPrefix(records, count) {
  insist(Number.isSafeInteger(count) && count >= 0 && count <= records.length, 'Missing exact ledger prefix');
  return identity('ledger-prefix', records.slice(0, count).map(digest));
}

function checkRecord(record, previous, context, records) {
  insist(exactKeys(record, ['approval', 'collection', 'kind', 'sequence', 'predecessor', 'count',
    'prefix', 'associated', 'producer', 'retainedAt']), 'Unexpected commitment fields');
  insist(record.approval === context.approvalId && record.collection === context.collection &&
    kinds.has(record.kind) && isId(record.producer) &&
    typeof record.retainedAt === 'string' && Number.isFinite(Date.parse(record.retainedAt)) &&
    new Date(record.retainedAt).toISOString() === record.retainedAt, 'Invalid commitment scope or retention');
  insist(record.sequence === (previous?.record.sequence ?? 0) + 1 &&
    record.predecessor === (previous?.id ?? null) && previous?.record.kind !== 'closure',
  'Conflicting commitment predecessor or sequence');
  insist(record.prefix === ledgerPrefix(records, record.count), 'Commitment ledger prefix mismatch');
  if (!previous) {
    insist(record.kind === 'genesis' && record.count === 0 && record.associated === null, 'Genesis required');
    return;
  }
  const extension = records.slice(previous.record.count, record.count);
  const legalLength = record.kind === 'terminal' ? [1, 2] : [1];
  insist(legalLength.includes(extension.length), 'Illegal commitment prefix extension');
  const tail = parseLedgerRecord(extension.at(-1));
  insist(suffix[record.kind]?.includes(tail.type) && record.associated === digest(extension.at(-1)),
    'Commitment does not bind its required ledger record');
  if (record.kind === 'terminal') {
    insist(previous.record.kind === 'admission' && (extension.length === 2
      ? parseRecord(extension[0], { exact: false }).type === 'dispatch_intent' : tail.type === 'interrupted'),
    'Terminal transition requires admission and accounted dispatch');
    const start = parseRecord(records[previous.record.count - 1], { exact: false });
    if (start.trial) {
      insist(tail.trialId === start.trial.trialId, 'Terminal trial differs from admission');
      if (extension.length === 2) {
        const intent = parseRecord(extension[0], { exact: false });
        insist(intent.trialId === start.trial.trialId && intent.startedAt === start.sequence &&
          intent.admissionId === previous.id, 'Dispatch differs from retained admission');
      }
    }
  } else {
    insist(previous.record.kind !== 'admission' &&
      (previous.record.kind !== 'blocked' || record.kind === 'decision'),
    'Unresolved admission or blocked observation requires disposition');
  }
}

export function openCommitments({ root, repository, candidate, collection, approvalId }) {
  insist(isId(collection) && isDigest(approvalId), 'Separately selected collection and approval are required');
  insist(outside(root, repository) && outside(root, candidate) && outside(candidate, root),
    'Commitment root must be separate');
  verifiedPath(root, collection);
  const approvalBytes = readVerified(root, collection + '/approval.json');
  const approval = parseRecord(approvalBytes);
  insist(identity('approval', approval) === approvalId && approval.collection === collection &&
    ['formal', 'qualification', 'fixture'].includes(approval.mode), 'Approved scope mismatch');
  const scope = Object.freeze({ collection, approvalId });
  const scan = records => {
    const directory = verifiedPath(root, collection + '/commitments');
    const files = readdirSync(directory).sort();
    let previous;
    return files.map((file, index) => {
      insist(file === fileName(index + 1), 'Gapped, conflicting or interrupted commitment chain');
      const bytes = readVerified(directory, file);
      const record = parseRecord(bytes);
      checkRecord(record, previous, scope, records);
      previous = { record, id: identity('commitment', record), bytes };
      return previous;
    });
  };
  function resolveHead(records, expectedHead, { expectedClosure, final = false } = {}) {
    insist(isDigest(expectedHead), 'Separately retained expected head is required');
    const chain = scan(records);
    const head = chain.at(-1);
    insist(head?.id === expectedHead, 'Retained commitment head differs from separately expected head');
    if (final) {
      insist(isDigest(expectedClosure) && expectedClosure === head.id && head.record.kind === 'closure' &&
        head.record.count === records.length, 'Expected final closure is unavailable or incomplete');
    }
    return { chain, head, unacknowledged: records.length - head.record.count };
  }
  return Object.freeze({
    loadApproval: () => parseRecord(approvalBytes),
    verifyScope(expected) {
      insist(expected.collection === collection && expected.approvalId === approvalId &&
        expected.mode === approval.mode, 'Commitment scope mismatch');
    },
    resolveHead,
    retain(record, records, expectedHead) {
      const chain = expectedHead === null ? scan(records) : resolveHead(records, expectedHead).chain;
      insist(expectedHead !== null || (chain.length === 0 && records.length === 0), 'Cannot recreate genesis over retained state');
      checkRecord(record, chain.at(-1), scope, records);
      const id = identity('commitment', record);
      publishOnce(root, collection + '/commitments/' + fileName(record.sequence), canonical(record));
      return resolveHead(records, id).head;
    },
    recoverExact(records, expectedHead, expectedBytes) {
      const { head } = resolveHead(records, expectedHead);
      insist(head.bytes.equals(expectedBytes), 'Recovery bytes differ from retained commitment');
      return head;
    }
  });
}

// The prefix check and the experiment's semantic replay must agree on the same
// ordered bytes. A structurally sound chain is not a valid experimental ledger.
export function verifyCommittedLedger(store, { manifest, records, expectedHead, expectedClosure, replay }) {
  const approval = store.loadApproval();
  insist(isDigest(approval.manifestSha256) && digest(manifest) === approval.manifestSha256,
    'Retained approval does not bind the exact manifest bytes');
  const ledger = { manifest: Buffer.from(manifest), records: records.map(bytes => Buffer.from(bytes)) };
  const wrapper = parseRecord(ledger.manifest, { exact: false });
  insist(wrapper.mode === approval.mode, 'Candidate mode differs from approval');
  const commitments = store.resolveHead(ledger.records, expectedHead,
    { expectedClosure, final: expectedClosure !== undefined });
  insist(commitments.unacknowledged === 0, 'Candidate ledger contains an unacknowledged suffix');
  const result = replay(ledger);
  insist(result.mode === approval.mode, 'Semantic replay scope differs from approval');
  if (expectedClosure !== undefined) insist(result.status === 'collection_closed', 'Semantic closure is absent');
  return { commitments, result };
}

export function proposeTransition(store, records, expectedHead, kind, { producer, time }) {
  const previous = store.resolveHead(records, expectedHead).head;
  const count = records.length;
  return {
    approval: previous.record.approval, collection: previous.record.collection, kind,
    sequence: previous.record.sequence + 1, predecessor: previous.id, count,
    prefix: ledgerPrefix(records, count), associated: digest(records.at(-1)),
    producer, retainedAt: time.toISOString()
  };
}

export function retainTransition(store, records, expectedHead, kind, information) {
  return store.retain(proposeTransition(store, records, expectedHead, kind, information), records, expectedHead);
}
