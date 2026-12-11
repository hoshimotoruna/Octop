"use strict";
let goalOwner = false;
let availableGoalPlans = [];
let chosenGoal = null;
let goalSelection = 0;
let goalBusy = false;
const goalStates = { draft: "草稿", active: "进行中", completed: "已完成", canceled: "已停止" };
const stageStates = { pending: "等待启动", active: "进行中", passed: "已验收", canceled: "已停止" };

function goalsPath(project) {
  return groupPath(project) + "/goals";
}
function resetGoalPanel() {
  goalOwner = false;
  availableGoalPlans = [];
  chosenGoal = null;
  ++goalSelection;
  goalBusy = false;
  el("goal-panel").open = false;
  el("goal-form").reset();
  el("goal-form").hidden = true;
  el("goal-form").querySelector('button[type="submit"]').disabled = false;
  el("goal-list").replaceChildren();
  el("goal-stages-input").replaceChildren();
  el("goal-detail").replaceChildren();
  el("goal-detail").hidden = true;
}
function setGoalOwner(owner) {
  goalOwner = owner;
  el("goal-form").hidden = !owner;
}

function labeledGoalInput(text, control) {
  const label = create("label", text);
  label.append(control);
  return label;
}

function readGoalStages() {
  return Array.from(el("goal-stages-input").children, (row) => ({
    plan_id: row.querySelector("select").value,
    revision: Number(row.querySelector("select").selectedOptions[0]?.dataset.revision),
    criteria: row.querySelector("textarea").value.trim(),
    require_artifacts: row.querySelector('input[type="checkbox"]').checked,
  }));
}

function drawGoalStageInputs(stages) {
  const rows = stages.map((stage, index) => {
    const item = create("div", undefined, "message");
    item.append(create("strong", "第 " + (index + 1) + " 阶段"));
    const select = create("select");
    select.required = true;
    select.append(new Option("请选择未派发的 Chief 草稿", ""));
    for (const plan of availableGoalPlans) {
      const option = new Option(plan.goal.slice(0, 90) + " · v" + plan.revision, plan.id);
      option.dataset.revision = plan.revision;
      option.selected = stage.plan_id === plan.id && stage.revision === plan.revision;
      select.append(option);
    }
    const criteria = create("textarea");
    criteria.rows = 2;
    criteria.required = true;
    criteria.maxLength = 600;
    criteria.value = stage.criteria || "";
    const check = create("input");
    check.type = "checkbox";
    check.checked = stage.require_artifacts !== false;
    const remove = create("button", "移除此阶段");
    remove.type = "button";
    remove.disabled = stages.length < 2;
    remove.addEventListener("click", () => {
      const values = readGoalStages();
      values.splice(index, 1);
      drawGoalStageInputs(values);
    });
    item.append(
      labeledGoalInput("选择 Chief 草稿", select),
      labeledGoalInput("阶段验收要求", criteria),
      labeledGoalInput("每项任务都需要已验收成果", check), remove,
    );
    return item;
  });
  el("goal-stages-input").replaceChildren(...rows);
  el("goal-add-stage").disabled = stages.length >= 4;
}

async function loadGoals() {
  const revision = identity;
  const { project } = current;
  if (!project) return;
  try {
    const [items, plans] = await Promise.all([
      request(goalsPath(project)),
      goalOwner ? request(chiefPath(project) + "/plans") : [],
    ]);
    if (!items || revision !== identity) return;
    if (plans) {
      availableGoalPlans = plans.filter((p) => p.status === "draft" && !p.goal_id);
      const stages = readGoalStages();
      if (goalOwner) drawGoalStageInputs(stages.length ? stages : [{ require_artifacts: true }]);
    }
    const rows = items.map((item) => {
      const li = create("li");
      const button = create("button", item.title + " · " + goalStates[item.status], "task-list-button");
      button.type = "button";
      if (item.id === chosenGoal) button.setAttribute("aria-current", "true");
      button.addEventListener("click", () => viewGoal(item.id));
      li.append(button);
      return li;
    });
    el("goal-list").replaceChildren(...(rows.length ? rows : [create("li", "还没有 Goal。")]));
  } catch (error) {
    if (revision === identity) status.textContent = error.message;
  }
}

async function viewGoal(id) {
  if (!current.project || goalBusy) return;
  const revision = identity, selection = ++goalSelection;
  chosenGoal = id;
  el("goal-detail").hidden = true;
  try {
    const item = await request(goalsPath(current.project) + "/" + encodeURIComponent(id));
    if (item && revision === identity && selection === goalSelection) drawGoal(item);
  } catch (error) {
    if (revision === identity && selection === goalSelection) status.textContent = error.message;
  }
}
function drawGoal(goal) {
  chosenGoal = goal.id;
  const main = el("goal-detail");
  const title = create("h3", goal.title + " · " + goalStates[goal.status]);
  const stages = create("ol");
  const actions = create("div", undefined, "task-actions");
  goal.stages.forEach((stage) => {
    const row = create("li", undefined, "message");
    row.append(
      create("strong", "第 " + stage.position + " 阶段：" + stage.title + " · " + stageStates[stage.status]),
      create("p", "验收要求：" + stage.criteria, "body"),
      create("p", stage.require_artifacts ? "每项任务需要已验收成果。" : "不强制归档成果，仍需人工验收推进。", "muted"),
    );
    if (stage.thread_id) {
      const link = create("a", "打开阶段讨论串");
      link.href = href(current.project, stage.thread_id);
      row.append(link);
    }
    const tasks = create("ul");
    if (stage.tasks.length) {
      for (const task of stage.tasks) {
        const item = create("li");
        item.append(create("p", task.instruction + " · " + taskStatus[task.status], "body"));
        const view = create("button", "查看任务");
        view.type = "button";
        view.addEventListener("click", () => showTask(task.task_id));
        item.append(view);
        if (task.artifact_version_id) {
          const review = { pending: "待验收", accepted: "已验收", rejected: "已退回" };
          item.append(downloadButton(current.project, task.artifact_version_id, "下载成果 · " + review[task.review_state]));
        } else if (stage.require_artifacts) {
          item.append(create("span", " 尚无本次执行的成果", "muted"));
        }
        tasks.append(item);
      }
    } else {
      for (const task of stage.task_plan) {
        tasks.append(create("li", (labels.get(task.expert_id) || task.expert_id) + "：" + task.instruction, "body"));
      }
    }
    row.append(tasks);
    stages.append(row);
  });
  if (goal.can_manage && goal.status === "draft") {
    const start = create("button", "启动第一阶段");
    start.type = "button";
    start.addEventListener("click", () => runGoalAction(goal, "start", actions));
    actions.append(start);
  }
  if (goal.can_manage && goal.status === "active") {
    const active = goal.stages.find((stage) => stage.position === goal.current_stage);
    const advance = create("button", goal.current_stage === goal.stages.length ? "验收并完成 Goal" : "验收并推进下一阶段");
    advance.type = "button";
    advance.disabled = !active?.can_accept;
    advance.addEventListener("click", () => runGoalAction(goal, "advance", actions));
    actions.append(advance);
    if (!active?.can_accept) actions.append(create("span", " 需完成本阶段任务与验收要求。", "muted"));
  }
  if (goal.can_manage && ["draft", "active"].includes(goal.status)) {
    const cancel = create("button", "停止 Goal");
    cancel.type = "button";
    cancel.addEventListener("click", () => runGoalAction(goal, "cancel", actions));
    actions.append(cancel);
  }
  main.replaceChildren(title, stages, actions);
  main.hidden = false;
}

async function runGoalAction(goal, action, controls) {
  if (goalBusy || !goalOwner) return;
  const ask = {
    start: "确认只派发第一阶段？",
    advance: "确认本阶段验收通过，并推进或完成 Goal？",
    cancel: "确认停止后续阶段？已经派发的任务将保留。",
  };
  if (!window.confirm(ask[action])) return;
  const revision = identity, selection = ++goalSelection, project = current.project;
  const buttons = Array.from(controls.querySelectorAll("button"), (button) => [button, button.disabled]);
  for (const [button] of buttons) button.disabled = true;
  goalBusy = true;
  try {
    const body = action === "advance" ? { position: goal.current_stage } : undefined;
    const item = await request(goalsPath(project) + "/" + encodeURIComponent(goal.id) + "/" + action, "POST", body);
    if (!item || revision !== identity || selection !== goalSelection) return;
    drawGoal(item);
    status.textContent = item.status === "completed" ? "Goal 已完成。"
      : action === "cancel" ? "Goal 已停止。"
      : "已派发第 " + item.current_stage + " 阶段。";
    await Promise.all([loadGoals(), listChiefPlans(), refreshTasks(revision, project),
      refreshDiscussion(revision, project, current.thread)]);
  } catch (error) {
    if (revision === identity && selection === goalSelection) status.textContent = error.message;
  } finally {
    if (current.project === project && selection === goalSelection) {
      goalBusy = false;
      for (const [button, disabled] of buttons) button.disabled = disabled;
    }
  }
}

function setupGoalPanel() {
  el("goal-panel").addEventListener("toggle", () => { if (el("goal-panel").open) loadGoals(); });
  el("goal-refresh").addEventListener("click", async () => {
    await loadGoals();
    if (chosenGoal) await viewGoal(chosenGoal);
  });
  el("goal-add-stage").addEventListener("click", () => {
    const rows = readGoalStages();
    if (rows.length < 4) drawGoalStageInputs([...rows, { require_artifacts: true }]);
  });
  el("goal-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!goalOwner || !current.project || goalBusy) return;
    const title = el("goal-title").value.trim();
    const stages = readGoalStages();
    if (!title || !stages.length || stages.some((stage) => !stage.plan_id || !stage.criteria)) {
      status.textContent = "请填写名称，并为每个阶段选择草稿、填写验收要求。";
      return;
    }
    if (new Set(stages.map((stage) => stage.plan_id)).size !== stages.length) {
      status.textContent = codes.goal_duplicate_plan;
      return;
    }
    const revision = identity, selection = ++goalSelection, project = current.project;
    const submit = event.currentTarget.querySelector('button[type="submit"]');
    submit.disabled = goalBusy = true;
    try {
      const item = await request(goalsPath(project), "POST", { title, stages });
      if (!item || revision !== identity || selection !== goalSelection) return;
      el("goal-form").reset();
      el("goal-stages-input").replaceChildren();
      drawGoal(item);
      status.textContent = "Goal 草稿已保存，尚未派单。";
      await Promise.all([loadGoals(), listChiefPlans()]);
    } catch (error) {
      if (revision === identity && selection === goalSelection) status.textContent = error.message;
    } finally {
      if (revision === identity && selection === goalSelection) {
        goalBusy = false;
        submit.disabled = false;
      }
    }
  });
}
