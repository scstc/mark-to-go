import { addIcon, FileSystemAdapter, getLanguage, MarkdownView, Notice, Plugin, removeIcon, requireApiVersion, TFile } from 'obsidian';
import icon from '../assets/icon-monochrome.svg';
import { resolve } from 'node:path';
import { vaultResource } from './vault-resource';
import { McpConnection } from './mcp/connection';
import { createToolContext } from './mcp/context';
import { clipboard, remote } from 'electron';
import { DEFAULT_SETTINGS, loadSettings, MarkToGoSettingTab } from './settings';
import type { MarkToGoSettings } from './settings';
import { expandHome } from './piclist';
import { createCachedUploader } from './cached-uploader';
import { createOssUploader } from './oss-uploader';
import { createS3Uploader } from './s3-uploader';
import { UPLOAD_CACHE_FILE, UploadCache } from './upload-cache';
import { saveMarkdown } from './export';
import { shareMarkdown } from './share';
import type { Resource } from './share';
import { ShareResultModal } from './result-modal';
import { createTranslator, localizeError, resolveLanguage, MarkToGoError } from './i18n';
import type { LanguageSetting, Translator } from './i18n';
import type { Command } from 'obsidian';
import { ClipboardCoordinator } from './clipboard-coordinator';
import { AssistantNotice } from './assistant-notice';
import type { AssistantState } from './assistant';

export default class MarkToGoPlugin extends Plugin {
	settings: MarkToGoSettings = { ...DEFAULT_SETTINGS };
	private readonly pending = new Map<string, AbortController>();
	mcp?: McpConnection;
	private stopped = false;
	private uploadCache!: UploadCache;
	private shareCommand?: Command;
	private readonly clipboard = new ClipboardCoordinator();
	private readonly results = new Set<ShareResultModal>();
	private readonly notices = new Set<AssistantNotice>();

	get t(): Translator {
		const appLanguage = requireApiVersion('1.8.7') ? getLanguage() : document.documentElement.lang || 'en';
		return createTranslator(resolveLanguage(this.settings.language, appLanguage));
	}

	async onload(): Promise<void> {
		this.stopped = false;
		addIcon(this.manifest.id, icon);
		this.register(() => removeIcon(this.manifest.id));
		this.settings = loadSettings(await this.loadData() as Partial<MarkToGoSettings> | null);
		const adapter = this.app.vault.adapter;
		if (!(adapter instanceof FileSystemAdapter)) throw new MarkToGoError('desktopRequired');
		this.uploadCache = new UploadCache(resolve(adapter.getBasePath(), UPLOAD_CACHE_FILE));
		try {
			await this.uploadCache.initialize();
		} catch {
			new Notice(this.t('cacheInitializeFailed'), 12000);
		}
		if (this.stopped) return;
		if (requireApiVersion('1.11.4')) {
			const key = this.manifest.id + '-mcp';
			const secrets = this.app.secretStorage;
			this.mcp = new McpConnection({
				load: () => this.app.loadLocalStorage(key) as unknown,
				save: data => this.app.saveLocalStorage(key, data),
				getSecret: id => secrets.getSecret(id),
				setSecret: (id, value) => secrets.setSecret(id, value),
			}, this.manifest.version, (signal, permissions) => {
				const settings = { ...this.settings };
				return createToolContext(this.app, adapter.getBasePath(), this.t, settings, signal, permissions,
					file => this.readLatest(file), this.prepareUploader(settings, signal));
			});
			try { await this.mcp.restore(); }
			catch { if (!this.stopped) new Notice(this.t('mcpFailed')); }
		}
		if (this.stopped) return;
		this.addSettingTab(new MarkToGoSettingTab(this.app, this));
		this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
			if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'md') return;
			menu.addItem((item) => item.setTitle(this.t('menuAction')).setIcon(this.manifest.id)
				.setDisabled(this.pending.has(file.path))
				.onClick(() => this.share(file)));
		}));
		this.shareCommand = this.addCommand({
			id: 'share-note',
			icon: this.manifest.id,
			name: this.t('commandAction'),
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!file || file.extension.toLowerCase() !== 'md') return false;
				if (!checking) void this.share(file);
				return true;
			},
		});
	}

	onunload(): void {
		this.stopped = true;
		this.mcp?.stop();
		this.clipboard.dispose();
		for (const modal of this.results) modal.close();
		this.results.clear();
		for (const notice of this.notices) notice.hide();
		this.notices.clear();
		for (const controller of this.pending.values()) controller.abort();
		this.pending.clear();
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	async setLanguage(language: LanguageSetting): Promise<void> {
		this.settings.language = language;
		await this.saveSettings();
		if (this.shareCommand) this.shareCommand.name = this.manifest.name + ': ' + this.t('commandAction');
	}

	get isSharing(): boolean {
		return this.pending.size > 0 || Boolean(this.mcp?.busy);
	}

	async clearUploadCache(): Promise<void> {
		if (this.isSharing) throw new MarkToGoError('clearWhileSharing');
		await this.uploadCache.clear();
	}

	private showAssistantNotice(message: string, state: AssistantState, duration = 0): AssistantNotice {
		const notice = new AssistantNotice(this.t, message, state, duration, () => this.notices.delete(notice));
		this.notices.add(notice);
		return notice;
	}

	private async readLatest(file: TFile): Promise<string> {
		const active = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (active?.file?.path === file.path) return active.editor.getValue();
		let content: string | undefined;
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (content === undefined && leaf.view instanceof MarkdownView && leaf.view.file?.path === file.path) {
				content = leaf.view.editor.getValue();
			}
		});
		return content ?? await this.app.vault.cachedRead(file);
	}

	private async resolveImage(target: string, source: TFile): Promise<Resource | null> {
		const file = this.app.metadataCache.getFirstLinkpathDest(target, source.path);
		if (!(file instanceof TFile)) return null;
		const adapter = this.app.vault.adapter;
		if (!(adapter instanceof FileSystemAdapter)) throw new MarkToGoError('desktopRequired');
		return vaultResource(adapter.getBasePath(), file.path);
	}

	private prepareUploader(settings: MarkToGoSettings, signal: AbortSignal) {
		// Snapshot the credential with the settings; validate it only if local images need uploading.
		let secret = '';
		if (requireApiVersion('1.11.4')) {
			if (settings.uploadProvider === 'oss') secret = this.app.secretStorage.getSecret(settings.ossSecretName) ?? '';
			if (settings.uploadProvider === 's3') secret = this.app.secretStorage.getSecret(settings.s3SecretName) ?? '';
		}
		let cacheWarningShown = false;
		return {
			secret,
			open: async () => {
				const warn = (): void => {
					if (!this.stopped && !cacheWarningShown) {
						cacheWarningShown = true;
						new Notice(this.t('cacheWarning'), 12000);
					}
				};
				if (settings.uploadProvider === 'oss' || settings.uploadProvider === 's3') {
					if (requireApiVersion('1.11.4')) {
						return settings.uploadProvider === 's3'
							? createS3Uploader(settings, secret, this.uploadCache, warn, signal)
							: createOssUploader(settings, secret, this.uploadCache, warn, signal);
					}
					throw new MarkToGoError(settings.uploadProvider === 's3' ? 's3UpgradeRequired' : 'ossUpgradeRequired');
				}
				return createCachedUploader(settings, this.uploadCache, warn, signal);
			},
		};
	}

	async share(file: TFile): Promise<void> {
		const key = file.path;
		if (this.pending.has(key) || this.stopped) return;
		const ticket = this.clipboard.claim();
		const controller = new AbortController();
		this.pending.set(key, controller);
		let notice: AssistantNotice | undefined;
		try {
			notice = this.showAssistantNotice(this.t('preparing'), 'checking');
			const settings = { ...this.settings };
			const name = file.name;
			const uploader = this.prepareUploader(settings, controller.signal);
			const result = await shareMarkdown(await this.readLatest(file), {
				translate: this.t,
				resolve: (target) => this.resolveImage(target, file),
				openUploader: uploader.open,
				copy: (content) => this.clipboard.write(ticket, async () => {
					notice?.updateMessage(this.t('copying'));
					clipboard.writeText(content);
				}),
				stage: (stage) => { if (!this.stopped) notice?.setStage(stage); },
				progress: (message) => { if (!this.stopped) notice?.updateMessage(message); },
				signal: controller.signal,
			});
			if (this.stopped) return;
			const modal = new ShareResultModal(this.app, result, name, this.t, async () => {
				const directory = settings.outputDirectory.trim()
					? expandHome(settings.outputDirectory.trim()) : remote?.app.getPath('downloads');
				if (!directory) throw new MarkToGoError('downloadsMissing');
				try {
					return await saveMarkdown(directory, name, result.content);
				} catch {
					throw new MarkToGoError('saveFailed', { uploaded: result.uploaded });
				}
			}, this.clipboard, Boolean(settings.outputDirectory.trim()), () => this.results.delete(modal));
			this.results.add(modal);
			modal.open();
		} catch (error) {
			if (!this.stopped) {
				const message = localizeError(error, this.t);
				try { this.showAssistantNotice(message, 'error', 12000); }
				catch { new Notice(message, 12000); }
			}
		} finally {
			this.pending.delete(key);
			notice?.hide();
		}
	}
}
