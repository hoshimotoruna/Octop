"use strict";
let chosenExpertSession = null;

function resetExpertSessions() {
  chosenExpertSession = null;
  el("expert-sessions").open = false;
  el("session-list").replaceChildren();
  el("session-detail").replaceChildren();
  el("session-detail").hidden = true;
}

async function loadExpertSessions() {
  const revision = identity;
  const { project } = current;
  if (!project) return;
  try {
    const sessions = await request(groupPath(project) + "/sessions");
    if (!sessions || revision !== identity) return;
    const items = sessions.map((session) => {
      const item = create("li");
      const expert = labels.get(session.expert_id) || session.expert_id;
      const topic = session.topic.slice(0, 90);
      const label = expert + " · " + topic + " · " + session.task_count + " 项";
      const button = create("button", label, "task-list-button");
      button.type = "button";
      if (chosenExpertSession === session.id) button.setAttribute("aria-current", "true");
      button.addEventListener("click", () => showExpertSession(session.id));
      item.append(button);
      return item;
    });
    el("session-list").replaceChildren(...(items.length ? items : [create("li", "该项目还没有智能体会话。")]));
  } catch (error) {
    if (revision === identity) status.textContent = error.message;
  }
}

async function showExpertSession(id) {
  if (!id || !current.project) return;
  const revision = identity;
  const { project } = current;
  chosenExpertSession = id;
  el("expert-sessions").open = true;
  el("session-detail").hidden = true;
  try {
    const data = await request(groupPath(project) + "/sessions/" + encodeURIComponent(id));
    if (!data || revision !== identity || chosenExpertSession !== id) return;
    const expert = labels.get(data.expert_id) || data.expert_id;
    const title = create("h3", expert + " · 会话详情");
    const topic = create("p", data.topic, "body");
    const back = create("a", "查看本会话的原讨论串");
    back.href = href(project, data.thread_id);
    const resume = create("button", "在原讨论继续派单");
    resume.type = "button";
    resume.addEventListener("click", async () => {
      await open(project, data.thread_id);
      if (current.project === project && current.thread === data.thread_id && !el("discussion").hidden) {
        const reply = el("reply");
        reply.value = "@" + data.expert_id + " " + reply.value.replace(/^@[a-z0-9_-]+\s*/i, "");
        reply.focus();
      }
    });
    const list = create("ul");
    list.setAttribute("aria-label", "智能体会话任务");
    for (const entry of data.entries) {
      const row = create("li", undefined, "message");
      const link = create("button", "查看此任务");
      link.type = "button";
      link.addEventListener("click", () => showTask(entry.id));
      row.append(create("strong", taskStatus[entry.status]), create("p", entry.instruction, "body"));
      if (entry.result) row.append(create("p", entry.result.slice(0, 1800), "body"));
      row.append(link);
      list.append(row);
    }
    el("session-detail").replaceChildren(title, topic, back, resume, list);
    el("session-detail").hidden = false;
    el("session-detail").scrollIntoView({ block: "nearest" });
  } catch (error) {
    if (revision === identity && chosenExpertSession === id) status.textContent = error.message;
  }
}

function setupExpertSessions() {
  el("sessions-refresh").addEventListener("click", () => loadExpertSessions());
  el("expert-sessions").addEventListener("toggle", () => {
    if (el("expert-sessions").open) loadExpertSessions();
  });
}
