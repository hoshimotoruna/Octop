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
};
const taskStatus = { queued: "待执行", running: "执行中", succeeded: "已完成", failed: "失败" };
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

function signedOut() {
  identity++;
  sessionEpoch++;
  projects = [];
  enabled = [];
  labels = new Map();
  for (const id of ["projects", "threads", "messages", "members", "enabled", "brief-display"]) {
    el(id).replaceChildren();
  }
  for (const form of document.forms) form.reset();
  el("layout").hidden = true;
  el("group").hidden = true;
  el("discussion").hidden = true;
  el("login-link").hidden = false;
}

async function request(url, method = "GET", data) {
  const storage = localStorage.getItem("auth_token") ? localStorage : sessionStorage;
  const token = storage.getItem("auth_token");
  if (!token) {
    signedOut();
    throw new Error("请先登录 Octop。");
  }
  const epoch = sessionEpoch;
  const response = await fetch(url, {
    method,
    cache: "no-store",
    headers: {
      Authorization: "Bearer " + token,
      ...(data === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: data === undefined ? undefined : JSON.stringify(data),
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
  const payload = await response.json();
  if (!response.ok) {
    if (Array.isArray(payload.detail)) throw new Error("请检查输入内容和长度。");
    throw new Error(codes[payload.detail] || "请求失败，请稍后再试。");
  }
  return payload;
}

const groupPath = (project) => prefix + "/" + encodeURIComponent(project);
const threadPath = (project, thread) => groupPath(project) + "/threads/" + encodeURIComponent(thread);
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
  el("enabled").textContent = "已启用专家：" + (enabled.map((id) => labels.get(id) || id).join("、") || "暂无");
  el("brief-display").textContent = group.brief || "暂无共享资料。";
  el("brief").value = group.brief;
  const owner = group.role === "owner";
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

async function open(project, thread, save = true) {
  const revision = ++identity;
  const previous = current;
  current = { project, thread };
  if (save && href(project, thread) !== location.pathname + location.search) {
    history.pushState(null, "", href(project, thread));
  }
  if (previous.project !== project) el("new-thread").reset();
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
    await refreshDiscussion(revision, project, thread);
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
  const result = await request(groupPath(project) + "/threads", "POST", data);
  if (revision !== identity) return;
  el("new-thread").reset();
  open(project, result.thread_id);
});
submit("reply-form", async (data, revision, { project, thread }) => {
  await request(threadPath(project, thread), "POST", data);
  if (revision !== identity) return;
  el("reply-form").reset();
  status.textContent = "";
  await refreshDiscussion(revision, project, thread);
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
    await refreshDiscussion(revision, current.project, current.thread);
  } catch (error) {
    if (revision === identity) status.textContent = error.message;
  } finally {
    polling = false;
  }
}, 2000);
start();
