"use strict";
let canManageChief = false;
let chiefPlan = null;
let chiefDirty = false;
let chiefBusy = false;
let chiefSelection = 0;

function chiefPath(project) {
  return groupPath(project) + "/chief";
}

function resetChiefPlanner() {
  ++chiefSelection;
  canManageChief = false;
  chiefPlan = null;
  chiefDirty = false;
  chiefBusy = false;
  el("chief-panel").open = false;
  el("chief-list").replaceChildren();
  el("chief-new").reset();
  for (const button of el("chief-new").querySelectorAll("button")) button.disabled = false;
  el("chief-new").hidden = true;
  el("chief-sources").replaceChildren();
  el("chief-editor").hidden = true;
  el("chief-fields").disabled = false;
  el("chief-assignments").replaceChildren();
  el("chief-result").replaceChildren();
}

function setChiefOwner(owner) {
  canManageChief = owner;
  el("chief-new").hidden = !owner;
}

function chiefOptions() {
  return new Map([
    ...projectFiles.flatMap((file) => file.versions.filter((v) => v.is_text)
      .map((v) => [v.id, file.name + " · v" + v.version])),
    ...projectArtifacts.filter((artifact) => artifact.review_state === "accepted")
      .map((a) => [a.version_id, "已验收成果 · " + a.name]),
  ]);
}

function drawChiefSources() {
  const select = el("chief-sources");
  const active = new Set(Array.from(select.selectedOptions, (o) => o.value));
  select.replaceChildren(...Array.from(chiefOptions(), ([id, label]) =>
    new Option(label, id, false, active.has(id))));
}

function chiefRequestInput() {
  const goal = el("chief-goal").value.trim();
  const sourceIds = Array.from(el("chief-sources").selectedOptions, (o) => o.value);
  if (!goal) throw new Error("先填写要完成的目标。");
  if (sourceIds.length > 3) throw new Error(codes.invalid_attachments);
  if (!enabled.length) throw new Error(codes.chief_no_experts);
  return { goal, source_ids: sourceIds };
}

function refreshChiefControls() {
  const editable = canManageChief && chiefPlan?.status === "draft" && !chiefPlan.goal_id;
  el("chief-fields").disabled = !editable || chiefBusy;
  el("chief-actions").hidden = !editable;
  el("chief-confirm").disabled = !chiefPlan?.id || chiefDirty || chiefBusy;
  el("chief-add").disabled = el("chief-assignments").children.length >= 4;
  el("chief-description").textContent = !chiefPlan?.id
    ? "手工草稿尚未保存。"
    : (chiefPlan.status === "dispatched" ? "已派发" : chiefPlan.goal_id ? "由阶段 Goal 管理" : chiefDirty ? "未保存修改" : "待确认") + " · 版本 " + chiefPlan.revision;
}

function markChiefDirty() {
  chiefDirty = true;
  refreshChiefControls();
}

function chiefOptionLabel(index, text, control) {
  const label = create("label", "分工 " + (index + 1) + " · " + text);
  label.append(control);
  return label;
}

function chiefStep(step, index, pool) {
  const row = create("div", undefined, "message");
  const expert = create("select");
  expert.dataset.field = "expert";
  expert.append(new Option("请选择已启用专家", ""));
  const ids = new Set(enabled);
  if (step.expert_id) ids.add(step.expert_id);
  for (const id of ids) expert.append(new Option(labels.get(id) || id, id, false, id === step.expert_id));
  const instruction = create("textarea");
  instruction.dataset.field = "instruction";
  instruction.rows = 2;
  instruction.maxLength = 2200;
  instruction.value = step.instruction || "";
  const sources = create("select");
  sources.dataset.field = "sources";
  sources.multiple = true;
  sources.size = Math.min(3, Math.max(1, pool.length));
  const names = chiefOptions();
  for (const id of pool) sources.append(new Option(names.get(id) || id, id, false, step.version_ids?.includes(id)));
  const delivery = create("select");
  delivery.dataset.field = "format";
  delivery.append(new Option("Markdown", "md"), new Option("CSV 表格", "csv", false, step.delivery?.format === "csv"));
  const headers = create("input");
  headers.dataset.field = "headers";
  headers.maxLength = 1200;
  headers.value = step.delivery?.headers?.join("，") || "";
  const headersLabel = chiefOptionLabel(index, "CSV 表头（逗号分隔）", headers);
  headersLabel.hidden = delivery.value !== "csv";
  delivery.addEventListener("change", () => { headersLabel.hidden = delivery.value !== "csv"; });
  const remove = create("button", "移除此项分工");
  remove.type = "button";
  remove.hidden = !canManageChief || chiefPlan.status !== "draft";
  remove.addEventListener("click", () => {
    const rows = collectChiefSteps();
    if (rows.length <= 1) {
      status.textContent = "至少保留一项分工。";
      return;
    }
    rows.splice(index, 1);
    drawChiefSteps(rows);
    markChiefDirty();
  });
  row.append(
    chiefOptionLabel(index, "专家", expert),
    chiefOptionLabel(index, "任务说明", instruction),
    chiefOptionLabel(index, "本项资料", sources),
    chiefOptionLabel(index, "交付格式", delivery),
    headersLabel, remove,
  );
  return row;
}

function collectChiefSteps() {
  return Array.from(el("chief-assignments").children, (row) => {
    const field = (name) => row.querySelector('[data-field="' + name + '"]');
    const format = field("format").value;
    const headers = format === "csv" ? field("headers").value.split(/[,，]/).map(x => x.trim()).filter(Boolean) : [];
    return {
      expert_id: field("expert").value,
      instruction: field("instruction").value.trim(),
      version_ids: Array.from(field("sources").selectedOptions, (o) => o.value),
      delivery: { format, headers },
    };
  });
}

function drawChiefSteps(steps) {
  el("chief-assignments").replaceChildren(...steps.map((step, index) => chiefStep(step, index, chiefPlan.source_ids)));
}

function drawChiefPlan(plan) {
  chiefPlan = plan;
  chiefDirty = false;
  chiefBusy = false;
  for (const button of el("chief-new").querySelectorAll("button")) button.disabled = false;
  el("chief-editor").hidden = false;
  el("chief-edit-goal").value = plan.goal;
  el("chief-heading").textContent = plan.status === "dispatched" ? "已确认分工" : "分工草稿";
  const names = chiefOptions();
  el("chief-editor-sources").textContent = "可用资料：" + (plan.source_ids.map(id => names.get(id) || id).join("、") || "无");
  drawChiefSteps(plan.assignments);
  el("chief-result").replaceChildren();
  if (plan.thread_id) {
    const link = create("a", "打开分工讨论串（" + plan.tasks.length + " 项任务）");
    link.href = href(current.project, plan.thread_id);
    el("chief-result").append(link);
    for (const task of plan.tasks) {
      const button = create("button", "查看任务 " + (task.position + 1));
      button.type = "button";
      button.addEventListener("click", () => showTask(task.task_id));
      el("chief-result").append(button);
    }
  }
  refreshChiefControls();
}

async function listChiefPlans() {
  const revision = identity;
  if (!current.project) return;
  try {
    const plans = await request(chiefPath(current.project) + "/plans");
    if (!plans || revision !== identity) return;
    const rows = plans.map((plan) => {
      const item = create("li");
      const label = plan.goal.slice(0, 90) + " · " + (plan.status === "draft" ? "草稿" : "已派发") + " v" + plan.revision;
      const button = create("button", label, "task-list-button");
      button.type = "button";
      button.addEventListener("click", () => selectChiefPlan(plan.id));
      item.append(button);
      return item;
    });
    el("chief-list").replaceChildren(...(rows.length ? rows : [create("li", "暂无分工记录。")]));
  } catch (error) {
    if (revision === identity) status.textContent = error.message;
  }
}

async function selectChiefPlan(id) {
  if (!current.project || chiefBusy) return;
  if (chiefDirty && !window.confirm("放弃当前未保存的分工修改？")) return;
  const revision = identity, selection = ++chiefSelection;
  try {
    const plan = await request(chiefPath(current.project) + "/plans/" + encodeURIComponent(id));
    if (plan && revision === identity && selection === chiefSelection) drawChiefPlan(plan);
  } catch (error) {
    if (revision === identity && selection === chiefSelection) status.textContent = error.message;
  }
}

async function submitChief(mode) {
  if (!canManageChief || !current.project || chiefBusy) return;
  const revision = identity, selection = ++chiefSelection;
  const project = current.project;
  const previousPlan = chiefPlan;
  const generate = mode === "generate";
  const newActions = Array.from(el("chief-new").querySelectorAll("button"));
  let locked = false;
  try {
    let url = chiefPath(project);
    let method = "POST", body;
    if (generate) {
      if (chiefDirty && !window.confirm("放弃当前未保存的分工修改？")) return;
      body = chiefRequestInput();
      url += "/suggest";
    } else if (mode === "confirm") {
      if (!previousPlan?.id || chiefDirty || previousPlan.status !== "draft") return;
      if (!window.confirm("确认派发这个版本的 " + previousPlan.assignments.length + " 项任务？")) return;
      body = { revision: previousPlan.revision };
      url += "/plans/" + encodeURIComponent(previousPlan.id) + "/confirm";
    } else {
      const goal = el("chief-edit-goal").value.trim();
      const steps = collectChiefSteps();
      if (!goal || steps.some((item) => !item.expert_id || !item.instruction)) {
        throw new Error("请填写目标，并为每项分工选择专家和任务说明。");
      }
      body = { goal, assignments: steps };
      url += "/plans";
      if (previousPlan.id) {
        method = "PUT";
        url += "/" + encodeURIComponent(previousPlan.id);
        body.revision = previousPlan.revision;
      } else {
        body.source_ids = previousPlan.source_ids;
      }
    }
    chiefBusy = locked = true;
    refreshChiefControls();
    for (const button of newActions) button.disabled = true;
    if (generate) status.textContent = "Chief 正在拟定分工…";
    const plan = await request(url, method, body);
    if (!plan || revision !== identity || selection !== chiefSelection) return;
    drawChiefPlan(plan);
    status.textContent = mode === "confirm" ? "已确认并派发。" : "草稿已保存，尚未执行。";
    await listChiefPlans();
    if (mode === "confirm" && revision === identity) {
      await Promise.all([refreshTasks(revision, project), refreshDiscussion(revision, project, current.thread)]);
    }
  } catch (error) {
    if (revision === identity && selection === chiefSelection) status.textContent = error.message;
  } finally {
    if (locked && revision === identity && selection === chiefSelection) {
      chiefBusy = false;
      refreshChiefControls();
      for (const button of newActions) button.disabled = false;
    }
  }
}

function setupChiefPlanner() {
  el("chief-panel").addEventListener("toggle", () => { if (el("chief-panel").open) listChiefPlans(); });
  el("chief-refresh").addEventListener("click", () => listChiefPlans());
  el("chief-new").addEventListener("submit", (event) => { event.preventDefault(); submitChief("generate"); });
  el("chief-manual").addEventListener("click", () => {
    if (!canManageChief || chiefBusy) return;
    if (chiefDirty && !window.confirm("放弃当前未保存的分工修改？")) return;
    try {
      const input = chiefRequestInput();
      ++chiefSelection;
      drawChiefPlan({ ...input, status: "draft", assignments: [{ expert_id: enabled[0], instruction: "" }] });
      el("chief-assignments").querySelector("textarea").focus();
    } catch (error) { status.textContent = error.message; }
  });
  el("chief-add").addEventListener("click", () => {
    if (!chiefPlan || chiefBusy) return;
    const rows = collectChiefSteps();
    if (rows.length >= 4) return;
    rows.push({ expert_id: "", instruction: "" });
    drawChiefSteps(rows);
    markChiefDirty();
  });
  el("chief-fields").addEventListener("input", () => { if (!chiefBusy) markChiefDirty(); });
  el("chief-save").addEventListener("click", () => submitChief("save"));
  el("chief-confirm").addEventListener("click", () => submitChief("confirm"));
}
