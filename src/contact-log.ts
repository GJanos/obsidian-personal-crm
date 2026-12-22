/**
 * One entry per day in a person's contact log, for callers that ask for it.
 *
 * The Journal plugin's Day entry saves a day as often as it is edited, so logging a
 * day the log already has adds to that day's bullet instead of writing a second one,
 * and an edited note replaces its old text rather than piling up next to it.
 */

/**
 * The ways a contact happens. Keep the same words as `CONTACT_METHODS` in the Journal
 * plugin (`src/day-entry.ts`): its Day entry reads them back from the day's note.
 */
export const CONTACT_METHODS = ["In person", "Phone", "Message", "Video call", "Email"] as const;

/**
 * The note with `method` as its first words, "Phone. Told him…", the form Journal writes.
 * The box holds the user's own words, so a method word in them is theirs ("Phone call about
 * the move" stays whole); only the exact form this writes, `method` alone or `method. …`,
 * is taken as the method already there, so it isn't doubled.
 */
export function noteWithMethod(note: string, method: string): string {
	let text = note.trim();
	if (!method) return text;
	if (text === method) text = "";
	else if (text.startsWith(`${method}.`) && /^\s|^$/.test(text.slice(method.length + 1))) {
		text = text.slice(method.length + 1).trim();
	}
	return text ? `${method}. ${text}` : method;
}

/** A log bullet: "- 2026-10-17", "- [[2026-10-17]]" or "- [[Note|2026-10-17]]", then " — the note". */
const LOG_LINE = /^[-*] (?:\[\[(?:[^\]|]*\|)?(\d{4}-\d{2}-\d{2})\]\]|(\d{4}-\d{2}-\d{2}))(?: — (.*))?\s*$/;

/** Where `date`'s bullet is between `from` and `to` (offsets of the log section). */
export interface LogEntry {
	start: number;
	/** Offset of the first line's end, before any `\r`. */
	end: number;
	/** The first line. */
	line: string;
	/**
	 * Offset of the bullet's note's end, before any `\r`: after its indented continuation
	 * lines (how a multi-line note is written), or `end` when it has none. A nested list
	 * item (a follow-up task under the bullet) is not the note, and ends it.
	 */
	noteEnd: number;
}

/** A line of a note written under a bullet: indented text that isn't a nested list item. */
const CONTINUATION = /^[ \t]+\S/;
const NESTED_ITEM = /^[ \t]*(?:[-*+]|\d+[.)])(?:[ \t]|$)/;

/** The line starting at `start`: its end (before any `\r`) and where the next one starts. */
function lineAt(content: string, start: number, to: number): { end: number; next: number } {
	const newline = content.indexOf("\n", start);
	if (newline === -1 || newline >= to) return { end: to, next: to };
	return { end: content[newline - 1] === "\r" ? newline - 1 : newline, next: newline + 1 };
}

export function findLogEntry(content: string, from: number, to: number, date: string): LogEntry | null {
	let start = from;
	while (start < to) {
		const { end, next } = lineAt(content, start, to);
		const line = content.slice(start, end);
		const match = LOG_LINE.exec(line);
		if (match && (match[1] ?? match[2]) === date) {
			// A whitespace-only line is a kept paragraph break (see logEntry in main.ts): part
			// of the note only when more of it follows.
			let noteEnd = end;
			for (let at = next; at < to; ) {
				const following = lineAt(content, at, to);
				const text = content.slice(at, following.end);
				if (CONTINUATION.test(text) && !NESTED_ITEM.test(text)) noteEnd = following.end;
				else if (!/^[ \t]+$/.test(text)) break;
				at = following.next;
			}
			return { start, end, line, noteEnd };
		}
		start = next;
	}
	return null;
}

/** A note as one line: its lines trimmed, blanks dropped, joined with spaces. */
const oneLineNote = (note: string): string =>
	note.split(/\r?\n/).map((part) => part.trim()).filter(Boolean).join(" ");

/** A bullet's first line without its note: everything up to the " — " before the text. */
function headOf(line: string): string {
	const text = LOG_LINE.exec(line)?.[3]?.trim() ?? "";
	return text ? line.slice(0, line.lastIndexOf(text)).replace(/ — $/, "") : line.trimEnd();
}

/** A bullet, maybe with continuation lines: its first line's head, and its whole note as one line. */
function splitBullet(bullet: string): { head: string; text: string } {
	const [first, ...more] = bullet.split(/\r?\n/);
	const text = [LOG_LINE.exec(first)?.[3] ?? "", ...more].map((part) => part.trim()).filter(Boolean).join(" ");
	return { head: headOf(first), text };
}

/**
 * A bullet with `note` in it. `bullet` is the bullet's first line and the continuation lines
 * of its note (`findLogEntry`'s `start` to `noteEnd`), which count as the note too. When the
 * note has `previous` (the day's earlier note) the new note takes its place, so an edited
 * note replaces the old text and a cleared one removes it. Otherwise it is added after "; "
 * (after " — " when the bullet has no note yet), unless the note already says it (case
 * aside). A changed bullet is one line: a multi-line note joins into it.
 */
export function mergeLogNote(bullet: string, note: string, previous = ""): string {
	const added = oneLineNote(note);
	const { head, text } = splitBullet(bullet);
	const withText = (next: string): string => (next ? `${head} — ${next}` : head);
	const old = oneLineNote(previous);
	if (text && old && text.includes(old)) {
		const next = text
			.replace(old, () => added)
			.replace(/(?:;\s*){2,}/g, "; ")
			.replace(/^\s*;\s*|\s*;\s*$/g, "")
			.trim();
		return withText(next);
	}
	if (!added || text.toLowerCase().includes(added.toLowerCase())) return bullet;
	return withText(text ? `${text}; ${added}` : added);
}

/**
 * A bullet (as for `mergeLogNote`) with its note replaced by `note` (not joined), the
 * continuation lines included: the day's text is the whole note, so closing a week again
 * keeps the log in step instead of piling edits up. An empty `note` leaves the bullet alone.
 */
export function setLogNote(bullet: string, note: string): string {
	const added = oneLineNote(note);
	if (!added) return bullet;
	return `${splitBullet(bullet).head} — ${added}`;
}

/** A bullet's date as a bare date or a link whose target is the date itself. */
const RELINKABLE_DATE = /^([-*]) (?:\[\[(\d{4}-\d{2}-\d{2})\]\]|(\d{4}-\d{2}-\d{2}))/;

/**
 * The line with its log date replaced by `token(date)`, when the bullet starts with
 * one. Only a bare date and a link whose target is the date itself are rewritten: a
 * `[[Note|2026-10-17]]` link points at another note, and rewriting it would lose that.
 * A line whose date already reads as `token` comes back unchanged.
 */
export function relinkLogLine(line: string, token: (date: string) => string): string {
	const match = RELINKABLE_DATE.exec(line);
	if (!match) return line;
	const date = match[2] ?? match[3];
	const current = match[0].slice(2);
	const next = token(date);
	return next === current ? line : `${match[1]} ${next}${line.slice(match[0].length)}`;
}
