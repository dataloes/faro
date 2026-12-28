"use strict";
// The viewer: one page, picture or document at a time with a pager, or all of a round side by side.
// Submissions are untrusted: text is put in as text (words.js for Markdown), pictures as pictures, and HTML only into a
// frame that may run nothing.
(() => {
  // An item is {title, sub, previews: {light, dark}, thumbs, files, link, linkName}. Pictures come first, then its main file.
  const picture = (by, mode) => by ? by[mode] || by.light || by.dark || "" : "";
  // an SVG drawn as a picture runs nothing and loads nothing
  const drawing = text => "data:image/svg+xml," + encodeURIComponent(text);

  window.boardViewer = ({ el, button, icon, dark, lead, pageLink, look, named }) => {
    const $ = id => document.getElementById(id);
    let items = [], at = 0, together = false, full = false, mode = "light", part = "", source = false, from = "";

    function frame(text, title) {
      const node = el("iframe");
      node.setAttribute("sandbox", "");  // no scripts, no forms, no way out
      node.title = title;
      node.srcdoc = text;
      return node;
    }

    // Loading, nothing to show and could not read, all in the same place and voice.
    function say(title, line, again) {
      const box = el("div", "say");
      box.setAttribute("role", "status");
      box.append(el("b", null, title));
      if (line) box.append(el("p", null, line));
      if (again) box.append(button("Try again", again));
      return box;
    }

    function fileOf(file, name) {
      const how = look(file);
      if (file.kind !== "words" && !file.url) return say("This file is not shown", "It is too large, or it is not text or a picture.");
      if (how === "picture") return shot(file.url, name);
      const box = el("div", "file");
      const put = text => box.replaceChildren(source || how === "code" || how === "text" ? el("pre", how === "text" && !source ? "plain" : "code", text)
        : how === "page" ? frame(text, name) : how === "drawing" ? drawn(text, name) : window.boardWords(text));
      if (file.kind === "words") { put(file.words); return box; }
      const read = () => {
        box.replaceChildren(say("Opening…"));
        fetch(file.url).then(a => { if (!a.ok) throw new Error(); return a.text(); }).then(put)
          .catch(() => box.replaceChildren(say("This file could not be opened", "It may have changed since the page was loaded.", read)));
      };
      read();
      return box;
    }

    // A logo may be made for either, so it is shown on light and on dark.
    function drawn(text, name) {
      const box = el("div", "drawn");
      for (const on of ["light", "dark"]) {
        const half = el("div", on), img = el("img");
        img.alt = on === "light" ? name : "";
        img.src = drawing(text);
        half.append(img);
        box.append(half);
      }
      return box;
    }

    function shot(src, name) {
      const box = el("div", "shot"), img = el("img"), wait = say("Opening…");
      img.alt = name;
      img.onload = () => wait.remove();
      img.onerror = () => box.replaceChildren(say("This picture could not be opened", "It may have been replaced since the page was loaded.", () => box.replaceWith(shot(src, name))));
      img.onclick = () => { if (!together) zoom(); };
      img.src = src;
      box.append(img, wait);
      return box;
    }

    // What an entry can be looked at by: its page or main document, then the other documents that lie beside it.
    function partsOf(item) {
      const files = item.files || [], main = lead(files), shown = picture(item.previews, mode);
      const documents = files.filter(f => /^[^/]+\.(md|txt)$/i.test(f.name) && (shown || f !== main));
      return [{ key: "", name: item.link || (main && main.kind === "html") ? "Website" : "Result", file: main }, ...documents.map(f => ({ key: f.name.toLowerCase(), name: named(f.name).title, file: f }))];
    }
    const partOf = item => { const all = partsOf(item); return all.find(p => p.key === part) || all[0]; };

    function content(item) {
      const { key, file } = partOf(item), src = !key && picture(item.previews, mode);
      if (src) return shot(src, item.title);
      if (file) return fileOf(file, [item.title, item.sub].filter(Boolean).join(", "));
      return (item.files || []).length ? say("Nothing to show here", "This entry has no page or document. Its files are in the round, under Details and files.")
        : say("Nothing here yet", "It shows up as soon as something is delivered.");
    }

    function draw() {
      const item = items[at], [name, sub] = $("vt").children, [, count] = $("vp").children;
      const shown = together ? items : [item], many = items.length > 1;
      name.textContent = together ? item.round || "Side by side" : item.title;
      sub.textContent = together ? items.length + " side by side" : [item.sub, item.round].filter(Boolean).join(", ");
      $("vp").hidden = together || !many;
      count.textContent = at + 1 + " of " + items.length;
      $("va").hidden = !many;
      $("va").setAttribute("aria-pressed", together);
      $("va").title = together ? "One at a time" : "Side by side";
      $("va").lastElementChild.textContent = $("va").title;

      const parts = partsOf(item);
      $("vd").hidden = parts.length < 2;
      $("vd").replaceChildren(...parts.map(p => {
        const tab = button(p.name, () => { part = p.key; source = false; draw(); $("vd").querySelector("[aria-pressed=true]").focus(); });
        tab.setAttribute("aria-pressed", p.key === partOf(item).key);
        return tab;
      }));

      const pictured = i => !partOf(i).key && picture(i.previews, mode), one = partOf(item).file;
      const made = !together && !pictured(item) && one && (one.url || one.words) && ["page", "drawing", "document"].includes(look(one));
      $("vs").hidden = !made;
      $("vs").setAttribute("aria-pressed", source);
      $("vz").hidden = together || !(pictured(item) || (one && look(one) === "picture"));
      $("vm").hidden = !shown.some(i => pictured(i) && i.previews.light && i.previews.dark);
      $("vm").replaceChildren(icon(mode === "dark" ? "sun" : "moon"));
      $("vm").setAttribute("aria-pressed", mode === "dark");
      $("vm").title = mode === "dark" ? "Show the light version" : "Show the dark version";
      const link = pageLink(item.link, location.href);
      $("vl").hidden = together || !link;
      if (link) $("vl").href = link;
      $("vl").title = $("vl").firstElementChild.textContent = item.linkName || "Open live page";
      $("view").classList.toggle("many", together);
      size();
      $("vb").replaceChildren(...(together ? items.map((one, i) => {
        const column = el("section"), head = button(null, () => { at = i; together = false; draw(); }, "head");
        head.append(el("b", null, one.title), el("span", null, one.sub || ""));
        column.append(head, content(one));
        return column;
      }) : [content(item)]));
      $("vb").scrollTo(0, 0);
    }

    function size() {
      $("view").classList.toggle("full", full && !together);
      $("vz").setAttribute("aria-pressed", full);
      $("vz").textContent = full ? "Fit to window" : "Full size";
    }
    function zoom() { full = !full; size(); }
    function step(by) {
      if (together || items.length < 2) return;
      at = (at + by + items.length) % items.length;
      source = false;
      draw();
    }

    const [before, , after] = $("vp").children;
    before.onclick = () => step(-1);
    after.onclick = () => step(1);
    $("vz").onclick = zoom;
    $("vs").onclick = () => { source = !source; draw(); };
    $("va").onclick = () => { together = !together; source = false; draw(); };
    $("vm").onclick = () => { mode = mode === "dark" ? "light" : "dark"; draw(); };
    $("view").onkeydown = event => {
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        if (full || together || event.target.closest(".scroll, pre")) return;  // there the arrows scroll
        event.preventDefault();
        step(event.key === "ArrowLeft" ? -1 : 1);
      }
    };
    $("view").onclick = event => { if (event.target === $("view")) $("view").close(); };  // beside the window
    // The window is a step of its own in the browser's history, so that the phone's Back closes it and nothing else.
    const ours = () => Boolean(history.state && history.state.viewer);
    if (ours()) history.replaceState(null, "");  // loaded again while it was open
    addEventListener("popstate", () => { if ($("view").open && !ours()) $("view").close(); });
    $("view").onclose = () => {
      $("vb").replaceChildren();  // nothing keeps loading behind the board
      if (ours()) history.back();
      // the board may have been drawn again meanwhile, and the browser then knows no place to return to
      if (from && !document.activeElement?.dataset?.key) document.querySelector('[data-key="' + CSS.escape(from) + '"]')?.focus({ preventScroll: true });
    };

    return (list, index = 0, all = false) => {
      items = list;
      at = Math.max(0, index);
      together = all && list.length > 1;
      full = source = false;
      part = "";
      mode = dark() ? "dark" : "light";
      from = document.activeElement?.dataset?.key || "";
      draw();
      $("view").showModal();
      history.pushState({ viewer: true }, "");
      $("vb").focus({ preventScroll: true });
    };
  };
  window.boardViewer.picture = picture;
})();
