import {
  Alert,
  Button,
  Card,
  Checkbox,
  Empty,
  Form,
  Input,
  Modal,
  Segmented,
  Select,
  Space,
  Spin,
  Tabs,
  Tag,
  Typography,
} from "antd";
import { MessageSquarePlus, Plus, Users } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Link, useSearchParams } from "react-router-dom";
import { request } from "../../api/request";
import { ApiResponseError } from "../../api/responseError";
import { publicUrl } from "../../utils/publicUrl";
import styles from "./ProjectGroups.module.css";
import ProjectAssets from "./ProjectAssets";
import ProjectTasks from "./ProjectTasks";
import ProjectSessions from "./ProjectSessions";
import ProjectPlans from "./ProjectPlans";
import ProjectGoals from "./ProjectGoals";
import {
  PeopleDialog,
  ProjectInvitations,
  contactError,
  friendOptions,
  friendsPath,
  maxFriendBatch,
  type Friend,
} from "./ProjectPeople";

const base = "/project-workbench/projects";
const maxRosterBatch = 32;
type Localize = (zh: string, en: string) => string;
type Project = { id: string; name: string; role: "owner" | "member" };
type Group = Project & {
  members: { username: string; role: Project["role"] }[];
  expert_ids: string[];
  project_agents?: { id: string; name: string }[];
};
type Expert = { id: string; label: { zh?: string; en?: string } };
type PresetCard = {
  id: string;
  label: Record<"zh" | "en", string>;
  description: Record<"zh" | "en", string>;
};
type TeamPreset = PresetCard & { roles: PresetCard[] };
const viewParams = {
  tasks: "task",
  assets: "artifact",
  sessions: "session",
  plans: "plan",
  goals: "goal",
} as const;
type ProjectView = "discussion" | keyof typeof viewParams;
type ReplyDraft = {
  key: string;
  threadId: string;
  expertId?: string;
  source?: { id: string; label: string };
};
type FileEntry = {
  name: string;
  versions: { id: string; version: number; is_text: boolean }[];
};
type ArtifactEntry = { name: string; version_id: string; review_state: string };
type Message = {
  id: string;
  author: string;
  body: string;
  created_at: number;
  expert_id?: string | null;
  task_id?: string | null;
  status?: string | null;
  result?: string | null;
};
type Read<T> = { data?: T; error?: unknown };

const projectPath = (project: string) =>
  base + "/" + encodeURIComponent(project);
const chatPath = (project: string, thread?: string | null) =>
  projectPath(project) +
  "/threads" +
  (thread ? "/" + encodeURIComponent(thread) : "");

function write<T>(
  path: string,
  method: "POST" | "PUT",
  body: object,
  signal: AbortSignal,
) {
  return request<T>(path, { method, body: JSON.stringify(body), signal });
}

// A component using this hook is keyed by its project or discussion. Abort old
// reads and do not retain a project payload after a failed authorization check.
function useRead<T>(
  path: string | null,
  version = 0,
  pollSeconds = 0,
): Read<T> {
  const [value, setValue] = useState<Read<T>>({});
  useEffect(() => {
    if (!path) return;
    const ctrl = new AbortController();
    let busy = false;
    const load = async () => {
      if (busy || ctrl.signal.aborted) return;
      busy = true;
      try {
        const data = await request<T>(path, { signal: ctrl.signal });
        if (!ctrl.signal.aborted) setValue({ data });
      } catch (error) {
        if (!ctrl.signal.aborted) setValue({ error });
      } finally {
        busy = false;
      }
    };
    void load();
    const timer = pollSeconds
      ? window.setInterval(() => {
          if (!document.hidden) void load();
        }, pollSeconds * 1000)
      : undefined;
    return () => {
      ctrl.abort();
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [path, version, pollSeconds]);
  return value;
}

function useAction() {
  const current = useRef<AbortController | null>(null);
  useEffect(() => {
    const ctrl = new AbortController();
    current.current = ctrl;
    return () => {
      ctrl.abort();
    };
  }, []);
  return current;
}

function errorMessage(error: unknown, local: Localize, fallback?: string) {
  if (error instanceof ApiResponseError) {
    if (error.message === "user_not_found")
      return local(
        "找不到这个 Octop 用户，或账号已停用。",
        "This Octop user is missing or disabled.",
      );
    if (
      error.message === "preset_not_found" ||
      error.message === "preset_roles_invalid"
    )
      return local(
        "预设团队或所选角色已变更，请刷新后重新选择。",
        "The preset or selected roles changed. Refresh and choose them again.",
      );
    if (error.message === "expert_not_found")
      return local(
        "选择的智能体中有不再可用的，请刷新后重选。",
        "At least one selected agent is no longer in the catalog. Refresh and try again.",
      );
    if (error.message === "agent_name_conflict")
      return local(
        "这个群里已有同名智能体，请换一个名称。",
        "This group already has an agent with that name. Use a different name.",
      );
    if (
      ["contact_not_found", "contact_self", "invitation_conflict"].includes(
        error.message,
      )
    )
      return contactError(error, local);
    if (error.message === "expert_not_enabled")
      return local(
        "请先在本群启用该智能体。",
        "Add this agent to the group first.",
      );
    if (error.message === "instruction_required")
      return local(
        "请在智能体名称后写下任务。",
        "Add a task after the agent's name.",
      );
    if (error.status === 403 || error.status === 404)
      return (
        fallback ??
        local(
          "群聊或讨论不存在，或你没有访问权限。",
          "This group or discussion could not be found, or you don't have access.",
        )
      );
    if (error.status === 409)
      return local(
        "请求与上一条发送记录不一致。请刷新后再试。",
        "This request conflicts with an earlier send. Refresh and try again.",
      );
    if (error.status === 422)
      return local("请检查输入内容后再试。", "Check your input and try again.");
  }
  return (
    fallback ??
    local("暂时无法完成，请重试。", "This couldn't be completed. Try again.")
  );
}

function errorAlert(
  error: unknown,
  local: Localize,
  retry: () => void,
  fallback?: string,
) {
  return (
    <Alert
      type="error"
      showIcon
      message={errorMessage(error, local, fallback)}
      action={
        <Button size="small" onClick={retry}>
          {local("重试", "Retry")}
        </Button>
      }
    />
  );
}

function makeRequestId() {
  // getRandomValues also works on HTTP deployments without randomUUID.
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
}

function expertName(expert: Expert, locale: "zh" | "en") {
  return (
    expert.label[locale] ||
    expert.label[locale === "zh" ? "en" : "zh"] ||
    expert.id
  );
}

function taskStatus(status: string, local: Localize) {
  const values: Record<string, [string, string, string]> = {
    queued: ["排队中", "Queued", "default"],
    running: ["执行中", "Running", "processing"],
    succeeded: ["已完成", "Done", "success"],
    failed: ["失败", "Failed", "error"],
    interrupted: ["已中断", "Interrupted", "warning"],
    canceled: ["已取消", "Canceled", "default"],
  };
  const [zh, en, color] = values[status] ?? ["未知状态", "Unknown", "default"];
  return <Tag color={color}>{local(zh, en)}</Tag>;
}

function Conversation({
  project,
  thread,
  enabled,
  experts,
  locale,
  local,
  onSent,
  openTask,
  draft,
}: {
  project: string;
  thread: string | null;
  enabled: string[];
  experts: Expert[];
  locale: "zh" | "en";
  local: Localize;
  onSent: (id: string) => void;
  openTask: (id: string) => void;
  draft?: ReplyDraft;
}) {
  const [text, setText] = useState(
    draft?.expertId ? "@" + draft.expertId + " " : "",
  );
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<unknown>();
  const [version, setVersion] = useState(0);
  const [versionIds, setVersionIds] = useState<string[]>(
    draft?.source ? [draft.source.id] : [],
  );
  const [format, setFormat] = useState<"md" | "csv">("md");
  const [headers, setHeaders] = useState("");
  const read = useRead<Message[]>(
    thread ? chatPath(project, thread) : null,
    version,
    4,
  );
  const action = useAction();
  const pending = useRef(false);
  const attempt = useRef<{ key: string; id: string } | null>(null);
  const mention = /^\s*@([A-Za-z0-9._-]+)\s/.exec(text);
  const dispatch = mention !== null && enabled.includes(mention[1]);
  const withoutInstruction = !!(
    dispatch && !text.slice(mention[0].length).trim()
  );
  const source = draft?.source;
  const pinned = source && versionIds.includes(source.id) ? source : undefined;
  const missingExpert = versionIds.length > 0 && !dispatch;
  const files = useRead<FileEntry[]>(
    dispatch ? projectPath(project) + "/files" : null,
  );
  const artifacts = useRead<ArtifactEntry[]>(
    dispatch ? projectPath(project) + "/artifacts" : null,
  );
  const sourceOptions = [
    ...(files.data ?? []).flatMap((file) =>
      file.versions
        .filter((entry) => entry.is_text)
        .map((entry) => ({
          value: entry.id,
          label: `${file.name} · v${entry.version}`,
        })),
    ),
    ...(artifacts.data ?? [])
      .filter((artifact) => artifact.review_state === "accepted")
      .map((artifact) => ({
        value: artifact.version_id,
        label: artifact.name,
      })),
  ];
  // Keep the selected artifact visible even while its authorized list is loading.
  // The server always verifies the referenced version is still usable in this project.
  if (pinned && !sourceOptions.some((option) => option.value === pinned.id))
    sourceOptions.unshift({ value: pinned.id, label: pinned.label });
  const csvHeaders = headers
    .split(/[,，\n]/)
    .map((header) => header.trim())
    .filter(Boolean);
  const invalidHeaders =
    dispatch &&
    format === "csv" &&
    (csvHeaders.length > 24 ||
      csvHeaders.some((header) => header.length > 80) ||
      new Set(csvHeaders).size !== csvHeaders.length);
  const labels = Object.fromEntries(
    experts.map((expert) => [expert.id, expertName(expert, locale)]),
  );
  const time = new Intl.DateTimeFormat(locale === "zh" ? "zh-CN" : "en", {
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

  const send = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const signal = action.current?.signal;
    const body = text.trim();
    if (
      !signal ||
      signal.aborted ||
      !body ||
      pending.current ||
      read.error ||
      missingExpert ||
      withoutInstruction ||
      invalidHeaders
    )
      return;
    const dispatchOptions = dispatch
      ? {
          ...(versionIds.length ? { version_ids: versionIds } : {}),
          ...(format === "csv"
            ? { delivery: { format, headers: csvHeaders } }
            : {}),
        }
      : {};
    const key = JSON.stringify([body, dispatchOptions]);
    if (attempt.current?.key !== key)
      attempt.current = { key, id: makeRequestId() };
    pending.current = true;
    setSending(true);
    setError(undefined);
    try {
      const sent = await write<{ thread_id: string }>(
        chatPath(project, thread),
        "POST",
        {
          body,
          request_id: attempt.current.id,
          ...dispatchOptions,
        },
        signal,
      );
      if (signal.aborted) return;
      attempt.current = null;
      setText("");
      setVersionIds([]);
      setFormat("md");
      setHeaders("");
      setVersion((value) => value + 1);
      onSent(sent.thread_id);
    } catch (failure) {
      if (!signal.aborted) setError(failure);
    } finally {
      pending.current = false;
      if (!signal.aborted) setSending(false);
    }
  };

  const insertMention = (id: string) => {
    setText(
      (previous) =>
        "@" +
        id +
        " " +
        previous.replace(/^\s*@[A-Za-z0-9._-]+(?=\s|$)\s*/, ""),
    );
  };

  return (
    <section
      aria-label={local("讨论内容", "Discussion")}
      className={styles.conversation}
    >
      <Typography.Title level={5}>
        {thread
          ? local("当前讨论", "Discussion")
          : local("新建讨论", "New discussion")}
      </Typography.Title>
      {thread && !read.data && !read.error && <Spin />}
      {Boolean(read.error) &&
        errorAlert(read.error, local, () => setVersion((value) => value + 1))}
      {!thread && (
        <Typography.Paragraph type="secondary">
          {local(
            "第一条消息会开启一条新讨论。",
            "The first message starts a new discussion.",
          )}
        </Typography.Paragraph>
      )}
      {read.data && (
        <div
          className={styles.messages}
          role="log"
          aria-label={local("消息记录", "Message history")}
          aria-live="off"
        >
          {read.data.map((message) => (
            <article className={styles.message} key={message.id}>
              <div className={styles.messageMeta}>
                <Typography.Text strong>{message.author}</Typography.Text>
                <Typography.Text type="secondary">
                  {time.format(new Date(message.created_at * 1000))}
                </Typography.Text>
              </div>
              <div className={styles.messageText}>{message.body}</div>
              {message.expert_id && message.status && (
                <aside className={styles.outcome}>
                  <Space size={4} wrap>
                    <Typography.Text strong>
                      {labels[message.expert_id] ?? message.expert_id}
                    </Typography.Text>
                    {taskStatus(message.status, local)}
                    {message.task_id && (
                      <Button
                        type="link"
                        size="small"
                        onClick={() => {
                          if (message.task_id) openTask(message.task_id);
                        }}
                      >
                        {local("查看任务", "View task")}
                      </Button>
                    )}
                  </Space>
                  {message.result && (
                    <div className={styles.messageText}>{message.result}</div>
                  )}
                  {message.status === "failed" && (
                    <Typography.Text type="secondary">
                      {local(
                        "派单未成功，可打开任务查看执行记录。",
                        "Dispatch failed. Open the task to view its runs.",
                      )}
                    </Typography.Text>
                  )}
                </aside>
              )}
            </article>
          ))}
        </div>
      )}
      {(!thread || read.data) && (
        <form
          onSubmit={(event) => void send(event)}
          className={styles.composer}
        >
          {(pinned || missingExpert) && (
            <Alert
              type="info"
              showIcon
              message={
                pinned
                  ? local(
                      "已带入成果：" + pinned.label,
                      "Artifact attached: " + pinned.label,
                    )
                  : local("已选派单资料", "Task sources selected")
              }
              description={
                missingExpert
                  ? local(
                      "先选一位已启用智能体再发送，或移除已选资料。",
                      "Select an enabled agent before sending, or remove the sources.",
                    )
                  : local(
                      "这是可编辑草稿，不会自动发送。",
                      "This draft is editable and is not sent automatically.",
                    )
              }
              action={
                missingExpert && (
                  <Button size="small" onClick={() => setVersionIds([])}>
                    {local("移除已选资料", "Remove selected sources")}
                  </Button>
                )
              }
            />
          )}
          <Input.TextArea
            aria-label={local("消息", "Message")}
            value={text}
            onChange={(event) => setText(event.target.value)}
            disabled={sending}
            rows={3}
            maxLength={4000}
            placeholder={local(
              "写消息，或 @智能体派单",
              "Write a message or @ an agent",
            )}
          />
          {dispatch && (
            <div className={styles.dispatchOptions}>
              <Select
                mode="multiple"
                maxCount={3}
                showSearch
                optionFilterProp="label"
                aria-label={local("派单资料版本", "Task source versions")}
                placeholder={local(
                  "可选：选择资料版本或已验收成果",
                  "Optional: select file versions or accepted artifacts",
                )}
                options={sourceOptions}
                value={versionIds}
                onChange={setVersionIds}
                loading={
                  (!files.data && !files.error) ||
                  (!artifacts.data && !artifacts.error)
                }
                disabled={sending}
              />
              <Select<"md" | "csv">
                aria-label={local("交付格式", "Delivery format")}
                value={format}
                onChange={setFormat}
                disabled={sending}
                options={[
                  { value: "md", label: "Markdown" },
                  { value: "csv", label: "CSV" },
                ]}
              />
              {format === "csv" && (
                <Input
                  aria-label={local("CSV 必需表头", "Required CSV columns")}
                  placeholder={local(
                    "可选：以逗号分隔 CSV 表头",
                    "Optional: comma-separated CSV columns",
                  )}
                  value={headers}
                  onChange={(event) => setHeaders(event.target.value)}
                  disabled={sending}
                  maxLength={2000}
                  status={invalidHeaders ? "error" : undefined}
                />
              )}
              {invalidHeaders && (
                <Typography.Text type="danger">
                  {local(
                    "表头不能重复，最多 24 列，每列最多 80 字。",
                    "Headers must be unique: at most 24 columns of 80 characters each.",
                  )}
                </Typography.Text>
              )}
              {(files.error !== undefined || artifacts.error !== undefined) && (
                <Typography.Text type="secondary">
                  {local(
                    "有些资料暂不可加载。可先发送无附件的任务。",
                    "Some sources could not be loaded. You can still send a task without attachments.",
                  )}
                </Typography.Text>
              )}
            </div>
          )}
          <div className={styles.composerActions}>
            {enabled.length > 0 && (
              <Select<string | null>
                aria-label={local("@智能体", "@ an agent")}
                placeholder={local("@智能体", "@ an agent")}
                options={enabled.map((id) => ({
                  value: id,
                  label: labels[id] ?? id,
                }))}
                value={null}
                disabled={sending}
                onSelect={(id) => {
                  if (id !== null) insertMention(id);
                }}
                className={styles.expertSelect}
              />
            )}
            <Button
              aria-label={local("发送", "Send")}
              htmlType="submit"
              type="primary"
              disabled={
                !text.trim() ||
                invalidHeaders ||
                missingExpert ||
                withoutInstruction
              }
              loading={sending}
            >
              {local("发送", "Send")}
            </Button>
          </div>
          {Boolean(error) && (
            <Alert type="error" showIcon message={errorMessage(error, local)} />
          )}
        </form>
      )}
    </section>
  );
}

function GroupSettings({
  group,
  experts,
  locale,
  local,
  reload,
  peopleVersion,
}: {
  group: Group;
  experts: Expert[];
  locale: "zh" | "en";
  local: Localize;
  reload: () => void;
  peopleVersion: number;
}) {
  const [selectedExperts, setSelectedExperts] = useState<string[]>([]);
  const [creatingAgent, setCreatingAgent] = useState(false);
  const [agentName, setAgentName] = useState("");
  const [agentInstructions, setAgentInstructions] = useState("");
  const [error, setError] = useState<unknown>();
  const [working, setWorking] = useState<"experts" | "createAgent">();
  const pending = useRef(false);
  const action = useAction();
  const names = Object.fromEntries(
    experts.map((item) => [item.id, expertName(item, locale)]),
  );
  const update = async (section: "experts" | "createAgent", data: object) => {
    const signal = action.current?.signal;
    if (!signal || signal.aborted || pending.current) return;
    pending.current = true;
    setWorking(section);
    setError(undefined);
    try {
      const endpoint = {
        experts: "/experts/batch",
        createAgent: "/agents",
      }[section];
      await write(
        projectPath(group.id) + endpoint,
        section === "createAgent" ? "POST" : "PUT",
        data,
        signal,
      );
      if (signal.aborted) return;
      if (section === "experts") setSelectedExperts([]);
      if (section === "createAgent") setCreatingAgent(false);
      reload();
    } catch (failure) {
      if (!signal.aborted) setError(failure);
    } finally {
      pending.current = false;
      if (!signal.aborted) setWorking(undefined);
    }
  };
  return (
    <Card
      size="small"
      title={local("成员与智能体", "Members and agents")}
      className={styles.settings}
    >
      <Space size={[4, 4]} wrap aria-label={local("群聊成员", "Group members")}>
        {group.members.map((member, index) => (
          <Tag key={member.username + index}>
            {member.username}
            {member.role === "owner" ? local(" · 管理员", " · Owner") : ""}
          </Tag>
        ))}
      </Space>
      <Space
        size={[4, 4]}
        wrap
        aria-label={local("已启用智能体", "Enabled agents")}
      >
        {group.expert_ids.map((id) => (
          <Tag color="blue" key={id}>
            {names[id] ?? id}
          </Tag>
        ))}
      </Space>
      {group.role === "owner" && (
        <>
          <ProjectInvitations
            copy={local}
            projectId={group.id}
            memberNames={group.members.map((item) => item.username)}
            peopleVersion={peopleVersion}
            onRefreshMembers={reload}
          />
          <div className={styles.settingsRow}>
            <Select
              showSearch
              optionFilterProp="label"
              mode="multiple"
              maxCount={maxRosterBatch}
              value={selectedExperts}
              onChange={setSelectedExperts}
              disabled={Boolean(working)}
              aria-label={local(
                "为群聊选择智能体",
                "Select agents for this group",
              )}
              placeholder={local(
                "搜索并选择多个智能体",
                "Search and select agents",
              )}
              options={experts
                .filter((item) => !group.expert_ids.includes(item.id))
                .map((item) => ({
                  value: item.id,
                  label: expertName(item, locale),
                }))}
            />
            <Button
              disabled={!selectedExperts.length || Boolean(working)}
              loading={working === "experts"}
              onClick={() => {
                if (selectedExperts.length)
                  void update("experts", { expert_ids: selectedExperts });
              }}
            >
              {local("添加智能体", "Add agents")}
            </Button>
          </div>
          <div>
            <Button
              disabled={Boolean(working)}
              onClick={() => {
                setAgentName("");
                setAgentInstructions("");
                setError(undefined);
                setCreatingAgent(true);
              }}
            >
              {local("创建智能体", "Create agent")}
            </Button>
          </div>
          {creatingAgent && (
            <Modal
              title={local("创建群聊智能体", "Create a group agent")}
              open
              onCancel={() => {
                if (pending.current) return;
                setError(undefined);
                setCreatingAgent(false);
              }}
              closable={working !== "createAgent"}
              maskClosable={working !== "createAgent"}
              keyboard={working !== "createAgent"}
              footer={null}
            >
              <Typography.Paragraph type="secondary">
                {local(
                  "这个智能体只加入当前项目。它可以接收群里的文本任务，不会自动启动，也不使用私人记忆或外部工具。",
                  "This agent joins only this project. It can receive text tasks in chat, never starts automatically, and doesn't use private memory or external tools.",
                )}
              </Typography.Paragraph>
              <Form
                layout="vertical"
                onFinish={() => {
                  if (agentName.trim() && agentInstructions.trim())
                    void update("createAgent", {
                      name: agentName.trim(),
                      instructions: agentInstructions.trim(),
                    });
                }}
              >
                <Form.Item
                  label={local("智能体名称", "Agent name")}
                  htmlFor="workbench-agent-name"
                  required
                >
                  <Input
                    autoFocus
                    id="workbench-agent-name"
                    maxLength={60}
                    value={agentName}
                    disabled={working === "createAgent"}
                    onChange={(event) => setAgentName(event.target.value)}
                  />
                </Form.Item>
                <Form.Item
                  label={local("工作说明", "Instructions")}
                  htmlFor="workbench-agent-instructions"
                  required
                >
                  <Input.TextArea
                    id="workbench-agent-instructions"
                    rows={4}
                    maxLength={4000}
                    showCount
                    value={agentInstructions}
                    disabled={working === "createAgent"}
                    onChange={(event) =>
                      setAgentInstructions(event.target.value)
                    }
                  />
                </Form.Item>
                {Boolean(error) && (
                  <Alert
                    type="error"
                    showIcon
                    message={errorMessage(error, local)}
                  />
                )}
                <Button
                  type="primary"
                  htmlType="submit"
                  disabled={!agentName.trim() || !agentInstructions.trim()}
                  loading={working === "createAgent"}
                >
                  {local("创建并加入群聊", "Create and add to group")}
                </Button>
              </Form>
            </Modal>
          )}
        </>
      )}
      {!creatingAgent && Boolean(error) && (
        <Alert type="error" showIcon message={errorMessage(error, local)} />
      )}
    </Card>
  );
}

function ActiveGroup({
  project,
  thread,
  view,
  selection,
  navigateView,
  selectThread,
  local,
  locale,
  peopleVersion,
}: {
  project: string;
  thread: string | null;
  view: ProjectView;
  selection: string | null;
  navigateView: (view: ProjectView, id?: string) => void;
  selectThread: (id: string | null) => void;
  local: Localize;
  locale: "zh" | "en";
  peopleVersion: number;
}) {
  const [groupVersion, setGroupVersion] = useState(0);
  const [threadVersion, setThreadVersion] = useState(0);
  const [draft, setDraft] = useState<ReplyDraft>();
  const openDraft = (request: Omit<ReplyDraft, "key">) => {
    setDraft({ ...request, key: makeRequestId() });
    selectThread(request.threadId);
  };
  const openThread = (id: string | null) => {
    setDraft(undefined);
    selectThread(id);
  };
  const matchingDraft = draft?.threadId === thread ? draft : undefined;
  const group = useRead<Group>(projectPath(project), groupVersion);
  const threads = useRead<Message[]>(
    group.data ? chatPath(project) : null,
    threadVersion,
    8,
  );
  const experts = useRead<Expert[]>(group.data ? "/experts" : null);
  if (group.error)
    return errorAlert(group.error, local, () =>
      setGroupVersion((value) => value + 1),
    );
  if (!group.data) return <Spin />;
  const groupData = group.data;
  const catalog = [
    ...(experts.data ?? []),
    ...(groupData.project_agents ?? []).map((item) => ({
      id: item.id,
      label: { zh: item.name, en: item.name },
    })),
  ];
  const legacySearch = new URLSearchParams({ project });
  if (thread) legacySearch.set("thread", thread);

  return (
    <div className={styles.active}>
      <div className={styles.groupHeading}>
        <Typography.Title level={3}>{groupData.name}</Typography.Title>
        <Space size={[8, 8]} wrap>
          {groupData.role === "owner" && (
            <Link to={"/projects/chief?project=" + encodeURIComponent(project)}>
              {local("助理", "Assistant")}
            </Link>
          )}
          <a href={publicUrl("/workspace") + "?" + legacySearch.toString()}>
            {local("旧版工作台", "Legacy workbench")}
          </a>
        </Space>
      </div>
      <Tabs
        activeKey={view}
        destroyOnHidden
        onChange={(key) => {
          setDraft(undefined);
          navigateView(key as ProjectView);
        }}
        items={[
          {
            key: "discussion",
            label: local("讨论", "Discussion"),
            children:
              view === "discussion" ? (
                <>
                  <GroupSettings
                    group={groupData}
                    peopleVersion={peopleVersion}
                    experts={catalog}
                    local={local}
                    locale={locale}
                    reload={() => setGroupVersion((value) => value + 1)}
                  />
                  <div className={styles.discussionGrid}>
                    <nav
                      className={styles.threads}
                      aria-label={local("讨论列表", "Discussions")}
                    >
                      <Button
                        icon={<MessageSquarePlus size={16} />}
                        block
                        onClick={() => openThread(null)}
                      >
                        {local("新建讨论", "New discussion")}
                      </Button>
                      {!threads.data && !threads.error && <Spin size="small" />}
                      {Boolean(threads.error) &&
                        errorAlert(threads.error, local, () =>
                          setThreadVersion((value) => value + 1),
                        )}
                      {threads.data?.length === 0 && (
                        <Typography.Text type="secondary">
                          {local("还没有讨论", "No discussions yet")}
                        </Typography.Text>
                      )}
                      {threads.data?.map((item) => (
                        <Button
                          className={styles.thread}
                          key={item.id}
                          aria-current={item.id === thread ? "page" : undefined}
                          type={item.id === thread ? "primary" : "text"}
                          onClick={() => openThread(item.id)}
                        >
                          {item.body.split("\n", 1)[0]}
                        </Button>
                      ))}
                    </nav>
                    <Conversation
                      key={(thread ?? "new") + ":" + (matchingDraft?.key ?? "")}
                      draft={matchingDraft}
                      project={project}
                      thread={thread}
                      enabled={groupData.expert_ids}
                      experts={catalog}
                      local={local}
                      locale={locale}
                      openTask={(id) => navigateView("tasks", id)}
                      onSent={(id) => {
                        setThreadVersion((value) => value + 1);
                        if (matchingDraft) setDraft(undefined);
                        if (id !== thread) selectThread(id);
                      }}
                    />
                  </div>
                </>
              ) : null,
          },
          {
            key: "tasks",
            label: local("任务", "Tasks"),
            children:
              view === "tasks" ? (
                <ProjectTasks
                  projectId={project}
                  selectedTaskId={selection}
                  onOpenSession={(id) => navigateView("sessions", id)}
                  onSelectTask={(id) => navigateView("tasks", id)}
                  onOpenAssets={(id) => navigateView("assets", id)}
                />
              ) : null,
          },
          {
            key: "assets",
            label: local("资料与成果", "Files and artifacts"),
            children:
              view === "assets" ? (
                <ProjectAssets
                  projectId={project}
                  role={groupData.role}
                  selectedArtifactId={selection}
                  onUseArtifact={(item) =>
                    openDraft({
                      threadId: item.thread_id,
                      source: { id: item.version_id, label: item.name },
                    })
                  }
                />
              ) : null,
          },
          {
            key: "sessions",
            label: local("智能体会话", "Agent sessions"),
            children:
              view === "sessions" ? (
                <ProjectSessions
                  projectId={project}
                  sessionId={selection}
                  enabled={groupData.expert_ids}
                  expertLabels={Object.fromEntries(
                    catalog.map((item) => [item.id, expertName(item, locale)]),
                  )}
                  onSelect={(id) => navigateView("sessions", id)}
                  onContinue={(threadId, expertId) =>
                    openDraft({ threadId, expertId })
                  }
                />
              ) : null,
          },
          {
            key: "plans",
            label: local("助理分工", "Assistant plans"),
            children:
              view === "plans" ? (
                <ProjectPlans
                  projectId={project}
                  role={groupData.role}
                  planId={selection}
                  onSelect={(id) => navigateView("plans", id)}
                  onOpenThread={(id) => openThread(id)}
                />
              ) : null,
          },
          {
            key: "goals",
            label: local("分阶段目标", "Phased goals"),
            children:
              view === "goals" ? (
                <ProjectGoals
                  projectId={project}
                  role={groupData.role}
                  goalId={selection}
                  onSelect={(id) => navigateView("goals", id)}
                />
              ) : null,
          },
        ]}
      />
    </div>
  );
}

export default function ProjectGroups() {
  const { i18n } = useTranslation();
  const locale = i18n.language?.toLowerCase().startsWith("zh") ? "zh" : "en";
  const local: Localize = (zh, en) => (locale === "zh" ? zh : en);
  const [search, setSearch] = useSearchParams();
  const explicit = search.get("project");
  const thread = explicit ? search.get("thread") : null;
  const selectedView = search.get("view");
  const view: ProjectView =
    selectedView && Object.hasOwn(viewParams, selectedView)
      ? (selectedView as keyof typeof viewParams)
      : "discussion";
  const creating = search.get("new") === "1";
  const [name, setName] = useState<string | null>(null);
  const [initialExperts, setInitialExperts] = useState<string[]>([]);
  const [invitedFriends, setInvitedFriends] = useState<string[]>([]);
  const [peopleOpen, setPeopleOpen] = useState(false);
  const [peopleVersion, setPeopleVersion] = useState(0);
  const [joinedVersion, setJoinedVersion] = useState(0);
  const [mode, setMode] = useState<"custom" | "preset">("custom");
  const [presetId, setPresetId] = useState<string>();
  const [presetRoles, setPresetRoles] = useState<string[]>();
  const [presetVersion, setPresetVersion] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown>();
  const [version, setVersion] = useState(0);
  const groups = useRead<Project[]>(base, version);
  const catalog = useRead<Expert[]>(creating ? "/experts" : null);
  const friends = useRead<Friend[]>(
    creating ? friendsPath : null,
    peopleVersion,
  );
  const presets = useRead<TeamPreset[]>(
    creating && mode === "preset" ? "/project-workbench/team-presets" : null,
    presetVersion,
  );
  const preset =
    presets.data?.find((item) => item.id === presetId) ?? presets.data?.[0];
  const groupName =
    name ?? (mode === "preset" ? preset?.label[locale] ?? "" : "");
  const roleIds = (preset?.roles ?? [])
    .map((role) => role.id)
    .filter((id) => presetRoles === undefined || presetRoles.includes(id));
  const validPreset =
    mode === "custom" || Boolean(preset && roleIds.length && !presets.error);
  const resetCreate = () => {
    setName(null);
    setInitialExperts([]);
    setInvitedFriends([]);
    setMode("custom");
    setPresetId(undefined);
    setPresetRoles(undefined);
    setError(undefined);
  };
  const pending = useRef(false);
  const action = useAction();
  const project = explicit;

  const select = (id: string, nextThread?: string | null) => {
    const next = new URLSearchParams({ project: id });
    if (nextThread) next.set("thread", nextThread);
    setSearch(next);
  };
  const openCreate = () => {
    resetCreate();
    setSearch((prev) => {
      const next = new URLSearchParams(prev);
      next.set("new", "1");
      return next;
    });
  };
  const cancelCreate = () => {
    if (pending.current) return;
    resetCreate();
    setSearch((prev) => {
      const next = new URLSearchParams(prev);
      next.delete("new");
      return next;
    });
  };
  const create = async () => {
    const signal = action.current?.signal;
    if (
      !signal ||
      signal.aborted ||
      pending.current ||
      !groupName.trim() ||
      !validPreset
    )
      return;
    const selection =
      mode === "preset" && preset
        ? {
            preset_id: preset.id,
            preset_role_ids: roleIds,
            preset_locale: locale,
          }
        : {};
    pending.current = true;
    setSubmitting(true);
    setError(undefined);
    try {
      const created = await write<Project>(
        base,
        "POST",
        {
          name: groupName.trim(),
          expert_ids: initialExperts,
          ...selection,
          ...(invitedFriends.length ? { friend_ids: invitedFriends } : {}),
        },
        signal,
      );
      if (signal.aborted) return;
      resetCreate();
      setVersion((value) => value + 1);
      select(created.id);
    } catch (failure) {
      if (!signal.aborted) setError(failure);
    } finally {
      pending.current = false;
      if (!signal.aborted) setSubmitting(false);
    }
  };

  return (
    <main className={styles.page}>
      <aside className={styles.groups}>
        <div className={styles.groupHeading}>
          <Typography.Title level={4}>
            <Users size={18} aria-hidden /> {local("群聊", "Group chats")}
          </Typography.Title>
        </div>
        <Button
          type="primary"
          icon={<Plus size={16} />}
          block
          onClick={openCreate}
          disabled={!groups.data}
        >
          {local("新建群聊", "New group chat")}
        </Button>
        <Button block onClick={() => setPeopleOpen(true)}>
          {local("好友与邀请", "Friends and invitations")}
        </Button>
        {!groups.data && !groups.error && <Spin size="small" />}
        {Boolean(groups.error) &&
          errorAlert(
            groups.error,
            local,
            () => setVersion((value) => value + 1),
            local(
              "无法打开群聊。请确认已启用项目工作台扩展。",
              "Group chats are unavailable. Check that the Project Workbench extension is enabled.",
            ),
          )}
        <nav
          aria-label={local("已加入的群聊", "Joined group chats")}
          className={styles.groupList}
        >
          {groups.data?.map((item) => (
            <Button
              key={item.id}
              className={styles.thread}
              aria-current={item.id === project ? "page" : undefined}
              type={item.id === project ? "primary" : "text"}
              onClick={() => select(item.id)}
            >
              {item.name}
            </Button>
          ))}
        </nav>
      </aside>
      <div className={styles.main}>
        {project ? (
          <ActiveGroup
            key={project + ":" + joinedVersion}
            project={project}
            peopleVersion={peopleVersion}
            thread={thread}
            view={view}
            selection={
              view === "discussion" ? null : search.get(viewParams[view])
            }
            navigateView={(nextView, id) => {
              const next = new URLSearchParams({ project });
              if (thread) next.set("thread", thread);
              if (nextView !== "discussion") {
                next.set("view", nextView);
                if (id) next.set(viewParams[nextView], id);
              }
              setSearch(next);
            }}
            local={local}
            locale={locale}
            selectThread={(id) => select(project, id)}
          />
        ) : (
          groups.data && (
            <Empty
              description={
                groups.data.length > 0
                  ? local(
                      "选择一个群聊开始。",
                      "Choose a group chat to get started.",
                    )
                  : local(
                      "还没有群聊。新建一个，或者请项目管理员添加你。",
                      "No group chats yet. Create one or ask a project owner to add you.",
                    )
              }
            />
          )
        )}
      </div>
      {peopleOpen && (
        <PeopleDialog
          copy={local}
          onClose={() => setPeopleOpen(false)}
          onChanged={() => setPeopleVersion((n) => n + 1)}
          onJoined={(id) => {
            setPeopleOpen(false);
            // This exact URL may have returned 404 before accepting. Recheck access.
            setJoinedVersion((n) => n + 1);
            setVersion((n) => n + 1);
            select(id);
          }}
        />
      )}
      <Modal
        title={local("新建群聊", "New group chat")}
        open={creating}
        onCancel={cancelCreate}
        footer={null}
        closable={!submitting}
        maskClosable={!submitting}
        keyboard={!submitting}
      >
        {!groups.data && !groups.error ? (
          <Spin />
        ) : (
          <Form layout="vertical" onFinish={() => void create()}>
            <Segmented
              className={styles.createMode}
              block
              aria-label={local("建群方式", "Group creation mode")}
              disabled={submitting}
              value={mode}
              options={[
                { value: "custom", label: local("自定义群聊", "Custom group") },
                {
                  value: "preset",
                  label: local("预设智能体团队", "Preset agent team"),
                },
              ]}
              onChange={(value) => {
                setMode(value === "preset" ? "preset" : "custom");
                setError(undefined);
              }}
            />
            {mode === "preset" && (
              <section
                className={styles.presetPicker}
                aria-label={local("选择团队", "Choose a team")}
              >
                {!presets.data && !presets.error && <Spin size="small" />}
                {Boolean(presets.error) && (
                  <Alert
                    showIcon
                    type="error"
                    message={local(
                      "暂时无法打开系统预设。",
                      "System presets are unavailable.",
                    )}
                    action={
                      <Button
                        size="small"
                        onClick={() => setPresetVersion((value) => value + 1)}
                      >
                        {local("重试", "Retry")}
                      </Button>
                    }
                  />
                )}
                {presets.data?.length === 0 && !presets.error && (
                  <Empty
                    image={Empty.PRESENTED_IMAGE_SIMPLE}
                    description={local("暂无系统预设。", "No system presets.")}
                  />
                )}
                {preset && !presets.error && (
                  <>
                    {presets.data && presets.data.length > 1 && (
                      <Select
                        aria-label={local("团队模板", "Team template")}
                        value={preset.id}
                        disabled={submitting}
                        options={presets.data.map((item) => ({
                          value: item.id,
                          label: item.label[locale],
                        }))}
                        onChange={(id) => {
                          setPresetId(id);
                          setPresetRoles(undefined);
                        }}
                      />
                    )}
                    <Card size="small" title={preset.label[locale]}>
                      <Typography.Paragraph type="secondary">
                        {preset.description[locale]}
                      </Typography.Paragraph>
                      <div className={styles.presetRoles}>
                        {preset.roles.map((role) => (
                          <div key={role.id} className={styles.presetRole}>
                            <Checkbox
                              checked={roleIds.includes(role.id)}
                              disabled={submitting}
                              onChange={(event) => {
                                const next = event.target.checked
                                  ? [...roleIds, role.id]
                                  : roleIds.filter((id) => id !== role.id);
                                setPresetRoles(next);
                              }}
                            >
                              {role.label[locale]}
                            </Checkbox>
                            <Typography.Text type="secondary">
                              {role.description[locale]}
                            </Typography.Text>
                          </div>
                        ))}
                      </div>
                      <Typography.Text type="secondary">
                        {local(
                          "至少保留一个预设角色。创建时只加入名单，不启动任务或接入外部数据。",
                          "Keep at least one preset role. Creating the group adds members only; it runs no tasks and connects no external data.",
                        )}
                      </Typography.Text>
                    </Card>
                  </>
                )}
              </section>
            )}
            <Form.Item
              label={local("群聊名称", "Group name")}
              htmlFor="native-project-name"
              required
            >
              <Input
                autoFocus
                id="native-project-name"
                value={groupName}
                disabled={submitting || Boolean(groups.error)}
                onChange={(event) => setName(event.target.value)}
                maxLength={120}
              />
            </Form.Item>
            <Form.Item
              label={
                mode === "preset"
                  ? local(
                      "另外添加目录智能体（可选）",
                      "Add more catalog agents (optional)",
                    )
                  : local("群聊智能体（可选）", "Group agents (optional)")
              }
            >
              <Select
                mode="multiple"
                showSearch
                optionFilterProp="label"
                maxCount={maxRosterBatch}
                aria-label={local(
                  "为新群选择智能体",
                  "Select agents for the new group",
                )}
                placeholder={local(
                  "搜索并选择多个智能体",
                  "Search and select agents",
                )}
                loading={!catalog.data && !catalog.error}
                disabled={submitting || !catalog.data}
                value={initialExperts}
                onChange={setInitialExperts}
                options={catalog.data?.map((item) => ({
                  value: item.id,
                  label: expertName(item, locale),
                }))}
              />
              {Boolean(catalog.error) && (
                <Typography.Text type="secondary">
                  {local(
                    "暂时无法读取智能体目录。可以先建群，稍后再添加。",
                    "The agent catalog is unavailable. You can add agents after creating the group.",
                  )}
                </Typography.Text>
              )}
            </Form.Item>
            <Form.Item
              label={local("邀请好友（可选）", "Invite friends (optional)")}
            >
              <Select
                mode="multiple"
                showSearch
                optionFilterProp="label"
                maxCount={maxFriendBatch}
                aria-label={local(
                  "为新群选择好友",
                  "Select friends for the new group",
                )}
                placeholder={local(
                  "只可选择已接受好友申请的人",
                  "Choose accepted friends",
                )}
                loading={!friends.data && !friends.error}
                disabled={submitting || !friends.data}
                value={invitedFriends}
                onChange={setInvitedFriends}
                options={friendOptions(friends.data ?? [])}
              />
              <Typography.Text type="secondary">
                {friends.error
                  ? local(
                      "暂时读不到好友名单。可先建群，再发邀请。",
                      "Friends are unavailable. You can create the group and invite them later.",
                    )
                  : local(
                      "只发送邀请，对方接受后才加入。",
                      "We only send invitations. They join after accepting.",
                    )}
              </Typography.Text>
            </Form.Item>
            {Boolean(error || groups.error) && (
              <Alert
                type="error"
                showIcon
                message={errorMessage(error || groups.error, local)}
                style={{ marginBottom: 16 }}
              />
            )}
            <Space>
              <Button onClick={cancelCreate} disabled={submitting}>
                {local("取消", "Cancel")}
              </Button>
              <Button
                type="primary"
                htmlType="submit"
                disabled={!groupName.trim() || !groups.data || !validPreset}
                loading={submitting}
              >
                {local("创建群聊", "Create group chat")}
              </Button>
            </Space>
          </Form>
        )}
      </Modal>
    </main>
  );
}
