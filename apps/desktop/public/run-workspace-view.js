import { runLabels } from "./run-workspace-labels.js";

const currency = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 8 });
const known = n => Number.isFinite(n) && n >= 0;
const count = n => known(n) ? n.toLocaleString("en-US") : "—";
const usage = item => item.unknownUsage && !item.totalTokens ? "—" : count(item.totalTokens);
const unscored = item => ["provider-timeout", "provider-error", "sandbox-unavailable", "output-limit"].includes(item.reason);
const cost = n => !known(n) ? "—" : n > 0 && n < 1e-8 ? "<$0.00000001" : currency.format(n);
const percent = n => known(n) && n <= 1 ? Math.round(n * 1000) / 10 + "%" : "—";
const elapsed = ms => !known(ms) ? "—" : ms < 1000 ? ms + " ms" : ms < 60_000
  ? (ms / 1000).toFixed(1) + " s" : Math.floor(ms / 60_000) + "m " + Math.floor(ms % 60_000 / 1000) + "s";

export function safeText(value, limit = 160) {
  return typeof value === "string" ? value.slice(0, limit)
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, "") : "";
}

// Tasks may arrive out of order. Place each task one stage after its slowest dependency.
// Dangling edges and cycles stay visibly unresolved instead of becoming independent work.
function stages(tasks) {
  const pending = new Map(tasks.map(task => [task.id, task]));
  const levels = [];
  while (pending.size) {
    const ready = [...pending.values()].filter(task =>
      task.dependsOn.every(id => tasks.some(other => other.id === id) && !pending.has(id)));
    if (!ready.length) {
      levels.push({ tasks: [...pending.values()], unresolved: true });
      break;
    }
    levels.push({ tasks: ready });
    for (const task of ready) pending.delete(task.id);
  }
  return levels;
}

export function createRunView(documentRef, getLanguage) {
  const zh = () => getLanguage() === "zh";
  const t = (key, values = {}) => {
    const label = Object.hasOwn(runLabels, key) ? runLabels[key] : runLabels.unavailable;
    return label[zh() ? 1 : 0].replace(/\{(\w+)\}/g, (_, name) => String(values[name] ?? ""));
  };
  const caseTitle = item => safeText((zh() && item?.titleZh) || item?.title || item?.id);
  const caseDescription = item => safeText((zh() && item?.descriptionZh) || item?.description, 1000);
  const el = (tag, className = "", label = "") => {
    const node = documentRef.createElement(tag);
    node.className = className;
    node.textContent = label;
    return node;
  };
  const badge = state => {
    const item = el("span", "run-badge", t(state));
    item.dataset.state = state;
    return item;
  };
  const time = stamp => {
    const date = new Date(stamp);
    return Number.isFinite(date.getTime()) ? date.toLocaleString(zh() ? "zh-CN" : "en", {
      month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
    }) : "—";
  };
  function metrics(items) {
    const list = el("dl", "run-metrics");
    for (const [key, value, warning] of items) {
      const pair = el("div", warning ? "run-warning" : "");
      pair.append(el("dt", "", t(key)), el("dd", "", value));
      list.append(pair);
    }
    return list;
  }
  function progress(done, total) {
    const label = t("progress", { done, total });
    const row = el("div", "run-progress");
    const bar = el("progress");
    bar.max = Math.max(total, 1);
    bar.value = done;
    bar.setAttribute("aria-label", label);
    row.append(bar, el("span", "", label));
    return row;
  }
  const source = run => run.source === "cli" ? "CLI" : "Desktop";
  const modelNames = run => run.models.map(model => safeText(model.label)).join(" / ");
  function heading(run, label) {
    const line = el("div", "run-record");
    line.append(badge(run.status), el("span", "", label), el("time", "", time(run.startedAt)));
    if (run.status === "running" && !run.canCancel) line.append(el("p", "run-notice", t("external")));
    if (run.persisted === false) {
      const warning = el("p", "run-notice run-warning", t("notSaved"));
      warning.setAttribute("role", "status");
      line.append(warning);
    }
    return line;
  }
  function empty(team, cases, models) {
    const box = el("div", "run-empty");
    if (team) {
      const path = el("div", "run-path");
      const parallel = el("div");
      parallel.append(el("span", "", t("architect")), el("span", "", t("tester")));
      path.append(parallel, el("b", "", "→"), el("span", "", t("reviewer")));
      box.append(path);
    }
    box.append(el("h3", "", t(team ? "teamWaiting" : "evalWaiting")), el("p", "", t(team ? "teamHelp" : "evalHelp")));
    if (!team && cases.length) {
      const preview = el("div", "run-preview");
      preview.append(el("strong", "", models.join(" / ") + " · " + t("selected", { count: cases.length })));
      for (const item of cases) {
        const row = el("div");
        row.append(el("strong", "", caseTitle(item)), el("p", "", caseDescription(item)));
        preview.append(row);
      }
      box.append(preview);
    }
    return box;
  }

  function taskCard(task, run, opened, refs) {
    const card = el("details", "run-task");
    card.dataset.state = task.status;
    card.open = opened.has(task.id);
    refs.set(task.id, card);
    const summary = el("summary");
    const line = el("div", "run-task-heading");
    const role = ["architect", "tester", "reviewer", "coder"].includes(task.role) ? task.role : "worker";
    line.append(el("strong", "", t(role)), badge(task.status));
    const dependency = task.dependsOn.length ? t("depends") + " " + task.dependsOn.join(" · ") : t("independent");
    summary.append(el("code", "", task.id), line, el("span", "run-dependency", dependency),
      el("span", "run-subtle", elapsed(task.durationMs) + " · " + t("tokens") + " " + count(task.tokens)));
    if (task.conflicts) summary.append(el("span", "run-warning", t("conflicts") + " " + task.conflicts));
    const detail = el("div", "run-detail");
    const fields = [
      ["attempts", count(task.attempts)], ["cost", cost(task.costUsd)],
      ["files", count(task.changedFiles)], ["validation", task.validation ? t(task.validation) : "—"],
    ];
    if (task.provider || task.model) detail.append(el("div", "run-model", [safeText(task.provider), safeText(task.model)].filter(Boolean).join(" / ")));
    detail.append(metrics(fields));
    const output = run.source === "desktop" && run.outputs?.find(item => item.taskId === task.id);
    if (output?.text) {
      const body = el("pre", "", safeText(output.text, 32000));
      body.dir = "auto";
      body.tabIndex = 0;
      detail.append(el("strong", "", t("output")), body);
    }
    card.append(summary, detail);
    return card;
  }

  function board(run, opened, refs) {
    const view = el("div", "run-board");
    const outcome = run.source === "desktop" ? "readOnly" : run.merge === "failed" ? "mergeFailed"
      : run.merge || (run.mergeable ? "mergeable" : "notMergeable");
    view.append(heading(run, source(run) + " · " + t(outcome)), progress(run.finished, run.total),
      metrics([
        ["passedTasks", count(run.completed) + " / " + count(run.total)],
        ["conflicts", count(run.conflicts), run.conflicts > 0], ["duration", elapsed(run.durationMs)],
        ["tokens", count(run.tokens)], ["cost", cost(run.costUsd)],
      ]), el("h3", "", t("dependency")));
    const lanes = el("div", "run-lanes");
    const layers = stages(run.tasks);
    layers.forEach((layer, index) => {
      const lane = el("section", "run-lane");
      const title = el("h4", "", layer.unresolved ? t("unresolved") : t("stage", { number: index + 1 }));
      title.append(el("span", "", String(layer.tasks.length)));
      lane.append(title);
      for (const task of layer.tasks) lane.append(taskCard(task, run, opened, refs));
      lanes.append(lane);
    });
    view.append(lanes, el("p", "run-subtle", t(run.source === "cli" ? "cli" : "private")));
    return view;
  }

  function signed(value, format) {
    if (!Number.isFinite(value)) return "—";
    return (value < 0 ? "−" : value > 0 ? "+" : "") + format(Math.abs(value));
  }

  function score(model, comparison) {
    const report = model.report;
    const missing = report.results.filter(unscored).length;
    const group = el("section", "run-score");
    const line = el("div", "run-task-heading");
    line.append(el("h3", "", safeText(model.label)), badge(report.status));
    group.append(line, progress(report.completed, report.total));
    const noScores = report.status === "completed" && missing === report.total;
    if (noScores) group.append(el("p", "run-warning", t("noScores")));
    else if (report.status === "completed") {
      group.append(metrics([
        [missing ? "endToEnd" : "accuracy", percent(report.successRate)], ["firstPass", percent(report.firstPassRate)],
        ["regressions", count(report.regressions), report.regressions > 0],
      ]));
      const fixes = report.results.filter(item => item.category === "bugfix");
      if (fixes.some(item => !unscored(item))) {
        const passed = fixes.filter(item => item.status === "passed").length;
        group.append(el("p", "run-subtle", t("bugfixRate", { passed, total: fixes.length, rate: percent(passed / fixes.length) })));
      }
    }
    if (missing) {
      const warning = t("unscoredCount", { count: missing }) + (report.status === "completed" && !noScores ? " " + t("included") : "");
      group.append(el("p", "run-notice run-warning", warning));
    }
    if (!["queued", "running"].includes(report.status) && report.attempts > 0) {
      group.append(metrics([["duration", elapsed(report.durationMs)], ["tokens", usage(report)], ["cost", cost(report.costUsd)]]));
      if (report.unknownUsage) group.append(el("p", "run-warning", t("partial")));
      const diff = comparison?.models.find(row => row.label === model.label);
      if (diff) group.append(el("p", "run-subtle", t("modelDelta", {
        time: signed(diff.durationDeltaMs, elapsed), tokens: signed(diff.tokenDelta, count),
      })));
    }
    return group;
  }

  function deltaBadge(key, value) {
    const badge = el("span", "run-delta", t(key) + (value === undefined ? "" : " " + count(value)));
    badge.dataset.change = value === 0 ? "neutral" : key;
    return badge;
  }

  function comparisonSummary(diff, openBaseline) {
    const panel = el("section", "run-comparison");
    const header = el("div", "run-task-heading");
    const open = el("button", "", t("baseline"));
    open.type = "button";
    open.addEventListener("click", () => openBaseline(diff.baselineId));
    header.append(el("h3", "", t("comparedAt", { date: time(diff.baselineAt) })), open);
    panel.append(header);
    const breakdown = el("div", "run-deltas");
    for (const key of ["improved", "regressed", "unchanged", "unjudged"]) {
      breakdown.append(deltaBadge(key, diff.summary[key]));
    }
    panel.append(breakdown);
    if (diff.summary.unjudged) panel.append(el("p", "run-subtle", t("excludedHint")));
    return panel;
  }

  function outcome(model, caseId, comparison) {
    const item = model.report.results.find(result => result.id === caseId);
    const cell = el("td");
    cell.append(el("strong", "run-mobile-label", safeText(model.label)));
    if (!item) {
      cell.append(el("span", "run-subtle", t(model.report.status === "queued" ? "queued" : "noResult")));
      return cell;
    }
    const detail = el("div", "run-case-result");
    const missing = unscored(item);
    detail.append(badge(missing ? "unscored" : item.status));
    if (item.reason && item.reason !== item.status) detail.append(el("span", "run-warning", t(item.reason)));
    cell.append(detail);
    const change = comparison?.models.find(row => row.label === model.label)?.cases.find(row => row.id === caseId);
    if (change) {
      const delta = el("div", "run-case-result run-case-delta");
      const prior = t(change.before === "unjudged" ? "unscored" : change.before);
      delta.append(deltaBadge(change.change), el("span", "run-subtle", t("previous", { result: prior })));
      cell.append(delta);
    }
    if (item.retryFailure) cell.append(el("p", "run-warning", t("retained") + " · " + t(item.retryFailure)));
    const checks = !missing && item.totalChecks > 0 && item.status !== "cancelled"
      ? count(item.passedChecks) + " / " + count(item.totalChecks) + " · " + percent(item.passedChecks / item.totalChecks)
      : "—";
    cell.append(el("div", "run-checks", t("checks") + " " + checks));
    if (item.regressions > 0) cell.append(el("p", "run-warning", t("regressions") + " " + count(item.regressions)));
    cell.append(el("p", "run-subtle", [
      t("attempts") + " " + count(item.attempts), elapsed(item.durationMs), t("tokens") + " " + usage(item),
      item.unknownUsage ? t("partial") : "",
    ].filter(Boolean).join(" · ")));
    return cell;
  }

  function evaluation(run, cases, openBaseline) {
    const view = el("div", "run-evaluation");
    const diff = run.comparison?.status === "comparable" ? run.comparison : undefined;
    const scores = el("div", "run-scores");
    for (const model of run.models) scores.append(score(model, diff));
    const effort = t("effort") + " · " + t(run.effort ?? "balanced");
    const limit = known(run.maxOutputTokens) && known(run.timeoutMs)
      ? " · " + t("outputLimit", { tokens: count(run.maxOutputTokens), seconds: run.timeoutMs / 1000 }) : "";
    view.append(heading(run, elapsed(run.durationMs) + " · " + t("attemptsLimit") + " " + count(run.maxAttempts) + " · " + effort + limit));
    if (diff) view.append(comparisonSummary(diff, openBaseline));
    else if (run.comparison) view.append(el("p", "run-notice", t("settingsChanged") + " "
      + run.comparison.differences.map(key => t("difference." + key)).join(" · ")));
    else if (run.repeatOf && run.status === "completed") view.append(el("p", "run-notice", t("baselineMissing")));
    view.append(scores);
    const table = el("table", "run-table");
    table.append(el("caption", "", t("compareByCase")));
    const head = el("thead");
    const columns = el("tr");
    for (const title of [t("caseTitle"), ...run.models.map(model => safeText(model.label))]) {
      const cell = el("th", "", title);
      cell.scope = "col";
      columns.append(cell);
    }
    head.append(columns);
    const body = el("tbody");
    for (const id of run.caseIds) {
      const info = cases.find(item => item.id === id);
      const row = el("tr");
      const name = el("th", "", info ? caseTitle(info) : safeText(id));
      name.scope = "row";
      if (info) name.append(el("p", "run-subtle", t(info.category)));
      row.append(name, ...run.models.map(model => outcome(model, id, diff)));
      body.append(row);
    }
    table.append(head, body);
    view.append(table);
    return view;
  }

  return { t, caseTitle, caseDescription, el, badge, source, time, modelNames, empty, board, evaluation };
}
