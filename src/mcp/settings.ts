import { Notice } from 'obsidian';
import { clipboard } from 'electron';
import type MarkToGoPlugin from '../main';
import type { SettingRow } from '../settings';
import { validPort } from './connection';
import type { McpConnection } from './connection';
import { toolNames, validPath } from './tools';

export class McpSettings {
	private expanded = false;
	private permissions = false;
	private format = 'codex';

	rows(plugin: MarkToGoPlugin, refresh: () => void): SettingRow[] {
		const t = plugin.t;
		const mcp = plugin.mcp;
		if (!mcp) return [{ name: t('mcpTitle'), desc: t('mcpUpgrade') }];
		const prefs = mcp.preferences;
		const state = mcp.running ? mcp.url : t(prefs.enabled ? 'mcpFailed' : 'mcpOff');
		const rows: SettingRow[] = [{
			name: t('mcpTitle'), desc: t('mcpDescription') + ' ' + state,
			render: setting => {
				setting.settingEl.addClass('mark-to-go-mcp');
				setting.addButton(button => {
					button.buttonEl.setAttribute('aria-expanded', String(this.expanded));
					button.setButtonText(t(this.expanded ? 'mcpCollapse' : 'mcpSetup'))
						.onClick(() => { this.expanded = !this.expanded; refresh(); });
				});
			},
		}];
		if (!this.expanded) return rows;
		const apply = async (...args: Parameters<McpConnection['configure']>) => {
			try {
				await mcp.configure(...args);
				if (args[1]) new Notice(t('mcpRotated'));
			} catch { new Notice(t('mcpFailed')); }
			refresh();
		};
		rows.push({
			name: t('mcpEnable'), desc: t('mcpEnableDesc'),
			render: setting => {
				setting.addToggle(toggle => toggle.setValue(prefs.enabled)
					.onChange(enabled => apply({ enabled })));
			},
		});
		if (mcp.running) {
			const help = () => t(this.format === 'codex' ? 'mcpCodexHelp' : this.format === 'claude' ?
				'mcpClaudeHelp' : this.format === 'cursor' ? 'mcpCursorHelp' : 'mcpJsonHelp') + ' ' + t('mcpConnectDesc');
			rows.push({
				name: t('mcpConnect'), desc: help(),
				render: setting => {
					setting.addDropdown(select => {
						select.selectEl.setAttribute('aria-label', t('mcpConnect'));
						select.addOption('codex', t('mcpCodex')).addOption('claude', t('mcpClaude'))
							.addOption('cursor', 'Cursor').addOption('json', t('mcpJson'))
							.setValue(this.format).onChange(value => {
								this.format = value;
								setting.setDesc(help());
							});
					});
					setting.addButton(button => button.setButtonText(t('mcpCopy')).onClick(() => {
						try {
							clipboard.writeText(mcp.config(this.format));
							new Notice(t('mcpCopied'));
						} catch { new Notice(t('mcpCopyFailed')); }
					}));
				},
			});
		}
		for (const key of ['port', 'folder'] as const) {
			const name = t(key === 'port' ? 'mcpPort' : 'mcpFolder');
			const desc = t(key === 'port' ? 'mcpPortDesc' : 'mcpFolderDesc');
			rows.push({ name, desc, render: setting => {
				let value = String(prefs[key]);
				setting.addText(text => {
					text.inputEl.setAttribute('aria-label', name);
					text.setValue(value).onChange(input => {
						value = input.trim();
						const valid = key === 'port' ? /^\d+$/.test(value) && validPort(Number(value)) : !value || validPath(value);
						text.inputEl.setAttribute('aria-invalid', String(!valid));
						setting.setDesc(valid ? desc : t('mcpInvalid'));
						save.disabled = !valid || value === String(prefs[key]);
					});
				});
				let save: HTMLButtonElement;
				setting.addButton(button => {
					save = button.buttonEl;
					save.disabled = true;
					button.setButtonText(t('mcpApply')).onClick(() => apply(key === 'port' ?
						{ port: Number(value) } : { folder: value }));
				});
			} });
		}
		if (prefs.enabled) rows.push({
			name: t('mcpToken'), desc: t('mcpTokenDesc'), render: setting => {
				let confirm = false;
				setting.addButton(button => button.setButtonText(t('mcpRotate')).onClick(async () => {
					if (confirm) await apply({}, true);
					else { confirm = true; button.setButtonText(t('mcpConfirmRotate')).setCta(); }
				}));
			},
		});
		rows.push({
			name: t('mcpConfirm'), desc: t('mcpConfirmDesc'), render: setting => {
				setting.addToggle(toggle => toggle.setValue(prefs.confirm).onChange(confirm => apply({ confirm })));
			},
		}, {
			name: t('mcpTools'), desc: t('mcpToolsDesc'), render: setting => {
				setting.addButton(button => {
					button.buttonEl.setAttribute('aria-expanded', String(this.permissions));
					button.setButtonText(t(this.permissions ? 'mcpCollapse' : 'mcpSetup'))
						.onClick(() => { this.permissions = !this.permissions; refresh(); });
				});
			},
		});
		if (this.permissions) {
			for (const name of toolNames) rows.push({
				name: t(name), desc: name, render: setting => {
					setting.addToggle(toggle => toggle.setValue(!prefs.disabled.includes(name)).onChange(enabled =>
						apply({ disabled: enabled ? prefs.disabled.filter(key => key !== name) : [...prefs.disabled, name] })));
				},
			});
		}
		return rows;
	}
}
