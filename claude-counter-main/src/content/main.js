(() => {
	'use strict';

	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});
	if (CC.__started) return;
	CC.__started = true;

	// Backoff for loads that fail (network hiccup, rate limit, slow startup). The last delay repeats.
	const RETRY_DELAYS_MS = [500, 1000, 2000, 4000, 8000, 15000, 30000];
	const CONVERSATION_MAX_ATTEMPTS = 10;
	const USAGE_STALE_MS = 5 * 60 * 1000;
	const ONE_HOUR_MS = 60 * 60 * 1000;
	const ORG_ID_IN_URL_RE = /\/api\/organizations\/([0-9a-f-]{36})\//i;

	function sleep(ms) {
		return new Promise((resolve) => setTimeout(resolve, ms));
	}

	function getConversationId() {
		const match = window.location.pathname.match(/\/chat\/([^/?]+)/);
		return match ? match[1] : null;
	}

	function getOrgIdFromCookie() {
		try {
			return document.cookie
				.split('; ')
				.find((row) => row.startsWith('lastActiveOrg='))
				?.split('=')[1] || null;
		} catch {
			return null;
		}
	}

	// Requests the page made before our hooks were installed are still in the resource timing buffer.
	function readOrgIdFromPerformance() {
		try {
			const entries = performance.getEntriesByType('resource');
			for (let i = entries.length - 1; i >= 0; i--) {
				const match = entries[i].name.match(ORG_ID_IN_URL_RE);
				if (match) return match[1];
			}
		} catch {
			// ignore
		}
		return null;
	}

	function pickOrgId(raw) {
		const list = Array.isArray(raw) ? raw : Array.isArray(raw?.organizations) ? raw.organizations : [];
		const withChat = list.find((o) => o?.uuid && Array.isArray(o.capabilities) && o.capabilities.includes('chat'));
		return (withChat || list.find((o) => o?.uuid))?.uuid || null;
	}

	/**
	 * Wait for an element to appear in the DOM using MutationObserver.
	 * More efficient than polling - reacts immediately when element appears.
	 * @param {string} selector - CSS selector
	 * @param {number} [timeoutMs] - Optional timeout in ms. Returns null if timeout expires.
	 */
	function waitForElement(selector, timeoutMs) {
		return new Promise((resolve) => {
			const existing = document.querySelector(selector);
			if (existing) {
				resolve(existing);
				return;
			}

			let timeoutId;
			const observer = new MutationObserver(() => {
				const el = document.querySelector(selector);
				if (el) {
					if (timeoutId) clearTimeout(timeoutId);
					observer.disconnect();
					resolve(el);
				}
			});

			observer.observe(document.body, { childList: true, subtree: true });

			if (timeoutMs) {
				timeoutId = setTimeout(() => {
					observer.disconnect();
					resolve(null);
				}, timeoutMs);
			}
		});
	}

	CC.waitForElement = waitForElement;

	function parseUsageFromUsageEndpoint(raw) {
		if (!raw || typeof raw !== 'object') return null;

		const normalizeWindow = (w, hours) => {
			if (!w || typeof w !== 'object') return null;
			if (typeof w.utilization !== 'number' || !Number.isFinite(w.utilization)) return null;
			const utilization = Math.max(0, Math.min(100, w.utilization));
			const resets_at = typeof w.resets_at === 'string' ? w.resets_at : null;
			return { utilization, resets_at, window_hours: hours };
		};

		const fiveHour = normalizeWindow(raw.five_hour, 5);
		const sevenDay = normalizeWindow(raw.seven_day, 24 * 7);

		if (!fiveHour && !sevenDay) return null;
		return { five_hour: fiveHour, seven_day: sevenDay };
	}

	function parseUsageFromMessageLimit(raw) {
		if (!raw?.windows || typeof raw.windows !== 'object') return null;

		const normalizeWindow = (w, hours) => {
			if (!w || typeof w !== 'object') return null;
			if (typeof w.utilization !== 'number' || !Number.isFinite(w.utilization)) return null;
			const utilization = Math.max(0, Math.min(100, w.utilization * 100));
			const resets_at = typeof w.resets_at === 'number' && Number.isFinite(w.resets_at)
				? new Date(w.resets_at * 1000).toISOString()
				: null;
			return { utilization, resets_at, window_hours: hours };
		};

		const fiveHour = normalizeWindow(raw.windows['5h'], 5);
		const sevenDay = normalizeWindow(raw.windows['7d'], 24 * 7);

		if (!fiveHour && !sevenDay) return null;
		return { five_hour: fiveHour, seven_day: sevenDay };
	}

	/**
	 * Wraps a single attempt in a retry loop with backoff.
	 * - attempt() returns true when done.
	 * - Calling run() again (or run.cancel()) supersedes any loop already running.
	 * - Loops stop while the tab is hidden; recover() restarts them when it becomes visible.
	 */
	function makeRetry(attempt, maxAttempts = Infinity) {
		let token = 0;
		const run = async () => {
			const mine = ++token;
			for (let i = 0; i < maxAttempts; i++) {
				if (mine !== token || document.hidden) return;
				let ok = false;
				try {
					ok = await attempt();
				} catch {
					ok = false;
				}
				if (ok || mine !== token) return;
				await sleep(RETRY_DELAYS_MS[Math.min(i, RETRY_DELAYS_MS.length - 1)]);
			}
		};
		run.cancel = () => {
			token++;
		};
		return run;
	}

	let currentConversationId = null;
	let currentOrgId = null;
	let lastHandledPath = null;

	let lastConversationPayloadMs = 0;
	let generationEndTimer = null;
	let metricsLoadedFor = null; // conversation id whose metrics are currently shown
	let metricsSeq = 0; // guards against out-of-order async results

	let usageState = null; // last snapshot
	let usageResetMs = { five_hour: null, seven_day: null }; // cached parsed timestamps
	let lastUsageSseMs = 0;
	let usageInFlight = null;
	let lastUsageUpdateMs = 0;
	let orgLookupInFlight = null;
	const rolloverHandledForResetMs = { five_hour: null, seven_day: null };

	const ui = new CC.ui.CounterUI({
		onUsageRefresh: async () => {
			await refreshUsage();
		}
	});
	ui.initialize();

	function applyUsageUpdate(normalized, source) {
		if (!normalized) return;
		const now = Date.now();
		usageState = normalized;
		lastUsageUpdateMs = now;
		if (source === 'sse') lastUsageSseMs = now;
		// Cache parsed timestamps to avoid Date.parse() every tick
		usageResetMs.five_hour = normalized.five_hour?.resets_at ? Date.parse(normalized.five_hour.resets_at) : null;
		usageResetMs.seven_day = normalized.seven_day?.resets_at ? Date.parse(normalized.seven_day.resets_at) : null;
		ui.setUsage(normalized);
	}

	function updateOrgIdIfNeeded(newOrgId) {
		if (newOrgId && typeof newOrgId === 'string' && newOrgId !== currentOrgId) {
			currentOrgId = newOrgId;
		}
	}

	/** Makes a bridge request, (re)injecting the bridge first if it isn't answering. */
	async function bridgeRequest(fn) {
		const ready = await CC.injectBridgeOnce();
		if (!ready) throw new Error('Bridge unavailable');
		return fn();
	}

	/** Org id from: known value > cookie > earlier page requests > the organizations API. */
	async function resolveOrgId() {
		if (currentOrgId) return currentOrgId;

		updateOrgIdIfNeeded(getOrgIdFromCookie() || readOrgIdFromPerformance());
		if (currentOrgId) return currentOrgId;

		if (!orgLookupInFlight) {
			orgLookupInFlight = bridgeRequest(() => CC.bridge.requestOrganizations())
				.then(pickOrgId)
				.catch(() => null)
				.finally(() => {
					orgLookupInFlight = null;
				});
		}
		updateOrgIdIfNeeded(await orgLookupInFlight);
		return currentOrgId;
	}

	// ---- Usage (session / weekly) ----

	async function doRefreshUsage() {
		const orgId = await resolveOrgId();
		if (!orgId) return false;

		const raw = await bridgeRequest(() => CC.bridge.requestUsage(orgId));
		// The request itself succeeded. Plans without usage windows parse to null; that is not an error.
		applyUsageUpdate(parseUsageFromUsageEndpoint(raw), 'usage');
		return true;
	}

	/** Single attempt. Returns true if the usage endpoint answered successfully. */
	function refreshUsage() {
		if (usageInFlight) return usageInFlight;
		usageInFlight = doRefreshUsage()
			.catch(() => false)
			.finally(() => {
				usageInFlight = null;
			});
		return usageInFlight;
	}

	const ensureUsage = makeRetry(() => refreshUsage());

	// ---- Conversation (tokens + cache timer) ----

	async function handleConversationPayload({ orgId, conversationId, data }) {
		if (!conversationId || conversationId !== currentConversationId) return;
		updateOrgIdIfNeeded(orgId);
		if (!data || !Array.isArray(data.chat_messages)) return; // error body or unexpected shape

		lastConversationPayloadMs = Date.now();
		const seq = ++metricsSeq;
		const metrics = await CC.tokens.computeConversationMetrics(data);
		if (seq !== metricsSeq || conversationId !== currentConversationId) return; // superseded

		metricsLoadedFor = conversationId;
		ui.setConversationMetrics({ totalTokens: metrics.totalTokens, cachedUntil: metrics.cachedUntil });
	}

	const ensureConversation = makeRetry(async () => {
		const conversationId = currentConversationId;
		if (!conversationId || metricsLoadedFor === conversationId) return true;

		const orgId = await resolveOrgId();
		if (!orgId) return false;

		// The bridge emits cc:conversation (handled above) before it answers this request.
		await bridgeRequest(() => CC.bridge.requestConversation(orgId, conversationId));
		return metricsLoadedFor === conversationId;
	}, CONVERSATION_MAX_ATTEMPTS);

	function reloadConversation() {
		metricsLoadedFor = null;
		ensureConversation();
	}

	function handleGenerationStart() {
		if (!currentConversationId) return;
		ui.setPendingCache(true);
	}

	// After a reply finishes, claude.ai usually refetches the conversation itself. If it didn't,
	// the token count would stay stale until the next navigation, so fetch it ourselves.
	function handleGenerationEnd() {
		if (!currentConversationId) return;
		const endedAt = Date.now();
		clearTimeout(generationEndTimer);
		generationEndTimer = setTimeout(() => {
			if (lastConversationPayloadMs < endedAt) reloadConversation();
		}, 2500);
	}

	function handleMessageLimit(messageLimit) {
		const parsed = parseUsageFromMessageLimit(messageLimit);
		applyUsageUpdate(parsed, 'sse');
	}

	CC.bridge.on('cc:generation_start', handleGenerationStart);
	CC.bridge.on('cc:generation_end', handleGenerationEnd);
	CC.bridge.on('cc:conversation', handleConversationPayload);
	CC.bridge.on('cc:message_limit', handleMessageLimit);
	CC.bridge.on('cc:org', ({ orgId } = {}) => {
		// Passive discovery only fills a gap; it never overrides a known org.
		if (!currentOrgId && typeof orgId === 'string') currentOrgId = orgId;
	});

	// Start the bridge. Failures are retried automatically by the loops above.
	CC.injectBridgeOnce();

	// ---- Navigation ----

	function handleUrlChange() {
		lastHandledPath = window.location.pathname;
		currentConversationId = getConversationId();

		// Drop in-flight work for the previous chat and clear its numbers right away.
		metricsLoadedFor = null;
		metricsSeq++;
		ensureConversation.cancel();
		ui.setConversationMetrics();

		// Attach usage line and header independently - they have different anchor elements
		// and CHAT_MENU_TRIGGER doesn't exist on home/new pages
		waitForElement(CC.DOM.MODEL_SELECTOR_DROPDOWN, 60000).then((el) => {
			if (el) ui.attachUsageLine();
		});
		waitForElement(CC.DOM.CHAT_MENU_TRIGGER, 60000).then((el) => {
			if (el) ui.attachHeader();
		});

		// Best-effort orgId from cookie.
		updateOrgIdIfNeeded(getOrgIdFromCookie());

		// Usage is org-level and also needed on home/new-chat pages. Load it in parallel with the conversation.
		if (!usageState) ensureUsage();
		if (currentConversationId) ensureConversation();
	}

	function onPossibleUrlChange() {
		if (window.location.pathname !== lastHandledPath) handleUrlChange();
	}

	window.addEventListener('cc:urlchange', onPossibleUrlChange);
	window.addEventListener('popstate', onPossibleUrlChange);

	// Bring back anything that is missing (tab returns from background, network comes back, bfcache restore).
	function recover() {
		if (document.hidden) return;
		onPossibleUrlChange();
		if (!usageState) ensureUsage();
		else if (Date.now() - lastUsageUpdateMs > USAGE_STALE_MS) refreshUsage();
		if (currentConversationId && metricsLoadedFor !== currentConversationId) ensureConversation();
	}

	document.addEventListener('visibilitychange', recover);
	window.addEventListener('online', recover);
	window.addEventListener('pageshow', (e) => {
		if (e.persisted) recover();
	});

	// Refresh on branch navigation - watch for the branch indicator to change
	let branchObserver = null;
	document.addEventListener('click', (e) => {
		if (!currentConversationId) return;
		const btn = e.target.closest('button[aria-label="Previous"], button[aria-label="Next"]');
		if (!btn) return;

		// Find the branch indicator span (matches "X / Y" pattern) near the clicked button
		const container = btn.closest('.inline-flex');
		const spans = container?.querySelectorAll('span') || [];
		const indicator = Array.from(spans).find((s) => /^\d+\s*\/\s*\d+$/.test(s.textContent.trim()));
		if (!indicator) return;

		const originalText = indicator.textContent;

		// Clean up any existing observer
		if (branchObserver) branchObserver.disconnect();

		// Watch for the indicator text to change (with cleanup timeout)
		branchObserver = new MutationObserver(() => {
			if (indicator.textContent !== originalText) {
				branchObserver.disconnect();
				branchObserver = null;
				reloadConversation();
			}
		});

		branchObserver.observe(indicator, { childList: true, characterData: true, subtree: true });

		// Clean up if nothing changes after 60 seconds
		setTimeout(() => {
			if (branchObserver) {
				branchObserver.disconnect();
				branchObserver = null;
			}
		}, 60000);
	});

	// Initial attach + fetches
	handleUrlChange();

	function tick() {
		ui.tick();

		// Safety net: if the history hooks ever miss a navigation, catch it here.
		onPossibleUrlChange();

		// Refresh usage when a window ends (5h / 7d). SSE won't fire at rollover unless a message is sent.
		const now = Date.now();

		if (usageResetMs.five_hour && now >= usageResetMs.five_hour && rolloverHandledForResetMs.five_hour !== usageResetMs.five_hour) {
			rolloverHandledForResetMs.five_hour = usageResetMs.five_hour;
			ensureUsage();
		}
		if (usageResetMs.seven_day && now >= usageResetMs.seven_day && rolloverHandledForResetMs.seven_day !== usageResetMs.seven_day) {
			rolloverHandledForResetMs.seven_day = usageResetMs.seven_day;
			ensureUsage();
		}

		// Optional hourly safety refresh (only once we have data; initial loading has its own retry loop).
		const sseAge = now - lastUsageSseMs;
		const anyAge = now - lastUsageUpdateMs;
		if (usageState && !document.hidden && sseAge > ONE_HOUR_MS && anyAge > ONE_HOUR_MS) {
			refreshUsage();
		}
	}

	// Keep countdowns + markers updated.
	setInterval(tick, 1000);
})();
