import {
  Alert,
  Button,
  Card,
  Empty,
  Form,
  Input,
  Modal,
  Select,
  Space,
  Spin,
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

const base = "/project-workbench/projects";
type Localize = (zh: string, en: string) => string;
type Project = { id: string; name: string; role: "owner" | "member" };
type Group = Project & {
  members: { username: string; role: Project["role"] }[];
  expert_ids: string[];
};
type Expert = { id: string; label: { zh?: string; en?: string } };
type Message = {
  id: string;
  author: string;
  body: string;
  created_at: number;
  expert_id?: string | null;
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
    if (error.message === "expert_not_found")
      return local(
        "这个专家已不在专家目录中。",
        "This expert is no longer in the catalog.",
      );
    if (error.message === "expert_not_enabled")
      return local(
        "请先在本群启用该专家。",
        "Enable this expert in this group first.",
      );
    if (error.message === "instruction_required")
      return local(
        "请在专家名称后写下任务。",
        "Add a task after the expert's name.",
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
}: {
  project: string;
  thread: string | null;
  enabled: string[];
  experts: Expert[];
  locale: "zh" | "en";
  local: Localize;
  onSent: (id: string) => void;
}) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<unknown>();
  const [version, setVersion] = useState(0);
  const read = useRead<Message[]>(
    thread ? chatPath(project, thread) : null,
    version,
    4,
  );
  const action = useAction();
  const pending = useRef(false);
  const attempt = useRef<{ text: string; id: string } | null>(null);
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
    if (!signal || signal.aborted || !body || pending.current || read.error)
      return;
    if (attempt.current?.text !== body)
      attempt.current = { text: body, id: makeRequestId() };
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
        },
        signal,
      );
      if (signal.aborted) return;
      attempt.current = null;
      setText("");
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
                  </Space>
                  {message.result && (
                    <div className={styles.messageText}>{message.result}</div>
                  )}
                  {message.status === "failed" && (
                    <Typography.Text type="secondary">
                      {local(
                        "派单未成功。可到旧版工作台查看任务详情。",
                        "Dispatch failed. Open the legacy workbench for task details.",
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
          <Input.TextArea
            aria-label={local("消息", "Message")}
            value={text}
            onChange={(event) => setText(event.target.value)}
            disabled={sending}
            rows={3}
            maxLength={4000}
            placeholder={local(
              "写消息，或 @专家派单",
              "Write a message or @ an expert",
            )}
          />
          <div className={styles.composerActions}>
            {enabled.length > 0 && (
              <Select<string | null>
                aria-label={local("@专家", "@ an expert")}
                placeholder={local("@专家", "@ an expert")}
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
              disabled={!text.trim()}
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
}: {
  group: Group;
  experts: Expert[];
  locale: "zh" | "en";
  local: Localize;
  reload: () => void;
}) {
  const [username, setUsername] = useState("");
  const [expert, setExpert] = useState<string>();
  const [error, setError] = useState<unknown>();
  const [working, setWorking] = useState<"members" | "experts">();
  const pending = useRef(false);
  const action = useAction();
  const names = Object.fromEntries(
    experts.map((item) => [item.id, expertName(item, locale)]),
  );
  const update = async (section: "members" | "experts", data: object) => {
    const signal = action.current?.signal;
    if (!signal || signal.aborted || pending.current) return;
    pending.current = true;
    setWorking(section);
    setError(undefined);
    try {
      await write(projectPath(group.id) + "/" + section, "PUT", data, signal);
      if (signal.aborted) return;
      if (section === "members") setUsername("");
      else setExpert(undefined);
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
      title={local("成员与专家", "Members and experts")}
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
        aria-label={local("已启用专家", "Enabled experts")}
      >
        {group.expert_ids.map((id) => (
          <Tag color="blue" key={id}>
            {names[id] ?? id}
          </Tag>
        ))}
      </Space>
      {group.role === "owner" && (
        <>
          <form
            className={styles.settingsRow}
            onSubmit={(event) => {
              event.preventDefault();
              if (username.trim())
                void update("members", { username: username.trim() });
            }}
          >
            <Input
              aria-label={local("Octop 用户名", "Octop username")}
              placeholder={local(
                "填已有 Octop 用户的完整用户名",
                "Enter the exact Octop username",
              )}
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              maxLength={64}
              disabled={Boolean(working)}
            />
            <Button
              htmlType="submit"
              disabled={!username.trim() || working === "experts"}
              loading={working === "members"}
            >
              {local("添加成员", "Add member")}
            </Button>
          </form>
          <div className={styles.settingsRow}>
            <Select
              showSearch
              optionFilterProp="label"
              value={expert}
              onChange={setExpert}
              disabled={Boolean(working)}
              aria-label={local("选择专家", "Select expert")}
              placeholder={local("选择专家", "Select expert")}
              options={experts
                .filter((item) => !group.expert_ids.includes(item.id))
                .map((item) => ({
                  value: item.id,
                  label: expertName(item, locale),
                }))}
            />
            <Button
              disabled={!expert || working === "members"}
              loading={working === "experts"}
              onClick={() => {
                if (expert) void update("experts", { expert_id: expert });
              }}
            >
              {local("启用专家", "Enable expert")}
            </Button>
          </div>
        </>
      )}
      {Boolean(error) && (
        <Alert type="error" showIcon message={errorMessage(error, local)} />
      )}
    </Card>
  );
}

function ActiveGroup({
  project,
  thread,
  selectThread,
  local,
  locale,
}: {
  project: string;
  thread: string | null;
  selectThread: (id: string | null) => void;
  local: Localize;
  locale: "zh" | "en";
}) {
  const [groupVersion, setGroupVersion] = useState(0);
  const [threadVersion, setThreadVersion] = useState(0);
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
  const catalog = experts.data ?? [];
  const legacySearch = new URLSearchParams({ project });
  if (thread) legacySearch.set("thread", thread);

  return (
    <div className={styles.active}>
      <div className={styles.groupHeading}>
        <Typography.Title level={3}>{groupData.name}</Typography.Title>
        <Space size={[8, 8]} wrap>
          {groupData.role === "owner" && (
            <Link to={"/projects/chief?project=" + encodeURIComponent(project)}>
              {local("Chief 对话", "Chief conversation")}
            </Link>
          )}
          <a href={publicUrl("/workspace") + "?" + legacySearch.toString()}>
            {local("旧版工作台", "Legacy workbench")}
          </a>
        </Space>
      </div>
      <GroupSettings
        group={groupData}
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
            onClick={() => selectThread(null)}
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
              onClick={() => selectThread(item.id)}
            >
              {item.body.split("\n", 1)[0]}
            </Button>
          ))}
        </nav>
        <Conversation
          key={thread ?? "new"}
          project={project}
          thread={thread}
          enabled={groupData.expert_ids}
          experts={catalog}
          local={local}
          locale={locale}
          onSent={(id) => {
            setThreadVersion((value) => value + 1);
            if (id !== thread) selectThread(id);
          }}
        />
      </div>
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
  const creating = search.get("new") === "1";
  const [name, setName] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown>();
  const [version, setVersion] = useState(0);
  const groups = useRead<Project[]>(base, version);
  const pending = useRef(false);
  const action = useAction();
  const project = explicit;

  const select = (id: string, nextThread?: string | null) => {
    const next = new URLSearchParams({ project: id });
    if (nextThread) next.set("thread", nextThread);
    setSearch(next);
  };
  const openCreate = () => {
    setName("");
    setError(undefined);
    setSearch((prev) => {
      const next = new URLSearchParams(prev);
      next.set("new", "1");
      return next;
    });
  };
  const cancelCreate = () => {
    if (pending.current) return;
    setName("");
    setError(undefined);
    setSearch((prev) => {
      const next = new URLSearchParams(prev);
      next.delete("new");
      return next;
    });
  };
  const create = async () => {
    const signal = action.current?.signal;
    if (!signal || signal.aborted || pending.current || !name.trim()) return;
    pending.current = true;
    setSubmitting(true);
    setError(undefined);
    try {
      const created = await write<Project>(
        base,
        "POST",
        { name: name.trim() },
        signal,
      );
      if (signal.aborted) return;
      setName("");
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
            key={project}
            project={project}
            thread={thread}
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
            <Form.Item
              label={local("群聊名称", "Group name")}
              htmlFor="native-project-name"
              required
            >
              <Input
                autoFocus
                id="native-project-name"
                value={name}
                disabled={submitting || Boolean(groups.error)}
                onChange={(event) => setName(event.target.value)}
                maxLength={120}
              />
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
                disabled={!name.trim() || !groups.data}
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
