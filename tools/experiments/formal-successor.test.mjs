import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { canonical,digest } from './provenance-records.mjs';
import { generateCollectionManifest,generateRehearsalManifest,validateCollectionPlan } from './formal-collection.mjs';
import { checkNextFormalArm,formalSuccessor,validateFormalBatch } from './formal-authorization.mjs';
import { validateFormalSuccessorDisposition,verifySuccessorSettlementScope } from './formal-settlement.mjs';

const frozen={project:'health-aware-workflow-comparison',proxyUrl:'http://127.0.0.1:18080/api/work',
 host:'fixture',stableConfigSha256:'a'.repeat(64),environmentFingerprint:'b'.repeat(64),
 composeConfigSha256:'c'.repeat(64),composeConfigRef:'fixture-compose',preflightRef:'fixture-preflight',
 imageDigests:{app:'sha256:'+'d'.repeat(64)}};
const original=generateCollectionManifest({seed:formalSuccessor.seed,gitRevision:formalSuccessor.originalRevision,
 frozen,protocolRevision:'Controlled v1.3'});
const scope={dispositionSha256:'d'.repeat(64)};
const manifest=generateCollectionManifest({...original,gitRevision:'e'.repeat(40),successor:scope});
const boot='fixture-boot';
const approval={mode:'formal',collection:formalSuccessor.collection,candidate:'/candidate',commitmentRoot:'/store',
 approvalId:'a'.repeat(64),manifestSha256:'b'.repeat(64),environmentSha256:'c'.repeat(64),expectedHead:'d'.repeat(64),
 execution:{revision:manifest.gitRevision,source:{}},reviewers:['operator']};
const {mode,execution,reviewers,...authorityScope}=approval;
const batch=(m,scenario)=>({schema:'formal-batch/v1',...authorityScope,
 revision:execution.revision,sourceSha256:digest(canonical(execution.source)),operator:'operator',scheduleId:m.scheduleId,
 scenario,assignments:m.pairs.filter(p=>p.scenario===scenario).flatMap(p=>p.original.arms.map(x=>x.trialId)),
 maxStarts:scenario==='S1'&&m.successor?14:16,boot,issued:'1',expires:'300',observer:null,settlement:null});

test('formal successor selects only the 23 frozen obligations with fresh arm and Driver identities',()=>{
 validateCollectionPlan('formal',manifest);
 assert.equal(manifest.pairs.length,23);
 assert.deepEqual(manifest.pairs.map(x=>[x.scenario,x.plannedOrder]),original.pairs.slice(1).map(x=>[x.scenario,x.plannedOrder]));
 const all=manifest.pairs.flatMap(p=>p.original.arms);
 assert.equal(new Set(all.map(a=>a.trialId)).size,46);
 assert.equal(new Set(all.map(a=>a.driverRunId)).size,46);
 assert.equal(all[0].arm,'C');
 assert.match(all[0].pairId,/-S1-p02$/);
 assert(!all.some(a=>/-S1-p01-/.test(a.trialId)));
 const crosswalk=manifest.pairs.flatMap(p=>p.originalObligation.arms);
 assert.equal(new Set(crosswalk.map(a=>a.originalTrialId)).size,46);
 for(const [i,a] of crosswalk.entries()){
   assert(a.originalTrialId.startsWith(formalSuccessor.originalScheduleId));
   assert.equal(a.originalTrialId.slice(formalSuccessor.originalScheduleId.length),all[i].trialId.slice(manifest.scheduleId.length));
   assert.equal(a.originalDriverRunId,a.originalTrialId+'-driver');
 }
 for(const pairs of [manifest.pairs.slice(1),[original.pairs[0],...manifest.pairs],
   [...manifest.pairs].reverse(),[manifest.pairs[0],...manifest.pairs.slice(0,-1)]])
  assert.throws(()=>validateCollectionPlan('formal',{...manifest,pairs}),/deterministic schedule/);
 assert.throws(()=>generateCollectionManifest({...manifest,seed:'01'}),/successor scope/);
 assert.throws(()=>generateCollectionManifest({...manifest,gitRevision:formalSuccessor.originalRevision}),/successor scope/);
});

test('formal successor authorizes exactly the seven-pair S1 scope and keeps the full S2/S3 blocks',()=>{
 for(const scenario of ['S1','S2','S3']){
  const b=batch(manifest,scenario);
  validateFormalBatch(b,approval,manifest,2n,boot);
  const wrong=[b.assignments.slice(1),[...b.assignments,b.assignments[0]],[...b.assignments].reverse(),
    [b.assignments[0],...b.assignments.slice(0,-1)]];
  for(const assignments of wrong)assert.throws(()=>validateFormalBatch({...b,assignments},approval,manifest,2n,boot),/exact original scenario block/);
 }
 const s1=batch(manifest,'S1');
 assert.throws(()=>validateFormalBatch({...s1,maxStarts:16},approval,manifest,2n,boot),/exact original scenario block/);
 assert.throws(()=>checkNextFormalArm(s1,[],original.pairs[0].original.arms[0],2n,boot),/unconsumed prefix/);
 assert.equal(checkNextFormalArm(s1,[],manifest.pairs[0].original.arms[0],2n,boot),0);
 const reread=generateRehearsalManifest({sessionId:'fixture',gitRevision:manifest.gitRevision,frozen,
  arms:[{scenario:'S1',arm:'H'}]});
 validateCollectionPlan('qualification',reread);
 const originalBatch=batch(original,'S1');
 validateFormalBatch(originalBatch,approval,original,2n,boot);
});

test('formal successor requires specific historical disposition, roots, retained head and observer namespace',()=>{
 const p=formalSuccessor, repo='/fixture', evidence='/home/sree_odin/health-aware-deployment-evidence';
 const candidate=join(repo,'experiments/results',p.originalCollection);
 const commitments=join(evidence,p.originalCollection+'-commitments'), observer=join(commitments,p.originalCollection);
 const oldPaths=[candidate,commitments,join(evidence,p.originalCollection+'-backup')];
 const records={[p.dispositionPath]:scope.dispositionSha256,[join(observer,'commitments/000000000005.json')]:p.originalHeadSha256};
 const profile={records,historical:Object.fromEntries(oldPaths.map(path=>[path,{}])),roots:oldPaths.map(path=>({path})),
  observerRoots:[observer],absent:['/tmp/workflow-comparison-formal-01-reports']};
 verifySuccessorSettlementScope(profile,repo,scope);
 for(const changed of [{...profile,records:{}},{...profile,observerRoots:[]},{...profile,historical:{}},
  {...profile,roots:[]},{...profile,absent:[]}])
   assert.throws(()=>verifySuccessorSettlementScope(changed,repo,scope),/lacks exact preserved/);
 const record={schema:'formal-successor-disposition/v1',status:'permanently_discontinued',
  originalCollection:p.originalCollection,originalRevision:p.originalRevision,originalManifestSha256:p.originalManifestSha256,
  originalHead:p.originalHead,originalHeadSha256:p.originalHeadSha256,successorCollection:p.collection,
  plannedPairs:24,originalStarts:2,provenanceShortfalls:1,pairedCredit:0,originalExecutionProhibited:true,
  retainsFailedReset:true,retainsPartialSeal:true,retainsHistoricalHold:true,settlementEvidenceSha256:'e'.repeat(64)};
 validateFormalSuccessorDisposition(record);
 for(const drift of [{originalStarts:0},{pairedCredit:1},{retainsPartialSeal:false},{originalExecutionProhibited:false},{originalHead:'x'}])
   assert.throws(()=>validateFormalSuccessorDisposition({...record,...drift}),/Unapproved original/);
});
