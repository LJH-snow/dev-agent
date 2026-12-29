import { createRunView, safeText } from "./run-workspace-view.js";
export { runLabels } from "./run-workspace-labels.js";

const paths = { team: "/api/team-board", evals: "/api/coding-evals" };
const idPattern = /^(team|eval)-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const validId = (id, team) => typeof id === "string" && idPattern.exec(id)?.[1] === (team ? "team" : "eval");
const terminal = ["completed", "cancelled", "interrupted", "failed"];

function validComparison(run) {
  const diff = run.comparison;
  if (diff === undefined) return true;
  if (!diff || diff.runId !== run.runId || !validId(diff.baselineId, false) || diff.baselineId === run.runId) return false;
  if (diff.status === "incompatible") return Array.isArray(diff.differences) && diff.differences.length > 0
    && diff.differences.every(key => ["suite", "status", "caseIds", "models", "maxAttempts", "effort", "maxOutputTokens", "timeoutMs"].includes(key));
  if (diff.status !== "comparable" || !Array.isArray(diff.models) || diff.models.length !== run.models.length) return false;
  const counts = { improved: 0, regressed: 0, unchanged: 0, unjudged: 0 };
  const outcomes = ["passed", "failed", "unjudged"];
  for (const model of run.models) {
    const row = diff.models.find(item => item?.label === model.label);
    if (!Array.isArray(row?.cases) || row.cases.length !== run.caseIds.length) return false;
    for (const [index, item] of row.cases.entries()) {
      if (item?.id !== run.caseIds[index] || !Object.hasOwn(counts, item.change)
        || !outcomes.includes(item.before) || !outcomes.includes(item.after)) return false;
      counts[item.change]++;
    }
  }
  return Object.keys(counts).every(key => counts[key] === diff.summary?.[key]);
}

function validSnapshot(data, team) {
  const list = items => Array.isArray(items) && items.length <= 128;
  const named = item => typeof item?.id === "string" && item.id.length > 0 && item.id.length <= 160;
  const model = item => named(item) && typeof item.label === "string";
  return list(data?.models) && data.models.every(model)
    && (team || (list(data.cases) && data.cases.every(named)))
    && list(data.runs) && data.runs.every(run => validId(run?.runId, team) && (
      team ? list(run.tasks) && run.tasks.every(task => named(task) && list(task.dependsOn))
        && (!run.outputs || (list(run.outputs) && run.outputs.every(entry => typeof entry?.taskId === "string")))
      : list(run.caseIds) && list(run.models) && run.models.length <= 2 && run.models.every(entry =>
        model(entry) && list(entry.report?.results) && entry.report.results.every(named)) && validComparison(run)
    ));
}

function saveReport(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.download = name;
  link.href = url;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export function createRunWorkspace({
  documentRef = document, fetcher = fetch, getLanguage, confirmAction = () => false,
  download = saveReport, schedule = setTimeout, unschedule = clearTimeout,
}) {
  const node = id => documentRef.getElementById(id);
  const dialog = node("runs-dialog");
  const results = node("runs-results");
  const history = node("runs-history");
  const prompt = node("team-prompt");
  const teamModel = node("team-model");
  const primary = node("eval-model");
  const compare = node("eval-compare");
  const attempts = node("eval-attempts");
  const effort = node("eval-effort");
  const extended = node("eval-extended-output");
  const baseline = node("eval-baseline");
  const view = createRunView(documentRef, getLanguage);
  const { t, el } = view;
  const pages = { team: {}, evals: {} };
  const selected = new Set();
  const taskCards = new Map();
  let page, data, action, notice, timer, displayedId, catalogKey, requested;
  let comparison, baselineKey;
  let sequence = 0;
  let initialized = false;
  let team = true;
  attempts.value = "1";
  effort.value = "balanced";
  extended.checked = false;

  const current = () => data?.runs.find(run => run.runId === page.id);
  const cancellable = run => run?.status === "running" && run.canCancel === true && (!team || run.source === "desktop");
  const exportable = run => !team && run && terminal.includes(run.status);
  const findModel = value => data?.models.find(model => model.id === value);
  const chosen = () => (data?.cases ?? []).filter(item => selected.has(item.id));
  const attemptCount = () => Number(attempts.value);
  const limits = () => extended.checked
    ? t("outputLimit", { tokens: "4,096", seconds: 300 }) + " " + t("extraCost")
    : t("outputLimit", { tokens: "1,536", seconds: 90 });
  const maxCalls = () => t("estimate", {
    models: compare.value ? 2 : 1, cases: chosen().length,
    calls: chosen().length * (compare.value ? 2 : 1) * attemptCount(),
  });

  function canRepeat(run) {
    return !team && run?.status === "completed" && run.persisted !== false
      && typeof run.repeatRevision === "string" && /^[a-f0-9]{64}$/.test(run.repeatRevision)
      && run.models.length > 0 && run.models.every(item => data.models.some(model => model.label === item.label))
      && run.caseIds.length > 0 && run.caseIds.every(id => data.cases.some(item => item.id === id))
      && [1, 2, 3].includes(run.maxAttempts) && ["fast", "balanced", "deep"].includes(run.effort)
      && [1536, 4096].includes(run.maxOutputTokens) && Number.isInteger(run.timeoutMs) && run.timeoutMs > 0
      && run.timeoutMs <= (run.maxOutputTokens === 4096 ? 300000 : 120000);
  }

  function baselines(run) {
    if (team || run?.status !== "completed") return [];
    const index = data.runs.indexOf(run);
    return data.runs.slice(index + 1).filter(other => other.status === "completed");
  }

  function renderBaselines(run) {
    const options = baselines(run);
    node("eval-baseline-wrap").hidden = !options.length;
    baseline.disabled = !!action || !options.length;
    const key = JSON.stringify([getLanguage(), run?.runId, options.map(r => [r.runId, r.updatedAt])]);
    if (baselineKey !== key) {
      baselineKey = key;
      const automatic = el("option", "", t("autoBaseline"));
      automatic.value = "";
      const items = options.map(item => {
        const option = el("option", "", [view.time(item.startedAt), t(item.effort ?? "balanced"), view.modelNames(item)].join(" · "));
        option.value = item.runId;
        return option;
      });
      baseline.replaceChildren(automatic, ...items);
    }
    if (action !== "comparing") baseline.value = comparison?.baselineId ?? "";
  }

  function canStart() {
    if (!data || action || data.runs.some(cancellable)) return false;
    if (team) return findModel(teamModel.value) && prompt.value.trim().length > 0 && prompt.value.length <= 4000;
    return !requested?.unavailable && findModel(primary.value) && (!compare.value || (compare.value !== primary.value && findModel(compare.value)))
      && chosen().length > 0 && [1, 2, 3].includes(attemptCount())
      && ["fast", "balanced", "deep"].includes(effort.value);
  }

  function controls() {
    const locked = Boolean(action) || !data;
    const run = current();
    renderBaselines(run);
    const teamTab = node("runs-team");
    const evalTab = node("runs-evals");
    teamTab.setAttribute("aria-pressed", String(team));
    evalTab.setAttribute("aria-pressed", String(!team));
    node("team-form").hidden = !team;
    node("eval-form").hidden = team;
    node("runs-refresh").disabled = Boolean(action);
    node("runs-cancel").hidden = !cancellable(run);
    node("runs-export").hidden = !exportable(run);
    node("runs-export").disabled = node("runs-cancel").disabled = locked;
    const repeat = node("runs-repeat");
    repeat.hidden = team || run?.status !== "completed";
    repeat.disabled = locked || !canRepeat(run) || data.runs.some(cancellable);
    repeat.title = canRepeat(run) ? t("confirmRepeat") : t("repeatUnavailable");
    node("team-start").disabled = !team || !canStart();
    node("eval-start").disabled = team || !canStart();
    for (const field of [teamModel, primary, compare, attempts, effort, extended, node("eval-all")]) field.disabled = locked;
    prompt.disabled = Boolean(action);
    if (!team) {
      compare.disabled = locked || data.models.length < 2;
      for (const option of compare.children) option.disabled = option.value === primary.value;
      for (const row of node("eval-cases").children) {
        const input = row.children[0];
        input.checked = selected.has(input.value);
        input.disabled = locked;
      }
      const size = chosen().length;
      const all = node("eval-all");
      all.checked = size > 0 && size === data?.cases.length;
      all.indeterminate = size > 0 && !all.checked;
      node("eval-estimate").textContent = data ? maxCalls() : "";
      node("eval-limit").textContent = limits();
    }
    node("runs-title").textContent = t(team ? "teamTitle" : "evalTitle");
    const status = node("runs-status");
    const key = action || notice || (requested?.runId && !run ? "reportMissing" : "")
      || (requested?.unavailable ? "modelsMissing" : "") || (data?.models.length === 0 ? "noModels" : "");
    status.dataset.error = String(["error", "busy", "budget", "noModels", "reportMissing", "modelsMissing", "staleEvaluation", "configChanged"].includes(key));
    let message = key ? t(key) : "";
    if (!message && run) {
      const done = team ? run.finished : run.models.reduce((sum, entry) => sum + entry.report.completed, 0);
      const total = team ? run.total : run.models.reduce((sum, entry) => sum + entry.report.total, 0);
      message = t(run.status) + " · " + t("progress", { done, total });
    }
    if (status.textContent !== message) status.textContent = message;
  }

  function catalog() {
    if (!data) return;
    const key = JSON.stringify([getLanguage(), data.models, data.cases]);
    if (catalogKey === key) return;
    catalogKey = key;
    for (const select of team ? [teamModel] : [primary, compare]) {
      const old = select.value;
      const options = data.models.map(model => {
        const option = el("option", "", safeText(model.label));
        option.value = model.id;
        return option;
      });
      if (select === compare) {
        const skip = el("option", "", t("none"));
        skip.value = "";
        options.unshift(skip);
      }
      select.replaceChildren(...options);
      select.value = options.some(option => option.value === old) ? old : options[0]?.value ?? "";
    }
    if (team) return;
    if (!initialized && data.cases.length) { selected.add(data.cases[0].id); initialized = true; }
    node("eval-cases").replaceChildren(...data.cases.map(item => {
      const label = el("label", "run-choice");
      const input = el("input");
      input.type = "checkbox";
      input.value = item.id;
      input.addEventListener("change", () => {
        if (input.checked) selected.add(item.id); else selected.delete(item.id);
        updateSelection();
      });
      const copy = el("span");
      copy.append(el("strong", "", view.caseTitle(item)), el("small", "", t(item.category) + " · " + view.caseDescription(item)));
      label.append(input, copy);
      return label;
    }));
  }

  function updateSelection() {
    if (requested?.unavailable && primary.value && compare.value && primary.value !== compare.value) {
      requested.unavailable = false;
    }
    controls();
    if (!team && data && !current()) renderResults();
  }

  function remember() {
    if (!page || !displayedId) return;
    page.position = {
      id: displayedId, top: results.scrollTop,
      replies: new Set([...taskCards].filter(([, card]) => card.querySelector("pre")).map(([id]) => id)),
      opened: new Map([...taskCards].filter(([, card]) => card.open)
        .map(([id, card]) => [id, card.querySelector("pre")?.scrollTop ?? 0])),
    };
  }

  function revealRun() {
    if (!dialog.open || !documentRef.defaultView?.matchMedia?.("(max-width: 800px)")?.matches) return;
    node("runs-main").scrollIntoView({ block: "start" });
    results.focus({ preventScroll: true });
  }

  function renderResults() {
    const run = current();
    remember();
    const position = page.position;
    const same = run && position?.id === run.runId;
    let focus;
    for (const [id, card] of taskCards) if (card.children[0] === documentRef.activeElement) focus = id;
    taskCards.clear();
    displayedId = run?.runId;
    if (!run) {
      const names = [primary.value, compare.value].map(findModel).filter(Boolean).map(model => safeText(model.label));
      results.replaceChildren(...(data ? [view.empty(team, chosen(), names)] : []));
    } else {
      const opened = same ? position.opened : new Map();
      if (team && run.status === "review") {
        const reviewer = run.tasks.find(task => task.role === "reviewer" && run.outputs?.some(reply => reply.taskId === task.id));
        if (reviewer && (!same || !position.replies.has(reviewer.id))) opened.set(reviewer.id, 0);
      }
      results.replaceChildren(team ? view.board(run, opened, taskCards)
        : view.evaluation(comparison?.runId === run.runId ? { ...run, comparison } : run, data.cases, id => {
          if (team || action || !dialog.open || current()?.runId !== run.runId || !validId(id, false)
            || !data.runs.some(item => item.runId === id)) return;
          requested = undefined;
          comparison = undefined;
          page.id = id;
          render();
          revealRun();
        }));
      if (same) for (const [id, top] of position.opened) {
        const output = taskCards.get(id)?.querySelector("pre");
        if (output) output.scrollTop = top;
      }
    }
    results.scrollTop = same ? position.top : 0;
    if (same) taskCards.get(focus)?.children[0]?.focus({ preventScroll: true });
  }

  function renderHistory() {
    const focus = documentRef.activeElement;
    const activeId = focus?.dataset?.runId;
    const next = (data?.runs ?? []).map(run => {
      const button = el("button", "run-history-row");
      button.type = "button";
      button.dataset.runId = run.runId;
      button.setAttribute("aria-controls", "runs-results");
      button.setAttribute("aria-current", String(run.runId === page.id));
      const line = el("span", "run-task-heading");
      line.append(el("strong", "", team ? view.source(run) + " · " + t("taskCount", { count: run.total }) : view.modelNames(run)), view.badge(run.status));
      button.append(line, el("time", "", view.time(run.startedAt)));
      if (run.persisted === false) button.append(el("span", "run-warning", t("unsaved")));
      button.addEventListener("click", () => {
        if (!data?.runs.includes(run) || action) return;
        requested = undefined;
        comparison = undefined;
        page.id = run.runId;
        for (const row of history.children) row.setAttribute("aria-current", String(row === button));
        renderResults();
        controls();
        revealRun();
      });
      return button;
    });
    const left = history.scrollLeft;
    history.replaceChildren(...(next.length ? next : [el("p", "", t("empty"))]));
    history.scrollLeft = left;
    if (activeId) next.find(row => row.dataset.runId === activeId)?.focus({ preventScroll: true });
  }

  function render(preserveResults = false) {
    if (!dialog.open || !page) return;
    catalog();
    controls();
    renderHistory();
    if (!preserveResults) renderResults();
  }

  function stopPolling() {
    if (timer !== undefined) unschedule(timer);
    timer = undefined;
  }

  function poll() {
    stopPolling();
    if (dialog.open && !documentRef.hidden) {
      const running = data?.runs.some(run => run.status === "running");
      timer = schedule(() => refresh(), running ? 1500 : 7000);
    }
  }

  async function selectBaseline(id) {
    const run = current();
    if (team || !dialog.open || action || run?.status !== "completed") return;
    if (!id) {
      comparison = undefined;
      notice = "";
      render();
      return;
    }
    if (!validId(id, false) || !baselines(run).some(item => item.runId === id)) { controls(); return; }
    stopPolling();
    const request = ++sequence;
    const valid = () => request === sequence && dialog.open && !team && current()?.runId === run.runId;
    action = "comparing";
    notice = "";
    controls();
    try {
      const response = await fetcher(paths.evals + "?compare=" + id + "," + run.runId, { cache: "no-store" });
      if (!response.ok || !valid()) throw new Error();
      const result = await response.json();
      if (!valid()) return;
      if (result?.baselineId !== id || !validComparison({ ...run, comparison: result })) throw new Error();
      comparison = result;
    } catch {
      if (valid()) notice = "staleEvaluation";
    } finally {
      if (valid()) { action = ""; render(); poll(); }
    }
  }

  async function refresh() {
    if (!dialog.open || documentRef.hidden || action) return;
    stopPolling();
    const request = ++sequence;
    const valid = () => dialog.open && !documentRef.hidden && request === sequence;
    try {
      const response = await fetcher(paths[team ? "team" : "evals"], { cache: "no-store" });
      if (!response.ok || !valid()) throw new Error();
      const snapshot = await response.json();
      if (!valid()) return;
      if (!validSnapshot(snapshot, team)) throw new Error();
      // Keep the current DOM (including text selection) while unrelated runs change.
      const selectedRun = current();
      const unchanged = displayedId === page.id && JSON.stringify(data) === JSON.stringify(snapshot);
      notice = "";
      if (unchanged) { controls(); return; }
      if (comparison && [comparison.runId, comparison.baselineId].some(id => {
        const previous = data?.runs.find(r => r.runId === id);
        const next = snapshot.runs.find(r => r.runId === id);
        return !next || previous?.updatedAt !== next.updatedAt || previous?.repeatRevision !== next.repeatRevision;
      })) {
        comparison = undefined;
        notice = "staleEvaluation";
      }
      data = snapshot;
      if (requested?.runId) page.id = requested.runId;
      else if (requested?.category) {
        page.id = undefined;
        if (!requested.prepared) prepareComparison();
      } else if (!current()) page.id = (data.runs.find(run => run.status === "running") ?? data.runs[0])?.runId;
      render(Boolean(!notice && selectedRun && displayedId === page.id && JSON.stringify(selectedRun) === JSON.stringify(current())));
    } catch {
      if (valid()) { notice = "error"; controls(); }
    } finally {
      if (valid()) poll();
    }
  }

  async function mutate(kind, body, message) {
    if (!dialog.open || action || !data) return;
    const run = current();
    if (kind === "working" && !canStart()) return;
    if (kind === "repeating" && (!canRepeat(run) || data.runs.some(cancellable))) return;
    if (kind === "canceling" && !cancellable(run)) return;
    if (kind === "downloading" && !exportable(run)) return;
    const request = ++sequence;
    const valid = () => request === sequence && dialog.open;
    stopPolling();
    action = kind;
    notice = "";
    controls();
    const path = paths[team ? "team" : "evals"];
    try {
      if (message && data.runs.some(item => item.status === "running" && !cancellable(item))) {
        message = t("parallel") + "\n\n" + message;
      }
      if (message && (!await confirmAction(message) || !valid())) return;
      if (kind === "downloading") {
        const response = await fetcher(path + "/" + run.runId + "/report", { cache: "no-store" });
        if (!response.ok || !response.headers.get("content-type")?.includes("application/json")) throw new Error();
        const blob = await response.blob();
        if (valid()) download(blob, run.runId + ".json");
        return;
      }
      const response = await (body ? fetcher(path, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, confirm: true }),
      }) : fetcher(path + "/" + run.runId, { method: "DELETE" }));
      if (!valid()) return;
      if (!response.ok) {
        const fault = await response.json().catch(() => undefined);
        if (valid()) notice = fault?.code === "stale-evaluation" ? "staleEvaluation"
          : fault?.code === "model-config-changed" ? "configChanged"
          : fault?.code === "budget-unavailable" ? "budget" : response.status === 409 ? "busy" : "error";
        return;
      }
      const responseBody = await response.json();
      if (!valid()) return;
      if (!validId(responseBody?.runId, team) || (!body && responseBody.runId !== run.runId)) throw new Error();
      requested = undefined;
      comparison = undefined;
      page.id = responseBody.runId;
      if (team && body) prompt.value = "";
      if (!team && kind === "working") extended.checked = false;
      action = "";
      await refresh();
      if (body && displayedId === responseBody.runId) revealRun();
    } catch {
      if (valid()) notice = "error";
    } finally {
      if (valid()) { action = ""; controls(); poll(); }
    }
  }

  // The inspector can prefill a comparison. Only the normal confirmation form may submit it.
  function prepareComparison() {
    catalog();
    const [one, two] = requested.labels.map(label => data.models.find(model => model.label === label));
    requested.prepared = true;
    requested.unavailable = !one || !two || one.id === two.id;
    primary.value = requested.unavailable ? "" : one.id;
    compare.value = requested.unavailable ? "" : two.id;
    effort.value = requested.effort;
    attempts.value = "1";
    selected.clear();
    for (const item of data.cases) if (item.category === requested.category) selected.add(item.id);
  }

  function openEvaluation(selection = {}) {
    if (selection.runId && validId(selection.runId, false)) return open(false, { runId: selection.runId });
    if (["bugfix", "feature", "refactor"].includes(selection.category)
      && ["balanced", "deep", "fast"].includes(selection.effort)
      && Array.isArray(selection.labels) && selection.labels.length === 2) return open(false, { ...selection });
    return open(false);
  }

  function open(showTeam, selection) {
    if (!dialog.open) dialog.showModal();
    if (page && showTeam === team) return;
    stopPolling();
    remember();
    displayedId = catalogKey = data = undefined;
    action = "";
    notice = "loading";
    comparison = undefined;
    extended.checked = false;
    team = showTeam;
    requested = selection;
    page = team ? pages.team : pages.evals;
    render();
    return refresh().then(() => {
      if (selection?.runId && displayedId === selection.runId) revealRun();
    });
  }

  node("team-board-open").addEventListener("click", () => open(true));
  node("coding-evals-open").addEventListener("click", () => open(false));
  node("runs-team").addEventListener("click", () => open(true));
  node("runs-evals").addEventListener("click", () => open(false));
  node("runs-close").addEventListener("click", () => dialog.close());
  node("runs-refresh").addEventListener("click", () => refresh());
  baseline.addEventListener("change", () => selectBaseline(baseline.value));
  node("runs-cancel").addEventListener("click", () => mutate("canceling"));
  node("runs-export").addEventListener("click", () => mutate("downloading"));
  node("runs-repeat").addEventListener("click", () => {
    const run = current();
    if (!canRepeat(run)) return;
    const message = [
      t("confirmRepeat"), view.time(run.startedAt), "", run.models.map(m => safeText(m.label)).join(" / "),
      t("effort") + " · " + t(run.effort), t("attemptsLimit") + " · " + run.maxAttempts,
      t("outputLimit", { tokens: run.maxOutputTokens.toLocaleString("en-US"), seconds: run.timeoutMs / 1000 }),
      ...(run.maxOutputTokens === 4096 ? [t("extraCost")] : []), "",
      ...run.caseIds.map(id => view.caseTitle(data.cases.find(item => item.id === id))),
      t("estimate", { cases: run.caseIds.length, models: run.models.length,
        calls: run.models.length * run.caseIds.length * run.maxAttempts }),
    ].join("\n");
    return mutate("repeating", { repeatOf: run.runId, revision: run.repeatRevision }, message);
  });
  documentRef.addEventListener("visibilitychange", () => {
    if (!dialog.open) return;
    if (documentRef.hidden) stopPolling();
    else return refresh();
  });
  dialog.addEventListener("keydown", event => event.stopPropagation());
  dialog.addEventListener("close", () => {
    if (dialog.open) return;
    sequence++;
    stopPolling();
    remember();
    page = data = displayedId = undefined;
    taskCards.clear();
    results.replaceChildren();
  });
  prompt.addEventListener("input", controls);
  primary.addEventListener("change", () => {
    if (primary.value === compare.value) compare.value = "";
    updateSelection();
  });
  for (const field of [teamModel, compare, attempts, effort, extended]) field.addEventListener("change", updateSelection);
  node("eval-all").addEventListener("change", () => {
    selected.clear();
    if (node("eval-all").checked) for (const item of data?.cases ?? []) selected.add(item.id);
    updateSelection();
  });
  node("team-form").addEventListener("submit", event => {
    event.preventDefault();
    if (!team || !canStart()) return;
    return mutate("working", { prompt: prompt.value.trim(), modelId: teamModel.value },
      t("confirmTeam") + "\n\n" + safeText(findModel(teamModel.value).label) + "\n" + prompt.value.trim());
  });
  node("eval-form").addEventListener("submit", event => {
    event.preventDefault();
    if (team || !canStart()) return;
    const modelIds = [primary.value, compare.value].filter(Boolean);
    return mutate("working", { modelIds, caseIds: chosen().map(item => item.id), maxAttempts: attemptCount(),
      ...(extended.checked ? { extendedOutput: true } : {}),
      ...(effort.value === "balanced" ? {} : { effort: effort.value }) },
      [t("confirmEval"), "", modelIds.map(id => safeText(findModel(id).label)).join(" / "),
        t("effort") + " · " + t(effort.value), t("effortNote"), limits(), "",
        ...chosen().map(view.caseTitle), maxCalls()].join("\n"));
  });
  return { render, openEvaluation };
}
