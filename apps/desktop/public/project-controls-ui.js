const tiers = ["fast", "balanced", "deep"];
const codingTasks = ["bugfix", "feature", "refactor"];
const modes = ["auto", ...tiers];
const reasons = ["manual", "explicit", "default", "configured", "price", "history", "latency", "budget", "evaluation"];
const complexities = ["greeting", "short-text", "standard", "complex", "large-request"];
const validEvalId = value => typeof value === "string" && /^eval-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 8 });

function validEvaluation(evidence) {
  if (evidence === undefined) return true;
  const { category, status, winner, comparisons, reference } = evidence ?? {};
  if (reference !== undefined && (!validEvalId(reference?.runId) || typeof reference.outputLimited !== "boolean")) return false;
  if (!codingTasks.includes(category) || !Array.isArray(comparisons)) return false;
  if (status !== "selected") return ["insufficient", "unjudged", "tie", "conflict"].includes(status) && !comparisons.length;
  return typeof winner === "string" && comparisons.length > 0 && comparisons.length <= 7 && comparisons.every(row =>
    typeof row?.opponent === "string" && typeof row.updatedAt === "string" && /^\d{4}-\d\d-\d\dT/.test(row.updatedAt)
    && validEvalId(row.runId)
    && Number.isInteger(row.total) && row.total >= 2 && row.total <= 6 && Number.isInteger(row.passed)
    && Number.isInteger(row.otherPassed) && row.otherPassed >= 0 && row.passed > row.otherPassed && row.passed <= row.total);
}

function validRoute(payload) {
  const count = n => Number.isSafeInteger(n) && n >= 0;
  const budget = payload?.budget;
  return modes.includes(payload?.mode) && typeof payload.configured === "boolean" && typeof payload.pinned === "boolean"
    && [undefined, true, false].includes(payload.useEvaluations) && [undefined, true, false].includes(payload.evaluationsAvailable)
    && validEvaluation(payload.last?.evaluation)
    && Array.isArray(payload.candidates) && payload.candidates.length <= 24
    && payload.candidates.every(model => tiers.includes(model?.tier) && typeof model.profile === "string")
    && Array.isArray(payload.history) && payload.history.length <= 24
    && payload.history.every(row => tiers.includes(row?.tier) && typeof row.profile === "string"
      && count(row.successes) && count(row.failures) && Number.isFinite(row.averageMs))
    && Array.isArray(payload.recalledIds) && payload.recalledIds.length <= 256
    && count(budget?.requests) && count(budget.tokens) && count(budget.unpricedRequests)
    && count(budget.unknownUsageRequests ?? 0);
}

function text(value, limit = 160) {
  return typeof value === "string"
    ? value.slice(0, limit).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, "")
    : "";
}

function entries(value, saved) {
  if (!Array.isArray(value) || value.length > 256) throw new Error();
  return value.map(item => {
    if (typeof item?.id !== "string" || !item.id || item.id.length > 160
      || typeof item.content !== "string" || item.content.length > 2000 || !item.content.trim()
      || (saved && (typeof item.recall !== "boolean" || typeof item.revision !== "string"
        || !item.revision || item.revision.length > 160))) throw new Error();
    return {
      id: item.id, content: text(item.content, 2000), source: text(item.source, 120),
      ...(saved ? { revision: item.revision } : {}),
      confidence: ["low", "medium", "high"].includes(item.confidence) ? item.confidence : "",
      category: ["architecture", "convention", "decision"].includes(item.category) ? item.category : "",
      recall: saved && item.recall,
    };
  });
}

export function createProjectControls({
  documentRef = document, fetcher = fetch, translate: t, getSessionId, confirmAction = () => false, openEvaluation, getPrompt = () => "",
}) {
  const node = id => documentRef.getElementById(id);
  const make = (tag, value = "", className = "") => {
    const el = documentRef.createElement(tag);
    el.textContent = value;
    el.className = className;
    return el;
  };
  let active;
  let memoryRequest = 0;
  let routeRequest = 0;
  let memoryBusy = false;
  let switching = false;
  let records;
  let editing;
  let suggestions = [];
  let memoryStatus = "";
  let route;
  let routeStatus = "";
  let preview;
  let previewRequest = 0;
  let previewStatus = "";
  const content = node("memory-content");
  const search = node("memory-search");
  const mode = node("routing-mode");
  const useEvaluations = node("routing-use-evaluations");
  const previewButton = node("routing-preview");
  const recalled = new Map();

  const send = async (url, body) => {
    const response = await fetcher(url, body ? {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    } : { cache: "no-store" });
    if (!response.ok) {
      let code = "";
      try { code = (await response.json())?.code ?? ""; } catch { /* Keep a stable generic rejection. */ }
      throw new Error(code === "stale-memory" || code === "stale-suggestion" ? "stale" : "request-failed");
    }
    return response.json();
  };

  function renderRecalled() {
    const ids = new Set(route?.recalledIds ?? []);
    for (const [id, badge] of recalled) badge.hidden = !ids.has(id);
    node("routing-recalled").textContent = ids.size ? t("routing.recalled", { count: ids.size }) : "";
  }

  function memoryRow(item, candidate) {
    const row = make("li");
    const description = make("div", item.content, "project-memory-text");
    description.dir = "auto";
    const meta = make("p", [
      item.category && t("memory." + item.category), item.source,
      item.confidence && t("memory." + item.confidence),
    ].filter(Boolean).join(" · "));
    row.append(description, meta);
    const controls = make("div", "", "project-inline");
    const version = memoryRequest;
    const button = (key, action, className = "") => {
      const el = make("button", t("memory." + key), className);
      el.type = "button";
      el.disabled = memoryBusy;
      el.addEventListener("click", () => {
        if (version !== memoryRequest) return;
        if (action === "edit") {
          editing = { id: item.id, revision: item.revision };
          content.value = item.content;
          node("memory-recall").checked = false;
          memoryStatus = "editing";
          renderMemory();
          return;
        }
        const body = { action, id: item.id };
        if (!candidate) body.revision = item.revision;
        if (action === "accept") body.recall = item.recall;
        if (action === "recall") body.recall = !item.recall;
        return memory(body, item.content);
      });
      controls.append(el);
    };
    if (candidate) {
      const label = make("label");
      const recall = make("input");
      recall.type = "checkbox";
      recall.autocomplete = "off";
      recall.checked = item.recall;
      recall.disabled = memoryBusy;
      recall.addEventListener("change", () => { item.recall = recall.checked; });
      label.append(recall, make("span", t("memory.allow")));
      controls.append(label);
      button("accept", "accept", "project-primary");
    } else {
      const badge = make("span", t("memory.recalled"), "project-recalled");
      recalled.set(item.id, badge);
      row.append(badge);
      button("edit", "edit");
      button(item.recall ? "disable" : "enable", "recall");
      button("forget", "forget", "project-delete");
    }
    row.append(controls);
    return row;
  }

  function renderRecords() {
    const query = search.value.trim().toLocaleLowerCase();
    const filtered = (records ?? []).filter(item => !query
      || (item.content + "\n" + item.source).toLocaleLowerCase().includes(query));
    recalled.clear();
    node("memory-list").replaceChildren(...filtered.map(item => memoryRow(item, false)));
    node("memory-empty").textContent = !records || filtered.length ? "" : t(query ? "memory.noMatch" : "memory.empty");
    renderRecalled();
  }

  function canAdd() {
    return active && !memoryBusy && content.value.trim().length > 0 && content.value.length <= 2000;
  }

  function renderMemory() {
    node("memory-count").textContent = records ? t("memory.count", { count: records.length }) : "—";
    node("memory-status").textContent = memoryStatus ? t("memory." + memoryStatus) : "";
    node("memory-status").dataset.error = String(memoryStatus === "error" || memoryStatus === "stale");
    node("memory-add").textContent = t(editing ? "memory.update" : "memory.add");
    node("memory-add").disabled = !canAdd();
    for (const el of [content, node("memory-recall"), node("memory-suggest"), node("memory-refresh"), node("memory-dismiss")]) {
      el.disabled = !active || memoryBusy;
    }
    node("memory-suggestions").hidden = !suggestions.length;
    node("memory-suggestions-list").replaceChildren(...suggestions.map(item => memoryRow(item, true)));
    renderRecords();
  }

  // A suggestion is never submitted as new user text. The server rechecks its ID.
  async function memory(change, description, suggest = false) {
    if (!active || memoryBusy || active !== getSessionId()) return;
    const id = ++memoryRequest;
    const current = () => id === memoryRequest && active === getSessionId();
    memoryBusy = true;
    if (!change && editing) {
      editing = undefined;
      content.value = "";
      node("memory-recall").checked = false;
    }
    memoryStatus = change ? "" : suggest ? "extracting" : "loading";
    if (suggest) suggestions = [];
    renderMemory();
    try {
      if (change) {
        const notice = change.action === "forget" ? "" : "\n" + t(change.recall ? "memory.recallOn" : "memory.recallOff");
        const prompt = t("memory.confirm." + change.action) + notice + "\n\n" + description;
        if (!await confirmAction(prompt) || !current()) return;
        memoryStatus = "saving";
        renderMemory();
      }
      const response = await send("/api/project-memory" + (suggest ? "?suggest=1" : ""),
        change && { ...change, confirm: true });
      if (!current()) return;
      const next = entries(response.records, true);
      if (suggest) suggestions = entries(response.suggestions, false);
      records = next;
      if (change?.action === "accept") suggestions = suggestions.filter(item => item.id !== change.id);
      if (change?.action === "accept" || change?.action === "add" || change?.action === "edit") search.value = "";
      if (change?.action === "add" || change?.action === "edit") {
        content.value = "";
        node("memory-recall").checked = false;
        editing = undefined;
      }
      memoryStatus = change ? "updated" : suggest && !suggestions.length ? "none" : "";
    } catch (error) {
      if (current()) memoryStatus = error?.message === "stale" ? "stale" : "error";
    } finally {
      if (current()) { memoryBusy = false; renderMemory(); }
    }
  }

  function canChoose(value) {
    return route?.configured && !route.pinned && modes.includes(value)
      && (value === "auto" || route.candidates.some(model => model.tier === value));
  }

  function describe(model) {
    return [
      tiers.includes(model.tier) && t("routing." + model.tier),
      text(model.profile), text(model.provider), text(model.model),
    ].filter(Boolean).join(" · ");
  }

  function usage(budget) {
    const amount = budget.estimatedCostUsd;
    const unknown = budget.unknownUsageRequests ?? 0;
    const priced = Number.isFinite(amount) && amount >= 0 && budget.requests > budget.unpricedRequests + unknown;
    const limits = budget.limits ?? {};
    return [
      t("routing.requests", { count: budget.requests }),
      (!unknown || unknown < budget.requests) && t("usage.tokens", { count: budget.tokens }),
      priced && t("routing.cost", { amount: amount > 0 && amount < 1e-8 ? "<$0.00000001" : dollars.format(amount) }),
      unknown > 0 && t("routing.unknown", { count: unknown }),
      budget.unpricedRequests > 0 && t("routing.unpriced", { count: budget.unpricedRequests }),
      Number.isSafeInteger(limits.maxTokens) && t("routing.tokenLimit", { count: limits.maxTokens }),
      Number.isFinite(limits.maxCostUsd) && t("routing.costLimit", { amount: dollars.format(limits.maxCostUsd) }),
    ].filter(Boolean).join(" · ");
  }

  function renderEvidence(last) {
    const view = node("routing-evidence");
    const evidence = last?.evaluation;
    view.replaceChildren();
    view.hidden = !evidence;
    if (!evidence) return;
    const link = (key, selection) => {
      const button = make("button", t("routing.eval." + key));
      button.type = "button";
      button.addEventListener("click", () => {
        if (active === getSessionId() && last === (preview ?? route?.last)) return openEvaluation?.(selection);
      });
      return button;
    };
    view.append(make("strong", t("routing.eval." + evidence.category)));
    if (evidence.status !== "selected") {
      view.append(make("p", t("routing.eval." + (evidence.reference?.outputLimited ? "outputLimited" : evidence.status))));
      const actions = make("div", "", "project-inline");
      if (openEvaluation && evidence.reference) actions.append(link("report", { runId: evidence.reference.runId }));
      const labels = route.candidates.filter(c => c.tier === last.tier).map(c => c.provider + "/" + c.model);
      if (openEvaluation && route.useEvaluations && !route.pinned && route.mode === "auto") {
        actions.append(labels.length === 2 && labels[0] !== labels[1]
          ? link("prepare", { category: evidence.category, effort: last.tier, labels })
          : link("open", {}));
      }
      if (actions.children.length) view.append(actions);
      return;
    }
    const score = (label, passed, total) => {
      const line = make("div", "", "routing-score");
      line.append(make("span", text(label)), make("b", passed + "/" + total));
      return line;
    };
    for (const row of evidence.comparisons) {
      const footer = make("div", "", "project-inline");
      footer.append(make("p", row.updatedAt.slice(0, 10) + " UTC"));
      if (openEvaluation) footer.append(link("report", { runId: row.runId }));
      view.append(score(evidence.winner, row.passed, row.total), score(row.opponent, row.otherPassed, row.total), footer);
    }
  }

  function updatePreviewButton() {
    const draft = getPrompt();
    previewButton.disabled = !route || switching || routeStatus === "loading" || previewStatus === "previewing"
      || !draft.trim() || draft.length > 65_536;
  }

  function clearPreview() {
    previewRequest++;
    preview = undefined;
    previewStatus = "";
  }

  function draftChanged() {
    if (!preview && !previewStatus) { updatePreviewButton(); return; }
    clearPreview();
    renderRouting();
  }

  async function previewDraft() {
    if (previewButton.disabled || !active || active !== getSessionId()) return;
    const draft = getPrompt();
    const id = ++previewRequest;
    previewStatus = "previewing";
    preview = undefined;
    renderRouting();
    try {
      const payload = await send("/api/model-routing", { sessionId: active, preview: draft });
      if (id !== previewRequest || active !== getSessionId() || getPrompt() !== draft) return;
      const result = payload?.routing;
      const price = result?.estimatedRequestCostUsd;
      if (payload?.preview !== true || !tiers.includes(result?.tier) || !reasons.includes(result.reason)
        || typeof result.model !== "string" || typeof result.provider !== "string" || !validEvaluation(result.evaluation)
        || (price !== null && !(Number.isFinite(price) && price >= 0))) throw new Error();
      preview = result;
    } catch {
      if (id === previewRequest) previewStatus = "previewError";
    } finally {
      if (id === previewRequest) {
        if (previewStatus === "previewing") previewStatus = "";
        renderRouting();
      }
    }
  }

  function renderRouting() {
    const last = preview ?? route?.last;
    const locked = !route?.configured || route.pinned;
    // Preserve the user's visible choice until the write succeeds or is rejected.
    if (!switching) {
      mode.value = route?.mode ?? "auto";
      useEvaluations.checked = Boolean(route?.useEvaluations);
    }
    mode.disabled = locked || switching || routeStatus === "loading";
    const canCompare = !locked && route.evaluationsAvailable;
    node("routing-eval-control").hidden = !canCompare;
    useEvaluations.disabled = !canCompare || mode.disabled || route.mode !== "auto";
    node("routing-eval-hint").textContent = canCompare
      ? t(route.mode === "auto" ? "routing.eval.hint" : "routing.eval.manual") : "";
    for (const tier of modes) node("routing-" + tier).disabled = !canChoose(tier);
    node("routing-refresh").disabled = !active || switching;
    updatePreviewButton();
    const notice = previewStatus || (preview ? "" : routeStatus);
    node("routing-status").textContent = notice ? t("routing." + notice) : "";
    node("routing-status").dataset.error = String(notice === "error" || notice === "previewError");
    node("routing-current").textContent = route
      ? t("routing." + (route.pinned ? "fixed" : !route.configured ? "single" : route.mode)) : "—";
    node("routing-config").textContent = route
      ? t(route.pinned ? "routing.pinned" : !route.configured ? "routing.unconfigured" : "routing.active") : "";
    node("routing-task-tiers").textContent = route?.mode === "auto" && !route.pinned
      ? codingTasks.filter(task => tiers.includes(route.taskTiers?.[task]))
        .map(task => t("routing.task." + task) + " → " + t("routing." + route.taskTiers[task])).join(" · ") : "";
    node("routing-facts").hidden = !route;
    node("routing-choice-title").textContent = t(preview ? "routing.previewTitle" : "routing.latest");
    node("routing-preview-close").hidden = !preview;
    const price = preview?.estimatedRequestCostUsd;
    node("routing-preview-cost").textContent = !preview ? "" : price === null ? t("routing.previewUnpriced")
      : t("routing.previewCost", { amount: price > 0 && price < 1e-8 ? "<$0.00000001" : dollars.format(price) });
    node("routing-last").textContent = last ? describe(last) : t("routing.idle");
    node("routing-reason").textContent = [
      complexities.includes(last?.complexity) && t("routing.complexity." + last.complexity),
      last?.complexity === "task-tier" && codingTasks.includes(last.task)
        && t("routing.complexity.task-tier", { task: t("routing.task." + last.task) }),
      reasons.includes(last?.reason) && t("routing.reason." + last.reason),
      last?.usedFallback === true && t("routing.fallback", { model: text(last.primary) }),
    ].filter(Boolean).join(" ");
    renderEvidence(last);
    node("routing-usage").textContent = route ? usage(route.budget) : "";
    const candidates = route?.candidates ?? [];
    node("routing-options").hidden = !candidates.length;
    node("routing-candidates").replaceChildren(...candidates.map(candidate => {
      const item = make("li");
      item.append(make("div", describe(candidate)));
      const history = route.history.find(row => row.tier === candidate.tier && row.profile === candidate.profile);
      if (history) item.append(make("p", t("routing.history", {
        ok: history.successes, failed: history.failures, ms: Math.round(history.averageMs),
      })));
      return item;
    }));
    renderRecalled();
  }

  async function refreshRouting(choice) {
    if (!active || switching || active !== getSessionId()) return;
    const toggle = typeof choice === "boolean";
    if (toggle ? (useEvaluations.disabled || choice === route?.useEvaluations)
      : choice && (!canChoose(choice) || choice === route.mode)) { renderRouting(); return; }
    const id = ++routeRequest;
    clearPreview();
    const current = () => id === routeRequest && active === getSessionId();
    switching = choice !== undefined;
    routeStatus = switching ? "saving" : "loading";
    renderRouting();
    try {
      const payload = await (switching
        ? send("/api/model-routing", { sessionId: active, ...(toggle ? { useEvaluations: choice } : { mode: choice }) })
        : send("/api/model-routing?sessionId=" + encodeURIComponent(active)));
      if (!current()) return;
      if (!validRoute(payload) || (payload.sessionId !== undefined && payload.sessionId !== active)) throw new Error();
      route = payload;
      routeStatus = switching ? "updated" : "";
    } catch {
      if (current()) routeStatus = "error";
    } finally {
      if (current()) { switching = false; renderRouting(); }
    }
  }

  function render() { renderMemory(); renderRouting(); }

  async function sessionChanged() {
    if (active === getSessionId()) return;
    active = getSessionId();
    memoryRequest++;
    routeRequest++;
    clearPreview();
    records = route = undefined;
    editing = undefined;
    suggestions = [];
    switching = memoryBusy = false;
    content.value = search.value = memoryStatus = routeStatus = "";
    node("memory-recall").checked = false;
    render();
    if (active) await Promise.all([memory(), refreshRouting()]);
  }

  search.addEventListener("input", renderRecords);
  content.addEventListener("input", () => { node("memory-add").disabled = !canAdd(); });
  node("memory-form").addEventListener("submit", event => {
    event.preventDefault();
    if (!canAdd()) return;
    const change = editing
      ? { action: "edit", id: editing.id, revision: editing.revision, content: content.value.trim(), recall: node("memory-recall").checked }
      : { action: "add", content: content.value.trim(), recall: node("memory-recall").checked };
    return memory(change, content.value.trim());
  });
  node("memory-refresh").addEventListener("click", () => memory());
  node("memory-suggest").addEventListener("click", () => memory(undefined, "", true));
  node("memory-dismiss").addEventListener("click", () => { suggestions = []; renderMemory(); });
  node("routing-refresh").addEventListener("click", () => refreshRouting());
  mode.addEventListener("change", () => refreshRouting(mode.value));
  useEvaluations.addEventListener("change", () => refreshRouting(useEvaluations.checked));
  previewButton.addEventListener("click", previewDraft);
  node("routing-preview-close").addEventListener("click", draftChanged);
  render();
  return { render, sessionChanged, refreshRouting, draftChanged };
}
