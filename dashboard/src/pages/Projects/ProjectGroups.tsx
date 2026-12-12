import {
  Alert,
  Button,
  Card,
  Checkbox,
  Drawer,
  Dropdown,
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
import {
  AtSign,
  Folder,
  MessageCircle,
  MoreHorizontal,
  Package,
  Paperclip,
  Plus,
  Search,
  Send,
  Sparkles,
  Users,
  X,
} from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { useTranslation } from "react-i18next";
import Markdown from "react-markdown";
import { Link, useSearchParams } from "react-router-dom";
import remarkGfm from "remark-gfm";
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
type Project = {
  id: string;
  name: string;
  role: "owner" | "member";
  preview?: string;
  activity_at?: number;
};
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
  mine?: boolean;
  reply_count?: number;
};
type Feed = { items: Message[]; next_before: string | null };
type AgentMention = { id: string; prefix: string };
const leadingMention = /^@([^@\r\n]{0,80})$/u;
const feedPath = (id: string) => projectPath(id) + "/feed";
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

function TaskReply({
  message,
  name,
  local,
  openTask,
}: {
  message: Message;
  name: string;
  local: Localize;
  openTask: (id: string) => void;
}) {
  const { result, status, task_id: taskId } = message;
  if (!status || !taskId) return null;
  const finished = status === "succeeded" && Boolean(result);
  const long =
    result && (result.length > 660 || result.split("\n").length > 14);
  // Results are generated text. No embedded images, remote requests or HTML.
  const output = finished && (
    <div className={styles.resultText}>
      <Markdown
        skipHtml
        remarkPlugins={[remarkGfm]}
        disallowedElements={["img", "a", "input"]}
        unwrapDisallowed
      >
        {result}
      </Markdown>
    </div>
  );
  return (
    <article
      className={styles.agentMessage}
      aria-label={local(name + "的回复", "Reply from " + name)}
    >
      <span className={styles.personAvatar} aria-hidden>
        <Sparkles size={17} />
      </span>
      <div className={styles.messageInner}>
        <div className={styles.messageMeta}>
          <strong>{name}</strong>
          <span className={styles.agentLabel}>{local("智能体", "Agent")}</span>
        </div>
        <div className={styles.agentBubble}>
          <div className={styles.taskProgress}>
            {taskStatus(status, local)}
            <Button type="link" size="small" onClick={() => openTask(taskId)}>
              {local("查看任务", "View task")}
            </Button>
          </div>
          {status === "failed" && (
            <div className={styles.taskNote}>
              {local(
                "执行失败，可在任务详情查看原因和重试。",
                "The task failed. Open it to see why and retry.",
              )}
            </div>
          )}
          {finished &&
            (long ? (
              <details className={styles.result}>
                <summary>
                  {local("展开完整结果", "Expand full result")}
                  <span className={styles.resultPreview}>
                    {result?.slice(0, 165).trimEnd()}…
                  </span>
                </summary>
                {output}
              </details>
            ) : (
              output
            ))}
        </div>
      </div>
    </article>
  );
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
  refresh,
  onThread,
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
  refresh: number;
  onThread: (id: string) => void;
}) {
  const labels = Object.fromEntries(
    experts.map((expert) => [expert.id, expertName(expert, locale)]),
  );
  const [mention, setMention] = useState<AgentMention | null>(() => {
    const id = draft?.expertId;
    return id && enabled.includes(id)
      ? { id, prefix: "@" + (labels[id] ?? id) }
      : null;
  });
  const [text, setText] = useState(mention ? mention.prefix + " " : "");
  const [mentionMenu, setMentionMenu] = useState<"typing" | "button" | null>(
    null,
  );
  const mentionOpen = mentionMenu !== null;
  const [optionsOpen, setOptionsOpen] = useState(Boolean(draft?.source));
  const [history, setHistory] = useState<Feed>();
  const [historyError, setHistoryError] = useState(false);
  const historyLoading = useRef(false);
  const scroll = useRef<HTMLDivElement>(null);
  const forceBottom = useRef(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<unknown>();
  const [version, setVersion] = useState(0);
  const [versionIds, setVersionIds] = useState<string[]>(
    draft?.source ? [draft.source.id] : [],
  );
  const [format, setFormat] = useState<"md" | "csv">("md");
  const [headers, setHeaders] = useState("");
  const discussion = useRead<Message[]>(
    thread ? chatPath(project, thread) : null,
    version + refresh,
    4,
  );
  const feed = useRead<Feed>(
    thread ? null : feedPath(project),
    version + refresh,
    4,
  );
  const readError = thread ? discussion.error : feed.error;
  const loaded = thread
    ? discussion.data !== undefined
    : feed.data !== undefined;
  const action = useAction();
  const pending = useRef(false);
  const attempt = useRef<{ key: string; id: string } | null>(null);
  const dispatch = mention !== null && enabled.includes(mention.id);
  const content = (dispatch ? text.slice(mention.prefix.length) : text).trim();
  const body = dispatch ? "@" + mention.id + " " + content : content;
  const messages = thread
    ? discussion.data ?? []
    : [
        ...new Map(
          [...(feed.data?.items ?? []), ...(history?.items ?? [])].map(
            (item) => [item.id, item],
          ),
        ).values(),
      ].reverse();
  const liveItems = new Map(feed.data?.items.map((item) => [item.id, item]));
  const visibleMessages = thread
    ? messages
    : messages.map((item) => liveItems.get(item.id) ?? item);
  const cursor = history ? history.next_before : feed.data?.next_before;
  const newest = messages.at(-1)?.id;
  const restoreScroll = useRef<number>();
  useLayoutEffect(() => {
    const node = scroll.current;
    if (node && restoreScroll.current !== undefined) {
      node.scrollTop += node.scrollHeight - restoreScroll.current;
      restoreScroll.current = undefined;
    }
  }, [history]);
  useLayoutEffect(() => {
    if (!scroll.current || !loaded) return;
    if (forceBottom.current)
      scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [newest, loaded]);
  const older = async () => {
    const signal = action.current?.signal;
    if (!signal || signal.aborted || !cursor || historyLoading.current) return;
    historyLoading.current = true;
    setHistoryError(false);
    try {
      const page = await request<Feed>(
        feedPath(project) + "?before=" + encodeURIComponent(cursor),
        { signal },
      );
      if (!signal.aborted) {
        restoreScroll.current = scroll.current?.scrollHeight;
        // Keep the current batch too so a new message cannot open a gap at the seam.
        setHistory((prev) => ({
          items: [
            ...new Map(
              [
                ...(feed.data?.items ?? []),
                ...(prev?.items ?? []),
                ...page.items,
              ].map((item) => [item.id, item]),
            ).values(),
          ],
          next_before: page.next_before,
        }));
      }
    } catch {
      if (!signal.aborted) setHistoryError(true);
    } finally {
      historyLoading.current = false;
    }
  };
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
  const time = new Intl.DateTimeFormat(locale === "zh" ? "zh-CN" : "en", {
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

  const send = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const signal = action.current?.signal;
    if (
      !signal ||
      signal.aborted ||
      !content ||
      body.length > 4000 ||
      pending.current ||
      readError ||
      missingExpert ||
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
    const key = JSON.stringify([body, dispatch, dispatchOptions]);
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
          dispatch,
          ...dispatchOptions,
        },
        signal,
      );
      if (signal.aborted) return;
      attempt.current = null;
      forceBottom.current = true;
      setText("");
      setMention(null);
      setOptionsOpen(false);
      setMentionMenu(null);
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
    const prefix = "@" + (labels[id] ?? id);
    const remaining = mention
      ? text.slice(mention.prefix.length).trimStart()
      : mentionMenu === "typing"
      ? ""
      : text.trimStart();
    setMention({ id, prefix });
    setText(prefix + " " + remaining);
    setMentionMenu(null);
    textarea.current?.focus();
  };
  const textarea = useRef<import("antd/es/input/TextArea").TextAreaRef>(null);
  const mentionWrap = useRef<HTMLDivElement>(null);
  const chooser = useRef<HTMLButtonElement>(null);
  const mentionFilter =
    mentionMenu === "typing"
      ? leadingMention.exec(text)?.[1]?.trimEnd().toLowerCase()
      : "";
  const matchingAgents = enabled.filter(
    (id) =>
      !mentionFilter ||
      id.toLowerCase().includes(mentionFilter) ||
      (labels[id] ?? "").toLowerCase().includes(mentionFilter),
  );
  useEffect(() => {
    if (!mentionOpen) return;
    const closeOutside = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        !mentionWrap.current?.contains(event.target) &&
        !textarea.current?.resizableTextArea?.textArea?.contains(event.target)
      )
        setMentionMenu(null);
    };
    document.addEventListener("pointerdown", closeOutside, true);
    return () =>
      document.removeEventListener("pointerdown", closeOutside, true);
  }, [mentionOpen]);
  const today = new Intl.DateTimeFormat(locale === "zh" ? "zh-CN" : "en", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  const recent = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const day = (value: number) => today.format(new Date(value * 1000));
  const showBody = (message: Message) => {
    if (!message.expert_id) return message.body;
    const mention = /^@([A-Za-z0-9_-]+)(?=\s|$)/.exec(message.body);
    return mention ? (
      <>
        <strong className={styles.mention}>
          @{labels[message.expert_id] ?? message.expert_id}
        </strong>
        {message.body.slice(mention[0].length)}
      </>
    ) : (
      message.body
    );
  };

  return (
    <section
      aria-label={
        thread
          ? local("讨论内容", "Discussion")
          : local("群聊消息", "Group messages")
      }
      className={styles.conversation}
    >
      {!loaded && !readError && <Spin />}
      {Boolean(readError) &&
        errorAlert(readError, local, () => setVersion((value) => value + 1))}
      {loaded && !readError && (
        <div
          className={styles.messages}
          role="log"
          aria-label={local("消息记录", "Message history")}
          aria-live="off"
          ref={scroll}
          onScroll={(event) => {
            const node = event.currentTarget;
            forceBottom.current =
              node.scrollHeight - node.clientHeight - node.scrollTop < 72;
          }}
        >
          <div className={styles.chatWidth}>
            {cursor && (
              <Button className={styles.loadOlder} onClick={() => void older()}>
                {local("加载更早消息", "Load older messages")}
              </Button>
            )}
            {historyError && (
              <Alert
                type="warning"
                message={local(
                  "暂时无法加载较早消息。",
                  "Older messages could not be loaded.",
                )}
              />
            )}
            {!messages.length && (
              <Empty
                description={local(
                  "发第一条消息，或 @ 群里的智能体。",
                  "Send the first message or @ an agent.",
                )}
              />
            )}
            {visibleMessages.map((message, index) => (
              <div key={message.id}>
                {!thread &&
                  (index === 0 ||
                    day(messages[index - 1].created_at) !==
                      day(message.created_at)) && (
                    <div className={styles.dateLine}>
                      {day(message.created_at)}
                    </div>
                  )}
                <article
                  className={message.mine ? styles.ownMessage : styles.message}
                >
                  <span className={styles.personAvatar} aria-hidden>
                    {Array.from(message.author)[0]?.toUpperCase()}
                  </span>
                  <div className={styles.messageInner}>
                    <div className={styles.messageMeta}>
                      <strong>{message.author}</strong>
                      <time
                        dateTime={new Date(
                          message.created_at * 1000,
                        ).toISOString()}
                        title={recent}
                      >
                        {time.format(new Date(message.created_at * 1000))}
                      </time>
                    </div>
                    <div className={styles.messageText}>
                      {showBody(message)}
                    </div>
                    {!thread && (
                      <Button
                        type="link"
                        size="small"
                        className={styles.replyLink}
                        icon={<MessageCircle size={14} />}
                        onClick={() => onThread(message.id)}
                      >
                        {message.reply_count
                          ? local(
                              message.reply_count + " 条回复",
                              message.reply_count +
                                (message.reply_count === 1
                                  ? " reply"
                                  : " replies"),
                            )
                          : local("回复", "Reply")}
                      </Button>
                    )}
                  </div>
                </article>
                {message.expert_id && (
                  <TaskReply
                    message={message}
                    name={labels[message.expert_id] ?? message.expert_id}
                    local={local}
                    openTask={openTask}
                  />
                )}
              </div>
            ))}
          </div>
        </div>
      )}
      {loaded && !readError && (
        <form
          onSubmit={(event) => void send(event)}
          className={styles.composer + " " + styles.chatWidth}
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
            ref={textarea}
            aria-label={
              thread
                ? local("回复消息", "Reply message")
                : local("消息", "Message")
            }
            value={text}
            onChange={(event) => {
              const value = event.target.value;
              const keepsMention =
                mention &&
                value.startsWith(mention.prefix) &&
                (value === mention.prefix ||
                  /^\s/u.test(value.slice(mention.prefix.length)));
              setText(value);
              if (!keepsMention) {
                setMention(null);
                if (mention) {
                  setOptionsOpen(false);
                  setFormat("md");
                  setHeaders("");
                }
              }
              setMentionMenu(
                !keepsMention && enabled.length && leadingMention.test(value)
                  ? "typing"
                  : null,
              );
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Escape" && mentionOpen) {
                event.stopPropagation();
                setMentionMenu(null);
              } else if (event.key === "ArrowDown" && mentionOpen) {
                event.preventDefault();
                mentionWrap.current
                  ?.querySelector<HTMLButtonElement>('[role="menuitem"]')
                  ?.focus();
              }
            }}
            onPressEnter={(event) => {
              if (event.shiftKey || event.nativeEvent.isComposing) return;
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }}
            disabled={sending}
            autoSize={{ minRows: 2, maxRows: 5 }}
            maxLength={
              dispatch ? 3999 - mention.id.length + mention.prefix.length : 4000
            }
            placeholder={local(
              "写消息，句首输入 @ 可点名智能体…",
              "Write a message, or start with @ to address an agent…",
            )}
          />
          {dispatch && (optionsOpen || versionIds.length > 0) && (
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
              <div
                ref={mentionWrap}
                className={styles.mentionWrap}
                onKeyDown={(event) => {
                  if (!mentionOpen) return;
                  if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    setMentionMenu(null);
                    chooser.current?.focus();
                  } else if (
                    event.key === "ArrowDown" ||
                    event.key === "ArrowUp"
                  ) {
                    event.preventDefault();
                    const items = Array.from(
                      mentionWrap.current?.querySelectorAll<HTMLButtonElement>(
                        '[role="menuitem"]',
                      ) ?? [],
                    );
                    const current = items.indexOf(
                      document.activeElement as HTMLButtonElement,
                    );
                    const next =
                      current < 0
                        ? event.key === "ArrowDown"
                          ? 0
                          : items.length - 1
                        : (current +
                            (event.key === "ArrowDown"
                              ? 1
                              : items.length - 1)) %
                          items.length;
                    items[next]?.focus();
                  }
                }}
              >
                <button
                  type="button"
                  ref={chooser}
                  className={styles.mentionButton}
                  aria-label={local("@智能体", "@ an agent")}
                  aria-haspopup="menu"
                  aria-expanded={mentionOpen}
                  disabled={sending}
                  onClick={() => setMentionMenu(mentionOpen ? null : "button")}
                >
                  <AtSign size={16} /> {local("智能体", "Agent")}
                </button>
                {mentionOpen && (
                  <div
                    role="menu"
                    aria-label={local("选择群内智能体", "Choose a group agent")}
                    className={styles.mentionMenu}
                  >
                    <small>
                      {local(
                        "点名一位群内智能体",
                        "Address an agent in this group",
                      )}
                    </small>
                    {matchingAgents.map((id) => (
                      <button
                        type="button"
                        role="menuitem"
                        key={id}
                        onClick={() => insertMention(id)}
                      >
                        <Sparkles size={15} /> {labels[id] ?? id}
                      </button>
                    ))}
                    {!matchingAgents.length && (
                      <small>
                        {local("没有匹配的智能体", "No matching agent")}
                      </small>
                    )}
                  </div>
                )}
              </div>
            )}
            {dispatch && (
              <Button
                type="text"
                icon={<Paperclip size={16} />}
                aria-label={local(
                  "任务资料与交付格式",
                  "Task sources and delivery format",
                )}
                aria-expanded={optionsOpen}
                onClick={() => setOptionsOpen(!optionsOpen)}
              />
            )}
            {dispatch && (
              <span className={styles.sendHint}>
                {local("智能体会在原讨论回复", "The agent will reply here")}
              </span>
            )}
            <Button
              htmlType="submit"
              type="primary"
              icon={<Send size={15} />}
              disabled={
                !content ||
                body.length > 4000 ||
                invalidHeaders ||
                missingExpert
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

function MessageSearch({
  project,
  local,
  onChoose,
}: {
  project: string;
  local: Localize;
  onChoose: (id: string) => void;
}) {
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");

  return (
    <div className={styles.inlineSearch}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          setQuery(input.trim());
        }}
      >
        <Input
          aria-label={local(
            "搜索群内主消息",
            "Search top-level group messages",
          )}
          value={input}
          onChange={(event) => setInput(event.target.value)}
          maxLength={120}
          autoFocus
          placeholder={local("输入关键词", "Enter a keyword")}
        />
        <Button htmlType="submit" icon={<Search size={16} />}>
          {local("搜索", "Search")}
        </Button>
      </form>
      {query && (
        <MessageSearchResults
          key={query}
          project={project}
          query={query}
          local={local}
          onChoose={onChoose}
        />
      )}
    </div>
  );
}
function MessageSearchResults({
  project,
  query,
  local,
  onChoose,
}: {
  project: string;
  query: string;
  local: Localize;
  onChoose: (id: string) => void;
}) {
  const read = useRead<Feed>(
    feedPath(project) + "?q=" + encodeURIComponent(query),
  );
  return (
    <>
      <p>{local("主消息搜索：", "Top-level results for: ") + query}</p>
      {read.error !== undefined && (
        <Alert type="error" message={errorMessage(read.error, local)} />
      )}
      {!read.data && !read.error && <Spin />}
      {read.data?.items.length === 0 && (
        <Empty
          description={local("没有匹配的消息。", "No matching messages.")}
        />
      )}
      {read.data?.items.map((item) => (
        <button
          className={styles.searchResult}
          type="button"
          key={item.id}
          onClick={() => onChoose(item.id)}
        >
          <strong>{item.author}</strong>
          <span>{item.body}</span>
        </button>
      ))}
      {read.data?.next_before && (
        <Typography.Text type="secondary">
          {local(
            "只显示最新匹配，请缩小关键词范围。",
            "Showing the latest matches. Try a more specific keyword.",
          )}
        </Typography.Text>
      )}
    </>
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
  onActivity,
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
  onActivity: () => void;
}) {
  const [groupVersion, setGroupVersion] = useState(0);
  const [threadVersion, setThreadVersion] = useState(0);
  const [draft, setDraft] = useState<ReplyDraft>();
  const [membersOpen, setMembersOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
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
      <header className={styles.groupHeader}>
        <span className={styles.groupAvatar}>
          <Package size={21} aria-hidden />
        </span>
        <div className={styles.headerName}>
          <Typography.Title level={3}>{groupData.name}</Typography.Title>
          <small>
            {local(
              groupData.members.length +
                " 位成员 · " +
                groupData.expert_ids.length +
                " 个智能体",
              groupData.members.length +
                " members · " +
                groupData.expert_ids.length +
                " agents",
            )}
          </small>
        </div>
        <div className={styles.headerTools}>
          <Button
            className={styles.memberStack}
            onClick={() => setMembersOpen(true)}
            aria-label={local("查看群成员", "View group members")}
          >
            {groupData.members.slice(0, 3).map((member, index) => (
              <span key={index} className={styles.personAvatar} aria-hidden>
                {Array.from(member.username)[0]?.toUpperCase()}
              </span>
            ))}
            {groupData.expert_ids.length > 0 && (
              <span className={styles.personAvatar} aria-hidden>
                <Sparkles size={12} />
              </span>
            )}
          </Button>
          <Button
            type="text"
            icon={<Search size={18} />}
            aria-label={local("搜索本群消息", "Search group messages")}
            onClick={() => setSearchOpen(true)}
          />
          <Dropdown
            trigger={["click"]}
            menu={{
              items: [
                {
                  key: "sessions",
                  label: local("智能体会话", "Agent sessions"),
                },
                { key: "plans", label: local("助理分工", "Assistant plans") },
                { key: "goals", label: local("分阶段目标", "Phased goals") },
                ...(groupData.role === "owner"
                  ? [
                      {
                        key: "assistant",
                        label: (
                          <Link
                            to={
                              "/projects/chief?project=" +
                              encodeURIComponent(project)
                            }
                          >
                            {local("助理", "Assistant")}
                          </Link>
                        ),
                      },
                    ]
                  : []),
                {
                  key: "legacy",
                  label: (
                    <a
                      href={
                        publicUrl("/workspace") + "?" + legacySearch.toString()
                      }
                    >
                      {local("旧版工作台", "Legacy workbench")}
                    </a>
                  ),
                },
              ],
              onClick: ({ key }) => {
                if (key === "sessions" || key === "plans" || key === "goals")
                  navigateView(key);
              },
            }}
          >
            <Button
              type="text"
              icon={<MoreHorizontal size={20} />}
              aria-label={local("更多群聊操作", "More group actions")}
            />
          </Dropdown>
        </div>
      </header>
      <Tabs
        className={styles.mainTabs}
        activeKey={view}
        destroyOnHidden
        renderTabBar={() => (
          <nav
            className={styles.chatTabs}
            role="tablist"
            aria-label={local("群聊页面", "Group views")}
          >
            {(
              [
                ["discussion", "聊天", "Chat", MessageCircle],
                ["tasks", "任务", "Tasks", Send],
                ["assets", "资料与成果", "Files and artifacts", Folder],
              ] as const
            ).map(([id, zh, en, Icon]) => (
              <button
                type="button"
                role="tab"
                aria-selected={view === id}
                key={id}
                aria-current={view === id ? "page" : undefined}
                onClick={() => {
                  setDraft(undefined);
                  if (thread && id === "discussion") selectThread(null);
                  else navigateView(id);
                }}
              >
                <Icon size={16} aria-hidden /> {local(zh, en)}
              </button>
            ))}
            {view === "sessions" && (
              <span>{local("智能体会话", "Agent sessions")}</span>
            )}
            {view === "plans" && (
              <span>{local("助理分工", "Assistant plans")}</span>
            )}
            {view === "goals" && (
              <span>{local("分阶段目标", "Phased goals")}</span>
            )}
          </nav>
        )}
        items={[
          {
            key: "discussion",
            label: local("聊天", "Chat"),
            children:
              view === "discussion" ? (
                <Conversation
                  project={project}
                  thread={null}
                  enabled={groupData.expert_ids}
                  experts={catalog}
                  local={local}
                  locale={locale}
                  refresh={threadVersion}
                  onThread={openThread}
                  openTask={(id) => navigateView("tasks", id)}
                  onSent={() => {
                    setThreadVersion((value) => value + 1);
                    onActivity();
                  }}
                />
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
      <Drawer
        rootClassName={styles.sideDrawer}
        title={local("成员与智能体", "Members and agents")}
        width="min(440px, 100vw)"
        open={membersOpen}
        onClose={() => setMembersOpen(false)}
        destroyOnHidden
      >
        <GroupSettings
          group={groupData}
          peopleVersion={peopleVersion}
          experts={catalog}
          local={local}
          locale={locale}
          reload={() => setGroupVersion((value) => value + 1)}
        />
      </Drawer>
      <Drawer
        rootClassName={styles.sideDrawer}
        title={local("讨论串", "Thread")}
        width="min(470px, 100vw)"
        open={Boolean(thread) && view === "discussion"}
        onClose={() => openThread(null)}
        destroyOnHidden
      >
        {thread && view === "discussion" && (
          <Conversation
            key={thread + ":" + (matchingDraft?.key ?? "")}
            draft={matchingDraft}
            project={project}
            thread={thread}
            enabled={groupData.expert_ids}
            experts={catalog}
            locale={locale}
            local={local}
            refresh={threadVersion}
            onThread={openThread}
            openTask={(id) => navigateView("tasks", id)}
            onSent={() => {
              setThreadVersion((value) => value + 1);
              if (matchingDraft) setDraft(undefined);
              onActivity();
            }}
          />
        )}
      </Drawer>
      <Drawer
        rootClassName={styles.sideDrawer}
        title={local("搜索本群消息", "Search group messages")}
        width="min(420px, 100vw)"
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        destroyOnHidden
      >
        {searchOpen && (
          <MessageSearch
            project={project}
            local={local}
            onChoose={(id) => {
              setSearchOpen(false);
              openThread(id);
            }}
          />
        )}
      </Drawer>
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
  const [names, setNames] = useState<{ custom?: string; preset?: string }>({});
  const [initialExperts, setInitialExperts] = useState<string[]>([]);
  const [invitedFriends, setInvitedFriends] = useState<string[]>([]);
  const [groupQuery, setGroupQuery] = useState("");
  const [pickQuery, setPickQuery] = useState("");
  const [pickFilter, setPickFilter] = useState<"all" | "agents" | "friends">(
    "all",
  );
  const [localAgents, setLocalAgents] = useState<
    { id: string; name: string; instructions: string }[]
  >([]);
  const [agentDraftOpen, setAgentDraftOpen] = useState(false);
  const [agentDraftName, setAgentDraftName] = useState("");
  const [agentDraftText, setAgentDraftText] = useState("");
  const [peopleOpen, setPeopleOpen] = useState(false);
  const [peopleVersion, setPeopleVersion] = useState(0);
  const [joinedVersion, setJoinedVersion] = useState(0);
  const [mode, setMode] = useState<"custom" | "preset">("preset");
  const [presetId, setPresetId] = useState<string>();
  const [presetRoles, setPresetRoles] = useState<string[]>();
  const [presetVersion, setPresetVersion] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown>();
  const [version, setVersion] = useState(0);
  const groups = useRead<Project[]>(base + "?chat_summary=true", version, 12);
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
    names[mode] ?? (mode === "preset" ? preset?.label[locale] ?? "" : "");
  const roleIds = (preset?.roles ?? [])
    .map((role) => role.id)
    .filter((id) => presetRoles === undefined || presetRoles.includes(id));
  const validPreset =
    mode === "custom" || Boolean(preset && roleIds.length && !presets.error);
  const resetCreate = () => {
    setNames({});
    setLocalAgents([]);
    setAgentDraftOpen(false);
    setPickFilter("all");
    setPickQuery("");
    setInitialExperts([]);
    setInvitedFriends([]);
    setMode("preset");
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
          ...(localAgents.length
            ? {
                agents: localAgents.map(({ name, instructions }) => ({
                  name,
                  instructions,
                })),
              }
            : {}),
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

  const accepted = friendOptions(friends.data ?? []);
  const agentChoices = (catalog.data ?? []).map((item) => ({
    value: item.id,
    label: expertName(item, locale),
  }));
  const keepRoles = mode === "preset" ? roleIds.length : 0;
  const newAgentCount = keepRoles + initialExperts.length + localAgents.length;
  const q = pickQuery.trim().toLocaleLowerCase();
  const matches = (text: string) => text.toLocaleLowerCase().includes(q);
  const toggle = (items: string[], id: string, checked: boolean) =>
    checked ? [...items, id] : items.filter((item) => item !== id);
  const labelFor = (items: { value: string; label: string }[], id: string) =>
    items.find((item) => item.value === id)?.label ?? id;
  const rosterItem = (
    id: string,
    label: string,
    remove: () => void,
    kind: "agent" | "friend",
    details?: string,
  ) => (
    <li key={kind + id}>
      <span className={styles.personAvatar} aria-hidden>
        {kind === "agent" ? (
          <Sparkles size={16} />
        ) : (
          Array.from(label)[0]?.toUpperCase()
        )}
      </span>
      <div>
        <strong>{label}</strong>
        {details && <small>{details}</small>}
      </div>
      <Button
        type="text"
        icon={<X size={16} />}
        disabled={submitting}
        aria-label={local("移除 " + label, "Remove " + label)}
        onClick={remove}
      />
    </li>
  );
  const peoplePicker = (
    <div className={styles.rosterPicker}>
      <Input
        aria-label={local("搜索好友和智能体", "Search friends and agents")}
        prefix={<Search size={15} />}
        value={pickQuery}
        onChange={(event) => setPickQuery(event.target.value)}
        placeholder={local("搜索姓名或角色", "Search names or roles")}
      />
      <Segmented
        size="small"
        aria-label={local("筛选成员类型", "Filter participant type")}
        value={pickFilter}
        options={[
          { value: "all", label: local("全部", "All") },
          { value: "agents", label: local("智能体", "Agents") },
          { value: "friends", label: local("好友", "Friends") },
        ]}
        onChange={(value) =>
          setPickFilter(
            value === "agents" || value === "friends" ? value : "all",
          )
        }
      />
      {pickFilter !== "friends" && (
        <section>
          <h4>{local("目录智能体", "Catalog agents")}</h4>
          {agentChoices
            .filter((item) => matches(item.label) || matches(item.value))
            .map((item) => (
              <Checkbox
                className={styles.choice}
                key={item.value}
                checked={initialExperts.includes(item.value)}
                disabled={
                  submitting ||
                  (initialExperts.length >= maxRosterBatch &&
                    !initialExperts.includes(item.value))
                }
                onChange={(event) =>
                  setInitialExperts((prev) =>
                    toggle(prev, item.value, event.target.checked),
                  )
                }
              >
                {item.label}
              </Checkbox>
            ))}
          {!catalog.data && !catalog.error && <Spin size="small" />}
          {Boolean(catalog.error) && (
            <p>
              {local(
                "暂时无法读取智能体目录。可先建群。",
                "The catalog is unavailable. You can still create a group.",
              )}
            </p>
          )}
          {catalog.data &&
            !agentChoices.some(
              (item) => matches(item.label) || matches(item.value),
            ) && (
              <p>
                {local("没有匹配的目录智能体。", "No matching catalog agents.")}
              </p>
            )}
          <Button
            type="link"
            icon={<Plus size={15} />}
            disabled={submitting || localAgents.length >= 8}
            onClick={() => {
              setAgentDraftName("");
              setAgentDraftText("");
              setAgentDraftOpen(true);
            }}
          >
            {local("创建智能体", "Create agent")}
          </Button>
        </section>
      )}
      {pickFilter !== "agents" && (
        <section>
          <h4>{local("已接受的好友", "Accepted friends")}</h4>
          {accepted
            .filter((item) => matches(item.label))
            .map((item) => (
              <Checkbox
                className={styles.choice}
                key={item.value}
                checked={invitedFriends.includes(item.value)}
                disabled={
                  submitting ||
                  (invitedFriends.length >= maxFriendBatch &&
                    !invitedFriends.includes(item.value))
                }
                onChange={(event) =>
                  setInvitedFriends((prev) =>
                    toggle(prev, item.value, event.target.checked),
                  )
                }
              >
                {item.label}
              </Checkbox>
            ))}
          {!friends.data && !friends.error && <Spin size="small" />}
          {Boolean(friends.error) && (
            <p>
              {local(
                "暂时无法打开好友列表。可建群后再邀请。",
                "Friends are unavailable. Invite them after creating the group.",
              )}
            </p>
          )}
          {friends.data && !accepted.some((item) => matches(item.label)) && (
            <p>
              {local("没有匹配的已接受好友。", "No matching accepted friends.")}
            </p>
          )}
        </section>
      )}
    </div>
  );
  const nameConflict =
    localAgents.some((item) => item.name === agentDraftName.trim()) ||
    (mode === "preset" &&
      preset?.roles.some(
        (role) =>
          roleIds.includes(role.id) &&
          role.label[locale] === agentDraftName.trim(),
      ));
  const [listOpen, setListOpen] = useState(false);

  return (
    <main className={styles.page}>
      <aside
        className={
          styles.groups +
          (project && !listOpen ? " " + styles.hideMobileList : "")
        }
      >
        <div className={styles.groupHeading}>
          <Typography.Title level={4}>
            {local("群聊", "Group chats")}
          </Typography.Title>
          <Button
            icon={<Plus size={16} />}
            onClick={openCreate}
            disabled={!groups.data}
          >
            {local("新建群聊", "New group chat")}
          </Button>
        </div>
        <Input
          prefix={<Search size={15} />}
          aria-label={local("搜索群聊", "Search group chats")}
          allowClear
          value={groupQuery}
          onChange={(event) => setGroupQuery(event.target.value)}
          placeholder={local("搜索群聊", "Search group chats")}
        />
        <small className={styles.groupListCaption}>
          {local("全部群聊", "All groups")}
          <span>{groups.data?.length ?? ""}</span>
        </small>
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
          {groups.data
            ?.filter((item) =>
              item.name
                .toLocaleLowerCase()
                .includes(groupQuery.trim().toLocaleLowerCase()),
            )
            .map((item) => (
              <button
                type="button"
                key={item.id}
                className={styles.groupRow}
                aria-label={item.name}
                aria-current={item.id === project ? "page" : undefined}
                onClick={() => {
                  setListOpen(false);
                  select(item.id);
                }}
              >
                <span className={styles.groupAvatar} aria-hidden>
                  <Package size={18} />
                </span>
                <span className={styles.groupRowText}>
                  <strong>{item.name}</strong>
                  <small>
                    {item.preview || local("还没有消息", "No messages yet")}
                  </small>
                </span>
                {item.activity_at && (
                  <time
                    dateTime={new Date(item.activity_at * 1000).toISOString()}
                  >
                    {new Intl.DateTimeFormat(locale === "zh" ? "zh-CN" : "en", {
                      month: "numeric",
                      day: "numeric",
                      hour: "numeric",
                      minute: "2-digit",
                    }).format(new Date(item.activity_at * 1000))}
                  </time>
                )}
              </button>
            ))}
          {groupQuery &&
            groups.data &&
            !groups.data.some((item) =>
              item.name
                .toLocaleLowerCase()
                .includes(groupQuery.trim().toLocaleLowerCase()),
            ) && (
              <Typography.Text type="secondary">
                {local("没有匹配的群聊。", "No matching groups.")}
              </Typography.Text>
            )}
        </nav>
        <Button
          className={styles.friendsEntry}
          type="text"
          icon={<Users size={16} />}
          onClick={() => setPeopleOpen(true)}
        >
          {local("好友与邀请", "Friends and invitations")}
        </Button>
      </aside>
      <div className={styles.main}>
        {project && (
          <Button
            className={styles.mobileGroups}
            type="text"
            icon={<MessageCircle size={16} />}
            aria-expanded={listOpen}
            onClick={() => setListOpen(!listOpen)}
          >
            {local(
              listOpen ? "收起群聊列表" : "群聊列表",
              listOpen ? "Hide group list" : "Group list",
            )}
          </Button>
        )}
        {project ? (
          <ActiveGroup
            key={project + ":" + joinedVersion}
            project={project}
            peopleVersion={peopleVersion}
            onActivity={() => setVersion((value) => value + 1)}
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
        width={882}
        className={styles.createModal}
        rootClassName={styles.createModalRoot}
        footer={null}
        closable={!submitting}
        maskClosable={!submitting}
        keyboard={!submitting}
      >
        {!groups.data && !groups.error ? (
          <Spin />
        ) : (
          <Form
            className={styles.createForm}
            layout="vertical"
            onFinish={() => void create()}
          >
            <div className={styles.createControls}>
              <Typography.Text type="secondary">
                {local(
                  "把好友和智能体放在同一个群里，从第一条消息开始协作。",
                  "Bring friends and agents into one group to work together.",
                )}
              </Typography.Text>
              <Segmented
                className={styles.createMode}
                aria-label={local("建群方式", "Group creation mode")}
                disabled={submitting}
                value={mode}
                options={[
                  {
                    value: "custom",
                    label: local("自定义群聊", "Custom group"),
                    icon: <Users size={15} />,
                  },
                  {
                    value: "preset",
                    label: local("预设智能体团队", "Preset agent team"),
                    icon: <Sparkles size={15} />,
                  },
                ]}
                onChange={(value) => {
                  setMode(value === "custom" ? "custom" : "preset");
                  setError(undefined);
                  setPickQuery("");
                  setPickFilter("all");
                }}
              />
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
                  onChange={(event) =>
                    setNames((prev) => ({
                      ...prev,
                      [mode]: event.target.value,
                    }))
                  }
                  maxLength={120}
                  placeholder={local("可自行修改", "You can change this name")}
                />
              </Form.Item>
            </div>
            <div className={styles.createBody}>
              <section
                className={styles.createChoices}
                aria-label={
                  mode === "preset"
                    ? local("选择团队模板", "Select a team template")
                    : local("选择好友和智能体", "Select friends and agents")
                }
              >
                {mode === "preset" ? (
                  <>
                    <h3>{local("选择团队模板", "Choose a team template")}</h3>
                    <p>
                      {local(
                        "可调整选中的角色，再补充好友和智能体。",
                        "Adjust the roles, then add friends or more agents.",
                      )}
                    </p>
                    {!presets.error && !presets.data && <Spin size="small" />}
                    {Boolean(presets.error) &&
                      errorAlert(
                        presets.error,
                        local,
                        () => setPresetVersion((value) => value + 1),
                        local(
                          "暂时无法打开系统预设。",
                          "System presets are unavailable.",
                        ),
                      )}
                    {presets.data?.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className={styles.presetCard}
                        aria-pressed={preset?.id === item.id}
                        disabled={submitting}
                        onClick={() => {
                          if (item.id !== preset?.id) {
                            setPresetId(item.id);
                            setPresetRoles(undefined);
                            setError(undefined);
                          }
                        }}
                      >
                        <span className={styles.groupAvatar} aria-hidden>
                          <Sparkles size={17} />
                        </span>
                        <span>
                          <strong>{item.label[locale]}</strong>
                          <small>{item.description[locale]}</small>
                        </span>
                        <small>
                          {local(
                            item.roles.length + " 个角色",
                            item.roles.length + " roles",
                          )}
                        </small>
                      </button>
                    ))}
                    {presets.data?.length === 0 && (
                      <Empty
                        description={local(
                          "暂无系统预设。",
                          "No system presets.",
                        )}
                      />
                    )}
                    <details className={styles.supplement}>
                      <summary>
                        {local("补充好友或智能体", "Add friends or agents")}
                      </summary>
                      {peoplePicker}
                    </details>
                  </>
                ) : (
                  <>
                    <h3>
                      {local("选择好友和智能体", "Select friends and agents")}
                    </h3>
                    <p>
                      {local(
                        "可以多选，也可以先建群再添加。",
                        "Select several, or add members later.",
                      )}
                    </p>
                    {peoplePicker}
                  </>
                )}
              </section>
              <section
                className={styles.selectedRoster}
                aria-label={local("已选阵容", "Selected roster")}
              >
                <h3>
                  {local("已选阵容", "Selected roster")}{" "}
                  <Tag>{newAgentCount + invitedFriends.length}</Tag>
                </h3>
                <p>
                  {local(
                    "你会作为群管理员加入。",
                    "You join as the group owner.",
                  )}
                </p>
                {mode === "preset" && preset && (
                  <div className={styles.presetRoles}>
                    <h4>{local("团队角色", "Template roles")}</h4>
                    {preset.roles.map((role) => (
                      <div className={styles.presetRole} key={role.id}>
                        <Checkbox
                          checked={roleIds.includes(role.id)}
                          disabled={submitting}
                          onChange={(event) =>
                            setPresetRoles(
                              toggle(roleIds, role.id, event.target.checked),
                            )
                          }
                        >
                          {role.label[locale]}
                        </Checkbox>
                        <small>{role.description[locale]}</small>
                      </div>
                    ))}
                    {roleIds.length === 0 && (
                      <Typography.Text type="warning">
                        {local(
                          "至少保留一个预设角色。",
                          "Keep at least one template role.",
                        )}
                      </Typography.Text>
                    )}
                  </div>
                )}
                {newAgentCount > 0 && (
                  <h4>
                    {local(
                      "立即加入 · " + newAgentCount + " 个智能体",
                      "Join immediately · " + newAgentCount + " agents",
                    )}
                  </h4>
                )}
                <ul>
                  {initialExperts.map((id) =>
                    rosterItem(
                      id,
                      labelFor(agentChoices, id),
                      () =>
                        setInitialExperts((prev) =>
                          prev.filter((item) => item !== id),
                        ),
                      "agent",
                    ),
                  )}
                  {localAgents.map((item) =>
                    rosterItem(
                      item.id,
                      item.name,
                      () =>
                        setLocalAgents((prev) =>
                          prev.filter((agent) => agent.id !== item.id),
                        ),
                      "agent",
                      local("群内自定义", "Custom group agent"),
                    ),
                  )}
                </ul>
                {invitedFriends.length > 0 && (
                  <>
                    <h4>
                      {local(
                        "等待接受 · " + invitedFriends.length + " 位好友",
                        "Awaiting acceptance · " +
                          invitedFriends.length +
                          " friends",
                      )}
                    </h4>
                    <ul>
                      {invitedFriends.map((id) =>
                        rosterItem(
                          id,
                          labelFor(accepted, id),
                          () =>
                            setInvitedFriends((prev) =>
                              prev.filter((item) => item !== id),
                            ),
                          "friend",
                        ),
                      )}
                    </ul>
                  </>
                )}
                {newAgentCount === 0 && invitedFriends.length === 0 && (
                  <Empty
                    image={Empty.PRESENTED_IMAGE_SIMPLE}
                    description={local(
                      "还没选择成员。",
                      "No participants selected.",
                    )}
                  />
                )}
                <p className={styles.rosterNotice}>
                  {invitedFriends.length
                    ? local(
                        "好友接受邀请后才会加入，才可看到群聊内容。",
                        "Friends join and see group content only after accepting.",
                      )
                    : local(
                        "智能体加入后不会自动执行任务。",
                        "Adding agents does not start tasks.",
                      )}
                </p>
              </section>
            </div>
            {Boolean(error || groups.error) && (
              <Alert
                type="error"
                showIcon
                message={errorMessage(error || groups.error, local)}
              />
            )}
            <div className={styles.createFooter}>
              <small>
                {local(
                  newAgentCount +
                    " 个智能体立即加入 · " +
                    invitedFriends.length +
                    " 位好友待邀请",
                  newAgentCount +
                    " agents join · " +
                    invitedFriends.length +
                    " friends to invite",
                )}
              </small>
              <Button onClick={cancelCreate} disabled={submitting}>
                {local("取消", "Cancel")}
              </Button>
              <Button
                type="primary"
                htmlType="submit"
                icon={<Plus size={16} />}
                disabled={!groupName.trim() || !groups.data || !validPreset}
                loading={submitting}
              >
                {local("创建群聊", "Create group chat")}
              </Button>
            </div>
          </Form>
        )}
      </Modal>
      {creating && agentDraftOpen && (
        <Modal
          title={local("创建智能体", "Create an agent")}
          open
          onCancel={() => setAgentDraftOpen(false)}
          footer={null}
        >
          <Form
            layout="vertical"
            onFinish={() => {
              if (
                !agentDraftName.trim() ||
                !agentDraftText.trim() ||
                nameConflict ||
                localAgents.length >= 8
              )
                return;
              setLocalAgents((prev) => [
                ...prev,
                {
                  id: makeRequestId(),
                  name: agentDraftName.trim(),
                  instructions: agentDraftText.trim(),
                },
              ]);
              setAgentDraftOpen(false);
            }}
          >
            <p>
              {local(
                "创建群聊时一并加入，只在这个群内可用。",
                "The agent is added when this group is created and is available only here.",
              )}
            </p>
            <Form.Item
              label={local("智能体名称", "Agent name")}
              htmlFor="draft-group-agent-name"
              required
            >
              <Input
                id="draft-group-agent-name"
                autoFocus
                maxLength={60}
                value={agentDraftName}
                onChange={(event) => setAgentDraftName(event.target.value)}
              />
            </Form.Item>
            <Form.Item
              label={local("工作说明", "Instructions")}
              htmlFor="draft-group-agent-text"
              required
            >
              <Input.TextArea
                id="draft-group-agent-text"
                maxLength={4000}
                rows={3}
                value={agentDraftText}
                onChange={(event) => setAgentDraftText(event.target.value)}
              />
            </Form.Item>
            {nameConflict && (
              <Alert
                type="warning"
                message={local(
                  "阵容里已经有同名智能体。",
                  "The roster already has an agent with that name.",
                )}
              />
            )}
            <Button
              type="primary"
              htmlType="submit"
              disabled={
                nameConflict || !agentDraftName.trim() || !agentDraftText.trim()
              }
            >
              {local("创建并选中", "Add to roster")}
            </Button>
          </Form>
        </Modal>
      )}
    </main>
  );
}
