(() => {
	'use strict';

	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});

	function getRuntime() {
		return globalThis.browser?.runtime || globalThis.chrome?.runtime || null;
	}

	function makeRequestId() {
		return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
	}

	class BridgeClient {
		constructor() {
			this._pending = new Map();
			this._listeners = new Map();

			window.addEventListener('message', (event) => {
				if (event.source !== window) return;
				const data = event.data;
				if (!data || data.cc !== 'ClaudeCounter') return;

				if (data.type === 'cc:response') {
					const { requestId, ok, payload, error } = data;
					const pending = this._pending.get(requestId);
					if (!pending) return;
					this._pending.delete(requestId);
					clearTimeout(pending.timeoutId);
					if (ok) pending.resolve(payload);
					else pending.reject(new Error(error || 'Bridge request failed'));
					return;
				}

				// Events
				this._emit(data.type, data.payload);
			});
		}

		_emit(type, payload) {
			const listeners = this._listeners.get(type);
			if (!listeners) return;
			for (const fn of listeners) {
				try {
					fn(payload);
				} catch {
					// one bad listener must not break the others
				}
			}
		}

		on(type, fn) {
			if (!this._listeners.has(type)) this._listeners.set(type, new Set());
			this._listeners.get(type).add(fn);
			return () => this._listeners.get(type)?.delete(fn);
		}

		request(kind, payload, { timeoutMs = 10000 } = {}) {
			const requestId = makeRequestId();
			return new Promise((resolve, reject) => {
				const timeoutId = setTimeout(() => {
					this._pending.delete(requestId);
					reject(new Error(`Bridge request timed out (${kind})`));
				}, timeoutMs);

				this._pending.set(requestId, { resolve, reject, timeoutId });
				window.postMessage(
					{
						cc: 'ClaudeCounter',
						type: 'cc:request',
						requestId,
						kind,
						payload
					},
					'*'
				);
			});
		}

		async ping(timeoutMs = 400) {
			return this.request('ping', {}, { timeoutMs });
		}

		async requestOrganizations() {
			return this.request('organizations', {}, { timeoutMs: 15000 });
		}

		async requestUsage(orgId) {
			return this.request('usage', { orgId }, { timeoutMs: 15000 });
		}

		async requestConversation(orgId, conversationId) {
			return this.request('conversation', { orgId, conversationId }, { timeoutMs: 20000 });
		}

		async requestHash(text) {
			return this.request('hash', { text }, { timeoutMs: 5000 });
		}
	}

	let bridgeReadyPromise = null;

	async function pingBridge(attempts, timeoutMs) {
		for (let i = 0; i < attempts; i++) {
			try {
				await CC.bridge.ping(timeoutMs);
				return true;
			} catch {
				// not listening yet
			}
		}
		return false;
	}

	function appendBridgeScript(runtime) {
		return new Promise((resolve) => {
			document.getElementById(CC.DOM.BRIDGE_SCRIPT_ID)?.remove();
			const script = document.createElement('script');
			script.id = CC.DOM.BRIDGE_SCRIPT_ID;
			script.src = runtime.getURL('src/injected/bridge.js');
			script.onload = () => resolve(true);
			script.onerror = () => resolve(false);
			(document.head || document.documentElement).appendChild(script);
		});
	}

	/**
	 * Resolves true only once the bridge actually answers a ping (not merely when the <script> loaded).
	 * A failed attempt is not cached, so the next call tries again.
	 */
	function injectBridgeOnce() {
		if (bridgeReadyPromise) return bridgeReadyPromise;

		const runtime = getRuntime();
		if (!runtime) return Promise.resolve(false);

		bridgeReadyPromise = (async () => {
			// A bridge from an earlier injection may already be alive.
			if (document.getElementById(CC.DOM.BRIDGE_SCRIPT_ID) && (await pingBridge(1, 300))) return true;

			for (let attempt = 0; attempt < 3; attempt++) {
				const loaded = await appendBridgeScript(runtime);
				if (loaded && (await pingBridge(5, 400))) return true;
			}
			return false;
		})().then((ok) => {
			if (!ok) bridgeReadyPromise = null;
			return ok;
		});

		return bridgeReadyPromise;
	}

	CC.bridge = new BridgeClient();
	CC.injectBridgeOnce = injectBridgeOnce;
})();
