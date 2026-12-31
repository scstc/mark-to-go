import { randomBytes } from 'node:crypto';
import { McpServer } from './server';
import { isRecord, toolNames, validPath } from './tools';
import type { ToolContext, ToolName } from './tools';

interface Preferences {
	enabled: boolean;
	port: number;
	confirm: boolean;
	folder: string;
	disabled: ToolName[];
}

interface LocalStorage {
	load(): unknown;
	save(data: unknown): void;
	getSecret(id: string): string | null;
	setSecret(id: string, value: string): void;
}

export function validPort(port: number): boolean {
	return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

export function clientConfig(format: string, url: string, token: string): string {
	const headers = { Authorization: 'Bearer ' + token };
	if (format === 'codex') return [
		'[mcp_servers.mark_to_go]', 'url = "' + url + '"',
		'http_headers = { Authorization = "' + headers.Authorization + '" }', 'tool_timeout_sec = 180',
	].join('\n');
	const transport = format === 'cursor' ? {} : { type: 'http' };
	return JSON.stringify({ mcpServers: { mark_to_go: { ...transport, url, headers } } }, null, 2);
}

export class McpConnection {
	private server?: McpServer;
	private token = '';
	private secretId = '';
	preferences: Preferences = { enabled: false, port: 27128, confirm: true, folder: '', disabled: ['mark_to_go_upload_image'] };
	running = false;
	private changing = false;

	constructor(private readonly storage: LocalStorage, private readonly version: string,
		private readonly context: (signal: AbortSignal, preferences: Preferences) => ToolContext) {}

	get busy(): boolean { return this.server?.busy ?? false; }
	get url(): string { return 'http://127.0.0.1:' + String(this.preferences.port) + '/mcp'; }

	async restore(): Promise<void> {
		const saved = this.storage.load();
		if (!isRecord(saved) || typeof saved.port !== 'number' || !validPort(saved.port) ||
			typeof saved.folder !== 'string' || (saved.folder && !validPath(saved.folder)) ||
			!Array.isArray(saved.disabled) || !saved.disabled.every(value => toolNames.some(name => name === value))) return;
		this.preferences = { enabled: saved.enabled === true, port: saved.port, folder: saved.folder,
			confirm: saved.confirm !== false, disabled: saved.disabled as ToolName[] };
		if (typeof saved.secretId === 'string' && /^mark-to-go-mcp-[a-f0-9]{16}$/.test(saved.secretId)) {
			this.secretId = saved.secretId;
		}
		if (this.preferences.enabled) await this.start();
	}

	private persist(): void {
		this.storage.save({ ...this.preferences, secretId: this.secretId });
	}

	async configure(changes: Partial<Preferences>, rotate = false): Promise<void> {
		if (this.changing && changes.enabled !== false) throw new Error('Connection is starting');
		const next = { ...this.preferences, ...changes };
		if (!validPort(next.port) || (next.folder && !validPath(next.folder))) throw new Error('Invalid settings');
		this.stop();
		this.preferences = next;
		if (next.enabled || rotate) {
			if (!this.secretId) this.secretId = 'mark-to-go-mcp-' + randomBytes(8).toString('hex');
			if (rotate || !this.readToken()) {
				this.storage.setSecret(this.secretId, 'mtg_' + randomBytes(32).toString('hex'));
			}
		}
		this.persist();
		if (next.enabled) await this.start();
	}

	private readToken(): string {
		const token = this.secretId ? this.storage.getSecret(this.secretId) : null;
		return token && /^mtg_[a-f0-9]{64}$/.test(token) ? token : '';
	}

	private async start(): Promise<void> {
		this.token = this.readToken();
		if (!this.token) throw new Error('Missing credential');
		const preferences = this.preferences;
		const server = new McpServer({ version: this.version, disabled: preferences.disabled,
			token: this.token, context: signal => this.context(signal, preferences) });
		this.server = server;
		this.changing = true;
		try {
			await server.listen(preferences.port);
			this.running = this.server === server;
		} catch (error) {
			server.close();
			if (this.server === server) this.stop();
			throw error;
		} finally {
			this.changing = false;
		}
	}

	config(format: string): string {
		if (!this.running || !this.token) throw new Error('Disconnected');
		return clientConfig(format, this.url, this.token);
	}

	stop(): void {
		this.server?.close();
		this.server = undefined;
		this.running = false;
		this.token = '';
	}
}
