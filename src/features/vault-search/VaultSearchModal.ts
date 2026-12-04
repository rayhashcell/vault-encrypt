import { App, Modal, Notice, setIcon, TFile, type TFolder } from 'obsidian';
import type { Translator } from '../../i18n.ts';
import { RESULT_LIMIT, searchVault, type SearchHit } from './searchVault.ts';

// Obsidian uses this core plugin action when revealing a breadcrumb folder.
type AppWithFileExplorer = App & {
	internalPlugins: {
		getEnabledPluginById(id: 'file-explorer'): { revealInFolder(target: TFile | TFolder): Promise<void> } | null;
	};
};

function showMatch(el: HTMLElement, hit: SearchHit): void {
	el.appendText(hit.before);
	el.createEl('mark', { text: hit.match });
	el.appendText(hit.after);
}

export class VaultSearchModal extends Modal {
	private timer?: number;
	private search?: AbortController;
	private rows: { target: TFile | TFolder; el: HTMLElement }[] = [];
	private selected = -1;
	private input: HTMLInputElement;
	private list: HTMLElement;
	private status: HTMLElement;

	constructor(app: App, private readonly t: Translator) {
		super(app);
		this.modalEl.removeClass('modal');
		this.modalEl.addClass('prompt', 'vault-encrypt-search');
		this.modalEl.setAttribute('aria-label', t('search.command'));
		for (const [key, step] of [['ArrowDown', 1], ['ArrowUp', -1]] as const) {
			this.scope.register([], key, event => {
				if (event.isComposing || event.keyCode === 229) return;
				this.select(this.selected + step);
				return false;
			});
		}
		this.scope.register([], 'Enter', event => {
			if (event.isComposing || event.keyCode === 229) return;
			const row = this.rows[this.selected];
			if (row) void this.openResult(row.target);
			return false;
		});
	}

	override onOpen(): void {
		this.modalEl.empty();
		const bar = this.modalEl.createDiv({ cls: 'prompt-input-container' });
		const icon = bar.createSpan({ cls: 'vault-encrypt-search-icon', attr: { 'aria-hidden': 'true' } });
		setIcon(icon, 'search');
		this.input = bar.createEl('input', { cls: 'prompt-input', type: 'text', placeholder: this.t('search.placeholder') });
		this.input.setAttribute('aria-label', this.t('search.placeholder'));
		this.input.setAttribute('role', 'combobox');
		this.input.setAttribute('aria-autocomplete', 'list');
		this.input.setAttribute('aria-controls', 'vault-encrypt-search-results');
		this.input.autocomplete = 'off';
		this.input.spellcheck = false;
		const closeButton = bar.createEl('button', {
			cls: 'clickable-icon vault-encrypt-search-close',
			attr: { 'aria-label': this.t('search.close') },
		});
		setIcon(closeButton, 'x');
		closeButton.addEventListener('click', () => this.close());
		this.list = this.modalEl.createDiv({
			cls: 'prompt-results vault-encrypt-search-results',
			attr: { id: 'vault-encrypt-search-results', role: 'listbox', 'aria-label': this.t('search.command') },
		});
		this.status = this.modalEl.createDiv({ cls: 'vault-encrypt-search-status', attr: { role: 'status' } });
		this.input.addEventListener('input', () => this.updateQuery());
		this.updateQuery();
		this.input.focus();
	}

	private updateQuery(): void {
		this.cancelSearch();
		this.rows = [];
		this.selected = -1;
		this.list.empty();
		this.input.removeAttribute('aria-activedescendant');
		const query = this.input.value.trim();
		this.input.setAttribute('aria-expanded', String(Boolean(query)));
		this.status.setText(query ? this.t('search.searching') : '');
		if (!query) return;

		const search = new AbortController();
		this.search = search;
		this.timer = window.setTimeout(async () => {
			const unreadable = await searchVault(this.app.vault, query, search.signal, hit => this.addHit(hit));
			if (search.signal.aborted) return;

			let message = '';
			if (!this.rows.length) message = this.t('search.empty');
			if (this.rows.length === RESULT_LIMIT) message = this.t('search.limit', { count: RESULT_LIMIT });
			if (unreadable) message += ' ' + this.t('search.unreadable', { count: unreadable });
			this.status.setText(message.trim());
		}, 100);
	}

	private addHit(hit: SearchHit): void {
		const { target, kind } = hit;
		let group = this.list.querySelector<HTMLElement>(`[data-match="${kind}"]`);
		if (!group) {
			const headingId = 'vault-encrypt-search-heading-' + kind;
			group = this.list.createDiv({ attr: { role: 'group', 'aria-labelledby': headingId, 'data-match': kind } });
			group.createDiv({ cls: 'vault-encrypt-search-heading', text: this.t(`search.group.${kind}`), attr: { id: headingId } });
		}

		const index = this.rows.length;
		const row = group.createDiv({
			cls: 'suggestion-item',
			attr: { id: 'vault-encrypt-search-hit-' + index, role: 'option', 'aria-selected': 'false' },
		});
		this.rows.push({ target, el: row });
		const title = row.createDiv({ cls: 'vault-encrypt-search-title' });
		if (kind === 'content') {
			title.setText(target.name);
			showMatch(row.createDiv({ cls: 'vault-encrypt-search-snippet' }), hit);
		} else {
			showMatch(title, hit);
		}
		row.addEventListener('mousemove', () => this.select(index, false));
		row.addEventListener('click', () => { void this.openResult(target); });
		if (index === 0) this.select(0);
	}

	private select(index: number, scroll = true): void {
		if (!this.rows.length) return;
		index = Math.max(0, Math.min(index, this.rows.length - 1));
		if (this.selected === index) return;
		const previous = this.rows[this.selected]?.el;
		previous?.classList.remove('is-selected');
		previous?.setAttribute('aria-selected', 'false');
		this.selected = index;
		const row = this.rows[this.selected].el;
		row.classList.add('is-selected');
		row.setAttribute('aria-selected', 'true');
		this.input.setAttribute('aria-activedescendant', row.id);
		if (scroll && previous) row.scrollIntoView({ block: 'nearest' });
	}

	private async openResult(target: TFile | TFolder): Promise<void> {
		this.close();
		const file = target instanceof TFile ? target : null;
		const leaf = file ? this.app.workspace.getLeaf(false) : null;

		// The explorer has no selectable vault root. Reveal a root-level file directly.
		const location = file?.parent && !file.parent.isRoot() ? file.parent : target;
		try {
			const explorer = (this.app as AppWithFileExplorer).internalPlugins.getEnabledPluginById('file-explorer');
			if (explorer) {
				await explorer.revealInFolder(location);
				// The explorer focuses its own pane on the next frame. Open the file after that.
				if (file) await new Promise<void>(resolve => window.requestAnimationFrame(() => resolve()));
			} else {
				new Notice(this.t('search.explorerDisabled'));
			}
		} catch {
			new Notice(this.t('search.revealFailed', { path: location.path }));
		}

		if (!file || !leaf) return;
		try {
			await leaf.openFile(file, { active: true });
		} catch {
			new Notice(this.t('search.openFailed', { path: target.path }));
		}
	}

	private cancelSearch(): void {
		window.clearTimeout(this.timer);
		this.search?.abort();
	}

	override close(): void {
		this.cancelSearch();
		super.close();
	}

	override onClose(): void {
		this.rows = [];
		this.input.value = '';
		this.list.empty();
		this.modalEl.empty();
	}
}
