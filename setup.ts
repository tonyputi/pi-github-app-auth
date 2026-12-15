/**
 * pi-github-app-auth setup — GitHub App manifest flow, run as a wizard inside
 * Pi (`/github-app-auth setup`) instead of a separate npm CLI.
 *
 * Flow:
 *   1. An HTTP server (loopback/ephemeral by default, private setup URL)
 *      serves an auto-submitting manifest form with a per-run callback state.
 *   2. The browser opens the form; you press Create.
 *   3. GitHub redirects back with a single-use manifest `code`, exchanged via
 *      POST /app-manifests/{code}/conversions for slug, client_id and PEM key.
 *   4. The install page opens; installations are polled until the App is
 *      installed (or you pick one of several).
 *   5. Credentials are saved to <agent-dir>/pi-github-app-auth.json (0600),
 *      following the platform convention of auth.json / mcp-auth.json.
 *
 * Secrets discipline: the PEM lives in memory only until it is written once to
 * the credential file — never logged, never emitted to the environment. Env
 * vars (PI_GITHUB_APP_*) remain supported as a per-repo override but the file
 * is the recommended default: pi's own security guidance is to keep
 * credentials out of the environment when possible.
 */

import { execFile } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createAppAuth } from "@octokit/auth-app";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { isIP } from "node:net";

const GITHUB_API = "https://api.github.com";
const REPO_URL = "https://github.com/tonyputi/pi-github-app-auth";
const CALLBACK_TIMEOUT_MS = 5 * 60 * 1000;
const INSTALL_POLL_MS = 5 * 1000;
const INSTALL_TIMEOUT_MS = 3 * 60 * 1000;

export interface GitHubAppConfig {
	/** GitHub App client id — used as the JWT `iss` claim. */
	clientId: string;
	/** GitHub App installation id for the token exchange. */
	installationId: string;
	/** PEM private key of the GitHub App (real or escaped newlines). */
	privateKey: string;
	/** Bot committer identity for attribution ("authored by the user, committed by the App").
	 *  Optional; discovered automatically via the GitHub API when missing. */
	committerName?: string;
	committerEmail?: string;
}

export type AppAuth = ReturnType<typeof createAppAuth>;

/** Where the App was loaded from (env override wins over the credential file). */
export type ConfigSource = "env" | "file";

export interface ConfigResolution {
	config?: GitHubAppConfig;
	source?: ConfigSource;
	error?: string;
}

interface ManifestInput {
	/** Where the auto-submitting form POSTs. */
	action: string;
	/** Manifest payload (no secrets). */
	manifest: Record<string, unknown>;
}

interface InstallationRef {
	id: number;
	login: string;
}

interface Conversion {
	slug: string;
	clientId: string;
	pem: string;
}

// ---------------------------------------------------------------------------
// Credential store — same discipline as pi's own auth.json: 0600 file inside
// the agent directory, 0700 directory, modes applied only on creation so
// administrator-managed modes and ACLs remain intact.
// ---------------------------------------------------------------------------

/** <agent-dir>/pi-github-app-auth.json (PI_CODING_AGENT_DIR overrides the agent dir). */
export function credentialsPath(): string {
	const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
	return join(agentDir, "pi-github-app-auth.json");
}

/** Tolerate PEM keys whose newlines were escaped as literal "\n". */
export function normalizePem(key: string): string {
	return key.includes("\\n") && !key.includes("\n") ? key.replace(/\\n/g, "\n") : key;
}

function looksLikePem(key: string): boolean {
	return key.includes("BEGIN") && key.includes("PRIVATE KEY");
}

/** Read the credential file. Missing file -> no config; invalid contents -> error. */
export function loadStoredCredentials(): ConfigResolution {
	let text: string;
	try {
		text = readFileSync(credentialsPath(), "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
		return { error: `could not read ${credentialsPath()} (${(err as Error).message})` };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { error: `${credentialsPath()} is not valid JSON` };
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { error: `${credentialsPath()} must contain a JSON object` };
	}
	const o = parsed as Record<string, unknown>;
	const clientId = typeof o.clientId === "string" ? o.clientId.trim() : "";
	const installationId = typeof o.installationId === "string" ? o.installationId.trim() : "";
	const privateKey = typeof o.privateKey === "string" ? normalizePem(o.privateKey.trim()) : "";
	if (!clientId || !installationId || !privateKey) {
		return { error: `${credentialsPath()} is missing clientId / installationId / privateKey` };
	}
	if (!looksLikePem(privateKey)) return { error: `privateKey in ${credentialsPath()} does not look like a PEM private key` };
	const committerName = typeof o.committerName === "string" && o.committerName.trim() ? o.committerName.trim() : undefined;
	const committerEmail = typeof o.committerEmail === "string" && o.committerEmail.trim() ? o.committerEmail.trim() : undefined;
	const committer = committerName && committerEmail ? { committerName, committerEmail } : {};
	return { config: { clientId, installationId, privateKey, ...committer } };
}

/** Write the credential file (0600) and return its path. */
export function saveStoredCredentials(config: GitHubAppConfig): string {
	const path = credentialsPath();
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	writeFileSync(path, JSON.stringify(config, null, "\t") + "\n", { mode: 0o600 });
	return path;
}

/**
 * Resolve the App config: env vars (per-repo override, e.g. direnv) win over
 * the credential file. Missing pieces are reported, partial env configs are
 * errors (they are explicit user intent, unlike an absent file).
 */
export function readConfig(): ConfigResolution {
	const clientId = process.env.PI_GITHUB_APP_CLIENT_ID?.trim();
	const installationId = process.env.PI_GITHUB_APP_INSTALLATION_ID?.trim();
	const rawKey = process.env.PI_GITHUB_APP_PRIVATE_KEY?.trim();

	const present = [clientId, installationId, rawKey].filter((v) => v);
	if (present.length === 0) {
		// No env config -> the credential file.
		const fromFile = loadStoredCredentials();
		return fromFile.config ? { ...fromFile, source: "file" as const } : fromFile;
	}
	if (present.length < 3) {
		const missing = [
			!clientId && "PI_GITHUB_APP_CLIENT_ID",
			!installationId && "PI_GITHUB_APP_INSTALLATION_ID",
			!rawKey && "PI_GITHUB_APP_PRIVATE_KEY",
		].filter(Boolean);
		return { error: `incomplete environment configuration — missing ${missing.join(", ")}` };
	}
	const privateKey = normalizePem(rawKey!);
	if (!looksLikePem(privateKey)) return { error: "PI_GITHUB_APP_PRIVATE_KEY does not look like a PEM private key" };
	return { config: { clientId: clientId!, installationId: installationId!, privateKey }, source: "env" };
}

// ---------------------------------------------------------------------------
// Pure manifest-flow helpers (also exercised by test.ts)
// ---------------------------------------------------------------------------

/** App auth instance (JWT `iss` = client id — accepted by GitHub, see index.ts). */
export function createAuth(clientId: string, privateKey: string): AppAuth {
	return createAppAuth({ appId: clientId, privateKey });
}

/** Return a code only for an exact callback with one matching state and one code. */
export function callbackCode(target: string | undefined, expectedState: string): string | null {
	const q = target?.indexOf("?") ?? -1;
	if (!target || q === -1 || target.slice(0, q) !== "/callback" || target.includes("#") || !expectedState) return null;
	try {
		decodeURIComponent(target); // URLSearchParams alone tolerates malformed percent escapes.
	} catch {
		return null;
	}
	const params = new URLSearchParams(target.slice(q + 1));
	if (params.getAll("state").length !== 1 || params.getAll("code").length !== 1) return null;
	const state = Buffer.from(params.get("state")!);
	const expected = Buffer.from(expectedState);
	if (state.length !== expected.length || !timingSafeEqual(state, expected)) return null;
	const code = params.get("code")!;
	return code && !/[\s\x00-\x1f\x7f]/u.test(code) ? code : null;
}

/** Suggested App name: hostname-based plus a random suffix for global uniqueness.
 *  GitHub caps App names at 34 chars — cap the hostname portion so the total
 *  ("pi-agent-" + host + "-" + 4 hex) never exceeds it. */
export function defaultAppName(): string {
	const host =
		hostname()
			.toLowerCase()
			.replace(/[^a-z0-9-]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 20) || "local";
	const suffix = Math.random().toString(16).slice(2, 6);
	return `pi-agent-${host}-${suffix}`;
}

function isLoopback(host: string): boolean {
	return host === "localhost" || host === "::1" || host === "[::1]" || (isIP(host) === 4 && host.startsWith("127."));
}

/** Validate setup networking before starting a listener; never echo raw environment values. */
export function readSetupConfig(env: NodeJS.ProcessEnv = process.env): { host: string; port: number; publicUrl?: string } {
	const host = env.PI_GITHUB_APP_SETUP_HOST?.trim() || "127.0.0.1";
	if (host !== "localhost" && !isIP(host)) {
		throw new Error("PI_GITHUB_APP_SETUP_HOST must be an IP address or localhost");
	}
	const rawPort = env.PI_GITHUB_APP_SETUP_PORT?.trim() || "0";
	const port = Number(rawPort);
	if (!/^\d+$/.test(rawPort) || !Number.isInteger(port) || port > 65535) {
		throw new Error("PI_GITHUB_APP_SETUP_PORT must be an integer from 0 (temporary port) to 65535");
	}
	const rawUrl = env.PI_GITHUB_APP_SETUP_PUBLIC_URL?.trim();
	let publicUrl: string | undefined;
	if (rawUrl) {
		let url: URL;
		try {
			url = new URL(rawUrl);
		} catch {
			throw new Error("PI_GITHUB_APP_SETUP_PUBLIC_URL must be an absolute HTTP(S) base URL");
		}
		if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
			url.pathname !== "/" || rawUrl.includes("?") || rawUrl.includes("#") || url.port === "0" ||
			url.hostname === "0.0.0.0" || url.hostname === "[::]") {
			throw new Error("PI_GITHUB_APP_SETUP_PUBLIC_URL must be an HTTP(S) origin without credentials, path, query, fragment, wildcard host, or port 0");
		}
		if (url.protocol === "http:" && !isLoopback(url.hostname)) {
			throw new Error("PI_GITHUB_APP_SETUP_PUBLIC_URL requires HTTPS for non-loopback hosts; use host-loopback port forwarding for HTTP");
		}
		publicUrl = url.origin;
	}
	if (!publicUrl && !isLoopback(host) && host !== "0.0.0.0" && host !== "::") {
		throw new Error("Set PI_GITHUB_APP_SETUP_PUBLIC_URL when binding a specific non-loopback address");
	}
	return { host, port, publicUrl };
}

/** Manifest creation endpoint + pre-filled payload for the agent's needs. */
export function manifestInput(port: number, opts: { org?: string; name?: string; baseUrl?: string } = {}): ManifestInput {
	const action = opts.org
		? `https://github.com/organizations/${encodeURIComponent(opts.org)}/settings/apps/new`
		: "https://github.com/settings/apps/new";
	const manifest: Record<string, unknown> = {
		url: REPO_URL,
		redirect_url: `${opts.baseUrl ?? `http://127.0.0.1:${port}`}/callback`,
		public: false,
		description: "Authenticates Pi agent bash commands to GitHub as an App installation.",
		default_permissions: {
			contents: "write",
			issues: "write",
			pull_requests: "write",
			workflows: "write",
			metadata: "read",
		},
		default_events: [],
	};
	if (opts.name) manifest.name = opts.name;
	return { action, manifest };
}

/** Auto-submitting form with state in the action query, as documented by GitHub. */
export function manifestFormHtml(action: string, manifest: Record<string, unknown>, state: string): string {
	const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
	const target = new URL(action);
	target.searchParams.set("state", state);
	return `<!doctype html><html><body><form id="f" method="post" action="${esc(target.href)}"><input type="hidden" name="manifest" value="${esc(JSON.stringify(manifest))}"></form><script>document.getElementById("f").submit()</script></body></html>`;
}

/** Best-effort browser open; `onFail` runs when no opener is available. */
export function openBrowser(target: string, onFail?: () => void): void {
	const [cmd, cmdArgs] =
		process.platform === "darwin"
			? ["open", [target]]
			: process.platform === "win32"
				? ["cmd", ["/c", "start", "", target]]
				: ["xdg-open", [target]];
	execFile(cmd, cmdArgs, (err) => {
		if (err) onFail?.();
	});
}

/** Local setup server: a private form URL and an independently correlated, single-use callback. */
export function createSetupServer(): {
	server: Server;
	setupPath: string;
	state: string;
	setFormHtml: (html: string) => void;
	waitForCode: () => Promise<string>;
} {
	const setupPath = `/setup/${randomBytes(32).toString("hex")}`;
	const state = randomBytes(32).toString("hex");
	let form = "<h1>Loading GitHub App form…</h1>";
	let settled = false;
	let resolveCode!: (code: string) => void;
	let rejectCode!: (err: Error) => void;
	const code = new Promise<string>((res, rej) => {
		resolveCode = res;
		rejectCode = rej;
	});
	// Swallow the "no listener" rejection path: waitForCode arms the timer.
	void code.catch(() => {});
	const fail = (err: Error): void => {
		if (!settled) {
			settled = true;
			rejectCode(err);
		}
	};
	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		res.setHeader("Cache-Control", "no-store");
		res.setHeader("Referrer-Policy", "no-referrer");
		if (req.method !== "GET") {
			res.writeHead(405, { Allow: "GET", "content-type": "text/plain" }).end("method not allowed");
			return;
		}
		const target = req.url ?? "/";
		if (target === setupPath && !settled) {
			res.writeHead(200, { "content-type": "text/html" }).end(form);
			return;
		}
		if (target.split("?", 1)[0] === "/callback") {
			const found = callbackCode(target, state);
			if (found && !settled) {
				settled = true;
				res.writeHead(200, { "content-type": "text/html" }).end("<h1>App created — back to Pi.</h1>");
				resolveCode(found);
				return;
			}
		}
		res.writeHead(404, { "content-type": "text/plain" }).end("not found");
	});
	server.on("error", fail);
	return {
		server,
		setupPath,
		state,
		setFormHtml: (html: string): void => {
			form = html;
		},
		waitForCode: (): Promise<string> => {
			const timer = setTimeout(
				() => fail(new Error("timed out waiting for the GitHub redirect (5 min) — re-run /github-app-auth setup")),
				CALLBACK_TIMEOUT_MS,
			);
			timer.unref();
			void code.then(() => clearTimeout(timer), () => clearTimeout(timer));
			return code;
		},
	};
}

/** Return the browser-facing origin, independently of the listener's network namespace. */
export function listenSetup(server: Server, config: ReturnType<typeof readSetupConfig>): Promise<string> {
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(config.port, config.host, () => {
			server.off("error", reject);
			const port = (server.address() as { port: number }).port;
			const host = isLoopback(config.host) ? config.host : "127.0.0.1";
			resolve(config.publicUrl ?? `http://${isIP(host) === 6 ? `[${host}]` : host}:${port}`);
		});
	});
}

export async function exchangeCode(code: string, apiBase: string = GITHUB_API): Promise<Conversion> {
	const res = await fetch(`${apiBase}/app-manifests/${encodeURIComponent(code)}/conversions`, {
		method: "POST",
		headers: { Accept: "application/vnd.github+json", "User-Agent": "pi-github-app-auth-setup" },
	});
	if (!res.ok) throw new Error("GitHub rejected the manifest code (expired or already used) — re-run the setup");
	const data = (await res.json()) as { id?: unknown; slug?: unknown; client_id?: unknown; pem?: unknown };
	if (typeof data.slug !== "string" || typeof data.client_id !== "string" || typeof data.pem !== "string") {
		throw new Error("unexpected GitHub response to the manifest conversion — re-run the setup");
	}
	return { slug: data.slug, clientId: data.client_id, pem: normalizePem(data.pem) };
}

/**
 * Committer identity for attribution ("authored by the user, committed by the
 * App bot"). Resolves the App slug via GET /app (JWT) and the bot user id
 * via the public GET /users/<slug>[bot] endpoint, then builds GitHub's bot
 * noreply address so commits link to the bot avatar. Returns null on any
 * failure — attribution simply stays off and commits behave as before.
 */
export async function resolveCommitterIdentity(
	auth: AppAuth,
	apiBase: string = GITHUB_API,
): Promise<{ name: string; email: string } | null> {
	try {
		const { token } = (await auth({ type: "app" })) as { token: string };
		const appRes = await fetch(`${apiBase}/app`, {
			headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "pi-github-app-auth-setup" },
		});
		if (!appRes.ok) return null;
		const slug = ((await appRes.json()) as { slug?: unknown }).slug;
		if (typeof slug !== "string" || !slug) return null;
		const userRes = await fetch(`${apiBase}/users/${encodeURIComponent(`${slug}[bot]`)}`, {
			headers: { Accept: "application/vnd.github+json", "User-Agent": "pi-github-app-auth-setup" },
		});
		if (!userRes.ok) return null;
		const id = ((await userRes.json()) as { id?: unknown }).id;
		if (typeof id !== "number") return null;
		return { name: `${slug}[bot]`, email: `${id}+${slug}[bot]@users.noreply.github.com` };
	} catch {
		return null;
	}
}

class InstallationPermanentError extends Error {}

export async function listInstallations(auth: AppAuth, apiBase: string = GITHUB_API, signal?: AbortSignal): Promise<InstallationRef[]> {
	let token: string;
	try {
		({ token } = (await auth({ type: "app" })) as { token: string });
	} catch {
		throw new InstallationPermanentError("GitHub App authentication failed — check the App credentials and re-run /github-app-auth setup");
	}
	if (signal?.aborted) throw new Error("installation discovery timed out");
	const res = await fetch(`${apiBase}/app/installations`, {
		signal,
		headers: {
			Authorization: `Bearer ${token}`,
			Accept: "application/vnd.github+json",
			"X-GitHub-Api-Version": "2022-11-28",
			"User-Agent": "pi-github-app-auth-setup",
		},
	});
	if (!res.ok) {
		if (res.status === 401) {
			throw new InstallationPermanentError("GitHub rejected App authentication — check the App credentials and re-run /github-app-auth setup");
		}
		if (res.status === 408 || (res.status >= 500 && res.status <= 599)) throw new Error("GitHub installation API request failed");
		throw new InstallationPermanentError("GitHub installation API request rejected — check access and rate limits, then re-run /github-app-auth setup");
	}
	let data: unknown;
	try {
		data = await res.json();
	} catch (err) {
		if (err instanceof SyntaxError) throw new InstallationPermanentError("unexpected GitHub installation API response — re-run /github-app-auth setup");
		throw err;
	}
	if (!Array.isArray(data)) throw new InstallationPermanentError("unexpected GitHub installation API response — re-run /github-app-auth setup");
	const found = data.flatMap((i) =>
		i && typeof i.id === "number" && typeof i.account?.login === "string" ? [{ id: i.id, login: i.account.login }] : [],
	);
	if (data.length && !found.length) throw new InstallationPermanentError("GitHub installation API returned no usable installations — re-run /github-app-auth setup");
	return found;
}

// ---------------------------------------------------------------------------
// The wizard, as run by /github-app-auth setup
// ---------------------------------------------------------------------------

/** Minimal UI surface the wizard needs (structurally pi's ctx.ui). */
export interface WizardUI {
	select(title: string, options: string[], opts?: { signal?: AbortSignal; timeout?: number }): Promise<string | undefined>;
	input(title: string, placeholder?: string, opts?: { signal?: AbortSignal; timeout?: number }): Promise<string | undefined>;
	confirm(title: string, message: string, opts?: { signal?: AbortSignal; timeout?: number }): Promise<boolean>;
	notify(message: string, type?: "info" | "warning" | "error"): void;
}

export interface WizardResult {
	/** Created App slug (also used in its install/URLs). */
	slug: string;
	/** Installation id that was detected/selected. */
	installationId: string;
	/** Path the credentials were saved to. */
	path: string;
}

function installationLabel(o: InstallationRef): string {
	return `${o.login} (id ${o.id})`;
}

/** Poll until exactly one installation exists, or let the user pick among several. */
export async function pickInstallation(ui: WizardUI, auth: AppAuth): Promise<string> {
	const deadline = performance.now() + INSTALL_TIMEOUT_MS;
	let failed = false;
	for (;;) {
		const remaining = deadline - performance.now();
		if (remaining <= 0) {
			throw new Error(failed
				? "could not reach the GitHub installation API — check your network and re-run /github-app-auth setup"
				: "no installation appeared within 3 minutes — install the App, then re-run /github-app-auth setup");
		}
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		let found: InstallationRef[] = [];
		try {
			found = await Promise.race([
				listInstallations(auth, GITHUB_API, controller.signal),
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new Error("installation discovery timed out")), remaining);
				}),
			]);
			failed = false;
		} catch (err) {
			if (err instanceof InstallationPermanentError) throw err;
			failed = true;
		} finally {
			clearTimeout(timer);
			controller.abort(); // Non-OK responses can leave a body unread.
		}
		if (found.length === 1) return String(found[0].id);
		if (found.length > 1) {
			const picked = await ui.select("github-app-auth — several installations found, pick one", found.map(installationLabel));
			if (picked === undefined) throw new Error("cancelled — nothing was saved; re-run /github-app-auth setup when ready");
			const chosen = found.find((o) => installationLabel(o) === picked);
			if (!chosen) throw new Error("invalid installation selection — re-run /github-app-auth setup");
			return String(chosen.id);
		}
		const wait = Math.min(INSTALL_POLL_MS, deadline - performance.now());
		if (wait > 0) await new Promise((r) => setTimeout(r, wait));
	}
}

async function cancelled(ui: WizardUI): Promise<null> {
	ui.notify("github-app-auth: setup cancelled.", "info");
	return null;
}

/**
 * The interactive setup flow. Throws on hard failures (caller surfaces them);
 * returns null when the user cancelled. Never touches the pi runtime itself —
 * activation (or a reload) is the caller's decision.
 */
export async function runSetupWizard(ui: WizardUI): Promise<WizardResult | null> {
	const scope = await ui.select("github-app-auth — where should the App live?", ["Personal account", "An organization"]);
	if (!scope) return cancelled(ui);
	let org: string | undefined;
	if (scope !== "Personal account") {
		org = (await ui.input("github-app-auth — organization login", "my-org"))?.trim();
		if (!org) return cancelled(ui);
	}
	const suggested = defaultAppName();
	const name = (await ui.input("github-app-auth — App name (must be unique on GitHub)", suggested))?.trim() || suggested;

	const config = readSetupConfig();
	const setup = createSetupServer();
	let conversion: Conversion;
	try {
		const baseUrl = await listenSetup(setup.server, config);
		const port = (setup.server.address() as { port: number }).port;
		const { action, manifest } = manifestInput(port, { org, name, baseUrl });
		setup.setFormHtml(manifestFormHtml(action, manifest, setup.state));
		const local = `${baseUrl}${setup.setupPath}`;
		ui.notify(`github-app-auth: opening the pre-filled App form ("${name}") — press Create. If no browser opens: ${local}`, "info");
		openBrowser(local, () => ui.notify(`github-app-auth: no browser available — open ${local} to continue.`, "warning"));
		conversion = await exchangeCode(await setup.waitForCode());
	} finally {
		setup.server.close();
	}

	ui.notify(`github-app-auth: App "${conversion.slug}" created — now install it (opening the page; waiting up to 3 min).`, "info");
	const installUrl = `https://github.com/apps/${conversion.slug}/installations/new`;
	openBrowser(installUrl, () => ui.notify(`github-app-auth: no browser available — open ${installUrl} to install the App.`, "warning"));
	const auth = createAuth(conversion.clientId, conversion.pem);
	const installationId = await pickInstallation(ui, auth);

	const committer = await resolveCommitterIdentity(auth);
	const path = saveStoredCredentials({
		clientId: conversion.clientId,
		installationId,
		privateKey: conversion.pem,
		...(committer ? { committerName: committer.name, committerEmail: committer.email } : {}),
	});
	return { slug: conversion.slug, installationId, path };
}
