"use strict";
// A running plan as a picture: each task a light, wave by wave from left to right, on its way to the lantern.
// Lit is done, a sweeping beam is being worked on, a ring is still to come. Names show for what moves or is stuck; the
// rest, and what a task hangs on, answers a touch. All positions are shares of the frame, so CSS alone decides its size.
window.boardFlow = ({ el, time, group, mark, human, count }) => {
  const draw = (tag, attributes) => {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    return node;
  };
  let held = "";  // the task you tapped, kept when news draws the page again

  // Where every task stands, and the shortest set of lines that says what needs what.
  function layout(items) {
    const nodes = items.map(task => ({ task, up: [], down: [], y: 50 }));
    for (const n of nodes) n.needs = nodes.filter(o => o !== n && (n.task.needs || []).includes(o.task.node));
    const past = (n, seen = new Set()) => {
      for (const o of n.needs) if (!seen.has(o)) { seen.add(o); past(o, seen); }
      return seen;
    };
    for (const n of nodes) {
      const further = new Set(n.needs.flatMap(o => [...past(o)]));  // needed through another task already
      n.up = n.needs.filter(o => !further.has(o));
      for (const o of n.up) o.down.push(n);
    }
    const waves = [...new Set(items.map(t => t.wave))].sort((a, b) => a - b).map(w => nodes.filter(n => n.task.wave === w));
    const most = Math.max(1, ...waves.map(w => w.length)), goal = { up: nodes.filter(n => !n.down.length), y: 50 }, lines = [];
    waves.forEach((wave, i) => { for (const n of wave) n.at = i; });
    goal.at = waves.length;
    // A line that passes a wave gets a gap there of its own, and all lines to one task pass through the same gap.
    for (const to of [...nodes, goal]) {
      let next = to, late = to.up.filter(o => o.at >= to.at - 1);
      const early = to.up.filter(o => o.at < to.at - 1);
      const join = (from, sources) => lines.push({ from, to: next, sources, end: to });
      for (const o of late) join(o, [o]);
      for (let at = to.at - 1; early.some(o => o.at < at); at--) {
        const gap = { gap: true, at, y: 50 }, behind = early.filter(o => o.at < at);
        waves[at].push(gap);
        join(gap, behind);
        next = gap;
        for (const o of behind) if (o.at === at - 1) join(o, [o]);
      }
    }
    const place = wave => {
      const room = n => n.gap ? .55 : 1, full = wave.reduce((sum, n) => sum + room(n), 0), step = Math.min(100 / full, 160 / most);
      let y = 50 - full * step / 2;
      for (const n of wave) { n.y = y + room(n) * step / 2; y += room(n) * step; }
    };
    for (const wave of waves) { place(wave); for (const n of wave) n.x = n.at * 100 / waves.length; }
    goal.x = 100;
    // each task moves towards what it is tied to, so the lines cross little
    for (const [near, far] of [["to", "from"], ["from", "to"], ["to", "from"], ["from", "to"], ["to", "from"]]) for (const wave of near === "to" ? waves : waves.toReversed()) {
      const pull = new Map(wave.map(n => {
        const ys = lines.filter(l => l[near] === n).map(l => l[far].y);
        return [n, ys.length ? ys.reduce((a, b) => a + b) / ys.length : n.y];
      }));
      wave.sort((a, b) => pull.get(a) - pull.get(b));
      place(wave);
    }
    return { nodes, waves: waves.map(wave => wave.filter(n => !n.gap)), most, lines };
  }

  // Next: all it waits for is done or being worked on.
  const kind = (n, planning) => group(n.task) || (n.task.state === "waiting" && !planning &&
    n.needs.every(o => ["done", "run"].includes(group(o.task))) ? "next" : "later");
  const crowded = thing => thing.n.running > 6;  // more names than a glance takes in: the beams say it alone
  const SAID = { next: "Next", later: "Later" };
  const who = task => [task.model, task.effort && task.effort + " effort"].filter(Boolean).join(", ");

  function lamp(cls, phase = 0) {
    const node = el("i", "lamp " + cls);
    if (cls === "bad" || cls === "you") node.append(el("b", null, cls === "bad" ? "!" : "?"));
    node.setAttribute("aria-hidden", "true");
    // the beams keep turning from where they were when the page is drawn again
    if (cls === "run") node.style.setProperty("--turned", -((Date.now() + phase) % 9000) + "ms");
    return node;
  }

  // The lantern at the end fills as tasks are done.
  function lantern(share) {
    const box = el("span", "goal");
    for (const cls of ["empty", "full"]) {
      const svg = draw("svg", { class: "lantern " + cls, viewBox: "0 0 42 48", "aria-hidden": "true" });
      svg.append(draw("use", { href: "#lantern" }));
      box.append(svg);
    }
    box.style.setProperty("--full", share);
    return box;
  }

  function chart(thing, touchable) {
    const { nodes, waves, most, lines } = layout(thing.items), planning = Boolean(thing.about.planning), { done, all } = thing.n;
    const box = el(touchable ? "div" : "span", "chart"), sea = el("span", "sea"), water = draw("svg", { viewBox: "0 0 100 100", preserveAspectRatio: "none", "aria-hidden": "true" });
    const stand = new Map();
    box.style.setProperty("--most", most);
    box.style.setProperty("--waves", waves.length || 1);
    box.classList.toggle("bare", !nodes.length);
    box.classList.toggle("dense", most > 11);
    box.classList.toggle("crowded", crowded(thing));
    for (const line of lines) {
      const { from, to } = line, bend = (to.x - from.x) / 2;
      line.path = draw("path", { d: `M${from.x} ${from.y}C${from.x + bend} ${from.y} ${to.x - bend} ${to.y} ${to.x} ${to.y}`,
        class: line.sources.every(o => group(o.task) === "done") ? "lit" : "" });
    }
    water.append(...lines.map(line => line.path).sort((a, b) => a.classList.contains("lit") - b.classList.contains("lit")));
    sea.append(water, lantern(all ? done / all : 0));

    const touch = n => {
      const tied = new Set(), follow = (o, side) => { for (const p of o[side]) if (!tied.has(p)) { tied.add(p); follow(p, side); } };
      if (n) { follow(n, "up"); follow(n, "down"); tied.add(n); }
      box.classList.toggle("touched", Boolean(n));
      for (const [o, node] of stand) { node.classList.toggle("tied", tied.has(o)); node.classList.toggle("on", o === n); }
      for (const { path, sources, end } of lines) path.classList.toggle("tied", sources.some(o => tied.has(o)) && (tied.has(end) || !end.task));
    };
    const keyOf = n => thing.key + "." + n.task.id, kept = () => nodes.find(n => keyOf(n) === held);
    for (const n of waves.flat()) {
      const cls = kind(n, planning), node = el(touchable ? "button" : "span", "task " + cls + (n.x >= 50 ? " far" : ""));
      node.style.left = n.x + "%";
      node.style.top = n.y + "%";
      node.append(lamp(cls, n.y * 370 + n.x * 130));
      stand.set(n, node);
      if (touchable) {
        const says = el("span", "says");
        says.append(el("b", null, human(n.task.node)), " ", el("span", "also", SAID[cls] || mark(n.task)[1]), " ", time(n.task) || "", " ", el("span", "also who", who(n.task)));
        node.append(says);
        node.type = "button";
        node.dataset.key = "task." + n.task.id;
        node.onpointerenter = node.onfocus = () => touch(n);
        node.onpointerleave = node.onblur = () => touch(kept());
        node.onclick = () => { held = held === keyOf(n) ? "" : keyOf(n); touch(kept()); };
        node.onkeydown = e => { if (e.key === "Escape") { held = ""; touch(null); } };
      }
      sea.append(node);
    }
    if (touchable) {
      touch(kept());
      box.onclick = e => { if (!e.target.closest(".task")) { held = ""; touch(null); } };
    }
    box.append(sea);
    return { box, nodes, planning };
  }

  // What the lights mean and how many there are of each, in one line; the model is said here, once.
  function legend(thing, nodes, planning, idle) {
    const row = el("ul", "legend"), n = count(thing.items), kinds = nodes.map(o => kind(o, planning)), many = cls => kinds.filter(k => k === cls).length;
    const say = (cls, ...words) => { const item = el("li"); item.append(lamp(cls), ...words); row.append(item); };
    if (idle) say("bad", "Nothing is working on it");
    if (planning) {
      say("run", "Being planned ", time({ state: "running", ...thing.about.planning }) || "");
      if (n.all) say("later", n.all + (n.all === 1 ? " task" : " tasks") + " so far");
    } else {
      if (many("bad")) say("bad", many("bad") + " stuck");
      if (many("you")) say("you", many("you") + " waiting for you");
      say("done", n.done + " of " + n.all + " done");
      if (many("run")) say("run", many("run") + " working");
      if (many("next")) say("next", many("next") + " next");
      if (many("later")) say("later", many("later") + " later");
    }
    const models = thing.items.map(who).filter(Boolean), often = w => models.filter(m => m === w).length;
    const usual = models.reduce((a, b) => often(b) > often(a) ? b : a, models[0]);
    if (usual) row.append(el("li", "usual", (often(usual) < models.length ? "Mostly " : "") + usual));
    return row;
  }

  // The opened round. On a narrow screen the names of what moves stand below the picture.
  function page(thing, idle) {
    const part = el("section", "voyage"), { box, nodes, planning } = chart(thing, true), moving = el("ul", "moving");
    part.setAttribute("aria-label", "The plan");
    for (const n of nodes) {
      const cls = group(n.task);
      if (!["bad", "you", ...(crowded(thing) ? [] : ["run"])].includes(cls)) continue;
      const row = el("li");
      row.append(lamp(cls), el("b", null, human(n.task.node)), time(n.task) || "");
      moving.append(row);
    }
    part.append(box, moving, legend(thing, nodes, planning, idle));
    return part;
  }
  return { page, small: thing => chart(thing, false).box };
};
