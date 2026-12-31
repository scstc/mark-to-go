import { MarkdownView, Modal, Setting, TFile } from 'obsidian';
import type { App } from 'obsidian';
import { MarkToGoError } from '../i18n';
import type { Translator } from '../i18n';
import { checkLocalConfiguration } from '../local-configuration';
import type { MarkToGoSettings } from '../settings';
import type { UploadSession } from '../share';
import { IMAGE_EXTENSION } from '../resources';
import { vaultResource } from '../vault-resource';
import { validPath } from './tools';
import type { ToolContext } from './tools';

function approve(app: App, t: Translator, provider: string, paths: string[], signal: AbortSignal): Promise<boolean> {
	if (signal.aborted) return Promise.resolve(false);
	return new Promise(accept => {
		const modal = new Modal(app);
		modal.titleEl.setText(t('mcpApproveTitle'));
		modal.contentEl.createEl('p', { text: t('mcpApproveBody', { count: paths.length, provider }) });
		const list = modal.contentEl.createEl('ul');
		for (const path of paths) list.createEl('li', { text: path });
		let agreed = false;
		const close = () => modal.close();
		new Setting(modal.contentEl)
			.addButton(button => button.setButtonText(t('mcpDeny')).onClick(close))
			.addButton(button => button.setButtonText(t('mcpAllow')).setCta().onClick(() => {
				agreed = true;
				close();
			}));
		modal.onClose = () => {
			signal.removeEventListener('abort', close);
			accept(agreed);
		};
		modal.open();
		signal.addEventListener('abort', close, { once: true });
	});
}

export function createToolContext(
	app: App, base: string, t: Translator, settings: MarkToGoSettings, signal: AbortSignal,
	permissions: { confirm: boolean; folder: string }, readLatest: (file: TFile) => Promise<string>,
	uploader: { secret: string; open(): Promise<UploadSession> },
): ToolContext {
	const provider = settings.uploadProvider;
	const check = (path: string) => {
		if (signal.aborted) throw new MarkToGoError('cancelled');
		if (!validPath(path) || (permissions.folder && !path.startsWith(permissions.folder + '/'))) {
			throw new MarkToGoError('outsideVault');
		}
	};
	const image = async (file: TFile | null) => {
		if (!file || !IMAGE_EXTENSION.test(file.path)) return null;
		check(file.path);
		return vaultResource(base, file.path, true);
	};
	return {
		provider, signal,
		// getActiveFile() can fall back to a previous note when a non-note tab is active.
		activeNotePath: () => app.workspace.getActiveViewOfType(MarkdownView)?.file?.path ?? null,
		async status() {
			const items = await checkLocalConfiguration(settings, undefined, () => Boolean(uploader.secret.trim()));
			return items.filter(item => item.id !== 'output' && item.id !== 'fileClipboard')
				.every(item => item.status === 'ok');
		},
		async read(path) {
			check(path);
			const file = app.vault.getAbstractFileByPath(path);
			if (!(file instanceof TFile) || !await vaultResource(base, path, true) || file.path !== path) {
				throw new MarkToGoError('mcpNoteUnavailable');
			}
			return readLatest(file);
		},
		resolve: (target, source) => image(app.metadataCache.getFirstLinkpathDest(target, source)),
		image(path) {
			const file = app.vault.getAbstractFileByPath(path);
			return image(file instanceof TFile && file.path === path ? file : null);
		},
		async openUploader(paths) {
			if (permissions.confirm && !await approve(app, t, provider, paths, signal)) throw new MarkToGoError('cancelled');
			if (signal.aborted) throw new MarkToGoError('cancelled');
			return uploader.open();
		},
	};
}
