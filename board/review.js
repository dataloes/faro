"use strict";
// One round and your verdict. The draft stays in this browser. The decision leaves it as a file, or is sent to the
// address the site configured; either way "board.py close" checks and records it. Submissions are untrusted: they are
// only ever shown by glass() in board.js and by viewer.js.
(() => {
  let drawn = '', last = '';
  const drafts = new Map(), pending = new Set(), told = new Map();  // told: what became of the last press, until the draft changes

  // The file an entry is looked at by: its website, else its document.
  function lead(files) {
    const pages = files.filter(f => f.kind === "html"), depth = f => f.name.split("/").length;
    return pages.filter(f => /(^|\/)index\.html$/i.test(f.name)).sort((a, b) => depth(a) - depth(b))[0] || pages[0] ||
      files.find(f => /\.(md|txt)$/i.test(f.name)) || (files.length === 1 ? files[0] : null);
  }
  // A site may give an entry a page of its own ("link"): http(s) only, relative to the board.
  function pageLink(link, base) {
    if (typeof link !== "string" || !link) return "";
    try {
      const url = new URL(link, base);
      return /^https?:$/.test(url.protocol) ? url.href : "";
    } catch (e) { return ""; }
  }
  // How a file is shown.
  function look(file) {
    if (file.kind === "words" || /\.(md|markdown)$/i.test(file.name)) return "document";
    if (file.kind === "image") return "picture";
    if (file.kind === "html") return "page";
    return /\.svg$/i.test(file.name) ? "drawing" : /(\.txt|^[^.]*)$/i.test(file.name.split("/").at(-1)) ? "text" : "code";
  }
  // Names people gave to parts and files, as words: "creative-intelligence" and "website/icon.svg".
  const human = name => !/^[a-z0-9]+([-_ ][a-z0-9]+)*$/.test(name) ? name
    : name.length < 3 ? name.toUpperCase() : name[0].toUpperCase() + name.slice(1).replace(/[-_]/g, " ");
  function named(name) {
    const steps = name.split("/"), last = steps.pop();
    return { title: human(last.replace(/\.(md|markdown)$/i, "")), sub: steps.map(human).join(", ") };
  }
  const WHY = { quota: "out of quota", sign_in: "needs a sign-in", missing: "its program is not installed",
    level: "the level is not offered", access: "needs full access" };
  // What the files say happened to one entry, beyond its state.
  function facts(entry, about) {
    const seats = about.evidence?.seats || {}, seat = Object.hasOwn(seats, entry.id) ? seats[entry.id] : null;
    const until = entry.why === "quota" && entry.until ? " until " + new Date(entry.until).toLocaleString([],
      { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }) : "";
    return [WHY[entry.why] && WHY[entry.why] + until, entry.fresh && "started a new conversation",
      seat?.sealed === false && "evidence not sealed", ...(seat?.mismatches || [])].filter(Boolean);
  }
  // Whether the inputs stayed as they were frozen. Empty when nothing is known.
  function basis(about) {
    const freeze = about.evidence?.freeze || (about.frozen?.sha ? "unverified" : "");
    return { verified: "Inputs fixed before the start and unchanged.",
      unverified: "Inputs fixed; not checked against an outside record.",
      changed: "Inputs changed after the start." }[freeze] || "";
  }
  window.boardReviewRules = { lead, pageLink, look, human, named, facts, basis };  // for tools/test_board.py, the panes and the viewer

  // What each participant or task did, folded away: one table for both kinds of round, a step at a time.
  function people(thing, { el, badge, time }) {
    const table = el("table", "people"), head = el("tr"), top = el("thead");
    const steps = [...new Set(thing.entries.map(e => e.wave || 0))].sort((a, b) => a - b);
    for (const name of ["Who", "State", "Time", "How", "Notes"]) {
      const th = el("th", null, name);
      th.scope = "col";
      head.append(th);
    }
    top.append(head);
    table.append(top);
    for (const step of steps) {
      const body = el("tbody");
      if (steps.length > 1) {
        const row = el("tr", "step"), name = el("th", null, step ? "Wave " + step : "Added later");
        name.scope = "rowgroup";
        name.colSpan = 5;
        row.append(name);
        body.append(row);
      }
      for (const e of thing.entries.filter(e => (e.wave || 0) === step)) {
        const row = el("tr"), who = el("th", null, e.model), state = el("td"), spent = el("td", "spent");
        who.scope = "row";
        if (!thing.classic && e.discipline) who.append(el("span", null, human(e.discipline)));
        state.append(badge(e));
        spent.append(time(e) || "");
        const ticks = e.state === "running" ? Object.entries(e.ticks || {}).map(([k, v]) => k + (v ? " delivered" : " not yet")) : [];
        const notes = [e.redone ? "redone" : "", e.note, ...ticks, e.ran ? "reported running " + e.ran : "",
          (e.needs || []).length ? "after " + e.needs.map(human).join(", ") : "", e.optional ? "optional" : "", e.partial ? "went on without some input" : "",
          ...facts(e, thing.about)];
        const said = notes.filter(Boolean).join("; ");
        row.append(who, state, spent, el("td", null, [e.effort && human(e.effort) + " effort", e.harness].filter(Boolean).join(", ")),
          el("td", null, said && said[0].toUpperCase() + said.slice(1)));
        body.append(row);
      }
      table.append(body);
    }
    const box = el("div", "scroll");
    box.tabIndex = 0;
    box.setAttribute("role", "region");
    box.setAttribute("aria-label", "Who did what");
    box.append(table);
    return box;
  }

  window.boardReview = (box, thing, ui) => {
    const { el, button, icon, outcomeWords, view, back, work, verdict: sendTo } = ui;
    const about = thing.about, review = about.review || { brief: [], sources: [] };
    const signature = JSON.stringify([thing, sendTo, ui.implement, ui.dark()]);
    if (signature === drawn && box.childNodes.length) return;
    drawn = signature;

    const same = last === thing.key;
    const active = same && box.contains(document.activeElement) ? document.activeElement : null;
    const focused = active?.dataset.key, selection = active?.id === 'reason' ? [active.selectionStart, active.selectionEnd] : null;
    const open = new Set(same ? [...box.querySelectorAll('details[open]')].map(d => d.dataset.fold) : []);
    last = thing.key;

    const draftKey = "draft." + thing.key;
    let draft = { overall: [], discipline: [], verdicts: {}, reason: "", implement: false };
    try { draft = { ...draft, ...JSON.parse(localStorage.getItem(draftKey) || "{}") }; } catch (e) { /* start empty */ }
    draft = drafts.get(draftKey) || draft;
    const entries = review.sources;
    const judged = entries.filter(e => e.files.length || e.state !== "waiting");
    // the draft remembers the content you judged: when a file changes, its verdict and its entry's tick are gone
    const mark = entry => JSON.stringify([entry.id, ...entry.files.map(f => f.sha256)]);
    const fileMark = (entry, file) => JSON.stringify([entry.id, file.name, file.sha256]);
    const known = new Map(entries.map(e => [mark(e), e]));

    const tally = el('p', 'tally');
    const titles = new Map(thing.entries.map(e => [e.id, [e.title, e.sub].filter(Boolean).join(", ")]));
    const refresh = () => {
      const names = [...draft.overall.map(id => titles.get(known.get(id)?.id)),
        ...draft.discipline.map(id => titles.get(known.get(id)?.id) + " for " + human(known.get(id)?.discipline || ""))];
      const files = Object.keys(draft.verdicts).length;
      tally.replaceChildren(el("b", null, names.length ? (names.length > 1 ? "Winners: " : "Winner: ") + names.join("; ") : "No winner ticked"));
      if (files) tally.append(" " + files + (files === 1 ? " file marked" : " files marked"));
    };
    const save = () => {
      drafts.set(draftKey, draft);
      try { localStorage.setItem(draftKey, JSON.stringify(draft)); } catch (e) { /* this visit only */ }
      told.delete(thing.key);
      tell();
      refresh();
    };

    // The verdict's button and what is said under it, wherever the page has them now.
    function tell() {
      const press = box.querySelector('[data-key="download"]'), line = box.querySelector(".dock .status");
      if (last !== thing.key || !press || !line) return;
      const { words = "", sent = false } = told.get(thing.key) || {};
      press.disabled = sent || pending.has(thing.key);
      const chosen = draft.overall.length || draft.discipline.length;
      press.classList.toggle("primary", Boolean(chosen));
      if (sendTo) press.textContent = chosen ? "Judge and close" : "Close without a winner";
      line.className = "status" + (sent ? " sent" : "");
      line.replaceChildren(...(sent ? [icon("check")] : []), pending.has(thing.key) ? "Sending…" : words);
    }

    // Drop outdated choices permanently, including when a file later reverts.
    const validEntries = new Set(judged.map(mark));
    const validFiles = new Set(judged.flatMap(e => e.files.map(f => fileMark(e, f))));
    const prior = JSON.stringify(draft);
    for (const kind of ['overall', 'discipline']) draft[kind] = draft[kind].filter(id => validEntries.has(id));
    for (const key of Object.keys(draft.verdicts)) if (!validFiles.has(key)) delete draft.verdicts[key];
    const changed = prior !== JSON.stringify(draft);
    if (changed) save(); else refresh();

    function fold(name, key, ...parts) {
      const d = el("details"), s = el("summary", null, name);
      d.dataset.fold = key;
      s.dataset.key = "fold." + key;
      d.open = open.has(key);
      d.append(s, ...parts);
      return d;
    }

    function tick(label, list, id) {
      const line = el("label", "check"), input = el("input");
      input.type = "checkbox";
      input.checked = draft[list].includes(id);
      input.dataset.key = list + "." + id;
      input.onchange = () => {
        draft[list] = draft[list].filter(x => x !== id).concat(input.checked ? [id] : []);
        save();
      };
      line.append(input, label);
      return line;
    }

    function verdict(entry, file) {
      const key = fileMark(entry, file), select = el("select", "pick");
      for (const [value, label] of [["", "No verdict"], ["select", "Select"], ["combine", "Combine"], ["reject", "Reject"]]) {
        const option = el("option", null, label);
        option.value = value;
        select.append(option);
      }
      select.value = draft.verdicts[key] || "";
      select.dataset.key = "v." + key;
      select.setAttribute("aria-label", "Verdict on " + file.name + " of " + entry.model);
      select.onchange = () => {
        if (select.value) draft.verdicts[key] = select.value;
        else delete draft.verdicts[key];
        save();
      };
      return select;
    }

    const advised = new Set((about.advice || []).flatMap(a => a.winners));
    const shown = thing.shown.map(e => ({ ...e, round: thing.title }));
    const kinds = new Set(judged.map(e => e.discipline).filter(Boolean)).size;
    const contested = kinds > 1 && kinds < judged.length;  // several entries for the same part of the work

    function entryPane(entry, i) {
      const own = judged.find(e => e.id === entry.id), below = [], aside = [];
      if (own) {
        const won = tick("Winner", "overall", mark(own));
        won.classList.add("pick");
        aside.push(won);
        const part = !thing.classic && own.discipline ? tick("Best for " + human(own.discipline),"discipline", mark(own)) : null;
        if (part && contested) below.push(part);
        if (advised.has(entry.id)) below.push(el("p", "advised", "Recommended by an AI judge"));
        const files = own.files.map(f => ({ title: named(f.name).title, sub: titles.get(entry.id), files: [f], round: thing.title })), list = el("ul", "files");
        own.files.forEach((f, n) => {
          const row = el("li"), { title, sub } = named(f.name), open = button(title, () => view(files, n), "file-name", "file." + entry.id + "/" + f.name);
          if (sub) open.append(el("span", null, sub));
          row.append(open, verdict(own, f));
          list.append(row);
        });
        const how = [entry.effort && human(entry.effort) + " effort", entry.harness].filter(Boolean).join(", ");
        const inside = [...(how ? [el("p", "note", how)] : []), ...(part && !contested ? [part] : []), list];
        part?.classList.add("pick");
        if (own.more) inside.push(el("p", "note", own.more + " more not listed here. A winner's entry is accepted with them."));
        below.push(fold(own.files.length ? "Details and files (" + (own.files.length + (own.more || 0)) + ")" : "Details", "entry." + entry.id, ...inside));
      }
      return ui.pane(entry, () => view(shown, i), "pane." + entry.id, below, aside);
    }

    // --- top: back, what this is, and everything to read ---
    const nav = el('div', 'review-nav'), backButton = button(null, back, null, "back"), heading = el("h2", null, thing.title);
    backButton.append(icon("left"), "All rounds");
    heading.tabIndex = -1;
    nav.append(backButton);
    const title = el("div", "review-title"), said = el("div"), doing = el("div", "actions");
    said.append(heading);
    if (about.summary && !ui.plan) said.append(el("p", null, about.summary));
    if (review.brief.length) {
      const items = review.brief.map(f => ({ title: named(f.name).title, sub: named(f.name).sub || "What was asked", files: [f], round: thing.title }));
      doing.append(button("What was asked", () => view(items, 0), null, "brief"));
    }
    if (shown.filter(ui.lit).length > 1) {
      const all = button(null, () => view(shown, 0, true), null, "all");
      all.append(icon("columns"), "Side by side");
      doing.append(all);
    }
    title.append(said, doing);
    const page = [nav, title];
    if (changed) page.push(el('p', 'alarm', 'Some entries changed since you last looked, so your marks on them are gone. Look at them again.'));

    if (about.outcome) {
      const done = el("section", "verdict");
      done.append(el("h3", null, outcomeWords(about)));
      if (about.outcome.reason) done.append(el("blockquote", null, about.outcome.reason));
      const row = el("div", "building"), doingNow = work(thing);
      row.append(...doingNow);
      if (doingNow.length) done.append(row);
      page.push(done);
    }

    // --- the entries ---
    if (ui.plan) page.push(ui.plan(thing));
    else if (shown.length) {
      const grid = el("ul", "entries");
      grid.dataset.n = Math.min(3, shown.length);
      grid.append(...shown.map(entryPane));
      page.push(grid);
    } else page.push(ui.scene("Nothing here yet", "Each entry shows up as soon as something is delivered."));

    // --- your verdict ---
    const closed = thing.phase !== "waiting" || Boolean(about.outcome);
    if (judged.length) {
      const form = el('section', 'dock'), label = el('label', null, 'Why?'), reason = el('textarea');
      const status = el("p", "status");
      form.setAttribute("aria-label", "Your verdict");
      status.setAttribute("role", "status");
      reason.required = true;
      reason.id = label.htmlFor = "reason";
      reason.rows = 2;
      reason.placeholder = "What decided it, in a sentence or two";
      reason.value = draft.reason;
      reason.dataset.key = "reason";
      reason.oninput = () => { draft.reason = reason.value; save(); };
      const build = el("label", "check"), wanted = el("input");
      wanted.type = "checkbox";
      wanted.checked = draft.implement;
      wanted.dataset.key = "implement";
      wanted.onchange = () => { draft.implement = wanted.checked; save(); };
      build.append(wanted, "Have it built");
      // ticking this starts nothing: where there is an Implement button, that click does
      build.title = ui.implement ? "Nothing starts yet: once the verdict is recorded, Implement starts the work." : "Recorded with the verdict.";

      // Where a site configured an address, the judgment goes there in one click and "board.py close" runs on that side.
      async function send(decision, counts) {
        if (pending.has(thing.key)) return;
        pending.add(thing.key);
        tell();
        let code = 0;
        try {
          // a redirect, to a sign-in page for example, is not a "taken"
          code = (await fetch(sendTo, { method: "POST", cache: "no-store", redirect: "error",
            headers: { "Content-Type": "application/json" }, body: JSON.stringify(decision) })).status;
        } catch (e) { /* no answer at all */ }
        pending.delete(thing.key);
        const sent = (code >= 200 && code < 300) || code === 409;  // 409: this very judgment is there already
        told.set(thing.key, { sent, words: sent ? "Sent with " + counts + ". The round closes by itself once it is recorded."
          : "Not confirmed as taken (" + (code || "no answer") + "). You can press again." });
        tell();
      }

      function give() {
        const picked = list => draft[list].filter(id => known.has(id)).map(id => known.get(id));
        const seen = e => ({ source: e.id, files: Object.fromEntries(e.files.map(f => [f.name, f.sha256])) });
        const winners = [...picked("overall").map(seen),
          ...picked("discipline").map(e => ({ ...seen(e), discipline: e.discipline }))];
        const contributions = entries.flatMap(e => e.files.map(f => ({
          source: e.id, file: f.name, sha256: f.sha256, verdict: draft.verdicts[fileMark(e, f)]
        }))).filter(c => c.verdict);
        if (!draft.reason.trim()) {
          told.set(thing.key, { words: "Say why first: a verdict is recorded with its reason." });
          tell();
          reason.focus();
          return;
        }
        const decision = { schema: "faro-decision/1", beam: thing.key, made_at: new Date().toISOString(),
          winners, contributions, reason: draft.reason.trim(), implement: draft.implement };
        const counts = (winners.length || "no") + (winners.length === 1 ? " winner" : " winners") +
          (contributions.length ? ", " + contributions.length + (contributions.length === 1 ? " file marked" : " files marked") : "");
        if (sendTo) return send(decision, counts);
        const name = "decision-" + thing.key.replace(/[^A-Za-z0-9._-]/g, "_") + ".json", link = el("a");
        link.href = URL.createObjectURL(new Blob([JSON.stringify(decision, null, 2) + "\n"], { type: "application/json" }));
        link.download = name;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 0);
        told.set(thing.key, { words: "Downloaded " + name + ": " + counts + ". It counts once that file is recorded; the board's guide says how." });
        tell();
      }

      const give_ = button(sendTo ? 'Judge and close' : 'Download verdict', give, 'primary', "download");
      const hint = el("p", "note", (judged.length > 1 ? "Several can win: tick each one, and say what to keep from which. " : "") + "Your draft stays in this browser.");
      const why = el("div", "why"), finish = el("div", "finish");
      why.append(label, reason);
      finish.append(build, give_);
      form.append(tally, why, finish, status, hint);
      if (closed) {
        const again = fold(about.outcome ? "Judge it again" : "Give a verdict anyway", "judge", el("p", "note", about.outcome ? "The verdict above is kept; a new one is added beside it." : about.settled ? "This round is already " + about.settled + "; nothing here is asked of you." : "Your own step in this round is already on record."), form);
        again.className = "again";
        const show = () => box.classList.toggle("judging", again.open);
        again.addEventListener("toggle", show);
        page.push(again);
        box.classList.toggle("judging", again.open);
      } else {
        box.classList.add("judging");
        page.push(form);
      }
    } else box.classList.remove("judging");

    // --- folded away ---
    const more = el("section", "more");
    (about.advice || []).forEach((a, n) => {
      const names = a.winners.map(id => titles.get(id) || id);
      more.append(fold(a.kind === 'distill' ? 'Combined version by an AI' : 'Advice from an AI judge (it decides nothing)', "advice." + n,
        el("p", "note", [a.by.model, a.by.effort && a.by.effort + " effort", a.by.harness].filter(Boolean).join(", ") + (names.length ? ". Would pick " + names.join(", ") + "." : "")),
        window.boardWords(a.reason)));
    });
    const kind = [ui.plan && about.summary, about.lens && "Model choice: " + about.lens, basis(about)].filter(Boolean).map(words => el("p", "note", words));
    more.append(fold("Who did what", "people", ...kind, people(thing, ui)));
    page.push(more);

    box.replaceChildren(...page);
    tell();
    if (focused) {
      const again = box.querySelector('[data-key="' + CSS.escape(focused) + '"]');
      if (again) again.focus({ preventScroll: true });
      if (selection && again?.id === "reason") again.setSelectionRange(...selection);
    }
  };
})();
