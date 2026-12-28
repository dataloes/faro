"use strict";
// The Lantern Room: the work first, then what it is. Open rounds are on screen; approved, finished and superseded ones
// leave it by themselves and come back through the filters. viewer.js shows pages, review.js takes the verdict.
// Loaded in the head, so a remembered light or dark choice is applied before the first paint.
(() => {
  const root = document.documentElement;
  try {
    const stored = localStorage.getItem("theme");
    if (stored === "light" || stored === "dark") root.dataset.theme = stored;
  } catch (e) { /* storage may be blocked */ }
  const dark = () => root.dataset.theme ? root.dataset.theme === "dark" : matchMedia("(prefers-color-scheme:dark)").matches;

  const EVERY = 15, STALE = 180;  // seconds between reads, and how old a status may be before it is called old
  const LOOK = {
    done: ['done', 'Done'], running: ['run', 'Working'], owner: ['you', 'Waiting for you'],
    stuck: ['bad', 'Stuck'], failed: ['bad', 'Failed'], stopped: ['bad', 'Stopped midway'],
    unavailable: ['bad', 'Unavailable'], blocked: ['bad', 'Blocked'], queued: ['', 'Queued'],
    waiting: ['', 'Waiting'], disqualified: ['', 'Disqualified'],
    unconfirmed: ['', 'Started, cannot confirm'], unknown: ['', 'Unknown']
  };

  // --- small helpers, shared with the review through "ui" ---
  const span = m => m < 60 ? m + " min" : Math.floor(m / 60) + " h " + (m % 60) + " min";
  const mins = iso => Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const button = (text, act, cls, key) => {
    const b = el("button", cls, text);
    b.type = "button";
    b.onclick = act;
    if (key) b.dataset.key = key;
    return b;
  };
  const $ = id => document.getElementById(id);
  const icon = id => {
    const ns = 'http://www.w3.org/2000/svg', svg = document.createElementNS(ns, 'svg');
    const use = document.createElementNS(ns, 'use');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('aria-hidden', 'true');
    use.setAttribute('href', '#' + id);
    svg.append(use);
    return svg;
  };
  const stateIcon = { done: 'check', run: 'active', bad: 'alert', you: 'person' };
  const sign = item => icon(stateIcon[group(item)] || (item.state === 'disqualified' ? 'ban' : 'clock'));
  const mark = item => Object.hasOwn(LOOK, item.state) ? LOOK[item.state] : LOOK.unknown;
  const group = item => mark(item)[0];
  function badge(item) {
    const [cls, name] = mark(item), node = el('span', 'badge ' + cls);
    node.append(sign(item), name);
    return node;
  }
  const human = name => window.boardReviewRules.human(name);
  // A page or a list with nothing in it: the lantern, lit or out, what that means, and the way on.
  function scene(title, line, acts = [], lamp = "") {
    const box = el("div", "scene " + lamp), ns = "http://www.w3.org/2000/svg", svg = document.createElementNS(ns, "svg"), use = document.createElementNS(ns, "use");
    svg.setAttribute("class", "lantern");
    svg.setAttribute("aria-hidden", "true");
    use.setAttribute("href", "#lantern");
    svg.append(use);
    box.append(svg, el("h2", null, title));
    if (line) box.append(el("p", null, line));
    if (acts.length) {
      const row = el("div", "actions");
      row.append(...acts);
      box.append(row);
    }
    return box;
  }
  // A running time is moved on every minute without drawing the page again.
  function time(item) {
    if (item.state === "running" && item.since) {
      const node = el("span", "time", span(mins(item.since)));
      node.dataset.since = item.since;
      return node;
    }
    return item.minutes != null ? el("span", "time", span(item.minutes)) : null;
  }

  // --- the board's rules ---
  function count(list) {
    const n = { done: 0, running: 0, look: 0, you: 0, all: 0 };
    for (const item of list) {
      if (item.state === "disqualified") continue;
      n.all++;
      if (item.state === "done") n.done++;
      else if (item.state === "running") n.running++;
      else if ((LOOK[item.state] || [])[0] === "bad") n.look++;
      else if (item.state === "owner") n.you++;  // your turn, not a problem
    }
    return n;
  }
  const look = n => n + (n === 1 ? " needs a look" : " need a look");
  const words = n => n.done + " of " + n.all + " done · " + n.running + " working" + (n.look ? " · " + look(n.look) : "") +
    (n.you ? " · " + n.you + " waiting for you" : "");

  // Is there work that should be moving: stopped, queued, or waiting with all it needs finished? What waits for you,
  // or behind what waits for you, is not.
  function unattended(tasks) {
    const over = ["done", "stuck", "failed", "unavailable", "blocked", "disqualified"];
    const open = new Set(tasks.filter(t => !over.includes(t.state)).map(t => t.node));
    return tasks.some(t => ["stopped", "unconfirmed", "queued"].includes(t.state) ||
      (t.state === "waiting" && !t.needs.some(node => open.has(node))));
  }
  window.boardRules = { count, words, unattended };  // for tools/test_board.py

  const toSend = (about, handoff) => Boolean(handoff && about.outcome && about.outcome.implement &&
    !about.progress.some(p => p.run === about.outcome.run));

  // Where a round stands, from its own data alone; nobody closes anything by hand.
  function phaseOf(thing, handoff) {
    const about = thing.about;
    if (about.settled) return about.settled;  // the site says it is decided elsewhere: "approved" or "superseded"
    if (about.stage === "run") return "running";
    if (about.stage === "prepare") return "planned";
    if (about.stage === "closed") {
      if (toSend(about, handoff)) return "waiting";  // your click to have it built is still to come
      if (about.progress.some(p => p.run === about.outcome.run && p.state !== "done")) return "running";
      return about.outcome.winners.length ? "approved" : "finished";
    }
    // your own step inside the run is on record and everything after it is done
    if (!thing.classic && about.stage === "review" && thing.items.some(t => t.model === "Owner" && t.state === "done")) return "finished";
    return "waiting";
  }

  // Something to look at, not only a state.
  const lit = item => Boolean(item.thumbs || (item.files || []).length || Object.keys(item.previews || {}).length);

  // Every classic Beam and every Lens run as one kind of thing, a round, with its entries.
  function rounds(data) {
    const list = [], versions = data.versions || [];
    const add = (key, title, about, items, base, classic) => {
      const found = new Map(((about.review || {}).sources || []).map(s => [s.id, s]));
      const won = new Set(((about.outcome || {}).winners || []).map(w => w.source));
      const entries = base.map(b => {
        const s = found.get(b.id);
        found.delete(b.id);
        return { files: [], ...b, ...s, state: b.state };
      }).concat([...found.values()]);  // a distillation is an entry without a seat of its own
      for (const e of entries) e.won = won.has(e.id);
      const parts = new Set(entries.map(e => e.discipline).filter(Boolean)), models = new Set(entries.map(e => e.model));
      for (const e of entries) {
        const part = parts.size > 1 && human(e.discipline || "");
        e.title = part && models.size === 1 ? part : e.model;
        e.sub = part && models.size > 1 ? part : "";
      }
      const thing = { key, title, about, items, entries, classic, n: count(items), versions: versions.filter(v => v.of === key) };
      thing.phase = phaseOf(thing, data.handoff);
      // the entries to look at: what was accepted first, then the rest, then newer pages that came after
      const extra = (state, first) => thing.versions.filter(v => v.state === state && Boolean(v.first) === first).map(v => ({ ...v, won: state === "approved", state: "done" }));
      const seen = entries.filter(e => lit(e) || !["waiting", "queued"].includes(e.state));
      thing.shown = [...extra("approved", true), ...seen.filter(e => e.won), ...extra("approved", false), ...seen.filter(e => !e.won), ...extra("open", false)];
      list.push(thing);
    };
    for (const r of data.runs) add("r." + r.id, r.title, r, r.tasks, r.tasks.map(t => ({ ...t, discipline: t.node })), false);
    const c = data.classic;
    if (c && c.participants.length) for (const b of c.beams) {
      const base = c.participants.map(p => ({ ...p, ...c.cells[p.id][b.id] }));
      add("b." + b.id, b.name, b, base, base, true);
      list.at(-1).beam = b;
    }
    return list;
  }

  function outcomeWords(about) {
    const o = about.outcome;
    if (!o) return "";
    const names = o.winners.map(w => (w.model || w.source) + (w.discipline ? " for " + human(w.discipline) : ""));
    return (names.length ? "Approved: " + names.join(", ") : "Closed without a winner") + (o.records > 1 ? " (decided " + o.records + " times)" : "");
  }

  // --- pictures ---
  // Read or fetched once it comes near the screen.
  const near = new WeakMap();
  let watcher = null;
  function lazily(node, act) {
    watcher ||= new IntersectionObserver(seen => {
      for (const { target, isIntersecting } of seen) if (isIntersecting) {
        watcher.unobserve(target);
        const go = near.get(target);
        near.delete(target);
        go();
      }
    }, { rootMargin: "400px" });
    near.set(node, act);
    watcher.observe(node);
  }
  let sizes = null;
  const resized = new WeakMap();
  function onSize(node, act) {
    sizes ||= new ResizeObserver(list => { for (const e of list) resized.get(e.target)?.(); });
    resized.set(node, act);
    sizes.observe(node);
  }

  // One entry as a lit pane: its picture, else the top of its page or document, else its state.
  function glass(item) {
    const box = el("span", "glass"), mode = dark() ? "dark" : "light", { picture } = window.boardViewer;
    const { lead, look } = window.boardReviewRules, main = lead(item.files || []);
    const src = picture(item.thumbs, mode) || picture(item.previews, mode) || (main && main.kind === "image" ? main.url : "");
    if (src) {
      const img = el("img");
      img.loading = "lazy";
      img.decoding = "async";
      img.alt = "";
      img.src = src;
      box.append(img);
    } else if (main && main.url) {
      const small = el("span", main.kind === "html" ? "mini" : "paper");
      box.append(small);
      lazily(box, () => fetch(main.url).then(a => a.ok ? a.text() : "").then(text => {
        const how = look(main);
        if (how === "document") { small.append(window.boardWords(text.slice(0, 2400), false)); return; }
        if (how !== "page") { small.className += " " + how; small.textContent = text.slice(0, 1600); return; }
        const frame = el("iframe");
        frame.setAttribute("sandbox", "");  // no scripts, no forms, no way out
        frame.tabIndex = -1;
        frame.title = item.title;
        frame.srcdoc = text;
        small.inert = true;
        small.append(frame);
        onSize(box, () => { frame.style.scale = box.clientWidth / 1200; });
      }).catch(() => { /* the pane stays plain; opening it says why */ }));
    } else {
      box.className += " unlit " + group(item);
      box.append(sign(item), mark(item)[1]);
    }
    return box;
  }

  function pane(item, open, key, extra = [], aside = []) {
    const li = el("li", "pane" + (item.won ? " won" : "")), b = button(null, open, "open", key), cap = el("div", "cap");
    b.setAttribute("aria-label", "Open " + [item.title, item.sub].filter(Boolean).join(", "));
    b.append(glass(item));
    const name = el("span", "name");
    name.append(el("b", null, item.title));
    if (item.sub) name.append(el("span", null, item.sub));
    cap.append(name);
    if (item.won) cap.append(el("span", "badge won", "Approved"));
    else if (item.state !== "done") cap.append(...(b.querySelector(".unlit") ? [] : [badge(item)]), time(item) || "");
    cap.append(...aside);
    li.append(b, cap, ...extra);
    return li;
  }

  // --- the plan: a run with nothing to look at yet is a picture of its tasks, drawn by flow.js ---
  const isPlan = thing => !thing.classic && !thing.about.outcome && !thing.shown.some(lit) && (!thing.about.review || ["running", "planned"].includes(thing.phase));
  const idle = thing => thing.phase === "running" && !thing.classic && !thing.about.active && unattended(thing.items);

  function standing(thing) {
    const row = el("div", "progress");
    row.append(meter(thing.n.done, thing.n.all), el("span", null, words(thing.n)));
    if (idle(thing)) row.append(el("span", "badge bad", "Nothing is working on it"));
    return row;
  }

  // Such runs hang side by side in one window, one pane each.
  function planWindow(things, flow, open) {
    const part = el("section", "round-card"), panes = el("ul", "entries runs");
    panes.dataset.n = Math.min(3, things.length);
    panes.append(...things.map(thing => {
      const { done, all, look, you } = thing.n, li = el("li", "pane"), b = button(null, () => open(thing.key), "open", "open." + thing.key), glass = el("span", "glass"), cap = el("div", "cap");
      b.setAttribute("aria-label", "Open round: " + thing.title);
      glass.append(flow.small(thing));
      b.append(glass);
      cap.append(el("b", "name", thing.title));
      if (look) glass.append(badge({ state: "stuck" }));
      else if (you) glass.append(badge({ state: "owner" }));
      else if (idle(thing)) glass.append(el("span", "badge bad", "Nothing is working on it"));
      cap.append(el("span", "time", thing.about.planning ? "Being planned" : done + " of " + all));
      li.append(b, cap);
      return li;
    }));
    part.append(panes);
    return part;
  }

  // --- implementation: only where a site configured an address, one click per run, and what the site then reports ---
  const BUILD = { accepted: 'Accepted for building', running: 'Being built', done: 'Built', failed: 'Building failed', unknown: 'Unknown' };
  const sending = new Set(), reports = new Map(), sent = new Set();
  const wasSent = run => { try { return sent.has(run) || !!localStorage.getItem("board.sent." + run); } catch (e) { return sent.has(run); } };
  let handoff = null;  // {url} from the status file

  function meter(done, all) {  // the words beside it say the same
    const bar = el("progress");
    bar.max = all || 1;
    bar.value = done;
    bar.setAttribute("aria-hidden", "true");
    return bar;
  }

  function work(thing) {
    const about = thing.about, parts = [];
    for (const p of about.progress || []) {
      const cls = { failed: 'bad', done: 'done', accepted: '' }[p.state] ?? 'run', line = el('div', 'build'), name = el("span", "badge " + cls), said = el("p");
      name.append(icon(stateIcon[cls] || "clock"), BUILD[p.state] || BUILD.unknown);
      line.append(name);
      if (p.total && p.done != null && p.state !== "done") line.append(meter(p.done, p.total));
      said.append([p.step && p.step[0].toUpperCase() + p.step.slice(1), p.total != null && p.done != null ? p.done + " of " + p.total + " done" : "",
        p.run === (about.outcome || {}).run ? "" : "for verdict " + p.decision].filter(Boolean).join(", "));
      if (p.updated) {
        const when = el("span", null, span(mins(p.updated)));
        when.dataset.since = p.updated;
        said.append(said.textContent ? ", reported " : "Reported ", when, " ago");
      }
      line.append(said);
      if (p.link) {
        const link = el("a", "button", "Open the result");
        link.append(icon("out"));
        link.href = p.link;
        link.dataset.key = 'result.' + p.run;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        line.append(link);
      }
      parts.push(line);
    }
    // no button inside another site's frame, where a click could be tricked out of you
    if (!toSend(about, handoff) || window.top !== window) return parts;
    const run = about.outcome.run, note = el("span", "note");
    note.setAttribute("role", "status");
    note.textContent = reports.get(run) || 'Starts the building of what you approved.';
    if (wasSent(run)) {
      note.textContent = reports.get(run) || 'Sent for implementation, waiting for the first report';
      return [...parts, note];
    }
    const go = button("Implement", async () => {
      if (sending.has(run) || wasSent(run)) return;
      sending.add(run);
      go.disabled = true;
      note.textContent = 'Sending…';
      let code = 0;
      try {
        // a redirect, to a sign-in page for example, is not a "taken"
        code = (await fetch(handoff.url, { method: "POST", cache: "no-store", redirect: "error", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ schema: "faro-handoff/1", beam: thing.key, decision: about.outcome.decision, run }) })).status;
      } catch (e) { /* no answer at all */ }
      if ((code >= 200 && code < 300) || code === 409) {  // 409: somebody already sent it
        sent.add(run);
        try { localStorage.setItem("board.sent." + run, "1"); } catch (e) { /* this visit only */ }
        note.textContent = code === 409 ? 'Already being implemented.' : 'Sent for implementation, waiting for the first report';
      } else {
        note.textContent = "Not confirmed as taken (" + (code || "no answer") + "). You can press again: it is the same run.";
      }
      sending.delete(run);
      reports.set(run, note.textContent);
      go.disabled = false;
      for (const b of document.querySelectorAll('[data-implementation]')) {  // it may have been drawn again meanwhile
        if (b.dataset.implementation !== run) continue;
        b.nextElementSibling.textContent = note.textContent;
        if (wasSent(run)) b.remove(); else b.disabled = false;
      }
    }, 'primary', 'implement.' + run);
    go.dataset.implementation = run;
    if (sending.has(run)) { go.disabled = true; note.textContent = 'Sending…'; }
    return [...parts, go, note];
  }

  // --- home ---
  const FILTERS = [["open", "Open"], ["approved", "Approved"], ["finished", "Finished"], ["superseded", "Superseded"], ["all", "Everything"]];
  function fromAddress() {
    const q = new URLSearchParams(location.hash.slice(1));
    return { show: q.get("show") || "open", review: q.get("review") };
  }
  const addressOf = at => "#" + new URLSearchParams([["show", at.show], ...(at.review ? [["review", at.review]] : [])]);

  function pager(strip) {
    const box = el("div", "pager"), said = el("span"), calm = () => matchMedia("(prefers-reduced-motion:reduce)").matches;
    const move = (by, id, name) => {
      const b = button(null, () => strip.scrollBy({ left: by * strip.clientWidth, behavior: calm() ? "auto" : "smooth" }), "round", strip.dataset.strip + id);
      b.setAttribute("aria-label", name);
      b.append(icon(id));
      return b;
    };
    const back = move(-1, "left", "Previous entries"), on = move(1, "right", "Next entries");
    const tell = () => {
      const all = strip.children.length, wide = strip.scrollWidth / all || 1;
      const first = Math.round(strip.scrollLeft / wide), last = Math.min(all, first + Math.max(1, Math.round(strip.clientWidth / wide)));
      box.hidden = strip.scrollWidth <= strip.clientWidth + 4;
      said.textContent = (last - first > 1 ? first + 1 + "–" + last : last) + " of " + all;
      back.disabled = first === 0;
      on.disabled = last === all;
    };
    strip.addEventListener("scroll", tell, { passive: true });
    onSize(strip, tell);
    box.append(back, said, on);
    return box;
  }

  // The work, with what it is underneath: a row of panes and one line of label.
  function card(key, title, line, items, view, actions, below = []) {
    const part = el("section", "round-card"), sill = el("div", "sill"), about = el("div", "about"), name = el("h3", null, title);
    name.id = "h." + key;
    part.setAttribute("aria-labelledby", name.id);
    const shown = items.map(i => ({ ...i, round: title }));
    about.append(name);
    if (line) about.append(el("p", null, line));
    sill.append(about);
    if (shown.length) {
      const strip = el("ul", "strip");
      strip.dataset.strip = key;
      strip.dataset.n = Math.min(3, shown.length);
      strip.append(...shown.map((item, i) => pane(item, () => view(shown, i), "pane." + key + "." + i)));
      part.append(strip);
      sill.append(pager(strip));
      if (shown.filter(lit).length > 1) {
        const all = button(null, () => view(shown, 0, true), null, "all." + key);
        all.append(icon("columns"), "Side by side");
        all.setAttribute("aria-label", "Side by side: " + title);
        actions = [all, ...actions];
      }
    }
    const doing = el("div", "actions");
    doing.append(...actions);
    sill.append(doing);
    part.append(sill, ...below);
    return part;
  }

  function roundCard(thing, view, open) {
    const about = thing.about, phase = thing.phase;
    const judge = button(phase === "waiting" && about.review && !about.outcome ? "Judge" : "Open round", () => open(thing.key), null, "open." + thing.key);
    judge.setAttribute("aria-label", judge.textContent + ": " + thing.title);
    if (judge.textContent === "Judge") judge.className = "primary";
    const below = [], line = about.summary || (phase === "planned" ? "Prepared, not started" : thing.entries.length + " entries");
    if (about.outcome) below.push(el("p", "outcome", outcomeWords(about)));
    if (phase === "running" && about.stage === "run") below.push(standing(thing));
    const doing = work(thing);
    if (doing.length) {
      const row = el("div", "building");
      row.append(...doing);
      below.push(row);
    }
    // under Approved only what was accepted is on the card; the rest is in the opened round
    const won = phase === "approved" ? thing.shown.filter(e => e.won) : [];
    return card(thing.key, thing.title, line, won.length ? won : thing.shown, view, [judge], below);
  }

  const olderCard = (thing, view) => card("old." + thing.key, thing.title + ", earlier versions", "Newer versions took their place.",
    thing.versions.filter(v => v.state === "superseded").map(v => ({ ...v, state: "done" })), view, []);

  // What a site shows beside the rounds, wallpapers for example: all of it at once, nothing to judge.
  function galleryPart(gallery, view) {
    const part = el("section", "round-card"), top = el("div", "review-title"), said = el("div"), grid = el("ul", "entries");
    const shown = gallery.items.map(i => ({ ...i, state: "done", round: gallery.title })), { pageLink } = window.boardReviewRules;
    said.append(el("h2", null, gallery.title));
    if (gallery.summary) said.append(el("p", null, gallery.summary));
    top.append(said);
    grid.dataset.n = Math.min(3, shown.length);
    grid.append(...shown.map((item, i) => {
      const href = pageLink(item.link, location.href), link = el("a", null, item.linkName || "Open live page");
      link.href = href;
      link.setAttribute("aria-label", link.textContent + ": " + item.title);
      return pane(item, () => view(shown, i), "pane." + gallery.id + "." + i, [], href ? [link] : []);
    }));
    part.append(top, grid);
    return part;
  }

  // What a filter says when nothing is in it.
  const NOTHING = {
    open: ["Nothing needs you", "New rounds show up here by themselves."],
    approved: ["Nothing approved yet", "A round moves here once your verdict names a winner."],
    finished: ["Nothing finished yet", "Rounds that ended without a winner to pick are kept here."],
    superseded: ["Nothing superseded", "Pages that a newer version replaced are kept here."]
  };

  document.addEventListener("DOMContentLoaded", () => {
    const view = window.boardViewer({ el, button, icon, dark, ...window.boardReviewRules });
    const flow = window.boardFlow({ el, time, group, mark, human, count });
    let state = null, failed = false, tried = 0, busy = false, drawn = "", at = fromAddress();

    const paint = () => {
      $("t").replaceChildren(icon(dark() ? 'sun' : 'moon'));
      $("t").title = dark() ? 'Use light mode' : 'Use dark mode';
      $("t").setAttribute("aria-pressed", dark());
      draw();  // the panes show each page in the same light
    };
    $("t").onclick = () => {
      root.dataset.theme = dark() ? "light" : "dark";
      try { localStorage.setItem("theme", root.dataset.theme); } catch (e) { /* not remembered then */ }
      paint();
    };
    matchMedia("(prefers-color-scheme:dark)").addEventListener("change", paint);

    function go(next) {
      at = next;
      history.pushState(null, "", addressOf(at));
      draw();
    }
    const openReview = key => {
      go({ ...at, review: key });
      scrollTo(0, 0);
      $("review").querySelector("h2")?.focus({ preventScroll: true });
    };
    const closeReview = () => {
      const key = at.review;
      go({ ...at, review: null });
      const from = document.querySelector('[data-key="open.' + CSS.escape(key) + '"]');
      if (from) { from.focus({ preventScroll: true }); from.closest(".round-card").scrollIntoView({ block: "center" }); }
    };
    for (const event of ["hashchange", "popstate"]) addEventListener(event, () => { at = fromAddress(); draw(); });

    const show = id => { go({ show: id, review: null }); scrollTo(0, 0); };
    function filters(list, galleries) {
      const n = { open: 0, approved: 0, finished: 0, superseded: list.filter(t => t.phase !== "superseded" && t.versions.some(v => v.state === "superseded")).length };
      for (const t of list) n[["approved", "finished", "superseded"].includes(t.phase) ? t.phase : "open"]++;
      const all = [...(list.length ? FILTERS : []).filter(([id]) => id === "open" || id === "all" || n[id] || id === at.show), ...galleries.map(g => [g.id, g.title])];
      if (!all.some(([id]) => id === at.show) && !Object.hasOwn(NOTHING, at.show)) at.show = "open";  // an address from elsewhere
      $("filter").replaceChildren(...all.map(([id, name]) => {
        const b = button(name, () => show(id), null, "show." + id);
        if (id in n) b.append(el("span", null, n[id]));
        b.setAttribute("aria-pressed", id === at.show && !at.review);
        return b;
      }));
      const chosen = $("filter").querySelector("[aria-pressed=true]");  // on a phone the row is wider than the screen
      if (chosen) $("filter").scrollLeft = chosen.offsetLeft - $("filter").offsetLeft - 40;
    }

    function home(list, galleries) {
      const parts = [], is = (...phases) => list.filter(t => phases.includes(t.phase));
      const section = (id, name, cards, loud) => {
        if (!cards.length) return;
        parts.push(el("h2", loud ? null : "unseen", name), ...cards);
      };
      const wants = id => at.show === id || at.show === "all", mixed = at.show === "all";
      const cards = things => {
        const plans = things.filter(isPlan);
        return [...things.filter(t => !isPlan(t)).map(t => roundCard(t, view, openReview)), ...(plans.length ? [planWindow(plans, flow, openReview)] : [])];
      };
      if (wants("open")) {
        section("waiting", "Waiting for your verdict", cards(is("waiting")), mixed || is("running", "planned").length);  // alone on the page it needs no heading
        section("running", "Running now", cards(is("running")), true);
        section("planned", "Not started yet", cards(is("planned")), true);
      }
      if (wants("approved")) section("approved", "Approved", cards(is("approved")), mixed);
      if (wants("finished")) section("finished", "Finished", cards(is("finished")), mixed);
      if (wants("superseded")) section("superseded", "Superseded", [...cards(is("superseded")),
        ...list.filter(t => t.versions.some(v => v.state === "superseded")).map(t => olderCard(t, view))], mixed);
      for (const g of galleries) if (wants(g.id)) parts.push(galleryPart(g, view));
      if (parts.length) return parts;
      if (!list.length) return [scene("No rounds yet", "A round shows up here as soon as its work is prepared or started.")];
      const [title, line] = NOTHING[at.show] || NOTHING.open, other = at.show === "open" ? ["approved", "finished"].find(id => is(id).length) : "open";
      return [scene(title, line, other ? [button("Show " + other + " rounds", () => show(other), null, "other")] : [])];
    }

    function draw() {
      if (!state) return;
      handoff = state.handoff || null;
      const list = rounds(state), galleries = (state.galleries || []).filter(g => g.items && g.items.length), reviewed = at.review && list.find(t => t.key === at.review || t.title === at.review);  // a site's links name a round by its title
      $("sample").hidden = !state.sample;
      $("lens").hidden = !state.lens;
      if (state.lens) $("lens").href = state.lens.url;
      const focused = document.activeElement?.dataset?.key;
      const again = () => {
        if (focused && !document.activeElement?.dataset?.key) document.querySelector('[data-key="' + CSS.escape(focused) + '"]')?.focus({ preventScroll: true });
      };
      $("board").hidden = Boolean(reviewed);
      $("review").hidden = !reviewed;
      document.title = (reviewed ? reviewed.title + " · " : "") + "Lantern Room";
      // Redrawn only when something visible changed, so a screen reader and the pagers keep their place.
      const { asOf, ...rest } = state, { updated, ...seats } = state.classic || {};
      const key = JSON.stringify([rest, state.classic ? seats : null].map((part, i) => i ? part : { ...part, classic: null })) + addressOf(at) + dark();
      if (reviewed) {  // drawn on its own, so that what you are typing is left alone
        at.review = reviewed.key;
        filters(list, galleries);
        again();
        drawn = "";
        // no sending from inside another site's frame, as with Implement: there the decision file is offered
        const verdict = state.verdict && window.top === window ? state.verdict.url : null;
        window.boardReview($("review"), reviewed, { el, button, icon, badge, time, pane, scene, lit, outcomeWords, view, back: closeReview, work, verdict,
          plan: isPlan(reviewed) ? thing => flow.page(thing, idle(thing)) : null, dark, implement: Boolean(handoff) });
        return;
      }
      $("review").replaceChildren();
      if (key === drawn) return;
      drawn = key;
      const places = new Map([...document.querySelectorAll("[data-strip]")].map(s => [s.dataset.strip, s.scrollLeft]));
      filters(list, galleries);
      $("board").replaceChildren(...(at.review ? [scene("This round is not here any more", "It may have been taken off the board since the link was made.", [button("Show open rounds", () => show("open"), null, "other")])] : home(list, galleries)));
      for (const strip of document.querySelectorAll("[data-strip]")) strip.scrollLeft = places.get(strip.dataset.strip) || 0;
      again();
    }

    async function load() {
      if (busy) return;
      busy = true;
      tried = Date.now();
      try {
        const answer = await fetch("status.json", { cache: "no-store", signal: AbortSignal.timeout(10000) });
        const next = answer.ok ? await answer.json() : null;
        if (!next || next.schema !== 'faro-board/1' || !Array.isArray(next.runs)) throw new Error('no status');
        const previous = state;
        state = next;
        try { draw(); } catch (error) { state = previous; drawn = ''; throw error; }
        failed = false;
      } catch (e) {
        failed = true;
        if (!state && !document.querySelector(".scene.out")) $('board').replaceChildren(scene("The rounds could not be loaded", "The Lantern Room keeps trying every " + EVERY + " seconds.", [button("Try again", load, null, "retry")], "out"));
      }
      busy = false;
      tick();
    }

    function tick() {
      const age = state ? Math.max(0, Date.now() - Date.parse(state.asOf)) / 1000 : 0;
      let line = '';
      const old = span(Math.round(age / 60));
      if (failed && state) line = 'No contact. You see the rounds as they were ' + (age < 60 ? 'a moment' : old) + ' ago, and this page keeps trying.';
      else if (state && age > STALE) line = 'No news for ' + old + '. What you see may be out of date.';
      root.classList.toggle('adrift', failed || age > STALE);  // the lantern in the top bar goes out
      $('warning').hidden = !line;
      if ($('warning').lastElementChild.textContent !== line) $('warning').lastElementChild.textContent = line;
      $('reload').title = state ? 'Refresh now. Last news ' + (age < 60 ? 'just now' : span(Math.round(age / 60)) + ' ago') : 'Refresh now';
      for (const node of document.querySelectorAll("[data-since]")) {
        const now = span(mins(node.dataset.since));
        if (node.textContent !== now) node.textContent = now;
      }
      if (!busy && Date.now() - tried > EVERY * 1000) load();
    }

    paint();
    $('reload').onclick = () => { $('reload').classList.add('turn'); load(); };
    $('reload').onanimationend = () => $('reload').classList.remove('turn');
    load();
    setInterval(tick, 1000);
  });
})();
