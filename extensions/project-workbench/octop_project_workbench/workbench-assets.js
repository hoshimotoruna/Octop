"use strict";
let projectFiles = [];
let projectArtifacts = [];
let assetOwner = false;
let assetEpoch = 0;

function fieldsForDispatch(containerId) {
  const details = create("details");
  const summary = create("summary", "资料和交付格式（仅派单）");
  const label = create("label", "派单资料（最多 3 个版本）");
  const list = create("select");
  list.name = "version_ids";
  list.multiple = true;
  list.size = 3;
  label.append(list);
  const description = create("p", "可选文本或已验收成果，每个版本最多发送 3,500 字符。", "muted");
  const deliveryLabel = create("label", "成果格式");
  const delivery = create("select");
  delivery.name = "delivery_format";
  delivery.append(new Option("默认：Markdown", ""), new Option("CSV 表格", "csv"));
  deliveryLabel.append(delivery);
  const headersLabel = create("label", "CSV 表头（逗号分隔）");
  const headers = create("input");
  headers.name = "csv_headers";
  headers.maxLength = 1200;
  headersLabel.append(headers);
  headersLabel.hidden = true;
  delivery.addEventListener("change", () => {
    headersLabel.hidden = delivery.value !== "csv";
  });
  details.append(summary, label, description, deliveryLabel, headersLabel);
  el(containerId).append(details);
  delivery.form.addEventListener("reset", () => { headersLabel.hidden = true; });
}

function applyDispatchAssets(form, data) {
  const list = form.elements.version_ids;
  const selected = Array.from(list.selectedOptions, (option) => option.value);
  if (selected.length > 3) throw new Error(codes.invalid_attachments);
  const headers = form.elements.csv_headers.value.split(/[,，]/).map((h) => h.trim()).filter(Boolean);
  const delivery = form.elements.delivery_format.value;
  delete data.version_ids;
  delete data.csv_headers;
  delete data.delivery_format;
  if (selected.length) data.version_ids = selected;
  if (delivery === "csv") data.delivery = { format: delivery, headers };
}

function resetProjectAssets() {
  assetEpoch++;
  projectFiles = [];
  projectArtifacts = [];
  assetOwner = false;
  el("project-files").replaceChildren();
  el("project-artifacts").replaceChildren();
  el("file-upload").reset();
  el("files-panel").open = false;
  el("artifacts-panel").open = false;
  drawAssetSelectors();
}

function drawAssetSelectors() {
  for (const form of [el("new-thread"), el("reply-form")]) {
    const list = form.elements.version_ids;
    const selected = new Set(Array.from(list.selectedOptions, (option) => option.value));
    list.replaceChildren(
      ...projectFiles.flatMap((file) => file.versions
        .filter((version) => version.is_text)
        .map((version) => new Option(file.name + " · v" + version.version, version.id, false, selected.has(version.id)))),
      ...projectArtifacts.filter((artifact) => artifact.review_state === "accepted").map((artifact) =>
        new Option("已验收成果 · " + artifact.name, artifact.version_id, false, selected.has(artifact.version_id)))
    );
  }
  const selector = el("upload-revision");
  const previousFile = selector.value;
  selector.replaceChildren(new Option("作为新文件", ""), ...projectFiles.map((file) =>
    new Option(file.name + "（更新版本）", file.id, false, previousFile === file.id)));
}

async function fetchVersion(project, id) {
  const revision = identity;
  const result = await request(
    groupPath(project) + "/file-versions/" + encodeURIComponent(id) + "/download", "GET", undefined, true
  );
  if (!result || revision !== identity || current.project !== project) return;
  const url = URL.createObjectURL(result.blob);
  const anchor = create("a");
  anchor.href = url;
  anchor.download = result.filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}
function downloadButton(project, id, label) {
  const button = create("button", label);
  button.type = "button";
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      await fetchVersion(project, id);
    } catch (error) {
      if (current.project === project) status.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
  return button;
}

function drawFileList(project) {
  const items = projectFiles.map((file) => {
    const li = create("li", undefined, "message");
    li.append(create("strong", file.name));
    const list = create("ul");
    for (const version of file.versions) {
      const item = create("li");
      item.append(
        downloadButton(project, version.id, "下载 v" + version.version),
        create("span", " " + version.size + " 字节" + (version.is_text ? " · 可选为派单资料" : " · 仅下载"), "muted")
      );
      list.append(item);
    }
    li.append(list);
    return li;
  });
  el("project-files").replaceChildren(...(items.length ? items : [create("li", "还没有文件。")]));
}

function checkText(check) {
  if (check.code === "file_exists") return "文件存在：" + (check.passed ? "通过" : "未通过");
  if (check.reason === "invalid_csv") return "CSV 不可读、表头无效或行列不一致";
  if (check.missing?.length) return "缺少表头：" + check.missing.join("、");
  return "CSV 表头：" + (check.passed ? "通过" : "未通过");
}
const reviewLabels = { pending: "待验收", rejected: "已退回", accepted: "已验收" };

async function reviewAsset(project, artifact, accept, note, controls) {
  const revision = identity;
  for (const button of controls.querySelectorAll("button")) button.disabled = true;
  try {
    await request(groupPath(project) + "/artifacts/" + encodeURIComponent(artifact.id) + "/review",
      "POST", { accept, note });
    if (revision !== identity) return;
    await refreshProjectAssets(revision, project, assetOwner);
    if (revision === identity) status.textContent = accept ? "成果已验收。" : "成果已退回。";
  } catch (error) {
    if (revision === identity) status.textContent = error.message;
    for (const button of controls.querySelectorAll("button")) button.disabled = false;
    if (!artifact.checks.every((check) => check.passed)) controls.querySelector("button").disabled = true;
  }
}
function drawArtifacts(project) {
  const items = projectArtifacts.map((artifact) => {
    const li = create("li", undefined, "message");
    const label = create("strong", artifact.name + " · " + reviewLabels[artifact.review_state]);
    const origin = create("a", "原讨论串");
    origin.href = href(project, artifact.thread_id);
    const source = create("button", "第 " + artifact.attempt + " 次执行");
    source.type = "button";
    source.addEventListener("click", () => showTask(artifact.task_id));
    const checks = create("ul");
    for (const check of artifact.checks) checks.append(create("li", checkText(check)));
    li.append(label, create("br"), downloadButton(project, artifact.version_id, "下载成果"),
      source, origin, checks);
    if (artifact.review_note) li.append(create("p", artifact.review_note, "body"));
    if (artifact.review_state === "accepted") {
      const handoff = create("button", "用于新派单");
      handoff.type = "button";
      handoff.addEventListener("click", () => pickArtifact(artifact));
      li.append(handoff);
    }
    if (artifact.review_state === "pending" && assetOwner) {
      const controls = create("div", undefined, "task-actions");
      const label = create("label", "验收备注（可选）");
      const note = create("textarea");
      note.rows = 2;
      note.maxLength = 600;
      label.append(note);
      for (const [accept, text] of [[true, "确认通过"], [false, "退回成果"]]) {
        const button = create("button", text);
        button.type = "button";
        if (accept && !artifact.checks.every((check) => check.passed)) button.disabled = true;
        button.addEventListener("click", () => reviewAsset(project, artifact, accept, note.value.trim(), controls));
        controls.append(button);
      }
      li.append(label, controls);
    }
    return li;
  });
  el("project-artifacts").replaceChildren(...(items.length ? items : [create("li", "还没有归档成果。")]));
}

function pickArtifact(artifact) {
  const list = el("new-thread").elements.version_ids;
  const option = Array.from(list.options).find((item) => item.value === artifact.version_id);
  if (!option) return;
  if (!option.selected && list.selectedOptions.length >= 3) {
    status.textContent = codes.invalid_attachments;
    return;
  }
  option.selected = true;
  el("new-asset-options").querySelector("details").open = true;
  el("new-message").focus();
  status.textContent = "已选中成果。请指定接力智能体，再发送派单。";
}

function taskAssetSummary(task, project) {
  const panel = create("div");
  if (task.attachments?.length) {
    panel.append(create("p", "已指定的资料版本：", "muted"));
    for (const file of task.attachments) {
      const label = (file.kind === "output" ? "接力成果 · " : "") + file.name + " · v" + file.version;
      panel.append(downloadButton(project, file.version_id, label));
      if (file.source_thread_id) {
        const source = create("a", "来源讨论");
        source.href = href(project, file.source_thread_id);
        panel.append(source);
      }
    }
  }
  if (task.delivery?.format === "csv") {
    const headers = task.delivery.headers;
    panel.append(create("p", "预期交付：CSV" + (headers.length ? " · 表头：" + headers.join("、") : ""), "muted"));
  }
  return panel;
}
function artifactAction(project, task, run) {
  const archived = projectArtifacts.find((artifact) => artifact.run_id === run.id);
  const button = create("button", archived ? "查看归档成果" : "归档成果");
  button.type = "button";
  button.addEventListener("click", async () => {
    const revision = identity;
    button.disabled = true;
    try {
      const alreadyArchived = projectArtifacts.some((artifact) => artifact.run_id === run.id);
      if (!alreadyArchived) {
        await request(taskPath(project, task.id) + "/artifacts", "POST", { run_id: run.id });
        if (revision !== identity) return;
        await refreshProjectAssets(revision, project, assetOwner);
        if (revision !== identity) return;
        button.textContent = "查看归档成果";
        status.textContent = "成果已归档。";
      }
      el("artifacts-panel").open = true;
      el("artifacts-panel").scrollIntoView({ block: "nearest" });
    } catch (error) {
      if (revision === identity) status.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
  return button;
}

async function refreshProjectAssets(revision, project, owner) {
  const epoch = ++assetEpoch;
  const [files, artifacts] = await Promise.all([
    request(groupPath(project) + "/files"), request(groupPath(project) + "/artifacts"),
  ]);
  if (revision !== identity || epoch !== assetEpoch || !files || !artifacts) return;
  projectFiles = files;
  projectArtifacts = artifacts;
  assetOwner = owner;
  drawAssetSelectors();
  drawChiefSources();
  drawFileList(project);
  drawArtifacts(project);
}

function setupProjectAssets() {
  fieldsForDispatch("new-asset-options");
  fieldsForDispatch("reply-asset-options");
  el("file-upload").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const revision = identity;
    const project = current.project;
    if (!project) return;
    const selected = form.elements.file.files[0];
    const versionOf = form.elements.file_id.value;
    if (!selected?.size || selected.size > 2 * 1024 * 1024) {
      status.textContent = !selected?.size ? codes.empty_file : codes.file_too_large;
      return;
    }
    const payload = new FormData();
    payload.append("file", selected);
    const path = groupPath(project) + "/files" + (versionOf ? "/" + encodeURIComponent(versionOf) + "/versions" : "");
    const button = form.querySelector("button");
    button.disabled = true;
    try {
      await request(path, "POST", payload);
      if (revision !== identity) return;
      form.reset();
      await refreshProjectAssets(revision, project, assetOwner);
      if (revision === identity) status.textContent = versionOf ? "新版本已保存。" : "项目文件已保存。";
    } catch (error) {
      if (revision === identity) status.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
  el("refresh-assets").addEventListener("click", async () => {
    const revision = identity;
    if (!current.project) return;
    try {
      await refreshProjectAssets(revision, current.project, assetOwner);
      if (revision === identity) status.textContent = "文件和成果已刷新。";
    } catch (error) {
      if (revision === identity) status.textContent = error.message;
    }
  });
}
