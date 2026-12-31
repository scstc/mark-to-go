import assert from 'node:assert/strict';
import { test } from 'node:test';
import { request } from 'node:http';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clientConfig, McpConnection } from '../src/mcp/connection.ts';
import { McpServer } from '../src/mcp/server.ts';
import { callTool, InvalidArguments, listTools } from '../src/mcp/tools.ts';
import type { ToolContext } from '../src/mcp/tools.ts';
import { vaultResource } from '../src/vault-resource.ts';

const token = 'qa-local-only';
const auth = { Authorization: 'Bearer ' + token };
const headers = { ...auth, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };

function fixture(signal = new AbortController().signal) {
	const opened: string[][] = [];
	const closed: boolean[] = [];
	const context: ToolContext = {
		provider: 'piclist', signal,
		status: () => Promise.resolve(true),
		activeNotePath: () => 'Posts/当前.md',
		read: () => Promise.resolve('![[image.png]]\n![[image.png]]'),
		resolve: target => Promise.resolve(target === 'image.png' ? { key: 'img/image.png', path: '/private/image.png' } : null),
		image: path => Promise.resolve({ key: path, path: '/private/' + path }),
		openUploader: paths => {
			opened.push(paths);
			return Promise.resolve({
				upload: () => Promise.resolve('https://cdn.example.test/shared.png'),
				close: () => { closed.push(true); return Promise.resolve(); },
			});
		},
	};
	return { context, opened, closed };
}

function exchange(url: string, extra: Record<string, string> = {}, body?: string) {
	return new Promise<{ status: number | undefined; text: string }>((accept, reject) => {
		const req = request(url, { method: body ? 'POST' : 'GET', headers: { ...headers, ...extra } }, response => {
			let text = '';
			response.setEncoding('utf8');
			response.on('data', (part: string) => { text += part; });
			response.on('end', () => accept({ status: response.statusCode, text }));
			response.on('error', reject);
		});
		req.on('error', reject);
		req.end(body);
	});
}

function post(url: string, method: string, params: object = {}, extra: Record<string, string> = {}, id: number | null = 1) {
	return exchange(url, extra, JSON.stringify({ jsonrpc: '2.0', method, params, id: id ?? undefined }));
}

void test('Codex gets TOML and HTTP authorization, JSON clients receive their own transport syntax', () => {
	const url = 'http://127.0.0.1:27128/mcp';
	const codex = clientConfig('codex', url, token);
	assert.ok(codex.startsWith('[mcp_servers.mark_to_go]\nurl = "' + url + '"'));
	assert.ok(codex.includes('http_headers = { Authorization = "Bearer ' + token + '" }'));
	assert.ok(!codex.includes('mcpServers'));
	for (const format of ['claude', 'cursor', 'json']) {
		assert.deepEqual(JSON.parse(clientConfig(format, url, token)), {
			mcpServers: { mark_to_go: { ...(format === 'cursor' ? {} : { type: 'http' }), url, headers: auth } },
		});
	}
});

void test('analysis never uploads and export deduplicates the approved paths without exposing local paths', async () => {
	const f = fixture();
	assert.deepEqual(await callTool('mark_to_go_status', {}, f.context), { provider: 'piclist', configured: true });
	const args = { path: 'note.md' };
	assert.deepEqual(await callTool('mark_to_go_analyze', args, f.context),
		{ references: 2, images: ['img/image.png'], missing: [] });
	await assert.rejects(callTool('mark_to_go_convert', { markdown: '![[image.png]] ![[missing.png]]' }, f.context));
	assert.equal(f.opened.length, 0);
	const result = await callTool('mark_to_go_export', args, f.context);
	assert.deepEqual(result, { provider: 'piclist', uploaded: 1, reused: 0,
		content: '![image](https://cdn.example.test/shared.png)\n![image](https://cdn.example.test/shared.png)' });
	assert.deepEqual(f.opened, [['img/image.png']]);
	assert.deepEqual(await callTool('mark_to_go_upload_image', { path: '图.png' }, f.context),
		{ provider: 'piclist', url: 'https://cdn.example.test/shared.png', uploaded: 1, reused: 0 });
	assert.equal(f.closed.length, 2);
});

void test('explicit paths and input schemas limit which data can reach a tool', async () => {
	const { context } = fixture();
	context.read = () => assert.fail('Invalid paths must be rejected before reading');
	for (const path of ['../one.md', 'd:/one.md', 'one.md/../two.md', '/one.md', '.private/one.md', 'a\\b.md', 'a.png', '']) {
		await assert.rejects(callTool('mark_to_go_export', { path }, context), InvalidArguments);
	}
	await assert.rejects(callTool('mark_to_go_convert', { markdown: '# draft', confirm: false }, context), InvalidArguments);
	await assert.rejects(callTool('mark_to_go_upload_image', { path: 'vault.md' }, context), InvalidArguments);
	await assert.rejects(callTool('mark_to_go_convert', {}, context), InvalidArguments);
});

void test('share this note uses the active note once and hosts its images without a separate upload command', async () => {
	const { context, opened } = fixture();
	let active = 'Posts/当前.md';
	context.activeNotePath = () => active;
	context.read = path => {
		assert.equal(path, 'Posts/当前.md');
		active = 'Another.md';
		return Promise.resolve('![[image.png]]');
	};
	context.resolve = (target, source) => {
		assert.equal(source, 'Posts/当前.md', 'Switching tabs must not change how relative links are resolved');
		return Promise.resolve({ key: 'Posts/' + target, path: '/private/' + target });
	};
	assert.deepEqual(await callTool('mark_to_go_export', {}, context), {
		path: 'Posts/当前.md', provider: 'piclist', uploaded: 1, reused: 0,
		content: '![image](https://cdn.example.test/shared.png)',
	});
	assert.deepEqual(opened, [['Posts/image.png']]);
});

void test('analysis of this note stays read-only and explicit targets never use the active tab', async () => {
	const { context, opened } = fixture();
	assert.deepEqual(await callTool('mark_to_go_analyze', {}, context),
		{ path: 'Posts/当前.md', references: 2, images: ['img/image.png'], missing: [] });
	context.activeNotePath = () => assert.fail('An explicit target must not read the active note');
	context.read = path => {
		assert.equal(path, 'Other.md');
		return Promise.resolve('# Other');
	};
	await callTool('mark_to_go_export', { path: 'Other.md' }, context);
	await callTool('mark_to_go_convert', { markdown: '# Draft' }, context);
	assert.deepEqual(opened, []);
});

void test('missing active notes and invalid inputs cannot fall back to an unrelated note', async () => {
	const { context, opened } = fixture();
	context.activeNotePath = () => null;
	context.read = () => assert.fail('No note should be read');
	for (const name of ['mark_to_go_export', 'mark_to_go_analyze'] as const) {
		await assert.rejects(callTool(name, {}, context), { key: 'mcpNoActiveNote' });
		await assert.rejects(callTool(name, { path: null }, context), InvalidArguments);
	}
	await assert.rejects(callTool('mark_to_go_upload_image', {}, context), InvalidArguments);
	assert.deepEqual(opened, []);
});

void test('both MCP discovery methods guide assistants to the available tools for sharing and checks', async t => {
	const server = new McpServer({ token, version: '1', disabled: ['mark_to_go_convert'],
		context: signal => fixture(signal).context });
	t.after(() => server.close());
	const url = 'http://127.0.0.1:' + String(await server.listen(0)) + '/mcp';
	const init = await post(url, 'initialize', { protocolVersion: '2025-11-25' });
	const version = '2026-07-28';
	const discover = await post(url, 'server/discover', { _meta: {
		'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {},
	} }, { 'MCP-Protocol-Version': version, 'Mcp-Method': 'server/discover' });
	for (const response of [init, discover]) {
		const { result } = JSON.parse(response.text) as { result: { instructions: string } };
		assert.match(result.instructions, /分享这篇笔记.*mark_to_go_export/);
		assert.match(result.instructions, /mark_to_go_analyze/);
		assert.doesNotMatch(result.instructions, /mark_to_go_convert/);
	}
	const tools = listTools([]);
	for (const name of ['mark_to_go_export', 'mark_to_go_analyze']) {
		const tool = tools.find(entry => entry.name === name);
		assert.deepEqual(tool?.inputSchema.required, []);
		assert.match(tool?.description ?? '', /active note/);
	}
	assert.deepEqual(tools.find(entry => entry.name === 'mark_to_go_upload_image')?.inputSchema.required, ['path']);
	const result = await post(url, 'tools/call', { name: 'mark_to_go_export' });
	assert.match(result.text, /"path":"Posts\/当前.md"/);
});

void test('directory aliases cannot redirect assistant access outside an authorized folder', async t => {
	const base = await mkdtemp(join(tmpdir(), 'mtg-test-'));
	t.after(() => rm(base, { recursive: true, force: true }));
	await mkdir(join(base, 'private'));
	await writeFile(join(base, 'private', 'note.md'), 'example');
	await symlink(join(base, 'private'), join(base, 'allowed'), 'junction');
	assert.equal((await vaultResource(base, 'private/note.md', true))?.key, 'private/note.md');
	await assert.rejects(vaultResource(base, 'allowed/note.md', true), { key: 'outsideVault' });
});

void test('loopback HTTP enforces auth, origin and tool permissions before invoking any handler', async t => {
	let contexts = 0;
	const server = new McpServer({ token, version: '1', disabled: ['mark_to_go_upload_image'],
		context: signal => { contexts++; return fixture(signal).context; } });
	t.after(() => server.close());
	const url = 'http://127.0.0.1:' + String(await server.listen(0)) + '/mcp';
	assert.equal((await post(url, 'ping', {}, { Authorization: '' })).status, 401);
	assert.equal((await post(url, 'ping', {}, { Origin: 'https://example.org' })).status, 403);
	assert.equal((await exchange(url, { Host: 'example.org' })).status, 403);
	assert.equal((await exchange(url)).status, 405);
	const init = await post(url, 'initialize', { protocolVersion: '2025-11-25' });
	assert.equal((JSON.parse(init.text) as { result: { protocolVersion: string } }).result.protocolVersion, '2025-11-25');
	assert.equal((await post(url, 'notifications/initialized', {}, {}, null)).status, 202);
	const tools = await post(url, 'tools/list');
	assert.ok(!tools.text.includes('mark_to_go_upload_image'));
	const disabled = await post(url, 'tools/call', { name: 'mark_to_go_upload_image', arguments: { path: 'a.png' } });
	assert.match(disabled.text, /-32602/);
	const version = '2026-07-28';
	const meta = { 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {} };
	const modern = { 'MCP-Protocol-Version': version, 'Mcp-Method': 'tools/call', 'Mcp-Name': 'mark_to_go_status' };
	assert.equal((await post(url, 'tools/call', { _meta: meta, name: 'mark_to_go_export' }, modern)).status, 400);
	assert.equal(contexts, 0);
	const result = await post(url, 'tools/call', { _meta: meta, name: 'mark_to_go_status' }, modern);
	assert.match(result.text, /"configured":true/);
	assert.equal(contexts, 1);
});

void test('unload cancels in-progress requests and closes the port', async () => {
	let started!: () => void;
	const pending = new Promise<void>(accept => { started = accept; });
	let cancelled = false;
	const server = new McpServer({ token, version: '1', disabled: [], context: signal => ({
		...fixture(signal).context,
		read: () => new Promise(accept => {
			signal.addEventListener('abort', () => { cancelled = true; accept('# Stopped'); }, { once: true });
			started();
		}),
	}) });
	const url = 'http://127.0.0.1:' + String(await server.listen(0)) + '/mcp';
	const task = post(url, 'tools/call', { name: 'mark_to_go_export', arguments: { path: 'test.md' } });
	await pending;
	server.close();
	assert.ok(cancelled);
	await assert.rejects(task);
	await assert.rejects(post(url, 'ping'));
});

void test('credentials stay out of local preferences, rotate immediately, and restore per vault', async t => {
	let saved: unknown;
	const secrets = new Map<string, string>();
	const storage = { load: () => saved, save: (data: unknown) => { saved = data; },
		getSecret: (key: string) => secrets.get(key) ?? null,
		setSecret: (key: string, value: string) => { secrets.set(key, value); } };
	const make = () => new McpConnection(storage, '1', signal => fixture(signal).context);
	const probe = new McpServer({ token, version: '1', disabled: [], context: signal => fixture(signal).context });
	const port = await probe.listen(0);
	t.after(() => probe.close());
	const conn = make();
	t.after(() => conn.stop());
	await conn.restore();
	assert.equal(conn.running, false);
	assert.equal(conn.preferences.confirm, true);
	await assert.rejects(conn.configure({ enabled: true, port }));
	assert.equal(conn.running, false, 'Port collisions must not redirect to another server');
	assert.throws(() => conn.config('codex'));
	probe.close();
	await conn.configure({ enabled: true, port });
	const old = [...secrets.values()][0]!;
	assert.ok(!JSON.stringify(saved).includes(old));
	await conn.configure({}, true);
	assert.equal((await post(conn.url, 'ping', {}, { Authorization: 'Bearer ' + old })).status, 401);
	const template = conn.config('codex');
	conn.stop();
	const restored = make();
	t.after(() => restored.stop());
	await restored.restore();
	assert.equal(restored.config('codex'), template);
	await restored.configure({ enabled: false });
	assert.equal(restored.running, false);
});
