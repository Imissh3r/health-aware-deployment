# Workflow comparison evidence audit and analysis

The WP5 analyzer reads an existing WP4 collection. Use a quiescent collection at its recorded path because WP4 stores absolute arm evidence paths. The analyzer imports WP4's read-only inspector and the approved Driver V1 CSV parser and client classifier. It has no collection or deployment command.

```sh
node tools/experiments/analyze-workflow-collection.mjs audit /path/to/collection
node tools/experiments/analyze-workflow-collection.mjs inspect /path/to/collection
node tools/experiments/analyze-workflow-collection.mjs report /path/to/collection --out /path/to/new-report
```

The output directory must be new and outside the collection, with an existing parent. A report can be written for incomplete or blocked input. The CLI exits nonzero for a collection integrity block or detected trial integrity issue. Verify the evidence store before publishing formal results. Reports label WP4 fixture mode as synthetic and do not consume pilot or Frozen V1 inputs.

## Evidence checks

The audit regenerates the seeded manifest via WP4, validates the numbered ledger and replays its start, outcome, replacement and reconciliation rules. It checks canonical trial evidence paths and rejects symlinks in inspected evidence paths. It compares each terminal ledger outcome with its on-disk summary, checks runner identity and environment fields, traces referenced events, checks observer streak and monitor timing sources, and compares controller deployment stdout with the recorded outcome. It hashes the raw Driver V1 artifacts against the classifier's references, checks the start notification against the final clock metadata, compares Driver Git provenance when present, and replays the approved client classifier. The audit checks the Compose digest when its referenced snapshot is available in the collection. External or opaque references are reported as unverifiable and are never followed.

A hash computed during analysis describes the bytes read. A `verified` artifact has a matching recorded digest. `missing`, `inconsistent`, and `corrupted` identify absence, contradictory records and invalid or hash-mismatched bytes respectively. `unverifiable` identifies provenance without an independent recorded digest. Relationship checks can corroborate an artifact with no independently published hash. Historical and unverified inputs retain their original per-trial consistency checks. Approved modern replay verifies the approved scope, executable source, environment observation and committed artifact identities against separately supplied expectations.

`not_produced` identifies the two absent Driver artifacts of a corroborated S3 preflight failure. WP5 requires the original linked terminal outcome and matching invalid summary, the runner's ordered preflight failure, stage-not-reached, settlement and unsuccessful clock-check events, and the canonical classifier references with null digests and recorded ENOENT errors. Driver invocation before a startup notification, conflicting lifecycle evidence, unexpected stage artifacts and unsafe paths receive ordinary integrity checks. Existing files without a bound digest remain unverifiable.

An intact pre-Driver invalid attempt exits zero if there is no separate integrity failure. The trial audit reports `classifierReplay: not_run_pre_driver` and an unverified Driver clock. Metrics have status `invalid` and reason `preflight_failed_before_driver`, without numeric values. This technical invalidity is separate from scenario-defined inapplicability. Historical reset status and `nextArmAllowed` describe the original outcome. Ledger annotations and effective collection state describe subsequent reconciliation or an unresolved hold. Reconciliation is unnecessary to audit the expected absence and never makes an invalid attempt eligible.

The older `formal-trial-classifier.mjs` and bundle utilities describe the separate Frozen V1 study. Their timing, study arm and validity rules cannot be applied to this collection. WP5 replays `workflow-client-classifier.mjs` and preserves the workflow runners' validity records.

## Analysis rules

- Every planned arm and authorized attempt remains in the inventory. Only the current round can supply a matched observation. Valid adverse outcomes qualify. An unresolved round, a technically invalid arm, or an evidence conflict excludes the pair. A retained `needs_review` arm can contribute when the recorded issues are limited to identified measurement domains and independent checks support the metric. Free-form operator reasons and evidence references stay in the source ledger.
- S1 includes sampled client disruption, failed requests and the certified sustained candidate milestone. S2 keeps C's deployment-origin alert and end-to-end recovery endpoints separate from H prevention. Unexpected H promotion and recovery are visible as supporting outcomes. S3 uses the fault acknowledgment origin, keeps signed write-bracket offsets when detection is origin-uncertain, and reports failure to reach the fault stage separately. Its deployment milestone is pre-fault supporting evidence.
- The approved client classifier determines cohort membership, failure episodes and milestone certification. When a recorded intervention overlaps the trace, the analyzer reruns the classifier with the intervention barrier after checking the originally stored result. Early primary intervention excludes the affected arm; late cleanup cannot count as workflow recovery. Right-censored episode bounds, late milestones, and uncertain clock bounds remain separate from exact primary results.
- Supporting `detectionEvidence` identifies the H locked confirmation or the C external alert. It keeps occurrence, receipt when recorded, original source references and the declared uncertainty or cutoff classification separate. The legacy `lockDetection` field remains for H and is null for C. Consumers of the former C value should use `detectionEvidence.classification`. Primary endpoints and calculations are unchanged.
- Supporting `restoration` distinguishes normal workflow outcomes, refusals, termination without a recorded rollback and unavailable outcomes. H monitor reports are checked against the event stream and deployment owner and exposed in record order. `restoreOutcome` selects a scalar H result only when exactly one rollback result is recorded; the report retains all linked results when there are several. C uses the linked conventional return. Client recovery, cleanup and reset never supply a normal workflow outcome.
- A certified supplementary late recovery can appear with insufficient primary evidence. The report retains the original classification and `primaryAbsenceEstablished` flag without supplying a primary duration or declaring definite primary non-recovery.
- Numeric differences are C minus H within one accepted round and scenario. Exact observations contribute to point summaries. Compatible clock-bounded endpoints also produce paired bounds, without imputing a midpoint. Each group reports median, min/max, quartiles and IQR using linear interpolation at `(n - 1) * p`. Unpaired usable values and categorical counts remain visible. S3 reports all assigned arms separately from fault-acknowledged arms with adequate recovery evidence in accepted rounds.

## Report files

| File | Contents |
| --- | --- |
| `integrity.json` | Artifact hashes and statuses, detected conflicts, ledger state and operator annotation references by ledger sequence |
| `inventory.json` | All pairs, rounds and arm histories, selection reasons, six metric dispositions and supporting evidence references |
| `matched-pairs.json` | Scenario flows, exact and bounded comparisons, descriptive statistics, categorical counts and S3 denominators |
| `provenance.json` | Manifest identity, seed, environment digests, analysis Git revision and source hashes, analysis timestamp, selection rules and limitations |
| `summary.md` | Human-readable descriptive summary |

The API accepts an explicit analysis Git revision and ISO timestamp for reproducibility tests. The CLI supplies those generation fields from Git and the current time. Report paths within the evidence are collection-relative, and raw controller output, notes, hostnames, and environment values are omitted.

## Remaining collection gates

Gate D must rehearse audit ingestion on actual runner output and confirm prospective clock evidence, intervention logging, environment snapshot capture and finalization across cleanup and recovery branches. Approved replay uses separately retained expectations and an explicitly approved relocation mapping when applicable. An unresolved metric review cannot establish formal eligibility. An unverifiable provenance report cannot serve as a freeze certification.

## Rehearsal reports

WP5 accepts the dedicated WP4 `rehearsal` manifest and ledger. The `audit`, `inspect`, and `report` commands work with that directory at its recorded location. Rehearsal reports identify the nonformal session in the heading and provenance, and use `rehearsal-arms.json` for the individual inventory, metrics, outcomes, and safety state. They omit formal pair artifacts. Rehearsal trials are excluded from formal paired analysis even when the selected arms happen to include both workflows.

## Runtime lifecycle and diagnostics

New conventional traces retain a linked delay schedule, successful wait completion or wait failure, refusal or restoration invocation, and return. Expiry is an observed monotonic timestamp at or after the deadline. Its offset from the computed deadline is explicit. Expiry, invocation and return are attributed independently against the exclusive cutoff. An older trace with only the schedule and invocation has `legacy_not_recorded` expiry evidence. WP5 does not derive expiry from either of those events.

New lifecycle summaries separate the prospective trigger limit from actual parent closure, monitor stop requests, and observed worker enforcement. The historical S3 `trigger_admission_end_ns` represented a limit. A historical report without the new lifecycle evidence has null lifecycle support. Driver drain bounds and final-slot evidence remain separate from process exit and the operation settlement deadline. A matched client outcome cannot establish reset or settled ownership.

Structured diagnostics enrich the existing preflight `runner_error` event without adding an event to the pre-Driver failure sequence. Fields are bounded to the check or endpoint role, known deadline, expected and observed status/version, observed elapsed time, error category and failed predicate. Unavailable properties remain null. Response bodies, arbitrary error text and stderr are not diagnostic fields. The original five-event historical shape and Package A expected-absence criteria continue to apply.

### Approved offline replay and reports

An approved replay verifies the expected commitment head, the final admission
gate sample for completed trials, and epochs derived from the retained material
facts. The existing eligibility and aggregation checks use the verified trial
evidence. Final formal certification also requires the separately expected
closure and complete eligible scope. Verified qualification reports serialize
individual metrics and supporting fields in `qualification-arms.json` and
exclude these arms from formal statistics. Synthetic reports are identified as
test evidence. Historical rehearsal output keeps its existing file layout.

Separately retained researcher-controlled commitments support procedural
consistency and evidence-integrity verification. They do not constitute
independent witnessing or protection against deliberate replacement of all
researcher-controlled copies.
