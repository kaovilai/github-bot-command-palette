const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const contentJsPath = path.resolve(__dirname, '..', 'content.js');
const contentJs = fs.readFileSync(contentJsPath, 'utf8');

const stylesCssPath = path.resolve(__dirname, '..', 'styles.css');
const stylesCss = fs.readFileSync(stylesCssPath, 'utf8');

const popupJsPath = path.resolve(__dirname, '..', 'popup.js');
const popupJs = fs.readFileSync(popupJsPath, 'utf8');

test('content script adds accessibility attributes for injected picker and popover UI', () => {
  assert.match(contentJs, /picker\.setAttribute\('role', 'dialog'\)/);
  assert.match(contentJs, /picker\.setAttribute\('aria-label', 'Select CI jobs to run'\)/);
  assert.match(contentJs, /searchInput\.setAttribute\('aria-label', 'Search CI jobs'\)/);
  assert.match(contentJs, /cb\.setAttribute\('aria-label', `\$\{job\.name\} \(\$\{job\.status \|\| 'unknown'\}`/);
  // Overridden jobs announce why they look green, so a screen reader user can
  // tell them apart from a genuine pass.
  assert.match(contentJs, /overridden by \$\{job\.overriddenBy\}/);
  assert.match(contentJs, /dot\.setAttribute\('aria-hidden', 'true'\)/);
  assert.match(contentJs, /popover\.setAttribute\('role', 'dialog'\)/);
  assert.match(contentJs, /popover\.setAttribute\('aria-label', command\.label \|\| command\.command \|\| 'Command input'\)/);
  assert.match(contentJs, /input\.setAttribute\('aria-label', command\.inputPlaceholder \|\| 'Enter value'\)/);
  assert.match(contentJs, /cancelBtn\.setAttribute\('aria-label', 'Cancel'\)/);
});

test('content script makes toast announcements available to assistive tech', () => {
  assert.match(contentJs, /toast\.setAttribute\('role', 'alert'\)/);
  assert.match(contentJs, /toast\.setAttribute\('aria-live', 'polite'\)/);
  // aria-atomic ensures the full toast message is announced at once (not word-by-word)
  assert.match(contentJs, /toast\.setAttribute\('aria-atomic', 'true'\)/);
});

test('success/warning toasts use role=status to avoid interrupting screen reader', () => {
  // role="alert" implies aria-live="assertive" and interrupts the current screen reader task.
  // role="status" implies aria-live="polite" and waits for the current task to finish.
  // Only error toasts should interrupt; success/warning toasts should use role="status".
  assert.match(contentJs, /toast\.setAttribute\('role', 'status'\)/);
});

test('job picker count span has aria-live for screen reader announcements', () => {
  assert.match(contentJs, /countSpan\.setAttribute\('aria-live', 'polite'\)/);
  assert.match(contentJs, /countSpan\.setAttribute\('aria-atomic', 'true'\)/);
});

test('job picker list has role=list and items have role=listitem', () => {
  assert.match(contentJs, /list\.setAttribute\('role', 'list'\)/);
  assert.match(contentJs, /item\.setAttribute\('role', 'listitem'\)/);
});

test('content.js normalizes the /override context via CM.getOverrideContext', () => {
  // Both the inline Override button and the Override job picker must map the
  // scraped Checks-UI label to the Prow status context before building the
  // /override command.
  assert.match(contentJs, /CM\.getOverrideContext/);
  // The inline Override button builds its command from the normalized context.
  assert.match(contentJs, /overrideContext = CM\.getOverrideContext\(checkName\)/);
});

test('popup.js uses CM.escapeHtml for HTML escaping', () => {
  assert.match(popupJs, /CM\.escapeHtml/);
});

test('popup.js uses esc() when inserting profile names into innerHTML', () => {
  assert.match(popupJs, /\$\{esc\(p\.name\)\}/);
});

test('popup.js uses esc() when inserting command text into innerHTML', () => {
  assert.match(popupJs, /\$\{esc\(c\.command\)\}/);
});

test('input popover has a keyboard focus trap', () => {
  assert.match(contentJs, /popover\.addEventListener\('keydown'.*Tab/s);
});

test('job picker has a keyboard focus trap', () => {
  assert.match(contentJs, /addFocusTrap\(picker, searchInput\)/);
});

test('payload picker dialog is accessible and focus-trapped', () => {
  assert.match(contentJs, /ghbcp-payload-picker/);
  assert.match(contentJs, /picker\.setAttribute\('aria-label', command\.label \|\| command\.command\)/);
  // Fields are named by their visible <label for=...>, so only controls whose
  // visible text would not carry the full name keep an aria-label.
  assert.match(contentJs, /label\.setAttribute\('for', id\)/);
  assert.match(contentJs, /setAttribute\('aria-label', 'Release version'\)/);
  assert.match(contentJs, /setAttribute\('aria-label', 'Payload suite'\)/);
  assert.match(contentJs, /setAttribute\('aria-label', 'Payload type'\)/);
  assert.match(contentJs, /submitBtn\.setAttribute\('aria-label', 'Post payload command'\)/);
  assert.match(contentJs, /addFocusTrap\(picker, firstField\)/);
});

test('settings page edit buttons have aria-label', () => {
  const settingsJs = fs.readFileSync(path.resolve(__dirname, '..', 'settings.js'), 'utf8');
  assert.match(settingsJs, /aria-label="Edit profile \$\{esc\(p\.name\)\}"/);
  assert.match(settingsJs, /aria-label="Edit command \$\{esc\(c\.label\)\}"/);
});

test('command bars have role=toolbar and aria-label', () => {
  // injectGlobalCommandBar and injectReviewDialogBar set role="toolbar"
  const toolbarRoleCount = (contentJs.match(/bar\.setAttribute\('role', 'toolbar'\)/g) || []).length;
  assert.ok(toolbarRoleCount >= 2, `Expected at least 2 bar role=toolbar, got ${toolbarRoleCount}`);
  const toolbarLabelCount = (contentJs.match(/bar\.setAttribute\('aria-label', 'Bot Commands'\)/g) || []).length;
  assert.ok(toolbarLabelCount >= 2, `Expected at least 2 bar aria-label, got ${toolbarLabelCount}`);
});

test('review toolbar has role=toolbar and aria-label', () => {
  assert.match(contentJs, /toolbar\.setAttribute\('role', 'toolbar'\)/);
  assert.match(contentJs, /toolbar\.setAttribute\('aria-label', 'Bot Commands'\)/);
});

test('scrapeCheckNames uses data-conclusion selectors for failed status in modern UI', () => {
  // Ensures the job picker reports accurate status even when GitHub uses
  // data-conclusion attributes instead of icon classes.
  assert.match(contentJs, /\[data-conclusion="failure"\]/);
  assert.match(contentJs, /\[data-conclusion="timed_out"\]/);
  assert.match(contentJs, /\[data-conclusion="action_required"\]/);
  assert.match(contentJs, /\[data-conclusion="pending"\]/);
  // cancelled and stale must be treated as pending (amber), not passed (green)
  assert.match(contentJs, /\[data-conclusion="cancelled"\]/);
  assert.match(contentJs, /\[data-conclusion="stale"\]/);
});

test('shared selector constants are defined for checks section and legacy rows', () => {
  assert.match(contentJs, /const CHECKS_SECTION_SELECTOR/);
  assert.match(contentJs, /const LEGACY_CHECK_ROW_SELECTOR/);
});

test('getCheckStatus helper is defined and used by both scrapeCheckNames and injectCheckButtons', () => {
  assert.match(contentJs, /function getCheckStatus\(element\)/);
  // scrapeCheckNames uses it
  assert.match(contentJs, /status: getCheckStatus\(item\)/);
  assert.match(contentJs, /status: getCheckStatus\(row\)/);
  // injectCheckButtons uses it
  assert.match(contentJs, /const status = getCheckStatus\(row\)/);
});

test('addFocusTrap includes all standard focusable elements', () => {
  // Should include a[href], select, textarea, and [tabindex] — not just input and button.
  assert.match(contentJs, /a\[href\].*button:not\(\[disabled\]\).*input:not\(\[disabled\]\).*select:not\(\[disabled\]\).*textarea:not\(\[disabled\]\).*\[tabindex\]:not\(\[tabindex="-1"\]\)/);
});

test('injectReviewToolbar receives and checks extraCommands for review commands', () => {
  // extraCommands (repo overrides) should also appear in the review toolbar
  // if they match /lgtm or /approve.
  assert.match(contentJs, /function injectReviewToolbar\(profiles, extraCommands\)/);
  assert.match(contentJs, /for.*const cmd of.*extraCommands.*\|\|.*\[\]\)/s);
});

test('injectReviewToolbar guards against null parentElement before DOM insertion', () => {
  // reviewForm.parentElement could theoretically be null for a detached DOM node;
  // the null guard prevents an uncaught TypeError that would silence the injection.
  assert.match(contentJs, /if \(reviewForm\.parentElement\)/);
});

test('injectReviewDialogBar guards against a null anchor parentElement before DOM insertion', () => {
  // The anchor (fieldset or textarea, climbed out of any flex-row wrapper) must
  // have a parent before insertBefore is called on it.
  assert.match(contentJs, /if \(anchor\.parentElement\)/);
});

test('injectCheckButtons respects showOnlyFailedTests setting', () => {
  // When showOnlyFailedTests is true, failed AND pending checks get buttons
  // (a re-triggered/still-running check stays overridable) but passed ones
  // don't. When false, all checks get buttons.
  // The gate must read config.globalSettings.showOnlyFailedTests, not be hardcoded.
  assert.match(contentJs, /config\.globalSettings\.showOnlyFailedTests && status === 'passed'/);
});

test('injectCheckButtons never offers Test/Override on tide\'s own status context', () => {
  // kubernetes-sigs/prow's tide/status.go recomputes and overwrites the
  // "tide" context on every StatusUpdatePeriod tick from the PR's real
  // state, regardless of any manual /override — so overriding it is a
  // self-reverting no-op, and /test doesn't apply since tide isn't a
  // ProwJob. Must skip before any button gets built for the row.
  assert.match(contentJs, /if \(checkName\.toLowerCase\(\) === 'tide'\) continue;/);
});

test('job picker dialog has aria-modal="true"', () => {
  assert.match(contentJs, /picker\.setAttribute\('aria-modal', 'true'\)/);
});

test('input popover dialog has aria-modal="true"', () => {
  assert.match(contentJs, /popover\.setAttribute\('aria-modal', 'true'\)/);
});

test('job picker close button has aria-label', () => {
  assert.match(contentJs, /closeBtn\.setAttribute\('aria-label', 'Close job picker'\)/);
});

test('job picker submit button has aria-label describing the action', () => {
  assert.match(contentJs, /submitBtn\.setAttribute\('aria-label', \(command\.label \|\| 'Run'\) \+ ' selected jobs'\)/);
});

test('job picker close button has type="button" to prevent accidental form submission', () => {
  // Without type="button", the default type is "submit" which can accidentally
  // submit any enclosing <form> element when clicked.
  assert.match(contentJs, /closeBtn\.type = 'button'/);
});

test('job picker chain toggle only renders for joinMode choose and explains itself', () => {
  // The Chain picks checkbox (parallel vs sequential /cherry-pick chain) must
  // be gated on joinMode 'choose' so other pickers (/test, /jira backport,
  // velero /backport) are unaffected. The checkbox is wrapped in its <label>
  // (implicit labeling for screen readers) and the label carries a title
  // tooltip explaining both modes.
  // Anchored to the chain-label block: a bare joinMode match would also pass
  // against the Reorder button's guard, so removing this one would go unnoticed.
  assert.match(contentJs, /if \(command\.joinMode === 'choose'\) \{\s*const chainLabel = document\.createElement\('label'\);/);
  assert.match(contentJs, /chainLabel\.className = 'ghbcp-job-picker-chain'/);
  assert.match(contentJs, /chainLabel\.appendChild\(chainCb\)/);
  assert.match(contentJs, /chainLabel\.title =/);
});

test('job picker chain reorder exposes grabbers, labeled arrow buttons, and an ordered list', () => {
  // Sequential mode offers a Reorder editor: draggable rows with a visual
  // grabber (aria-hidden — the drag itself is pointer-only) plus ↑/↓ buttons
  // carrying per-row aria-labels, which are the keyboard and touch path.
  assert.match(contentJs, /orderList\.setAttribute\('role', 'list'\)/);
  assert.match(contentJs, /orderList\.setAttribute\('aria-label', 'Cherry-pick chain order'\)/);
  assert.match(contentJs, /grab\.setAttribute\('aria-hidden', 'true'\)/);
  assert.match(contentJs, /row\.draggable = true/);
  assert.match(contentJs, /up\.setAttribute\('aria-label', `Move \$\{name\} up`\)/);
  assert.match(contentJs, /down\.setAttribute\('aria-label', `Move \$\{name\} down`\)/);
  // The panel and Reorder button stay hidden until their mode/state allows
  // them — explicit rules keep the [hidden] attribute effective.
  assert.match(stylesCss, /\.ghbcp-job-picker-order\[hidden\][\s\S]*\.ghbcp-job-picker-reorder\[hidden\]\s*\{\s*display: none/);
});

test('command groups have role=group and aria-labelledby for screen reader navigation', () => {
  assert.match(contentJs, /group\.setAttribute\('role', 'group'\)/);
  assert.match(contentJs, /group\.setAttribute\('aria-labelledby', groupLabelId\)/);
  assert.match(contentJs, /groupLabel\.id = groupLabelId/);
});

test('settings command editor saves jobSource and joinMode fields', () => {
  const settingsJs = fs.readFileSync(path.resolve(__dirname, '..', 'settings.js'), 'utf8');
  // Both fields must be read from the form and saved in the command object
  assert.match(settingsJs, /jobSource:\s*document\.getElementById\('cmd-jobsource'\)\.value/);
  assert.match(settingsJs, /joinMode:\s*document\.getElementById\('cmd-joinmode'\)\.value/);
});

test('settings command editor loads jobSource and joinMode into form fields', () => {
  const settingsJs = fs.readFileSync(path.resolve(__dirname, '..', 'settings.js'), 'utf8');
  assert.match(settingsJs, /getElementById\('cmd-jobsource'\)\.value\s*=\s*cmd\.jobSource/);
  assert.match(settingsJs, /getElementById\('cmd-joinmode'\)\.value\s*=\s*cmd\.joinMode/);
});

test('getCheckStatus maps cancelled and stale conclusions to pending (not passed)', () => {
  // cancelled = job manually stopped and may need re-run
  // stale = deadline exceeded without a result
  // Both are NOT clean pass states and should show as amber in the job picker.
  assert.match(contentJs, /\[data-conclusion="cancelled"\]/);
  assert.match(contentJs, /\[data-conclusion="stale"\]/);
  // Both must appear in the pending selector (same querySelector call as [data-conclusion="pending"])
  assert.match(contentJs, /\[data-conclusion="pending"\].*\[data-conclusion="cancelled"\].*\[data-conclusion="stale"\]|isPending.*cancelled.*stale/s);
});

test('overridden checks stay actionable despite showOnlyFailedTests', () => {
  // Prow's override plugin marks the context green, so the default
  // failed/pending-only filter would hide exactly the row a user wants to
  // retrigger once base carries the known CI fix.
  assert.match(contentJs, /showOnlyFailedTests && status === 'passed' && !overriddenBy/);
  assert.match(contentJs, /const overriddenBy = getCheckOverriddenBy\(row\)/);
  // Detection falls back across textContent, the link title and aria-label —
  // any one of them may be the only place a UI revision renders the marker.
  assert.match(contentJs, /parseOverrideDescription\(element\.getAttribute\('aria-label'\)\)/);
  // The inline button says Retest on such a row, and no second Override
  // button is offered (the context is already overridden).
  assert.match(contentJs, /label: overriddenBy \? 'Retest' : 'Test'/);
  assert.match(contentJs, /if \(!overriddenBy\) \{/);
});

test('job picker highlights and badges previously overridden jobs', () => {
  assert.match(contentJs, /ghbcp-job-picker-item-overridden/);
  assert.match(contentJs, /ghbcp-job-badge-overridden/);
  assert.match(contentJs, /sortRank = job => \(job\.overriddenBy \? 1\.5 : order\[job\.status\]\)/);
  assert.match(stylesCss, /\.ghbcp-job-picker-item-overridden/);
  assert.match(stylesCss, /\.ghbcp-job-badge-overridden/);
});

test('inline check controls repaint on in-place override/status changes', () => {
  // The checks-section observer must watch the same inputs detection reads
  // (characterData + title/aria-label), and repaint only the rows — a full
  // inject() would rebuild the command bar and close an open job picker.
  assert.match(contentJs, /function observeCheckRowStates\(target\)/);
  assert.match(contentJs, /characterData: true/);
  assert.match(contentJs, /attributeFilter: \['class', 'data-conclusion', 'title', 'aria-label'\]/);
  assert.match(contentJs, /debouncedCheckButtonsRefresh/);
  assert.match(contentJs, /row\.dataset\.ghbcpOverridden = overriddenBy \|\| ''/);
  assert.doesNotMatch(contentJs, /debouncedCheckButtonsRefresh[\s\S]{0,400}debouncedInject\(\)/);
});

test('SPA navigation event listeners are registered for GitHub turbo, pjax, popstate and hashchange', () => {
  // GitHub uses Turbo (formerly Turbolinks) and pjax for SPA navigation.
  // Without these listeners the extension fails to re-inject after page transitions.
  assert.match(contentJs, /document\.addEventListener\('turbo:load'/);
  assert.match(contentJs, /document\.addEventListener\('pjax:end'/);
  assert.match(contentJs, /window\.addEventListener\('popstate'/);
  assert.match(contentJs, /window\.addEventListener\('hashchange'/);
});

test('handleShortcut suppresses keyboard shortcuts when a GHBCP overlay is open', () => {
  // Prevents accidental slash-command posting while the user interacts with the
  // job-picker dialog, input popover, or text modal that the extension itself
  // rendered. The overlay check is centralized in GHBCP_OVERLAY_SELECTOR (see
  // content-helpers.test.js for its coverage) and consumed via
  // shouldHandleShortcutKey().
  assert.match(contentJs, /if \(!shouldHandleShortcutKey\(e, !!document\.querySelector\(GHBCP_OVERLAY_SELECTOR\)\)\) return;/);
});

test('bar header is omitted entirely when it has no controls (no title-only row)', () => {
  // The visible "Bot Commands" title was removed — the toolbar's own
  // aria-label already names it — so the header only renders when it has
  // the refresh button and/or config link, and callers skip a null header.
  assert.doesNotMatch(contentJs, /ghbcp-bar-title/);
  assert.match(contentJs, /if \(!headerRight\.firstChild\) return null;/);
  const guardedAppends = (contentJs.match(/if \(barHeader\) bar\.appendChild\(barHeader\);/g) || []).length;
  assert.ok(guardedAppends >= 2, `Expected both bar injectors to guard the header append, got ${guardedAppends}`);
});

test('bar header refresh button has aria-label describing cache age', () => {
  // The refresh button (↻) is an icon-only button; it must have an aria-label
  // so screen reader users know what it does and how stale the cached data is.
  assert.match(contentJs, /refreshBtn\.setAttribute\('aria-label', `Refresh plugin config \(cached \$\{ago\} min ago\)`\)/);
});

test('bar header config link has aria-label', () => {
  // The config gear (⚙) is an icon-only link; it must have an aria-label.
  assert.match(contentJs, /configLink\.setAttribute\('aria-label', 'Edit plugin config on GitHub'\)/);
});

test('bar header config link gear icon has aria-hidden', () => {
  // The gear character is decorative; the accessible name comes from aria-label.
  assert.match(contentJs, /configLink\.innerHTML.*aria-hidden="true".*&#9881;/s);
});

test('popup.js profile toggle checkboxes have aria-label', () => {
  // Icon-free checkboxes must have an aria-label so screen reader users know
  // which profile they are toggling.
  assert.match(popupJs, /aria-label="Enable \$\{esc\(p\.name\)\}"/);
});

test('popup and settings actions use the shared touch-friendly activation helper', () => {
  const settingsJs = fs.readFileSync(path.resolve(__dirname, '..', 'settings.js'), 'utf8');
  const configJs = fs.readFileSync(path.resolve(__dirname, '..', 'config-manager.js'), 'utf8');
  assert.match(configJs, /GHBCP\.addTapListener = function addTapListener/);
  assert.match(configJs, /el\.addEventListener\('pointerup', activatePointer\)/);
  assert.match(settingsJs, /const addTapListener = GHBCP\.addTapListener/);
  assert.doesNotMatch(settingsJs, /addEventListener\('click'/);
  assert.match(popupJs, /const addTapListener = GHBCP\.addTapListener/);
  assert.doesNotMatch(popupJs, /addEventListener\('click'/);
});

test('global settings save immediately on input as well as change', () => {
  const settingsJs = fs.readFileSync(path.resolve(__dirname, '..', 'settings.js'), 'utf8');
  assert.match(settingsJs, /field\.addEventListener\('input', readAndSave\)/);
  assert.match(settingsJs, /field\.addEventListener\('change', readAndSave\)/);
});

test('extension pages declare mobile viewport and touch-sized actions', () => {
  const popupHtml = fs.readFileSync(path.resolve(__dirname, '..', 'popup.html'), 'utf8');
  const settingsHtml = fs.readFileSync(path.resolve(__dirname, '..', 'settings.html'), 'utf8');
  assert.match(popupHtml, /name="viewport"/);
  assert.match(popupHtml, /min-height: 44px/);
  assert.match(settingsHtml, /\.btn[\s\S]*min-height: 44px/);
});

test('popup.js plugin config link has aria-label', () => {
  // The "Edit" link in the plugin status line must have an accessible name so
  // screen reader users are not presented with a bare "Edit" link without context.
  assert.match(popupJs, /aria-label="Edit plugin config on GitHub"/);
});

test('popup.html robot icon has aria-hidden so screen readers skip it', () => {
  // The robot emoji (🤖) in the popup header is decorative; screen readers
  // should skip it to avoid announcing "robot face" before the heading.
  const popupHtml = fs.readFileSync(path.resolve(__dirname, '..', 'popup.html'), 'utf8');
  assert.match(popupHtml, /aria-hidden="true">&#129302;</);
});

test('settings.html preset selector has aria-label for screen readers', () => {
  // The "Add from Preset..." <select> has no associated <label> element;
  // aria-label gives screen reader users the context they need.
  const settingsHtml = fs.readFileSync(path.resolve(__dirname, '..', 'settings.html'), 'utf8');
  assert.match(settingsHtml, /id="preset-select"[^>]*aria-label=|aria-label=[^>]*id="preset-select"/);
});

test('settings.html modal dialogs have role=dialog, aria-modal, and aria-labelledby', () => {
  // Without role="dialog" and aria-modal="true", screen readers do not treat
  // these overlays as modal dialogs and may allow the user to interact with
  // content behind them.  aria-labelledby gives each dialog an accessible name.
  const settingsHtml = fs.readFileSync(path.resolve(__dirname, '..', 'settings.html'), 'utf8');
  assert.match(settingsHtml, /id="source-modal-title".*role="dialog"|role="dialog"[^>]*aria-labelledby="source-modal-title"/s);
  assert.match(settingsHtml, /id="modal-title".*role="dialog"|role="dialog"[^>]*aria-labelledby="modal-title"/s);
  assert.match(settingsHtml, /id="cmd-modal-title".*role="dialog"|role="dialog"[^>]*aria-labelledby="cmd-modal-title"/s);
  // Each dialog must also have aria-modal="true"
  assert.ok(
    (settingsHtml.match(/role="dialog"[^>]*aria-modal="true"|aria-modal="true"[^>]*role="dialog"/g) || []).length >= 3,
    'Expected at least 3 modal dialogs with aria-modal="true"'
  );
});

test('createButton tooltip/aria-label falls back to command then label when description is empty', () => {
  // When a user saves a command without a description, the button title and
  // aria-label must not be empty.  The fallback chain ensures the tooltip is
  // always meaningful: description → command text → label → ''.
  assert.match(contentJs, /command\.description \|\| command\.command \|\| command\.label/);
});

test('settings command editor defaults description to command text when left empty', () => {
  // If the description field is blank on save, fall back to the command string
  // so the button tooltip/aria-label is never empty for user-created commands.
  const settingsJs = fs.readFileSync(path.resolve(__dirname, '..', 'settings.js'), 'utf8');
  assert.match(settingsJs,
    /getElementById\('cmd-description'\)\.value\.trim\(\) \|\| document\.getElementById\('cmd-command'\)\.value\.trim\(\)/);
});

test('text modal returns focus to the element that opened it on close', () => {
  // openTextModal() steals focus to its close button; closing (Escape, X, or
  // backdrop) must hand it back to the invoking element — otherwise keyboard
  // users lose their place on the page. Same guard shape as
  // createDialogCloser(): only when focus never left the modal/body.
  assert.match(contentJs, /function openTextModal\(title\) \{\s*\n\s*const opener = document\.activeElement;/);
  assert.match(contentJs, /if \(opener && opener\.isConnected &&\s*\n\s*\(!active \|\| active === document\.body \|\| overlay\.contains\(active\)\)\) \{\s*\n\s*opener\.focus\(\);/);
});

test('job picker sorts a fresh filtered array, never the shared jobs array', () => {
  // renderJobs()'s `filtered` is always built by .filter()/jobs.slice(), so
  // the in-place .sort() can never scramble the shared `jobs` array the
  // live-status observer and the submit handler's jobsByName map were built
  // against.
  assert.match(contentJs, /let filtered = searchFilter/);
  assert.match(contentJs, /: jobs\.slice\(\);/);
  assert.match(contentJs, /const sorted = filtered\.sort\(/);
  assert.doesNotMatch(contentJs, /const sorted = jobs\.sort\(/);
});

test('pending-combo toasts outlive the combo window they describe', () => {
  // The pending toast says "Sending X in 2s… click another to combo it in" —
  // at the default 2.5s it disappears almost as the window closes. It must
  // use a longer duration than the other toast types.
  assert.match(contentJs, /const duration = type === 'pending' \? 4000 : 2500;/);
  assert.match(contentJs, /\}, duration\);/);
});

test('cached-plugin ages are clamped at zero in both the bar header and the popup', () => {
  // Clock skew between the machine that wrote the cache and this one would
  // otherwise render "cached -3 min ago".
  assert.match(contentJs, /Math\.max\(0, Math\.round\(\(Date\.now\(\) - pluginData\.cachedAt\) \/ 60000\)\)/);
  const popupJs = fs.readFileSync(path.resolve(__dirname, '..', 'popup.js'), 'utf8');
  assert.match(popupJs, /Math\.max\(0, Math\.round\(\(Date\.now\(\) - pluginResp\.cachedAt\) \/ 60000\)\)/);
});
