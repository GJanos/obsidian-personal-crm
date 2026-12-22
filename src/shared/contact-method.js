// How a contact happened, as the first words of its note: "Phone. Told him the news." Journal's Day
// entry (a With row's Method dropdown) and Personal CRM's Log contact write it that way, and the
// CRM's contact log and the day's With line keep it as plain text, so the two plugins must agree on
// the words. The note stays free text: a hand-typed method outside the list keeps working and a note
// without one keeps none.
//
// Source: plugin-tools/shared/contact-method.js. `node ../plugin-tools/sync-shared.js` copies it into
// each plugin (see the README); edit it here, never in a copy.
// globals: none

/** The ways a contact happens, as a dropdown offers them. */
export const CONTACT_METHODS = Object.freeze(["In person", "Phone", "Message", "Video call", "Email"]);

// A stored note's leading method and the separator after it: "Message. text", "Phone, text",
// "Email — text", "video  call text". Used only to split a stored note, never on a box's text.
const METHOD_PREFIX = new RegExp(
    `^(${CONTACT_METHODS.map(method => method.replace(" ", "\\s+")).join("|")})(?:\\s*[.,:;—–-]\\s*|\\s+|$)`,
    "i",
);

/**
 * The method a stored note opens with, spelled as CONTACT_METHODS has it, or "" when the note opens
 * with something else. A word that merely starts like a method ("Phones are ringing") is not one:
 * the method has to end where a word ends.
 * @param {string} note
 * @returns {string}
 */
export function methodOf(note) {
    const found = METHOD_PREFIX.exec(String(note ?? "").trim());
    if (!found) return "";
    const spelled = found[1].toLowerCase().replace(/\s+/g, " ");
    return CONTACT_METHODS.find(method => method.toLowerCase() === spelled) ?? "";
}

/**
 * A stored note with its leading method replaced by `method` ("" removes it), the rest kept as
 * typed. With "" this splits a stored note into the box's text (methodOf gives the dropdown's).
 * @param {string} note
 * @param {string} method
 * @returns {string}
 */
export function applyMethod(note, method) {
    const text = String(note ?? "").trim();
    const found = METHOD_PREFIX.exec(text);
    const rest = (found ? text.slice(found[0].length) : text).trim();
    return withNote(rest, method);
}

/**
 * The note a dropdown and a box make: `method` as its first words, then the box as typed. The box
 * is never read for a method — "Phone call about the move" is the user's own text, kept whole.
 * Journal's Day entry builds its With note this way: its box holds the details only, because the
 * stored note was split into the two (methodOf, applyMethod with "") when the day was opened.
 * @param {string} box
 * @param {string} method
 * @returns {string}
 */
export function withNote(box, method) {
    const text = String(box ?? "").trim();
    const chosen = String(method ?? "").trim();
    if (!chosen) return text;
    return text ? `${chosen}. ${text}` : chosen;
}

/**
 * withNote for a box that may already hold what this writes: Personal CRM's Log contact, whose
 * notes box is free text. Only that exact form — `method` alone, or `method.` then a space or the
 * end — is taken as the method already there, so it isn't doubled; any other method word is the
 * user's ("Phone call about the move" stays whole, and so does "Message. Then we met" under Phone).
 * @param {string} box
 * @param {string} method
 * @returns {string}
 */
export function noteWithMethod(box, method) {
    let text = String(box ?? "").trim();
    const chosen = String(method ?? "").trim();
    if (!chosen) return text;
    if (text === chosen) text = "";
    else if (text.startsWith(`${chosen}.`) && /^(?:\s|$)/.test(text.slice(chosen.length + 1))) {
        text = text.slice(chosen.length + 1);
    }
    return withNote(text, chosen);
}
