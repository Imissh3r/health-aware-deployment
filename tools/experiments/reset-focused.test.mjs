import assert from 'node:assert/strict';
import test from 'node:test';
import { remainingResetMs, verifyResetRoute } from './run-formal-healthy-release.mjs';

const stable = {http_status:200,version:'1.0.0'};
const wrong = {http_status:200,version:'2.0.0'};
const timeout = {http_status:null,version:null,error_category:'timeout'};

function fixture(responses, { driftAt, delayMs = 10 } = {}) {
  let clock = 0n, checked = 0, i = 0;
  const probes = [], boundedTimeout = [];
  const run = () => verifyResetRoute({
    now:()=>clock, deadline:5_000_000_000n, probes,
    wait:async at=>{clock=at;},
    checkRoute:async ()=>{ if (++checked === driftAt) throw new Error('routing drift'); },
    observe:async limit=>{
      boundedTimeout.push(limit);
      const response=responses[i++] ?? timeout;
      clock += BigInt(delayMs) * 1_000_000n;
      return response;
    }
  });
  return {run,probes,boundedTimeout,clock:()=>clock};
}

test('post-window reset accepts only a fresh streak of three stable observations',async ()=>{
  const {run,probes}=fixture([stable,wrong,timeout,stable,stable,stable]);
  assert.deepEqual(await run(),stable);
  assert.deepEqual(probes.map(p=>[p.http_status,p.version,p.error_category]),
    [[200,'1.0.0',null],[200,'2.0.0',null],[null,null,'timeout'],
      [200,'1.0.0',null],[200,'1.0.0',null],[200,'1.0.0',null]]);
  for(let i=1;i<probes.length;i++)assert.equal(BigInt(probes[i].started_ns)-BigInt(probes[i-1].completed_ns),200_000_000n);
});

test('post-window reset refuses ownership, configuration or binding drift before another probe',async ()=>{
  const {run,probes}=fixture([stable,stable,stable],{driftAt:2});
  await assert.rejects(run,/routing drift/); assert.equal(probes.length,1);
});

test('post-window reset times out without a streak and retains failed probes',async ()=>{
  const {run,probes,clock,boundedTimeout}=fixture([],{delayMs:100});
  await assert.rejects(run,/within the reset deadline/);
  assert(probes.length>0&&probes.every(p=>p.error_category==='timeout'));
  assert(clock()<=5_000_000_000n);
  assert(boundedTimeout.every(x=>x>0&&x<=1000));
});

test('post-window reset refuses a third stable response returned after its deadline',async ()=>{
  const {run,probes}=fixture([stable,stable,stable],{delayMs:1600});
  await assert.rejects(run,/within the reset deadline/);
  assert.equal(probes.length,3);
  assert(BigInt(probes[2].completed_ns)>5_000_000_000n);
});

test('post-window reset shares one deadline across route, workload, candidate and final route checks', async () => {
  let clock = 0n;
  const now = () => clock;
  const deadline = 5_000_000_000n;
  const probes = [];
  const routeBudgets = [];
  const checkRoute = async () => {
    routeBudgets.push(remainingResetMs(now, deadline));
    clock += 800_000_000n;
  };
  await verifyResetRoute({ now, wait: async at => { clock = at; }, deadline, checkRoute, probes,
    observe: async () => { clock += 300_000_000n; return stable; } });
  assert.deepEqual(routeBudgets, [5000, 3700, 2400]);
  assert.equal(remainingResetMs(now, deadline), 1300); // candidate fault check
  clock += 600_000_000n;
  assert.equal(remainingResetMs(now, deadline), 700); // candidate readiness check
  clock += 700_000_000n;
  await assert.rejects(checkRoute, /deadline expired/);
  assert.equal(clock, deadline);
  assert.equal(routeBudgets.length, 3); // no final I/O starts at expiry
});
