// GitHub Bot Command Palette — Content Script

// Shared selectors used by both scrapeCheckNames() and injectCheckButtons()
// to keep status detection and DOM queries consistent in one place.
const CHECKS_SECTION_SELECTOR = 'section[aria-label="Checks"]';

// New GitHub Overview UI (Labs "new PR experience"): checks are no longer in
// section[aria-label="Checks"] — they live inside expandable groups under the
// "Merge status" card. Each group is a [role="group"] with heading
// "failing checks" / "successful checks", containing [role="listitem"] rows
// with a heading link. This selector is deliberately broad: the groups are
// lazy-mounted only after the user expands the card, so every candidate is
// scraped when present and deduped by name.
const NEW_OVERVIEW_CHECK_ROW_SELECTOR =
  'region [role="listitem"], ' +
  '[role="group"] [role="listitem"], ' +
  '[aria-label="failing checks"] [role="listitem"], ' +
  '[aria-label="successful checks"] [role="listitem"], ' +
  'region li, ' +
  '[data-testid="check-row"], ' +
  '[data-testid="merge-status-check"]';
const NEW_OVERVIEW_CHECK_NAME_SELECTOR =
  'h4 a, h3 a, [role="heading"] a, a.Link--primary, a[href*="prow.ci.openshift.org"], a[href*="check_run_id"], ' +
  '.status-actions a, .merge-status-item a, .text-bold';

// Monotonic counter for generating unique ARIA label IDs within the page,
// avoiding the (unlikely but non-zero) collision risk of Math.random().
let _ghbcpGroupIdCounter = 0;
const LEGACY_CHECK_ROW_SELECTOR =
  '.merge-status-list .merge-status-item, ' +
  '.js-merge-status-check-item, ' +
  '.merge-status-list li';

// Matches a GitHub Actions run/job link, e.g.
// "/openshift/velero/actions/runs/31753380458/job/94624504231?pr=562".
const ACTIONS_RUN_JOB_HREF_RE = /\/actions\/runs\/(\d+)\/job\/(\d+)/;

// ── Failure-log grep patterns ───────────────────────────────────────────────
// Regex *source* strings (not RegExp objects) for the inline "failure log
// errors" panel: the defaults below, overridable at runtime by the opt-in
// live-logic document so new noisy/quiet patterns ship without a release.
// Deliberately conservative — this is a "what went wrong" skim, not a full
// log index; every pattern is matched case-insensitively.
const DEFAULT_ERROR_LINE_PATTERNS = [
  '\\bERRO\\b',                       // ci-operator / klog error lines
  '^E\\d{4} \\d{2}:\\d{2}:\\d{2}',    // klog "E1107 01:02:03 ..." errors
  '\\bFATAL\\b',
  '\\bpanic:',
  '^\\s*error:',
  '\\bError from server\\b',          // kubectl API errors
  '\\[Fail\\]',                       // ginkgo
  '\\bFAIL(ED|URE)?\\b',              // go test / make
  '\\bmake(\\[\\d+\\])?: \\*\\*\\*',
  '\\btimed out\\b',
  '\\bcontext deadline exceeded\\b',
  '\\bexit status [1-9]',
  '\\bOOMKilled\\b',
  '\\bCrashLoopBackOff\\b',
  '\\bImagePullBackOff\\b',
  '\\bErrImagePull\\b'
];
const MAX_ERROR_LINES_DEFAULT = 300;

/**
 * Grep a log for failure-looking lines. Scans the whole text but keeps only
 * the last `maxLines` matches (failures cluster at the end of CI logs, and a
 * 100k-line build log would otherwise flood the panel).
 * @param {string} text - Full log text.
 * @param {string[]} [patterns] - Regex source strings; defaults to DEFAULT_ERROR_LINE_PATTERNS.
 * @param {number} [maxLines] - Cap on returned matches.
 * @returns {{line: number, text: string}[]} 1-based line numbers + (long lines truncated).
 */
function extractErrorLines(text, patterns, maxLines) {
  const out = [];
  if (typeof text !== 'string' || !text) return out;
  const sources = (Array.isArray(patterns) && patterns.length > 0) ? patterns : DEFAULT_ERROR_LINE_PATTERNS;
  const regexes = [];
  for (const src of sources) {
    if (typeof src !== 'string') continue;
    try {
      regexes.push(new RegExp(src, 'i'));
    } catch (e) {
      // ignore malformed pattern (also guards against a bad live-logic doc)
    }
  }
  if (regexes.length === 0) return out;
  const limit = Math.max(1, Math.min(2000, typeof maxLines === 'number' ? maxLines : MAX_ERROR_LINES_DEFAULT));
  const lines = text.split('\n');
  // Bound the work: match against at most the first 500 chars of each line
  // and stop after ~250ms, so a pathological (live-supplied) pattern or a
  // giant log can't freeze the tab. Matches are still collected from the
  // tail of the log because the cap keeps the last `limit` of them.
  const deadline = Date.now() + 250;
  for (let i = 0; i < lines.length; i++) {
    if ((i & 1023) === 0 && Date.now() > deadline) break;
    const line = lines[i];
    if (!line) continue;
    const probe = line.length > 500 ? line.slice(0, 500) : line;
    if (!regexes.some(re => re.test(probe))) continue;
    out.push({ line: i + 1, text: probe.length < line.length ? probe + '…' : line });
    if (out.length > limit) out.shift();
  }
  return out;
}

/**
 * Validate and whitelist the opt-in live-logic document fetched from the
 * static site. Only known, data-only fields are accepted; selectors and
 * patterns are length-capped, regexes are compile-checked, obvious
 * catastrophic-backtracking shapes are rejected, and unknown keys are
 * dropped. Returns null when nothing usable remains.
 * @param {*} raw - Parsed JSON from the live-logic endpoint.
 * @returns {{version?: number, checksSectionSelector?: string, legacyCheckRowSelector?: string, errorLinePatterns?: string[], maxErrorLines?: number, notes?: string}|null}
 */
function sanitizeLiveLogic(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  if (typeof raw.version === 'number' && isFinite(raw.version)) out.version = raw.version;
  const selector = (v, max) => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null);
  const checks = selector(raw.checksSectionSelector, 300);
  if (checks) out.checksSectionSelector = checks;
  const legacy = selector(raw.legacyCheckRowSelector, 500);
  if (legacy) out.legacyCheckRowSelector = legacy;
  if (Array.isArray(raw.errorLinePatterns)) {
    const patterns = [];
    for (const p of raw.errorLinePatterns.slice(0, 50)) {
      if (typeof p !== 'string' || p.length === 0 || p.length > 300) continue;
      // Cheap ReDoS guard: reject the classic nested-quantifier shapes
      // (e.g. (a+)+, (a*)*) that blow up on long log lines.
      if (/\([^()]*[+*][^()]*\)[+*{]/.test(p)) continue;
      try {
        new RegExp(p); // compile check only
        patterns.push(p);
      } catch (e) {
        // drop invalid pattern
      }
    }
    if (patterns.length > 0) out.errorLinePatterns = patterns;
  }
  if (typeof raw.maxErrorLines === 'number' && isFinite(raw.maxErrorLines)) {
    out.maxErrorLines = Math.min(2000, Math.max(10, Math.floor(raw.maxErrorLines)));
  }
  const notes = selector(raw.notes, 300);
  if (notes) out.notes = notes;
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Extract the workflow run ID and job ID from a check row's own link. These
 * are the IDs the GitHub Actions rerun REST API needs
 * (`POST /repos/{repo}/actions/jobs/{jobId}/rerun`) — already present in the
 * DOM, so no extra API call is needed to resolve them. Pure function, no
 * chrome/DOM globals touched — kept top-level (outside the content-script
 * IIFE) so it's trivial to test in isolation.
 * @param {string|null|undefined} href - A check row's anchor href (relative or absolute).
 * @returns {{runId: string, jobId: string}|null} The parsed IDs, or null if `href` isn't an Actions run/job link.
 */
function parseActionsRunJobIds(href) {
  if (!href) return null;
  const match = href.match(ACTIONS_RUN_JOB_HREF_RE);
  return match ? { runId: match[1], jobId: match[2] } : null;
}

// Matches a pj-rehearse rehearsal check's GitHub status context:
// "ci/rehearse/<org>/<repo>/<branch>/<shortname>". Branch is captured
// greedily so a branch name containing "/" still leaves the last group as
// the true shortname (the tail after the LAST "/", per openshift/ci-tools
// pkg/rehearse/jobs.go's makeRehearsalPresubmit(), which builds this exact
// context as `ci/rehearse/${org}/${repo}/${branch}/${shortName}`).
const REHEARSAL_CONTEXT_RE = /^ci\/rehearse\/([^/]+)\/([^/]+)\/(.+)\/([^/]+)$/;

/**
 * Parse a rehearsal check's GitHub status context into its components.
 * Pure function, no chrome/DOM globals touched.
 * @param {string} checkName
 * @returns {{org: string, repo: string, branch: string, shortName: string}|null}
 */
function parseRehearsalCheckContext(checkName) {
  if (typeof checkName !== 'string') return null;
  const m = checkName.match(REHEARSAL_CONTEXT_RE);
  return m ? { org: m[1], repo: m[2], branch: m[3], shortName: m[4] } : null;
}

/**
 * Mirrors openshift/ci-tools pkg/rehearse/jobs.go's contextFor(): a
 * presubmit's rehearsal shortname is the last "/"-segment of its real
 * Context field, or its Name if Context is empty:
 *   func contextFor(source *prowconfig.Presubmit) string {
 *     if source.Context != "" {
 *       return source.Context[strings.LastIndex(source.Context, "/")+1:]
 *     }
 *     return source.Name
 *   }
 * `entry` is one of handleGetPresubmitJobs()'s returned job objects
 * ({name, jobName, context, always_run, optional}) — `jobName` is the raw
 * YAML `name:` field (source.Name in Go); `context` is the raw YAML
 * `context:` field (source.Context in Go).
 * @param {Object} entry
 * @returns {string|undefined}
 */
function computePresubmitContextShortName(entry) {
  if (!entry) return undefined;
  return entry.context ? entry.context.split('/').pop() : entry.jobName;
}

/**
 * Find the one presubmit entry whose computed shortname matches `shortName`.
 * Declines (returns null) on zero matches; flags (rather than guesses) on
 * more than one match, since guessing wrong would post a `/pj-rehearse` for
 * the wrong job.
 * @param {Object[]|null} entries
 * @param {string} shortName
 * @returns {{jobName: string}|{ambiguous: true, count: number}|null}
 */
function findRehearsalJobMatch(entries, shortName) {
  if (!Array.isArray(entries) || !shortName) return null;
  const matches = entries.filter(e => e.jobName && computePresubmitContextShortName(e) === shortName);
  if (matches.length === 1) return { jobName: matches[0].jobName };
  if (matches.length > 1) return { ambiguous: true, count: matches.length };
  return null;
}

// Window within which a `pointerup` and the `click` the browser synthesizes
// from the same tap are treated as one activation — see addTapListener().
const TAP_DEDUPE_MS = 700;

/**
 * Bind `handler` to "the user activated `el`" in a way that also works on
 * touch-first mobile browsers. Some mobile engines (Titanium among them) fire
 * pointer/touch events on injected elements reliably but delay, coalesce or
 * swallow the synthesized `click`, which left the auto-submit combo path
 * (command buttons, the pending-cancel ×) dead on those browsers. Listens for
 * `pointerup` (or `touchend` where PointerEvent isn't implemented) *and*
 * `click`, swallowing only the synthesized `click` that follows a touch/pointer
 * activation so one tap never fires twice.
 * Both paths always preventDefault/stopPropagation — including the swallowed
 * one — so GitHub's own handlers never see the follow-up click either.
 * Keyboard activation (Enter/Space on a <button>) only produces `click`, so it
 * keeps working exactly as before.
 * @param {HTMLElement} el - Element to make tappable/clickable.
 * @param {(e: Event) => void} handler - Runs once per activation.
 * @param {(e: Event) => boolean} [shouldActivate] - Returns false to leave a nested native control alone.
 */
function addTapListener(el, handler, shouldActivate = () => true) {
  let swallowClickUntil = 0;
  const activatePointer = (e) => {
    // Ignore secondary mouse/pointer buttons (right-click, middle-click).
    if (typeof e.button === 'number' && e.button > 0) return;
    if (!shouldActivate(e)) return;
    e.preventDefault();
    e.stopPropagation();
    swallowClickUntil = Date.now() + TAP_DEDUPE_MS;
    handler(e);
  };
  const activateClick = (e) => {
    // Ignore secondary mouse/pointer buttons (right-click, middle-click).
    if (typeof e.button === 'number' && e.button > 0) return;
    if (!shouldActivate(e)) return;
    e.preventDefault();
    e.stopPropagation();
    if (Date.now() < swallowClickUntil) return;
    handler(e);
  };
  if (typeof PointerEvent === 'function') {
    el.addEventListener('pointerup', activatePointer);
  } else {
    el.addEventListener('touchend', activatePointer);
  }
  el.addEventListener('click', activateClick);
}

/**
 * Fallback submit path for submitPendingCombo(): post the pending comment by
 * submitting its own <form> instead of clicking GitHub's submit button, which
 * some mobile browsers ignore when the click is synthetic. Dispatches a
 * cancelable `submit` event first — that's what GitHub's own JS listens for,
 * and a handler calling preventDefault() means it took over the post — then
 * falls back to the native `form.requestSubmit()` when nothing cancelled it.
 * @param {HTMLTextAreaElement} textarea - Textarea whose form should be submitted.
 * @returns {boolean} True when a form was found and a submit was attempted.
 */
function submitCommentForm(textarea) {
  const form = typeof textarea.closest === 'function' ? textarea.closest('form') : null;
  if (!form) return false;
  const notCancelled = form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  if (!notCancelled) return true;
  if (typeof form.requestSubmit === 'function') {
    form.requestSubmit();
    return true;
  }
  if (typeof form.submit === 'function') {
    form.submit();
    return true;
  }
  return false;
}

/**
 * True when GitHub is visibly mid-post for this comment box: it disables the
 * submit button / textarea (and marks the form busy) while the request is in
 * flight. Used to avoid re-submitting a post that is merely slow.
 * @param {HTMLTextAreaElement} textarea
 * @param {HTMLElement|null} submitBtn
 * @returns {boolean}
 */
function isSubmitInFlight(textarea, submitBtn) {
  if (submitBtn && (submitBtn.disabled || submitBtn.getAttribute('aria-disabled') === 'true')) return true;
  if (textarea.disabled || textarea.readOnly) return true;
  const form = typeof textarea.closest === 'function' ? textarea.closest('form') : null;
  return !!(form && (form.getAttribute('aria-busy') === 'true' || form.classList.contains('is-submitting')));
}

/**
 * Walk up from `el` to the ancestor a bar can be inserted *before* so it gets
 * its own full-width row. A bar dropped next to a textarea whose wrapper is a
 * flex row (GitHub's review dialog: `inputWrapper` is `display: flex`) ends up
 * as a sibling column and squeezes the textarea, so climb past row-flex (and
 * `display: contents`) parents until the parent is block or a flex column.
 *
 * Custom elements (tags containing a hyphen, e.g. GitHub's
 * `<slash-command-expander>` around the review composer) are climbed through
 * unconditionally: inserting inside one puts the bar in that element's own
 * children, where its React render reconciles unknown children away.
 * @param {Element} el - Starting element (usually the textarea or its fieldset).
 * @param {Element} stop - Never climb above a child of this element (the dialog).
 * @param {(el: Element) => CSSStyleDeclaration} getStyle - getComputedStyle.
 * @returns {Element} The element to insert the bar before.
 */
function findOwnRowAnchor(el, stop, getStyle) {
  let node = el;
  while (node.parentElement && node.parentElement !== stop) {
    const parent = node.parentElement;
    if (typeof parent.tagName === 'string' && parent.tagName.includes('-')) {
      node = parent;
      continue;
    }
    const cs = getStyle(parent);
    const rowFlex = /flex/.test(cs.display) && !/column/.test(cs.flexDirection);
    if (!rowFlex && cs.display !== 'contents') break;
    node = parent;
  }
  return node;
}

/**
 * True when every character of `term` appears in `haystack` in the same order,
 * gaps allowed. Case-sensitive — callers lowercase both sides first.
 * @param {string} term
 * @param {string} haystack
 * @returns {boolean}
 */
function isInOrderSubsequence(term, haystack) {
  let idx = 0;
  for (let i = 0; i < haystack.length && idx < term.length; i++) {
    if (haystack[i] === term[idx]) idx++;
  }
  return idx === term.length;
}

/**
 * True when `haystack` contains every character of `term` at least as many
 * times as `term` does, in any order — so "cli5.0" finds
 * "5.0-e2e-test-cli-aws" with the fragments reversed.
 * Case-sensitive — callers lowercase both sides first.
 * @param {string} term
 * @param {string} haystack
 * @returns {boolean}
 */
function isUnorderedSubset(term, haystack) {
  const available = new Map();
  for (let i = 0; i < haystack.length; i++) {
    const ch = haystack[i];
    available.set(ch, (available.get(ch) || 0) + 1);
  }
  for (let i = 0; i < term.length; i++) {
    const left = available.get(term[i]) || 0;
    if (left === 0) return false;
    available.set(term[i], left - 1);
  }
  return true;
}

/**
 * Parse Prow's override-plugin marker out of a check row's description text.
 * When `/override` fires, Prow's override plugin overwrites the failed status
 * context with a SUCCESS status whose description is "Overridden by <login>"
 * (kubernetes-sigs/prow pkg/plugins/override). GitHub therefore renders the
 * row green, alongside genuinely passing checks — but the underlying job still
 * failed, and once its known CI fix lands on the base branch it needs a fresh
 * `/test`. Callers use this to keep those rows visible/actionable even though
 * their status says "passed".
 * Pure function, no chrome/DOM globals touched.
 * @param {string} text - A check row's description text (or any text containing it).
 * @returns {string|null} The overriding login, or null when not overridden.
 */
function parseOverrideDescription(text) {
  if (typeof text !== 'string' || !text) return null;
  // Description is rendered as "— Overridden by kaovilai" (em dash), sometimes
  // followed by the run's BaseSHA. Accept an optional leading "@" (GitHub
  // links user mentions), and stop at the first non-login character.
  const m = text.match(/\boverridden by\s+@?([A-Za-z0-9][A-Za-z0-9-]*)/i);
  return m ? m[1] : null;
}

/**
 * Match a job name against the job picker's search box. Every whitespace-
 * separated term (quoted terms may contain spaces) must appear as a plain
 * substring, or else as an in-order subsequence ("5.0cli" finds
 * "5.0-e2e-test-cli-aws"), or — for terms of 3+ characters — as an unordered
 * set of characters ("cli5.0" finds the same job). The unordered fallback is
 * limited to longer terms because on 1-2 character queries it would match
 * nearly every job. Quoted terms are matched literally: quotes are how you
 * opt out of the fuzzy fallbacks. An empty query matches everything.
 * Pure function, no chrome/DOM globals touched.
 * @param {string} name - Job/check name.
 * @param {string} query - Raw search box contents.
 * @returns {boolean}
 */
function matchesJobSearch(name, query) {
  const haystack = String(name).toLowerCase();
  const terms = query.toLowerCase().match(/"[^"]*"|\S+/g) || [];
  return terms.every(raw => {
    const quoted = raw.length > 1 && raw.startsWith('"') && raw.endsWith('"');
    const term = quoted ? raw.slice(1, -1) : raw;
    if (!term || haystack.includes(term)) return true;
    if (quoted) return false;
    return isInOrderSubsequence(term, haystack) ||
      (term.length >= 3 && isUnorderedSubset(term, haystack));
  });
}

/**
 * Match a job against the job picker's status filter. The picker groups an
 * overridden check with failed jobs: Prow last reported that job failing and
 * only marked its context green via /override, so for retrigger-selection
 * purposes it is a failed job. 'all' matches every job.
 * Pure function, no chrome/DOM globals touched.
 * @param {Object} job - Job entry ({status, overriddenBy}).
 * @param {string} filter - 'all' | 'failed' | 'pending' | 'passed'.
 * @returns {boolean}
 */
function matchesJobStatusFilter(job, filter) {
  if (!filter || filter === 'all') return true;
  const overridden = !!(job && job.overriddenBy);
  const status = job && job.status;
  if (filter === 'failed') return status === 'failed' || overridden;
  if (filter === 'pending') return status === 'pending' && !overridden;
  if (filter === 'passed') return status === 'passed' && !overridden;
  return true;
}

/**
 * Join already-sanitized picker selections into the command text to post,
 * per the command's joinMode:
 *   ''                     → one command per entry, newline-joined. For
 *                            `/cherry-pick` this is PARALLEL: Prow's
 *                            cherrypicker runs each line as an independent
 *                            target branch (parseComment keys by first token).
 *   'single-command'       → one command, entries space-joined. For
 *                            `/cherry-pick b1 b2 b3` this is a SEQUENTIAL
 *                            CHAIN: Prow picks only b1 and embeds
 *                            "/cherrypick b2 b3" in the new PR's body, so
 *                            each remaining branch hops forward one merge at
 *                            a time (cmd/external-plugins/cherrypicker).
 *   'single-command-comma' → one command, entries comma-joined (/jira backport).
 *
 * `joinMode: 'choose'` never reaches this function — showTestJobPicker
 * resolves it to '' or 'single-command' from its Chain-picks toggle first.
 * @param {string}   template - Command template containing `{input}`.
 * @param {string[]} names    - Sanitized selected entry names.
 * @param {string}   joinMode - '' | 'single-command' | 'single-command-comma'.
 * @returns {string|null} Command text, or null when there is nothing to post
 *   (no selections, or a comma-mode entry containing a comma — the caller
 *   alerts on the latter before joining).
 */
function buildJoinedCommandText(template, names, joinMode) {
  if (!Array.isArray(names) || names.length === 0) return null;
  if (!joinMode) {
    return names.map(n => template.replace('{input}', n)).join('\n');
  }
  if (joinMode === 'single-command') {
    return template.replace('{input}', names.join(' '));
  }
  if (joinMode === 'single-command-comma') {
    if (names.some(n => String(n).includes(','))) return null;
    return template.replace('{input}', names.join(','));
  }
  // Unrecognized joinMode (e.g. an unresolved 'choose') — refuse rather
  // than guess: falling back to the parallel newline join would silently
  // post a different shape of command than the profile configured.
  return null;
}

// GHBCP's own focusable overlays. While any of these is open, keyboard
// shortcuts must not fire: the text modal (failure log / Claude analysis)
// puts focus on its close button — a plain <button>, so the editable-target
// guard alone doesn't help — and pressing e.g. Alt+L while reading a failure
// log would post /lgtm to the PR mid-read.
const GHBCP_OVERLAY_SELECTOR = '.ghbcp-popover, .ghbcp-job-picker, .ghbcp-text-modal-overlay';

/**
 * Decide whether a keyboard shortcut should be handled for `e`. False when
 * the event targets editable page UI (GitHub's inputs/textareas/content
 * editables) or when any GHBCP dialog/modal is open (see
 * GHBCP_OVERLAY_SELECTOR). Pure function, no chrome/DOM globals touched.
 * @param {KeyboardEvent} e
 * @param {boolean} overlayOpen - Whether an element matching GHBCP_OVERLAY_SELECTOR exists.
 * @returns {boolean}
 */
function shouldHandleShortcutKey(e, overlayOpen) {
  const t = e && e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return false;
  return !overlayOpen;
}

/**
 * Merge a freshly-read collapsed-group snapshot with the collapses/
 * expansions toggled locally since that read started. A storage read that
 * resolves after a local toggle carries a pre-toggle snapshot; rendering
 * from it alone would visibly reverse the toggle when the bar re-renders.
 * Per key, the local toggle wins (last write wins); keys not toggled
 * locally take the storage value, so cross-tab changes still flow.
 * Pure function, no chrome/DOM globals touched.
 * @param {Iterable<string>} storedKeys     - Collapsed keys from storage.
 * @param {Map<string, boolean>} recentToggles - Group key → latest local toggle (true = collapsed).
 * @returns {Set<string>} The merged collapsed-key set.
 */
function mergeCollapsedState(storedKeys, recentToggles) {
  const merged = new Set(storedKeys);
  for (const [key, collapsed] of recentToggles) {
    if (collapsed) merged.add(key);
    else merged.delete(key);
  }
  return merged;
}

(async () => {
  const CM = GHBCP.ConfigManager;
  let config = null;
  let currentRepo = null;
  let debounceTimer = null;
  // Monotonic generation of inject() passes — see inject(). Overlapping
  // passes (SPA nav + MutationObserver + live-logic poll + refresh button)
  // resolve their awaits out of order; only the newest may render.
  let injectGeneration = 0;
  let lastPluginData = null;
  // The repo the last successful plugin lookup was for — the reuse fallback
  // in inject() must never apply one repo's plugin list to another.
  let lastPluginDataRepo = null;
  // Fingerprint of the enabled plugin-config source configuration the cached
  // data was fetched under — a source removed, disabled, or re-pointed at
  // another repo/branch in Settings invalidates it. The settings editor
  // keeps a source's id while editing its fields, so the fingerprint must
  // cover the fetch-relevant fields, not just the id.
  let lastPluginDataSources = null;

  /**
   * Stable fingerprint of the enabled plugin-config sources: id plus every
   * field that decides what gets fetched. Pure function.
   * @param {Object[]} sources - config.pluginConfigSources
   * @returns {string}
   */
  function pluginSourcesFingerprint(sources) {
    return JSON.stringify((sources || []).filter(s => s.enabled)
      .map(s => [s.id, s.configRepo, s.branch, s.pathTemplate, s.filePath, s.format])
      .sort());
  }
  let lastPresubmitJobs = null;
  let lastGithubToken = null;
  let lastRehearsalJobsUrl = null;
  let lastRehearsalJobs = null;
  let lastRepoBranches = null;
  let lastRepoBranchesRepo = null;
  let lastHeadShaKey = null;
  let lastHeadSha = null;
  // Data-only "live logic" applied from the opt-in static-site document
  // (selectors / grep patterns / caps). `appliedLiveLogicVersion` tracks the
  // last version this page rendered with, so a mid-session change can toast
  // and re-render without a reload.
  let liveLogic = {};
  let appliedLiveLogicVersion = null;
  const rehearsalPresubmitCache = new Map(); // `${configRef}:${org}/${repo}#${branch}` -> jobs[]|null
  // Auto-submit combo window: queued command lines (and the buttons that
  // queued them, for the pending/spinner state) waiting to be posted as one
  // comment (see queueAutoSubmit()), and the pending send timer.
  const COMBO_SEND_DELAY_MS = 2000;
  // How long to give GitHub's own submit button to actually post before
  // falling back to submitting the form ourselves — see submitPendingCombo().
  const SUBMIT_FALLBACK_DELAY_MS = 600;
  let pendingComboLines = [];
  let pendingComboButtons = [];
  let pendingComboTimer = null;
  // Draft text (if any) the user had typed into the comment box before the
  // first button of the current combo was clicked. The combo is appended
  // BELOW it instead of replacing it — see queueAutoSubmit().
  let pendingComboBase = '';
  // Collapsed command-bar section keys (profile ids / 'repo-overrides'),
  // loaded once per inject() from synced storage so a user's collapsed
  // sections survive sessions and devices. Mutated by the group toggle and
  // persisted per key through CM.setGroupCollapsed().
  let collapsedGroupKeys = new Set();
  // Toggles made since the last storage read in inject(), keyed by group
  // (last write wins). Re-applied over the freshly-read snapshot so a read
  // that resolved after a toggle can't visibly reverse it; cleared once
  // consumed. See mergeCollapsedState().
  const recentCollapseToggles = new Map();
  // Monotonic generation of dialog-open requests (job picker, payload
  // picker, input popover). Each opener increments it and captures the
  // value; an async opener (the job picker fetches its job list over the
  // network before attaching) bails if the generation moved on — a newer
  // dialog request superseded it, and the stale continuation must neither
  // attach its own dialog nor close the newer one.
  let dialogGeneration = 0;
  // The text of the most recent combo we submitted. While GitHub hasn't
  // cleared the textarea yet (post still in flight), that text is still in
  // the box; snapshotting it as a "draft" for the next combo would duplicate
  // it, so queueAutoSubmit() treats a textarea matching this as empty.
  // Cleared once waitForPostToClear() sees the box emptied.
  let lastSubmittedText = '';
  let shortcutMap = {};

  /** @returns {string|null} Full `org/repo` path extracted from the current URL, or null. */
  function detectRepo() {
    const match = window.location.pathname.match(/^\/([^/]+\/[^/]+)/);
    return match ? match[1] : null;
  }

  /** @returns {boolean} True when the current page is a GitHub pull-request page. */
  function isPRPage() {
    return /^\/[^/]+\/[^/]+\/pull\/\d+/.test(window.location.pathname);
  }

  /** @returns {string|null} PR number string extracted from the URL, or null if not on a PR page. */
  function getPRNumber() {
    const match = window.location.pathname.match(/\/pull\/(\d+)/);
    return match ? match[1] : null;
  }

  /**
   * Detect the base branch of the current PR by querying the DOM.
   * GitHub's PR header always renders "<author> wants to merge N commits into
   * <base> from <head>", with the base link appearing first and always
   * pointing at the current repo (the head may be on a fork). Filtering
   * `/tree/` links to the current repo's prefix and taking the first match
   * yields the base branch reliably without depending on GitHub's
   * frequently-changing generated CSS class names.
   *
   * `.base-ref`/`.commit-ref` (previously used here) no longer match the base
   * branch on the modern Primer React PR header: `.commit-ref` in particular
   * belongs to unrelated "force-pushed the X branch" timeline events and
   * resolves to the *head* branch, which 404s against openshift/release's
   * presubmits config and silently falls back to raw (unresolved) check names.
   * @returns {string|null} Branch name, or null if the page does not expose it.
   */
  function detectTargetBranch() {
    const repo = detectRepo();
    if (repo) {
      const prefix = `/${repo}/tree/`;
      const treeLink = Array.from(document.querySelectorAll('a[href]'))
        .find(a => a.getAttribute('href').startsWith(prefix));
      if (treeLink) {
        const branch = treeLink.getAttribute('href').slice(prefix.length);
        if (branch) return decodeURIComponent(branch);
      }
    }
    // Legacy fallback for older GitHub UI layouts
    const baseRef = document.querySelector('.base-ref a, .base-ref span.css-truncate-target');
    if (baseRef) return baseRef.textContent.trim();
    return null;
  }

  /**
   * Create an accessible button element for a slash command.
   * @param {Object} command - Command descriptor (id, label, style, description, shortcut, _pluginDisabled).
   * @param {Object} context - Contextual data passed to the click handler (repoName, prNumber, testName, etc.).
   * @returns {HTMLButtonElement}
   */
  function createButton(command, context) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `ghbcp-btn ghbcp-btn-${command.style || 'neutral'}`;
    if (command._pluginDisabled) {
      btn.classList.add('ghbcp-btn-plugin-disabled');
    }
    btn.textContent = command.label;
    let tooltip = (command.description || command.command || command.label || '') + (command.shortcut ? ` (${command.shortcut})` : '');
    if (command._pluginDisabled) {
      tooltip += ' — plugin not enabled for this repo';
    }
    btn.title = tooltip;
    btn.setAttribute('aria-label', tooltip);
    btn.dataset.ghbcpId = command.id;

    addTapListener(btn, () => {
      handleCommandClick(command, context, btn);
    });

    return btn;
  }

  /**
   * Stand-in for the "Test" button on checks Prow doesn't own (e.g. a plain
   * GitHub Actions matrix job). /test can't reach these — Prow only reruns
   * jobs it defines — so link to the check's own run page instead, where
   * GitHub's native "Re-run jobs" / "Re-run failed jobs" button can retrigger
   * it. That button itself needs *write* access to the repo (the reason Prow's
   * /test-comment convention exists in the first place — so contributors
   * without write access can still trigger CI), so it's often greyed out or
   * missing entirely for non-maintainers on org-gated repos like openshift/*;
   * the tooltip calls that out explicitly rather than assuming the link
   * always works. The tooltip is the tip; the link is a convenience.
   *
   * Used as a fallback by `createRerunActionButton()` when no GitHub token is
   * configured (or the row's run/job IDs can't be parsed) — the safe,
   * zero-setup default.
   * @param {string} checkName
   * @param {Element} row - The check row, used to find its run-page link.
   * @returns {HTMLAnchorElement}
   */
  function createRerunHintButton(checkName, row) {
    const runLink = row.querySelector('h4 a, .status-actions a, .merge-status-item a, a.Link--primary');
    const el = document.createElement('a');
    el.className = 'ghbcp-btn ghbcp-btn-neutral';
    el.textContent = 'Rerun?';
    const tip = 'Not a Prow job — /test can\'t reach it (Prow only reruns jobs it owns). ' +
      'Try GitHub\'s own "Re-run jobs" / "Re-run failed jobs" on its run (opened by this link) — ' +
      'that needs write access to the repo, so it may be greyed out or missing without it. ' +
      'Configure a GitHub token in Settings to turn this into a one-click Rerun. ' +
      'Or use /override (next to this) to unblock a Tide-blocked merge.';
    el.title = tip;
    el.setAttribute('aria-label', checkName + ': ' + tip);
    if (runLink && runLink.href) {
      el.href = runLink.href;
      el.target = '_blank';
      el.rel = 'noopener noreferrer';
    } else {
      el.href = '#';
      addTapListener(el, (e) => e.preventDefault());
    }
    return el;
  }

  /**
   * Neutral, non-actionable stand-in for a failed rehearsal check
   * ("ci/rehearse/...") whose exact job name couldn't be resolved (fetch
   * error, no matching presubmit, or an ambiguous >1 match — see
   * findRehearsalJobMatch()). Distinct from createRerunHintButton(): this
   * check IS Prow/rehearsal-owned, we just can't safely name the job, so we
   * don't guess.
   * @param {string} checkName
   * @param {{ambiguous:true,count:number}|null} resolution
   * @returns {HTMLAnchorElement}
   */
  function createRehearsalHintButton(checkName, resolution) {
    const el = document.createElement('a');
    el.className = 'ghbcp-btn ghbcp-btn-neutral';
    el.textContent = 'Rehearse?';
    const reason = resolution && resolution.ambiguous
      ? `${resolution.count} presubmits in this repo/branch share the same rerun shortname — declining to guess which.`
      : 'Could not resolve the exact rehearsal job name for this check.';
    const tip = `${reason} Use "Rehearse..." above to pick the job manually, or check Prow's own failure comment for the exact /pj-rehearse command.`;
    el.title = tip;
    el.setAttribute('aria-label', checkName + ': ' + tip);
    el.href = '#';
    addTapListener(el, (e) => e.preventDefault());
    return el;
  }

  /**
   * Map a `rerunActionsJob`/`rerunFailedActionsJobs` error code to a
   * user-facing message.
   * @param {string|undefined} error
   * @returns {string}
   */
  function rerunErrorMessage(error) {
    switch (error) {
      case 'no-token': return 'No GitHub token configured — add one in Settings to enable rerun';
      case 'forbidden': return 'Token lacks Actions write access to this repo';
      case 'not-found': return 'Job not found (GitHub Actions runs are rerunnable for 30 days)';
      default: return 'Rerun failed: ' + (error || 'unknown error');
    }
  }

  /**
   * "Rerun" button for checks Prow doesn't own. When a GitHub token is
   * configured (Settings) and the row's run/job IDs parse from its own link,
   * this is a real one-click action: `POST /repos/{repo}/actions/jobs/{jobId}/rerun`
   * via background.js, gated behind a confirm() since it's a real
   * side-effecting action (spends CI minutes) rather than posting a comment.
   * Falls back to `createRerunHintButton()` (a link, no token needed) when
   * either is missing — the safe, zero-setup default.
   * @param {string} checkName
   * @param {Element} row - The check row, used to find its run-page link.
   * @param {Object} context - `{repoName, prNumber, ...}` for this check.
   * @returns {HTMLAnchorElement|HTMLButtonElement}
   */
  function createRerunActionButton(checkName, row, context) {
    const runLink = row.querySelector('h4 a, .status-actions a, .merge-status-item a, a.Link--primary');
    const ids = runLink ? parseActionsRunJobIds(runLink.getAttribute('href')) : null;
    if (!ids || !lastGithubToken) {
      return createRerunHintButton(checkName, row);
    }

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ghbcp-btn ghbcp-btn-neutral';
    btn.textContent = 'Rerun';
    const tip = 'Rerun "' + checkName + '" via the GitHub Actions API — not a Prow job, so /test can\'t reach it. ' +
      'Uses your configured token and consumes CI minutes.';
    btn.title = tip;
    btn.setAttribute('aria-label', tip);
    addTapListener(btn, async () => {
      if (!window.confirm(
        'Rerun "' + checkName + '" via GitHub Actions?\n\n' +
        'This uses your configured token and consumes CI minutes.'
      )) return;
      try {
        const resp = await chrome.runtime.sendMessage({
          action: 'rerunActionsJob',
          repo: context.repoName,
          runId: ids.runId,
          jobId: ids.jobId
        });
        if (resp && resp.success) {
          showToast('Rerun triggered for ' + checkName, 'success');
        } else {
          showToast(rerunErrorMessage(resp && resp.error), 'error');
        }
      } catch (err) {
        showToast('Failed to reach the extension background — try reloading the page', 'error');
      }
    });
    return btn;
  }

  /**
   * Determine the CI status of a check row element by inspecting its icon classes
   * and data-conclusion attributes. Used by both scrapeCheckNames() and injectCheckButtons()
   * to keep status detection consistent in one place.
   *
   * GitHub check-run conclusions: failure, timed_out, action_required → failed
   *                               cancelled, stale               → pending (amber)
   *                               success, neutral, skipped      → passed (green)
   * @param {Element} element - A check row or list item element.
   * @returns {'failed'|'pending'|'passed'}
   */
  function getCheckStatus(element) {
    const isFailed = element.querySelector('.octicon-x-circle-fill') !== null ||
                     element.querySelector('.color-fg-danger, [data-conclusion="failure"], [data-conclusion="timed_out"], [data-conclusion="action_required"]') !== null ||
                     element.classList.contains('bg-danger');
    if (isFailed) return 'failed';
    // cancelled = manually stopped (should be re-run); stale = deadline exceeded without result
    const isPending = element.querySelector('.octicon-dot-fill') !== null ||
                      element.querySelector('.color-fg-attention, [data-conclusion="pending"], [data-conclusion="cancelled"], [data-conclusion="stale"]') !== null;
    if (isPending) return 'pending';
    // New Overview UI fallback: status is conveyed as inline text like
    // "— Job failed." / "— Job succeeded." / "— Pipeline dispatch" rather
    // than via Primer octicon classes. Check text when icon heuristics miss.
    const text = (element.textContent || '').toLowerCase();
    if (text.includes('job failed') || text.includes('not mergeable') || text.includes('— job failed')) return 'failed';
    if (text.includes('job succeeded') || text.includes('pipeline dispatch')) return 'passed';
    return 'passed';
  }

  /** Extract the display name of a check from a row/cell, handling both
   * the legacy Primer row (h4 a span) and the new Overview row (h4 a).
   * @param {Element} row
   * @returns {string}
   */
  function getCheckNameFromRow(row) {
    let el = row.querySelector('h4 a span');
    if (el && el.textContent.trim()) return el.textContent.trim();
    el = row.querySelector(NEW_OVERVIEW_CHECK_NAME_SELECTOR);
    if (el && el.textContent.trim()) return el.textContent.trim();
    // Fallback: any link whose text looks like a CI context (contains slash)
    const links = row.querySelectorAll('a');
    for (const a of links) {
      const t = a.textContent.trim();
      if (t && (t.startsWith('ci/') || t === 'tide' || t === 'CodeRabbit' || t === 'build' || t === 'lint' || t.includes('/') || t.includes('-'))) return t;
    }
    return '';
  }

  /** Return the href of the details link for a check row.
   * @param {Element} row
   * @returns {string|null}
   */
  function getCheckLinkFromRow(row) {
    const nameEl = row.querySelector('h4 a span') || row.querySelector(NEW_OVERVIEW_CHECK_NAME_SELECTOR);
    const link = nameEl && (nameEl.tagName === 'A' ? nameEl : nameEl.closest('a'));
    return link ? link.href : null;
  }

  /** Collect new-Overview check rows (lazy-mounted inside the Merge status card).
   * Filters out non-check listitems (e.g. comment entries) by requiring a
   * prow/checks link or a ci/-like name.
   * @returns {Element[]}
   */
  function findNewOverviewCheckRows() {
    const candidates = document.querySelectorAll(NEW_OVERVIEW_CHECK_ROW_SELECTOR);
    const out = [];
    for (const row of candidates) {
      // Validate via the check heading or its details link rather than the
      // entire item body — prevents a discussion item mentioning `ci/prow/unit`
      // from being scraped as a check.
      const headingEl = row.querySelector('h4 a span') || row.querySelector(NEW_OVERVIEW_CHECK_NAME_SELECTOR);
      const headingName = headingEl ? (headingEl.textContent || '').trim() : '';
      const plausibleName = headingName && (
        headingName.startsWith('ci/') ||
        headingName === 'tide' ||
        headingName.includes('pipeline-gate') ||
        headingName.includes('CodeRabbit') ||
        headingName.includes('/') ||
        headingName === 'build' ||
        headingName === 'lint'
      );
      const hasCheckLink = !!row.querySelector(
        'a[href*="prow.ci.openshift.org"], a[href*="check_run_id"], a[href*="/checks?"], a[href*="/actions/runs/"]'
      );
      // Also allow Actions run/job links to count even if heading text is
      // generic (e.g. `unit-tests` with title `build`) — the details href
      // confirms it is a check row.
      const hasActionsLink = (() => {
        const a = row.querySelector('a[href*="/actions/runs/"]');
        if (!a) return false;
        try { return ACTIONS_RUN_JOB_HREF_RE.test(a.getAttribute('href') || a.href || ''); } catch (_) { return false; }
      })();
      if (plausibleName || hasCheckLink || hasActionsLink) out.push(row);
    }
    return out;
  }

  /**
   * Read Prow's override marker off a check row. GitHub renders an overridden
   * context as green (Prow sets it to success), so status alone can't tell it
   * apart from a real pass; the description text ("Overridden by <login>")
   * is the only reliable signal. Checked in the visible description, the name
   * link's `title` attribute, and the row's `aria-label`, since GitHub puts
   * the same description in several places and any of them may be the one
   * present in a given UI revision.
   * @param {Element} element - A check row or list item element.
   * @returns {string|null} The overriding login, or null when not overridden.
   */
  function getCheckOverriddenBy(element) {
    const link = element.querySelector('h4 a, h3 a, [role="heading"] a, .status-actions a, .merge-status-item a, a.Link--primary');
    return parseOverrideDescription(element.textContent || '') ||
      parseOverrideDescription(link ? link.getAttribute('title') : '') ||
      parseOverrideDescription(element.getAttribute('aria-label')) ||
      null;
  }

  /**
   * Look up `checkName` against the scraped presubmit config (`lastPresubmitJobs`),
   * matching on either Prow's status context ("ci/prow/images") or the full
   * prowjob name ("pull-ci-...-images") — a check row may surface either.
   * Shared by `scrapeCheckNames()` and `injectCheckButtons()` so "is this
   * check Prow-managed" is decided the same way in both places.
   * @param {string} checkName
   * @returns {Object|null} The matching presubmit job entry, or null.
   */
  function matchPresubmitJob(checkName) {
    if (!lastPresubmitJobs) return null;
    return lastPresubmitJobs.find(
      j => j.context === checkName || j.jobName === checkName
    ) || null;
  }

  /**
   * Whether Prow itself owns `checkName` (so `/test`/rerunning it as a
   * ProwJob makes sense), vs. it being a plain GitHub Actions check Prow has
   * no knowledge of. When the presubmit list hasn't loaded, assumes
   * Prow-managed (matches `injectCheckButtons()`'s best-effort default before
   * `lastPresubmitJobs` resolves).
   * @param {string} checkName
   * @returns {boolean}
   */
  function isProwManagedCheck(checkName) {
    return !lastPresubmitJobs ||
      checkName.startsWith('ci/prow/') ||
      matchPresubmitJob(checkName) !== null;
  }

  /**
   * Return `selector` when it parses as a CSS selector, else null. Live logic
   * selectors are length-checked by sanitizeLiveLogic (a DOM-free pure
   * function), but only compiling them here — where `document` exists — can
   * guarantee a bad document never makes querySelector()/matches() throw.
   * @param {string|undefined} selector
   * @returns {string|null}
   */
  function validSelectorOrNull(selector) {
    if (typeof selector !== 'string' || selector.length === 0) return null;
    try {
      document.querySelector(selector);
      return selector;
    } catch (e) {
      return null;
    }
  }

  /**
   * Fetch the opt-in live-logic document (via the background worker, which
   * caches and revalidates it with an ETag) and apply its sanitized
   * overrides. Cheap on the common path: when the opt-in is off, the
   * background worker returns immediately without any network access.
   * @returns {Promise<boolean>} True when a *new versioned* logic document was
   *   applied — callers use this to avoid destructive re-renders on polls
   *   where nothing changed.
   */
  async function refreshLiveLogic() {
    if (!CM.isContextValid()) return false;
    const enabled = !!(config && config.globalSettings && config.globalSettings.liveUpdates === true);
    if (!enabled) {
      liveLogic = {};
      appliedLiveLogicVersion = null;
      return false;
    }
    try {
      // Deadline covers the whole round-trip (request + response): a stalled
      // live-logic fetch must never block rendering the command bar/checks.
      const resp = await Promise.race([
        chrome.runtime.sendMessage({ action: 'getLiveLogic', enabled: true }),
        new Promise(resolve => setTimeout(() => resolve(null), 3000))
      ]);
      if (!resp || !resp.enabled) return false;
      // The user may have opted out (or the context invalidated) while the
      // request was in flight — never apply a late response then.
      if (!CM.isContextValid()) return false;
      if (!config || !config.globalSettings || config.globalSettings.liveUpdates !== true) return false;
      const clean = sanitizeLiveLogic(resp.logic);
      if (!clean) return false;
      // Drop selector overrides that don't compile (e.g. "["), so the
      // built-in selectors keep being used instead of breaking injection.
      for (const key of ['checksSectionSelector', 'legacyCheckRowSelector']) {
        if (!clean[key]) continue;
        const valid = validSelectorOrNull(clean[key]);
        if (valid) clean[key] = valid;
        else delete clean[key];
      }
      const version = typeof clean.version === 'number' ? clean.version : null;
      if (version !== null && version === appliedLiveLogicVersion) return false;
      const isFirstApply = appliedLiveLogicVersion === null;
      liveLogic = clean;
      if (version !== null) appliedLiveLogicVersion = version;
      if (!isFirstApply && version !== null) {
        showToast(`Live logic update applied (v${version})`, 'success');
      }
      return version !== null;
    } catch (e) {
      // Keep whatever logic the page already rendered with.
      return false;
    }
  }

  /** @returns {string} Checks-section selector, live-logic overridable. */
  function checksSectionSelector() {
    return liveLogic.checksSectionSelector || CHECKS_SECTION_SELECTOR;
  }

  /** @returns {string} Legacy check-row selector, live-logic overridable. */
  function legacyCheckRowSelector() {
    return liveLogic.legacyCheckRowSelector || LEGACY_CHECK_ROW_SELECTOR;
  }

  /**
   * Scrape CI check names and statuses from the current PR page.
   * Supports the modern Primer React UI, the new Overview "Merge status" card,
   * and the legacy merge-status UI.
   * @returns {{name: string, status: 'failed'|'pending'|'passed', overriddenBy: string|null, isProwManaged: boolean, runId: string|null, jobId: string|null}[]}
   */
  function scrapeCheckNames() {
    const names = [];
    const seen = new Set();

    // Modern GitHub Primer React UI: section[aria-label="Checks"] > li[aria-label]
    const checksSection = document.querySelector(checksSectionSelector());
    if (checksSection) {
      const items = checksSection.querySelectorAll('li[aria-label]');
      for (const item of items) {
        const nameEl = item.querySelector('h4 a span');
        if (!nameEl) continue;
        const name = nameEl.textContent.trim();
        if (!name || seen.has(name)) continue;
        seen.add(name);
        const linkEl = item.querySelector('h4 a');
        const ids = linkEl ? parseActionsRunJobIds(linkEl.getAttribute('href')) : null;
        names.push({
          name,
          status: getCheckStatus(item),
          overriddenBy: getCheckOverriddenBy(item),
          isProwManaged: isProwManagedCheck(name),
          runId: ids ? ids.runId : null,
          jobId: ids ? ids.jobId : null
        });
      }
    }

    // New Overview UI: expandable "Checks" groups inside the Merge status card.
    if (names.length === 0) {
      const overviewRows = findNewOverviewCheckRows();
      for (const row of overviewRows) {
        const name = getCheckNameFromRow(row);
        if (!name || seen.has(name)) continue;
        seen.add(name);
        const href = getCheckLinkFromRow(row);
        const ids = href ? parseActionsRunJobIds(href) : null;
        names.push({
          name,
          status: getCheckStatus(row),
          overriddenBy: getCheckOverriddenBy(row),
          isProwManaged: isProwManagedCheck(name),
          runId: ids ? ids.runId : null,
          jobId: ids ? ids.jobId : null
        });
      }
    }

    // Legacy GitHub UI fallback
    if (names.length === 0) {
      const rows = document.querySelectorAll(legacyCheckRowSelector());
      for (const row of rows) {
        const nameEl = row.querySelector('.status-actions a, .merge-status-item a, a.Link--primary, .text-bold');
        if (!nameEl) continue;
        const name = nameEl.textContent.trim();
        if (!name || seen.has(name)) continue;
        seen.add(name);
        const ids = parseActionsRunJobIds(nameEl.getAttribute('href'));
        names.push({
          name,
          status: getCheckStatus(row),
          overriddenBy: getCheckOverriddenBy(row),
          isProwManaged: isProwManagedCheck(name),
          runId: ids ? ids.runId : null,
          jobId: ids ? ids.jobId : null
        });
      }
    }

    return names;
  }


  /**
   * Build a name → live check info lookup from the checks currently rendered
   * on the page, so callers with a separately-sourced job list (e.g.
   * presubmits from Prow config YAML) can override their static/config-derived
   * status with what GitHub is actually reporting right now. `overriddenBy`
   * travels alongside the status because an overridden row reports "passed"
   * even though the job itself failed — the picker highlights those so they
   * stay easy to retrigger once the base-branch fix lands.
   * @returns {Map<string, {status: 'failed'|'pending'|'passed', overriddenBy: string|null}>}
   */
  function buildLiveCheckInfoMap() {
    const map = new Map();
    for (const c of scrapeCheckNames()) {
      map.set(c.name, { status: c.status, overriddenBy: c.overriddenBy || null });
    }
    return map;
  }

  const PROW_CHECK_PATTERN = /^(pull-|ci\/prow\/|ci\/rehearse\/|tide$|branch-protection$)/;
  const PROW_LABEL_PATTERN = /^(lgtm|approved|needs-ok-to-test|do-not-merge|size\/|needs-rebase|tide\/)/;

  function detectProwSignals() {
    const checks = scrapeCheckNames();
    if (checks.some(c => PROW_CHECK_PATTERN.test(c.name))) return true;
    // New UI renders labels as links in the "Status and details" pane, not as
    // `.IssueLabel` chips; match their visible text too.
    for (const el of document.querySelectorAll('.IssueLabel, [data-testid="label-link"], a[href*="/labels/"]')) {
      if (PROW_LABEL_PATTERN.test(el.textContent.trim())) return true;
    }
    return false;
  }

  // ── Sticky Prow detection per PR ───────────────────────────────────────────
  // Repos are either Prow-managed or not; the Overview tab shows the evidence
  // (check contexts, labels) while the Files changed / Commits tabs show none.
  // Remembering a positive result per PR keeps the Prow profile — and with it
  // /lgtm and /approve, the whole point of the review drawer — available on
  // every tab. sessionStorage scopes it to the tab and survives reloads.
  const PROW_MEMORY_PREFIX = 'ghbcp_prow_pr:';

  function prowMemoryKey() {
    const pr = getPRNumber();
    return pr ? `${PROW_MEMORY_PREFIX}${currentRepo}#${pr}` : null;
  }

  function readProwSignalsRemembered() {
    const key = prowMemoryKey();
    if (!key) return false;
    try { return sessionStorage.getItem(key) === '1'; } catch (e) { return false; }
  }

  function rememberProwSignals() {
    const key = prowMemoryKey();
    if (!key) return;
    try { sessionStorage.setItem(key, '1'); } catch (e) { /* private mode */ }
  }

  /**
   * Scrape rehearsal job names from REHEARSALNOTIFIER comment tables on the PR page.
   * @returns {{name: string, status: 'pending'}[]}
   */
  function scrapeRehearsalNames() {
    const names = [];
    const seen = new Set();
    const comments = document.querySelectorAll('.timeline-comment, .js-comment-container, [id^="issuecomment-"]');
    for (const comment of comments) {
      const body = comment.querySelector('.comment-body, .js-comment-body, .markdown-body');
      if (!body) continue;
      if (!body.textContent.includes('REHEARSALNOTIFIER')) continue;
      const table = body.querySelector('table');
      if (!table) continue;
      const rows = table.querySelectorAll('tbody tr');
      for (const row of rows) {
        const cell = row.querySelector('td');
        if (!cell) continue;
        const name = cell.textContent.trim();
        if (!name || seen.has(name)) continue;
        seen.add(name);
        names.push({ name, status: 'pending' });
      }
    }
    return names;
  }

  // Must match the background allowlist; only links under this prefix in a
  // REHEARSALNOTIFIER comment point at the full affected-jobs listing.
  const REHEARSAL_LIST_URL_PREFIXES = [
    'https://gcsweb-ci.apps.ci.l2s4.p1.openshiftapps.com/gcs/test-platform-results/pj-rehearse/',
    'https://gcs.ci.openshift.org/gcs/test-platform-results/pj-rehearse/',
    'https://gcs.ci.openshift.org/gcs/test-platform-results-public/pj-rehearse/'
  ];
  const REHEARSAL_LIST_LINK_SELECTOR = REHEARSAL_LIST_URL_PREFIXES.map(p => `a[href^="${p}"]`).join(', ');

  /**
   * Find the link to the full affected-jobs listing in the latest
   * REHEARSALNOTIFIER comment. The comment table itself is truncated to 25
   * rows; the linked GCS listing has every affected job.
   * @returns {string|null} Listing URL, or null when no comment links one.
   */
  function findRehearsalListUrl() {
    let url = null;
    const comments = document.querySelectorAll('.timeline-comment, .js-comment-container, [id^="issuecomment-"]');
    for (const comment of comments) {
      const body = comment.querySelector('.comment-body, .js-comment-body, .markdown-body');
      if (!body) continue;
      if (!body.textContent.includes('REHEARSALNOTIFIER')) continue;
      const link = body.querySelector(REHEARSAL_LIST_LINK_SELECTOR);
      if (link) url = link.href;
    }
    return url;
  }

  // Only GCS artifact links under these prefixes, ending in one of these exact
  // filenames, get an icon + are fetched — must match the background allowlist.
  const CLAUDE_ANALYSIS_URL_PREFIXES = [
    'https://gcs.ci.openshift.org/gcs/test-platform-results/',
    'https://gcs.ci.openshift.org/gcs/test-platform-results-public/'
  ];
  const CLAUDE_ANALYSIS_URL_SUFFIXES = ['/claude-failure-analysis-text.txt', '/failure-analysis.md'];
  const claudeAnalysisCache = new Map(); // url -> text

  function isClaudeAnalysisUrl(href) {
    return typeof href === 'string' &&
      CLAUDE_ANALYSIS_URL_PREFIXES.some(p => href.startsWith(p)) &&
      CLAUDE_ANALYSIS_URL_SUFFIXES.some(s => href.endsWith(s));
  }

  /**
   * Fetch (and cache) the Claude CI-failure-analysis text for a GCS artifact
   * link found in a PR comment/review.
   * @param {string} url
   * @returns {Promise<string|null>}
   */
  async function fetchClaudeAnalysis(url) {
    if (claudeAnalysisCache.has(url)) return claudeAnalysisCache.get(url);
    if (!CM.isContextValid()) return null;
    try {
      const resp = await chrome.runtime.sendMessage({ action: 'getClaudeFailureAnalysis', url });
      const text = resp && resp.text ? resp.text : null;
      if (text) claudeAnalysisCache.set(url, text);
      return text;
    } catch (e) {
      return null;
    }
  }

  /**
   * Position a floating panel next to an anchor element, clamped to the
   * viewport. Used for both the hover-preview tooltip and (indirectly) sized
   * for the click modal, which centers itself instead.
   * @param {HTMLElement} panel
   * @param {HTMLElement} anchor
   */
  function positionNearAnchor(panel, anchor) {
    const rect = anchor.getBoundingClientRect();
    const top = rect.bottom + window.scrollY + 6;
    let left = rect.left + window.scrollX;
    const maxLeft = window.scrollX + document.documentElement.clientWidth - 340;
    if (left > maxLeft) left = Math.max(window.scrollX + 8, maxLeft);
    panel.style.top = `${top}px`;
    panel.style.left = `${left}px`;
  }

  /**
   * Show (and return) a hover-preview tooltip anchored below `anchor`.
   * @param {HTMLElement} anchor
   * @param {string} text - Initial content (e.g. "Loading…").
   * @returns {HTMLElement} The tooltip element — caller updates .textContent as data arrives.
   */
  function showHoverTooltip(anchor, text) {
    const tooltip = document.createElement('div');
    tooltip.className = 'ghbcp-hover-tooltip';
    tooltip.setAttribute('role', 'status');
    tooltip.textContent = text;
    document.body.appendChild(tooltip);
    positionNearAnchor(tooltip, anchor);
    return tooltip;
  }

  /**
   * Open a full-text modal (scrollable body, X to close) titled `title`.
   * Dismisses on Escape, backdrop click, or the close button. Focus returns
   * to the element that had it when the modal opened (same guard as
   * createDialogCloser: only when focus hasn't moved elsewhere on purpose).
   * @param {string} title
   * @returns {HTMLElement} The modal's body element — caller sets .textContent as data arrives.
   */
  function openTextModal(title) {
    const opener = document.activeElement;
    const overlay = document.createElement('div');
    overlay.className = 'ghbcp-text-modal-overlay';

    const dialog = document.createElement('div');
    dialog.className = 'ghbcp-text-modal';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-label', title);

    const header = document.createElement('div');
    header.className = 'ghbcp-text-modal-header';
    const titleEl = document.createElement('span');
    titleEl.textContent = title;
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'ghbcp-text-modal-close';
    closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.textContent = '×';
    header.appendChild(titleEl);
    header.appendChild(closeBtn);

    const body = document.createElement('pre');
    body.className = 'ghbcp-text-modal-body';
    body.textContent = 'Loading…';

    dialog.appendChild(header);
    dialog.appendChild(body);
    overlay.appendChild(dialog);
    document.body.appendChild(overlay);

    function close() {
      // Capture focus before detaching — after remove() it reports <body>.
      const active = document.activeElement;
      overlay.remove();
      document.removeEventListener('keydown', onKeydown);
      // Restore focus only when it still sits in the modal (or nowhere):
      // the user clicking/backdrop-ing elsewhere has already chosen where
      // to go. Mirrors createDialogCloser()'s guard.
      if (opener && opener.isConnected &&
          (!active || active === document.body || overlay.contains(active))) {
        opener.focus();
      }
    }
    function onKeydown(e) {
      if (e.key === 'Escape') close();
    }
    addTapListener(closeBtn, close);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close();
    });
    document.addEventListener('keydown', onKeydown);
    addFocusTrap(dialog, closeBtn);
    requestAnimationFrame(() => closeBtn.focus());

    return body;
  }

  /**
   * Build the small Claude icon inserted after a matching analysis link:
   * hover shows a truncated preview tooltip, click opens the full text in a
   * scrollable modal with an X close button.
   * @param {string} url
   * @returns {HTMLButtonElement}
   */
  function buildClaudeAnalysisIcon(url) {
    const icon = document.createElement('button');
    icon.type = 'button';
    icon.className = 'ghbcp-claude-icon';
    icon.setAttribute('aria-label', 'View Claude failure analysis');
    icon.title = 'Claude failure analysis — hover for preview, click for full text';
    icon.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M12 1.5l2.2 6.8 6.8 2.2-6.8 2.2L12 19.5l-2.2-6.8L3 10.5l6.8-2.2z"/></svg>';

    let tooltip = null;
    let hideTimer = null;

    icon.addEventListener('mouseenter', async () => {
      clearTimeout(hideTimer);
      if (tooltip) return;
      tooltip = showHoverTooltip(icon, 'Loading…');
      const text = await fetchClaudeAnalysis(url);
      if (!tooltip) return;
      tooltip.textContent = text
        ? text.slice(0, 600) + (text.length > 600 ? '…' : '')
        : 'Failed to load analysis.';
    });
    icon.addEventListener('mouseleave', () => {
      hideTimer = setTimeout(() => {
        if (tooltip) { tooltip.remove(); tooltip = null; }
      }, 150);
    });
    addTapListener(icon, async () => {
      if (tooltip) { tooltip.remove(); tooltip = null; }
      const modalBody = openTextModal('Claude Failure Analysis');
      const text = await fetchClaudeAnalysis(url);
      modalBody.textContent = text || 'Failed to load analysis.';
    });

    return icon;
  }

  /**
   * Scan timeline comments and PR-review bodies for Claude failure-analysis
   * links and insert a hover/click icon after each one that doesn't already
   * have one. Idempotent — safe to call on every debounced re-injection.
   */
  function injectClaudeAnalysisIcons() {
    const comments = document.querySelectorAll(
      '.timeline-comment, .js-comment-container, [id^="issuecomment-"], [id^="pullrequestreview-"]'
    );
    for (const comment of comments) {
      const body = comment.querySelector('.comment-body, .js-comment-body, .markdown-body');
      if (!body) continue;
      const links = body.querySelectorAll('a[href]');
      for (const link of links) {
        if (!isClaudeAnalysisUrl(link.href)) continue;
        if (link.nextElementSibling && link.nextElementSibling.classList.contains('ghbcp-claude-icon')) continue;
        const icon = buildClaudeAnalysisIcon(link.href);
        link.insertAdjacentElement('afterend', icon);
      }
    }
  }

  // A failed check row's Details link, for a Prow-owned job, points at Prow's
  // log viewer over GCS: https://prow.ci.openshift.org/view/gs/<bucket>/<path>.
  const PROW_VIEW_URL_PREFIX = 'https://prow.ci.openshift.org/view/gs/';
  const failedStepLogCache = new Map(); // prow view URL -> {label, text}|null

  function isProwViewUrl(href) {
    return typeof href === 'string' && href.startsWith(PROW_VIEW_URL_PREFIX);
  }

  /**
   * Fetch (and cache) the failed-step log for a Prow job, via the background
   * worker (which walks the job's GCS artifact tree to find the actual
   * failing step — a test step's build-log.txt, or the image build logs when
   * the job never reached a test step — plus the Claude failure-analysis
   * report an analyze-e2e-failure post-step may have left behind).
   * @param {string} prowUrl - The check row's Details link.
   * @returns {Promise<{label: string|null, text: string|null, analysis: {label: string, text: string}|null}|null>}
   */
  async function fetchFailedStepLog(prowUrl) {
    const cached = failedStepLogCache.get(prowUrl);
    if (cached) {
      // A result fetched before the analyze post-step finished carries no
      // analysis; retry after a short grace period so the report shows up
      // without a page reload.
      const incomplete = !cached.value || !cached.value.analysis;
      if (!incomplete || Date.now() - cached.fetchedAt < 90 * 1000) return cached.value;
    }
    if (!CM.isContextValid()) return null;
    let result = null;
    try {
      const resp = await chrome.runtime.sendMessage({ action: 'getFailedStepLog', url: prowUrl });
      if (resp && (resp.text || (resp.analysis && resp.analysis.text))) {
        result = {
          label: resp.label || 'build-log.txt',
          text: resp.text || null,
          analysis: resp.analysis || null
        };
      }
    } catch (e) {
      result = null;
    }
    failedStepLogCache.set(prowUrl, { value: result, fetchedAt: Date.now() });
    return result;
  }

  /**
   * Render the fetched failure-log data into the inline panel: grep-matched
   * error lines (scrollable) when the raw log has any, else a head of the log.
   * The Claude analysis, when the job's analyze-e2e-failure post-step produced
   * one, is always rendered in its own scrollable block — alongside the
   * matched error lines, not instead of them. The "Full log" button always
   * opens the complete text in a modal.
   * @param {{panel: HTMLElement, title: HTMLElement, body: HTMLElement}} panel
   * @param {{label: string|null, text: string|null, analysis: {label: string, text: string}|null}|null} result
   */
  function renderInlineLogPanel(panel, result) {
    // A retry can re-render the same panel once the analysis lands; drop any
    // block from a previous render so it never appears twice.
    const staleAnalysis = panel.panel.querySelector('.ghbcp-log-inline-analysis');
    if (staleAnalysis) staleAnalysis.remove();
    if (!result) {
      panel.title.textContent = 'Failure log errors';
      panel.body.textContent = 'Failed to load log.';
      return;
    }
    const matches = result.text
      ? extractErrorLines(result.text, liveLogic.errorLinePatterns, liveLogic.maxErrorLines)
      : [];
    const analysisText = result.analysis ? result.analysis.text : null;
    if (matches.length > 0) {
      panel.title.textContent = `Failure log errors (${matches.length}) · ${result.label || ''}`.trim();
      panel.body.textContent = matches.map(m => `${m.line}: ${m.text}`).join('\n');
      // The two blocks answer different questions (which lines failed vs. why
      // and what to do), so keep the report visible below the matched lines.
      if (analysisText) {
        const analysisEl = document.createElement('pre');
        analysisEl.className = 'ghbcp-log-inline-analysis';
        analysisEl.textContent = `━━━ Claude failure analysis (${result.analysis.label}) ━━━\n\n${analysisText}`;
        panel.panel.appendChild(analysisEl);
      }
    } else if (analysisText) {
      panel.title.textContent = 'Claude failure analysis — no error lines matched in the step log';
      panel.body.textContent = analysisText.slice(0, 4000);
    } else if (result.text) {
      panel.title.textContent = 'Failure log — no error lines matched';
      panel.body.textContent = result.text.slice(0, 4000);
    } else {
      panel.title.textContent = 'Failure log errors';
      panel.body.textContent = 'Failed to load log.';
    }
  }

  /**
   * Open the complete failure analysis + step log in the modal viewer.
   * @param {string} prowUrl
   */
  async function openFullLogModal(prowUrl) {
    const modalBody = openTextModal('Failure Analysis / Step Log');
    const result = await fetchFailedStepLog(prowUrl);
    if (!result) {
      modalBody.textContent = 'Failed to load log.';
      return;
    }
    const sections = [];
    if (result.analysis) {
      sections.push(`━━━ Claude failure analysis (${result.analysis.label}) ━━━\n\n${result.analysis.text}`);
    }
    if (result.text) {
      sections.push(`━━━ ${result.label} ━━━\n\n${result.text}`);
    }
    modalBody.textContent = sections.length > 0 ? sections.join('\n\n\n') : 'Failed to load log.';
  }

  /**
   * Build the on-page, scrollable failure-log panel inserted under a failed
   * check row: grep-matched error lines first (the quick skim), with a
   * "Full log" button for the complete text and analysis.
   * @param {{onFullLog: Function, onClose: Function}} handlers
   * @param {string} [tagName] - 'li' when inserted into a check-row list.
   * @returns {{panel: HTMLElement, title: HTMLElement, body: HTMLElement}}
   */
  function buildInlineLogPanel(handlers, tagName = 'div') {
    const panel = document.createElement(tagName);
    panel.className = 'ghbcp-log-inline-panel';
    panel.setAttribute('role', 'region');
    panel.setAttribute('aria-label', 'Failure log errors');

    const header = document.createElement('div');
    header.className = 'ghbcp-log-inline-header';

    const title = document.createElement('span');
    title.className = 'ghbcp-log-inline-title';
    title.textContent = 'Failure log errors';

    const fullBtn = document.createElement('button');
    fullBtn.type = 'button';
    fullBtn.className = 'ghbcp-log-inline-btn';
    fullBtn.textContent = 'Full log';
    fullBtn.setAttribute('aria-label', 'Open the full failure analysis and step log');

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'ghbcp-log-inline-btn ghbcp-log-inline-close';
    closeBtn.textContent = '×';
    closeBtn.setAttribute('aria-label', 'Close failure log errors');

    const body = document.createElement('pre');
    body.className = 'ghbcp-log-inline-body';
    body.textContent = 'Loading…';

    header.appendChild(title);
    header.appendChild(fullBtn);
    header.appendChild(closeBtn);
    panel.appendChild(header);
    panel.appendChild(body);

    addTapListener(fullBtn, () => handlers.onFullLog());
    addTapListener(closeBtn, () => handlers.onClose());
    return { panel, title, body };
  }

  /**
   * Build the small log icon inserted next to a failed check row: hover shows
   * a truncated preview tooltip, click toggles an inline, scrollable panel of
   * grep-matched error lines on the page (with a "Full log" button for the
   * complete analysis + log in a modal).
   * @param {string} prowUrl
   * @param {HTMLElement} [row] - The check row, so the inline panel anchors under it.
   * @returns {HTMLButtonElement}
   */
  function buildFailedStepLogIcon(prowUrl, row) {
    const icon = document.createElement('button');
    icon.type = 'button';
    icon.className = 'ghbcp-log-icon';
    icon.setAttribute('aria-label', 'View failure analysis / failed step log');
    icon.title = 'Claude failure analysis (when present) + failed step log — hover for preview, click for error lines';
    icon.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M0 1.75C0 .784.784 0 1.75 0h12.5C15.216 0 16 .784 16 1.75v12.5A1.75 1.75 0 0114.25 16H1.75A1.75 1.75 0 010 14.25V1.75zm1.75-.25a.25.25 0 00-.25.25v12.5c0 .138.112.25.25.25h12.5a.25.25 0 00.25-.25V1.75a.25.25 0 00-.25-.25H1.75zM3.75 4h1.5a.75.75 0 010 1.5h-1.5a.75.75 0 010-1.5zm0 3h5.5a.75.75 0 010 1.5h-5.5a.75.75 0 010-1.5zm0 3h3.5a.75.75 0 010 1.5h-3.5a.75.75 0 010-1.5z"/></svg>';

    let tooltip = null;
    let hideTimer = null;
    let inlinePanel = null;

    function closeInlinePanel() {
      if (inlinePanel) {
        inlinePanel.panel.remove();
        inlinePanel = null;
      }
      icon.classList.remove('ghbcp-log-icon-open');
      icon.setAttribute('aria-expanded', 'false');
    }

    icon.addEventListener('mouseenter', async () => {
      clearTimeout(hideTimer);
      if (tooltip || inlinePanel) return;
      tooltip = showHoverTooltip(icon, 'Loading…');
      const result = await fetchFailedStepLog(prowUrl);
      if (!tooltip) return;
      const preview = result ? (result.analysis ? result.analysis.text : result.text) : null;
      tooltip.textContent = preview
        ? preview.slice(0, 600) + (preview.length > 600 ? '…' : '')
        : 'Failed to load log.';
    });
    icon.addEventListener('mouseleave', () => {
      hideTimer = setTimeout(() => {
        if (tooltip) { tooltip.remove(); tooltip = null; }
      }, 150);
    });
    addTapListener(icon, async () => {
      if (inlinePanel) { closeInlinePanel(); return; }
      if (tooltip) { tooltip.remove(); tooltip = null; }
      icon.classList.add('ghbcp-log-icon-open');
      icon.setAttribute('aria-expanded', 'true');
      // Insert as a separate full-width row *after* the check row instead of
      // inside it: check rows are non-wrapping flex rows, so an inline block
      // would be squeezed next to the controls instead of scrolling below.
      inlinePanel = buildInlineLogPanel({
        onFullLog: () => openFullLogModal(prowUrl),
        onClose: closeInlinePanel
      }, row && row.tagName === 'LI' ? 'li' : 'div');
      if (row && row.parentElement) {
        row.insertAdjacentElement('afterend', inlinePanel.panel);
      } else {
        (icon.parentElement || document.body).appendChild(inlinePanel.panel);
      }
      const result = await fetchFailedStepLog(prowUrl);
      if (!inlinePanel) return; // closed while the fetch was in flight
      renderInlineLogPanel(inlinePanel, result);
    });

    return icon;
  }

  /**
   * Fetch the full affected-jobs list for the current PR via the background
   * worker, caching per listing URL. Returns null when no REHEARSALNOTIFIER
   * listing link exists or the fetch fails — callers fall back to the scraped
   * (25-row) comment table.
   * @returns {Promise<{name: string, status: 'pending'}[]|null>}
   */
  async function fetchFullRehearsalJobs() {
    const url = findRehearsalListUrl();
    if (!url || !CM.isContextValid()) return null;
    if (url === lastRehearsalJobsUrl && lastRehearsalJobs) return lastRehearsalJobs;
    try {
      const resp = await chrome.runtime.sendMessage({ action: 'getRehearsalJobs', url });
      if (resp && resp.jobs && resp.jobs.length > 0) {
        lastRehearsalJobsUrl = url;
        lastRehearsalJobs = resp.jobs.map(j => ({ name: j.name, status: 'pending' }));
        return lastRehearsalJobs;
      }
    } catch (e) {
      // fall through to scraped table
    }
    return null;
  }

  /**
   * Fetch branch names for the current repo via the background worker
   * (GitHub API) for the cherry-pick branch picker. Cached per repo.
   * @returns {Promise<{name: string, status: 'pending'}[]|null>}
   */
  async function fetchRepoBranches() {
    if (!CM.isContextValid() || !currentRepo) return null;
    // Capture the repo BEFORE awaiting: a fetch started on PR A that
    // resolves after navigation to PR B must not write A's branches into
    // the cache keyed as B's (the picker continuation bails on the
    // navigation generation bump, but this cache write happens inside the
    // fetch, before that guard).
    const repo = currentRepo;
    if (lastRepoBranches && lastRepoBranchesRepo === repo) return lastRepoBranches;
    try {
      const resp = await chrome.runtime.sendMessage({ action: 'getRepoBranches', repo });
      if (resp && resp.branches && resp.branches.length > 0) {
        if (currentRepo !== repo) return null;
        lastRepoBranchesRepo = repo;
        lastRepoBranches = resp.branches.map(name => ({ name, status: 'pending' }));
        return lastRepoBranches;
      }
    } catch (e) {
      // fall through to free-form input
    }
    return null;
  }

  /**
   * Ask the background service worker for presubmit CI jobs for the current repo
   * and base branch.  Returns null when the extension context is invalid, the repo
   * is unknown, or the background worker returns no data.
   * @returns {Promise<Object[]|null>} Array of presubmit job objects, or null.
   */
  async function fetchPresubmitJobs() {
    if (!CM.isContextValid() || !currentRepo) return null;
    try {
      const resp = await chrome.runtime.sendMessage({
        action: 'getPresubmitJobs',
        repo: currentRepo,
        branch: detectTargetBranch(),
        prNumber: getPRNumber()
      });
      return resp && resp.jobs ? resp.jobs : null;
    } catch (e) {
      return null;
    }
  }

  /**
   * Fetch (and cache, per repo+PR) the current PR's own head commit SHA.
   * See fetchRehearsalPresubmitEntries()'s doc comment for why this is needed.
   * @returns {Promise<string|null>}
   */
  async function fetchConfigRepoHeadSha() {
    if (!CM.isContextValid() || !currentRepo) return null;
    const prNumber = getPRNumber();
    const key = `${currentRepo}#${prNumber}`;
    if (key === lastHeadShaKey) return lastHeadSha;
    try {
      const resp = await chrome.runtime.sendMessage({ action: 'getPRHeadSha', repo: currentRepo, prNumber });
      lastHeadShaKey = key;
      lastHeadSha = (resp && resp.headSha) || null;
      return lastHeadSha;
    } catch (e) {
      return null;
    }
  }

  /**
   * Fetch (and cache) presubmit entries for an arbitrary org/repo/branch —
   * unlike fetchPresubmitJobs() (always the current page's own repo, at its
   * base branch), a rehearsal check's context names some OTHER repo/branch
   * entirely (e.g. a kubevirt-datamover-controller job rehearsed from an
   * openshift/release PR). `configRef` is normally the openshift/release PR's
   * own head SHA (not its base branch / 'master'): a rehearsal specifically
   * tests job-config changes an *unmerged* PR itself is making, which may not
   * exist at the merged branch yet.
   * @param {string} org
   * @param {string} repoName
   * @param {string} branch
   * @param {string|null} configRef
   * @returns {Promise<Object[]|null>}
   */
  async function fetchRehearsalPresubmitEntries(org, repoName, branch, configRef) {
    if (!CM.isContextValid()) return null;
    const cacheKey = `${configRef || ''}:${org}/${repoName}#${branch}`;
    if (rehearsalPresubmitCache.has(cacheKey)) return rehearsalPresubmitCache.get(cacheKey);
    let jobs = null;
    try {
      const resp = await chrome.runtime.sendMessage({
        action: 'getPresubmitJobs',
        repo: `${org}/${repoName}`,
        branch,
        prNumber: null,
        configRef: configRef || undefined
      });
      jobs = (resp && resp.jobs) || null;
    } catch (e) {
      jobs = null;
    }
    rehearsalPresubmitCache.set(cacheKey, jobs);
    return jobs;
  }

  /**
   * Resolve exact `/pj-rehearse <job>` job names for a batch of failed
   * "ci/rehearse/..." check names in one pass, deduping the presubmit-YAML
   * fetch per distinct org/repo/branch (multiple failed checks on one PR
   * commonly share the same target repo/branch).
   * @param {string[]} checkNames - Distinct check names to resolve.
   * @returns {Promise<Map<string, {jobName:string}|{ambiguous:true,count:number}|null>>}
   */
  async function resolveRehearsalJobNames(checkNames) {
    const result = new Map();
    const parsedByCheckName = new Map();
    const groups = new Map(); // "org/repo#branch" -> {org, repo, branch, checkNames: []}

    for (const checkName of checkNames) {
      const parsed = parseRehearsalCheckContext(checkName);
      if (!parsed) { result.set(checkName, null); continue; }
      parsedByCheckName.set(checkName, parsed);
      const groupKey = `${parsed.org}/${parsed.repo}#${parsed.branch}`;
      if (!groups.has(groupKey)) groups.set(groupKey, { ...parsed, checkNames: [] });
      groups.get(groupKey).checkNames.push(checkName);
    }
    if (groups.size === 0) return result;

    const configRef = await fetchConfigRepoHeadSha();

    await Promise.all(Array.from(groups.values()).map(async (group) => {
      const entries = await fetchRehearsalPresubmitEntries(group.org, group.repo, group.branch, configRef);
      for (const checkName of group.checkNames) {
        const parsed = parsedByCheckName.get(checkName);
        result.set(checkName, entries ? findRehearsalJobMatch(entries, parsed.shortName) : null);
      }
    }));
    return result;
  }

  /**
   * Show a floating job-picker dialog anchored to `anchorBtn` for commands that
   * need a CI job name as input.  Populates the list from rehearsal comments,
   * presubmit config, or scraped check names (in that order of preference).
   * Handles multi-select, keyboard navigation, search filtering, and optional
   * confirmation before posting.
   * @param {Object}                command   - Command descriptor (hasJobPicker, jobSource, jobPickerFilter, etc.).
   * @param {Object}                context   - Context data (repoName, prNumber).
   * @param {HTMLButtonElement|null} anchorBtn - Button that triggered the picker, or null.
   * @returns {Promise<void>}
   */
  async function showTestJobPicker(command, context, anchorBtn) {
    // Claim this dialog slot synchronously, before any await: a newer
    // picker/popover opening while this request fetches its job list bumps
    // the generation past `generation`, and the continuation below bails
    // instead of attaching on top of (or closing) the newer dialog.
    const generation = ++dialogGeneration;
    closeOpenDialogs();

    const usePresubmits = (command.commandTemplate || '').startsWith('/test');
    const filter = command.jobPickerFilter || 'all';
    let jobs;

    if (command.jobSource === 'rehearsals') {
      jobs = await fetchFullRehearsalJobs() || scrapeRehearsalNames();
    } else if (command.jobSource === 'branches') {
      jobs = await fetchRepoBranches();
      if (!jobs) {
        // Branch list unavailable (rate limit, offline) — free-form input
        // instead. Guard the generation first: if a newer dialog (e.g. a
        // CC User popover) opened while the fetch was in flight, the
        // fallback would close it and discard whatever was typed there.
        if (generation !== dialogGeneration) return;
        showInputPopover(command, context, anchorBtn);
        return;
      }
    } else if (usePresubmits && lastPresubmitJobs && lastPresubmitJobs.length > 0) {
      const liveInfo = buildLiveCheckInfoMap();
      jobs = lastPresubmitJobs.map(j => {
        const live = liveInfo.get(j.context) || liveInfo.get(j.jobName) || liveInfo.get(j.name);
        return {
          name: j.name,
          // Prefer whatever GitHub is actually showing for this check right now
          // (matched by Prow context or raw job name) over the config-derived
          // guess — a required job defaults to 'passed' only because Prow
          // config doesn't say otherwise, but the page might show it failing.
          status: (live && live.status) || (j.optional ? 'pending' : 'passed'),
          // A previously overridden job still shows green here; carry the
          // marker through so the picker can highlight it for retriggering.
          overriddenBy: (live && live.overriddenBy) || null,
          context: j.context,
          jobName: j.jobName
        };
      });
    }

    if (!jobs) {
      jobs = scrapeCheckNames();
      // Deliberately NOT matchesJobStatusFilter(): that helper's overridden→failed
      // bucketing is for retrigger selection (/test). This pre-filter serves the
      // stock /override command, where an already-overridden (green) check is a
      // no-op target — it must stay hidden, so 'failed' here means strictly red.
      if (filter === 'failed') {
        jobs = jobs.filter(j => j.status === 'failed');
      } else if (filter === 'pending') {
        jobs = jobs.filter(j => j.status === 'pending');
      }
    }

    const selected = new Set();
    // Chain submission order: insertion order (click order) by default — the
    // reorder panel in sequential (Chain picks) mode mutates this in place.
    // Kept in lockstep with `selected` by the change handlers below.
    const chainOrder = [];
    const template = command.commandTemplate || '/test {input}';

    const picker = document.createElement('div');
    picker.className = 'ghbcp-job-picker';
    picker.setAttribute('role', 'dialog');
    picker.setAttribute('aria-modal', 'true');
    picker.setAttribute('aria-label', 'Select CI jobs to run');

    const header = document.createElement('div');
    header.className = 'ghbcp-job-picker-header';

    const searchInput = document.createElement('input');
    searchInput.type = 'text';
    searchInput.className = 'ghbcp-job-picker-search';
    searchInput.placeholder = 'Search jobs... (' + jobs.length + ' available)';
    searchInput.setAttribute('aria-label', 'Search CI jobs');
    header.appendChild(searchInput);

    // Status filter, composed with the search box: pick "Failed" and then
    // "Select All" to queue exactly the failed checks. Overridden checks
    // count as failed (see matchesJobStatusFilter). Counts are recomputed on
    // every live-status refresh (refreshLiveStatuses).
    let statusFilter = 'all';
    const countByFilter = { all: 0, failed: 0, pending: 0, passed: 0 };
    const recountJobs = () => {
      countByFilter.all = jobs.length;
      countByFilter.failed = 0;
      countByFilter.pending = 0;
      countByFilter.passed = 0;
      for (const j of jobs) {
        if (matchesJobStatusFilter(j, 'failed')) countByFilter.failed++;
        else if (matchesJobStatusFilter(j, 'pending')) countByFilter.pending++;
        else countByFilter.passed++;
      }
    };
    recountJobs();
    const statusSelect = document.createElement('select');
    statusSelect.className = 'ghbcp-job-picker-status';
    statusSelect.setAttribute('aria-label', 'Filter jobs by status');
    statusSelect.title = 'Filter jobs by status — overridden checks count as failed';
    const statusOptions = {};
    for (const [value, label] of [['all', 'All'], ['failed', 'Failed'], ['pending', 'Pending'], ['passed', 'Passed']]) {
      const opt = document.createElement('option');
      opt.value = value;
      statusOptions[value] = { opt, label };
      statusSelect.appendChild(opt);
    }
    const syncStatusLabels = () => {
      for (const value of Object.keys(statusOptions)) {
        const { opt, label } = statusOptions[value];
        opt.textContent = `${label} (${countByFilter[value]})`;
      }
    };
    syncStatusLabels();
    header.appendChild(statusSelect);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'ghbcp-job-picker-close';
    closeBtn.textContent = '✕';
    closeBtn.setAttribute('aria-label', 'Close job picker');
    addTapListener(closeBtn, () => {
      closePicker();
    });
    header.appendChild(closeBtn);

    picker.appendChild(header);

    const list = document.createElement('div');
    list.className = 'ghbcp-job-picker-list';
    list.setAttribute('role', 'list');

    const footer = document.createElement('div');
    footer.className = 'ghbcp-job-picker-footer';

    const selectAllLabel = document.createElement('label');
    selectAllLabel.className = 'ghbcp-job-picker-select-all';
    const selectAllCb = document.createElement('input');
    selectAllCb.type = 'checkbox';
    selectAllLabel.appendChild(selectAllCb);
    selectAllLabel.appendChild(document.createTextNode(' Select All'));
    footer.appendChild(selectAllLabel);

    // joinMode 'choose' defers the parallel-vs-chain decision to this toggle.
    // Unchecked (default) keeps the historical parallel behavior: one command
    // per selected branch. Checked joins every selection into a single
    // space-separated command — for /cherry-pick that is Prow's sequential
    // chain: only the first branch is picked now, the remaining branches are
    // embedded in the new cherry-pick PR's body and hop forward one merge at
    // a time (see buildJoinedCommandText).
    let chainCb = null;
    if (command.joinMode === 'choose') {
      const chainLabel = document.createElement('label');
      chainLabel.className = 'ghbcp-job-picker-chain';
      chainLabel.title =
        'Unchecked: one command per branch — independent, parallel cherry-pick PRs.\n' +
        'Checked: a single "/cherry-pick branch1 branch2 …" command — Prow cherry-picks the first branch now and carries the remaining branches forward in each new cherry-pick PR (one branch per merge).';
      chainCb = document.createElement('input');
      chainCb.type = 'checkbox';
      chainLabel.appendChild(chainCb);
      chainLabel.appendChild(document.createTextNode(' Chain picks'));
      footer.appendChild(chainLabel);
    }

    // Sequential-mode chain-order editor, hidden until the user clicks
    // Reorder. The chain order starts as click order; this panel is where it
    // gets rearranged — drag grabbers for pointer input, ↑/↓ buttons for
    // touch screens (HTML5 drag-and-drop doesn't fire there) and keyboard.
    const orderPanel = document.createElement('div');
    orderPanel.className = 'ghbcp-job-picker-order';
    orderPanel.hidden = true;

    const orderHint = document.createElement('div');
    orderHint.className = 'ghbcp-job-picker-order-hint';
    orderHint.textContent = 'Chain order — the first branch is cherry-picked now; the rest carry forward in this order. Drag rows or use ↑/↓.';
    orderPanel.appendChild(orderHint);

    const orderList = document.createElement('div');
    orderList.className = 'ghbcp-job-picker-order-list';
    orderList.setAttribute('role', 'list');
    orderList.setAttribute('aria-label', 'Cherry-pick chain order');
    orderPanel.appendChild(orderList);

    let dragName = null;
    let dragSnapshot = null;
    // Set by an order row's drop handler — only a drop that landed on an
    // order row may commit the dragged order (see dragend).
    let dropHandled = false;

    /** Rebuild chainOrder from the panel's row order (after a drag finishes). */
    function syncChainOrderFromDOM() {
      chainOrder.length = 0;
      orderList.querySelectorAll('[data-order-name]').forEach(el => {
        chainOrder.push(el.dataset.orderName);
      });
    }

    /** Move a chain entry one slot up (-1) or down (+1). */
    function moveChainOrderItem(name, delta) {
      const idx = chainOrder.indexOf(name);
      const next = idx + delta;
      if (idx === -1 || next < 0 || next >= chainOrder.length) return;
      chainOrder.splice(idx, 1);
      chainOrder.splice(next, 0, name);
      renderChainOrder();
      // The rebuild above replaced the focused button; put focus back on the
      // moved row's arrow so repeated presses (and the picker's focus trap)
      // keep working. Fall back to the other arrow when the pressed one is
      // now disabled at the end of the list.
      const movedRow = orderList.querySelector(`[data-order-name="${CSS.escape(name)}"]`);
      if (!movedRow) return;
      const arrows = movedRow.querySelectorAll('.ghbcp-job-picker-order-move');
      const preferred = arrows[delta < 0 ? 0 : 1];
      const target = preferred && !preferred.disabled
        ? preferred
        : movedRow.querySelector('.ghbcp-job-picker-order-move:not([disabled])');
      if (target) target.focus();
    }

    /**
     * Rebuild the order-editor rows from `chainOrder`. Never call mid-drag —
     * it would remove the node the browser is dragging; drag moves DOM nodes
     * and syncs the array back on dragend.
     */
    function renderChainOrder() {
      orderList.textContent = '';
      chainOrder.forEach((name, idx) => {
        const row = document.createElement('div');
        row.className = 'ghbcp-job-picker-order-item';
        row.dataset.orderName = name;
        row.setAttribute('role', 'listitem');
        row.draggable = true;
        row.title = 'Drag to reorder';

        const grab = document.createElement('span');
        grab.className = 'ghbcp-job-picker-grabber';
        grab.textContent = '⠿';
        grab.setAttribute('aria-hidden', 'true');
        row.appendChild(grab);

        const pos = document.createElement('span');
        pos.className = 'ghbcp-job-picker-order-pos';
        pos.textContent = String(idx + 1);
        row.appendChild(pos);

        const nameSpan = document.createElement('span');
        nameSpan.className = 'ghbcp-job-name';
        nameSpan.textContent = name;
        row.appendChild(nameSpan);

        const up = document.createElement('button');
        up.type = 'button';
        up.className = 'ghbcp-job-picker-order-move';
        up.textContent = '↑';
        up.disabled = idx === 0;
        up.setAttribute('aria-label', `Move ${name} up`);
        addTapListener(up, () => moveChainOrderItem(name, -1));
        row.appendChild(up);

        const down = document.createElement('button');
        down.type = 'button';
        down.className = 'ghbcp-job-picker-order-move';
        down.textContent = '↓';
        down.disabled = idx === chainOrder.length - 1;
        down.setAttribute('aria-label', `Move ${name} down`);
        addTapListener(down, () => moveChainOrderItem(name, 1));
        row.appendChild(down);

        // Pressing an ↑/↓ button must never start a row drag — the couple of
        // pixels of movement in a normal click would otherwise hijack it.
        let pressOnButton = false;
        row.addEventListener('mousedown', (e) => {
          pressOnButton = !!(e.target.closest &&
            e.target.closest('.ghbcp-job-picker-order-move'));
        });
        row.addEventListener('dragstart', (e) => {
          if (pressOnButton) {
            pressOnButton = false;
            e.preventDefault();
            return;
          }
          dragName = name;
          dragSnapshot = chainOrder.slice();
          dropHandled = false;
          row.classList.add('dragging');
          if (e.dataTransfer) {
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', name);
          }
        });
        row.addEventListener('dragover', (e) => {
          if (!dragName) return;
          // Accept the drop on every row — including the dragged row, which
          // slides under the pointer as it moves: without preventDefault()
          // here the browser marks the position invalid, so releasing over
          // the dragged row itself would cancel the whole drag.
          e.preventDefault();
          if (dragName === name) return;
          const dragRow = orderList.querySelector('.dragging');
          if (!dragRow) return;
          // Insert into the slot under the pointer: above the row's midpoint
          // goes before it, below goes after it.
          const rect = row.getBoundingClientRect();
          const after = (e.clientY - rect.top) > rect.height / 2;
          orderList.insertBefore(dragRow, after ? row.nextSibling : row);
        });
        row.addEventListener('drop', (e) => {
          e.preventDefault();
          dropHandled = true;
        });
        row.addEventListener('dragend', (e) => {
          row.classList.remove('dragging');
          // A drop outside the order rows (e.g. on the search input, which
          // natively accepts the dragged text) can still report a non-none
          // dropEffect — commit only when an order row's drop handler ran.
          const cancelled = !dropHandled ||
            (e.dataTransfer && e.dataTransfer.dropEffect === 'none');
          if (cancelled && dragSnapshot) {
            // Escape (or a drop outside the list) cancels the drag — undo the
            // live DOM row moves so a cancelled drag doesn't quietly reorder.
            chainOrder.length = 0;
            chainOrder.push(...dragSnapshot);
          } else {
            syncChainOrderFromDOM();
          }
          dragName = null;
          dragSnapshot = null;
          renderChainOrder();
        });

        orderList.appendChild(row);
      });
    }

    // Sequential mode gets an explicit Reorder affordance: the chain order
    // starts as click order and can be rearranged before submitting.
    let reorderBtn = null;
    if (command.joinMode === 'choose') {
      reorderBtn = document.createElement('button');
      reorderBtn.type = 'button';
      reorderBtn.className = 'ghbcp-btn ghbcp-btn-neutral ghbcp-job-picker-reorder';
      reorderBtn.textContent = 'Reorder';
      reorderBtn.title = 'Edit the chain order — the first branch is cherry-picked now; the rest carry forward in this order.';
      reorderBtn.hidden = true;
      footer.appendChild(reorderBtn);
      chainCb.addEventListener('change', () => {
        reorderBtn.hidden = !chainCb.checked;
        if (!chainCb.checked) {
          orderPanel.hidden = true;
          reorderBtn.textContent = 'Reorder';
        }
        updateFooter();
      });
      addTapListener(reorderBtn, () => {
        const opening = orderPanel.hidden;
        orderPanel.hidden = !opening;
        reorderBtn.textContent = opening ? 'Done ordering' : 'Reorder';
        if (opening) renderChainOrder();
        // Collapsing the panel can change whether the button should be
        // disabled (its state also depends on the selection count).
        updateFooter();
      });
    }

    const countSpan = document.createElement('span');
    countSpan.className = 'ghbcp-job-picker-count';
    countSpan.setAttribute('aria-live', 'polite');
    countSpan.setAttribute('aria-atomic', 'true');
    footer.appendChild(countSpan);

    const submitBtn = document.createElement('button');
    submitBtn.type = 'button';
    submitBtn.className = 'ghbcp-btn ghbcp-btn-primary ghbcp-job-picker-submit';
    submitBtn.disabled = true;
    submitBtn.setAttribute('aria-label', (command.label || 'Run') + ' selected jobs');
    footer.appendChild(submitBtn);

    /**
     * Refresh footer state after any selection or filter change: selection
     * count, submit label, Reorder disabled state, order-editor rows, and
     * the Select All tri-state.
     */
    function updateFooter() {
      const count = selected.size;
      countSpan.textContent = count + ' selected';
      submitBtn.textContent = (command.label || 'Run') + ' Selected' + (count > 0 ? ' (' + count + ')' : '');
      submitBtn.disabled = count === 0;
      // Nothing to reorder with fewer than two branches — but keep the button
      // live while the panel is open so "Done ordering" can always collapse it.
      if (reorderBtn) reorderBtn.disabled = count < 2 && orderPanel.hidden;
      // Keep a visible chain-order editor in lockstep with selection changes
      // and search filtering — but never rebuild it mid-drag: removing the
      // row the browser is dragging would cancel the drag without a dragend,
      // stranding dragName/dragSnapshot.
      if (!orderPanel.hidden && !dragName) renderChainOrder();
      const visibleItems = list.querySelectorAll('.ghbcp-job-picker-item');
      const visibleNames = Array.from(visibleItems).map(el => el.dataset.jobName);
      const allVisible = visibleNames.length > 0 && visibleNames.every(name => selected.has(name));
      const someVisible = visibleNames.some(name => selected.has(name));
      selectAllCb.checked = allVisible;
      // The native indeterminate property is the correct mechanism for the mixed state;
      // setting aria-checked on a native checkbox conflicts with its implicit ARIA semantics.
      selectAllCb.indeterminate = !allVisible && someVisible;
    }

    function renderJobs(searchFilter) {
      list.innerHTML = '';
      let filtered = searchFilter
        ? jobs.filter(j => matchesJobSearch(j.name, searchFilter))
        : jobs.slice();
      if (statusFilter !== 'all') {
        filtered = filtered.filter(j => matchesJobStatusFilter(j, statusFilter));
      }

      if (filtered.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'ghbcp-job-picker-empty';
        empty.textContent = searchFilter
          ? (statusFilter !== 'all' ? `No matching ${statusFilter} jobs` : 'No matching jobs')
          : (statusFilter !== 'all' ? `No ${statusFilter} jobs` : 'No CI jobs found on this page');
        list.appendChild(empty);
        updateFooter();
        return;
      }

      // Overridden checks report "passed" (Prow's override plugin sets the
      // context to success), which would otherwise bury them at the bottom of
      // the list with genuinely green jobs. Rank them between pending and
      // passed and badge them, so a job that only went green via /override is
      // still easy to find and retrigger once its base-branch fix lands.
      const order = { failed: 0, pending: 1, passed: 2 };
      const sortRank = job => (job.overriddenBy ? 1.5 : order[job.status]);
      // `filtered` is always a fresh copy (search and/or status filter run
      // through .filter()), so sorting in place is safe.
      const sorted = filtered.sort((a, b) => sortRank(a) - sortRank(b));

      for (const job of sorted) {
        const overridden = !!job.overriddenBy;
        const item = document.createElement('div');
        item.className = 'ghbcp-job-picker-item' +
          (selected.has(job.name) ? ' selected' : '') +
          (overridden ? ' ghbcp-job-picker-item-overridden' : '');
        item.dataset.jobName = job.name;
        item.setAttribute('role', 'listitem');

        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.className = 'ghbcp-job-picker-checkbox';
        cb.checked = selected.has(job.name);
        cb.setAttribute('aria-label', `${job.name} (${job.status || 'unknown'}` +
          (overridden ? `, overridden by ${job.overriddenBy}` : '') + ')');
        item.appendChild(cb);

        const dot = document.createElement('span');
        dot.className = `ghbcp-job-dot ghbcp-job-dot-${job.status}`;
        dot.setAttribute('aria-hidden', 'true');
        item.appendChild(dot);

        const nameSpan = document.createElement('span');
        nameSpan.className = 'ghbcp-job-name';
        nameSpan.textContent = job.name;
        item.appendChild(nameSpan);

        if (overridden) {
          const badge = document.createElement('span');
          badge.className = 'ghbcp-job-badge-overridden';
          badge.textContent = 'Overridden';
          badge.title = `Overridden by ${job.overriddenBy} — Prow last reported this job ` +
            'failed and marked the status green. Select it to /test it again, e.g. once ' +
            'the base branch carries the fix.';
          item.appendChild(badge);
        }

        // Keep checkbox and selected-set in sync regardless of input method
        // (mouse click on item row, direct click on checkbox, or keyboard Space).
        cb.addEventListener('change', () => {
          if (cb.checked) {
            selected.add(job.name);
            if (!chainOrder.includes(job.name)) chainOrder.push(job.name);
            item.classList.add('selected');
          } else {
            selected.delete(job.name);
            const orderIdx = chainOrder.indexOf(job.name);
            if (orderIdx !== -1) chainOrder.splice(orderIdx, 1);
            item.classList.remove('selected');
          }
          updateFooter();
        });

        addTapListener(item, (e) => {
          // When the checkbox itself is clicked the browser already toggles it
          // and fires the 'change' event above — avoid double-toggling.
          if (e.target === cb) return;
          cb.checked = !cb.checked;
          cb.dispatchEvent(new Event('change'));
        }, (e) => e.target !== cb);

        list.appendChild(item);
      }
      updateFooter();
    }

    selectAllCb.addEventListener('change', (e) => {
      e.stopPropagation();
      const visibleItems = list.querySelectorAll('.ghbcp-job-picker-item');
      if (selectAllCb.checked) {
        visibleItems.forEach(el => {
          selected.add(el.dataset.jobName);
          if (!chainOrder.includes(el.dataset.jobName)) chainOrder.push(el.dataset.jobName);
          el.classList.add('selected');
          el.querySelector('.ghbcp-job-picker-checkbox').checked = true;
        });
      } else {
        visibleItems.forEach(el => {
          selected.delete(el.dataset.jobName);
          const orderIdx = chainOrder.indexOf(el.dataset.jobName);
          if (orderIdx !== -1) chainOrder.splice(orderIdx, 1);
          el.classList.remove('selected');
          el.querySelector('.ghbcp-job-picker-checkbox').checked = false;
        });
      }
      updateFooter();
    });

    addTapListener(submitBtn, () => {
      if (selected.size === 0) return;
      // /override targets Prow status contexts, so normalize each scraped check
      // name (e.g. "Lint / Lint (ubuntu-latest) (pull_request)") to the context
      // Prow/tide actually see ("Lint (ubuntu-latest)"). Other commands (/test)
      // use the job name as-is.
      const isOverride = template.trimStart().startsWith('/override');
      const isTest = template.trimStart().startsWith('/test');

      // /test only reaches jobs Prow owns (isProwManagedCheck()). When this
      // picker's jobs came from scrapeCheckNames() (lastPresubmitJobs was
      // unavailable, so entries carry isProwManaged/runId/jobId — see that
      // function), route selected GitHub-Actions-native jobs through the real
      // rerun API instead of folding them into a /test comment Prow would
      // just bounce as "target not found". Without a token configured there's
      // no way to fire that call, so fall back to the old behavior (still
      // posted as /test — a harmless no-op for those, same as a single
      // check row's rerun-hint-link fallback).
      // chainOrder, not Set iteration order: the reorder panel may have
      // rearranged the chain (the first entry is the branch Prow picks now).
      let commentNames = chainOrder.filter(n => selected.has(n));
      let rerunJobs = [];
      if (isTest && lastGithubToken) {
        const jobsByName = new Map(jobs.map(j => [j.name, j]));
        const prowNames = [];
        for (const name of commentNames) {
          const job = jobsByName.get(name);
          if (job && job.isProwManaged === false && job.runId && job.jobId) {
            rerunJobs.push(job);
          } else {
            prowNames.push(name);
          }
        }
        commentNames = prowNames;
      }

      const names = commentNames.map(n =>
        CM.sanitizeCommand(isOverride ? CM.getOverrideContext(n) : n));
      // 'choose' commands (the /cherry-pick picker) resolve their join mode
      // from the Chain-picks toggle at submit time: checked → one
      // space-separated command (Prow's sequential cherry-pick chain),
      // unchecked → one command per branch (parallel picks).
      let joinMode = command.joinMode;
      if (joinMode === 'choose') {
        joinMode = (chainCb && chainCb.checked) ? 'single-command' : '';
      }
      // 'single-command' joins space-separated (/cherrypick a b); the comma
      // variant exists for /jira backport, whose plugin requires "a,b". A
      // comma inside a name can't be expressed in a comma-joined argument
      // (the /jira backport parser has no escaping) — surface the conflict
      // and keep the picker open instead of emitting an ambiguous command.
      if (joinMode === 'single-command-comma') {
        const unsafe = names.filter(n => n.includes(','));
        if (unsafe.length > 0) {
          alert(`Comma-separated submission cannot include: ${unsafe.join(' ')}`);
          return;
        }
      }
      const cmdText = buildJoinedCommandText(template, names, joinMode);
      if (!cmdText && names.length > 0) {
        // Selections exist but the helper refused: an unrecognized joinMode
        // (e.g. a typo in an imported config). Explain instead of silently
        // doing nothing — the comma-conflict case above already alerted.
        // An empty names list is NOT a refusal: every selection was routed
        // to Actions reruns, and those must still run below.
        alert(`Unknown join mode "${joinMode}" for ${command.label || command.command} — nothing was posted.`);
        return;
      }

      const confirmMsg = [
        cmdText ? `Post:\n${cmdText}` : null,
        rerunJobs.length > 0
          ? 'Rerun via GitHub Actions (uses your configured token, consumes CI minutes):\n' +
            rerunJobs.map(j => j.name).join('\n')
          : null
      ].filter(Boolean).join('\n\n');
      if (!confirmMsg) return;

      // Always confirm when a real rerun is involved, regardless of
      // confirmBeforePost — it spends CI compute/money, not just posts a comment.
      if (shouldConfirm(command) || rerunJobs.length > 0) {
        if (!confirm(confirmMsg)) return;
      }

      if (cmdText) fillComment(cmdText, anchorBtn);
      for (const job of rerunJobs) {
        chrome.runtime.sendMessage({
          action: 'rerunActionsJob',
          repo: context.repoName,
          runId: job.runId,
          jobId: job.jobId
        }).then(resp => {
          if (resp && resp.success) {
            showToast('Rerun triggered for ' + job.name, 'success');
          } else {
            showToast(rerunErrorMessage(resp && resp.error), 'error');
          }
        }).catch(() => {
          showToast('Failed to reach the extension background for ' + job.name, 'error');
        });
      }
      closePicker();
    });

    searchInput.addEventListener('input', () => renderJobs(searchInput.value));
    statusSelect.addEventListener('change', () => {
      statusFilter = statusSelect.value;
      renderJobs(searchInput.value);
    });
    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { closePicker(); }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        const firstCb = list.querySelector('.ghbcp-job-picker-checkbox');
        if (firstCb) firstCb.focus();
      }
    });

    // Arrow key navigation and Escape dismiss within the job list
    list.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { closePicker(); return; }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      e.preventDefault();
      const checkboxes = Array.from(list.querySelectorAll('.ghbcp-job-picker-checkbox'));
      if (checkboxes.length === 0) return;
      const idx = checkboxes.indexOf(document.activeElement);
      if (e.key === 'ArrowDown') {
        const next = idx < checkboxes.length - 1 ? checkboxes[idx + 1] : null;
        if (next) next.focus();
        else submitBtn.focus();
      } else {
        const prev = idx > 0 ? checkboxes[idx - 1] : null;
        if (prev) prev.focus();
        else searchInput.focus();
      }
    });

    // Focus trap: keep keyboard focus within the picker dialog
    addFocusTrap(picker, searchInput);

    // Escape closes the picker from any focused control inside it — the
    // search input and job list have their own handlers, but footer controls
    // (Chain picks, Reorder, ↑/↓) bubble here with nowhere else to go.
    // closePicker() is idempotent, so the second call from an inner
    // handler's bubbling is harmless. stopPropagation keeps the Escape from
    // also reaching GitHub's own page-level handlers (shortcuts, its own
    // dialogs) once this dialog has consumed it.
    picker.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closePicker();
        e.stopPropagation();
      }
    });

    picker.appendChild(list);
    picker.appendChild(orderPanel);
    picker.appendChild(footer);
    renderJobs('');

    // Keep dropdown status dots in sync with GitHub's own checks section as
    // it updates in place (Prow polling re-renders check rows without a full
    // page reload) — otherwise a job's color can go stale until the picker
    // is closed and reopened. Rehearsal/branch job sources aren't backed by
    // a check row, so there's nothing live to watch for those.
    let liveStatusObserver = null;
    if (command.jobSource !== 'rehearsals' && command.jobSource !== 'branches') {
      let refreshTimer = null;
      const refreshLiveStatuses = () => {
        const liveInfo = buildLiveCheckInfoMap();
        let changed = false;
        for (const job of jobs) {
          const live = liveInfo.get(job.context) || liveInfo.get(job.jobName) || liveInfo.get(job.name);
          if (!live) continue;
          if (live.status !== job.status) {
            job.status = live.status;
            changed = true;
          }
          // Override state flips too (e.g. someone /overrides the job while
          // the picker is open) — repaint so the badge appears/disappears.
          if (live.overriddenBy !== (job.overriddenBy || null)) {
            job.overriddenBy = live.overriddenBy;
            changed = true;
          }
        }
        if (changed) {
          recountJobs();
          syncStatusLabels();
          renderJobs(searchInput.value);
        }
      };
      // New Overview UI: checks live inside the "Merge status" card, not a
      // section[aria-label="Checks"] — without the third fallback the
      // observer never attaches there and the dots/counts go stale on
      // in-place status rewrites.
      const watchTarget = document.querySelector(checksSectionSelector()) ||
                           document.querySelector('.merge-status-list') ||
                           document.querySelector('[aria-label="Merge status"]');
      if (watchTarget) {
        liveStatusObserver = new MutationObserver(() => {
          clearTimeout(refreshTimer);
          refreshTimer = setTimeout(refreshLiveStatuses, 150);
        });
        liveStatusObserver.observe(watchTarget, {
          childList: true,
          subtree: true,
          // Prow can rewrite the description text node in place rather than
          // replacing the row, and every override-detection input (description
          // text, link title, row aria-label) can change without touching the
          // icon class — watch all of them or the badge goes stale.
          characterData: true,
          attributes: true,
          attributeFilter: ['class', 'data-conclusion', 'title', 'aria-label']
        });
      }
    }

    function onClickOutside(e) {
      if (!picker.contains(e.target) && e.target !== anchorBtn) {
        closePicker();
      }
    }
    const rawClosePicker = createDialogCloser(picker, onClickOutside, anchorBtn);
    function closePicker() {
      if (liveStatusObserver) liveStatusObserver.disconnect();
      rawClosePicker();
    }
    // createDialogCloser registered its raw close as _ghbcpClose, which
    // doesn't disconnect liveStatusObserver — re-point it at the wrapping
    // closePicker so a close routed through closeOpenDialogs() (e.g. a newer
    // picker replacing this one mid-race) also drops the checks observer
    // instead of leaving it refreshing a detached dialog forever.
    picker._ghbcpClose = closePicker;

    // Superseded while awaiting the job list (a newer picker or popover
    // opened): bail — attaching now would stack this stale dialog on top of
    // the newer one, and closing first would discard the newer dialog's
    // selections/input. The newer dialog owns the slot. Drop the checks
    // observer too if one was created above: today the observer setup only
    // happens after all awaits, but that ordering is implicit — a future
    // await on the checks-backed path would otherwise leak a page-attached
    // observer on every supersession.
    if (generation !== dialogGeneration) {
      if (liveStatusObserver) liveStatusObserver.disconnect();
      return;
    }

    // The closeOpenDialogs() at the top of this function ran before the
    // awaits above (rehearsal/branch lists are fetched over the network), so
    // a second click that landed inside that await window also found nothing
    // to close — and both calls then attached their pickers. Both are
    // absolutely positioned on the same anchor parent, so they overlap
    // pixel-perfectly until search filtering shrinks the top one and reveals
    // the stale full-list picker underneath. Re-close here, after the awaits
    // and immediately before attaching, so only the newest picker survives.
    closeOpenDialogs();
    attachOverlay(picker, anchorBtn);
    requestAnimationFrame(() => searchInput.focus());
  }

  /**
   * Returns true when the user should be prompted to confirm before posting.
   * @param {Object} command - Command descriptor.
   * @returns {boolean}
   */
  function shouldConfirm(command) {
    return !!(command.requireConfirm || config.globalSettings.confirmBeforePost);
  }

  /**
   * When GitHub's own "Finish your review" dialog is open, select its native
   * "Approve" review-event radio alongside posting `/approve`'s comment text.
   * `/approve` on its own only satisfies Prow's OWNERS-based approval — it
   * doesn't set GitHub's native review state, which is what branch protection's
   * "required reviews" count actually reads. Selecting both together satisfies
   * both systems from one submit.
   *
   * The radio's `id` is a React-generated (`useId()`) value that changes every
   * render, so it can't be selected reliably — `name="reviewEvent"` and
   * `value="approve"` are the stable parts of GitHub's own markup:
   *   <input type="radio" name="reviewEvent" value="approve" ...>
   * `.click()` (not a direct `.checked` assignment) so React's onChange for
   * this controlled radio actually fires, same as a real user click.
   * No-op when the dialog isn't open (e.g. the main command bar's /approve,
   * which just posts a plain issue comment with no review dialog involved).
   */
  function selectNativeApproveReview() {
    const radio = document.querySelector('input[name="reviewEvent"][value="approve"]');
    if (radio && !radio.checked) {
      radio.click();
    }
  }

  /**
   * Route a command button click to the appropriate handler (job picker, input
   * popover, or direct fill), applying confirmation if required.
   * @param {Object}          command   - Command descriptor.
   * @param {Object}          context   - Context data (repoName, prNumber, testName).
   * @param {HTMLButtonElement|null} btn - The clicked button, used to anchor overlays.
   */
  function handleCommandClick(command, context, btn) {
    if (command.expandRehearsalJobs) {
      expandAndPostRehearseAll(command, btn);
      return;
    }
    if (command.hasPayloadPicker) {
      showPayloadPicker(command, context, btn);
      return;
    }
    if (command.hasJobPicker) {
      showTestJobPicker(command, context, btn);
      return;
    }
    if (command.hasInput) {
      showInputPopover(command, context, btn);
      return;
    }

    let cmdText = CM.sanitizeCommand(command.command);
    if (context && context.testName && command.commandTemplate) {
      cmdText = command.commandTemplate.replace('{input}', context.testName);
    }

    if (shouldConfirm(command)) {
      if (!confirm(`Post "${cmdText}"?`)) return;
    }

    if (command.command === '/approve') {
      selectNativeApproveReview();
    }

    fillComment(cmdText, btn);
  }

  /**
   * "Rehearse All" — a bare /pj-rehearse only runs a limited subset of
   * affected jobs, so expand the command to name every affected job from the
   * full GCS listing (or the scraped 25-row comment table as fallback).
   * Posts the bare command when no job list can be found at all.
   * @param {Object} command - Command descriptor (command, requireConfirm).
   * @param {HTMLButtonElement|null} [btn] - The button that triggered this, for
   *   the auto-submit combo pending/spinner state (see fillComment()).
   */
  async function expandAndPostRehearseAll(command, btn) {
    let jobs = await fetchFullRehearsalJobs();
    if (!jobs || jobs.length === 0) jobs = scrapeRehearsalNames();
    const base = CM.sanitizeCommand(command.command);
    const names = jobs.map(j => CM.sanitizeCommand(j.name)).filter(Boolean);
    const cmdText = names.length > 0 ? base + ' ' + names.join(' ') : base;

    if (shouldConfirm(command)) {
      // The expanded command can list hundreds of jobs; confirm with a count
      // instead of the full text.
      const preview = names.length > 0 ? `${base} … (${names.length} jobs listed)` : cmdText;
      if (!confirm(`Post "${preview}"?`)) return;
    }

    fillComment(cmdText, btn);
  }

  /**
   * Build the close function shared by every GHBCP dialog: detach the dialog,
   * drop its document-level click listener, and hand focus back to the button
   * that opened it. The result is also stored on the element so a replacing
   * dialog can tear this one down cleanly.
   * @param {HTMLElement}            dialog    - The dialog element.
   * @param {Function}               onOutside - Its document click handler.
   * @param {HTMLButtonElement|null} anchorBtn - Button that opened it, or null.
   * @returns {Function} The close function.
   */
  function createDialogCloser(dialog, onOutside, anchorBtn) {
    // Deferred via setTimeout so the click that opened the dialog (still
    // bubbling to document) doesn't immediately trigger onOutside. Guard
    // against a close() that fires before this timeout: cancel it in close()
    // and skip attaching if the dialog is already gone, or the listener
    // would be added but nothing would ever remove it.
    const attachTimer = setTimeout(() => {
      if (dialog.isConnected) document.addEventListener('click', onOutside);
    }, 0);
    const close = () => {
      clearTimeout(attachTimer);
      // Only take focus back if it still sits in the dialog (or nowhere):
      // posting moves focus to the comment textarea, and clicking outside
      // means the user has already chosen where to go.
      const active = document.activeElement;
      const hadFocus = !active || active === document.body || dialog.contains(active);
      dialog.remove();
      document.removeEventListener('click', onOutside);
      if (anchorBtn && hadFocus) anchorBtn.focus();
    };
    dialog._ghbcpClose = close;
    return close;
  }

  /**
   * Close previously-opened GHBCP dialogs via their stored close function so
   * their document-level click listeners are removed too; falls back to
   * removing the element for dialogs created before the close handoff
   * existed. Closes every match, not just the first — stacked duplicates
   * (e.g. from racing dialog opens) must all be swept, or the older one
   * lingers under the newest.
   * @param {string} selector - Dialog selector ('.ghbcp-job-picker' or '.ghbcp-popover').
   */
  function closeExistingDialog(selector) {
    const existing = document.querySelectorAll(selector);
    for (const dialog of existing) {
      if (typeof dialog._ghbcpClose === 'function') {
        dialog._ghbcpClose();
      } else {
        dialog.remove();
      }
    }
  }

  /**
   * Close whichever GHBCP dialog is currently open, so only one is ever shown.
   */
  function closeOpenDialogs() {
    closeExistingDialog('.ghbcp-job-picker');
    closeExistingDialog('.ghbcp-popover');
  }

  // Field layout per payload command (docs.ci.openshift.org
  // release-oversight/pull-request-testing). The -with-prs variants accept
  // only one command per comment, so the picker always emits a single line.
  const PAYLOAD_FORMS = {
    '/payload':                    ['version', 'suite', 'type'],
    '/payload-with-prs':           ['version', 'suite', 'type', 'prs'],
    '/payload-job':                ['jobs'],
    '/payload-job-with-prs':       ['job', 'prs'],
    '/payload-aggregate':          ['job', 'count'],
    '/payload-aggregate-with-prs': ['job', 'count', 'prs']
  };

  /**
   * Guess relevant OCP release versions from the PR's CI check names
   * (e.g. "ci/prow/e2e-aws-4.20") to prefill the payload version field.
   * @returns {string[]} Unique versions, newest first.
   */
  function detectReleaseVersions() {
    const versions = new Set();
    for (const check of scrapeCheckNames()) {
      const matches = check.name.match(/\b[45]\.\d{1,2}\b/g);
      if (matches) matches.forEach(v => versions.add(v));
    }
    return Array.from(versions).sort((a, b) => {
      const [aMaj, aMin] = a.split('.').map(Number);
      const [bMaj, bMin] = b.split('.').map(Number);
      return (bMaj - aMaj) || (bMin - aMin);
    });
  }

  /**
   * Structured form dialog for the /payload command family: release version +
   * suite + type for /payload, periodic job name(s) and aggregation count for
   * the job/aggregate variants, and a PR list for the -with-prs variants.
   * @param {Object}                 command   - Command descriptor (hasPayloadPicker).
   * @param {Object}                 context   - Context data (repoName, prNumber).
   * @param {HTMLButtonElement|null} anchorBtn - Button that triggered the picker, or null.
   */
  function showPayloadPicker(command, context, anchorBtn) {
    // Claim the dialog slot (see dialogGeneration): supersedes any in-flight
    // job-picker continuation still awaiting its job list.
    ++dialogGeneration;
    // Commands are user-editable, so resolve the form as an own property only —
    // a command named e.g. "toString" must not pick up an Object.prototype
    // member. A command with no known form gets the free-form popover instead
    // of a payload form whose fields would not match its arguments.
    const formKey = String(command.command || '').trim();
    if (!Object.prototype.hasOwnProperty.call(PAYLOAD_FORMS, formKey)) {
      showInputPopover(command, context, anchorBtn);
      return;
    }
    const fields = PAYLOAD_FORMS[formKey];

    closeOpenDialogs();

    const picker = document.createElement('div');
    picker.className = 'ghbcp-job-picker ghbcp-payload-picker';
    picker.setAttribute('role', 'dialog');
    picker.setAttribute('aria-modal', 'true');
    picker.setAttribute('aria-label', command.label || command.command);

    const form = document.createElement('div');
    form.className = 'ghbcp-payload-form';

    // The dialog has no search field to identify it the way the job picker
    // does, so name the command on screen as well as in aria-label.
    const title = document.createElement('div');
    title.className = 'ghbcp-payload-title';
    title.textContent = command.label || command.command;
    picker.appendChild(title);

    const inputs = {};
    // Only fields that actually rendered a control; the submit handler and
    // initial focus read this rather than the requested field list.
    const rendered = [];

    function addRow(key, labelText, el) {
      const row = document.createElement('div');
      row.className = 'ghbcp-payload-row';
      const label = document.createElement('label');
      label.textContent = labelText;
      const id = 'ghbcp-payload-' + key;
      label.setAttribute('for', id);
      el.id = id;
      // Constraints let reportValidity() surface a native message; the submit
      // handler's own checks stay authoritative.
      el.required = true;
      el.addEventListener('input', () => el.setCustomValidity(''));
      row.appendChild(label);
      row.appendChild(el);
      form.appendChild(row);
      inputs[key] = el;
      rendered.push(key);
    }

    for (const field of fields) {
      if (field === 'version') {
        const input = document.createElement('input');
        input.type = 'text';
        const detected = detectReleaseVersions();
        input.value = detected[0] || '';
        input.placeholder = 'e.g. 4.20';
        // A single token: the suite and type go in their own fields, so reject
        // a pasted "4.20 nightly blocking" rather than duplicating them.
        input.pattern = '\\S+';
        input.setAttribute('aria-label', 'Release version');
        if (detected.length > 0) {
          const listId = 'ghbcp-payload-versions';
          const datalist = document.createElement('datalist');
          datalist.id = listId;
          for (const v of detected) {
            const opt = document.createElement('option');
            opt.value = v;
            datalist.appendChild(opt);
          }
          picker.appendChild(datalist);
          input.setAttribute('list', listId);
        }
        addRow(field, 'Version', input);
      } else if (field === 'suite') {
        const select = document.createElement('select');
        select.setAttribute('aria-label', 'Payload suite');
        for (const v of ['nightly', 'ci']) {
          const opt = document.createElement('option');
          opt.value = v;
          opt.textContent = v;
          select.appendChild(opt);
        }
        addRow(field, 'Suite', select);
      } else if (field === 'type') {
        const select = document.createElement('select');
        select.setAttribute('aria-label', 'Payload type');
        for (const v of ['blocking', 'informing']) {
          const opt = document.createElement('option');
          opt.value = v;
          opt.textContent = v;
          select.appendChild(opt);
        }
        addRow(field, 'Type', select);
      } else if (field === 'count') {
        const input = document.createElement('input');
        input.type = 'number';
        input.min = '1';
        input.step = '1';
        input.value = '10';
        addRow(field, 'Runs (aggregation count)', input);
      } else if (field === 'jobs' || field === 'job') {
        const input = document.createElement('input');
        input.type = 'text';
        input.placeholder = field === 'jobs' ? 'periodic-ci-... [more jobs]' : 'periodic-ci-...';
        // The aggregate/-with-prs variants take exactly one job name.
        if (field === 'job') input.pattern = '\\S+';
        addRow(field, field === 'jobs' ? 'Periodic job(s)' : 'Periodic job', input);
      } else if (field === 'prs') {
        const input = document.createElement('input');
        input.type = 'text';
        input.placeholder = 'org/repo#123 org/repo#456';
        input.setAttribute('aria-label', 'Additional PRs');
        addRow(field, 'PRs', input);
      }
    }

    const footer = document.createElement('div');
    footer.className = 'ghbcp-job-picker-footer';

    const submitBtn = document.createElement('button');
    submitBtn.type = 'button';
    submitBtn.className = 'ghbcp-btn ghbcp-btn-primary';
    submitBtn.textContent = 'Post';
    submitBtn.setAttribute('aria-label', 'Post payload command');

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'ghbcp-btn ghbcp-btn-neutral';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.setAttribute('aria-label', 'Cancel');

    function onClickOutside(e) {
      if (!picker.contains(e.target) && e.target !== anchorBtn) {
        closePayloadPicker();
      }
    }
    const closePayloadPicker = createDialogCloser(picker, onClickOutside, anchorBtn);

    addTapListener(submitBtn, () => {
      const parts = [];
      for (const field of rendered) {
        const input = inputs[field];
        const value = input.value.trim();
        // Write the trimmed value back so a whitespace-only entry trips the
        // native `required` constraint and reportValidity() actually speaks.
        if (input.value !== value) input.value = value;
        // 'count' is a whole number of runs: reject fractions, exponent
        // notation (Prow parses the literal text), and out-of-range values.
        const countOk = field !== 'count' ||
          (/^\d+$/.test(value) && Number(value) >= 1 && Number.isSafeInteger(Number(value)));
        if (value && !countOk) {
          input.setCustomValidity('Enter a whole number of runs, e.g. 10');
        }
        const invalid = !value ||
          (typeof input.checkValidity === 'function' && !input.checkValidity()) ||
          !countOk;
        if (invalid) {
          input.focus();
          if (typeof input.reportValidity === 'function') input.reportValidity();
          return;
        }
        // Post the canonical numeral, so "007" does not reach Prow verbatim.
        parts.push(field === 'count' ? String(Number(value)) : value);
      }
      const cmdText = CM.sanitizeCommand(command.command + ' ' + parts.join(' '));
      if (shouldConfirm(command)) {
        if (!confirm(`Post "${cmdText}"?`)) return;
      }
      fillComment(cmdText, anchorBtn);
      closePayloadPicker();
    });

    addTapListener(cancelBtn, () => {
      closePayloadPicker();
    });

    picker.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closePayloadPicker();
        return;
      }
      if (e.key === 'Enter' && e.target.tagName !== 'BUTTON') {
        // The picker lives inside GitHub's comment form, so Enter must never
        // reach it. Advance through the fields instead of submitting from the
        // first one — that also keeps Enter from racing the version field's
        // datalist suggestion commit.
        e.preventDefault();
        e.stopPropagation();
        const idx = rendered.indexOf(e.target.id.replace('ghbcp-payload-', ''));
        const next = idx >= 0 && idx < rendered.length - 1 ? inputs[rendered[idx + 1]] : null;
        if (next) next.focus();
        else submitBtn.click();
      }
    });

    footer.appendChild(cancelBtn);
    footer.appendChild(submitBtn);
    picker.appendChild(form);
    picker.appendChild(footer);

    const firstField = inputs[rendered[0]] || submitBtn;
    addFocusTrap(picker, firstField);

    attachOverlay(picker, anchorBtn);
    requestAnimationFrame(() => firstField.focus());
  }

  /**
   * Show a floating input popover anchored to `anchorBtn` for commands that need
   * free-form user input before posting.  Handles Enter/Escape keyboard shortcuts,
   * optional confirmation, and click-outside dismissal.
   * @param {Object}                command   - Command descriptor (commandTemplate, requireConfirm, etc.).
   * @param {Object}                context   - Context data (testName, repoName, prNumber).
   * @param {HTMLButtonElement|null} anchorBtn - Button that triggered the popover, or null.
   */
  function showInputPopover(command, context, anchorBtn) {
    // Claim the dialog slot (see dialogGeneration): supersedes any in-flight
    // job-picker continuation still awaiting its job list.
    ++dialogGeneration;
    closeOpenDialogs();

    const popover = document.createElement('div');
    popover.className = 'ghbcp-popover';
    popover.setAttribute('role', 'dialog');
    popover.setAttribute('aria-modal', 'true');
    popover.setAttribute('aria-label', command.label || command.command || 'Command input');

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'ghbcp-popover-input';
    input.placeholder = command.inputPlaceholder || 'Enter value...';
    input.setAttribute('aria-label', command.inputPlaceholder || 'Enter value');
    if (context && context.testName) {
      input.value = context.testName;
    }

    const postBtn = document.createElement('button');
    postBtn.type = 'button';
    postBtn.className = 'ghbcp-btn ghbcp-btn-primary ghbcp-popover-post';
    postBtn.textContent = 'Post';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'ghbcp-btn ghbcp-btn-neutral ghbcp-popover-cancel';
    cancelBtn.textContent = '✕';
    cancelBtn.setAttribute('aria-label', 'Cancel');

    // Declared before its first use at click time; the handler below is
    // hoisted, so the pair can reference each other.
    const closePopover = createDialogCloser(popover, onClickOutside, anchorBtn);

    function doPost() {
      const val = input.value.trim();
      if (!val) return;
      const template = command.commandTemplate || (command.command + ' {input}');
      const cmdText = CM.sanitizeCommand(template.replace('{input}', val));

      if (shouldConfirm(command)) {
        if (!confirm(`Post "${cmdText}"?`)) return;
      }

      fillComment(cmdText, anchorBtn);
      closePopover();
    }

    addTapListener(postBtn, () => {
      doPost();
    });

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        doPost();
      }
      if (e.key === 'Escape') {
        closePopover();
      }
    });

    addTapListener(cancelBtn, () => {
      closePopover();
    });

    popover.appendChild(input);
    popover.appendChild(postBtn);
    popover.appendChild(cancelBtn);

    // Dismiss with Escape from any focusable element inside the popover
    popover.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); closePopover(); }
    });

    // Focus trap: keep keyboard focus within the popover dialog
    addFocusTrap(popover, input);

    function onClickOutside(e) {
      if (!popover.contains(e.target) && e.target !== anchorBtn) {
        closePopover();
      }
    }
    attachOverlay(popover, anchorBtn);
    requestAnimationFrame(() => input.focus());
  }

  /**
   * Write `text` into the comment textarea using the React native setter so
   * React-controlled inputs detect the change and re-enable the submit button.
   * Plain assignment is ignored by React's internal value tracking.
   * @param {HTMLTextAreaElement} textarea
   * @param {string} text
   */
  function setCommentTextareaValue(textarea, text) {
    textarea.focus();
    const descriptor = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value');
    const nativeSetter = descriptor && descriptor.set;
    if (nativeSetter) {
      nativeSetter.call(textarea, text);
    } else {
      textarea.value = text;
    }
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    textarea.dispatchEvent(new Event('change', { bubbles: true }));
  }

  /**
   * Fill the PR comment textarea with `cmdText`. When `globalSettings.autoSubmit`
   * is off, this just fills and shows a toast — the user submits manually.
   * When autoSubmit is on, routes through queueAutoSubmit() instead of posting
   * immediately, so a second command clicked within the combo window gets
   * folded into the same comment (see queueAutoSubmit()).
   * @param {string} cmdText - The slash command text to post.
   * @param {HTMLButtonElement|null} [btn] - The button that triggered this post,
   *   if any. Gets a pending/spinner state while auto-submit's combo window is
   *   open (see queueAutoSubmit()); ignored on the manual (autoSubmit off) path.
   */
  function fillComment(cmdText, btn) {
    if (config.globalSettings.autoSubmit) {
      queueAutoSubmit(cmdText, btn);
      return;
    }

    const textarea = findCommentTextarea();
    if (!textarea) {
      showToast('No comment box found', 'error');
      return;
    }
    // Don't clobber text the user had typed before clicking: keep the
    // existing lines and append the command below them (once — clicking the
    // same button again just re-fills, it doesn't duplicate the line). A box
    // still holding the last submitted combo is a post GitHub hasn't cleared
    // yet, not a draft — replace that as before. `cmdText` can itself be
    // multi-line (multi-job pickers join with newlines), so dedupe per
    // incoming line, not on the whole string.
    const current = (textarea.value || '').replace(/\s+$/, '');
    const existing = current && current !== lastSubmittedText ? current : '';
    const lines = existing ? existing.split('\n') : [];
    for (const cmdLine of cmdText.split('\n')) {
      if (!lines.includes(cmdLine)) lines.push(cmdLine);
    }
    setCommentTextareaValue(textarea, lines.join('\n'));
    showToast(`Filled: ${cmdText}`, 'success');
  }

  /**
   * Auto-submit path for fillComment(): rather than posting `cmdText` right
   * away, appends it as its own line to a short-lived pending buffer and
   * (re)starts a COMBO_SEND_DELAY_MS countdown. Prow's own command plugins
   * each match commands with a per-line anchored regex (e.g. lgtm.go's
   * `(?mi)^/lgtm(?: no-issue)?\s*$`, override.go's `(?mi)^/override(...)?$`),
   * so multiple commands DO combine into one comment as long as each is on
   * its own line — confirmed against kubernetes-sigs/prow's plugin source.
   * Clicking a second command button before the timer fires cancels the
   * pending send and folds its line into the same buffer instead, so two
   * quick clicks (e.g. /lgtm then /approve, or Override on two different
   * failed checks) post as a single multi-line comment rather than several.
   *
   * `btn` (when given) gets a `ghbcp-btn-pending` spinner for as long as its
   * command sits in the buffer — see submitPendingCombo()/waitForPostToClear().
   * Clicking a button whose command is ALREADY queued (still pending, not yet
   * sent) is treated as "send now": rather than queueing a no-op duplicate
   * line, it cancels the countdown and submits immediately with whatever has
   * been combo'd in so far.
   * @param {string} cmdText - The slash command text to queue.
   * @param {HTMLButtonElement|null} [btn] - The button whose click queued this
   *   line, for the pending/spinner state and duplicate-click detection.
   */
  function queueAutoSubmit(cmdText, btn) {
    if (pendingComboTimer && pendingComboLines.includes(cmdText)) {
      clearTimeout(pendingComboTimer);
      pendingComboTimer = null;
      submitPendingCombo();
      return;
    }

    const textarea = findCommentTextarea();
    if (!textarea) {
      showToast('No comment box found', 'error');
      return;
    }

    if (pendingComboTimer) {
      clearTimeout(pendingComboTimer);
    } else {
      pendingComboLines = [];
      pendingComboButtons = [];
      // Snapshot whatever the user had already typed so the combo lines get
      // appended below their draft instead of erasing it. A textarea still
      // holding the last submitted combo is just a post GitHub hasn't
      // cleared yet — not a draft — so treat that as empty.
      const current = (textarea.value || '').replace(/\s+$/, '');
      pendingComboBase = current && current !== lastSubmittedText ? current : '';
    }
    pendingComboTimer = null;
    pendingComboLines.push(cmdText);
    if (btn) {
      pendingComboButtons.push(btn);
      btn.classList.add('ghbcp-btn-pending');
      btn.setAttribute('aria-busy', 'true');
      const cancelX = document.createElement('span');
      cancelX.className = 'ghbcp-btn-pending-cancel';
      cancelX.textContent = '×';
      cancelX.title = `Cancel just "${cmdText}" (leaves the rest of the combo queued)`;
      cancelX.setAttribute('aria-label', cancelX.title);
      addTapListener(cancelX, () => {
        cancelQueuedCommand(cmdText, btn);
      });
      btn.appendChild(cancelX);
    }

    const joined = pendingComboBase
      ? pendingComboBase + '\n' + pendingComboLines.join('\n')
      : pendingComboLines.join('\n');
    setCommentTextareaValue(textarea, joined);

    const seconds = COMBO_SEND_DELAY_MS / 1000;
    const preview = pendingComboLines.join(' + ');
    showToast(`Sending "${preview}" in ${seconds}s… click another to combo it in, click it again to send now`, 'pending');

    pendingComboTimer = setTimeout(submitPendingCombo, COMBO_SEND_DELAY_MS);
  }

  /**
   * Fires when the combo countdown elapses (or is skipped via the "click an
   * already-queued button again to send now" path in queueAutoSubmit()).
   * Submits every line queued so far as one comment, then clears the pending
   * spinner off every button that contributed a line — immediately on
   * failure, or once waitForPostToClear() thinks the post actually went
   * through on success.
   */
  function submitPendingCombo() {
    pendingComboTimer = null;
    const finalLines = pendingComboLines;
    const finalButtons = pendingComboButtons;
    const finalBase = pendingComboBase;
    pendingComboLines = [];
    pendingComboButtons = [];
    pendingComboBase = '';

    const textarea = findCommentTextarea();
    if (!textarea) {
      showToast('No comment box found', 'error');
      clearPendingButtons(finalButtons);
      return;
    }

    // The user's pre-existing draft (if any) rides along at the top of the
    // posted comment, above the queued command lines.
    const finalText = finalBase
      ? finalBase + '\n' + finalLines.join('\n')
      : finalLines.join('\n');
    lastSubmittedText = finalText;
    const trySubmit = (attempts) => {
      const submitBtn = findSubmitButton(textarea);
      if (submitBtn) {
        submitBtn.click();
        showToast(`Posted ${finalLines.join(' + ')}`, 'success');
        // Mobile browsers sometimes ignore that synthetic click, leaving the
        // comment sitting unposted in the box. GitHub clears the textarea once
        // a post goes through, so if our text is still there a moment later,
        // treat the click as ineffective and submit the form directly. Gating
        // on the unchanged text is also what keeps this from double-posting
        // when the click DID work.
        // A slow-but-working post (e.g. a very long /pj-rehearse line) is
        // still in flight at this point with the text in the box, so also
        // bail when the submit is visibly underway.
        setTimeout(() => {
          if (textarea.isConnected && textarea.value === finalText && !isSubmitInFlight(textarea, submitBtn)) {
            // If even the direct form submit fails, the text still in the
            // box is an unposted draft — drop the guard right away rather
            // than waiting out waitForPostToClear's poll budget, or a click
            // in that window would treat the draft as an uncleared post.
            if (!submitCommentForm(textarea)) lastSubmittedText = '';
          }
        }, SUBMIT_FALLBACK_DELAY_MS);
        waitForPostToClear(textarea, finalButtons, 20);
      } else if (attempts > 0) {
        setTimeout(() => trySubmit(attempts - 1), 100);
      } else if (submitCommentForm(textarea)) {
        showToast(`Posted ${finalLines.join(' + ')}`, 'success');
        waitForPostToClear(textarea, finalButtons, 20);
      } else {
        showToast(`Filled: ${finalText} (submit manually)`, 'warning');
        // The post didn't go through, so the text still in the box is the
        // user's draft again — not an uncleared post. Drop the guard so a
        // follow-up click snapshots it as a draft instead of wiping it.
        lastSubmittedText = '';
        clearPendingButtons(finalButtons);
      }
    };
    trySubmit(5);
  }

  /**
   * Approximates "got a 200 back from GitHub" for a comment/review submit we
   * triggered by clicking GitHub's own submit button (not a fetch() we made
   * ourselves, so there's no real response to await): GitHub clears the
   * textarea once the post actually completes, so poll for that (or the
   * textarea/dialog disappearing entirely, e.g. the review dialog closing)
   * every 250ms. Gives up and clears the spinner anyway after `attemptsLeft`
   * polls, so a button can't get stuck spinning forever if detection fails.
   * @param {HTMLTextAreaElement} textarea
   * @param {HTMLButtonElement[]} buttons
   * @param {number} attemptsLeft
   */
  function waitForPostToClear(textarea, buttons, attemptsLeft) {
    if (!textarea.isConnected || textarea.value === '' || attemptsLeft <= 0) {
      // Stop watching: either the post landed (box emptied / dialog gone) or
      // we gave up with text still in the box — which means the post never
      // went through and that text is a draft again. Either way the
      // lastSubmittedText guard must not outlive the watch, or a follow-up
      // click would misread a stranded draft as an uncleared post and wipe it.
      lastSubmittedText = '';
      clearPendingButtons(buttons);
      return;
    }
    setTimeout(() => waitForPostToClear(textarea, buttons, attemptsLeft - 1), 250);
  }

  /**
   * Remove the pending/spinner state queueAutoSubmit() put on each of `buttons`.
   * @param {HTMLButtonElement[]} buttons
   */
  function clearPendingButtons(buttons) {
    for (const b of buttons) {
      b.classList.remove('ghbcp-btn-pending');
      b.removeAttribute('aria-busy');
      const cancelX = b.querySelector('.ghbcp-btn-pending-cancel');
      if (cancelX) cancelX.remove();
    }
  }

  /**
   * Un-queues one specific command from the combo buffer without touching the
   * rest — the "cancel the cancel" case: clicked /lgtm, clicked /approve, then
   * fat-fingered /lgtm cancel, and wants to pull just that line back out
   * before the combo window fires. Wired to the small × queueAutoSubmit()
   * appends to each pending button. Only unpends `btn` itself; any other
   * buttons still queued keep counting down on the same pendingComboTimer.
   * @param {string} cmdText - The exact queued line to remove.
   * @param {HTMLButtonElement} btn - The button that queued it.
   */
  function cancelQueuedCommand(cmdText, btn) {
    const lineIdx = pendingComboLines.indexOf(cmdText);
    if (lineIdx === -1) return;
    pendingComboLines.splice(lineIdx, 1);
    const btnIdx = pendingComboButtons.indexOf(btn);
    if (btnIdx !== -1) pendingComboButtons.splice(btnIdx, 1);
    clearPendingButtons([btn]);

    const textarea = findCommentTextarea();
    if (pendingComboLines.length === 0) {
      if (pendingComboTimer) {
        clearTimeout(pendingComboTimer);
        pendingComboTimer = null;
      }
      // Everything queued is cancelled — put the user's original draft back,
      // not an empty box.
      if (textarea) setCommentTextareaValue(textarea, pendingComboBase);
      pendingComboBase = '';
      showToast(`Cancelled "${cmdText}"`, 'warning');
      return;
    }

    if (textarea) {
      setCommentTextareaValue(textarea, pendingComboBase
        ? pendingComboBase + '\n' + pendingComboLines.join('\n')
        : pendingComboLines.join('\n'));
    }
    const preview = pendingComboLines.join(' + ');
    showToast(`Cancelled "${cmdText}" — still sending "${preview}"`, 'pending');
  }

  /**
   * Find the most appropriate comment textarea on the current PR page.
   * Priority order: open review dialog textarea → `#new_comment_field` → various
   * legacy selectors for the new-comment form area.
   * @param {{skipDialog?: boolean}} [opts] - `skipDialog` ignores the review dialog's textarea.
   * @returns {HTMLTextAreaElement|null}
   */
  function findCommentTextarea({ skipDialog = false } = {}) {
    // If a modal review dialog is open, prefer its textarea
    const reviewDialog = skipDialog ? null : document.querySelector('div[role="dialog"][aria-modal="true"]');
    if (reviewDialog) {
      const ta = reviewDialog.querySelector('textarea');
      if (ta) return ta;
    }

    // New (2025-2026) Primer React UI: the composer is a bare form with an
    // accessible name and a placeholder-only textarea — no legacy IDs at all.
    const newComposer = document.querySelector(
      'form[aria-label="Add comment form"] textarea, form[aria-label*="comment form" i] textarea'
    );
    if (newComposer && newComposer.offsetParent !== null) return newComposer;

    // Prefer the main bottom-of-PR comment field
    const mainField = document.getElementById('new_comment_field');
    if (mainField) return mainField;

    // Fallback: look for visible comment textareas in the new-comment form
    const selectors = [
      '.js-new-comment-form textarea[name="comment[body]"]',
      '.discussion-timeline-actions textarea[name="comment[body]"]',
      'textarea.js-comment-field',
      'file-attachment textarea',
      // New UI: placeholder/aria-label survive GitHub's React re-renders
      'textarea[placeholder*="Leave a comment" i]',
      'textarea[aria-label="Markdown value"]'
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el && el.offsetParent !== null) return el;
    }
    return null;
  }

  /**
   * Locate the container the global command bar should attach to, given the
   * composer textarea. Old UI: the comment form itself. New Primer React UI:
   * the whole "Comments" panel `<section>` (the form sits inside it), so the
   * bar reads as part of the comment area instead of being squeezed between
   * the formatting toolbar and the textarea.
   * @param {HTMLTextAreaElement} textarea
   * @returns {Element|null}
   */
  function findCommandBarAnchor(textarea) {
    if (!textarea) return null;
    const newForm = textarea.closest('form[aria-label*="comment form" i]');
    if (newForm) return newForm.parentElement || newForm;
    return textarea.closest('.js-new-comment-form') ||
           textarea.closest('form') ||
           textarea.parentElement;
  }

  /**
   * Locate the primary submit button for the form that contains `textarea`.
   * Checks the enclosing review dialog first, then the nearest `<form>`, then
   * falls back to page-level selectors.  Only non-disabled buttons are returned.
   * @param {HTMLTextAreaElement} textarea - The comment textarea whose form to search.
   * @returns {HTMLButtonElement|null}
   */
  function findSubmitButton(textarea) {
    // Review dialog submit button
    const dialog = textarea.closest('div[role="dialog"][aria-modal="true"]');
    if (dialog) {
      const btn = dialog.querySelector('button[data-variant="primary"]:not([disabled])');
      if (btn) return btn;
    }

    const form = textarea.closest('form');
    if (form) {
      // New Primer React UI: primary button is a type="button" carrying
      // data-variant="primary" (and a submit action name), not a submit input.
      const modern = form.querySelector(
        'button[data-variant="primary"]:not([disabled]), button[data-dd-action-name$=".submit"]:not([disabled])'
      );
      if (modern) return modern;
      const btn = form.querySelector('button.btn-primary[type="submit"]:not([disabled])');
      if (btn) return btn;
    }
    const selectors = [
      '.js-new-comment-form button.btn-primary[type="submit"]:not([disabled])',
      'button.btn-primary[type="submit"]:not([name="comment_and_close"]):not([disabled])'
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    return null;
  }

  /**
   * Attach `overlay` to the DOM relative to `anchorBtn`.  When an anchor button
   * is available its parent becomes the positioning context; otherwise the overlay
   * is appended to the existing `.ghbcp-command-bar` or `document.body`.
   * @param {HTMLElement}            overlay   - The overlay element to attach.
   * @param {HTMLElement|null}       anchorBtn - Button that triggered the overlay, or null.
   */
  function attachOverlay(overlay, anchorBtn) {
    // A pending dialog can outlive its anchor: SPA re-injection replaces
    // the command bar (anchor detached from the document), or the user
    // collapsed the section the anchor lives in (anchor inside a
    // display:none subtree). Attaching into a detached or hidden subtree
    // would render an invisible dialog with dead buttons — fall back to
    // the command bar / body so the dialog stays reachable.
    const anchorUsable = !!(anchorBtn && anchorBtn.parentElement &&
      anchorBtn.isConnected && anchorBtn.offsetParent != null);
    if (anchorUsable) {
      anchorBtn.parentElement.style.position = 'relative';
      anchorBtn.parentElement.appendChild(overlay);
    } else {
      // Keyboard shortcut / stale anchor path: attach to command bar or body
      const bar = document.querySelector('.ghbcp-command-bar');
      const container = bar || document.body;
      if (bar) bar.style.position = 'relative';
      container.appendChild(overlay);
    }
  }

  /**
   * Show a self-dismissing toast notification. Removes any existing toast first.
   * @param {string} message - The text to display.
   * @param {'success'|'warning'|'error'} type - Visual style variant.
   */
  function showToast(message, type) {
    const existing = document.querySelector('.ghbcp-toast');
    if (existing) existing.remove();

    const toast = document.createElement('div');
    toast.className = `ghbcp-toast ghbcp-toast-${type || 'success'}`;
    // role="alert" implies aria-live="assertive" (interrupts screen reader immediately).
    // role="status" implies aria-live="polite" (waits for current task to finish).
    // Use assertive only for errors; polite for success/warning.
    if (type === 'error') {
      toast.setAttribute('role', 'alert');
    } else {
      toast.setAttribute('role', 'status');
      toast.setAttribute('aria-live', 'polite');
    }
    toast.setAttribute('aria-atomic', 'true');
    toast.textContent = message;
    document.body.appendChild(toast);

    requestAnimationFrame(() => toast.classList.add('ghbcp-toast-show'));

    // Pending toasts carry actionable instructions ("Sending X in 2s… click
    // another to combo it in") tied to a 2s window — at the default 2.5s
    // they vanish before they can be read, so give them a longer stay.
    const duration = type === 'pending' ? 4000 : 2500;
    setTimeout(() => {
      toast.classList.remove('ghbcp-toast-show');
      setTimeout(() => toast.remove(), 300);
    }, duration);
  }

  /**
   * Trap keyboard Tab focus within `container`. Shift+Tab from the first
   * focusable element wraps to the last, and Tab from the last wraps to the
   * first. `firstFocusable` is always treated as focusable even when hidden.
   * @param {HTMLElement} container     - The dialog or overlay element to trap focus within.
   * @param {HTMLElement} firstFocusable - The element that is always considered focusable
   *   (e.g. the search input), even when its offsetParent is null.
   * @returns {void}
   */
  function addFocusTrap(container, firstFocusable) {
    container.addEventListener('keydown', (e) => {
      if (e.key !== 'Tab') return;
      const focusable = Array.from(container.querySelectorAll(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      )).filter(el => el.offsetParent !== null || el === firstFocusable);
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    });
  }

  /**
   * Build a named group of command buttons wrapped in a labelled container.
   * The header (chevron + label) is one button: a single click collapses the
   * group's buttons away, another click brings them back. When `groupKey` is
   * given (profile id, or 'repo-overrides'), the collapsed state is
   * remembered across sessions via synced storage, and every bar on the page
   * sharing that key toggles in lockstep.
   * @param {string}   name     - Group label shown above the buttons.
   * @param {Object[]} commands - Array of command descriptors.
   * @param {string}   [groupKey] - Stable persistence key for collapse state.
   * @returns {HTMLDivElement}
   */
  function createCommandGroup(name, commands, groupKey) {
    const group = document.createElement('div');
    group.className = 'ghbcp-cmd-group';
    group.setAttribute('role', 'group');
    if (groupKey) group.dataset.groupKey = groupKey;
    const groupLabelId = 'ghbcp-group-' + (++_ghbcpGroupIdCounter);
    group.setAttribute('aria-labelledby', groupLabelId);

    const applyCollapsed = (collapsed) => {
      group.classList.toggle('ghbcp-collapsed', collapsed);
      toggle.setAttribute('aria-expanded', String(!collapsed));
    };

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'ghbcp-group-toggle';
    toggle.setAttribute('aria-labelledby', groupLabelId);
    const wrapId = groupLabelId + '-wrap';
    toggle.setAttribute('aria-controls', wrapId);

    const chevron = document.createElement('span');
    chevron.className = 'ghbcp-group-chevron';
    chevron.setAttribute('aria-hidden', 'true');
    chevron.textContent = '▾';
    toggle.appendChild(chevron);

    const groupLabel = document.createElement('span');
    groupLabel.className = 'ghbcp-group-label';
    groupLabel.id = groupLabelId;
    groupLabel.textContent = name;
    toggle.appendChild(groupLabel);

    const btnWrap = document.createElement('div');
    btnWrap.className = 'ghbcp-btn-wrap';
    btnWrap.id = wrapId;
    const ctx = { repoName: currentRepo, prNumber: getPRNumber() };
    for (const cmd of commands) {
      btnWrap.appendChild(createButton(cmd, ctx));
    }

    // Every toggle announces its state (expanded by default); keyed groups
    // re-apply the remembered state right after.
    applyCollapsed(false);

    if (groupKey) {
      applyCollapsed(collapsedGroupKeys.has(groupKey));
      addTapListener(toggle, () => {
        const nowCollapsed = !group.classList.contains('ghbcp-collapsed');
        if (nowCollapsed) {
          collapsedGroupKeys.add(groupKey);
          // Collapsing a section hides its buttons — and would hide any
          // dialog still anchored inside it (invisible, dead buttons).
          // Pickers are transient; close whatever is open.
          closeOpenDialogs();
        } else {
          collapsedGroupKeys.delete(groupKey);
        }
        // Record for mergeCollapsedState(): a storage read that resolved
        // after this toggle must not reverse it on re-render.
        recentCollapseToggles.set(groupKey, nowCollapsed);
        // Sync every bar on the page (comment box, review dialog) that shows
        // the same group — they share the key, so they share the state.
        document.querySelectorAll(
          `.ghbcp-cmd-group[data-group-key="${CSS.escape(groupKey)}"]`
        ).forEach(g => {
          g.classList.toggle('ghbcp-collapsed', nowCollapsed);
          const t = g.querySelector('.ghbcp-group-toggle');
          if (t) t.setAttribute('aria-expanded', String(!nowCollapsed));
        });
        // Fire-and-forget, one key per group: two tabs collapsing different
        // sections never overwrite each other's remembered state.
        // setGroupCollapsed swallows storage failures.
        CM.setGroupCollapsed(groupKey, nowCollapsed);
      });
    }

    group.appendChild(toggle);
    group.appendChild(btnWrap);
    return group;
  }

  /**
   * Build the bar's utility row: optional refresh button (when cached plugin
   * data is available) and optional config-file link, right-aligned. Returns
   * null when neither applies — the bar then has no header row at all, since
   * the toolbar's accessible name (aria-label) and the per-group labels
   * already identify it; a title-only header is just a wasted top bar.
   * @param {Object|null} pluginData - Cached plugin data from lastPluginData, or null.
   * @param {Function}    onRefresh  - Callback to invoke after a refresh is triggered.
   * @returns {HTMLElement|null} The header div, or null when it has no controls.
   */
  function buildBarHeader(pluginData, onRefresh) {
    const headerRight = document.createElement('span');
    headerRight.className = 'ghbcp-bar-actions';

    if (pluginData) {
      if (pluginData.cachedAt) {
        // Clamped at 0: clock skew (or a cache written by a machine ahead of
        // this one) would otherwise render "cached -3 min ago".
        const ago = Math.max(0, Math.round((Date.now() - pluginData.cachedAt) / 60000));
        const refreshBtn = document.createElement('button');
        refreshBtn.type = 'button';
        refreshBtn.className = 'ghbcp-refresh-btn';
        refreshBtn.innerHTML = '&#8635;';
        refreshBtn.title = `Refresh plugin config (cached ${ago} min ago)`;
        refreshBtn.setAttribute('aria-label', `Refresh plugin config (cached ${ago} min ago)`);
        addTapListener(refreshBtn, async () => {
          if (!CM.isContextValid()) return;
          refreshBtn.classList.add('ghbcp-spinning');
          try {
            await chrome.runtime.sendMessage({ action: 'refreshPlugins', repo: currentRepo });
          } catch (err) { /* ignore */ }
          refreshBtn.classList.remove('ghbcp-spinning');
          onRefresh();
        });
        headerRight.appendChild(refreshBtn);
      }

      if (pluginData.configFileUrl) {
        const configLink = document.createElement('a');
        configLink.className = 'ghbcp-config-link';
        configLink.href = pluginData.configFileUrl;
        configLink.target = '_blank';
        configLink.rel = 'noopener noreferrer';
        configLink.innerHTML = '<span aria-hidden="true">&#9881;</span>';
        configLink.title = 'Edit plugin config on GitHub';
        configLink.setAttribute('aria-label', 'Edit plugin config on GitHub');
        headerRight.appendChild(configLink);
      }
    }

    if (!headerRight.firstChild) return null;
    const header = document.createElement('div');
    header.className = 'ghbcp-bar-header';
    header.appendChild(headerRight);
    return header;
  }

  /**
   * Build a DocumentFragment containing one group per matching profile plus an
   * optional "Repo Overrides" group for repo-specific extra commands.
   * @param {Object[]} profiles      - Matched, enabled profile objects.
   * @param {Object[]} extraCommands - Additional commands from repo overrides.
   * @returns {DocumentFragment}
   */
  function buildCommandGroups(profiles, extraCommands) {
    const fragment = document.createDocumentFragment();
    for (const profile of profiles) {
      if (profile.globalCommands.length === 0) continue;
      fragment.appendChild(createCommandGroup(profile.name, profile.globalCommands, profile.id));
    }
    if (extraCommands.length > 0) {
      fragment.appendChild(createCommandGroup('Repo Overrides', extraCommands, 'repo-overrides'));
    }
    return fragment;
  }

  /**
   * Inject (or replace) the global command bar next to the PR comment textarea,
   * above it by default or below it when globalSettings.buttonPosition is
   * 'below-comment-box'. The bar contains one button group per matching
   * profile plus an optional "Repo Overrides" group. Falls back to the
   * discussion timeline or `<body>` when the comment form container is not
   * found.
   * @param {Object[]} profiles      - Matched, enabled profile objects.
   * @param {Object[]} extraCommands - Additional commands from repo overrides.
   */
  function injectGlobalCommandBar(profiles, extraCommands) {
    const existing = document.querySelector('.ghbcp-command-bar');
    if (existing) existing.remove();

    // The review dialog's textarea is skipped: injectReviewDialogBar() owns that
    // bar. Placing this one in the dialog's textarea wrapper (a flex row) put it
    // beside the textarea and squeezed the comment box.
    const textarea = findCommentTextarea({ skipDialog: true });

    const bar = document.createElement('div');
    bar.className = 'ghbcp-command-bar';
    bar.dataset.ghbcpInjected = 'true';
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', 'Bot Commands');

    const barHeader = buildBarHeader(lastPluginData, inject);
    if (barHeader) bar.appendChild(barHeader);

    bar.appendChild(buildCommandGroups(profiles, extraCommands));

    if (textarea) {
      // New Primer React UI: the composer is a <form> inside the Comments
      // section. Insert the bar as a *sibling before* the form — never inside
      // it — so the toolbar can't participate in form submission or be
      // re-rendered away by React's form reconciliation.
      const newComposer = textarea.closest('form[aria-label*="comment form" i]');
      if (newComposer && newComposer.parentElement) {
        if (config.globalSettings.buttonPosition === 'below-comment-box') {
          newComposer.parentElement.insertBefore(bar, newComposer.nextSibling);
        } else {
          newComposer.parentElement.insertBefore(bar, newComposer);
        }
        return;
      }
      const container = textarea.closest('.js-new-comment-form') ||
                        textarea.closest('form') ||
                        textarea.parentElement;
      if (container) {
        if (config.globalSettings.buttonPosition === 'below-comment-box') {
          // A sibling *after* the form keeps the bar out of the form's own
          // layout (its action row, flex wrappers) while still visually
          // attached to the comment box.
          container.parentElement.insertBefore(bar, container.nextSibling);
        } else {
          container.insertBefore(bar, container.firstChild);
        }
        return;
      }
    }

    // No page-level composer (e.g. the new Files tab, where commenting lives
    // in the review drawer). injectReviewDialogBar() / injectReviewToolbar()
    // own that surface — never dump a stray bar at the top of <body>.
    if (document.querySelector('div[role="dialog"][aria-modal="true"]')) return;
    // Files-changed views have no composer at all once the drawer closes.
    // Every command button routes through fillComment()/queueAutoSubmit(),
    // which need a textarea — a bar injected here would only toast "No
    // comment box found". Leave the surface to the drawer.
    if (isFilesView()) return;

    // Fallback: inject at top of discussion timeline or PR body
    const fallback = document.querySelector('.js-discussion, .pull-discussion-timeline, #discussion_bucket, .container-xl');
    if (fallback) {
      fallback.insertBefore(bar, fallback.firstChild);
    } else {
      document.body.insertBefore(bar, document.body.firstChild);
    }
  }

  /**
   * Watch the checks container for in-place changes to the two inputs that
   * decide an inline check row's controls: its override marker (description
   * text, link title, row aria-label) and its status icon/conclusion. Without
   * this, a row that becomes overridden after injection keeps a stale
   * Test/Override pair (or a stale Retest) until the next full re-inject.
   * A repaint is scheduled only when a row's recorded state actually
   * differs, so GitHub's unrelated class churn stays cheap. The repaint is
   * scoped to the check rows — never the command bar — so an open job picker
   * survives a live check-state change.
   * @param {Element|null} target - Checks section / legacy status list.
   */
  function observeCheckRowStates(target) {
    if (!target) return;
    if (checkRowStateObserver && checkRowStateObserverTarget === target) return;
    if (checkRowStateObserver) checkRowStateObserver.disconnect();
    checkRowStateObserverTarget = target;
    checkRowStateObserver = new MutationObserver(records => {
      for (const rec of records) {
        const el = rec.target.nodeType === 1 ? rec.target : rec.target.parentElement;
        if (!el) continue;
        const row = el.closest(CHECK_STATE_ROW_SELECTOR);
        if (!row) continue;
        const overridden = getCheckOverriddenBy(row) || '';
        const status = getCheckStatus(row);
        if (overridden !== (row.dataset.ghbcpOverridden || '') ||
            status !== (row.dataset.ghbcpStatus || '')) {
          debouncedCheckButtonsRefresh();
          return;
        }
      }
    });
    checkRowStateObserver.observe(target, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['class', 'data-conclusion', 'title', 'aria-label']
    });
  }

  let checkRowStateObserver = null;
  let checkRowStateObserverTarget = null;
  let lastInjectedProfiles = null;
  let checkButtonsRefreshTimer = null;
  // Bumped by every injectCheckButtons() pass. That function awaits network
  // fetches (rehearsal job-name resolution) between its cleanup phase and
  // its render phase, and nothing serializes callers — a second trigger
  // (turbo:load, the global MutationObserver, the check-row-state repaint)
  // landing inside that await window cleaned up nothing (the older pass
  // hadn't rendered yet) and then both passes rendered, stacking duplicate
  // Test/Override buttons on every check row. Each pass captures the
  // generation at start and aborts its render if a newer pass has begun,
  // because that newer pass owns the DOM by then.
  let checkButtonsGeneration = 0;
  /**
   * Repaint only the inline check-row controls after a live state change.
   * Deliberately not debouncedInject(): a full inject() rebuilds the command
   * bar, which takes any open job picker anchored to it down with it.
   */
  function debouncedCheckButtonsRefresh() {
    clearTimeout(checkButtonsRefreshTimer);
    checkButtonsRefreshTimer = setTimeout(() => {
      if (!lastInjectedProfiles || !CM.isContextValid()) return;
      // Catch so a throw mid-render (malformed DOM row) logs like inject()'s
      // own try/catch instead of surfacing as an unhandled rejection.
      injectCheckButtons(lastInjectedProfiles).catch(e => {
        console.error('[GHBCP] check buttons refresh failed:', e);
      });
    }, 150);
  }
  // Rows in any supported checks UI; used to attribute a mutation to the
  // check row it belongs to. New Overview UI rows are [role="listitem"] inside
  // the Merge status card; they carry the check link and status description.
  const CHECK_STATE_ROW_SELECTOR =
    'li[aria-label], .merge-status-item, .js-merge-status-check-item, .merge-status-list li, [role="listitem"]';

  /**
   * Inject "Test" and "Override" buttons next to CI check rows.
   * When `config.globalSettings.showOnlyFailedTests` is true (the default),
   * buttons are injected on failed AND pending checks (a re-triggered test is
   * still overridable while it reruns) but not on passed ones; when false,
   * all checks get buttons. Tide's own "tide" status row is always skipped —
   * see the in-loop comment for why.
   * Supports both the modern Primer React checks UI and the legacy merge-status UI.
   * Clears previously injected buttons before re-injecting so that a refresh
   * picks up the latest command set without duplicating buttons.
   * @param {Object[]} profiles - Matched, enabled profile objects.
   */
  async function injectCheckButtons(profiles) {
    const generation = ++checkButtonsGeneration;
    // Clear any previously injected check buttons so that a plugin refresh or
    // re-inject picks up the latest command set instead of skipping processed rows.
    document.querySelectorAll('.ghbcp-check-btns').forEach(el => el.remove());
    document.querySelectorAll('.ghbcp-log-inline-panel').forEach(el => el.remove());
    document.querySelectorAll('[data-ghbcp-injected]').forEach(el => {
      delete el.dataset.ghbcpInjected;
    });

    let checkRowEls = [];
    let checksContainer = null;

    // Modern GitHub UI (legacy section[aria-label="Checks"])
    const checksSection = document.querySelector(checksSectionSelector());
    if (checksSection) {
      checkRowEls = [...checksSection.querySelectorAll('li[aria-label]')];
      checksContainer = checksSection;
    }

    // New Overview UI: lazy-mounted Merge status card groups
    if (checkRowEls.length === 0) {
      const overviewCandidates = document.querySelectorAll(
        'region [role="listitem"], [role="group"] [role="listitem"], [aria-label="failing checks"] [role="listitem"], [aria-label="successful checks"] [role="listitem"], region li, [data-testid="check-row"], [data-testid="merge-status-check"]'
      );
      const overviewRows = [...overviewCandidates].filter(row => {
        const headingEl = row.querySelector('h4 a span') || row.querySelector('h4 a, h3 a, [role="heading"] a, a.Link--primary, a[href*="prow.ci.openshift.org"], a[href*="check_run_id"], .status-actions a, .merge-status-item a, .text-bold');
        const headingName = headingEl ? (headingEl.textContent || '').trim() : '';
        const plausibleName = headingName && (
          headingName.startsWith('ci/') || headingName === 'tide' || headingName.includes('pipeline-gate') || headingName.includes('CodeRabbit') || headingName.includes('/') || headingName === 'build' || headingName === 'lint'
        );
        const hasCheckLink = !!row.querySelector('a[href*="prow.ci.openshift.org"], a[href*="check_run_id"], a[href*="/checks?"], a[href*="/actions/runs/"]');
        const hasActionsLink = !!(() => {
          const a = row.querySelector('a[href*="/actions/runs/"]');
          if (!a) return false;
          try { return ACTIONS_RUN_JOB_HREF_RE.test(a.getAttribute('href') || a.href || ''); } catch (_) { return false; }
        })();
        return plausibleName || hasCheckLink || hasActionsLink;
      });
      if (overviewRows.length > 0) {
        checkRowEls = overviewRows;
        // Find the common ancestor to observe (the expanded Checks region)
        const first = overviewRows[0];
        checksContainer = (first.closest && (first.closest('region') || first.closest('[data-testid="checks-summary"]') || first.closest('main'))) || null;
      }
    }

    // Legacy fallback
    if (checkRowEls.length === 0) {
      checkRowEls = [...document.querySelectorAll(legacyCheckRowSelector())];
      if (!checksContainer) checksContainer = document.querySelector('.merge-status-list');
    }

    // Keep inline controls in step with in-place override/status changes.
    observeCheckRowStates(checksContainer || checksSection || document.querySelector('.merge-status-list') || document.querySelector('main'));

    // Single pass: derive checkName once per row, and collect distinct
    // non-passed "ci/rehearse/..." check names needing async job-name
    // resolution (see resolveRehearsalJobNames()) before building any buttons.
    const rows = [];
    const rehearsalCheckNames = new Set();
    for (const row of checkRowEls) {
      if (row.dataset.ghbcpInjected === 'true') continue;
      const status = getCheckStatus(row);
      const overriddenBy = getCheckOverriddenBy(row);
      // Record what this row's controls were rendered against; the checks
      // observer re-injects only when one of these drifts (see
      // observeCheckRowStates()).
      row.dataset.ghbcpOverridden = overriddenBy || '';
      row.dataset.ghbcpStatus = status;
      // An overridden job renders green (Prow's override plugin sets the
      // context to success), so `showOnlyFailedTests` would hide the one row
      // the user most likely needs later: the previously failed job they want
      // to /test again once the base branch carries the known fix. Keep it in
      // scope here; the render loop below offers Test/Rerun (no second
      // Override) for it.
      if (config.globalSettings.showOnlyFailedTests && status === 'passed' && !overriddenBy) continue;

      // Resolve name + link for either legacy Primer or new Overview row.
    // Inline to keep the check-buttons-race vm snippet self-contained.
      let checkName = '';
      let detailsHref = null;
      {
        const spanEl = row.querySelector('h4 a span');
        if (spanEl && spanEl.textContent.trim()) {
          checkName = spanEl.textContent.trim();
          const a = spanEl.closest ? spanEl.closest('a') : null;
          detailsHref = a ? a.href : (spanEl.parentElement && spanEl.parentElement.href) || null;
        } else {
          const altEl = row.querySelector('h4 a, h3 a, [role="heading"] a, a.Link--primary, a[href*="prow.ci.openshift.org"], a[href*="check_run_id"], a[href*="/actions/runs/"], .status-actions a, .merge-status-item a, .text-bold');
          if (altEl && altEl.textContent.trim()) {
            checkName = altEl.textContent.trim();
            detailsHref = altEl.href || (altEl.closest && altEl.closest('a') ? altEl.closest('a').href : null);
          } else {
            // Last resort: any link whose text looks like a CI context
            for (const a of row.querySelectorAll('a')) {
              const t = (a.textContent || '').trim();
              if (t && (t.startsWith('ci/') || t === 'tide' || t === 'CodeRabbit' || t === 'build' || t === 'lint' || t.includes('/') || t.includes('-'))) {
                checkName = t;
                detailsHref = a.href;
                break;
              }
            }
          }
          // Normalise detailsHref via closest anchor when altEl was a span
          if (!detailsHref && altEl) {
            const anchor = altEl.tagName === 'A' ? altEl : (altEl.closest && altEl.closest('a'));
            detailsHref = anchor ? anchor.href : null;
          }
        }
      }
      if (!checkName) continue;


      rows.push({ row, checkName, status, detailsHref, overriddenBy });
      if (checkName.startsWith('ci/rehearse/') && (status !== 'passed' || overriddenBy)) {
        rehearsalCheckNames.add(checkName);
      }
    }

    const rehearsalResolutions = rehearsalCheckNames.size > 0
      ? await resolveRehearsalJobNames(Array.from(rehearsalCheckNames))
      : new Map();

    // A newer pass started while this one awaited rehearsal resolution — it
    // has already run its cleanup and will render. Rendering here too would
    // stack a second .ghbcp-check-btns set on every row (the duplicate
    // Test/Override buttons bug), so the stale pass bails.
    if (generation !== checkButtonsGeneration) return;

    for (const { row, checkName, status, detailsHref, overriddenBy } of rows) {
      // Tide's own "tide" status context is a live-recomputed summary of
      // overall mergeability (labels, hold, required contexts, etc.), not a
      // job of its own — kubernetes-sigs/prow's tide/status.go recomputes it
      // every StatusUpdatePeriod tick from the PR's real state and overwrites
      // whatever is there, regardless of any manual /override. So overriding
      // "tide" is a no-op that self-reverts within about a tick (commonly
      // under a minute); /test doesn't apply either, since tide isn't a
      // ProwJob. (Overriding an *actual* failed required job Tide is waiting
      // on is still the correct way to unblock a merge — this only excludes
      // tide's own meta-status row.) Skip button injection here entirely;
      // tide's status description and target_url already explain what's
      // actually blocking merge.
      if (checkName.toLowerCase() === 'tide') continue;

      const presubmitMatch = matchPresubmitJob(checkName);
      const rerunJobName = presubmitMatch ? presubmitMatch.name : null;

      // /test only reruns jobs Prow itself owns (ci-operator presubmits,
      // surfaced as "ci/prow/<job>" or matched above against the scraped
      // presubmit config). A repo can also report plain GitHub Actions checks
      // (e.g. a native workflow's matrix jobs) that Prow has no knowledge of
      // at all — posting /test <name> for one of those gets "The specified
      // target(s) for /test were not found" back, no matter how the name is
      // spelled. /override is different: Prow's override plugin accepts any
      // failed status context *or check run* (github.com/kubernetes-sigs/prow
      // pkg/plugins/override, ListCheckRuns), so it still works on these and
      // remains the correct way to unblock a Tide-blocked merge. So once the
      // presubmit list has loaded, only the /test button is gated.
      const canTest = isProwManagedCheck(checkName);
      const rehearsalResolution = rehearsalResolutions.get(checkName) || null;

      row.dataset.ghbcpInjected = 'true';

      const btnContainer = document.createElement('span');
      btnContainer.className = 'ghbcp-check-btns';

      if (status === 'failed' && isProwViewUrl(detailsHref)) {
        btnContainer.appendChild(buildFailedStepLogIcon(detailsHref, row));
      }

      const context = {
        testName: checkName,
        checkName,
        repoName: currentRepo,
        prNumber: getPRNumber()
      };

      // Label the Test button "Retest" on a row that only shows green because
      // of /override — a plain "Test" reads like a duplicate of an already
      // passing check, while "Retest" makes the intent (fire the job again
      // now that base has moved) obvious.
      for (const profile of profiles) {
        for (const cmd of profile.checkCommands) {
          // Rehearsal checks must be handled before the canTest branch:
          // isProwManagedCheck() defaults to true while the presubmit list is
          // still loading, which would otherwise emit "/test ci/rehearse/..."
          // — a target Prow cannot find. Rehearsal checks (ci/rehearse/...)
          // ARE Prow jobs, just not /test-able ones; the real rerun name is
          // resolved from the target repo's own presubmit config (see
          // resolveRehearsalJobNames()), not guessed from the check name.
          if (checkName.startsWith('ci/rehearse/')) {
            if (rehearsalResolution && rehearsalResolution.jobName) {
              const rerunCmd = Object.assign({}, cmd, {
                command: '/pj-rehearse ' + rehearsalResolution.jobName,
                label: 'Rehearse',
                description: '/pj-rehearse ' + rehearsalResolution.jobName
              });
              btnContainer.appendChild(createButton(rerunCmd, context));
            } else {
              btnContainer.appendChild(createRehearsalHintButton(checkName, rehearsalResolution));
            }
          } else if (canTest) {
            const jobName = rerunJobName || checkName;
            const testCmd = Object.assign({}, cmd, {
              command: '/test ' + jobName,
              label: overriddenBy ? 'Retest' : 'Test',
              description: '/test ' + jobName +
                (overriddenBy
                  ? ' — previously overridden by ' + overriddenBy + '; rerun now that base may carry the fix'
                  : '')
            });
            btnContainer.appendChild(createButton(testCmd, context));
          } else {
            btnContainer.appendChild(createRerunActionButton(checkName, row, context));
          }

          // No second Override button on an already-overridden row — posting
          // /override again just re-stamps the same context; Test/Retest (or
          // Rerun for GitHub Actions checks) is the action that's wanted here.
          if (!overriddenBy) {
            const overrideContext = CM.getOverrideContext(checkName);
            const overrideCmd = Object.assign({}, cmd, {
              command: '/override "' + overrideContext + '"',
              label: 'Override',
              description: '/override "' + overrideContext + '"',
              style: 'warning'
            });
            btnContainer.appendChild(createButton(overrideCmd, context));
          }
        }

        for (const dyn of (profile.dynamicCommands || [])) {
          if (dyn.injectAt === 'failed-checks') {
            try {
              const dynCmd = {
                id: dyn.id + '-' + checkName,
                label: dyn.label,
                command: new Function('testName', 'checkName', 'repoName', 'prNumber',
                  'return ' + dyn.commandExpression)(
                  context.testName, context.checkName, context.repoName, context.prNumber
                ),
                description: `${dyn.label}: ${checkName}`,
                style: dyn.style,
                requireConfirm: false,
                hasInput: false,
                // Carries the indicate-mode "plugin not enabled" marking
                // (markProfilesByRequiredPlugins) through to the button.
                _pluginDisabled: dyn._pluginDisabled
              };
              btnContainer.appendChild(createButton(dynCmd, context));
            } catch (e) {
              // skip malformed dynamic command
            }
          }
        }
      }

      if (btnContainer.children.length > 0) {
        row.appendChild(btnContainer);
      }
    }
  }

  /**
   * Inject a compact approve/LGTM toolbar into the review-changes panel on the
   * "Files changed" tab.  No-ops when the current page is not the files tab or
   * when no matching `/lgtm` or `/approve` commands exist in the active profiles
   * or repo-level extra commands.
   * @param {Object[]} profiles      - Matched, enabled profile objects.
   * @param {Object[]} extraCommands - Additional commands from repo overrides.
   */
  /**
   * Locate the review composer container on the Files changed tab. The new
   * Primer React UI renders it as a slide-over `div[role="dialog"]` titled
   * "Finish your review" with none of the legacy IDs; the classic UI used
   * `.js-reviews-container` / `#review-changes-modal` inline.
   * @returns {Element|null}
   */
  function findReviewPanelContainer() {
    const classic = document.querySelector('.js-reviews-container, #review-changes-modal, .pull-request-review-menu');
    if (classic) return classic;
    for (const c of document.querySelectorAll('div[role="dialog"], aside, section, form, [aria-label*="Finish your review" i]')) {
      if ((c.textContent || '').includes('Finish your review') && c.querySelector('textarea')) return c;
    }
    const header = Array.from(document.querySelectorAll('h1, h2, h3, h4, [role="heading"]'))
      .find(h => (h.textContent || '').includes('Finish your review'));
    if (header) {
      let container = header.closest('div, aside, section, form');
      while (container) {
        if (container.querySelector('textarea')) return container;
        container = container.parentElement;
      }
    }
    return null;
  }

  /**
   * True on a pull request's Files-changed view (legacy `/files`, new
   * `/changes`, or any page already rendering the diff viewer). Those views
   * carry no page-level comment composer — commenting lives in the review
   * drawer — so every command surface there must come from the drawer.
   * @returns {boolean}
   */
  function isFilesView() {
    return window.location.pathname.includes('/files') ||
           window.location.pathname.includes('/changes') ||
           !!document.querySelector('.js-diff-progressive-container, [data-testid="file-diff"], [role="grid"][aria-label^="Diff for:"]');
  }

  function injectReviewToolbar(profiles, extraCommands) {
    if (!isFilesView()) return;

    // Replace a previous toolbar instead of skipping, so a config change
    // (settings-poll re-render) refreshes its commands — except while a
    // picker or popover is open from it (same mid-interaction protection
    // as the review-dialog bar).
    const existingToolbar = document.querySelector('.ghbcp-review-toolbar');
    if (existingToolbar) {
      if (existingToolbar.querySelector('.ghbcp-job-picker, .ghbcp-popover')) return;
      existingToolbar.remove();
    }

    const reviewForm = findReviewPanelContainer();
    if (!reviewForm) return;
    // The new UI's review composer is itself a modal dialog, already owned by
    // injectReviewDialogBar() (which carries the full command set). Adding the
    // compact approve toolbar there too would stack two bot toolbars.
    if (reviewForm.closest('div[role="dialog"][aria-modal="true"]')) return;

    const toolbar = document.createElement('div');
    toolbar.className = 'ghbcp-review-toolbar';
    toolbar.dataset.ghbcpInjected = 'true';
    toolbar.setAttribute('role', 'toolbar');
    toolbar.setAttribute('aria-label', 'Bot Commands');

    const REVIEW_COMMANDS = ['/lgtm', '/approve'];
    const approveCommands = [];
    for (const profile of profiles) {
      for (const cmd of profile.globalCommands) {
        if (REVIEW_COMMANDS.includes(cmd.command)) {
          approveCommands.push(cmd);
        }
      }
    }
    for (const cmd of (extraCommands || [])) {
      if (REVIEW_COMMANDS.includes(cmd.command)) {
        approveCommands.push(cmd);
      }
    }

    if (approveCommands.length === 0) return;

    for (const cmd of approveCommands) {
      toolbar.appendChild(createButton(cmd, { repoName: currentRepo, prNumber: getPRNumber() }));
    }

    if (reviewForm.parentElement) {
      reviewForm.parentElement.insertBefore(toolbar, reviewForm);
    }
  }

  /**
   * Inject a command bar inside an open review dialog (`div[role="dialog"]`).
   * No-ops when no dialog is present, the bar is already injected, or there is
   * no textarea in the dialog.
   * @param {Object[]} profiles      - Matched, enabled profile objects.
   * @param {Object[]} extraCommands - Additional commands from repo overrides.
   */
  function injectReviewDialogBar(profiles, extraCommands) {
    const dialog = document.querySelector('div[role="dialog"][aria-modal="true"]');
    if (!dialog) return;
    // Replace a previous bar instead of skipping: a config change
    // (settings-poll re-render) must refresh the dialog's commands, not
    // keep the outdated set on screen. But not while a picker or popover
    // is open from this bar — routine mutation-driven re-injects would
    // otherwise discard the user's selections/typed input mid-interaction;
    // the next inject after the dialog closes refreshes it.
    const existingBar = dialog.querySelector('.ghbcp-command-bar');
    if (existingBar) {
      if (existingBar.querySelector('.ghbcp-job-picker, .ghbcp-popover')) return;
      existingBar.remove();
    }

    const textarea = dialog.querySelector('textarea');
    if (!textarea) return;

    const bar = document.createElement('div');
    bar.className = 'ghbcp-command-bar';
    bar.dataset.ghbcpInjected = 'true';
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', 'Bot Commands');
    bar.style.margin = '0 0 8px 0';

    const barHeader = buildBarHeader(lastPluginData, inject);
    if (barHeader) bar.appendChild(barHeader);

    bar.appendChild(buildCommandGroups(profiles, extraCommands));

    const fieldset = textarea.closest('fieldset');
    const anchor = findOwnRowAnchor(fieldset || textarea, dialog, getComputedStyle);
    if (anchor.parentElement) {
      anchor.parentElement.insertBefore(bar, anchor);
    }
  }

  /**
   * Register keyboard shortcuts from all matching profiles. Removes any previously
   * registered listener before re-registering so shortcut bindings stay fresh.
   * @param {Object[]} profiles - Enabled, matched profile objects.
   */
  /**
   * Remove every injected surface and binding: the command bars (main +
   * review dialog), the review toolbar, inline check buttons, open
   * dialogs/modals/toasts, the shortcut listener and the checks observer.
   * Called when the settings poll finds the extension disabled
   * mid-session — the UI must not outlive the setting that created it.
   */
  function teardownInjectedUI() {
    closeOpenDialogs();
    // Cancel a pending auto-submit combo: its 2s timer would otherwise
    // still post the queued comment after the UI that queued it is gone.
    // The text stays in the textarea as an unsubmitted draft.
    clearTimeout(pendingComboTimer);
    pendingComboTimer = null;
    pendingComboLines = [];
    pendingComboButtons = [];
    pendingComboBase = '';
    document.querySelectorAll(
      '.ghbcp-command-bar, .ghbcp-review-toolbar, .ghbcp-check-btns, ' +
      '.ghbcp-text-modal-overlay, .ghbcp-toast, ' +
      '.ghbcp-claude-icon, .ghbcp-log-inline-panel'
    ).forEach(el => el.remove());
    document.removeEventListener('keydown', handleShortcut);
    shortcutMap = {};
    // null, not []: debouncedCheckButtonsRefresh()'s queued timer guards on
    // truthiness, and an empty array would let it repaint check controls
    // over the teardown. Cancel the queued timer outright too.
    clearTimeout(checkButtonsRefreshTimer);
    checkButtonsRefreshTimer = null;
    lastInjectedProfiles = null;
    if (checkRowStateObserver) {
      checkRowStateObserver.disconnect();
      checkRowStateObserver = null;
    }
    // Invalidate any inject pass still awaiting network work: without this
    // bump, a pass parked on the token/presubmit fetches would pass its
    // remaining generation checks and re-render the bar and shortcuts over
    // the teardown. Same for in-flight check-button passes (their own
    // generation mechanism aborts on a newer pass) and pending picker/popover
    // requests still awaiting their job list.
    injectGeneration++;
    checkButtonsGeneration++;
    dialogGeneration++;
  }

  function registerShortcuts(profiles) {
    document.removeEventListener('keydown', handleShortcut);
    shortcutMap = {};

    for (const profile of profiles) {
      for (const cmd of profile.globalCommands) {
        if (cmd.shortcut) {
          shortcutMap[cmd.shortcut.toLowerCase()] = cmd;
        }
      }
    }

    document.addEventListener('keydown', handleShortcut);
  }

  /**
   * Handle a keyboard shortcut event. Ignores events targeting text inputs or
   * any active GHBCP overlay (job picker / input popover / text modal) to
   * prevent accidental command posting while the user is interacting with the
   * extension's own UI. See shouldHandleShortcutKey().
   * @param {KeyboardEvent} e
   */
  function handleShortcut(e) {
    if (!shouldHandleShortcutKey(e, !!document.querySelector(GHBCP_OVERLAY_SELECTOR))) return;

    const parts = [];
    if (e.altKey) parts.push('alt');
    if (e.ctrlKey) parts.push('ctrl');
    if (e.shiftKey) parts.push('shift');
    if (e.metaKey) parts.push('meta');
    parts.push(e.key.toLowerCase());
    const combo = parts.join('+');

    const cmd = shortcutMap[combo];
    if (cmd) {
      e.preventDefault();
      handleCommandClick(cmd, { repoName: currentRepo, prNumber: getPRNumber() }, null);
    }
  }

  /**
   * Main injection entry point. Loads config, resolves matching profiles and plugin
   * data, then injects the command bar, check buttons, review toolbar, and shortcuts.
   * No-ops if the extension is disabled, the page is not a PR, or context is invalid.
   */
  async function inject() {
    // Claim this injection pass: SPA navigation, the MutationObserver, the
    // live-logic poll and the plugin-refresh button can overlap. A stale
    // pass resuming after a newer one started must not clobber module
    // state (collapsedGroupKeys, lastPresubmitJobs, …) or re-render the
    // bar from its older snapshot — the newest pass owns the page.
    const generation = ++injectGeneration;
    try {
      if (!CM.isContextValid()) return;
      if (!isPRPage()) return;

      // Read into a local and publish only when current: an older pass's
      // getConfig() resolving after a newer one's would otherwise leave the
      // module-level `config` on the older snapshot (a settings change made
      // mid-session — e.g. autoSubmit — quietly reverted).
      const storedConfig = await CM.getConfig();
      if (generation !== injectGeneration) return;
      config = storedConfig;
      if (config._migrated) {
        showToast('Bot Commands updated to v' + config.version + ' — built-in profiles refreshed', 'success');
        delete config._migrated;
      }
      if (!config.globalSettings.enabled) return;

      // Opt-in live logic (data only): selectors / grep patterns / caps from
      // the static site. Applied before the first render so a change is
      // consumed without reloading the extension or the page.
      await refreshLiveLogic();

      injectClaudeAnalysisIcons();

      currentRepo = detectRepo();
      if (!currentRepo) return;
      if (CM.isRepoExcluded(config, currentRepo)) return;

      // Collapsed-section preference (per profile id) — read before the bar
      // is built so groups render in their remembered state. Toggles made
      // while the read was in flight are re-applied over the snapshot: the
      // read resolves with pre-toggle data and would visibly reverse them.
      // Stale inject passes bail first: a newer pass already consumed (and
      // cleared) recentCollapseToggles, so this older snapshot would clobber
      // the user's toggles with nothing left to correct it.
      const storedCollapsed = await CM.getCollapsedGroups();
      if (generation !== injectGeneration) return;
      collapsedGroupKeys = mergeCollapsedState(storedCollapsed, recentCollapseToggles);
      recentCollapseToggles.clear();

      let profiles = CM.getMatchingProfiles(config, currentRepo);
      if (profiles.length === 0) return;

      const filterMode = config.globalSettings.pluginFilterMode || 'disabled';
      const hasSources = config.pluginConfigSources && config.pluginConfigSources.some(s => s.enabled);

      if (filterMode !== 'disabled' && hasSources && CM.isContextValid()) {
        let pluginData = null;
        try {
          const response = await chrome.runtime.sendMessage({
            action: 'getEnabledPlugins',
            repo: currentRepo
          });
          // A stale pass's fetch result belongs to the page it started on
          // (another PR's plugin list) — publishing it would clobber the
          // newer pass's shared state. Bail before any assignment.
          if (generation !== injectGeneration) return;
          if (response && response.plugins) {
            lastPluginData = response;
            lastPluginDataRepo = currentRepo;
            lastPluginDataSources = pluginSourcesFingerprint(config.pluginConfigSources);
            pluginData = response;
          }
        } catch (e) {
          if (generation !== injectGeneration) return;
          // Fetch unavailable — fall through to the last known state below
          // instead of flashing filtered sections back on.
        }
        if (!pluginData && lastPluginData && lastPluginData.plugins) {
          if (lastPluginDataRepo === currentRepo) {
            if (lastPluginDataSources === pluginSourcesFingerprint(config.pluginConfigSources)) {
              // Transient fetch failure (rate limit, offline): reuse the last
              // known plugin state for THIS repo rather than failing open —
              // otherwise every plugin-ineligible section and command would
              // flicker back into the bar until the fetch succeeds again.
              pluginData = lastPluginData;
            } else {
              // The source configuration changed since this data was fetched
              // (a source removed, disabled, or re-pointed at another
              // repo/branch in Settings) — stale, drop it.
              lastPluginData = null;
              lastPluginDataRepo = null;
              lastPluginDataSources = null;
            }
          } else {
            // The cached data belongs to a DIFFERENT repo (navigated). It
            // must not be reused for filtering — and it must not survive:
            // the bar header renders the refresh button and edit-config
            // link from lastPluginData, and Prow auto-detect counts its
            // plugins, so the previous repo's Prow commands and link
            // would show here. Drop it.
            lastPluginData = null;
            lastPluginDataRepo = null;
            lastPluginDataSources = null;
          }
        }
        if (pluginData) {
          profiles = CM.filterCommandsByPlugins(profiles, pluginData.plugins, filterMode);
          // Section-level relevance: profiles that declare requiredPlugins
          // (e.g. Rehearse → pj-rehearse-plugin) hide entirely when the
          // repo's plugin config doesn't enable them — in 'filter' mode.
          // 'indicate' mode keeps everything visible but marks the
          // affected commands dimmed (same indication the command-level
          // filter uses); 'disabled' opts out of plugin checks altogether.
          if (filterMode === 'filter') {
            profiles = CM.filterProfilesByRequiredPlugins(profiles, pluginData.plugins);
          } else if (filterMode === 'indicate') {
            profiles = CM.markProfilesByRequiredPlugins(profiles, pluginData.plugins);
          }
        }
      } else {
        lastPluginData = null;
        lastPluginDataRepo = null;
      }

      // Same rule for the remaining awaited state: a PR-scoped fetch from a
      // stale pass (started on the previous PR) must never land here after a
      // newer pass rendered — B's /test picker would offer A's jobs. The
      // token isn't PR-scoped, but a stale pass's older read (e.g. the user
      // just replaced the token) must not clobber the newer one either.
      const presubmitJobs = await fetchPresubmitJobs();
      const githubToken = await CM.getGithubToken();
      if (generation !== injectGeneration) return;
      lastPresubmitJobs = presubmitJobs;
      lastGithubToken = githubToken;

      if (config.globalSettings.prowAutoDetect !== false) {
        const liveProwSignals = detectProwSignals() ||
          (lastPluginData && lastPluginData.plugins && lastPluginData.plugins.length > 0) ||
          (lastPresubmitJobs && lastPresubmitJobs.length > 0);
        // Sticky per PR: the Files changed / Commits tabs render no check rows
        // and no labels, so a repo that is plainly Prow-managed on the
        // Overview would otherwise lose its whole Prow profile (including
        // /lgtm and /approve — the commands the review drawer exists for) the
        // moment the user navigates there. Once this PR has shown Prow
        // signals anywhere in this tab, keep treating it as Prow-managed.
        const hasProwSignals = liveProwSignals || readProwSignalsRemembered();
        if (liveProwSignals) rememberProwSignals();
        if (!hasProwSignals) {
          profiles = profiles.filter(p => !CM.isProwProfile(p.id));
          if (profiles.length === 0) return;
        }
      }

      const extraCommands = CM.getExtraCommands(config, currentRepo);

      // Remembered for the checks-state observer: it repaints only the check
      // rows, never the command bar, so an open picker/popover survives a
      // live check-state change.
      // Stale pass: a newer injection already started — it owns the render.
      if (generation !== injectGeneration) return;

      lastInjectedProfiles = profiles;

      injectGlobalCommandBar(profiles, extraCommands);
      await injectCheckButtons(profiles);
      // injectCheckButtons awaits network fetches (rehearsal job-name
      // resolution), so a newer inject can have fully rendered while this
      // pass was parked. Its profiles own the remaining surfaces from here:
      // resuming with this pass's (older) profiles would overwrite the
      // newer shortcut bindings and inject stale commands into the newer
      // page's review toolbar/dialog.
      if (generation !== injectGeneration) return;
      injectReviewToolbar(profiles, extraCommands);
      injectReviewDialogBar(profiles, extraCommands);
      registerShortcuts(profiles);
    } catch (e) {
      console.error('[GHBCP] inject() failed:', e);
    }
  }

  /**
   * Debounce wrapper for `inject` to avoid redundant re-injections when multiple
   * DOM mutations or navigation events fire in rapid succession.
   */
  function debouncedInject() {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(inject, 50);
  }

  // Initial injection
  inject();

  // Opt-in live logic: poll at most once a minute, only when the opt-in is on
  // and the tab is visible. Re-render only when a new logic version actually
  // lands — a full inject() rebuilds check buttons and closes any open
  // failure-log panel, so unchanged polls must not trigger it.
  // Monotonic generation for overlapping poll ticks: a pathological slow
  // read (>60s) resolving after a newer tick's must not assign its older
  // snapshot over the newer tick's.
  let settingsPollGeneration = 0;
  setInterval(async () => {
    if (document.visibilityState !== 'visible') return;
    const pollGeneration = ++settingsPollGeneration;
    // Re-read the stored config: the in-memory copy is from the last inject,
    // so a Settings change made on an idle tab (enable or disable) would
    // otherwise never be noticed here.
    // Snapshot the injection generation first: an inject pass that ran while
    // this read was in flight published a config read at least as recently —
    // assigning this older snapshot over it could re-enable the extension or
    // autoSubmit against a settings change the user just made. When that
    // happens, leave the newer config in place (a debouncedInject below, if
    // any, re-reads everything properly).
    const generationAtRead = injectGeneration;
    let stored = null;
    try {
      stored = await CM.getConfig();
    } catch (e) {
      return;
    }
    if (pollGeneration !== settingsPollGeneration) return;
    if (!stored || !stored.globalSettings) return;
    // A newer inject raced this read: it published a config read at least as
    // recently and already applied whatever live-update state the current
    // config wants — acting on this older snapshot here (assigning it,
    // tearing down, or clearing live logic its branches disagree with)
    // would undo the newer state.
    if (generationAtRead !== injectGeneration) return;
    if (!stored.globalSettings.enabled) {
      // The extension was disabled in Settings on an idle tab: tear the
      // injected UI down — the bar, check buttons, review surfaces and
      // shortcut bindings must not stay active until the next navigation.
      // (A failed/malformed read is NOT a disable — leave the UI alone.)
      // Publish the disabled config first so any later debouncedInject()
      // bails at its own enabled check instead of re-rendering from the
      // stale in-memory copy.
      config = stored;
      teardownInjectedUI();
      return;
    }
    const changed = !!config && JSON.stringify(stored) !== JSON.stringify(config);
    config = stored;
    if (changed) {
      // A profile was added/removed/disabled or a setting changed: notice
      // it AND act on it — without this re-render, removed controls and
      // shortcut bindings would stay active until the next navigation.
      debouncedInject();
    }
    if (stored.globalSettings.liveUpdates !== true) {
      // Opted out mid-session: drop any applied overrides and repaint once.
      if (appliedLiveLogicVersion !== null || Object.keys(liveLogic).length > 0) {
        liveLogic = {};
        appliedLiveLogicVersion = null;
        debouncedInject();
      }
      return;
    }
    if (await refreshLiveLogic()) debouncedInject();
  }, 60 * 1000);

  // SPA navigation listeners
  // Real navigation supersedes any dialog request still awaiting its job
  // list: a fetch that started on the previous PR would otherwise pass its
  // generation check here (nothing else bumps the generation), and with its
  // anchor gone, attachOverlay falls back to THIS page's command bar — the
  // picker's command then lands in the new PR's comment box (auto-submits
  // there too). Bumped ONLY on these navigation events, never in inject()
  // or the MutationObserver: those fire on routine DOM updates, and bumping
  // there would cancel valid pickers mid-render.
  function supersedeDialogsOnNavigation() { dialogGeneration++; }
  document.addEventListener('turbo:load', supersedeDialogsOnNavigation);
  document.addEventListener('pjax:end', supersedeDialogsOnNavigation);
  window.addEventListener('popstate', supersedeDialogsOnNavigation);

  document.addEventListener('turbo:load', debouncedInject);
  document.addEventListener('pjax:end', debouncedInject);
  window.addEventListener('popstate', debouncedInject);
  window.addEventListener('hashchange', debouncedInject);

  // MutationObserver for dynamic content
  const observer = new MutationObserver(mutations => {
    if (!CM.isContextValid()) {
      observer.disconnect();
      return;
    }
    let shouldReinject = false;
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (node.nodeType === 1) {
          // Skip our own injected elements — their role="dialog" and textarea
          // contents must not retrigger injection, or the picker/popover would
          // be removed 50 ms after opening by the debounced inject() call.
          const cls = typeof node.className === 'string' ? node.className : '';
          if (/\bghbcp-/.test(cls)) continue;

          if (node.querySelector && (
            node.querySelector('textarea') ||
            node.querySelector('.merge-status-list') ||
            node.querySelector('region') ||
            node.querySelector(NEW_OVERVIEW_CHECK_ROW_SELECTOR) ||
            // Use the live-logic selector helpers for descendant queries and
            // direct-node matches too, or an override that only wraps the
            // checks section would never schedule a re-injection.
            node.querySelector(checksSectionSelector()) ||
            node.querySelector(legacyCheckRowSelector()) ||
            node.matches && (
              node.matches(legacyCheckRowSelector()) ||
              node.matches(checksSectionSelector()) ||
              node.matches(NEW_OVERVIEW_CHECK_ROW_SELECTOR) ||
              node.matches('region') ||
              node.matches('[role="listitem"]') ||
              node.matches('div[role="dialog"]')
            ) ||
            node.querySelector('div[role="dialog"]')
          )) {
            shouldReinject = true;
            break;
          }
        }
      }
      for (const node of mutation.removedNodes) {
        if (node.nodeType !== 1) continue;
        const cls = typeof node.className === 'string' ? node.className : '';
        // Our own teardown/replace removes ghbcp nodes; those must not loop.
        if (/\bghbcp-/.test(cls)) continue;
        // A review drawer closing unmounts our dialog bar with it. Removals
        // are otherwise invisible to this observer, so a page that still has
        // a composer (the Overview) would sit with no bar until the next SPA
        // navigation — reinject once the drawer-shaped node is gone. On the
        // Files view the reinject correctly renders nothing: the drawer owns
        // that surface.
        if ((node.matches && node.matches('div[role="dialog"]')) ||
            (node.querySelector && node.querySelector('div[role="dialog"]'))) {
          shouldReinject = true;
          break;
        }
      }
      if (shouldReinject) break;
    }
    if (shouldReinject) debouncedInject();
  });

  observer.observe(document.body, { childList: true, subtree: true });
})();
