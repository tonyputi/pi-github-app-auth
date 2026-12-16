/**
 * Offline self-checks. No framework or external network:
 * run with `npm test` (Node 22.19+ strips types natively).
 */
import assert from "node:assert";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import piGithubAppAuth, { _internals } from "../index.ts";
import {
	callbackCode,
	createAuth,
	createSetupServer,
	credentialsPath,
	defaultAppName,
	exchangeCode,
	listInstallations,
	pickInstallation,
	listenSetup,
	loadStoredCredentials,
	manifestFormHtml,
	manifestInput,
	normalizePem,
	readConfig,
	readSetupConfig,
	resolveCommitterIdentity,
	runSetupWizard,
	saveStoredCredentials,
} from "../setup.ts";

const { fetchInstallationToken, githubSshHosts, githubCountersinks, agentEnv, parseSubcommand, GITHUB_CREDENTIAL_HELPER, GH_SENTINEL } = _internals;

// --- release configuration ------------------------------------------------
{
	const { release } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	assert.deepEqual(release.plugins, [
		"@semantic-release/commit-analyzer",
		"@semantic-release/release-notes-generator",
		"@semantic-release/npm",
		"@semantic-release/github",
	], "release publishes npm and GitHub assets without protected-branch write-back");
	console.log("ok release configuration");
}

// --- readConfig -----------------------------------------------------------
{
	const keep: Array<[string, string | undefined]> = ["PI_GITHUB_APP_CLIENT_ID", "PI_GITHUB_APP_INSTALLATION_ID", "PI_GITHUB_APP_PRIVATE_KEY", "PI_CODING_AGENT_DIR"].map((k) => [k, process.env[k]] as const);
	for (const [k] of keep) delete process.env[k];
	const dir = mkdtempSync(join(tmpdir(), "ghapp-cfg-"));
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		assert.deepEqual(readConfig(), {}, "unconfigured -> no config (the extension now fails closed instead of staying inert)");

		process.env.PI_GITHUB_APP_CLIENT_ID = "Iv1test";
		process.env.PI_GITHUB_APP_INSTALLATION_ID = "123";
		assert.ok(readConfig().error?.includes("PI_GITHUB_APP_PRIVATE_KEY"), "partial config -> error names the missing var");

		const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
		process.env.PI_GITHUB_APP_PRIVATE_KEY = "not-a-key";
		assert.ok(readConfig().error?.includes("PEM"), "bogus key -> PEM error");

		process.env.PI_GITHUB_APP_PRIVATE_KEY = privateKey.replace(/\n/g, "\\n");
		const { config, error } = readConfig();
		assert.ok(config && !error, "valid escaped-PEM config accepted");
		assert.equal(readConfig().source, "env", "env config reports its source");
		assert.ok(config!.privateKey.includes("\n"), "escaped newlines restored");
	} finally {
		for (const [k, v] of keep) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		rmSync(dir, { recursive: true, force: true });
	}
	console.log("ok readConfig");
}

// --- credentials store + config resolution (env > file) --------------------
{
	const keep: Array<[string, string | undefined]> = ["PI_GITHUB_APP_CLIENT_ID", "PI_GITHUB_APP_INSTALLATION_ID", "PI_GITHUB_APP_PRIVATE_KEY", "PI_CODING_AGENT_DIR"].map((k) => [k, process.env[k]] as const);
	for (const [k] of keep) delete process.env[k];
	const dir = mkdtempSync(join(tmpdir(), "ghapp-cred-"));
	process.env.PI_CODING_AGENT_DIR = join(dir, "nested", "agent"); // save() must create it
	try {
		assert.deepEqual(loadStoredCredentials(), {}, "no file -> no config");
		const pem = "-----BEGIN RSA PRIVATE KEY-----\nX\n-----END RSA PRIVATE KEY-----";
		const savedTo = saveStoredCredentials({ clientId: "Iv1x", installationId: "42", privateKey: pem });
		assert.equal(savedTo, credentialsPath(), "saved to <agent-dir>/pi-github-app-auth.json");
		assert.equal(statSync(savedTo).mode & 0o777, 0o600, "credential file is 0600");
		assert.equal(statSync(join(dir, "nested", "agent")).mode & 0o777, 0o700, "agent dir created 0700");
		const loaded = loadStoredCredentials();
		assert.ok(loaded.config && !loaded.error, "roundtrip reads back");
		assert.equal(loaded.config.clientId, "Iv1x");
		assert.equal(loaded.config.installationId, "42");

		// resolution: env wins over file; partial env is an error; file used when env is absent
		process.env.PI_GITHUB_APP_CLIENT_ID = "Iv1env";
		process.env.PI_GITHUB_APP_INSTALLATION_ID = "7";
		process.env.PI_GITHUB_APP_PRIVATE_KEY = pem;
		const envRes = readConfig();
		assert.equal(envRes.source, "env", "env takes precedence");
		assert.equal(envRes.config?.clientId, "Iv1env");
		process.env.PI_GITHUB_APP_PRIVATE_KEY = "not-a-key";
		assert.ok(readConfig().error?.includes("PEM"), "bogus env key -> PEM error");
		for (const k of ["PI_GITHUB_APP_CLIENT_ID", "PI_GITHUB_APP_INSTALLATION_ID", "PI_GITHUB_APP_PRIVATE_KEY"]) delete process.env[k];
		const fileRes = readConfig();
		assert.equal(fileRes.source, "file", "file used when env absent");
		assert.equal(fileRes.config?.installationId, "42");
		process.env.PI_GITHUB_APP_CLIENT_ID = "Iv1partial";
		assert.ok(readConfig().error?.includes("incomplete"), "partial env -> error even with a valid file");
		delete process.env.PI_GITHUB_APP_CLIENT_ID;

		writeFileSync(credentialsPath(), "{not json");
		assert.ok(loadStoredCredentials().error?.includes("not valid JSON"), "corrupt file -> error, not throw");
		for (const value of [null, [], "text", 42, true]) {
			writeFileSync(credentialsPath(), JSON.stringify(value));
			assert.ok(loadStoredCredentials().error?.includes("JSON object"), "non-object JSON -> error, not throw");
		}
	} finally {
		for (const [k, v] of keep) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		rmSync(dir, { recursive: true, force: true });
	}
	console.log("ok credentials store");
}

// --- app auth (library-owned JWT; only wiring is ours) -----------------------
{
	const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
	const auth = createAuth("Iv1abc", privateKey);
	const { token } = (await auth({ type: "app" })) as { token: string };
	const [h, p] = token.split(".");
	assert.equal(JSON.parse(Buffer.from(h, "base64url").toString()).alg, "RS256");
	assert.equal(JSON.parse(Buffer.from(p, "base64url").toString()).iss, "Iv1abc");
	assert.equal(typeof fetchInstallationToken, "function", "installation exchange stays awaitable for the background loop");
	console.log("ok appAuth");
}

// --- githubSshHosts -------------------------------------------------------
{
	const dir = mkdtempSync(join(tmpdir(), "ssh-test-"));
	try {
		writeFileSync(join(dir, "config"), [
			"Host work.github.com",
			"  HostName github.com",
			"",
			"Host *",
			"  HostName not-github.example.com",
			"",
			"Include incl/*.conf",
		].join("\n"));
		writeFileSync(join(dir, "loop.conf"), "Include config\n"); // cycle: must not hang
		mkdirSync(join(dir, "incl"));
		writeFileSync(join(dir, "incl", "a.conf"), "Host ci.github.com\n  HostName github.com\n");

		const hosts = githubSshHosts(dir);
		for (const h of ["github.com", "work.github.com", "ci.github.com"]) assert.ok(hosts.includes(h), `alias ${h} detected`);
		assert.ok(!hosts.some((h) => h.includes("*")), "wildcard Host excluded");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	console.log("ok githubSshHosts");
}

// --- githubCountersinks ---------------------------------------------------
{
	const gitconfig = [
		'[url "https://github.com/myowner/"]',
		"	insteadOf = https://github.com/myowner/",
		'[url "git@github.com:otherowner/"]',
		"	insteadOf = git@github.com:otherowner/",
	].join("\n");
	const file = join(mkdtempSync(join(tmpdir(), "gitcfg-")), "config");
	writeFileSync(file, gitconfig);
	const prev = process.env.GIT_CONFIG_GLOBAL;
	process.env.GIT_CONFIG_GLOBAL = file;
	try {
		const sinks = githubCountersinks();
		assert.ok(sinks.length === 2 * 66, `one sink per charset char per rule (got ${sinks.length})`);
		const httpsSink = sinks.find(([k]) => k.includes("myowner/a"));
		assert.deepEqual(httpsSink, ["url.https://github.com/myowner/a.insteadOf", "https://github.com/myowner/a"], "https countersink is a no-op, one char longer");
		const sshSink = sinks.find(([k]) => k.includes("otherowner/a"));
		assert.deepEqual(sshSink, ["url.https://github.com/otherowner/a.insteadOf", "git@github.com:otherowner/a"], "ssh countersink rewrites back to https, one char longer");
	} finally {
		if (prev === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = prev;
		rmSync(join(file, ".."), { recursive: true, force: true });
	}
	console.log("ok githubCountersinks");
}

// --- agentEnv -------------------------------------------------------------
{
	const base = {
		PATH: "/bin",
		GITHUB_TOKEN: "personal-token",
		PI_GITHUB_APP_PRIVATE_KEY: "key",
		PI_GITHUB_APP_CLIENT_ID: "id",
		PI_GITHUB_APP_INSTALLATION_ID: "inst",
	};
	const withToken = agentEnv(base, "tok123", []);
	assert.equal(withToken.GH_TOKEN, "tok123");
	assert.equal(withToken.GIT_TERMINAL_PROMPT, "0");
	assert.ok(withToken.GIT_SSH_COMMAND?.includes("pi_github_app_guard"), "SSH guard installed");
	assert.ok(!("GITHUB_TOKEN" in withToken), "personal GITHUB_TOKEN stripped");
	for (const k of Object.keys(base)) if (k.startsWith("PI_GITHUB_APP_")) assert.ok(!(k in withToken), `${k} stripped`);
	assert.equal(withToken.GIT_CONFIG_COUNT, String(2 + githubSshHosts().length * 2), "base entries + 2 insteadOf rules per detected host");
	assert.equal(withToken.GIT_CONFIG_KEY_0, "credential.helper");
	assert.equal(withToken.GIT_CONFIG_VALUE_0, "");
	assert.equal(withToken.GIT_CONFIG_KEY_1, "credential.https://github.com.helper");
	assert.equal(withToken.GIT_CONFIG_VALUE_1, GITHUB_CREDENTIAL_HELPER);
	assert.ok(GITHUB_CREDENTIAL_HELPER.includes(GH_SENTINEL), "helper fails closed on the sentinel");

	assert.equal(agentEnv(base, null, []).GH_TOKEN, GH_SENTINEL, "no token -> sentinel, not silent fallback");

	const n = githubSshHosts().length;
	const sinkIdx = 3 + 2 + n * 2; // base=3 offset, 2 base entries, host rules
	const offsetEnv = agentEnv({ ...base, GIT_CONFIG_COUNT: "3", GIT_CONFIG_KEY_2: "x", GIT_CONFIG_VALUE_2: "y" }, "t", [["url.a.insteadOf", "b"]]);
	assert.equal(offsetEnv.GIT_CONFIG_KEY_3, "credential.helper", "respects pre-existing GIT_CONFIG_COUNT");
	assert.equal(offsetEnv.GIT_CONFIG_KEY_5, "url.https://github.com/.insteadOf", "host rules follow the offset");
	assert.equal(offsetEnv[`GIT_CONFIG_KEY_${sinkIdx}`], "url.a.insteadOf", "countersinks appended after host rules");
	assert.equal(offsetEnv.GIT_CONFIG_COUNT, String(sinkIdx + 1));
	console.log("ok agentEnv");
}

// --- fail-closed bash override, even unconfigured (issue #29) --------------
{
	const keep: Array<[string, string | undefined]> = ["PI_GITHUB_APP_CLIENT_ID", "PI_GITHUB_APP_INSTALLATION_ID", "PI_GITHUB_APP_PRIVATE_KEY", "PI_CODING_AGENT_DIR", "GH_TOKEN", "GITHUB_TOKEN"].map((k) => [k, process.env[k]] as const);
	for (const [k] of keep) delete process.env[k];
	const dir = mkdtempSync(join(tmpdir(), "ghapp-failclosed-"));
	process.env.PI_CODING_AGENT_DIR = dir;
	process.env.GH_TOKEN = "personal-test-token";
	process.env.GITHUB_TOKEN = "personal-test-token";
	try {
		for (const contents of [undefined, "null", "[]", "{broken", "{}"]) {
			if (contents !== undefined) writeFileSync(credentialsPath(), contents);
			const registered: ToolDefinition[] = [];
			const fakePi = { registerTool: (tool: ToolDefinition) => registered.push(tool), registerCommand: () => {}, on: () => {} };
			piGithubAppAuth(fakePi as unknown as ExtensionAPI);
			const bash = registered.find((tool) => tool.name === "bash");
			assert.ok(bash, "missing or invalid config must still register protected bash");
			// Observe the guard without printing token values.
			const probe = `if [ "$GH_TOKEN" = "${GH_SENTINEL}" ] && [ -z "$GITHUB_TOKEN" ]; then echo FAIL-CLOSED-OK; fi`;
			const ctx = { cwd: process.cwd(), sessionManager: { getSessionId: () => "test", getSessionFile: () => undefined } } as ExtensionToolContext;
			const result = await bash.execute("t", { command: probe }, undefined, undefined, ctx);
			assert.ok(JSON.stringify(result).includes("FAIL-CLOSED-OK"), "protected bash must use the sentinel, not personal credentials");
		}
	} finally {
		for (const [k, v] of keep) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		rmSync(dir, { recursive: true, force: true });
	}
	console.log("ok fail-closed registration");
}

// --- registration isolation across reload --------------------------------
{
	const keys = ["PI_GITHUB_APP_CLIENT_ID", "PI_GITHUB_APP_INSTALLATION_ID", "PI_GITHUB_APP_PRIVATE_KEY", "PI_CODING_AGENT_DIR"] as const;
	const keep = keys.map((key) => [key, process.env[key]] as const);
	for (const key of keys) delete process.env[key];
	const dir = mkdtempSync(join(tmpdir(), "ghapp-reload-"));
	process.env.PI_CODING_AGENT_DIR = dir;
	let resolveRequest!: (response: Response) => void;
	const fetchMock = mock.method(globalThis, "fetch", () => new Promise<Response>((resolve) => { resolveRequest = resolve; }));
	try {
		const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
		saveStoredCredentials({ clientId: "first-test", installationId: "101", privateKey, committerName: "first[bot]", committerEmail: "first@example.test" });
		const makePi = () => {
			const handlers = new Map<string, () => void>();
			let status: ((args: string, ctx: unknown) => Promise<void>) | undefined;
			const pi = { on: (event: string, handler: () => void) => handlers.set(event, handler), registerTool: () => {}, registerCommand: (_name: string, command: { handler: typeof status }) => { status = command.handler; } };
			piGithubAppAuth(pi as unknown as ExtensionAPI);
			return { handlers, status: async () => { let message = ""; await status!("status", { ui: { notify: (text: string) => { message = text; } } }); return message; } };
		};
		const first = makePi();
		assert.match(await first.status(), /first\[bot\]/);
		for (let i = 0; i < 5000 && fetchMock.mock.calls.length === 0; i++) await new Promise<void>((resolve) => setTimeout(resolve, 1));
		assert.equal(fetchMock.mock.calls.length, 1, "synthetic token request is intercepted");
		first.handlers.get("session_shutdown")?.();
		resolveRequest(new Response(JSON.stringify({ token: "old-token", expires_at: new Date(Date.now() + 3600_000).toISOString() }), { status: 200, headers: { "content-type": "application/json" } }));
		for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve));
		rmSync(credentialsPath());
		const second = makePi();
		assert.doesNotMatch(await second.status(), /first\[bot\]/, "unconfigured successor must not inherit the previous committer");
		second.handlers.get("session_shutdown")?.();
	} finally {
		fetchMock.mock.restore();
		for (const [key, value] of keep) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
		rmSync(dir, { recursive: true, force: true });
	}
	console.log("ok registration isolation");
}

// --- late background identity cannot overwrite a successor ----------------
{
	const keys = ["PI_GITHUB_APP_CLIENT_ID", "PI_GITHUB_APP_INSTALLATION_ID", "PI_GITHUB_APP_PRIVATE_KEY", "PI_CODING_AGENT_DIR"] as const;
	const keep = keys.map((key) => [key, process.env[key]] as const);
	for (const key of keys) delete process.env[key];
	const dir = mkdtempSync(join(tmpdir(), "ghapp-identity-"));
	process.env.PI_CODING_AGENT_DIR = dir;
	const requests: Array<{ url: string; resolve: (response: Response) => void }> = [];
	const fetchMock = mock.method(globalThis, "fetch", (url: string | URL | Request) => new Promise<Response>((resolve) => requests.push({ url: String(url), resolve })));
	const waitFor = async (predicate: () => boolean) => {
		for (let i = 0; i < 5000 && !predicate(); i++) await new Promise<void>((resolve) => setTimeout(resolve, 1));
		assert.ok(predicate(), "expected synthetic API request");
	};
	const response = (body: object) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
	try {
		const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
		const config = { clientId: "test", installationId: "42", privateKey };
		saveStoredCredentials(config);
		const handlers = new Map<string, () => void>();
		const pi = { on: (event: string, handler: () => void) => handlers.set(event, handler), registerTool: () => {}, registerCommand: () => {} };
		piGithubAppAuth(pi as unknown as ExtensionAPI);
		await waitFor(() => requests.some(({ url }) => url.endsWith("/app")) && requests.some(({ url }) => url.endsWith("/access_tokens")));
		requests.find(({ url }) => url.endsWith("/app"))!.resolve(response({ slug: "old" }));
		await waitFor(() => requests.some(({ url }) => url.includes("/users/")));
		handlers.get("session_shutdown")!();
		saveStoredCredentials({ ...config, committerName: "new[bot]", committerEmail: "new@example.test" });
		requests.find(({ url }) => url.includes("/users/"))!.resolve(response({ id: 123 }));
		requests.find(({ url }) => url.endsWith("/access_tokens"))!.resolve(response({ token: "old-token", expires_at: new Date(Date.now() + 3600_000).toISOString() }));
		for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(loadStoredCredentials().config?.committerName, "new[bot]", "late identity must not overwrite successor credentials");
	} finally {
		fetchMock.mock.restore();
		for (const [key, value] of keep) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
		rmSync(dir, { recursive: true, force: true });
	}
	console.log("ok late identity isolation");
}

// --- parseSubcommand ------------------------------------------------------
{
	assert.equal(parseSubcommand(""), "");
	assert.equal(parseSubcommand("   "), "");
	assert.equal(parseSubcommand("status"), "status");
	assert.equal(parseSubcommand("  status  "), "status");
	assert.equal(parseSubcommand("status extra args"), "status");
	assert.equal(parseSubcommand("bogus"), "bogus");
	console.log("ok parseSubcommand");
}

// --- setup networking configuration --------------------------------------
{
	assert.deepEqual(readSetupConfig({}), { host: "127.0.0.1", port: 0, publicUrl: undefined });
	assert.deepEqual(readSetupConfig({ PI_GITHUB_APP_SETUP_HOST: " 0.0.0.0 ", PI_GITHUB_APP_SETUP_PORT: " 8471 " }),
		{ host: "0.0.0.0", port: 8471, publicUrl: undefined });
	assert.equal(readSetupConfig({ PI_GITHUB_APP_SETUP_PORT: "65535" }).port, 65535);
	for (const host of ["localhost", "127.0.0.2", "::1", "::"]) {
		assert.equal(readSetupConfig({ PI_GITHUB_APP_SETUP_HOST: host }).host, host);
	}
	for (const url of ["http://127.0.0.1:9471/", "http://localhost:9471", "http://[::1]:9471", "https://setup.example.test"]) {
		assert.equal(readSetupConfig({ PI_GITHUB_APP_SETUP_PUBLIC_URL: url }).publicUrl, new URL(url).origin);
	}
	assert.equal(readSetupConfig({ PI_GITHUB_APP_SETUP_HOST: "192.0.2.1", PI_GITHUB_APP_SETUP_PUBLIC_URL: "https://setup.example.test" }).host,
		"192.0.2.1");
	for (const port of ["-1", "65536", "1.5", "1e3", "0x10", "NaN", "Infinity", "abc"]) {
		assert.throws(() => readSetupConfig({ PI_GITHUB_APP_SETUP_PORT: port }), /PI_GITHUB_APP_SETUP_PORT/);
	}
	for (const host of ["http://127.0.0.1", "[::1]", "bad host", "example.test"]) {
		assert.throws(() => readSetupConfig({ PI_GITHUB_APP_SETUP_HOST: host }), /PI_GITHUB_APP_SETUP_HOST/);
	}
	assert.throws(() => readSetupConfig({ PI_GITHUB_APP_SETUP_HOST: "192.0.2.1" }), /PI_GITHUB_APP_SETUP_PUBLIC_URL/);
	for (const url of [
		"not a URL", "/relative", "ftp://127.0.0.1", "http://192.0.2.1:8471", "http://example.test",
		"http://0.0.0.0:8471", "https://[::]:8471", "http://127.0.0.1:0", "http://127.0.0.1:65536",
		"http://127.0.0.1/path", "http://127.0.0.1?query=1", "http://127.0.0.1#fragment",
		"https://user:private-test-value@example.test",
	]) {
		assert.throws(() => readSetupConfig({ PI_GITHUB_APP_SETUP_PUBLIC_URL: url }), (err: Error) => {
			assert.match(err.message, /PI_GITHUB_APP_SETUP_PUBLIC_URL/);
			assert.ok(!err.message.includes("private-test-value"), "invalid settings do not leak credentials");
			return true;
		});
	}
	console.log("ok setup networking configuration");
}

// --- setup (pure parts; browser/API flow is manual) ------------------------
{
	assert.match(defaultAppName(), /^pi-agent-[a-z0-9-]+-[0-9a-f]{4}$/, "suggested App name is hostname-based + unique suffix");
	assert.ok(defaultAppName().length <= 34, "suggested App name fits GitHub's 34-char limit");

	assert.equal(callbackCode("/callback?code=abc123&state=x", "x"), "abc123");
	for (const target of [
		undefined, "/callback", "/favicon.ico", "/callback?code=abc123",
		"/callback?code=abc123&state=y", "/callback?code=abc123&state=longer",
		"/callback?state=x", "/callback?code=&state=x", "/callback?code=%20&state=x",
		"/callback-extra?code=abc123&state=x", "/callback/?code=abc123&state=x",
		"/callback?code=abc123&state=x&state=x", "/callback?code=abc123&code=def&state=x",
		"/callback?code=%ZZ&state=x", "/callback?code=%00&state=x",
		"/callback?code=abc#fragment&state=x", "/callback?code=%C3%28&state=x",
	]) assert.equal(callbackCode(target, "x"), null, "invalid callback must not yield a code");

	assert.ok(normalizePem("A\\nB").includes("\n"), "escaped newlines restored");
	assert.ok(normalizePem("A\nB").includes("\n"), "real newlines kept");

	const { action, manifest } = manifestInput(8471, {});
	assert.equal(action, "https://github.com/settings/apps/new");
	assert.deepEqual(manifestInput(8471, { org: "acme" }).action, "https://github.com/organizations/acme/settings/apps/new");
	assert.equal(manifestInput(8471, { name: "pi-agent-x" }).manifest.name, "pi-agent-x", "App name is pre-filled in the manifest");
	assert.ok(!("name" in manifestInput(8471, {}).manifest), "no name key without a suggestion");
	const perms = manifest.default_permissions as Record<string, string>;
	assert.equal(perms.contents, "write");
	assert.equal(perms.metadata, "read");
	assert.equal((manifest as { redirect_url: string }).redirect_url, "http://127.0.0.1:8471/callback");
	assert.ok(!("hook_attributes" in manifest), "webhook config omitted when no webhook URL is configured");
	assert.equal(manifestInput(8471, { baseUrl: "http://127.0.0.1:9471" }).manifest.redirect_url,
		"http://127.0.0.1:9471/callback", "callback uses the forwarded browser port, not the listen port");

	const html = manifestFormHtml(action, manifest, "state&value");
	assert.ok(html.includes(`${action}?state=state%26value`), "state uses the documented action query");
	assert.ok(!html.includes('name="state"'), "state is not an undocumented POST field");
	assert.ok(!("state" in manifest), "state is not part of the manifest");
	assert.ok(manifestFormHtml(manifestInput(8471, { org: "acme" }).action, manifest, "x")
		.includes('action="https://github.com/organizations/acme/settings/apps/new?state=x"'));
	assert.ok(html.includes('method="post"') && html.includes('.submit()'), "auto-submitting form posts the manifest");
	assert.ok(html.includes(action), "form targets the creation endpoint");
	assert.ok(!html.includes("</script><script"), "no injection point in embedded JSON");
	console.log("ok setup");
}

// --- setup server + API parts (localhost only, no external network) --------
{
	// Protected form access, invalid callbacks, then exactly one successful capture.
	const setup = createSetupServer();
	const other = createSetupServer();
	assert.match(setup.state, /^[0-9a-f]{64}$/);
	assert.match(setup.setupPath, /^\/setup\/[0-9a-f]{64}$/);
	assert.notEqual(setup.state, other.state);
	assert.notEqual(setup.setupPath, other.setupPath);
	assert.ok(!setup.setupPath.includes(setup.state), "setup capability and callback state are distinct");
	await new Promise<void>((res, rej) => {
		setup.server.once("error", rej);
		setup.server.listen(0, "127.0.0.1", () => res());
	});
	const port = (setup.server.address() as { port: number }).port;
	const base = `http://127.0.0.1:${port}`;
	setup.setFormHtml("<form>hello</form>");
	try {
		for (const path of ["/", "/?ignored=1", "/nope", "/setup/guessed", other.setupPath, `${setup.setupPath}/`, `${setup.setupPath}?extra=1`]) {
			const response = await fetch(`${base}${path}`);
			assert.equal(response.status, 404);
			assert.ok(!(await response.text()).includes(setup.state));
		}
		const form = await fetch(`${base}${setup.setupPath}`);
		assert.equal(await form.text(), "<form>hello</form>");
		assert.equal(form.headers.get("cache-control"), "no-store");
		assert.equal(form.headers.get("referrer-policy"), "no-referrer");
		assert.equal((await fetch(`${base}${setup.setupPath}`, { method: "POST" })).status, 405);
		const codePromise = setup.waitForCode();
		let captures = 0;
		void codePromise.then(() => captures++);
		const valid = `/callback?code=abc123&state=${setup.state}`;
		for (const path of [
			"/callback?code=abc123", `/callback?code=abc123&state=${other.state}`,
			`/callback?state=${setup.state}`, `${valid}&state=${setup.state}`,
			`${valid}&code=other`, valid.replace("abc123", "%ZZ"),
			valid.replace("/callback?", "/callback-extra?"),
		]) assert.ok((await fetch(`${base}${path}`)).status >= 400);
		assert.equal((await fetch(`${base}${valid}`, { method: "POST" })).status, 405);
		assert.equal(captures, 0, "invalid requests leave the legitimate callback pending");
		assert.equal((await fetch(`${base}${valid}`)).status, 200);
		assert.equal(await codePromise, "abc123");
		assert.ok((await fetch(`${base}${valid}`)).status >= 400, "replay is rejected");
		assert.ok((await fetch(`${base}${valid.replace("abc123", "second")}`)).status >= 400);
		assert.equal((await fetch(`${base}${setup.setupPath}`)).status, 404, "completed form is unavailable");
		assert.equal(captures, 1);
	} finally {
		setup.server.close();
	}

	// A failed callback must reject only the promise the caller awaits.
	const failed = createSetupServer();
	const failure = failed.waitForCode();
	failed.server.emit("error", new Error("synthetic setup failure"));
	await assert.rejects(failure, /synthetic setup failure/);
	await new Promise<void>((resolve) => setImmediate(resolve));
	console.log("ok setup server");

	// manifest conversion + installation listing against a mock API
	const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
	const { createServer } = await import("node:http");
	const api = createServer((req, res) => {
		res.writeHead(200, { "content-type": "application/json" });
		if (req.method === "POST") res.end(JSON.stringify({ slug: "my-app", client_id: "Iv1x", pem: privateKey }));
		else res.end(JSON.stringify([{ id: 7, account: { login: "octo" } }]));
	});
	await new Promise<void>((res, rej) => {
		api.once("error", rej);
		api.listen(0, "127.0.0.1", () => res());
	});
	const apiBase = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
	const conv = await exchangeCode("single-use", apiBase);
	assert.equal(conv.slug, "my-app");
	assert.equal(conv.clientId, "Iv1x");
	assert.ok(conv.pem.includes("PRIVATE KEY"));
	assert.deepEqual(await listInstallations(createAuth("Iv1x", privateKey), apiBase), [{ id: 7, login: "octo" }]);
	api.close();
	console.log("ok setup api");
}

// --- installation discovery (fake clock and intercepted API) -------------
{
	const auth = (async () => ({ token: "secret-token" })) as unknown as Parameters<typeof pickInstallation>[1];
	const ui = { select: async (_title: string, options: string[]) => options[1], input: async () => undefined, confirm: async () => false, notify: () => {} };
	const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
	const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
	const one = [{ id: 7, account: { login: "octo" } }];
	mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
	let responses: Array<() => Promise<Response>> = [];
	let calls = 0;
	const clock = mock.method(performance, "now", () => Date.now());
	const fetchMock = mock.method(globalThis, "fetch", async () => { calls++; return responses.shift()!(); });
	const step = async (ms: number) => { mock.timers.tick(ms); await flush(); };
	const start = () => { calls = 0; const result = pickInstallation(ui, auth); void result.catch(() => {}); return result; };
	try {
		responses = [async () => new Response("secret-body", { status: 401 })];
		let result = start();
		await flush();
		assert.equal(calls, 1, "auth rejection is immediate");
		let rejected = false; void result.catch(() => { rejected = true; }); await flush();
		assert.equal(rejected, true, "auth rejection must not wait for another poll");
		await assert.rejects(result, (err: Error) => /auth|credential/i.test(err.message) && !/secret/.test(err.message));

		responses = [async () => json([]), async () => json(one)];
		result = start(); await flush(); await step(5000);
		assert.equal(await result, "7", "empty response is polled");
		for (const failure of [
			async () => { throw new Error("secret-network"); },
			async () => new Response("secret-body", { status: 500 }),
			async () => new Response("secret-body", { status: 408 }),
		]) {
			responses = [failure, async () => json(one)];
			result = start(); await flush(); await step(5000);
			assert.equal(await result, "7", "transient failure recovers");
		}
		for (const response of [
			new Response("secret-body", { status: 403 }),
			new Response("secret-body", { status: 403, headers: { "x-ratelimit-remaining": "0" } }),
			new Response("secret-body", { status: 429 }),
			new Response("secret-body", { status: 404 }),
			json({ secret: "not an installation array" }),
			json([{ id: 9, account: null }]),
			new Response("secret-invalid-json", { status: 200 }),
		]) {
			responses = [async () => response];
			result = start(); await flush();
			let stopped = false; void result.catch(() => { stopped = true; }); await flush();
			assert.equal(stopped, true, "permanent API errors stop immediately");
			await assert.rejects(result, (err: Error) => /API/i.test(err.message) && !/secret|authentication|credential/i.test(err.message));
			assert.equal(calls, 1);
			assert.equal(fetchMock.mock.calls.at(-1)?.arguments[1]?.signal?.aborted, true, "discard the unread error body");
		}
		responses = [async () => json([{ id: 9, account: null }, ...one, { id: 10, account: { name: "enterprise" } }])];
		assert.equal(await start(), "7", "unsupported installations do not hide usable entries");
		responses = [async () => json([...one, { id: 8, account: { login: "other" } }])];
		assert.equal(await start(), "8", "multiple installations use picker");
		responses = [async () => json([...one, { id: 8, account: { login: "other" } }])];
		await assert.rejects(pickInstallation({ ...ui, select: async () => undefined }, auth), /cancelled/);

		for (const kind of ["empty", "failure"] as const) {
			responses = Array.from({ length: 40 }, () => kind === "empty" ? async () => json([]) : async () => { throw new Error("secret-network"); });
			result = start(); await flush();
			for (let i = 0; i < 36; i++) await step(5000);
			await assert.rejects(result, (err: Error) => (kind === "empty" ? /no installation appeared/ : /API|network/i).test(err.message) && !/secret/.test(err.message));
		}
		let finish!: (response: Response) => void;
		responses = [() => new Promise<Response>((resolve) => { finish = resolve; })];
		result = start(); await flush(); await step(177000);
		finish(json([])); await flush();
		await step(2999);
		let settled = false; void result.catch(() => { settled = true; }); await flush();
		assert.equal(settled, false, "sleep uses only the remaining budget");
		await step(1);
		await assert.rejects(result, /no installation appeared/);
		assert.equal(calls, 1, "no request starts at the deadline");

		for (const phase of ["fetch", "body"] as const) {
			let signal: AbortSignal | undefined;
			// Consume part of the window in a healthy first poll before stalling.
			let first = true;
			fetchMock.mock.mockImplementation(async (_url, init) => {
				if (first) { first = false; return json([]); }
				signal = init?.signal as AbortSignal;
				return phase === "fetch" ? await new Promise<Response>(() => {}) : { ok: true, json: () => new Promise(() => {}) } as Response;
			});
			result = start(); await flush(); await step(5000); await step(174999);
			settled = false; void result.catch(() => { settled = true; }); await flush();
			assert.equal(settled, false, `${phase} is allowed the remaining budget`);
			await step(1);
			await assert.rejects(result, /API|network/i);
			assert.equal(signal?.aborted, true, `${phase} is aborted at deadline`);
		}
	} finally {
		fetchMock.mock.restore();
		clock.mock.restore();
		mock.timers.reset();
	}
	console.log("ok installation discovery");
}

// --- setup listener (temporary local sockets, no container runtime) --------
{
	const setup = createSetupServer();
	const config = readSetupConfig({});
	try {
		const base = await listenSetup(setup.server, config);
		const address = setup.server.address() as { address: string; port: number };
		assert.equal(address.address, "127.0.0.1", "default listener stays on loopback");
		assert.ok(address.port > 0);
		assert.equal(base, `http://127.0.0.1:${address.port}`);
		assert.equal(manifestInput(address.port, { baseUrl: base }).manifest.redirect_url, `${base}/callback`);
		const conflicting = createSetupServer();
		try {
			await assert.rejects(listenSetup(conflicting.server, { ...config, port: address.port }), { code: "EADDRINUSE" });
		} finally {
			conflicting.server.close();
		}
	} finally {
		await new Promise<void>((resolve) => setup.server.close(() => resolve()));
	}

	// Bind a fixed container-side port and forward a different host-loopback port.
	const backend = createSetupServer();
	const { createServer, connect } = await import("node:net");
	const forwarded = createServer((client) => {
		const upstream = connect((backend.server.address() as { port: number }).port, "127.0.0.1");
		client.pipe(upstream).pipe(client);
		client.on("error", () => upstream.destroy());
		upstream.on("error", () => client.destroy());
		client.on("close", () => upstream.destroy());
	});
	try {
		// Reuse the released ephemeral port as a fixed port, without hard-coding a machine-specific port.
		await new Promise<void>((resolve) => forwarded.listen(0, "127.0.0.1", resolve));
		const defaultBase = await listenSetup(backend.server, readSetupConfig({ PI_GITHUB_APP_SETUP_HOST: "0.0.0.0" }));
		assert.equal(new URL(defaultBase).hostname, "127.0.0.1", "wildcard bind is never a browser address");
		const port = Number(new URL(defaultBase).port);
		await new Promise<void>((resolve) => backend.server.close(() => resolve()));
		const publicUrl = `http://127.0.0.1:${(forwarded.address() as { port: number }).port}`;
		const base = await listenSetup(backend.server, readSetupConfig({
			PI_GITHUB_APP_SETUP_HOST: "0.0.0.0", PI_GITHUB_APP_SETUP_PORT: String(port), PI_GITHUB_APP_SETUP_PUBLIC_URL: publicUrl,
		}));
		assert.equal((backend.server.address() as { address: string }).address, "0.0.0.0");
		assert.equal((backend.server.address() as { port: number }).port, port);
		assert.equal(base, publicUrl);
		const { action, manifest } = manifestInput(port, { baseUrl: base });
		assert.equal(manifest.redirect_url, `${publicUrl}/callback`);
		backend.setFormHtml(manifestFormHtml(action, manifest, backend.state));
		assert.equal((await fetch(`${base}/`)).status, 404);
		assert.equal((await fetch(`${base}${backend.setupPath}`)).status, 200);
		const code = backend.waitForCode();
		assert.equal((await fetch(`${base}/callback?code=forwarded&state=${backend.state}`)).status, 200);
		assert.equal(await code, "forwarded");
		assert.equal((await fetch(`${base}/callback?code=replayed&state=${backend.state}`)).status, 404);
	} finally {
		backend.server.closeAllConnections();
		backend.server.close();
		forwarded.close();
	}
	console.log("ok setup listener and port forwarding");
}

// --- setup wizard (cancel path, fake UI — no network) -----------------------
{
	const log: string[] = [];
	const ui = {
		select: async () => undefined, // cancel at the very first dialog
		input: async () => undefined,
		confirm: async () => false,
		notify: (message: string) => log.push(message),
	};
	assert.equal(await runSetupWizard(ui), null, "cancel at first select -> null, nothing touched");
	assert.ok(log.some((m) => m.includes("cancelled")), "cancellation is announced");
	const keep = ["PI_GITHUB_APP_SETUP_HOST", "PI_GITHUB_APP_SETUP_PORT", "PI_GITHUB_APP_SETUP_PUBLIC_URL"]
		.map((key) => [key, process.env[key]] as const);
	for (const [key] of keep) delete process.env[key];
	try {
		process.env.PI_GITHUB_APP_SETUP_PORT = "invalid";
		await assert.rejects(runSetupWizard({ ...ui, select: async () => "Personal account", input: async () => "test" }),
			/PI_GITHUB_APP_SETUP_PORT/, "invalid settings fail before starting the listener or opening a browser");
	} finally {
		for (const [key, value] of keep) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
	console.log("ok wizard cancel and invalid setup configuration");
}

// --- discovery failure preserves existing credentials in the wizard --------
{
	const childProcess = (await import("node:child_process")).default;
	const { syncBuiltinESMExports } = await import("node:module");
	const keys = ["PI_CODING_AGENT_DIR", "PI_GITHUB_APP_SETUP_HOST", "PI_GITHUB_APP_SETUP_PORT", "PI_GITHUB_APP_SETUP_PUBLIC_URL"] as const;
	const keep = keys.map((key) => [key, process.env[key]] as const);
	const dir = mkdtempSync(join(tmpdir(), "ghapp-wizard-"));
	const originalFetch = globalThis.fetch;
	const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
	let opens = 0;
	let callback: Promise<void> | undefined;
	const browserMock = mock.method(childProcess, "execFile", (() => { opens++; return {} as never; }) as unknown as typeof childProcess.execFile);
	syncBuiltinESMExports();
	const requests: string[] = [];
	const fetchMock = mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
		const url = String(input);
		requests.push(url);
		if (url === "https://api.github.com/app-manifests/test-code/conversions") {
			return new Response(JSON.stringify({ slug: "test-app", client_id: "test-client", pem: privateKey }));
		}
		if (url === "https://api.github.com/app/installations") return new Response("synthetic rejection", { status: 401 });
		throw new Error("unexpected API request");
	});
	try {
		for (const key of keys) delete process.env[key];
		process.env.PI_CODING_AGENT_DIR = dir;
		const original = "existing credential bytes\n";
		writeFileSync(credentialsPath(), original);
		const ui = {
			select: async () => "Personal account",
			input: async () => "test-app",
			confirm: async () => false,
			notify: (message: string) => {
				if (!message.includes("opening the pre-filled App form")) return;
				callback = (async () => {
					const setupUrl = message.match(/http:\/\/127\.0\.0\.1:\d+\/setup\/[a-f0-9]+/)?.[0];
					assert.ok(setupUrl);
					const signal = AbortSignal.timeout(5000);
					const form = await originalFetch(setupUrl, { signal });
					assert.equal(form.status, 200);
					const state = (await form.text()).match(/state=([a-f0-9]{64})/)?.[1];
					assert.ok(state);
					const response = await originalFetch(`${new URL(setupUrl).origin}/callback?code=test-code&state=${state}`, { signal });
					assert.equal(response.status, 200);
					await response.text();
				})();
			},
		};
		await assert.rejects(runSetupWizard(ui), /GitHub rejected App authentication/);
		assert.ok(callback, "the loopback callback ran");
		await callback;
		assert.equal(opens, 2, "both browser opens are intercepted");
		assert.deepEqual(requests, ["https://api.github.com/app-manifests/test-code/conversions", "https://api.github.com/app/installations"]);
		assert.equal(readFileSync(credentialsPath(), "utf8"), original, "failed discovery does not overwrite credentials");
	} finally {
		fetchMock.mock.restore();
		browserMock.mock.restore();
		syncBuiltinESMExports();
		for (const [key, value] of keep) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
		rmSync(dir, { recursive: true, force: true });
	}
	console.log("ok wizard discovery failure preserves credentials");
}

// --- committer attribution -------------------------------------------------
{
	// env injection (agent shells only)
	const base = { PATH: "/bin" };
	const committer = { name: "my-app[bot]", email: "99+my-app[bot]@users.noreply.github.com" };
	const withComm = agentEnv(base, "tok", [], committer);
	assert.equal(withComm.GIT_COMMITTER_NAME, "my-app[bot]", "committer name injected");
	assert.equal(withComm.GIT_COMMITTER_EMAIL, "99+my-app[bot]@users.noreply.github.com", "committer email injected");
	const gpgsignIdx = 2 + githubSshHosts().length * 2; // after credential entries and host insteadOf rules
	assert.equal(withComm[`GIT_CONFIG_VALUE_${gpgsignIdx}`], "false", "commit.gpgsign disabled for agent commits");
	assert.equal(withComm.GIT_CONFIG_COUNT, String(3 + githubSshHosts().length * 2), "one extra config entry with committer");
	const withoutComm = agentEnv(base, "tok", []);
	assert.ok(!("GIT_COMMITTER_NAME" in withoutComm), "no committer -> no injection");
	assert.ok(!("GIT_COMMITTER_EMAIL" in withoutComm), "no committer -> no email injection");
	assert.equal(withoutComm.GIT_CONFIG_COUNT, String(2 + githubSshHosts().length * 2), "no extra config entries without committer");

	// resolution against a mock GitHub API
	const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
	const { createServer } = await import("node:http");
	const serve = (handler: (url: string | undefined, res: { writeHead: (code: number) => void; end: (b: string) => void }) => void): Promise<{ base: string; close: () => void }> =>
		new Promise((res) => {
			const api = createServer((req, resp) => handler(req.url, resp));
			api.listen(0, "127.0.0.1", () => res({ base: `http://127.0.0.1:${(api.address() as { port: number }).port}`, close: () => api.close() }));
		});
	const auth = createAuth("Iv1x", privateKey);
	const okApi = await serve((url, res) => {
		res.writeHead(200);
		if (url === "/app") res.end(JSON.stringify({ slug: "my-app" }));
		else if (url === "/users/my-app%5Bbot%5D") res.end(JSON.stringify({ id: 99 }));
		else { res.writeHead(404); res.end("{}"); }
	});
	try {
		assert.deepEqual(
			await resolveCommitterIdentity(auth, okApi.base),
			{ name: "my-app[bot]", email: "99+my-app[bot]@users.noreply.github.com" },
			"slug + bot user id -> noreply email",
		);
	} finally {
		okApi.close();
	}
	const badApi = await serve((_url, res) => {
		res.writeHead(500);
		res.end("{}");
	});
	try {
		assert.equal(await resolveCommitterIdentity(auth, badApi.base), null, "API failure -> null, no throw");
	} finally {
		badApi.close();
	}

	// credential file roundtrip with committer fields
	const keep: Array<[string, string | undefined]> = ["PI_GITHUB_APP_CLIENT_ID", "PI_GITHUB_APP_INSTALLATION_ID", "PI_GITHUB_APP_PRIVATE_KEY", "PI_CODING_AGENT_DIR"].map((k) => [k, process.env[k]] as const);
	for (const [k] of keep) delete process.env[k];
	const dir = mkdtempSync(join(tmpdir(), "ghapp-comm-"));
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		const pem = "-----BEGIN RSA PRIVATE KEY-----\nX\n-----END RSA PRIVATE KEY-----";
		saveStoredCredentials({ clientId: "Iv1x", installationId: "42", privateKey: pem, committerName: committer.name, committerEmail: committer.email });
		const loaded = loadStoredCredentials();
		assert.equal(loaded.config?.committerName, "my-app[bot]", "committer fields roundtrip");
		assert.equal(loaded.config?.committerEmail, "99+my-app[bot]@users.noreply.github.com");
		saveStoredCredentials({ clientId: "Iv1x", installationId: "42", privateKey: pem });
		assert.ok(!loadStoredCredentials().config?.committerName, "omitted committer fields stay absent");
	} finally {
		for (const [k, v] of keep) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		rmSync(dir, { recursive: true, force: true });
	}
	console.log("ok committer attribution");
}

// --- scheduled installation-token renewal (offline, fake clock) ------------
{
	const state = _internals.createTokenState();
	const { refresh, currentToken } = state;
	const minute = 60_000;
	const retry = 30_000;
	const config = { clientId: "test-app", installationId: "42", privateKey: "unused" };
	const calls: boolean[] = [];
	let response = { token: "initial", expiresAt: new Date(60 * minute).toISOString() };
	let fail = false;
	const auth: Parameters<typeof refresh>[0] = async ({ refresh }) => {
		calls.push(refresh);
		if (fail) throw new Error("synthetic renewal failure");
		return response;
	};

	mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
	const errors = mock.method(console, "error", () => {});
	const advance = async (ms: number) => {
		mock.timers.tick(ms);
		await new Promise<void>((resolve) => setImmediate(resolve));
	};
	try {
		await refresh(auth, config);
		assert.equal(currentToken(), "initial");
		await advance(55 * minute - 1);
		assert.deepEqual(calls, [false], "no forced refresh on startup or before the five-minute margin");
		response = { token: "renewed", expiresAt: new Date(115 * minute).toISOString() };
		await advance(1);
		assert.equal(calls[1], true, "scheduled renewal bypasses the provider cache");
		assert.equal(currentToken(), "renewed");

		await advance(55 * minute - 1);
		assert.equal(calls.length, 2, "fresh expiry moves the next renewal forward");
		response = { ...response, token: "stale" };
		await advance(1);
		for (let count = 3; count <= 4; count++) {
			await advance(retry - 1);
			assert.equal(calls.length, count, "stale expiry cannot trigger an immediate retry");
			assert.equal(currentToken(), "renewed", "stale response does not replace the usable token");
			fail = count === 4;
			await advance(1);
			assert.equal(calls.length, count + 1, "stale response retries after 30 seconds");
		}

		await advance(retry - 1);
		assert.equal(calls.length, 5, "request failure also waits 30 seconds");
		await advance(1);
		assert.deepEqual(calls.slice(1), [true, true, true, true, true], "every retry bypasses the provider cache");
		for (let i = 0; i < 4; i++) await advance(retry);
		await advance(retry - 1);
		assert.equal(currentToken(), "renewed", "old token is usable until its final minute");
		await advance(1);
		assert.equal(currentToken(), null, "old token is withheld at the one-minute cutoff");
		const notifications = errors.mock.calls.filter(({ arguments: [message] }) => String(message).startsWith("pi-github-app:"));
		assert.equal(notifications.length, 1, "one failure notification across consecutive failures");

		fail = false;
		response = { token: "recovered", expiresAt: new Date(Date.now() + retry + 60 * minute).toISOString() };
		await advance(retry);
		assert.equal(currentToken(), "recovered", "successful retry restores token service");
	} finally {
		state.stop();
		errors.mock.restore();
		mock.timers.reset();
	}
	console.log("ok scheduled installation-token renewal");
}

// --- shutdown cancels timers and ignores in-flight renewals -----------------
{
	const minute = 60_000;
	const config = { clientId: "test", installationId: "42", privateKey: "unused" };
	mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
	const errors = mock.method(console, "error", () => {});
	const states: ReturnType<typeof _internals.createTokenState>[] = [];
	const makeState = () => { const state = _internals.createTokenState(); states.push(state); return state; };
	const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
	try {
		let calls = 0;
		const auth = async () => ({ token: `token-${++calls}`, expiresAt: new Date(Date.now() + 60 * minute).toISOString() });
		const first = makeState();
		await first.refresh(auth, config);
		mock.timers.tick(55 * minute); await flush();
		assert.equal(calls, 2, "exactly one renewal runs at the margin");
		first.stop();
		mock.timers.tick(60 * minute); await flush();
		assert.equal(calls, 2, "shutdown cancels the pending timer");
		assert.equal(first.currentToken(), null);

		for (const outcome of ["resolve", "reject"] as const) {
			let resolve!: (value: { token: string; expiresAt: string }) => void;
			let reject!: (reason: Error) => void;
			const pending = new Promise<{ token: string; expiresAt: string }>((res, rej) => { resolve = res; reject = rej; });
			const old = makeState();
			let oldCalls = 0;
			const request = old.refresh(() => { oldCalls++; return pending; }, config);
			old.stop();
			const successor = makeState();
			await successor.refresh(auth, config);
			const token = successor.currentToken();
			if (outcome === "resolve") resolve({ token: "obsolete", expiresAt: new Date(Date.now() + 120 * minute).toISOString() });
			else reject(new Error("obsolete failure"));
			await request;
			assert.equal(old.currentToken(), null, "late completion cannot publish a token");
			assert.equal(successor.currentToken(), token, "late completion cannot replace successor state");
			const before = calls;
			mock.timers.tick(55 * minute); await flush();
			assert.equal(calls, before + 1, "only the successor renews");
			assert.equal(oldCalls, 1, "late completion does not schedule a retry");
			successor.stop();
			mock.timers.tick(60 * minute); await flush();
			assert.equal(oldCalls, 1, "late success cannot schedule a later renewal");
		}
		assert.equal(errors.mock.calls.length, 0, "late failure is not reported or retried");
	} finally {
		for (const state of states) state.stop();
		errors.mock.restore();
		mock.timers.reset();
	}
	console.log("ok shutdown and late renewal completion");
}

console.log("\nall tests passed");
