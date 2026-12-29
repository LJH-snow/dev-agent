const errors = {
  "invalid-target": "invalid", "not-issue": "invalid", "origin-mismatch": "origin",
  "stale-preview": "stale", "local-head-mismatch": "stale", "issue-closed": "closed",
  "opt-in-required": "optIn", "cli-unavailable": "cli", "response-too-large": "tooLarge",
  "workspace-cleanup-failed": "cleanup",
};

export function createIssueUI({
  documentRef = document, fetcher = fetch, translate, getSessionId, activateSession,
  confirmAction = () => false, enqueue, onCreated = () => {},
}) {
  const node = id => documentRef.getElementById("issue-" + id);
  const input = node("url");
  const url = () => input.value.trim();
  let preview;
  let status = "ready";
  let busy = false;
  let sequence = 0;
  let active = getSessionId();

  function render() {
    const snapshot = preview?.snapshot;
    node("status").textContent = translate("issue." + status);
    node("preview").hidden = !snapshot;
    node("title").textContent = snapshot?.title ?? "";
    node("body").textContent = snapshot?.body ?? "";
    node("head").textContent = preview ? translate("issue.base", { sha: preview.headSha.slice(0, 12) }) : "";
    node("truncated").hidden = !snapshot?.truncated;
    node("load").disabled = busy;
    node("start").disabled = busy || !preview || snapshot.target.url !== url();
    node("analysis").disabled = busy;
    input.disabled = status === "creating";
  }
  function reset() {
    sequence++;
    busy = false;
    preview = undefined;
    status = "ready";
    render();
  }
  function sessionChanged() {
    if (active === getSessionId()) return;
    active = getSessionId();
    input.value = "";
    node("analysis").checked = false;
    reset();
  }
  async function post(path, body) {
    const res = await fetcher("/api/github/" + path, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const payload = await res.json();
    if (!res.ok) throw new Error(errors[payload?.code] ?? "error");
    return payload;
  }
  function fail(error) {
    status = Object.values(errors).includes(error.message) ? error.message : "error";
    preview = undefined;
  }
  async function load() {
    if (busy) return;
    const target = url();
    const id = ++sequence;
    preview = undefined;
    busy = true;
    status = "loading";
    render();
    try {
      const result = await post("issue-preview", { url: target });
      if (id !== sequence || active !== getSessionId() || target !== url()) return;
      if (!result.previewId || result.snapshot?.readOnly !== true || result.snapshot.state !== "open"
        || result.snapshot.target?.url !== target || !/^[a-f0-9]{40}$/.test(result.headSha)) throw new Error();
      preview = result;
      status = "loaded";
    } catch (error) {
      if (id === sequence) fail(error);
    } finally {
      if (id === sequence) { busy = false; render(); }
    }
  }
  async function start() {
    if (busy || !preview || url() !== preview.snapshot.target.url) return;
    const current = preview;
    const id = ++sequence;
    const analyzeIssue = node("analysis").checked === true;
    busy = true;
    render();
    try {
      const confirmText = translate("issue.confirm") + "\n" + url() + "\n" + current.headSha
        + (analyzeIssue ? "\n" + translate("issue.analysis") : "");
      if (!await confirmAction(confirmText) || id !== sequence || active !== getSessionId() || url() !== current.snapshot.target.url) return;
      status = "creating";
      render();
      const task = await post("issue-task", { previewId: current.previewId, confirm: true });
      onCreated();
      if (id !== sequence || active !== getSessionId() || url() !== current.snapshot.target.url) return;
      if (!/^task-[a-z0-9-]{1,90}$/.test(task.sessionId) || task.headSha !== current.headSha
        || task.issueUrl !== url() || task.mode !== "plan" || !task.issuePlanId || !task.prompt) throw new Error();
      await activateSession(task.sessionId);
      if (getSessionId() !== task.sessionId) return;
      sessionChanged();
      status = enqueue(task.sessionId, task.prompt, "plan", { issuePlanId: task.issuePlanId, analyzeIssue }) ? "started" : "queueError";
      render();
    } catch (error) {
      if (id === sequence) fail(error);
    } finally {
      if (id === sequence) { busy = false; render(); }
    }
  }
  input.addEventListener("input", reset);
  node("form").addEventListener("submit", event => { event.preventDefault(); void load(); });
  node("start").addEventListener("click", () => void start());
  render();
  function finish(outcome) {
    if (status !== "started") return;
    status = outcome === "failed" ? "retry" : "ready";
    render();
  }
  return { load, start, render, sessionChanged, finish };
}
