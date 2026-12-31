import { collectImages, replaceImages, validateImageUrl } from './resources';
import { createTranslator, MarkToGoError } from './i18n';
import type { Translator } from './i18n';
import type { ClipboardOutcome } from './clipboard-coordinator';

export interface Resource {
	key: string;
	path: string;
}

export interface UploadSession {
	stats?: { uploaded: number; reused: number };
	upload(path: string): Promise<string>;
	close(): Promise<void>;
}

export type ShareStage = 'checking' | 'uploading' | 'copying';

export interface ShareDependencies {
	translate?: Translator;
	resolve(target: string): Promise<Resource | null>;
	openUploader(paths: string[]): Promise<UploadSession>;
	copy(content: string): Promise<ClipboardOutcome>;
	progress(message: string): void;
	stage?(stage: ShareStage): void;
	signal?: AbortSignal;
}

export interface ShareResult {
	content: string;
	uploaded: number;
	reused: number;
	clipboardStatus: ClipboardOutcome | 'failed';
}

export async function inspectImages(content: string, resolve: ShareDependencies['resolve'], signal?: AbortSignal) {
	const references = collectImages(content);
	const resources = new Map<string, Resource>();
	const keys = new Map<string, string>();
	const missing: string[] = [];
	for (const reference of references) {
		if (signal?.aborted) throw new MarkToGoError('cancelled');
		const resource = await resolve(reference.target);
		if (!resource) missing.push(reference.target);
		else {
			keys.set(reference.target, resource.key);
			resources.set(resource.key, resource);
		}
	}
	return { references, resources, keys, missing: [...new Set(missing)] };
}

export async function convertMarkdown(content: string, deps: Omit<ShareDependencies, 'copy'>) {
	const t = deps.translate ?? createTranslator('zh');
	const checkCancelled = (): void => {
		if (deps.signal?.aborted) throw new MarkToGoError('cancelled');
	};
	checkCancelled();
	deps.stage?.('checking');
	deps.progress(t('checking'));
	const { references, resources, keys, missing } = await inspectImages(content, deps.resolve, deps.signal);
	if (missing.length) throw new MarkToGoError('missingImages', { paths: missing.join(', ') });
	const urls = new Map<string, string>();
	let uploaded = 0;
	let reused = 0;
	if (resources.size) {
		checkCancelled();
		deps.stage?.('uploading');
		const uploader = await deps.openUploader([...resources.keys()]);
		try {
			for (const [key, resource] of resources) {
				checkCancelled();
				deps.progress(t('processing', { current: urls.size + 1, total: resources.size }));
				try {
					urls.set(key, validateImageUrl(await uploader.upload(resource.path)));
				} catch (error) {
					if (deps.signal?.aborted) throw new MarkToGoError('cancelled');
					throw new MarkToGoError('uploadFailed', { path: key, completed: urls.size, total: resources.size }, error);
				}
			}
			uploaded = uploader.stats?.uploaded ?? urls.size;
			reused = uploader.stats?.reused ?? 0;
		} finally {
			await uploader.close();
		}
	}
	checkCancelled();
	const exported = replaceImages(content, references, (reference) => {
		const key = keys.get(reference.target);
		const url = key === undefined ? undefined : urls.get(key);
		if (!url) throw new MarkToGoError('incompleteResults');
		return url;
	});
	return { content: exported, uploaded, reused };
}

export async function shareMarkdown(content: string, deps: ShareDependencies): Promise<ShareResult> {
	const result = await convertMarkdown(content, deps);
	if (deps.signal?.aborted) throw new MarkToGoError('cancelled');
	let clipboardStatus: ShareResult['clipboardStatus'];
	try {
		deps.stage?.('copying');
		clipboardStatus = await deps.copy(result.content);
	} catch {
		clipboardStatus = 'failed';
	}
	return { ...result, clipboardStatus };
}
