import { Notice, Plugin, TAbstractFile, TFile, debounce, setIcon } from "obsidian";
import type { Debouncer } from "obsidian";
import {
	DEFAULT_SETTINGS,
	FRONTMATTER_KEYS,
	PrmSettingTab,
	PrmSettings,
	cleanFolderPath,
} from "./settings";
import { PrmEngine } from "./engine";
import { PRM_VIEW_TYPE, PrmDashboardView } from "./view";
import { PRM_CALENDAR_VIEW_TYPE, PrmCalendarView } from "./calendar-view";
import {
	CreatePersonModal,
	LogContactModal,
	PersonPickerModal,
	PlacePickerModal,
	ReachOutModal,
	SnoozeModal,
	TierPickerModal,
	TriageModal,
} from "./modals";
import { ContactImportModal } from "./import-modal";
import { FileSnapshot, UndoEntry, UndoManager , type UndoResult } from "./undo";
import { WriteQueue } from "./writes";
import { detectJournalSources, detectPeopleFolder } from "./detect";
import { coerceISODate, formatCadence, formatDuration, isISODate, todayISO } from "./dates";
import type { LoopRef, PersonRecord } from "./types";
import { appendFollowUp, appendUnder, hasHeading, setTask } from "./loops";
import { findHeading, sectionEnd, shallowestHeadingLevel } from "./markdown";
import { bulletSays, findLogEntry, mergeLogNote, relinkLogLine, setLogNote } from "./contact-log";
import { dayMentions, type JournalLogStyle } from "./journal-write";
import { journalApi } from "./shared/journal-client.js";
import {
	asDisplay,
	contactFields,
	ImportOptions,
	PersonCreation,
	PersonPlan,
} from "./contacts";
import {
	dedupeTags,
	frontmatterOf,
	MutableFrontmatter,
	readTagList,
} from "./frontmatter";
import { defaultPersonNote, renderTemplate, sanitizeNoteName } from "./templates";
import { reminderBuckets, shouldShowReminder } from "./reminder";
import { loadReminderStamp, saveReminderStamp } from "./reminder-stamp";
import { ReminderPanel } from "./reminder-panel";
import { startupQueue } from "./shared/startup-queue.js";
import { CONTRACT_VERSION } from "./shared/format-version.js";

interface WriteOptions {
	silent?: boolean;
}

/** One contact of a `logContacts` batch: a merged log of `date`, as `logContact` takes it. */
export interface ContactLogEntry {
	file: TFile;
	date: string;
	note?: string;
	previous?: string;
	replaceNote?: boolean;
}

/** How `logContact` writes: its options, plus whether the write is an undo step of its own. */
interface ContactLogOptions {
	merge?: boolean;
	previous?: string;
	journalStyle?: JournalLogStyle;
	replaceNote?: boolean;
	record?: boolean;
}

/** What a bulk edit actually did, so callers don't have to parse a toast. */
export interface BulkResult {
	changed: number;
	failed: string[];
}

function describeCount(n: number, one: string, many: string): string {
	return `${n} ${n === 1 ? one : many}`;
}

/** Sets the last contact, never moving it back: logging an older day keeps a newer contact. */
function setLastContacted(fm: MutableFrontmatter, date: string): void {
	const current = coerceISODate(fm[FRONTMATTER_KEYS.lastContacted]);
	if (!current || current <= date) fm[FRONTMATTER_KEYS.lastContacted] = date;
}

export default class PrmPlugin extends Plugin {
	readonly contractVersion = CONTRACT_VERSION;
	settings!: PrmSettings;
	engine!: PrmEngine;
	undo!: UndoManager;
	private writes = new WriteQueue();
	private statusBarEl: HTMLElement | null = null;
	private statusTextEl: HTMLElement | null = null;
	private firstBuildDone = false;
	private reminderPanel: ReminderPanel | null = null;
	/**
	 * When the startup reminder last showed (epoch ms), for this device only. Kept
	 * out of `settings` on purpose: both devices write it at start, and a git merge
	 * of that line used to invalidate the whole data.json (see reminder-stamp.ts).
	 */
	lastReminderAt = 0;
	/**
	 * Set by `onunload`. The startup reminder waits on week-note day lines, which can
	 * settle after a reload or disable; a panel opened then has nobody left to close it.
	 */
	private unloaded = false;
	/**
	 * False until the workspace is ready. Obsidian replays `create` for every file
	 * in the vault while it loads, and writing into notes during that is both
	 * wasted work and a surprising edit nobody asked for.
	 */
	private ready = false;

	async onload(): Promise<void> {
		await this.loadSettings();
		this.engine = new PrmEngine(this.app, this.settings, () => this.reindex());
		this.undo = new UndoManager(this.app, this.writes);

		this.registerView(PRM_VIEW_TYPE, (leaf) => new PrmDashboardView(leaf, this));
		this.registerView(PRM_CALENDAR_VIEW_TYPE, (leaf) => new PrmCalendarView(leaf, this));
		this.addSettingTab(new PrmSettingTab(this.app, this));

		this.addRibbonIcon("users", "Personal CRM", () => void this.openDashboard());

		this.registerCommands();
		this.refreshStatusBar();

		// The metadata cache is the source of truth, so a rebuild is a re-read of
		// in-memory data. `resetTimer: true` is deliberate — it collapses a sync
		// burst of hundreds of files into a single rebuild.
		const rebuild = debounce(() => this.reindex(), 700, true);
		this.rebuildDebounced = rebuild;

		this.registerEvent(this.app.metadataCache.on("resolved", () => this.onResolved(rebuild)));
		this.registerEvent(
			this.app.metadataCache.on("changed", (file) => {
				// `changed` fires for every note in the vault. On a large vault, editing
				// something unrelated must not cost a re-scan.
				if (this.engine.affectsIndex(file)) rebuild();
			}),
		);
		this.registerEvent(this.app.vault.on("delete", rebuild));
		this.registerEvent(
			this.app.vault.on("create", (file) => {
				void this.nudgeIfTodaysNote(file);
			}),
		);
		this.registerEvent(
			this.app.vault.on("rename", (file, oldPath) => {
				// Snapshots key on path, so without this an undo becomes impossible
				// the moment a note is renamed.
				this.undo.remapPath(oldPath, file.path);
				rebuild();
			}),
		);

		this.app.workspace.onLayoutReady(() => {
			this.ready = true;
			void this.firstRunSetup();
			// Keep the first build off Obsidian's startup frame. `resolved` usually
			// beats this; whichever lands first wins and the other is a no-op.
			window.setTimeout(() => this.reindex(), 0);
		});
	}

	onunload(): void {
		this.unloaded = true;
		// A pop-up still waiting in the shared queue must never open from a dead plugin.
		startupQueue().remove("personal-crm");
		// The panel lives on the document body, outside anything Obsidian tears down.
		this.reminderPanel?.close();

		// Obsidian tears down registered views, events and DOM for us — but not a
		// pending debounce.
		//
		// `saveSettings()` only *schedules* the write, 400 ms out, so it resolves
		// before anything reaches disk. Changing a setting and then disabling the
		// plugin (or quitting Obsidian) inside that window silently lost the change.
		// `run()` flushes a pending call immediately.
		this.persist.run();

		// And a trailing rebuild must not fire against a torn-down plugin: it would
		// touch the status bar element Obsidian has already removed.
		this.rebuildDebounced?.cancel();
	}

	// ------------------------------------------------------------------- indexing

	private reindex(): void {
		this.engine.rebuild();
		this.refreshStatusBar();
		if (!this.firstBuildDone) {
			this.firstBuildDone = true;
			// After the week notes' day lines are read: until then a link there is dated
			// by the week's Monday, which reports people overdue who aren't.
			void this.engine.whenDayLinesRead().then(() => {
				if (this.unloaded) return;
				this.startupReminder();
				// Coming back to the window counts as opening Obsidian, so one left open all day
				// still reminds once the interval has passed.
				this.registerDomEvent(window, "focus", () => this.startupReminder());
			});
		}
	}

	/**
	 * `resolved` is the point at which link resolution is actually complete. A
	 * build before it can see empty `resolvedLinks` and report everyone as never
	 * contacted, so the startup notice waits for this.
	 */
	private onResolved(rebuild: () => void): void {
		if (!this.firstBuildDone) this.reindex();
		else rebuild();
	}

	// ------------------------------------------------------------------- settings

	async loadSettings(): Promise<void> {
		const raw: unknown = await this.loadData();
		const stored: Record<string, unknown> =
			typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
		// The reminder stamp lives in device-local storage since 2026-11-06: both
		// devices used to rewrite it in data.json, and a git merge of that one line
		// invalidated the whole settings file. Adopt an old value once, then drop it.
		const legacyStamp = Number(stored["lastReminderAt"]);
		const hadLegacyStamp = "lastReminderAt" in stored;
		delete stored["lastReminderAt"];
		this.settings = { ...DEFAULT_SETTINGS, ...(stored as Partial<PrmSettings>) };
		// The once-a-day gate became an interval. Seen today under the old stamp counts as seen now.
		// Both retired keys must be dropped before the rewrite below, or the rewrite writes them back.
		const oldReminderDate = stored["lastReminderDate"];
		const hadOldReminderDate = "lastReminderDate" in stored;
		delete (this.settings as unknown as Record<string, unknown>)["lastReminderDate"];
		this.lastReminderAt = loadReminderStamp(this.app);
		if (!this.lastReminderAt && Number.isFinite(legacyStamp) && legacyStamp > 0) {
			this.lastReminderAt = legacyStamp;
			saveReminderStamp(this.app, legacyStamp);
		}
		if (!this.lastReminderAt && oldReminderDate === todayISO()) {
			this.lastReminderAt = Date.now();
			saveReminderStamp(this.app, this.lastReminderAt);
		}
		// Rewrite data.json once so the retired keys stop travelling between devices.
		if (hadLegacyStamp || hadOldReminderDate) await this.saveData(this.settings);

		// Repair anything a hand-edited or older data.json might have dropped.
		if (!Array.isArray(this.settings.tiers) || this.settings.tiers.length === 0) {
			this.settings.tiers = DEFAULT_SETTINGS.tiers.map((t) => ({ ...t }));
		}
		for (const key of [
			"personFolders",
			"personTags",
			"personExclusions",
			"createdDateKeys",
			"contactFrontmatterKeys",
		] as const) {
			if (!Array.isArray(this.settings[key])) {
				this.settings[key] = [...DEFAULT_SETTINGS[key]];
			}
		}
		if (!Array.isArray(this.settings.journalSources)) {
			this.settings.journalSources = DEFAULT_SETTINGS.journalSources.map((s) => ({ ...s }));
		}
		// A hand-edited or older data.json may hold anything here; only the three
		// shapes the writer knows are usable.
		if (!["line", "highlight", "none"].includes(this.settings.journalLogStyle)) {
			this.settings.journalLogStyle = DEFAULT_SETTINGS.journalLogStyle;
		}

		// Normalize here, not just in the settings UI: a data.json can be hand-edited
		// or synced from another OS, where `People\Friends` would match nothing.
		this.settings.personFolders = this.settings.personFolders
			.map(cleanFolderPath)
			.filter((p) => p.length > 0);
		for (const source of this.settings.journalSources) {
			source.folder = cleanFolderPath(source.folder);
		}

		// Migrate the pre-1.1 shape, which had a single folder and no formats.
		const oldPeople = stored["peopleFolder"];
		if (typeof oldPeople === "string" && oldPeople.length > 0 && !stored["personFolders"]) {
			this.settings.personFolders = [cleanFolderPath(oldPeople)];
		}
		// The slider's range, 1 to 24 whole hours, also for a hand-edited data.json.
		const hours = Number(this.settings.reminderIntervalHours);
		this.settings.reminderIntervalHours = Number.isFinite(hours)
			? Math.min(24, Math.max(1, Math.round(hours)))
			: DEFAULT_SETTINGS.reminderIntervalHours;
		const oldJournals = stored["journalFolders"];
		if (Array.isArray(oldJournals) && !stored["journalSources"]) {
			this.settings.journalSources = oldJournals
				.map((f) => cleanFolderPath(String(f)))
				.filter((f) => f.length > 0)
				.map((folder) => ({ folder, format: "YYYY-MM-DD" }));
			this.settings.configured = true;
		}
	}

	/** Debounced: settings fields fire per keystroke and each save reindexes. */
	/** The index rebuild debouncer, held so `onunload` can cancel a trailing call. */
	private rebuildDebounced: Debouncer<[], void> | null = null;

	private persist = debounce(
		() => {
			void this.saveData(this.settings);
			this.engine.rebuild();
			this.refreshStatusBar();
		},
		400,
		false,
	);

	async saveSettings(): Promise<void> {
		this.persist();
	}

	async saveImportOptions(options: ImportOptions): Promise<void> {
		this.settings.importOverwriteExisting = options.overwriteExisting;
		this.settings.importIncludeGivenNameMatches = options.includeGivenNameMatches;
		this.settings.importNicknamesAsAliases = options.nicknamesAsAliases;
		await this.saveData(this.settings);
	}

	/**
	 * On a genuinely first run, take the journal folder and format from whatever
	 * the user already configured in Daily Notes or Periodic Notes, and guess the
	 * people folder. Better than shipping one vault's conventions as defaults.
	 */
	private async firstRunSetup(): Promise<void> {
		if (this.settings.configured) return;
		this.settings.configured = true;

		const sources = detectJournalSources(this.app);
		if (sources.length > 0) this.settings.journalSources = sources;

		const people = detectPeopleFolder(this.app);
		if (people) this.settings.personFolders = [people];

		await this.saveData(this.settings);

		if (sources.length > 0 || people) {
			new Notice(
				`Personal CRM set up from your vault: people in "${
					this.settings.personFolders[0] ?? "?"
				}", dated notes in "${this.settings.journalSources[0]?.folder ?? "?"}". Adjust in settings.`,
				9000,
			);
		}
	}

	/**
	 * Fill in the folders from what the vault already knows: Daily/Periodic Notes
	 * for the dated folders, and a likely-looking folder name for people.
	 *
	 * Only fills what is empty — it should never overwrite a choice already made.
	 */
	async detectFromVault(): Promise<{ sources: number; people: string | null }> {
		const sources = detectJournalSources(this.app);
		if (sources.length > 0 && this.settings.journalSources.length === 0) {
			this.settings.journalSources = sources;
		}

		let people: string | null = null;
		if (this.settings.personFolders.length === 0) {
			people = detectPeopleFolder(this.app);
			if (people) this.settings.personFolders = [people];
		}

		await this.saveData(this.settings);
		this.engine.rebuild();
		this.refreshStatusBar();
		return { sources: sources.length, people };
	}

	/** Frontmatter for a person note, for the import planner. */
	frontmatterFor(path: string): Record<string, unknown> {
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) return {};
		return frontmatterOf(this.app.metadataCache.getFileCache(file));
	}

	// ------------------------------------------------------------------- commands

	private registerCommands(): void {
		this.addCommand({
			id: "open-dashboard",
			name: "Open dashboard",
			callback: () => void this.openDashboard(),
		});

		this.addCommand({
			id: "reach-out",
			name: "Who should I reach out to?",
			callback: () => this.startReachOutSession(),
		});

		this.addCommand({
			id: "show-reminder",
			name: "Show reach-out reminder",
			callback: () => {
				if (this.openReminder()) return;
				const days = this.settings.reminderLookaheadDays;
				new Notice(
					days === 0
						? "Nobody is overdue or due today."
						: `Nobody is overdue or due within ${days} ${days === 1 ? "day" : "days"}.`,
				);
			},
		});

		this.addCommand({
			id: "triage",
			name: "Triage unclassified people",
			callback: () => this.startTriage(),
		});

		this.addCommand({
			id: "log-contact-picker",
			name: "Log contact with…",
			callback: () => {
				new PersonPickerModal(
					this,
					this.engine.all(),
					(record) => new LogContactModal(this, record).open(),
					"Who did you talk to?",
				).open();
			},
		});

		this.addCommand({
			id: "log-contact-current",
			name: "Log contact with this person (today)",
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!this.engine.isPersonFile(file)) return false;
				if (!checking && file) void this.logContact(file, todayISO());
				return true;
			},
		});

		this.addCommand({
			id: "relink-log-dates",
			name: "Relink contact-log dates to their day",
			callback: () => void this.relinkLogDates(),
		});

		this.addCommand({
			id: "set-tier-current",
			name: "Set contact cadence for this person",			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!file) return false;
				const record = this.engine.get(file.path);
				if (!record) return false;
				if (!checking) new TierPickerModal(this, record).open();
				return true;
			},
		});

		this.addCommand({
			id: "snooze-current",
			name: "Snooze this person",
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!file) return false;
				const record = this.engine.get(file.path);
				if (!record) return false;
				if (!checking) new SnoozeModal(this, record).open();
				return true;
			},
		});

		this.addCommand({
			id: "jump-to-person",
			name: "Jump to person",
			callback: () => {
				new PersonPickerModal(this, this.engine.all(), (record) => {
					void this.openPerson(record);
				}).open();
			},
		});

		this.addCommand({
			id: "add-nudge",
			name: "Add today's reach-outs to this note",
			checkCallback: (checking: boolean) => {
				const file = this.app.workspace.getActiveFile();
				if (!file) return false;
				if (!checking) void this.addNudge(file);
				return true;
			},
		});

		this.addCommand({
			id: "open-calendar",
			name: "Open contact calendar",
			callback: () => void this.openCalendar(),
		});

		this.addCommand({
			id: "whos-in",
			name: "Who's in…",
			callback: () => {
				new PlacePickerModal(this, (place) => void this.showPlace(place)).open();
			},
		});

		this.addCommand({
			id: "create-person",
			name: "Add a person…",
			callback: () => this.openCreatePerson(),
		});

		this.addCommand({
			id: "import-contacts",
			name: "Import contact details from a Google Contacts export…",
			callback: () => this.openContactImport(),
		});

		this.addCommand({
			id: "undo",
			name: "Undo last change",
			checkCallback: (checking) => {
				if (!this.undo.canUndo()) return false;
				if (!checking) void this.performUndo();
				return true;
			},
		});

		this.addCommand({
			id: "redo",
			name: "Redo last undone change",
			checkCallback: (checking) => {
				if (!this.undo.canRedo()) return false;
				if (!checking) void this.performRedo();
				return true;
			},
		});

		this.addCommand({
			id: "rebuild-index",
			name: "Rebuild index",
			callback: () => this.rebuildAndReport(),
		});
	}

	/**
	 * Re-derive the index and say what came back.
	 *
	 * The index already rebuilds itself on metadata changes, so a manual rebuild
	 * usually finds exactly what was there before. Reporting the counts is what
	 * makes it evident that it ran at all.
	 */
	rebuildAndReport(): void {
		this.engine.rebuild();
		this.refreshStatusBar();
		const d = this.engine.diagnostics();
		new Notice(
			`${d.personFilesFound} ${d.personFilesFound === 1 ? "person" : "people"} · ` +
				`${d.journalFilesDated}/${d.journalFilesScanned} dated notes · ` +
				`${d.interactionsFound} interactions · ${d.buildMs.toFixed(0)}ms`,
			6000,
		);
	}

	// ---------------------------------------------------------------------- flows

	async openDashboard(): Promise<void> {
		const existing = this.app.workspace.getLeavesOfType(PRM_VIEW_TYPE);
		if (existing.length > 0) {
			await this.app.workspace.revealLeaf(existing[0]);
			return;
		}
		const leaf = this.app.workspace.getLeaf("tab");
		await leaf.setViewState({ type: PRM_VIEW_TYPE, active: true });
		await this.app.workspace.revealLeaf(leaf);
	}

	/** Open the calendar, optionally focused on one person. */
	async openCalendar(path: string | null = null): Promise<void> {
		const existing = this.app.workspace.getLeavesOfType(PRM_CALENDAR_VIEW_TYPE);
		const leaf = existing[0] ?? this.app.workspace.getLeaf("tab");
		if (existing.length === 0) {
			await leaf.setViewState({ type: PRM_CALENDAR_VIEW_TYPE, active: true });
		}
		await this.app.workspace.revealLeaf(leaf);
		const view = leaf.view;
		// Focus after revealing, so the first render already has the right scope.
		if (view instanceof PrmCalendarView && path !== null) view.showPerson(path);
	}

	/** Choose whose history the calendar shows. */
	pickPersonForCalendar(): void {
		new PersonPickerModal(
			this,
			this.engine.all(),
			(record) => void this.openCalendar(record.path),
			"Whose history?",
		).open();
	}

	/**
	 * Open the dashboard showing everyone in one place.
	 *
	 * Switches to Tracked first: a trip is about who's reachable there, and the
	 * default Due tab would hide the people who simply aren't overdue yet.
	 */
	async showPlace(place: string): Promise<void> {
		await this.openDashboard();
		const leaf = this.app.workspace.getLeavesOfType(PRM_VIEW_TYPE)[0];
		const view = leaf?.view;
		if (view instanceof PrmDashboardView) view.showPlace(place);
	}

	startReachOutSession(): void {
		new ReachOutModal(this, this.engine.queue(this.settings.nextUpCount)).open();
	}

	startTriage(): void {
		const queue = this.engine
			.all()
			.filter((r) => r.status === "untracked")
			// Most-mentioned people first: those are the relationships worth
			// classifying, and the ones you have context for.
			.sort((a, b) => b.mentionCount - a.mentionCount || a.name.localeCompare(b.name));

		if (queue.length === 0) {
			new Notice("Nothing to triage — everyone has a cadence or is paused.");
			return;
		}
		new TriageModal(this, queue).open();
	}

	openContactImport(): void {
		new ContactImportModal(this).open();
	}

	openCreatePerson(): void {
		new CreatePersonModal(this).open();
	}

	// -------------------------------------------------------- creating people

	/** Where new person notes go: the dedicated setting, else the first people folder. */
	newPersonFolder(): string {
		const configured = cleanFolderPath(this.settings.newPersonFolder);
		if (configured.length > 0) return configured;
		return this.settings.personFolders[0] ?? "People";
	}

	/** Build the text of a new person note, from the configured template if any. */
	async personNoteContent(name: string, fields: Record<string, string>): Promise<string> {
		const templatePath = this.settings.newPersonTemplate.trim();
		if (templatePath.length > 0) {
			const file = this.app.vault.getAbstractFileByPath(templatePath);
			if (file instanceof TFile) {
				const raw = await this.app.vault.cachedRead(file);
				return renderTemplate(raw, { title: name, fields });
			}
			// Say so rather than silently falling back to a different shape.
			new Notice(`Template "${templatePath}" not found — using a plain note.`);
		}
		return defaultPersonNote({ title: name, fields });
	}

	/**
	 * Create one person note.
	 *
	 * Returns the existing note untouched if one already has that name — creating a
	 * person is not a reason to overwrite what's already written about them.
	 */
	async createPerson(
		rawName: string,
		opts: { fields?: Record<string, string>; tierId?: string | null; open?: boolean } = {},
	): Promise<{ file: TFile; created: boolean } | null> {
		const name = sanitizeNoteName(rawName);
		if (name.length === 0) {
			new Notice("That name can't be used as a note title.");
			return null;
		}

		const folder = this.newPersonFolder();
		const path = folder.length > 0 ? `${folder}/${name}.md` : `${name}.md`;

		const existing = this.app.vault.getAbstractFileByPath(path);
		if (existing instanceof TFile) {
			new Notice(`${name} already exists.`);
			if (opts.open) await this.app.workspace.getLeaf(false).openFile(existing);
			return { file: existing, created: false };
		}

		try {
			await this.ensureFolder(folder);
			const content = await this.personNoteContent(name, opts.fields ?? {});
			const file = await this.app.vault.create(path, content);

			const tierId = opts.tierId ?? this.settings.newPersonTier;
			await this.applyPersonFields(file, opts.fields ?? {}, tierId);

			const finalContent = await this.app.vault.read(file);
			this.undo.record(`Create ${name}`, [], [{ path: file.path, content: finalContent }]);

			this.engine.rebuild();
			this.refreshStatusBar();
			if (opts.open) await this.app.workspace.getLeaf(false).openFile(file);
			return { file, created: true };
		} catch (err) {
			const detail = err instanceof Error ? err.message : String(err);
			console.error(`[personal-crm] could not create ${path}`, err);
			new Notice(`Could not create ${name}: ${detail}`);
			return null;
		}
	}

	/**
	 * Write the plugin's own fields into a freshly created note.
	 *
	 * Done through processFrontMatter rather than by string-building, so the result
	 * is valid YAML whatever shape the user's template is in — and so a template
	 * that already sets one of these keeps its value.
	 */
	private async applyPersonFields(
		file: TFile,
		fields: Record<string, string>,
		tierId: string | null,
	): Promise<void> {
		await this.app.fileManager.processFrontMatter(file, (fm: MutableFrontmatter) => {
			if (tierId && tierId.length > 0 && fm[FRONTMATTER_KEYS.tier] === undefined) {
				fm[FRONTMATTER_KEYS.tier] = tierId;
			}
			for (const [key, value] of Object.entries(fields)) {
				if (value.trim().length === 0) continue;
				if (fm[key] === undefined) fm[key] = value;
			}
		});
	}

	private async ensureFolder(folder: string): Promise<void> {
		if (folder.length === 0) return;
		if (this.app.vault.getAbstractFileByPath(folder)) return;
		try {
			await this.app.vault.createFolder(folder);
		} catch {
			// Another writer may have created it in between; only a genuine failure
			// matters, and vault.create() below will report that.
		}
	}

	async openPerson(record: PersonRecord, newTab = false): Promise<void> {
		const file = this.app.vault.getAbstractFileByPath(record.path);
		if (!(file instanceof TFile)) {
			new Notice(`Could not find ${record.path}`);
			return;
		}
		const leaf = this.app.workspace.getLeaf(newTab ? "tab" : false);
		await leaf.openFile(file);
	}

	/** Open the dated note an interaction came from: a week note at that day's line. */
	async openInteraction(record: PersonRecord, date: string): Promise<void> {
		const path = record.sources.get(date);
		const file = path ? this.app.vault.getAbstractFileByPath(path) : null;
		if (!(file instanceof TFile)) {
			new Notice(`No note found for ${date}.`);
			return;
		}
		const day = this.engine.dayTarget(date);
		const anchor = day?.file.path === file.path ? day.anchor : null;
		await this.app.workspace.getLeaf("tab").openFile(file, anchor ? { eState: { subpath: `#^${anchor}` } } : undefined);
	}

	// ----------------------------------------------------------------- undo/redo

	/**
	 * One undo or redo at a time.
	 *
	 * `restore()` validates every file before writing any, so two overlapping calls
	 * both passed validation, both wrote, and the second popped a second entry off the
	 * stack having only re-applied the first one's work — leaving the older action
	 * permanently unreversible and the redo stack holding a duplicate. Nothing in the
	 * UI prevented a double-click.
	 */
	private undoing: Promise<void> | null = null;

	async performUndo(): Promise<void> {
		this.undoing = (this.undoing ?? Promise.resolve()).then(async () => {
			const result = await this.undo.undo();
			this.engine.rebuild();
			this.refreshStatusBar();
			this.reportUndo(result, "Undid");
		});
		return this.undoing;
	}

	async performRedo(): Promise<void> {
		this.undoing = (this.undoing ?? Promise.resolve()).then(async () => {
			const result = await this.undo.redo();
			this.engine.rebuild();
			this.refreshStatusBar();
			this.reportUndo(result, "Redid");
		});
		return this.undoing;
	}

	private reportUndo(result: UndoResult, verb: string): void {
		if (!result.ok) {
			new Notice(result.reason);
			return;
		}
		new Notice(result.note ? `${verb}: ${result.label} — ${result.note}` : `${verb}: ${result.label}`);
	}

	/**
	 * Run a write, snapshotting the file either side so it can be reversed.
	 *
	 * Queued per path: our own multi-step actions must not interleave, or the
	 * snapshots capture a mixture of two changes and one undo reverses both.
	 *
	 * `also` files are snapshotted too, in the same entry: a log that writes into the
	 * day's journal is one action to the user, so one undo takes both back.
	 *
	 * `record: false` queues the write the same way but adds no undo entry, for a write
	 * nobody saw happen (another plugin's silent log): undo is for what the user did.
	 */
	private async tracked(
		file: TFile,
		label: string,
		mutate: () => Promise<void>,
		also: TFile[] = [],
		{ record = true }: { record?: boolean } = {},
	): Promise<UndoEntry | null> {
		if (!record) {
			return this.writes.run(file.path, async () => {
				await mutate();
				return null;
			});
		}
		return this.writes.run(file.path, async () => {
			const before = await this.app.vault.read(file);
			const alsoBefore = new Map<string, string>();
			for (const extra of also) alsoBefore.set(extra.path, await this.app.vault.read(extra));
			try {
				await mutate();
			} finally {
				// Recorded even on failure. A multi-step mutation can throw with part of
				// it applied, and without this that partial edit had no undo entry at
				// all. `record` returns null for a no-op, so a clean failure adds nothing.
				const after = await this.app.vault.read(file);
				const files: FileSnapshot[] = [{ path: file.path, before, after }];
				for (const extra of also) {
					files.push({
						path: extra.path,
						before: alsoBefore.get(extra.path) ?? "",
						after: await this.app.vault.read(extra),
					});
				}
				this.undo.record(label, files);
			}
			return this.undo.peekUndo();
		});
	}

	// ----------------------------------------------------------------- bulk writes

	/**
	 * Apply the same edit to many notes as one undoable step.
	 *
	 * Each note is snapshotted inside its own queued turn, so a concurrent write to
	 * one of them can't be absorbed into this entry — and one failure doesn't lose
	 * the notes that already succeeded, since they are recorded either way.
	 *
	 * `also` files (the day's journal) are snapshotted once around the whole run and
	 * join the same undo entry, but don't count as changed notes.
	 */
	private async trackedMany(
		paths: string[],
		label: string,
		mutate: (file: TFile) => Promise<void>,
		onProgress?: (done: number, total: number) => void,
		also: TFile[] = [],
	): Promise<BulkResult> {
		const snapshots: FileSnapshot[] = [];
		const failed: string[] = [];
		const alsoBefore = new Map<string, string>();
		for (const extra of also) alsoBefore.set(extra.path, await this.app.vault.read(extra));

		for (let i = 0; i < paths.length; i++) {
			const file = this.app.vault.getAbstractFileByPath(paths[i]);
			if (!(file instanceof TFile)) {
				failed.push(paths[i]);
				continue;
			}
			try {
				await this.writes.run(file.path, async () => {
					const before = await this.app.vault.read(file);
					await mutate(file);
					const after = await this.app.vault.read(file);
					if (before !== after) snapshots.push({ path: file.path, before, after });
				});
			} catch (err) {
				failed.push(file.basename);
				console.error(`[personal-crm] bulk edit failed for ${file.path}`, err);
			}
			onProgress?.(i + 1, paths.length);
			// Yield periodically so a large selection doesn't freeze the window.
			if (i % 25 === 24) await new Promise((r) => window.setTimeout(r, 0));
		}

		const changed = snapshots.length;
		for (const extra of also) {
			snapshots.push({
				path: extra.path,
				before: alsoBefore.get(extra.path) ?? "",
				after: await this.app.vault.read(extra),
			});
		}

		const entry = snapshots.length > 0 ? this.undo.record(label, snapshots) : null;
		this.engine.rebuild();
		this.refreshStatusBar();

		const message = [
			changed === 0 ? "Nothing needed changing" : label,
			failed.length > 0 ? `${failed.length} failed` : "",
		]
			.filter((p) => p.length > 0)
			.join(" · ");
		if (entry) this.noticeWithUndo(message, entry);
		else new Notice(`${message}.`);

		return { changed, failed };
	}

	async bulkLogContact(
		paths: string[],
		date = todayISO(),
		note?: string,
		journalStyle?: JournalLogStyle,
	): Promise<BulkResult> {
		if (!isISODate(date)) {
			new Notice(`"${date}" isn't a valid date.`);
			return { changed: 0, failed: [] };
		}
		const style = journalStyle ?? this.settings.journalLogStyle;
		const day = style === "none" ? null : await this.journalDayFor(date);
		const label = `Log contact with ${describeCount(paths.length, "person", "people")}`;
		return this.trackedMany(
			paths,
			label,
			async (file) => {
				if (this.settings.logToBody) await this.appendBodyLog(file, date, note);
				await this.app.fileManager.processFrontMatter(file, (fm: MutableFrontmatter) => {
					fm[FRONTMATTER_KEYS.lastContacted] = date;
					delete fm[FRONTMATTER_KEYS.snoozeUntil];
				});
				if (day && day.file.path !== file.path) {
					const optedOut = this.engine.get(file.path)?.ignoreJournal === true;
					if (!optedOut) await this.writeJournalEntry(day, date, file.basename, style, note);
				}
			},
			undefined,
			day ? [day.file] : [],
		);
	}

	async bulkSetTier(paths: string[], tierId: string | null): Promise<BulkResult> {
		const tier = this.settings.tiers.find((t) => t.id === tierId);
		const label = tier
			? `Set ${describeCount(paths.length, "person", "people")} to ${tier.label}`
			: `Stop tracking ${describeCount(paths.length, "person", "people")}`;
		return this.trackedMany(paths, label, async (file) => {
			await this.app.fileManager.processFrontMatter(file, (fm: MutableFrontmatter) => {
				if (tierId === null) delete fm[FRONTMATTER_KEYS.tier];
				else fm[FRONTMATTER_KEYS.tier] = tierId;
				if (tierId !== null) delete fm[FRONTMATTER_KEYS.paused];
			});
		});
	}

	/**
	 * Change a tier's stored id, and every note's prm-tier that names it, so
	 * nobody drops off the tier. Not undoable: undo would restore the notes but
	 * not the settings, leaving everyone on an id that no longer exists.
	 */
	async renameTierId(oldId: string, newId: string): Promise<BulkResult> {
		const s = this.settings;
		const tier = s.tiers.find((t) => t.id === oldId);
		if (!tier || s.tiers.some((t) => t.id === newId)) return { changed: 0, failed: [] };

		tier.id = newId;
		if (s.defaultTierId === oldId) s.defaultTierId = newId;
		if (s.newPersonTier === oldId) s.newPersonTier = newId;
		await this.saveSettings();

		const paths = this.engine
			.all()
			.filter((r) => r.tierId === oldId)
			.map((r) => r.path);
		let changed = 0;
		const failed: string[] = [];
		for (const path of paths) {
			const file = this.app.vault.getFileByPath(path);
			if (!file) {
				failed.push(path);
				continue;
			}
			try {
				await this.app.fileManager.processFrontMatter(file, (fm: MutableFrontmatter) => {
					const value = fm[FRONTMATTER_KEYS.tier];
					if (typeof value === "string" && value.trim() === oldId) fm[FRONTMATTER_KEYS.tier] = newId;
				});
				changed++;
			} catch (e) {
				console.error(`[prm] couldn't rename the tier in ${path}`, e);
				failed.push(path);
			}
		}

		const notes = describeCount(changed, "note", "notes");
		new Notice(
			failed.length > 0
				? `Tier renamed to ${newId}; ${notes} updated, ${failed.length} failed (see console).`
				: `Tier renamed to ${newId}; ${notes} updated.`,
		);
		return { changed, failed };
	}

	async bulkSnooze(paths: string[], until: string): Promise<BulkResult> {
		if (!isISODate(until)) {
			new Notice(`"${until}" isn't a valid date.`);
			return { changed: 0, failed: [] };
		}
		return this.trackedMany(
			paths,
			`Snooze ${describeCount(paths.length, "person", "people")} until ${until}`,
			async (file) => {
				await this.app.fileManager.processFrontMatter(file, (fm: MutableFrontmatter) => {
					fm[FRONTMATTER_KEYS.snoozeUntil] = until;
				});
			},
		);
	}

	/**
	 * Add or remove a tag across a selection.
	 *
	 * Writes the note's own `tags` frontmatter, so the tag is a real Obsidian tag —
	 * it shows in search, the tag pane and Dataview, not only in this plugin. Tags
	 * written in the body with `#` are left alone; only frontmatter is managed.
	 */
	async bulkTag(paths: string[], tag: string, add: boolean): Promise<BulkResult> {
		const clean = tag.trim().replace(/^#/, "");
		if (clean.length === 0) {
			new Notice("Enter a tag.");
			return { changed: 0, failed: [] };
		}
		const label = add
			? `Tag ${describeCount(paths.length, "person", "people")} with ${clean}`
			: `Remove ${clean} from ${describeCount(paths.length, "person", "people")}`;

		return this.trackedMany(paths, label, async (file) => {
			await this.app.fileManager.processFrontMatter(file, (fm: MutableFrontmatter) => {
				const current = readTagList(fm["tags"] ?? fm["tag"]);
				const key = clean.toLowerCase();
				const without = current.filter((t) => t.toLowerCase() !== key);
				const next = add ? dedupeTags([...without, clean]) : without;

				// Keep using whichever key the note already has, or `tags` for a new one.
				const field = fm["tags"] !== undefined ? "tags" : fm["tag"] !== undefined ? "tag" : "tags";
				if (next.length === 0) delete fm[field];
				else fm[field] = next;
			});
		});
	}

	/**
	 * Set (or clear) where people are.
	 *
	 * Always writes `prm-location`, even when the note already carries a plain
	 * `location` from the contact importer: that field belongs to the importer and
	 * to whatever else reads it, so this doesn't take it over. Clearing removes
	 * only the key this plugin owns, for the same reason.
	 */
	async bulkSetLocation(paths: string[], place: string): Promise<BulkResult> {
		const clean = place.trim();
		const key = FRONTMATTER_KEYS.location;
		const label = clean
			? `Set ${describeCount(paths.length, "person", "people")} to ${clean}`
			: `Clear the place for ${describeCount(paths.length, "person", "people")}`;

		return this.trackedMany(paths, label, async (file) => {
			await this.app.fileManager.processFrontMatter(file, (fm: MutableFrontmatter) => {
				if (clean.length === 0) delete fm[key];
				else fm[key] = clean;
			});
		});
	}

	/**
	 * Write today's reach-outs into a dated note.
	 *
	 * As unchecked tasks on purpose. A link inside an open task is already excluded
	 * from counting as contact, so a nudge can't silence the reminder that produced
	 * it — and ticking the box makes it a completed task, which *does* count. So the
	 * gesture that means "done" is also the one that logs it.
	 */
	async addNudge(file: TFile, opts: { silent?: boolean } = {}): Promise<boolean> {
		const heading = this.settings.dailyNudgeHeading.trim() || "Reach out";
		const queue = this.engine.queue(Math.max(1, this.settings.dailyNudgeLimit));
		if (queue.length === 0) {
			if (!opts.silent) new Notice("Nobody is overdue.");
			return false;
		}

		let wrote = false;
		const lines = queue.map((record) => {
			const overdue =
				record.overdueDays > 0 ? ` — overdue ${formatDuration(record.overdueDays)}` : "";
			return `- [ ] [[${record.name}]]${overdue}`;
		});

		const entry = await this.tracked(file, `Add reach-outs to ${file.basename}`, async () => {
			try {
				await this.app.vault.process(file, (content) => {
					// Written once per note: re-running shouldn't stack a second block,
					// and the user may have ticked or deleted lines from the first.
					if (hasHeading(content, heading)) return content;
					wrote = true;
					return appendUnder(content, heading, lines);
				});
			} catch (error) {
				this.reportWriteError(file, error);
			}
		});

		if (!wrote) {
			if (!opts.silent) new Notice(`${file.basename} already has a "${heading}" section.`);
			return false;
		}
		this.afterWrite(
			`Added ${describeCount(queue.length, "person", "people")} to ${file.basename}.`,
			entry,
			opts,
		);
		return true;
	}

	/**
	 * Called when a note appears. Only a dated note for *today* gets a block: an
	 * older note being created (an import, a sync) shouldn't be told who's overdue
	 * now, and a future note's list would be wrong by the time it arrives.
	 */
	private async nudgeIfTodaysNote(file: TAbstractFile): Promise<void> {
		if (!this.ready || !this.settings.dailyNudge) return;
		if (!(file instanceof TFile) || file.extension !== "md") return;
		if (this.engine.dateOfJournalNote(file) !== todayISO()) return;
		await this.addNudge(file, { silent: true });
	}

	// --------------------------------------------------------------------- writes

	/**
	 * Tick an open loop's task off in whichever note holds it.
	 *
	 * The ref carries an offset and a line, both of which an edit can invalidate.
	 * If neither still points at an open task the write is declined rather than
	 * ticking off whatever moved into its place.
	 *
	 * `expect` is the task text the UI displayed. Positions alone cannot tell two
	 * tasks apart, so callers that have it must pass it; see `locateTask`.
	 */
	async completeLoop(ref: LoopRef, done = true, expect?: string): Promise<boolean> {
		const file = this.app.vault.getAbstractFileByPath(ref.path);
		if (!(file instanceof TFile)) {
			new Notice(`${ref.path} is gone.`);
			return false;
		}

		let wrote = false;
		const label = done
			? `Complete follow-up in ${file.basename}`
			: `Reopen follow-up in ${file.basename}`;
		const entry = await this.tracked(file, label, async () => {
			try {
				await this.app.vault.process(file, (content) => {
					const next = setTask(content, ref, done, expect);
					if (next === null) return content;
					wrote = true;
					return next;
				});
			} catch (error) {
				this.reportWriteError(file, error);
			}
		});

		if (!wrote) {
			new Notice("That follow-up has already changed — reindexing.");
			this.reindex();
			return false;
		}
		this.afterWrite(done ? "Follow-up completed." : "Follow-up reopened.", entry);
		return true;
	}

	/** Add a follow-up to a person's note, under the configured heading. */
	async addFollowUp(record: PersonRecord, text: string): Promise<boolean> {
		const clean = text.trim();
		if (clean.length === 0) {
			new Notice("Write the follow-up first.");
			return false;
		}
		const file = this.app.vault.getAbstractFileByPath(record.path);
		if (!(file instanceof TFile)) {
			new Notice(`${record.path} is gone.`);
			return false;
		}

		const heading = this.settings.followUpHeading.trim() || "Follow-ups";
		let wrote = false;
		const entry = await this.tracked(file, `Add follow-up for ${record.name}`, async () => {
			try {
				await this.app.vault.process(file, (content) => {
					const next = appendFollowUp(content, heading, clean);
					wrote = true;
					return next;
				});
			} catch (error) {
				this.reportWriteError(file, error);
			}
		});

		// The inner catch swallows the error so the queue isn't poisoned, which meant a
		// failed write still reported "Follow-up added" — two toasts, one of them a lie,
		// and the input already cleared. `completeLoop` gates on this; this didn't.
		if (!wrote) return false;
		this.afterWrite(`Follow-up added for ${record.name}.`, entry);
		return true;
	}

	/**
	 * Logs a contact on `date`. With `merge` (the Journal plugin's Day entry, which saves a
	 * day as often as it is edited) the log keeps one bullet a day: a day it already has gets
	 * the note there, replacing `previous` (the day's earlier note), and an older day never
	 * moves the last contact back. Without it every call adds a bullet, as upstream does.
	 *
	 * Without `merge` the contact also reaches the day's journal note, through the Journal
	 * plugin's API v2 (see journal-write.ts): `journalStyle` picks this log's shape, and the
	 * setting's is the default for the one-click paths that have no dialog to ask in.
	 *
	 * `replaceNote` (with `merge`) is for a caller that wrote the day's note itself and now
	 * mirrors an edit of it. Without `previous` a day the log has is left as it is (only a
	 * missing day gets its bullet), so a note written there in the meantime isn't overwritten.
	 * With `previous`, the note the caller wrote before, the bullet's note becomes `note`, its
	 * continuation lines too, only when the bullet still says exactly `previous`; otherwise
	 * nothing at all is written. `silent` keeps the write off the toasts and off the undo
	 * stack: undo is for what the user did, and a write they never saw would be undone first.
	 */
	async logContact(
		file: TFile,
		date = todayISO(),
		note?: string,
		{
			merge = false,
			previous,
			journalStyle,
			replaceNote = false,
			silent = false,
		}: {
			merge?: boolean;
			previous?: string;
			journalStyle?: JournalLogStyle;
			replaceNote?: boolean;
			silent?: boolean;
		} = {},
	): Promise<void> {
		if (!isISODate(date)) {
			new Notice(`"${date}" isn't a valid date (expected YYYY-MM-DD).`);
			return;
		}
		try {
			const { entry, wroteJournal } = await this.writeContactLog(file, date, note, {
				merge,
				previous,
				journalStyle,
				replaceNote,
				record: !silent,
			});
			const inJournal = wroteJournal ? " Also in the day's journal." : "";
			this.afterWrite(`Logged contact with ${file.basename}.${inJournal}`, entry, { silent });
		} catch (err) {
			this.reportWriteError(file, err);
		}
	}

	/**
	 * Many merged logs at once, for another plugin re-reading its notes (Journal's day
	 * mentions): each entry is `logContact(file, date, note, { merge: true, previous,
	 * replaceNote, silent: true })`, so off the toasts and the undo stack, and the index is
	 * rebuilt once at the end instead of once a person. Returns how many notes changed. An
	 * entry with an invalid date is skipped; a failed write is reported and the rest go on.
	 */
	async logContacts(entries: ContactLogEntry[]): Promise<number> {
		let changed = 0;
		for (const { file, date, note, previous, replaceNote = false } of entries) {
			if (!(file instanceof TFile) || !isISODate(date)) continue;
			try {
				const result = await this.writeContactLog(file, date, note, { merge: true, previous, replaceNote, record: false });
				if (result.changed) changed++;
			} catch (err) {
				this.reportWriteError(file, err);
			}
		}
		if (entries.length > 0) {
			this.engine.rebuild();
			this.refreshStatusBar();
		}
		return changed;
	}

	/** One log's write (see `logContact`), queued; whether it changed the note, and its undo entry. */
	private async writeContactLog(
		file: TFile,
		date: string,
		note: string | undefined,
		{ merge = false, previous, journalStyle, replaceNote = false, record = true }: ContactLogOptions,
	): Promise<{ entry: UndoEntry | null; wroteJournal: boolean; changed: boolean }> {
		// The Journal plugin's Day entry is already writing that day; a line back into it
		// would duplicate what it just read. Someone whose journal mentions are opted out
		// of gets no line either: it would never count, and the opt-out is about their
		// presence in the journal, not only about counting it.
		const optedOut = this.engine.get(file.path)?.ignoreJournal === true;
		const style: JournalLogStyle = merge
			? "none"
			: (journalStyle ?? this.settings.journalLogStyle);
		const day = style === "none" || optedOut ? null : await this.journalDayFor(date);
		const also = day && day.file.path !== file.path ? [day.file] : [];
		// A mirror replaces a note the caller wrote, and only that one: no bullet saying it,
		// nothing to do, and not even the frontmatter is touched.
		const mirror = merge && replaceNote && Boolean(previous?.trim());

		let wroteJournal = false;
		let changed = false;
		const entry = await this.tracked(
			file,
			`Log contact with ${file.basename}`,
			async () => {
				const start = await this.app.vault.read(file);
				if (mirror && !(this.settings.logToBody && this.mirrors(start, date, previous ?? ""))) return;
				// Frontmatter first. The failure this guards against is malformed YAML —
				// which is exactly what processFrontMatter throws on — and with the body
				// log written first, that left the bullet applied with no undo entry, so
				// every retry added another copy.
				await this.app.fileManager.processFrontMatter(file, (fm: MutableFrontmatter) => {
					// An explicit "I've handled this" makes any snooze meaningless. A merge
					// (Journal re-reading its days, silently) only counts as one for a day after
					// the last contact: an old day, or that day saved again, said nothing new,
					// and clearing then undid a snooze set since without telling anyone.
					const current = coerceISODate(fm[FRONTMATTER_KEYS.lastContacted]);
					if (!merge || !current || current < date) delete fm[FRONTMATTER_KEYS.snoozeUntil];
					if (merge) setLastContacted(fm, date);
					else fm[FRONTMATTER_KEYS.lastContacted] = date;
				});
				if (this.settings.logToBody) await this.appendBodyLog(file, date, note, merge ? { previous, replace: replaceNote } : null);
				if (also.length > 0) {
					wroteJournal = await this.writeJournalEntry(day!, date, file.basename, style, note);
				}
				changed = (await this.app.vault.read(file)) !== start || wroteJournal;
			},
			also,
			{ record },
		);
		return { entry, wroteJournal, changed };
	}

	/** Whether `data`'s contact log has `date`'s bullet saying exactly `previous` (see `bulletSays`). */
	private mirrors(data: string, date: string, previous: string): boolean {
		const match = findHeading(data, this.settings.bodyLogHeading);
		const day = match && findLogEntry(data, match.afterLine, sectionEnd(data, match), date);
		return Boolean(day && bulletSays(data.slice(day.start, day.noteEnd), previous));
	}

	/**
	 * Whether the person note at `path` already has a contact-log bullet for `date`.
	 * Journal asks before logging a day's mention again: a plain-name mention writes a
	 * bullet but no link, so the index's `contactDates` never learns that day.
	 *
	 * With `logToBody` off there are no bullets: the log is the last-contacted date alone,
	 * so a day on or before it counts as logged. A merge of such a day (what Journal sends)
	 * changes nothing, and answering false made Journal log it again on every save.
	 */
	async hasLogEntry(path: string, date: string): Promise<boolean> {
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) return false;
		if (!this.settings.logToBody) {
			const fm = frontmatterOf(this.app.metadataCache.getFileCache(file));
			const last = coerceISODate(fm[FRONTMATTER_KEYS.lastContacted]);
			return Boolean(last && date <= last);
		}
		const data = await this.app.vault.cachedRead(file);
		const match = findHeading(data, this.settings.bodyLogHeading);
		return Boolean(
			match && findLogEntry(data, match.afterLine, sectionEnd(data, match), date),
		);
	}

	/**
	 * The day's journal note and the pattern that finds the day inside it, when one
	 * holds that date. Only a multi-day note — a week note — has a day section a line
	 * can go into; a note titled by the date is somebody else's prose.
	 *
	 * Week-note day lines are read in the background, so this waits for them: without
	 * them the index doesn't know which note holds the day. Public because the log
	 * dialogs say so when a date has no note to write into.
	 */
	async journalDayFor(
		date: string,
	): Promise<{ file: TFile; pattern: RegExp } | null> {
		await this.engine.whenDayLinesRead();
		const target = this.engine.dayTarget(date);
		if (!target) return null;
		const pattern = this.engine.dayPatternFor(target.file);
		return pattern ? { file: target.file, pattern } : null;
	}

	private async writeJournalEntry(
		day: { file: TFile; pattern: RegExp },
		date: string,
		name: string,
		style: JournalLogStyle,
		note?: string,
	): Promise<boolean> {
		if (style === "none") return false;
		// Journal writes the line; without it (or on another API version) the contact is still
		// logged here, just not into the week note.
		const api = journalApi(this.app);
		if (!api) return false;
		const content = await this.app.vault.cachedRead(day.file);
		if (dayMentions(content, day.pattern, date.slice(5), name)) return false;
		return api.addDayLine(new Date(`${date}T12:00:00`), { style, name, note: note ?? "" });
	}

	/**
	 * Rewrite every contact-log date to what `dateToken` writes today, so an old log
	 * points at the day it happened instead of at a bare date. One undoable step;
	 * notes whose dates already match are not touched.
	 */
	async relinkLogDates(): Promise<void> {
		if (!this.settings.linkDailyNoteInLog) {
			new Notice("Log dates aren't linked (see the setting); enable it first.");
			return;
		}
		// Exact days come from the week notes, whose day lines load in the background.
		await this.engine.whenDayLinesRead();

		const heading = this.settings.bodyLogHeading;
		let dates = 0;
		await this.trackedMany(
			this.engine.all().map((record) => record.path),
			"Relink contact-log dates",
			async (file) => {
				await this.app.vault.process(file, (data) => {
					const match = findHeading(data, heading);
					if (!match) return data;
					const start = match.afterLine;
					const end = sectionEnd(data, match);
					let changed = 0;
					const body = data
						.slice(start, end)
						.split("\n")
						.map((line) => {
							const next = relinkLogLine(line, (date) => this.dateToken(date));
							if (next !== line) changed++;
							return next;
						})
						.join("\n");
					if (changed === 0) return data;
					dates += changed;
					return data.slice(0, start) + body + data.slice(end);
				});
			},
		);
		if (dates === 0) new Notice("Every log date already points at its day.");
	}

	async setTier(file: TFile, tierId: string | null, opts: WriteOptions = {}): Promise<void> {
		const tier = this.settings.tiers.find((t) => t.id === tierId);
		const label = tier
			? `Set ${file.basename} to ${tier.label}`
			: `Stop tracking ${file.basename}`;

		try {
			const entry = await this.tracked(file, label, async () => {
				await this.app.fileManager.processFrontMatter(file, (fm: MutableFrontmatter) => {
					if (tierId === null) delete fm[FRONTMATTER_KEYS.tier];
					else fm[FRONTMATTER_KEYS.tier] = tierId;
					if (tierId !== null) delete fm[FRONTMATTER_KEYS.paused];
				});
			});
			this.afterWrite(
				tier
					? `${file.basename}: every ${formatCadence(tier.cadenceDays)}.`
					: `${file.basename} is no longer tracked.`,
				entry,
				opts,
			);
		} catch (err) {
			this.reportWriteError(file, err);
		}
	}

	async setCadence(file: TFile, days: number | null): Promise<void> {
		const label =
			days === null
				? `Clear custom cadence for ${file.basename}`
				: `Set ${file.basename} to every ${days} days`;

		try {
			const entry = await this.tracked(file, label, async () => {
				await this.app.fileManager.processFrontMatter(file, (fm: MutableFrontmatter) => {
					if (days === null) delete fm[FRONTMATTER_KEYS.cadence];
					else fm[FRONTMATTER_KEYS.cadence] = days;
				});
			});
			this.afterWrite(
				days === null
					? `${file.basename}: custom cadence removed.`
					: `${file.basename}: every ${days} days.`,
				entry,
			);
		} catch (err) {
			this.reportWriteError(file, err);
		}
	}

	async setPaused(file: TFile, paused: boolean, opts: WriteOptions = {}): Promise<void> {
		const label = paused ? `Stop tracking ${file.basename}` : `Resume ${file.basename}`;
		try {
			const entry = await this.tracked(file, label, async () => {
				await this.app.fileManager.processFrontMatter(file, (fm: MutableFrontmatter) => {
					if (paused) fm[FRONTMATTER_KEYS.paused] = true;
					else delete fm[FRONTMATTER_KEYS.paused];
				});
			});
			this.afterWrite(
				paused ? `${file.basename} won't be tracked.` : `${file.basename} is tracked again.`,
				entry,
				opts,
			);
		} catch (err) {
			this.reportWriteError(file, err);
		}
	}

	async snooze(file: TFile, until: string): Promise<void> {
		if (!isISODate(until)) {
			new Notice(`"${until}" isn't a valid date.`);
			return;
		}
		try {
			const entry = await this.tracked(file, `Snooze ${file.basename}`, async () => {
				await this.app.fileManager.processFrontMatter(file, (fm: MutableFrontmatter) => {
					fm[FRONTMATTER_KEYS.snoozeUntil] = until;
				});
			});
			this.afterWrite(`${file.basename} snoozed until ${until}.`, entry);
		} catch (err) {
			this.reportWriteError(file, err);
		}
	}

	/**
	 * Apply a reviewed contact-import plan as one undoable step.
	 *
	 * Re-checks each change against the note's current value: the preview may be
	 * minutes old, and "only fill empty fields" has to still mean that at the
	 * moment of writing.
	 */
	async applyContactImport(
		plans: PersonPlan[],
		overwriteExisting: boolean,
		onProgress?: (done: number, total: number) => void,
		creations: PersonCreation[] = [],
	): Promise<{ written: number; created: number; skipped: number; failed: string[] }> {
		const snapshots: FileSnapshot[] = [];
		const created: { path: string; content: string }[] = [];
		const failed: string[] = [];
		let skipped = 0;
		const total = plans.length + creations.length;

		// Create the new notes first, so a failure happens before anything is edited.
		for (let i = 0; i < creations.length; i++) {
			const creation = creations[i];
			const name = sanitizeNoteName(creation.name);
			if (name.length === 0) {
				failed.push(creation.name);
				continue;
			}
			const folder = this.newPersonFolder();
			const path = folder.length > 0 ? `${folder}/${name}.md` : `${name}.md`;
			if (this.app.vault.getAbstractFileByPath(path)) {
				// Someone else made it, or it was in the list twice.
				skipped++;
				continue;
			}
			try {
				await this.ensureFolder(folder);
				const fields = contactFields(creation.contact);
				const content = await this.personNoteContent(name, fields);
				const file = await this.app.vault.create(path, content);
				await this.applyPersonFields(file, fields, this.settings.newPersonTier);
				created.push({ path: file.path, content: await this.app.vault.read(file) });
			} catch (err) {
				failed.push(creation.name);
				console.error(`[personal-crm] could not create ${path}`, err);
			}
			onProgress?.(i + 1, total);
			if (i % 25 === 24) await new Promise((r) => window.setTimeout(r, 0));
		}

		for (let i = 0; i < plans.length; i++) {
			const plan = plans[i];
			const file = this.app.vault.getAbstractFileByPath(plan.personPath);
			if (!(file instanceof TFile)) {
				failed.push(plan.personName);
				continue;
			}

			try {
				await this.writes.run(file.path, async () => {
					const before = await this.app.vault.read(file);
					await this.app.fileManager.processFrontMatter(file, (fm: MutableFrontmatter) => {
						for (const change of plan.changes) {
							const current = asDisplay(fm[change.key]);
							// Someone edited it since the preview — leave theirs alone.
							if (current !== change.from) {
								if (!overwriteExisting) {
									skipped++;
									continue;
								}
							}
							fm[change.key] = change.to;
						}
					});
					const after = await this.app.vault.read(file);
					if (before !== after) snapshots.push({ path: file.path, before, after });
				});
			} catch (err) {
				failed.push(plan.personName);
				console.error(`[personal-crm] import failed for ${plan.personPath}`, err);
			}

			onProgress?.(creations.length + i + 1, total);
			// Yield so a few thousand notes don't freeze the window.
			if (i % 25 === 24) await new Promise((r) => window.setTimeout(r, 0));
		}

		if (snapshots.length > 0 || created.length > 0) {
			const parts: string[] = [];
			if (created.length > 0) parts.push(`create ${created.length}`);
			if (snapshots.length > 0) parts.push(`update ${snapshots.length}`);
			this.undo.record(`Contact import: ${parts.join(", ")}`, snapshots, created);
		}

		this.engine.rebuild();
		this.refreshStatusBar();
		return { written: snapshots.length, created: created.length, skipped, failed };
	}

	/**
	 * Insert a dated bullet under the log heading, newest first. With `sameDay`, a day
	 * that already has one gets the note merged into it instead (see contact-log.ts).
	 *
	 * Heading positions come from the metadata cache, which is fence-aware — a
	 * line-scan would happily match a `# Contact log` inside a code block.
	 * `vault.process` makes the read-modify-write atomic.
	 */
	private async appendBodyLog(
		file: TFile,
		date: string,
		note?: string,
		sameDay: { previous?: string; replace?: boolean } | null = null,
	): Promise<void> {
		const heading = this.settings.bodyLogHeading;
		const entry = this.logEntry(date, note);

		await this.app.vault.process(file, (data) => {
			// Located from `data`, inside the callback. Taking the offset from
			// metadataCache was stale after a write — this method's own caller grows
			// the frontmatter first — and the bullet landed inside the YAML, which
			// destroyed it. These bytes are the bytes being written, so they can't lag.
			const match = findHeading(data, heading);
			const day = match && sameDay ? findLogEntry(data, match.afterLine, sectionEnd(data, match), date) : null;
			// `replace` with `previous` mirrors the caller's own note (see logContact): checked
			// again here, on the bytes being written, so an edit since leaves the log alone.
			const mirror = sameDay?.replace === true && Boolean(sameDay.previous?.trim());
			if (day) {
				const bullet = data.slice(day.start, day.noteEnd);
				if (sameDay?.replace && !(mirror && bulletSays(bullet, sameDay.previous ?? ""))) return data;
				const merged = sameDay?.replace
					? setLogNote(bullet, note ?? "")
					: mergeLogNote(bullet, note ?? "", sameDay?.previous);
				return `${data.slice(0, day.start)}${merged}${data.slice(day.noteEnd)}`;
			}
			if (mirror) return data;
			if (match) {
				return `${data.slice(0, match.afterLine)}${entry}\n${data.slice(match.afterLine)}`;
			}

			// Match the note's own top-level sections rather than always using `##`.
			// A deeper heading would nest the log under whatever section precedes it,
			// which is wrong in the outline and makes that section look non-empty.
			const hashes = "#".repeat(shallowestHeadingLevel(data));
			const separator = data.length === 0 || data.endsWith("\n") ? "" : "\n";
			return `${data}${separator}\n${hashes} ${heading}\n${entry}\n`;
		});
	}

	/**
	 * One log entry: a dated bullet, plus the note if there is one.
	 *
	 * A multi-line note is indented to the bullet's text column so every line stays
	 * inside the same list item — otherwise the second line would terminate the
	 * list and render as body text. Blank lines are kept (as indented whitespace) so
	 * paragraph breaks survive.
	 */
	private logEntry(date: string, note?: string): string {
		const bullet = `- ${this.dateToken(date)}`;
		const text = (note ?? "").trim();
		if (text.length === 0) return bullet;

		const [first, ...rest] = text.split(/\r?\n/);
		const indented = rest.map((line) => (line.trim().length === 0 ? "  " : `  ${line}`));
		return [`${bullet} — ${first}`, ...indented].join("\n");
	}

	/**
	 * A log line's date: linked to the exact day when one can be named.
	 *
	 * A note titled by the date is the obvious target. Failing that, the day may live
	 * inside a multi-day note (a week note), and then the link carries the day's block
	 * ID so it opens that day instead of the top of the week. Otherwise the plain date:
	 * a bracketed link to a note that will never exist just litters the graph with
	 * phantoms.
	 */
	private dateToken(date: string): string {
		if (!this.settings.linkDailyNoteInLog) return date;
		if (this.engine.hasNoteTitledDate(date)) return `[[${date}]]`;

		const day = this.engine.dayTarget(date);
		if (day) {
			const target = day.anchor ? `${day.file.basename}#^${day.anchor}` : day.file.basename;
			// Keep the display text a date even when the note is named something else.
			return `[[${target}|${date}]]`;
		}

		const note = this.engine.noteForDate(date);
		if (note) return `[[${note.basename}|${date}]]`;

		// No note for that day. A bare date is tidier, but nothing can read it back
		// — the metadata cache holds links, not prose — so the log entry becomes
		// invisible to the interaction history. Linking anyway keeps it readable,
		// and an unresolved link is still a link as far as the cache is concerned.
		return this.settings.alwaysLinkLogDate ? `[[${date}]]` : date;
	}

	private afterWrite(
		message: string,
		entry: UndoEntry | null,
		opts: WriteOptions = {},
	): void {
		this.engine.rebuild();
		this.refreshStatusBar();
		if (opts.silent) return;

		if (entry) this.noticeWithUndo(message, entry);
		else new Notice(message);
	}

	private reportWriteError(file: TFile, err: unknown): void {
		const detail = err instanceof Error ? err.message : String(err);
		console.error(`[personal-crm] write failed for ${file.path}`, err);
		new Notice(
			`Couldn't update ${file.basename}: ${detail}. Check the note's frontmatter is valid YAML.`,
			10000,
		);
	}

	/**
	 * A confirmation that can be reversed straight from the toast.
	 *
	 * Bound to the specific entry, not "whatever is newest" — two toasts can be on
	 * screen at once, and clicking one must not undo the other's action.
	 */
	private noticeWithUndo(message: string, entry: UndoEntry): void {
		const fragment = createFragment((frag) => {
			frag.appendText(`${message} `);
			const link = frag.createEl("a", { text: "Undo", cls: "prm-notice-undo" });
			link.addEventListener("click", (evt) => {
				evt.preventDefault();
				notice.hide();
				void this.undoSpecific(entry);
			});
		});

		const notice = new Notice(fragment, 7000);
	}

	private async undoSpecific(entry: UndoEntry): Promise<void> {
		const result = await this.undo.undoSpecific(entry);
		this.engine.rebuild();
		this.refreshStatusBar();
		new Notice(result.ok ? `Undid: ${result.label}` : result.reason);
	}

	// ------------------------------------------------------------------ status bar

	refreshStatusBar(): void {
		if (!this.settings.showStatusBar) {
			if (this.statusBarEl) this.statusBarEl.hide();
			return;
		}

		if (!this.statusBarEl) {
			// Created once: re-creating it would re-register the click handler, which
			// is only released on plugin unload.
			this.statusBarEl = this.addStatusBarItem();
			this.statusBarEl.addClasses(["mod-clickable", "prm-status"]);
			setIcon(this.statusBarEl.createSpan({ cls: "prm-status-icon" }), "users");
			this.statusTextEl = this.statusBarEl.createSpan({ cls: "prm-status-count" });
			this.registerDomEvent(this.statusBarEl, "click", () => void this.openDashboard());
		}
		this.statusBarEl.show();

		const stats = this.engine.stats();
		if (this.statusTextEl) {
			this.statusTextEl.setText(stats.overdue > 0 ? String(stats.overdue) : "");
		}
		this.statusBarEl.toggleClass("prm-status-alert", stats.overdue > 0);
		this.statusBarEl.setAttribute(
			"aria-label",
			stats.overdue > 0
				? `${stats.overdue} to reach out to, ${stats.dueSoon} due soon`
				: stats.dueSoon > 0
					? `All caught up — ${stats.dueSoon} due soon`
					: "Personal CRM — all caught up",
		);
	}

	/**
	 * On the first open of each day and after each reminder interval, the pop-up of who to reach out
	 * to. It takes its turn in the plugins' shared startup queue, first (Vault Health's card follows,
	 * in the same spot).
	 */
	private startupReminder(): void {
		if (!this.settings.notifyOnStartup || this.reminderPanel) return;
		const now = Date.now();
		if (!shouldShowReminder(this.lastReminderAt, now, this.settings.reminderIntervalHours)) return;
		// An interval with nobody due isn't spent: someone may still come due by a later open.
		if (this.reminderBuckets().total === 0) return;
		startupQueue().add("personal-crm", 10, async () => {
			const panel = this.openReminder();
			if (!panel) return;
			// Recorded when it actually shows: a queued reminder that never reaches the screen must
			// not spend the interval (2026-10-20). Device-local, so it never lands in data.json.
			this.lastReminderAt = Date.now();
			saveReminderStamp(this.app, this.lastReminderAt);
			await panel.closed;
		});
	}

	private reminderBuckets() {
		return reminderBuckets(
			this.engine.all(),
			todayISO(),
			this.settings.reminderLookaheadDays,
			this.settings.tiers.map((t) => t.id),
		);
	}

	/** Open the reminder now, replacing one already open; null, and nothing shown, when nobody is due. */
	openReminder(): ReminderPanel | null {
		const buckets = this.reminderBuckets();
		if (this.unloaded || buckets.total === 0) return null;
		const previous = this.reminderPanel;
		const panel = new ReminderPanel(this, buckets, () => {
			if (this.reminderPanel === panel) this.reminderPanel = null;
		});
		this.reminderPanel = panel;
		panel.open();
		// A panel the startup queue is waiting on hands its turn to the replacement.
		previous?.replaceWith(panel);
		return panel;
	}
}
