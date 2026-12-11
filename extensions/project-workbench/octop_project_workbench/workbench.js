const form = document.querySelector("form");
const nameInput = document.querySelector("#project-name");
const status = document.querySelector("#status");
const list = document.querySelector("ul");
const submit = form.querySelector("button");
const tokenStorage = localStorage.getItem("auth_token") ? localStorage : sessionStorage;

async function requestProjects(options = {}) {
  const token = tokenStorage.getItem("auth_token");
  if (!token) throw new Error("请先返回 Octop 登录。");
  const response = await fetch("./api/project-workbench/projects", {
    ...options,
    headers: { Authorization: `Bearer ${token}`, ...options.headers },
  });
  if (response.status === 401) throw new Error("登录已失效，请返回 Octop 重新登录。");
  if (!response.ok) throw new Error("项目请求失败，请稍后重试。");
  const renewed = response.headers.get("X-Octop-Access-Token");
  if (renewed) tokenStorage.setItem("auth_token", renewed);
  return response.json();
}

function renderProject(project) {
  const item = document.createElement("li");
  item.textContent = project.name;
  return item;
}

async function loadProjects() {
  try {
    const projects = await requestProjects();
    list.replaceChildren(...projects.map(renderProject));
    form.hidden = false;
    status.textContent = projects.length ? "" : "还没有项目。";
  } catch (error) {
    status.textContent = error.message;
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const name = nameInput.value.trim();
  if (!name) {
    status.textContent = "请输入项目名称。";
    return;
  }
  submit.disabled = true;
  try {
    const project = await requestProjects({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    list.append(renderProject(project));
    form.reset();
    status.textContent = "项目已创建。";
  } catch (error) {
    status.textContent = error.message;
  } finally {
    submit.disabled = false;
  }
});

loadProjects();
