import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { MarkToGoError } from '../i18n';
import { assistantInstructions, callTool, InvalidArguments, isRecord, listTools, toolNames } from './tools';
import type { ToolContext, ToolName } from './tools';

const legacy = ['2025-11-25', '2025-06-18', '2025-03-26'];
const modern = '2026-07-28';
const versions = [modern, ...legacy];
const maxBytes = 1024 * 1024;

interface Options {
	token: string;
	version: string;
	disabled: ToolName[];
	context(signal: AbortSignal): ToolContext;
}

function reply(response: ServerResponse, status: number, body?: unknown): void {
	if (response.destroyed || response.writableEnded) return;
	if (body !== undefined) response.setHeader('Content-Type', 'application/json');
	response.writeHead(status, { 'Cache-Control': 'no-store', Connection: 'close' });
	response.end(body === undefined ? undefined : JSON.stringify(body));
}

/** Single-exchange Streamable HTTP. No session, server push or background listener outside the vault. */
export class McpServer {
	private readonly sockets = new Set<Socket>();
	private readonly server = createServer((request, response) => {
		void this.handle(request, response).catch(() => reply(response, 500));
	});
	private active?: { id: string | number; controller: AbortController };
	private closed = false;

	constructor(private readonly options: Options) {
		this.server.maxConnections = 16;
		this.server.headersTimeout = 10000;
		this.server.requestTimeout = 15000;
		this.server.on('connection', socket => {
			this.sockets.add(socket);
			socket.once('close', () => this.sockets.delete(socket));
		});
	}

	get busy(): boolean { return Boolean(this.active); }

	listen(port: number): Promise<number> {
		return new Promise((accept, reject) => {
			this.server.on('error', reject);
			this.server.listen(port, '127.0.0.1', () => {
				const address = this.server.address();
				if (this.closed || !address || typeof address === 'string') {
					this.server.close();
					reject(new Error('Listener closed'));
				} else accept(address.port);
			});
		});
	}

	close(): void {
		this.closed = true;
		this.active?.controller.abort();
		if (this.server.listening) this.server.close();
		for (const socket of this.sockets) socket.destroy();
	}

	private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const host = '127.0.0.1:' + String(req.socket.localPort);
		const headers = req.headers;
		if (this.closed || headers.host !== host || (headers.origin !== undefined && headers.origin !== 'http://' + host)) {
			return reply(res, 403);
		}
		if (req.url !== '/mcp') return reply(res, 404);
		const actual = Buffer.from(headers.authorization ?? '');
		const expected = Buffer.from('Bearer ' + this.options.token);
		if (!this.options.token || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
			res.setHeader('WWW-Authenticate', 'Bearer');
			return reply(res, 401);
		}
		if (req.method !== 'POST') {
			res.setHeader('Allow', 'POST');
			return reply(res, 405);
		}
		if (headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return reply(res, 415);
		if (Number(headers['content-length']) > maxBytes) return reply(res, 413);
		const chunks: Buffer[] = [];
		let size = 0;
		for await (const chunk of req) {
			const bytes = chunk as Buffer;
			size += bytes.length;
			if (size > maxBytes) return reply(res, 413);
			chunks.push(bytes);
		}
		if (this.closed || res.destroyed) return;
		let body: unknown;
		try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
		catch { return reply(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
		if (!isRecord(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string' ||
			(body.id !== undefined && typeof body.id !== 'string' && typeof body.id !== 'number') ||
			(body.params !== undefined && !isRecord(body.params))) {
			return reply(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } });
		}
		const { id, method } = body;
		const params = body.params ?? {};
		const message = { jsonrpc: '2.0', id };
		const fail = (code: number, text: string, status = 200, data?: unknown) =>
			reply(res, status, { ...message, error: { code, message: text, data } });
		const protocol = headers['mcp-protocol-version'];
		const metaVersion = isRecord(params._meta) ? params._meta['io.modelcontextprotocol/protocolVersion'] : undefined;
		if (protocol !== undefined && (typeof protocol !== 'string' || !versions.includes(protocol))) {
			return fail(-32022, 'Unsupported protocol version', 400, { supported: versions, requested: protocol });
		}
		if ((protocol === modern || metaVersion !== undefined) && (protocol !== metaVersion ||
			headers['mcp-method'] !== method || (method === 'tools/call' && headers['mcp-name'] !== params.name))) {
			return fail(-32020, 'Header mismatch', 400);
		}
		if (id === undefined) {
			if (!method.startsWith('notifications/')) return reply(res, 400);
			if (method === 'notifications/cancelled' && this.active && this.active.id === params.requestId) {
				this.active.controller.abort();
			}
			return reply(res, 202);
		}
		const serverInfo = { name: 'mark-to-go', version: this.options.version };
		const capabilities = { tools: {} };
		const cache = { ttlMs: 0, cacheScope: 'private' };
		const ok = (result: object) => reply(res, 200, { ...message, result: protocol === modern ?
			{ ...result, _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo } } : result });
		switch (method) {
			case 'initialize': {
				const requested = params.protocolVersion;
				return ok({ protocolVersion: typeof requested === 'string' && legacy.includes(requested) ? requested : legacy[0],
					capabilities, serverInfo, instructions: assistantInstructions(this.options.disabled) });
			}
			case 'server/discover': return ok({ ...cache, supportedVersions: versions, capabilities, serverInfo,
				instructions: assistantInstructions(this.options.disabled) });
			case 'ping': return ok({});
			case 'tools/list': return ok({ ...cache, tools: listTools(this.options.disabled) });
			case 'tools/call': break;
			default: return fail(-32601, 'Method not found', protocol === modern ? 404 : 200);
		}
		const name = toolNames.find(key => key === params.name);
		if (!name || this.options.disabled.includes(name)) return fail(-32602, 'Tool unavailable');
		const toolError = (text: string) => ok({ isError: true, content: [{ type: 'text', text }] });
		if (this.active) return toolError('busy');
		const controller = new AbortController();
		this.active = { id, controller };
		const abort = () => controller.abort();
		res.once('close', abort);
		try {
			const result = await callTool(name, params.arguments === undefined ? {} : params.arguments,
				this.options.context(controller.signal));
			if (controller.signal.aborted) return toolError('cancelled');
			return ok({ content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result });
		} catch (error) {
			if (error instanceof InvalidArguments) return fail(-32602, 'Invalid tool arguments or oversized note');
			return toolError(error instanceof MarkToGoError ? error.key : 'operationFailed');
		} finally {
			res.off('close', abort);
			this.active = undefined;
		}
	}
}
