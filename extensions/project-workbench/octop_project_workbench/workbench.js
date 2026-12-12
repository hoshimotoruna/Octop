"use strict";
const el = (id) => document.getElementById(id);
const create = (tag, content, className) => {
  const node = document.createElement(tag);
  if (content !== undefined) node.textContent = content;
  if (className) node.className = className;
  return node;
};
const status = el("status");
const prefix = "./api/project-workbench/projects";
const codes = {
  not_found: "找不到这个项目或讨论，或你没有访问权限。",
  owner_required: "只有项目管理员能进行这项操作。",
  user_not_found: "没有找到该 Octop 用户，请核对完整用户名。",
  expert_not_found: "没有找到该 Octop 专家。",
  expert_not_enabled: "该专家尚未在当前项目启用。",
  instruction_required: "请在 @专家 后面写明要做的事。",
  request_conflict: "这条发送记录与原内容不一致，请核对后重新提交。",
  task_operator_required: "只有派单人或项目管理员可以操作这项任务。",
  task_state_conflict: "任务状态已变化，请查看最新执行记录。",
  invalid_filename: "文件名不合法。",
  empty_file: "不能上传空文件。",
  file_too_large: "单文件不能超过 2 MiB。",
  storage_limit: "项目文件或成果已达到存储上限。",
  invalid_attachments: "一次最多选三个不重复的文件版本。",
  attachment_not_text: "此版本可下载，但不能作为 UTF-8 文本资料派给专家。",
  artifact_not_accepted: "成果需要在本项目验收通过后，才能交给下一位专家。",
  chief_no_experts: "请先为这个项目启用至少一位专家。",
  chief_expert_not_enabled: "分工中有未启用或不可用的专家。",
  chief_source_not_selected: "任务资料必须来自本草稿已选定的版本列表，且不能重复。",
  chief_revision_conflict: "草稿已在其他页面更新。重新打开最新版并核对后再操作。",
  chief_already_dispatched: "这份计划已经派单，不能再改。",
  chief_model_unavailable: "Chief 暂时没有可用模型，可以手动创建草稿。",
  chief_model_timeout: "Chief 的模型响应超时，可以重试或手动创建草稿。",
  chief_quota: "当前账号的模型额度不足，可以手动创建草稿。",
  chief_invalid_suggestion: "模型没有返回合规分工，没有创建任务。可以重试或手动创建草稿。",
  goal_plan_reserved: "这份 Chief 草稿已锁定给一个 Goal，请在该 Goal 内推进。",
  goal_duplicate_plan: "同一个 Chief 草稿只能用于一个阶段。",
  goal_inactive: "这个 Goal 当前不能执行该操作。",
  goal_wrong_stage: "当前阶段已变化，请刷新 Goal 进度。",
  goal_tasks_incomplete: "阶段任务还没有全部成功，请查看任务状态。",
  goal_artifacts_unapproved: "每项任务都需要本次执行的已验收成果。",
  attachments_require_dispatch: "选资料或交付格式时，请在消息开头 @专家 派单。",
  run_not_archivable: "只有已完成的执行能归档。",
  already_reviewed: "成果已经复核，不能重复改判。",
  checks_failed: "自动检查未通过，不能确认通过。",
};
const taskStatus = {
  queued: "待执行", running: "执行中", succeeded: "已完成",
  failed: "失败", interrupted: "已中断", canceled: "已取消",
};
const taskErrors = {
  interrupted: "服务重启或任务中断，未自动重试。",
  expert_unavailable: "专家已不可用。",
  user_unavailable: "派单人已没有访问权限。",
  model_unavailable: "没有可用或已获授权的模型。",
  quota_exceeded: "派单人的模型额度已用完。",
  timeout: "模型响应超时。",
  empty_result: "模型没有返回有效文本。",
  execution_failed: "专家执行失败，请查看服务器日志。",
};

let projects = [];
let current = { project: null, thread: null };
let enabled = [];
let labels = new Map();
let loadedThread = "";
let loadedMessages = "";
let identity = 0;
let sessionEpoch = 0;
let polling = false;
let selectedTask = null;
let cursorStack = [null];
let nextCursor = null;
let taskPage = null;
let taskDetailSignature = "";
let actingOn = null;
const pendingSends = new Map();

function signedOut() {
  identity++;
  sessionEpoch++;
  projects = [];
  enabled = [];
  labels = new Map();
  pendingSends.clear();
  resetTasks();
  resetProjectAssets();
  resetExpertSessions();
  resetChiefPlanner();
  resetGoalPanel();
  for (const id of ["projects", "threads", "messages", "members", "enabled", "brief-display"]) {
    el(id).replaceChildren();
  }
  for (const form of document.forms) form.reset();
  el("layout").hidden = true;
  el("group").hidden = true;
  el("discussion").hidden = true;
  el("login-link").hidden = false;
}

async function request(url, method = "GET", data, asFile = false) {
  const storage = localStorage.getItem("auth_token") ? localStorage : sessionStorage;
  const token = storage.getItem("auth_token");
  if (!token) {
    signedOut();
    throw new Error("请先登录 Octop。");
  }
  const epoch = sessionEpoch;
  const isForm = data instanceof FormData;
  const response = await fetch(url, {
    method,
    cache: "no-store",
    headers: {
      Authorization: "Bearer " + token,
      ...(data === undefined || isForm ? {} : { "Content-Type": "application/json" }),
    },
    body: data === undefined || isForm ? data : JSON.stringify(data),
  });
  if (epoch !== sessionEpoch) return;
  if (response.status === 401) {
    signedOut();
    status.textContent = "登录已失效，请重新登录。";
    throw new Error(status.textContent);
  }
  const renewed = response.headers.get("X-Octop-Access-Token");
  if (renewed && storage.getItem("auth_token") === token) storage.setItem("auth_token", renewed);
  if (response.status === 204) return;
  if (response.ok && asFile) {
    const encoded = response.headers.get("Content-Disposition")?.match(/filename\*=UTF-8''([^;]+)/i);
    return { blob: await response.blob(), filename: encoded ? decodeURIComponent(encoded[1]) : "download" };
  }
  const payload = await response.json();
  if (!response.ok) {
    if (Array.isArray(payload.detail)) throw new Error("请检查输入内容和长度。");
    throw new Error(codes[payload.detail] || "请求失败，请稍后再试。");
  }
  return payload;
}

const groupPath = (project) => prefix + "/" + encodeURIComponent(project);
const threadPath = (project, thread) => groupPath(project) + "/threads/" + encodeURIComponent(thread);
const taskPath = (project, task) => groupPath(project) + "/tasks/" + encodeURIComponent(task);
function href(project, thread) {
  const params = new URLSearchParams();
  if (project) params.set("project", project);
  if (thread) params.set("thread", thread);
  return location.pathname + (params.size ? "?" + params : "");
}
function selected() {
  const params = new URLSearchParams(location.search);
  return { project: params.get("project"), thread: params.get("thread") };
}
function link(content, project, thread) {
  const element = create("a", content, "list-link");
  element.href = href(project, thread);
  if (current.project === project && (!thread || current.thread === thread)) {
    element.setAttribute("aria-current", "true");
  }
  element.addEventListener("click", (event) => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    open(project, thread);
  });
  const item = create("li");
  item.append(element);
  return item;
}
function drawProjects() {
  el("projects").replaceChildren(...projects.map((project) => link(project.name, project.id)));
}
function drawMentions() {
  for (const [target, input] of [["new-mentions", "new-message"], ["reply-mentions", "reply"]]) {
    el(target).replaceChildren(
      ...enabled.map((id) => {
        const button = create("button", "@" + (labels.get(id) || id));
        button.type = "button";
        button.title = "@" + id;
        button.addEventListener("click", () => {
          const field = el(input);
          field.value = "@" + id + " " + field.value.replace(/^@[a-z0-9_-]+\s*/i, "");
          field.focus();
        });
        return button;
      })
    );
  }
}
function drawGroup(group) {
  el("group-title").textContent = group.name;
  el("members").textContent =
    "成员：" + group.members.map((m) => m.username + (m.role === "owner" ? "（管理员）" : "")).join("、");
  enabled = group.expert_ids;
  for (const id of labels.keys()) {
    if (id.startsWith("project-agent-")) labels.delete(id);
  }
  for (const item of group.project_agents || []) labels.set(item.id, item.name);
  el("enabled").textContent = "已启用专家：" + (enabled.map((id) => labels.get(id) || id).join("、") || "暂无");
  el("brief-display").textContent = group.brief || "暂无共享资料。";
  el("brief").value = group.brief;
  const owner = group.role === "owner";
  setChiefOwner(owner);
  setGoalOwner(owner);
  el("manage").hidden = !owner;
  el("brief-form").hidden = !owner;
  const options = [...labels.entries()].filter(([id]) => !enabled.includes(id));
  el("catalog").replaceChildren(
    new Option(options.length ? "请选择专家" : "没有其他可用专家", ""),
    ...options.map(([id, label]) => new Option(label + "（" + id + "）", id))
  );
  drawMentions();
}
function drawMessage(message) {
  const item = create("li", undefined, "message");
  const author = create("strong", message.author + " ");
  const when = create("time", new Date(message.created_at * 1000).toLocaleString());
  when.dateTime = new Date(message.created_at * 1000).toISOString();
  item.append(author, when, create("p", message.body, "body"));
  if (message.task_id) {
    const card = create("div", undefined, "task");
    card.append(create("strong", (labels.get(message.expert_id) || message.expert_id) + " · " + taskStatus[message.status]));
    const openTask = create("button", "第 " + (message.attempt || 1) + " 次 · 查看任务");
    openTask.type = "button";
    openTask.addEventListener("click", () => showTask(message.task_id));
    card.append(document.createElement("br"), openTask);
    if (message.result) card.append(create("div", message.result, "body"));
    if (message.error) card.append(create("div", taskErrors[message.error] || "执行失败。"));
    item.append(card);
  }
  return item;
}

async function refreshDiscussion(revision, project, thread) {
  const [roots, messages] = await Promise.all([
    request(groupPath(project) + "/threads"),
    thread ? request(threadPath(project, thread)) : Promise.resolve([]),
  ]);
  if (revision !== identity) return;
  // Avoid replacing elements that have focus while polling.
  const rootStr = JSON.stringify(roots);
  if (loadedThread !== rootStr) {
    loadedThread = rootStr;
    el("threads").replaceChildren(...roots.map((m) => link(
      m.body.slice(0, 90) + " · " + m.author, project, m.id
    )));
  }
  if (thread) {
    const content = JSON.stringify(messages);
    if (loadedMessages !== content) {
      loadedMessages = content;
      el("messages").replaceChildren(...messages.map(drawMessage));
    }
    el("discussion").hidden = false;
  }
}

function resetTasks() {
  selectedTask = null;
  cursorStack = [null];
  nextCursor = null;
  taskPage = null;
  taskDetailSignature = "";
  el("tasks").replaceChildren();
  el("task-content").replaceChildren();
  el("task-detail").hidden = true;
  el("tasks-newer").hidden = el("tasks-older").hidden = el("tasks-empty").hidden = true;
}
function formatDate(value) {
  return value === null ? "—" : new Date(value * 1000).toLocaleString();
}
function drawTasks() {
  if (!taskPage) return;
  el("tasks").replaceChildren(...taskPage.items.map((task) => {
    const item = create("li");
    const label = labels.get(task.expert_id) || task.expert_id;
    const button = create(
      "button",
      label + " · " + taskStatus[task.status] + " · " + task.instruction.slice(0, 100),
      "task-list-button"
    );
    button.type = "button";
    if (selectedTask === task.id) button.setAttribute("aria-current", "true");
    button.addEventListener("click", () => showTask(task.id));
    item.append(button);
    return item;
  }));
  el("tasks-empty").hidden = taskPage.items.length > 0;
  el("tasks-newer").hidden = cursorStack.length < 2;
  el("tasks-older").hidden = !nextCursor;
}
function drawTaskDetail(task, project) {
  const summary = create("p", (labels.get(task.expert_id) || task.expert_id) + " · " + taskStatus[task.status]);
  const owner = create("p", "派单人：" + task.author, "muted");
  const title = create("p", task.instruction, "body");
  const original = create("a", "回到原讨论串");
  original.href = href(project, task.thread_id);
  const sessionLink = create("button", "查看专家会话");
  sessionLink.type = "button";
  sessionLink.addEventListener("click", () => showExpertSession(task.session_id));
  const controls = create("div", undefined, "task-actions");
  if (task.can_operate && ["failed", "interrupted", "queued"].includes(task.status)) {
    const retry = task.status !== "queued";
    const button = create("button", retry ? "重试此任务" : "取消排队");
    button.type = "button";
    button.disabled = actingOn === task.id;
    button.addEventListener("click", () => changeTask(project, task, retry, button));
    controls.append(button);
  }
  const runs = create("ol");
  runs.setAttribute("aria-label", "执行记录");
  for (const run of task.runs) {
    const item = create("li", undefined, "message");
    item.append(
      create("strong", "第 " + run.attempt + " 次 · " + taskStatus[run.status]),
      create("p", "发起：" + run.actor + " · 提交 " + formatDate(run.queued_at) +
        " · 开始 " + formatDate(run.started_at) + " · 结束 " + formatDate(run.finished_at), "muted")
    );
    if (run.error) item.append(create("p", taskErrors[run.error] || "执行失败。"));
    if (run.result) item.append(create("p", run.result, "body"));
    if (run.status === "succeeded") item.append(artifactAction(project, task, run));
    runs.append(item);
  }
  el("task-content").replaceChildren(summary, owner, title, original, sessionLink, taskAssetSummary(task, project), controls, runs);
  el("task-detail").hidden = false;
}
async function refreshTaskDetail(revision, project, id) {
  const data = await request(taskPath(project, id));
  if (revision !== identity || selectedTask !== id || !data) return;
  const signature = JSON.stringify(data);
  if (signature !== taskDetailSignature) {
    taskDetailSignature = signature;
    drawTaskDetail(data, project);
  }
}
async function showTask(id) {
  const revision = identity;
  const project = current.project;
  selectedTask = id;
  taskDetailSignature = "";
  el("task-detail").hidden = true;
  drawTasks();
  try {
    await refreshTaskDetail(revision, project, id);
    if (revision === identity && selectedTask === id) {
      el("task-detail").scrollIntoView({ block: "nearest" });
    }
  } catch (error) {
    if (revision === identity && selectedTask === id) status.textContent = error.message;
  }
}
async function refreshTasks(revision, project) {
  const before = cursorStack.at(-1);
  const page = await request(groupPath(project) + "/tasks" + (before ? "?before=" + encodeURIComponent(before) : ""));
  if (revision !== identity || before !== cursorStack.at(-1) || !page) return;
  nextCursor = page.next_before;
  if (JSON.stringify(page) !== JSON.stringify(taskPage)) {
    taskPage = page;
    drawTasks();
  }
  if (selectedTask) await refreshTaskDetail(revision, project, selectedTask);
}
async function pageTasks(older) {
  if (older && nextCursor) cursorStack.push(nextCursor);
  else if (!older && cursorStack.length > 1) cursorStack.pop();
  else return;
  const revision = identity;
  try {
    await refreshTasks(revision, current.project);
  } catch (error) {
    if (revision === identity) status.textContent = error.message;
  }
}
el("tasks-newer").addEventListener("click", () => pageTasks(false));
el("tasks-older").addEventListener("click", () => pageTasks(true));

async function changeTask(project, task, retry, button) {
  if (actingOn) return;
  actingOn = task.id;
  button.disabled = true;
  const revision = identity;
  try {
    await request(taskPath(project, task.id) + (retry ? "/retry" : "/cancel"), "POST", { run_id: task.run_id });
    if (revision === identity) status.textContent = retry ? "已提交重试。" : "已取消排队。";
  } catch (error) {
    if (revision === identity) status.textContent = error.message;
  } finally {
    actingOn = null;
    button.disabled = false;
    if (revision === identity) {
      try {
        await Promise.all([
          refreshTasks(revision, project),
          refreshDiscussion(revision, project, current.thread),
        ]);
      } catch (error) {
        if (revision === identity) status.textContent = error.message;
      }
    }
  }
}

async function postOnce(slot, path, data) {
  const signature = JSON.stringify([path, data]);
  let pending = pendingSends.get(slot);
  if (pending?.signature !== signature) {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const requestId = Array.from(bytes, (n) => n.toString(16).padStart(2, "0")).join("");
    pending = { signature, requestId };
    pendingSends.set(slot, pending);
  }
  // If delivery is uncertain, a user retry uses the same ID for the unchanged form.
  const result = await request(path, "POST", { ...data, request_id: pending.requestId });
  if (result && pendingSends.get(slot) === pending) pendingSends.delete(slot);
  return result;
}

async function open(project, thread, save = true) {
  const revision = ++identity;
  const previous = current;
  current = { project, thread };
  if (save && href(project, thread) !== location.pathname + location.search) {
    history.pushState(null, "", href(project, thread));
  }
  if (previous.project !== project) {
    el("new-thread").reset();
    resetTasks();
    resetProjectAssets();
    resetExpertSessions();
    resetChiefPlanner();
    resetGoalPanel();
  }
  if (previous.project !== project || previous.thread !== thread) el("reply-form").reset();
  el("group").hidden = true;
  el("discussion").hidden = true;
  loadedThread = loadedMessages = "";
  drawProjects();
  status.textContent = project ? "正在打开项目…" : "请选择或创建项目。";
  if (!project) return;
  try {
    const group = await request(groupPath(project));
    if (revision !== identity || !group) return;
    drawGroup(group);
    el("group").hidden = false;
    status.textContent = "";
    await Promise.all([
      refreshDiscussion(revision, project, thread),
      refreshTasks(revision, project),
      refreshProjectAssets(revision, project, group.role === "owner"),
    ]);
  } catch (error) {
    if (revision === identity) status.textContent = error.message;
  }
}

async function start() {
  const revision = ++identity;
  try {
    const initial = await request(prefix);
    if (revision !== identity) return;
    projects = initial;
    el("layout").hidden = false;
    el("login-link").hidden = true;
    const { project, thread } = selected();
    // A stale bookmark still gets checked by the API, never by trusting an ID in the URL.
    const expertList = await request("./api/experts");
    if (revision !== identity) return;
    labels = new Map((expertList || []).map((e) => [e.id, e.label.zh || e.label.en || e.id]));
    await open(project, thread, false);
  } catch (error) {
    status.textContent = error.message;
  }
}
function submit(id, run) {
  const form = el(id);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = form.querySelector("button[type=submit]");
    const revision = identity;
    button.disabled = true;
    try {
      const data = Object.fromEntries(new FormData(form));
      if ("body" in data) data.body = data.body.trim();
      if (id === "new-thread" || id === "reply-form") applyDispatchAssets(form, data);
      await run(data, revision, { ...current });
    } catch (error) {
      if (revision === identity) status.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
}
submit("create-project", async (data, revision) => {
  const project = await request(prefix, "POST", data);
  if (revision !== identity) return;
  el("create-project").reset();
  const refreshed = await request(prefix);
  if (revision !== identity) return;
  projects = refreshed;
  open(project.id, null);
});
for (const [form, suffix] of [["members-form", "members"], ["brief-form", "brief"], ["experts-form", "experts"]]) {
  submit(form, async (data, revision, { project }) => {
    await request(groupPath(project) + "/" + suffix, "PUT", data);
    if (revision !== identity) return;
    if (suffix === "members") el(form).reset();
    const group = await request(groupPath(project));
    if (revision !== identity) return;
    drawGroup(group);
    status.textContent = suffix === "members" ? "成员已添加。" : suffix === "experts" ? "专家已启用。" : "资料已保存。";
  });
}
submit("new-thread", async (data, revision, { project }) => {
  const result = await postOnce("new-thread", groupPath(project) + "/threads", data);
  if (revision !== identity) return;
  el("new-thread").reset();
  open(project, result.thread_id);
});
submit("reply-form", async (data, revision, { project, thread }) => {
  await postOnce("reply-form", threadPath(project, thread), data);
  if (revision !== identity) return;
  el("reply-form").reset();
  status.textContent = "";
  await Promise.all([
    refreshDiscussion(revision, project, thread),
    refreshTasks(revision, project),
  ]);
});
addEventListener("popstate", () => {
  const { project, thread } = selected();
  if (!el("layout").hidden) open(project, thread, false);
});
addEventListener("storage", (event) => {
  if (event.key === null || event.key === "auth_token") {
    signedOut();
    start();
  }
});
setInterval(async () => {
  if (document.hidden || el("group").hidden || polling) return;
  const revision = identity;
  polling = true;
  try {
    await Promise.all([
      refreshDiscussion(revision, current.project, current.thread),
      refreshTasks(revision, current.project),
    ]);
  } catch (error) {
    if (revision === identity) status.textContent = error.message;
  } finally {
    polling = false;
  }
}, 2000);
setupProjectAssets();
setupExpertSessions();
setupChiefPlanner();
setupGoalPanel();
start();
