/** One bullet per day in the contact log; an older day never moves the last contact back. */
const Module = require("module");
const assert = require("assert");
const { makeStub, makeVault } = require("./stub-obsidian.cjs");
const harness = require("./build.cjs");

const notices = [];
const stub = makeStub(notices);
Module._load = ((orig) => (r, p, m) => (r === "obsidian" ? stub : orig(r, p, m)))(Module._load);
global.window = { setTimeout, clearTimeout, requestAnimationFrame: (f)=>setTimeout(f,0), cancelAnimationFrame: clearTimeout };

const PluginClass = harness.loadPlugin();

let passed=0, failed=0;
const check=(n,f)=>{try{f();console.log(`  ✓ ${n}`);passed++;}catch(e){console.error(`  ✗ ${n}\n     ${e.message}`);failed++;}};

(async () => {
  const v = makeVault();
  v.addFile("People/Sam.md", "---\ntags:\n  - people\nprm-tier: close\n---\n# Facts\n- met at a talk\n\n## Contact log\n- 2026-08-10 — coffee\n\n## Later\n- 2026-08-17 — not a log line\n");
  const plugin = new PluginClass(v.app, { id: "personal-crm" });
  plugin.__data = { configured: true, notifyOnStartup: false, showStatusBar: false, logToBody: true,
    linkDailyNoteInLog: false, personFolders: ["People"], journalSources: [] };
  await plugin.onload();
  plugin.engine.rebuild();
  const file = v.app.vault.getAbstractFileByPath("People/Sam.md");
  const text = () => v.store.get(file.path);
  const bullets = (date) => text().split("\n").filter((l) => l.startsWith(`- ${date}`));

  const loggedDay = await plugin.hasLogEntry("People/Sam.md", "2026-08-10");
  check("hasLogEntry finds the day's bullet in the log", () => assert.strictEqual(loggedDay, true));
  const elsewhereDay = await plugin.hasLogEntry("People/Sam.md", "2026-08-17");
  check("hasLogEntry ignores a same-dated line under another heading", () => assert.strictEqual(elsewhereDay, false));

  await plugin.logContact(file, "2026-08-17", "Talked over the phone", { merge: true });
  await plugin.logContact(file, "2026-08-17", "Talked over the phone", { merge: true });
  check("logging the same day twice keeps one bullet", () =>
    assert.deepStrictEqual(bullets("2026-08-17").slice(0, 1), ["- 2026-08-17 — Talked over the phone"]));
  check("a same-dated line under another heading isn't the log", () =>
    assert.ok(text().includes("## Later\n- 2026-08-17 — not a log line"), text()));

  await plugin.logContact(file, "2026-08-17", "lunch", { merge: true });
  check("a new note joins the day's bullet", () =>
    assert.ok(text().includes("- 2026-08-17 — Talked over the phone; lunch"), text()));

  await plugin.logContact(file, "2026-08-17", "Talked for an hour", { merge: true, previous: "Talked over the phone" });
  check("an edited note replaces its old text", () =>
    assert.ok(text().includes("- 2026-08-17 — Talked for an hour; lunch"), text()));

  await plugin.logContact(file, "2026-08-10", undefined, { merge: true });
  check("a day logged without a note stays as it was", () =>
    assert.ok(text().includes("- 2026-08-10 — coffee\n"), text()));

  await plugin.logContact(file, "2026-08-17", undefined, { merge: true, previous: "lunch" });
  check("a cleared note takes its old text out", () =>
    assert.ok(text().includes("- 2026-08-17 — Talked for an hour\n"), text()));
  await plugin.logContact(file, "2026-08-17", "Talked", { merge: true, previous: "Talked for an hour" });
  check("a shorter note still replaces the longer one", () =>
    assert.ok(text().includes("- 2026-08-17 — Talked\n"), text()));
  await plugin.logContact(file, "2026-08-17", "paid $& for it", { merge: true, previous: "Talked" });
  check("$ in a note is written as typed", () =>
    assert.ok(text().includes("- 2026-08-17 — paid $& for it\n"), text()));

  await plugin.logContact(file, "2026-08-17", "A whole new note", { merge: true, replaceNote: true });
  check("replaceNote without previous leaves a day the log already has (a note just written there stays)", () =>
    assert.ok(text().includes("- 2026-08-17 — paid $& for it\n"), text()));

  let untouched = text();
  await plugin.logContact(file, "2026-08-17", "A whole new note", { merge: true, replaceNote: true, previous: "what Journal wrote" });
  check("replaceNote over a note the caller didn't write writes nothing at all", () =>
    assert.strictEqual(text(), untouched));

  await plugin.logContact(file, "2026-08-17", "A whole new note", { merge: true, replaceNote: true, previous: "paid $& for it" });
  check("replaceNote over the caller's own note (previous) sets the day's note instead of joining it", () =>
    assert.ok(text().includes("- 2026-08-17 — A whole new note\n"), text()));

  untouched = text();
  await plugin.logContact(file, "2026-08-16", "Lunch", { merge: true, replaceNote: true, previous: "Coffee" });
  check("replaceNote with previous on a day the log doesn't have writes nothing", () =>
    assert.strictEqual(text(), untouched));

  await plugin.logContact(file, "2026-08-10", undefined, { merge: true, replaceNote: true, previous: "coffee" });
  check("replaceNote with an empty note leaves the day's note alone", () =>
    assert.ok(text().includes("- 2026-08-10 — coffee\n"), text()));

  check("an older day doesn't move the last contact back", () =>
    assert.match(text().split("---")[1], /prm-last-contacted: ['"]?2026-08-17/));

  const before = text();
  await plugin.logContact(file, "2026-08-17", "and a walk", { merge: true });
  await plugin.performUndo();
  check("undo takes a merge back exactly", () => assert.strictEqual(text(), before));

  await plugin.logContact(file, "2026-08-17", "again");
  check("without merge every call adds a bullet, as upstream", () =>
    assert.strictEqual(bullets("2026-08-17").length, 3, text()));
  await plugin.logContact(file, "2026-08-01");
  check("without merge an older day still sets the last contact (a wrong date can be corrected)", () =>
    assert.match(text().split("---")[1], /prm-last-contacted: ['"]?2026-08-01/));

  notices.length = 0;
  const undoBefore = plugin.undo.peekUndo();
  await plugin.logContact(file, "2026-08-18", "quiet", { merge: true, silent: true });
  check("silent logs the day without a toast", () => assert.deepStrictEqual(notices, []));
  check("and writes its bullet", () => assert.deepStrictEqual(bullets("2026-08-18"), ["- 2026-08-18 — quiet"]));
  check("and stays off the undo stack: an undo takes back what the user did, not a write they never saw", () =>
    assert.strictEqual(plugin.undo.peekUndo(), undoBefore));

  console.log("\nA batch of logs (Journal's day mentions) is one rebuild, silent and off the undo stack");
  {
    const w = makeVault();
    w.addFile("People/Sam.md", "---\ntags:\n  - people\nprm-tier: close\n---\n## Contact log\n- 2026-12-01 — Lunch at [[Mo]]\n");
    w.addFile("People/Ana.md", "---\ntags:\n  - people\nprm-tier: close\n---\n");
    w.addFile("People/Bo.md", "---\ntags:\n  - people\nprm-tier: close\n---\n## Contact log\n- 2026-12-01 — Her own words\n");
    const p = new PluginClass(w.app, { id: "personal-crm" });
    p.__data = { configured: true, notifyOnStartup: false, showStatusBar: false, logToBody: true,
      linkDailyNoteInLog: false, personFolders: ["People"], journalSources: [] };
    await p.onload();
    p.engine.rebuild();
    const at = (path) => w.app.vault.getAbstractFileByPath(path);
    const bo = w.store.get("People/Bo.md");
    let rebuilds = 0;
    const rebuild = p.engine.rebuild.bind(p.engine);
    p.engine.rebuild = () => { rebuilds++; return rebuild(); };
    notices.length = 0;
    const changed = await p.logContacts([
      { file: at("People/Sam.md"), date: "2026-12-01", note: "Dinner at [[Mo]]", previous: "Lunch at [[Mo]]", replaceNote: true },
      { file: at("People/Ana.md"), date: "2026-12-01", note: "Walked with [[Ana]]", replaceNote: true },
      { file: at("People/Bo.md"), date: "2026-12-01", note: "Saw [[Bo]]", previous: "Saw [[Bo]] briefly", replaceNote: true },
    ]);
    check("an edited mention replaces the bullet the caller wrote", () =>
      assert.ok(w.store.get("People/Sam.md").includes("- 2026-12-01 — Dinner at [[Mo]]\n"), w.store.get("People/Sam.md")));
    check("a new person-day gets its bullet", () =>
      assert.ok(w.store.get("People/Ana.md").includes("- 2026-12-01 — Walked with [[Ana]]"), w.store.get("People/Ana.md")));
    check("a bullet the caller didn't write is left byte for byte", () => assert.strictEqual(w.store.get("People/Bo.md"), bo));
    check("the count is the notes that changed", () => assert.strictEqual(changed, 2));
    check("one rebuild for the whole batch", () => assert.strictEqual(rebuilds, 1));
    check("no toast and no undo entry", () => {
      assert.deepStrictEqual(notices, []);
      assert.strictEqual(p.undo.peekUndo(), null);
    });
    check("the last contact moves to the day", () =>
      assert.match(w.store.get("People/Ana.md").split("---")[1], /prm-last-contacted: ['"]?2026-12-01/));
  }
  {
    const w = makeVault();
    w.addFile("People/Sam.md", "---\ntags:\n  - people\nprm-tier: close\nprm-last-contacted: 2026-12-01\n---\n");
    const p = new PluginClass(w.app, { id: "personal-crm" });
    p.__data = { configured: true, notifyOnStartup: false, showStatusBar: false, logToBody: false,
      linkDailyNoteInLog: false, personFolders: ["People"], journalSources: [] };
    await p.onload();
    p.engine.rebuild();
    const sam = w.store.get("People/Sam.md");
    const changed = await p.logContacts([{ file: w.app.vault.getAbstractFileByPath("People/Sam.md"), date: "2026-12-01", note: "Dinner", previous: "Lunch", replaceNote: true }]);
    check("no body log: an edited note has nothing to mirror, and nothing is written", () => {
      assert.strictEqual(w.store.get("People/Sam.md"), sam);
      assert.strictEqual(changed, 0);
    });
  }

  console.log("\nAn older day's log keeps a newer snooze");
  for (const logToBody of [true, false]) {
    const w = makeVault();
    w.addFile("People/Sam.md", "---\ntags:\n  - people\nprm-tier: close\nprm-last-contacted: 2026-12-01\nprm-snooze-until: 2027-01-15\n---\n## Contact log\n- 2026-12-01 — Phone\n");
    const p = new PluginClass(w.app, { id: "personal-crm" });
    p.__data = { configured: true, notifyOnStartup: false, showStatusBar: false, logToBody,
      linkDailyNoteInLog: false, personFolders: ["People"], journalSources: [] };
    await p.onload();
    p.engine.rebuild();
    const sam = w.app.vault.getAbstractFileByPath("People/Sam.md");
    const fm = () => w.store.get("People/Sam.md").split("---")[1];
    const mode = logToBody ? "log in the body" : "no body log";
    await p.logContact(sam, "2026-11-20", "lunch", { merge: true, replaceNote: true, silent: true });
    if (logToBody) check(`${mode}: replaceNote on a day the log doesn't have adds its bullet`, () =>
      assert.ok(w.store.get("People/Sam.md").includes("- 2026-11-20 — lunch"), w.store.get("People/Sam.md")));
    check(`${mode}: an older day's merge leaves the snooze`, () => assert.match(fm(), /prm-snooze-until: ['"]?2027-01-15/));
    check(`${mode}: and the last contact`, () => assert.match(fm(), /prm-last-contacted: ['"]?2026-12-01/));
    await p.logContact(sam, "2026-12-01", "Phone", { merge: true, silent: true });
    check(`${mode}: a merge of the last contact's own day leaves the snooze`, () =>
      assert.match(fm(), /prm-snooze-until: ['"]?2027-01-15/));
    const older = await p.hasLogEntry("People/Sam.md", "2026-11-20");
    const sameDay = await p.hasLogEntry("People/Sam.md", "2026-12-01");
    const newer = await p.hasLogEntry("People/Sam.md", "2026-12-05");
    const missing = await p.hasLogEntry("People/Nobody.md", "2026-12-01");
    if (logToBody) {
      check(`${mode}: hasLogEntry answers from the log's bullets`, () =>
        assert.deepStrictEqual([older, sameDay, newer], [true, true, false]));
    } else {
      check(`${mode}: hasLogEntry counts a day up to the last contact as logged`, () =>
        assert.deepStrictEqual([older, sameDay, newer], [true, true, false]));
    }
    check(`${mode}: hasLogEntry is false for a missing note`, () => assert.strictEqual(missing, false));
    await p.logContact(sam, "2026-12-05", undefined, { merge: true, silent: true });
    check(`${mode}: a newer day's merge clears the snooze`, () => assert.doesNotMatch(fm(), /prm-snooze-until/));
  }

  console.log("\nReplacing or merging a day's note takes its continuation lines along");
  {
    const w = makeVault();
    w.addFile("People/Sam.md", "---\ntags:\n  - people\nprm-tier: close\n---\n## Contact log\n" +
      "- 2026-12-01 — Phone. Told him.\n  He laughed.\n- 2026-11-30 — older\n" +
      "- 2026-11-29 — Call\n  about the move\n  - [ ] send him the link\n");
    const p = new PluginClass(w.app, { id: "personal-crm" });
    p.__data = { configured: true, notifyOnStartup: false, showStatusBar: false, logToBody: true,
      linkDailyNoteInLog: false, personFolders: ["People"], journalSources: [] };
    await p.onload();
    p.engine.rebuild();
    const sam = w.app.vault.getAbstractFileByPath("People/Sam.md");
    const body = () => w.store.get("People/Sam.md").split("---")[2];
    await p.logContact(sam, "2026-12-01", "Lunch with Sam", { merge: true, replaceNote: true, previous: "Phone. Told him.\nHe laughed.", silent: true });
    check("replaceNote replaces a multi-line note whole", () =>
      assert.ok(body().includes("- 2026-12-01 — Lunch with Sam\n- 2026-11-30 — older\n"), body()));
    await p.logContact(sam, "2026-11-29", "Visit", { merge: true, previous: "Call\nabout the move", silent: true });
    check("an edited multi-line note replaces all its lines, keeping a nested task", () =>
      assert.ok(body().includes("- 2026-11-29 — Visit\n  - [ ] send him the link\n"), body()));
    await p.logContact(sam, "2026-11-29", "visit", { merge: true, silent: true });
    check("a note the bullet already says changes nothing", () =>
      assert.ok(body().includes("- 2026-11-29 — Visit\n  - [ ] send him the link\n"), body()));
  }
  {
    const w = makeVault();
    w.addFile("People/Sam.md", "---\ntags:\n  - people\nprm-tier: close\n---\n## Contact log\n- 2026-12-01 — Phone. Told him.\r\n  He laughed.\r\n- 2026-11-30 — older\r\n");
    const p = new PluginClass(w.app, { id: "personal-crm" });
    p.__data = { configured: true, notifyOnStartup: false, showStatusBar: false, logToBody: true,
      linkDailyNoteInLog: false, personFolders: ["People"], journalSources: [] };
    await p.onload();
    p.engine.rebuild();
    const sam = w.app.vault.getAbstractFileByPath("People/Sam.md");
    await p.logContact(sam, "2026-12-01", "and a walk", { merge: true, silent: true });
    check("a joined note goes after the whole note, CRLF kept", () =>
      assert.ok(w.store.get("People/Sam.md").includes("- 2026-12-01 — Phone. Told him. He laughed.; and a walk\r\n- 2026-11-30 — older\r\n"),
        JSON.stringify(w.store.get("People/Sam.md"))));
  }

  console.log("\nLogging a day that lives in a week note links back to that day");
  {
    const w = makeVault();
    w.addFile("People/Sam.md", "---\ntags:\n  - people\nprm-tier: close\n---\n");
    w.addFile("Weeks/2026-W43.md", "*10-19* ^d1019\nquiet\n\n*10-23* ^d1023\ncall\n");
    const withWeeks = new PluginClass(w.app, { id: "personal-crm" });
    withWeeks.__data = { configured: true, notifyOnStartup: false, showStatusBar: false, logToBody: true,
      linkDailyNoteInLog: true, personFolders: ["People"],
      journalSources: [{ folder: "Weeks", format: "GGGG-[W]WW", dayLine: "^\\*(\\d{2}-\\d{2})\\*(?:\\s+\\^d\\d{4})?\\s*$" }] };
    await withWeeks.onload();
    withWeeks.engine.rebuild();
    await withWeeks.engine.whenDayLinesRead();
    const sam = w.app.vault.getAbstractFileByPath("People/Sam.md");
    await withWeeks.logContact(sam, "2026-10-23", "talked");
    check("the bullet jumps to the day's anchor", () =>
      assert.ok(w.store.get("People/Sam.md").includes("- [[2026-W43#^d1023|2026-10-23]] — talked"), w.store.get("People/Sam.md")));
    check("and the day it names is read back", () =>
      assert.ok(withWeeks.engine.get("People/Sam.md").contactDates.includes("2026-10-23")));
  }
  {
    const w = makeVault();
    w.addFile("People/Sam.md", "---\ntags:\n  - people\nprm-tier: close\n---\n");
    w.addFile("Weeks/2026-W43.md", "*10-19*\nquiet\n\n*10-23*\ncall\n");
    const noAnchors = new PluginClass(w.app, { id: "personal-crm" });
    noAnchors.__data = { configured: true, notifyOnStartup: false, showStatusBar: false, logToBody: true,
      linkDailyNoteInLog: true, personFolders: ["People"],
      journalSources: [{ folder: "Weeks", format: "GGGG-[W]WW", dayLine: "^\\*(\\d{2}-\\d{2})\\*(?:\\s+\\^d\\d{4})?\\s*$" }] };
    await noAnchors.onload();
    noAnchors.engine.rebuild();
    await noAnchors.engine.whenDayLinesRead();
    const sam = w.app.vault.getAbstractFileByPath("People/Sam.md");
    await noAnchors.logContact(sam, "2026-10-23", "talked");
    check("a day line without an anchor still links the week", () =>
      assert.ok(w.store.get("People/Sam.md").includes("- [[2026-W43|2026-10-23]] — talked"), w.store.get("People/Sam.md")));
  }

  console.log("\nRelinking old log dates to the day they name");
  {
    const w = makeVault();
    w.addFile("People/Sam.md", "---\ntags:\n  - people\nprm-tier: close\n---\n" +
      "# Facts\n- seen on 2026-10-23 elsewhere\n\n" +
      "## Contact log\n" +
      "- 2026-10-23 — call\n" +
      "- [[2026-10-19]] — older\n" +
      "- 2026-10-21 — bare, no anchor\n" +
      "- [[2026-10-20, standup|2026-10-20]] — an event note\n" +
      "- [[2026-10-18]] — no note that day\n\n" +
      "## Later\n- 2026-10-23 — not a log line\n");
    w.addFile("Weeks/2026-W43.md", "*10-19* ^d1019\nquiet\n\n*10-20*\nno anchor\n\n*10-21*\nplain\n\n*10-23* ^d1023\ncall\n");
    const relinker = new PluginClass(w.app, { id: "personal-crm" });
    relinker.__data = { configured: true, notifyOnStartup: false, showStatusBar: false, logToBody: true,
      linkDailyNoteInLog: true, personFolders: ["People"],
      journalSources: [{ folder: "Weeks", format: "GGGG-[W]WW", dayLine: "^\\*(\\d{2}-\\d{2})\\*(?:\\s+\\^d\\d{4})?\\s*$" }] };
    await relinker.onload();
    relinker.engine.rebuild();
    await relinker.engine.whenDayLinesRead();
    const before = w.store.get("People/Sam.md");

    await relinker.relinkLogDates();
    const after = w.store.get("People/Sam.md");

    check("a bare date becomes the week's day link", () =>
      assert.ok(after.includes(`- [[2026-W43#^d1023|2026-10-23]] — call`), after));
    check("a date link to its own note becomes the day anchor", () =>
      assert.ok(after.includes(`- [[2026-W43#^d1019|2026-10-19]] — older`), after));
    check("a day whose line has no anchor links the week", () =>
      assert.ok(after.includes(`- [[2026-W43|2026-10-21]] — bare, no anchor`), after));
    check("a link to another note that displays a date is left alone", () =>
      assert.ok(after.includes(`- [[2026-10-20, standup|2026-10-20]] — an event note`), after));
    check("a date no journal note holds keeps its bare text", () =>
      assert.ok(after.includes(`- 2026-10-18 — no note that day`), after));
    check("prose and other sections are untouched", () =>
      assert.ok(after.includes("# Facts\n- seen on 2026-10-23 elsewhere\n"), after));
    check("and a same-dated line under another heading", () =>
      assert.ok(after.includes("## Later\n- 2026-10-23 — not a log line"), after));
    await relinker.performUndo();
    check("undo puts every date back", () => assert.strictEqual(w.store.get("People/Sam.md"), before));
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
})().catch(e => { console.error("SUITE ERROR:", e.stack); process.exit(1); });
