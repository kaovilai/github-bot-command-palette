'use strict';
// Unit tests for pure, top-level helper functions in content.js.
//
// content.js's main body is an async IIFE that immediately touches
// `document`/`chrome` on load, so (unlike background.js/config-manager.js)
// there's no existing harness that vm-executes the whole file. Functions
// declared *outside* that IIFE (alongside CHECKS_SECTION_SELECTOR etc.) have
// no such dependencies, so they're extracted and eval'd in isolation instead —
// a much smaller lift than building a full DOM+chrome mock for the file.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const fs = require('node:fs');

const contentJs = fs.readFileSync(path.resolve(__dirname, '..', 'content.js'), 'utf8');

const startMarker = 'const ACTIONS_RUN_JOB_HREF_RE';
const endMarker = '\n(async () => {';
const startIdx = contentJs.indexOf(startMarker);
const endIdx = contentJs.indexOf(endMarker, startIdx);
assert.ok(startIdx !== -1 && endIdx !== -1,
  'expected to find parseActionsRunJobIds() between its own top-level const and the content-script IIFE');
const snippet = contentJs.slice(startIdx, endIdx);

const ctx = {};
vm.runInNewContext(snippet, ctx);
const { parseActionsRunJobIds, parseRehearsalCheckContext, computePresubmitContextShortName, findRehearsalJobMatch, findOwnRowAnchor, matchesJobSearch, matchesJobStatusFilter, buildJoinedCommandText, extractErrorLines, sanitizeLiveLogic, shouldHandleShortcutKey, parseOverrideDescription } = ctx;
assert.equal(typeof parseActionsRunJobIds, 'function', 'parseActionsRunJobIds should have been extracted');
assert.equal(typeof parseRehearsalCheckContext, 'function', 'parseRehearsalCheckContext should have been extracted');
assert.equal(typeof computePresubmitContextShortName, 'function', 'computePresubmitContextShortName should have been extracted');
assert.equal(typeof findRehearsalJobMatch, 'function', 'findRehearsalJobMatch should have been extracted');
assert.equal(typeof matchesJobSearch, 'function', 'matchesJobSearch should have been extracted');
assert.equal(typeof matchesJobStatusFilter, 'function', 'matchesJobStatusFilter should have been extracted');
assert.equal(typeof buildJoinedCommandText, 'function', 'buildJoinedCommandText should have been extracted');
assert.equal(typeof extractErrorLines, 'function', 'extractErrorLines should have been extracted');
assert.equal(typeof sanitizeLiveLogic, 'function', 'sanitizeLiveLogic should have been extracted');
assert.equal(typeof shouldHandleShortcutKey, 'function', 'shouldHandleShortcutKey should have been extracted');
assert.equal(typeof parseOverrideDescription, 'function', 'parseOverrideDescription should have been extracted');

// assert.deepEqual/deepStrictEqual also compares prototypes — an object
// returned from code run in a *different* vm context has a different
// Object.prototype (cross-realm), so it fails "same structure but not
// reference-equal" even when every field matches. Compare fields instead.
function assertIdsEqual(actual, expected) {
  assert.equal(actual.runId, expected.runId);
  assert.equal(actual.jobId, expected.jobId);
}

// Same cross-realm caveat as assertIdsEqual() above, for the other functions'
// return shapes.
function assertRehearsalContextEqual(actual, expected) {
  assert.equal(actual.org, expected.org);
  assert.equal(actual.repo, expected.repo);
  assert.equal(actual.branch, expected.branch);
  assert.equal(actual.shortName, expected.shortName);
}

function assertJobMatchEqual(actual, expected) {
  assert.equal(actual.jobName, expected.jobName);
  assert.equal(actual.ambiguous, expected.ambiguous);
  assert.equal(actual.count, expected.count);
}

test('parseActionsRunJobIds: extracts run and job IDs from a full check-row href', () => {
  const href = '/openshift/velero/actions/runs/31753380458/job/94624504231?pr=562';
  assertIdsEqual(parseActionsRunJobIds(href), { runId: '31753380458', jobId: '94624504231' });
});

test('parseActionsRunJobIds: works without a query string', () => {
  const href = '/openshift/velero/actions/runs/1/job/2';
  assertIdsEqual(parseActionsRunJobIds(href), { runId: '1', jobId: '2' });
});

test('parseActionsRunJobIds: works with an absolute URL', () => {
  const href = 'https://github.com/openshift/velero/actions/runs/1/job/2?pr=562';
  assertIdsEqual(parseActionsRunJobIds(href), { runId: '1', jobId: '2' });
});

test('parseActionsRunJobIds: returns null for a non-Actions link (e.g. a Prow deck URL)', () => {
  const href = 'https://prow.ci.openshift.org/view/gs/test-platform-results/pr-logs/pull/openshift_velero/562/pull-ci-openshift-velero-oadp-dev-images/2088042739290607616';
  assert.equal(parseActionsRunJobIds(href), null);
});

test('parseActionsRunJobIds: returns null for missing/empty input', () => {
  assert.equal(parseActionsRunJobIds(null), null);
  assert.equal(parseActionsRunJobIds(undefined), null);
  assert.equal(parseActionsRunJobIds(''), null);
});

// ── parseRehearsalCheckContext ──────────────────────────────────────────────

test('parseRehearsalCheckContext: parses a normal rehearsal check context', () => {
  const checkName = 'ci/rehearse/migtools/kubevirt-datamover-controller/oadp-1.6/e2e-test-aws';
  assertRehearsalContextEqual(parseRehearsalCheckContext(checkName), {
    org: 'migtools',
    repo: 'kubevirt-datamover-controller',
    branch: 'oadp-1.6',
    shortName: 'e2e-test-aws'
  });
});

test('parseRehearsalCheckContext: returns null for a non-rehearsal check name', () => {
  assert.equal(parseRehearsalCheckContext('ci/prow/images'), null);
  assert.equal(parseRehearsalCheckContext('tide'), null);
});

test('parseRehearsalCheckContext: a branch containing "/" still yields the true trailing shortname', () => {
  const checkName = 'ci/rehearse/org/repo/release/4.16/e2e-test-aws';
  assertRehearsalContextEqual(parseRehearsalCheckContext(checkName), {
    org: 'org',
    repo: 'repo',
    branch: 'release/4.16',
    shortName: 'e2e-test-aws'
  });
});

test('parseRehearsalCheckContext: returns null for missing/empty/non-string input', () => {
  assert.equal(parseRehearsalCheckContext(null), null);
  assert.equal(parseRehearsalCheckContext(undefined), null);
  assert.equal(parseRehearsalCheckContext(''), null);
  assert.equal(parseRehearsalCheckContext(42), null);
});

// ── computePresubmitContextShortName ────────────────────────────────────────
// Mirrors openshift/ci-tools pkg/rehearse/jobs.go's contextFor():
//   func contextFor(source *prowconfig.Presubmit) string {
//     if source.Context != "" {
//       return source.Context[strings.LastIndex(source.Context, "/")+1:]
//     }
//     return source.Name
//   }

test('computePresubmitContextShortName: uses the last "/"-segment of context when set', () => {
  assert.equal(computePresubmitContextShortName({ jobName: 'pull-ci-org-repo-branch-e2e-test-aws', context: 'ci/prow/e2e-test-aws' }), 'e2e-test-aws');
});

test('computePresubmitContextShortName: falls back to jobName when context is empty', () => {
  assert.equal(computePresubmitContextShortName({ jobName: 'pull-ci-org-repo-branch-unit', context: '' }), 'pull-ci-org-repo-branch-unit');
});

test('computePresubmitContextShortName: returns undefined for a missing entry', () => {
  assert.equal(computePresubmitContextShortName(null), undefined);
  assert.equal(computePresubmitContextShortName(undefined), undefined);
});

// ── findRehearsalJobMatch ────────────────────────────────────────────────────

test('findRehearsalJobMatch: returns the single matching entry\'s jobName', () => {
  const entries = [
    { jobName: 'pull-ci-org-repo-branch-e2e-test-aws', context: 'ci/prow/e2e-test-aws' },
    { jobName: 'pull-ci-org-repo-branch-unit', context: 'ci/prow/unit' }
  ];
  assertJobMatchEqual(findRehearsalJobMatch(entries, 'e2e-test-aws'), { jobName: 'pull-ci-org-repo-branch-e2e-test-aws' });
});

test('findRehearsalJobMatch: returns null when nothing matches', () => {
  const entries = [{ jobName: 'pull-ci-org-repo-branch-unit', context: 'ci/prow/unit' }];
  assert.equal(findRehearsalJobMatch(entries, 'e2e-test-aws'), null);
});

test('findRehearsalJobMatch: flags (rather than guesses) when more than one entry matches', () => {
  const entries = [
    { jobName: 'pull-ci-org-repo-branch-e2e-test-aws', context: 'ci/prow/e2e-test-aws' },
    { jobName: 'pull-ci-org-repo-branch-other-e2e-test-aws', context: 'some-other-prefix/e2e-test-aws' }
  ];
  assertJobMatchEqual(findRehearsalJobMatch(entries, 'e2e-test-aws'), { ambiguous: true, count: 2 });
});

test('findRehearsalJobMatch: returns null for empty/null entries or shortName', () => {
  assert.equal(findRehearsalJobMatch(null, 'e2e-test-aws'), null);
  assert.equal(findRehearsalJobMatch([], 'e2e-test-aws'), null);
  assert.equal(findRehearsalJobMatch([{ jobName: 'x', context: 'a/x' }], ''), null);
});


// ── findOwnRowAnchor ─────────────────────────────────────────────────────────
// Fake just enough DOM: a chain of nodes with parentElement and a style table.

function chain(styles) {
  // styles[0] is the starting element, last is the dialog (`stop`).
  // Entries may carry `tagName` alongside their computed style.
  const nodes = styles.map(({ tagName = 'DIV', ...style }, i) => ({ id: i, tagName, style, parentElement: null }));
  nodes.forEach((n, i) => { n.parentElement = nodes[i + 1] || null; });
  const getStyle = (el) => el.style;
  return { nodes, getStyle };
}

test('findOwnRowAnchor: block parent means no climbing', () => {
  const { nodes, getStyle } = chain([{ display: 'block' }, { display: 'block' }, { display: 'block' }]);
  assert.equal(findOwnRowAnchor(nodes[0], nodes[2], getStyle), nodes[0]);
});

test('findOwnRowAnchor: climbs past row-flex and display:contents parents', () => {
  // textarea -> inputWrapper (flex row) -> contents -> column container -> dialog
  const { nodes, getStyle } = chain([
    { display: 'block' },
    { display: 'flex', flexDirection: 'row' },
    { display: 'contents' },
    { display: 'flex', flexDirection: 'column' },
    { display: 'block' }
  ]);
  // textarea's parent is the row-flex wrapper (climb), whose parent is `contents` (climb),
  // whose parent is the column container (stop): anchor is the `contents` node's child chain end.
  assert.equal(findOwnRowAnchor(nodes[0], nodes[4], getStyle), nodes[2]);
});

test('findOwnRowAnchor: flex column parent is a valid row stack, no climbing', () => {
  const { nodes, getStyle } = chain([{ display: 'block' }, { display: 'flex', flexDirection: 'column' }, { display: 'block' }]);
  assert.equal(findOwnRowAnchor(nodes[0], nodes[2], getStyle), nodes[0]);
});

test('findOwnRowAnchor: inline-flex row (default direction) is climbed', () => {
  const { nodes, getStyle } = chain([{ display: 'block' }, { display: 'inline-flex', flexDirection: 'row' }, { display: 'block' }, { display: 'block' }]);
  assert.equal(findOwnRowAnchor(nodes[0], nodes[3], getStyle), nodes[1]);
});

test('findOwnRowAnchor: never climbs to or above the dialog', () => {
  const { nodes, getStyle } = chain([{ display: 'block' }, { display: 'flex', flexDirection: 'row' }, { display: 'flex', flexDirection: 'row' }]);
  // stop = nodes[2]; node[1]'s parent is the stop, so it must stay at nodes[1].
  assert.equal(findOwnRowAnchor(nodes[0], nodes[2], getStyle), nodes[1]);
});

test('findOwnRowAnchor: climbs out of a custom-element wrapper (slash-command-expander)', () => {
  // New review drawer: textarea -> fieldset -> <slash-command-expander> (display
  // inline, so the flex test alone would stop here) -> surface div -> dialog.
  // The bar must land before the custom element, not inside it.
  const { nodes, getStyle } = chain([
    { tagName: 'FIELDSET', display: 'block' },
    { tagName: 'SLASH-COMMAND-EXPANDER', display: 'inline' },
    { display: 'block' },
    { display: 'block' }
  ]);
  assert.equal(findOwnRowAnchor(nodes[0], nodes[3], getStyle), nodes[1]);
});

test('findOwnRowAnchor: custom-element climb still stops at the dialog', () => {
  const { nodes, getStyle } = chain([
    { tagName: 'FIELDSET', display: 'block' },
    { tagName: 'SLASH-COMMAND-EXPANDER', display: 'inline' },
    { display: 'block' }
  ]);
  // stop = the dialog (nodes[2]); the expander stays the anchor, so the bar is
  // inserted as the dialog's direct child before it.
  assert.equal(findOwnRowAnchor(nodes[0], nodes[2], getStyle), nodes[1]);
});

test('matchesJobSearch: compact query matches characters spread across the name', () => {
  // The reported case: typing "5.0cli" must surface "5.0-e2e-test-cli-aws".
  assert.equal(matchesJobSearch('5.0-e2e-test-cli-aws', '5.0cli'), true);
});

test('matchesJobSearch: compact query does not match unrelated jobs sharing the prefix', () => {
  // Same picker list the user saw — none of these contain c, l, i in order.
  for (const name of ['5.0-e2e-test-aws', '5.0-ci-index', '5.0-images', '5.0-virt-kdm-e2e-test-aws', '5.0-virt-nokdm-e2e-test-aws']) {
    assert.equal(matchesJobSearch(name, '5.0cli'), false, `${name} should not match "5.0cli"`);
  }
});

test('matchesJobSearch: plain substrings still match contiguously', () => {
  assert.equal(matchesJobSearch('5.0-e2e-test-cli-aws', 'cli-aws'), true);
  assert.equal(matchesJobSearch('5.0-e2e-test-cli-aws', 'e2e'), true);
});

test('matchesJobSearch: matching is case-insensitive', () => {
  assert.equal(matchesJobSearch('5.0-E2E-Test-CLI-aws', '5.0cli'), true);
});

test('matchesJobSearch: every whitespace-separated term must match', () => {
  assert.equal(matchesJobSearch('5.0-e2e-test-cli-aws', '5.0 cli'), true);
  assert.equal(matchesJobSearch('5.0-e2e-test-cli-aws', '5.0 nomatch'), false);
});

test('matchesJobSearch: quoted terms match as one phrase containing spaces', () => {
  assert.equal(matchesJobSearch('presubmit: e2e cli aws', '"e2e cli"'), true);
  assert.equal(matchesJobSearch('presubmit: e2e cli aws', '"cli e2e"'), false);
});

test('matchesJobSearch: quoted terms opt out of the fuzzy fallbacks', () => {
  assert.equal(matchesJobSearch('5.0-e2e-test-cli-aws', '"cli5.0"'), false);
  assert.equal(matchesJobSearch('5.0-e2e-test-cli-aws', '"5.0cli"'), false);
});

test('matchesJobSearch: quoted phrases must stay contiguous, not just in order', () => {
  // Both words are present and in order here, but separated — the phrase
  // query must not fall back to subsequence matching.
  assert.equal(matchesJobSearch('presubmit: e2e unrelated cli aws', '"e2e cli"'), false);
});

test('matchesJobSearch: reversed fragments match as an unordered character set', () => {
  assert.equal(matchesJobSearch('5.0-e2e-test-cli-aws', 'cli5.0'), true);
  assert.equal(matchesJobSearch('5.0-e2e-test-cli-aws', 'cli50'), true);
});

test('matchesJobSearch: unordered fallback still needs every character present', () => {
  assert.equal(matchesJobSearch('5.0-e2e-test-cli-aws', 'cli5.0x'), false);
});

test('matchesJobSearch: unordered fallback is skipped for 1-2 character terms', () => {
  // "sa" is not a substring of "aws-test" and appears out of order; matching
  // it anyway would make nearly every job match a two-key query.
  assert.equal(matchesJobSearch('aws-test', 'sa'), false);
  assert.equal(matchesJobSearch('aws-test', 'saw'), true);
});

test('matchesJobSearch: empty or whitespace-only query matches everything', () => {
  assert.equal(matchesJobSearch('anything', ''), true);
  assert.equal(matchesJobSearch('anything', '   '), true);
});

// ── matchesJobStatusFilter ──────────────────────────────────────────────────

test('matchesJobStatusFilter: all matches every job', () => {
  assert.equal(matchesJobStatusFilter({ status: 'failed' }, 'all'), true);
  assert.equal(matchesJobStatusFilter({ status: 'pending' }, 'all'), true);
  assert.equal(matchesJobStatusFilter({ status: 'passed' }, 'all'), true);
  assert.equal(matchesJobStatusFilter({ status: 'passed', overriddenBy: 'alice' }, 'all'), true);
});

test('matchesJobStatusFilter: failed matches failed and overridden jobs', () => {
  assert.equal(matchesJobStatusFilter({ status: 'failed' }, 'failed'), true);
  // Prow reports overridden checks as green, but the job itself failed —
  // selecting "failed tests" must include them.
  assert.equal(matchesJobStatusFilter({ status: 'passed', overriddenBy: 'alice' }, 'failed'), true);
  assert.equal(matchesJobStatusFilter({ status: 'pending' }, 'failed'), false);
  assert.equal(matchesJobStatusFilter({ status: 'passed' }, 'failed'), false);
});

test('matchesJobStatusFilter: pending matches only pending jobs', () => {
  assert.equal(matchesJobStatusFilter({ status: 'pending' }, 'pending'), true);
  assert.equal(matchesJobStatusFilter({ status: 'failed' }, 'pending'), false);
  assert.equal(matchesJobStatusFilter({ status: 'passed' }, 'pending'), false);
});

test('matchesJobStatusFilter: passed excludes overridden jobs', () => {
  assert.equal(matchesJobStatusFilter({ status: 'passed' }, 'passed'), true);
  assert.equal(matchesJobStatusFilter({ status: 'passed', overriddenBy: 'alice' }, 'passed'), false);
  assert.equal(matchesJobStatusFilter({ status: 'failed' }, 'passed'), false);
});

test('matchesJobStatusFilter: unknown filter value matches everything', () => {
  assert.equal(matchesJobStatusFilter({ status: 'failed' }, 'bogus'), true);
  assert.equal(matchesJobStatusFilter({ status: 'failed' }, ''), true);
});

// ── buildJoinedCommandText ───────────────────────────────────────────────────
// Mirrors how Prow's cherrypicker parses a comment
// (cmd/external-plugins/cherrypicker, parseComment): every line matching
// `^/cherry-pick\s+(.+)$` becomes one independent target branch, and within a
// line only the FIRST token is picked — the rest are chain branches carried
// forward in the new PR's body. So:
//   one command per line  → parallel cherry-pick PRs
//   one space-joined line → sequential chain, one branch per merge

test('buildJoinedCommandText: default joinMode posts one command per branch (parallel)', () => {
  assert.equal(
    buildJoinedCommandText('/cherry-pick {input}', ['release-1.17', 'release-1.16'], ''),
    '/cherry-pick release-1.17\n/cherry-pick release-1.16'
  );
});

test('buildJoinedCommandText: single-command join space-joins into one chain command', () => {
  // Prow picks release-1.17 now; release-1.16/1.15 ride in the new PR's body.
  assert.equal(
    buildJoinedCommandText('/cherry-pick {input}', ['release-1.17', 'release-1.16', 'release-1.15'], 'single-command'),
    '/cherry-pick release-1.17 release-1.16 release-1.15'
  );
});

test('buildJoinedCommandText: comma join is for /jira backport', () => {
  assert.equal(
    buildJoinedCommandText('/jira backport {input}', ['oadp-1.6', 'oadp-1.5'], 'single-command-comma'),
    '/jira backport oadp-1.6,oadp-1.5'
  );
});

test('buildJoinedCommandText: comma join refuses names containing a comma', () => {
  // A comma inside a name can't be expressed in a comma-joined argument —
  // null lets the picker keep the dialog open and alert instead of posting
  // an ambiguous command.
  assert.equal(
    buildJoinedCommandText('/jira backport {input}', ['a,b', 'c'], 'single-command-comma'),
    null
  );
});

test('buildJoinedCommandText: empty selection yields null (nothing to post)', () => {
  assert.equal(buildJoinedCommandText('/cherry-pick {input}', [], ''), null);
  assert.equal(buildJoinedCommandText('/cherry-pick {input}', undefined, 'single-command'), null);
});

test('buildJoinedCommandText: single selection is identical in both modes', () => {
  assert.equal(buildJoinedCommandText('/cherry-pick {input}', ['release-1.17'], ''), '/cherry-pick release-1.17');
  assert.equal(buildJoinedCommandText('/cherry-pick {input}', ['release-1.17'], 'single-command'), '/cherry-pick release-1.17');
});

test('buildJoinedCommandText: unrecognized joinMode yields null instead of a newline fallback', () => {
  // 'choose' must be resolved by the picker (Chain-picks toggle) before it
  // reaches this helper; if it (or any unknown value) leaks through, refuse
  // rather than silently posting one-command-per-branch — the profile asked
  // for a different shape of submission.
  assert.equal(buildJoinedCommandText('/cherry-pick {input}', ['release-1.17', 'release-1.16'], 'choose'), null);
  assert.equal(buildJoinedCommandText('/cherry-pick {input}', ['release-1.17'], 'typo-mode'), null);
});

test('picker submit treats a null join result as refusal only when comment selections exist', () => {
  // Regression guard (Copilot): when every selection routes to GitHub
  // Actions reruns, `names` is empty and buildJoinedCommandText returns
  // null for the empty list — the submit must NOT abort there, or queued
  // reruns are silently canceled. Only a refusal WITH selections (an
  // unknown joinMode) alerts and returns.
  assert.match(contentJs, /if \(!cmdText && names\.length > 0\) \{/);
});


// ── extractErrorLines (inline failure-log grep panel) ───────────────────────

test('extractErrorLines: matches failure-looking lines with 1-based line numbers', () => {
  const log = [
    'INFO starting build',
    'INFO pulling image',
    'ERRO build failed: exit status 1',
    'some context line',
    'panic: runtime error: invalid memory address'
  ].join('\n');
  const matches = extractErrorLines(log);
  assert.deepEqual([...matches.map(m => m.line)], [3, 5]);
  assert.match(matches[0].text, /ERRO build failed/);
  assert.match(matches[1].text, /panic:/);
});

test('extractErrorLines: is case-insensitive and covers ginkgo/go/make/k8s markers', () => {
  const log = [
    '[Fail] OADP backup [It] should restore',
    'make: *** [Makefile:42: test-e2e] Error 1',
    'Error from server (NotFound): configmaps "config" not found',
    'context deadline exceeded',
    'E1107 01:02:03.123456 1 controller.go:123] failed to sync'
  ].join('\n');
  const matches = extractErrorLines(log);
  assert.equal(matches.length, 5);
});

test('extractErrorLines: keeps the last N matches (failures cluster at the log tail)', () => {
  const lines = [];
  for (let i = 1; i <= 10; i++) lines.push(`error: boom ${i}`);
  const matches = extractErrorLines(lines.join('\n'), null, 3);
  assert.deepEqual([...matches.map(m => m.text)], ['error: boom 8', 'error: boom 9', 'error: boom 10']);
});

test('extractErrorLines: ignores malformed patterns, empty input, and non-matching text', () => {
  assert.deepEqual([...extractErrorLines('', null, 10)], []);
  assert.deepEqual([...extractErrorLines(null, null, 10)], []);
  assert.deepEqual([...extractErrorLines('all good\nnothing wrong', ['[unclosed'], 10)], []);
  assert.deepEqual([...extractErrorLines('FAIL hard', ['\\bFAIL\\b'], 10).map(m => m.line)], [1]);
});

test('extractErrorLines: truncates very long matching lines', () => {
  const long = 'error: ' + 'x'.repeat(1000);
  const matches = extractErrorLines(long);
  assert.equal(matches.length, 1);
  assert.ok(matches[0].text.length <= 501);
});

// ── sanitizeLiveLogic (opt-in live-logic document) ──────────────────────────

test('sanitizeLiveLogic: keeps only whitelisted, well-formed fields', () => {
  const clean = sanitizeLiveLogic({
    version: 3,
    checksSectionSelector: 'section[aria-label="Checks"]',
    legacyCheckRowSelector: '.merge-status-list li',
    errorLinePatterns: ['\\bERRO\\b', '[unclosed', 42],
    maxErrorLines: 150,
    notes: 'tuned for ginkgo',
    evil: '<script>'
  });
  assert.equal(clean.version, 3);
  assert.equal(clean.checksSectionSelector, 'section[aria-label="Checks"]');
  assert.equal(clean.legacyCheckRowSelector, '.merge-status-list li');
  assert.deepEqual([...clean.errorLinePatterns], ['\\bERRO\\b']); // invalid + non-string dropped
  assert.equal(clean.maxErrorLines, 150);
  assert.equal(clean.notes, 'tuned for ginkgo');
  assert.equal(clean.evil, undefined);
});

test('sanitizeLiveLogic: clamps maxErrorLines and drops empty/oversized fields', () => {
  const clean = sanitizeLiveLogic({ version: 1, maxErrorLines: 999999, checksSectionSelector: 'x'.repeat(400) });
  assert.equal(clean.maxErrorLines, 2000);
  assert.equal(clean.checksSectionSelector, undefined);
});

test('sanitizeLiveLogic: rejects regexes with nested quantifiers (ReDoS guard)', () => {
  const clean = sanitizeLiveLogic({
    version: 1,
    errorLinePatterns: ['(a+)+$', '(\\w*)*', '(x+)+', '\\bERRO\\b']
  });
  // Only the safe pattern survives the shape check.
  assert.deepEqual([...clean.errorLinePatterns], ['\\bERRO\\b']);
});

test('sanitizeLiveLogic: rejects non-objects and returns null when nothing usable remains', () => {
  assert.equal(sanitizeLiveLogic(null), null);
  assert.equal(sanitizeLiveLogic([1, 2]), null);
  assert.equal(sanitizeLiveLogic('nope'), null);
  assert.equal(sanitizeLiveLogic({ evil: 1 }), null);
  assert.equal(sanitizeLiveLogic({ errorLinePatterns: [] }), null);
});

// ── shouldHandleShortcutKey ──────────────────────────────────────────────────

test('shouldHandleShortcutKey: false while focus is in editable page UI', () => {
  assert.equal(shouldHandleShortcutKey({ target: { tagName: 'INPUT' } }, false), false);
  assert.equal(shouldHandleShortcutKey({ target: { tagName: 'TEXTAREA' } }, false), false);
  assert.equal(shouldHandleShortcutKey({ target: { tagName: 'DIV', isContentEditable: true } }, false), false);
});

test('shouldHandleShortcutKey: false while any GHBCP overlay is open, even from a non-editable target', () => {
  // The text modal's close button is a plain <button> with focus — without
  // the overlay check, Alt+L while reading a failure log would post /lgtm.
  assert.equal(shouldHandleShortcutKey({ target: { tagName: 'BUTTON' } }, true), false);
  assert.equal(shouldHandleShortcutKey({ target: { tagName: 'BODY' } }, true), false);
});

test('shouldHandleShortcutKey: true for a normal page target with no overlay open', () => {
  assert.equal(shouldHandleShortcutKey({ target: { tagName: 'BUTTON' } }, false), true);
  assert.equal(shouldHandleShortcutKey({ target: { tagName: 'BODY' } }, false), true);
});

test('GHBCP_OVERLAY_SELECTOR covers every focusable GHBCP dialog, including the text modal', () => {
  // Top-level consts don't attach to the vm context object (only function
  // declarations do), so assert the selector's shape against the source.
  const m = contentJs.match(/const GHBCP_OVERLAY_SELECTOR = '([^']+)';/);
  assert.ok(m, 'GHBCP_OVERLAY_SELECTOR should be defined as a string constant');
  assert.ok(m[1].includes('.ghbcp-popover'));
  assert.ok(m[1].includes('.ghbcp-job-picker')); // also covers the payload picker
  assert.ok(m[1].includes('.ghbcp-text-modal-overlay'));
});

test('handleShortcut routes through shouldHandleShortcutKey with the overlay selector', () => {
  assert.match(contentJs, /shouldHandleShortcutKey\(e, !!document\.querySelector\(GHBCP_OVERLAY_SELECTOR\)\)/);
});

// ── parseOverrideDescription ────────────────────────────────────────────────

test('parseOverrideDescription: extracts the login from Prow\'s override description', () => {
  // GitHub renders the description as "— Overridden by <login>" (em dash).
  assert.equal(parseOverrideDescription(' — Overridden by kaovilai'), 'kaovilai');
  assert.equal(parseOverrideDescription('Overridden by octocat — BaseSHA:29d1b'), 'octocat');
});

test('parseOverrideDescription: accepts an @-prefixed mention and case variations', () => {
  assert.equal(parseOverrideDescription('overridden by @kaovilai'), 'kaovilai');
  assert.equal(parseOverrideDescription('OVERRIDDEN BY Kaovilai'), 'Kaovilai');
});

test('parseOverrideDescription: also finds the marker inside a row\'s aggregated text/title', () => {
  const title = 'ci/prow/5.0-virt-kdm-e2e-test-aws  Overridden by kaovilai  BaseSHA:29d17b3';
  assert.equal(parseOverrideDescription(title), 'kaovilai');
});

test('parseOverrideDescription: returns null for a normal check description', () => {
  assert.equal(parseOverrideDescription(' — Job succeeded. BaseSHA:29d17b3'), null);
  assert.equal(parseOverrideDescription('waiting for status to be reported'), null);
  assert.equal(parseOverrideDescription(''), null);
  assert.equal(parseOverrideDescription(null), null);
  assert.equal(parseOverrideDescription(undefined), null);
});
