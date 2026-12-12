import {
  Alert,
  Button,
  Card,
  Empty,
  Skeleton,
  Space,
  Tag,
  Typography,
} from "antd";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { request } from "../../api/request";
import { ApiResponseError } from "../../api/responseError";
import styles from "./ProjectTasks.module.css";

type Localize = (zh: string, en: string) => string;
type Status =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "interrupted"
  | "canceled";
type TaskListItem = {
  id: string;
  instruction: string;
  expert_id: string;
  status: Status;
  run_id: string;
  attempt: number;
  thread_id: string;
  queued_at: number;
};
type TaskPage = { items: TaskListItem[]; next_before: string | null };
type Run = {
  id: string;
  attempt: number;
  actor: string;
  retry_of: string | null;
  status: Status;
  queued_at: number;
  started_at: number | null;
  finished_at: number | null;
  result: string | null;
  error: string | null;
};
type TaskDetail = TaskListItem & {
  author: string;
  can_operate: boolean;
  session_id?: string;
  runs: Run[];
  attachments: {
    version_id: string;
    name: string;
    version: number;
    artifact_id: string | null;
    source_thread_id: string | null;
  }[];
  delivery: { format: "md" | "csv"; headers: string[] } | null;
};

export type ProjectTasksProps = {
  projectId: string;
  selectedTaskId?: string | null;
  onSelectTask: (id: string) => void;
  onOpenAssets: (artifactId?: string) => void;
  onOpenSession?: (id: string) => void;
};

const statuses: Record<Status, [string, string, string]> = {
  queued: ["排队中", "Queued", "default"],
  running: ["执行中", "Running", "processing"],
  succeeded: ["已完成", "Done", "success"],
  failed: ["失败", "Failed", "error"],
  interrupted: ["已中断", "Interrupted", "warning"],
  canceled: ["已取消", "Canceled", "default"],
};

const PAGE_SIZE = 20;
const tasksPath = (project: string) =>
  "/project-workbench/projects/" + encodeURIComponent(project) + "/tasks";

function threadPath(project: string, thread: string) {
  return "/projects?" + new URLSearchParams({ project, thread }).toString();
}

function statusTag(status: Status, local: Localize) {
  const [zh, en, color] = statuses[status] ?? [
    "未知状态",
    "Unknown",
    "default",
  ];
  return <Tag color={color}>{local(zh, en)}</Tag>;
}

function statusOnly(task: TaskDetail): TaskListItem {
  const {
    id,
    instruction,
    expert_id,
    status,
    run_id,
    attempt,
    thread_id,
    queued_at,
  } = task;
  return {
    id,
    instruction,
    expert_id,
    status,
    run_id,
    attempt,
    thread_id,
    queued_at,
  };
}

function isAccessError(error: unknown) {
  return (
    error instanceof ApiResponseError && [401, 403, 404].includes(error.status)
  );
}

function describeError(error: unknown, local: Localize) {
  if (isAccessError(error))
    return local(
      "此任务不存在，或你没有访问权限。",
      "This task could not be found or you don't have access.",
    );
  if (error instanceof ApiResponseError && error.status === 409)
    return local(
      "执行状态已更新，请查看最新记录。",
      "The run changed. Check the latest record.",
    );
  if (error instanceof ApiResponseError && error.message === "storage_limit")
    return local(
      "项目的文件容量已满，暂时无法归档。",
      "Project file storage is full; this result cannot be archived.",
    );
  return local(
    "暂时无法完成，请重试。",
    "This couldn't be completed. Try again.",
  );
}

function readableRunError(code: string, local: Localize) {
  const errors: Record<string, [string, string]> = {
    interrupted: ["任务被中断，可按权限重试。", "The run was interrupted."],
    expert_unavailable: [
      "该智能体暂不可用。",
      "This agent is temporarily unavailable.",
    ],
    user_unavailable: [
      "发起人账号不可用。",
      "The requesting account is unavailable.",
    ],
    quota_exceeded: [
      "发起人的模型额度不足。",
      "The requester's model quota was exceeded.",
    ],
    model_unavailable: ["没有可用的模型。", "No model is available."],
    timeout: ["执行超时。", "The run timed out."],
    empty_result: [
      "模型没有返回有效文本。",
      "The model returned no usable text.",
    ],
  };
  const [zh, en] = errors[code] ?? ["执行失败。", "The run failed."];
  return local(zh, en);
}

function useScope() {
  const controller = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    const current = new AbortController();
    controller.current = current;
    return () => current.abort();
  }, []);
  return controller;
}

function TaskDetails({
  projectId,
  taskId,
  locale,
  local,
  onUpdate,
  onOpenAssets,
  onOpenSession,
}: {
  projectId: string;
  taskId: string;
  locale: string;
  local: Localize;
  onUpdate: (task: TaskDetail) => void;
  onOpenAssets: ProjectTasksProps["onOpenAssets"];
  onOpenSession: ProjectTasksProps["onOpenSession"];
}) {
  const path = tasksPath(projectId) + "/" + encodeURIComponent(taskId);
  const [task, setTask] = useState<TaskDetail | null>(null);
  const [readError, setReadError] = useState<unknown>();
  const [actionError, setActionError] = useState<unknown>();
  const [notice, setNotice] = useState<"retry" | "cancel" | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const actionScope = useScope();
  const operation = useRef(false);
  const operationVersion = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let loading = false;
    const load = async () => {
      if (loading || operation.current || signal.aborted) return;
      loading = true;
      const version = operationVersion.current;
      const isCurrent = () =>
        !signal.aborted &&
        !operation.current &&
        operationVersion.current === version;
      try {
        const current = await request<TaskDetail>(path, {
          signal,
          cache: "no-store",
        });
        if (isCurrent()) {
          setReadError(undefined);
          setTask(current);
          onUpdate(current);
        }
      } catch (error) {
        if (isCurrent()) {
          if (isAccessError(error)) controller.abort();
          setTask(null);
          setReadError(error);
        }
      } finally {
        loading = false;
      }
    };
    void load();
    const timer = setInterval(() => {
      if (!document.hidden) void load();
    }, 5000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [path, revision, onUpdate]);

  const runAction = async (
    action: "retry" | "cancel" | "artifacts",
    run: Run,
  ) => {
    const signal = actionScope.current?.signal;
    if (!signal || signal.aborted || operation.current || !task || readError)
      return;
    if (action === "artifacts") {
      if (run.status !== "succeeded" || !run.result) return;
    } else if (
      !task.can_operate ||
      run.id !== task.run_id ||
      (action === "retry"
        ? !["failed", "interrupted"].includes(run.status)
        : run.status !== "queued")
    ) {
      return;
    }
    operation.current = true;
    operationVersion.current += 1;
    setBusy(run.id + ":" + action);
    setActionError(undefined);
    setNotice(null);
    try {
      const result = await request<{ id?: string }>(path + "/" + action, {
        method: "POST",
        body: JSON.stringify({ run_id: run.id }),
        signal,
      });
      if (signal.aborted) return;
      if (action === "artifacts") {
        if (!result.id) throw new Error("Missing artifact ID");
        onOpenAssets(result.id);
      } else {
        setNotice(action);
      }
    } catch (error) {
      if (!signal.aborted) setActionError(error);
    } finally {
      operation.current = false;
      if (!signal.aborted) {
        // Never re-enable an operation against the previous run after a
        // response loss, state conflict or completed mutation.
        setTask(null);
        setBusy(null);
        setRevision((value) => value + 1);
      }
    }
  };

  const time = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const date = (value: number | null) =>
    value == null ? "—" : time.format(value * 1000);

  return (
    <section
      className={styles.detail}
      aria-label={local("任务详情", "Task details")}
    >
      <Typography.Title level={4}>
        {local("任务详情", "Task details")}
      </Typography.Title>
      {readError !== undefined && (
        <Alert
          type="error"
          showIcon
          message={describeError(readError, local)}
          action={
            <Button
              size="small"
              onClick={() => setRevision((value) => value + 1)}
            >
              {local("重新加载", "Reload")}
            </Button>
          }
        />
      )}
      {actionError !== undefined && (
        <Alert
          type="error"
          showIcon
          message={describeError(actionError, local)}
        />
      )}
      {notice && (
        <Alert
          type="success"
          showIcon
          message={
            notice === "retry"
              ? local("已加入重试队列。", "Retry queued.")
              : local("已取消排队。", "Queue entry canceled.")
          }
        />
      )}
      {!task && readError === undefined && (
        <Skeleton active paragraph={{ rows: 3 }} />
      )}
      {task && (
        <>
          <Card size="small">
            <div className={styles.summary}>
              <div className={styles.body}>{task.instruction}</div>
              <Space wrap>
                {statusTag(task.status, local)}
                <Typography.Text type="secondary">
                  @{task.expert_id} · {local("派单人", "Requested by")}:{" "}
                  {task.author}
                </Typography.Text>
                <Link to={threadPath(projectId, task.thread_id)}>
                  {local("查看原讨论", "View original discussion")}
                </Link>
                {task.session_id && onOpenSession && (
                  <Button
                    type="link"
                    size="small"
                    onClick={() => {
                      if (task.session_id) onOpenSession(task.session_id);
                    }}
                  >
                    {local("查看智能体会话", "View agent session")}
                  </Button>
                )}
              </Space>
              {task.attachments.length > 0 && (
                <div>
                  <Typography.Text strong>
                    {local("引用资料版本", "Referenced versions")}
                  </Typography.Text>
                  <ul className={styles.sources}>
                    {task.attachments.map((attachment) => (
                      <li key={attachment.version_id}>
                        {attachment.name} · v{attachment.version}
                        {attachment.artifact_id && (
                          <Button
                            type="link"
                            size="small"
                            onClick={() =>
                              onOpenAssets(attachment.artifact_id ?? undefined)
                            }
                          >
                            {local("查看来源成果", "View source artifact")}
                          </Button>
                        )}
                        {attachment.source_thread_id && (
                          <>
                            {" · "}
                            <Link
                              to={threadPath(
                                projectId,
                                attachment.source_thread_id,
                              )}
                            >
                              {local("来源讨论", "Source discussion")}
                            </Link>
                          </>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {task.delivery && (
                <Typography.Text type="secondary">
                  {local("交付格式", "Delivery format")}:{" "}
                  {task.delivery.format.toUpperCase()}
                  {task.delivery.headers.length > 0 &&
                    " · " + task.delivery.headers.join(", ")}
                </Typography.Text>
              )}
            </div>
          </Card>
          <Typography.Title level={5}>
            {local("执行记录", "Execution history")}
          </Typography.Title>
          <ol
            className={styles.runs}
            aria-label={local("任务运行记录", "Task runs")}
          >
            {task.runs.map((run) => {
              const isLatest = run.id === task.run_id;
              const retry =
                isLatest &&
                task.can_operate &&
                ["failed", "interrupted"].includes(run.status);
              const cancel =
                isLatest && task.can_operate && run.status === "queued";
              const source = task.runs.find(
                (candidate) => candidate.id === run.retry_of,
              );
              return (
                <li className={styles.run} key={run.id}>
                  <Space wrap>
                    <Typography.Text strong>
                      {local(
                        `第 ${run.attempt} 次执行`,
                        `Attempt ${run.attempt}`,
                      )}
                    </Typography.Text>
                    {statusTag(run.status, local)}
                    {isLatest && <Tag>{local("最新", "Latest")}</Tag>}
                  </Space>
                  <Typography.Text type="secondary">
                    {local("发起人", "Started by")}: {run.actor}
                    {source &&
                      local(
                        ` · 重试自第 ${source.attempt} 次执行`,
                        ` · Retry of attempt ${source.attempt}`,
                      )}
                  </Typography.Text>
                  <dl className={styles.timestamps}>
                    <div>
                      <dt>{local("排队", "Queued")}</dt>
                      <dd>{date(run.queued_at)}</dd>
                    </div>
                    <div>
                      <dt>{local("开始", "Started")}</dt>
                      <dd>{date(run.started_at)}</dd>
                    </div>
                    <div>
                      <dt>{local("结束", "Finished")}</dt>
                      <dd>{date(run.finished_at)}</dd>
                    </div>
                  </dl>
                  {run.error && (
                    <Typography.Text type="secondary">
                      {readableRunError(run.error, local)}
                    </Typography.Text>
                  )}
                  {run.result && (
                    <div className={styles.body}>{run.result}</div>
                  )}
                  <Space wrap>
                    {retry && (
                      <Button
                        disabled={busy !== null}
                        loading={busy === run.id + ":retry"}
                        onClick={() => void runAction("retry", run)}
                      >
                        {local("重试执行", "Retry run")}
                      </Button>
                    )}
                    {cancel && (
                      <Button
                        disabled={busy !== null}
                        loading={busy === run.id + ":cancel"}
                        onClick={() => void runAction("cancel", run)}
                      >
                        {local("取消排队", "Cancel queued run")}
                      </Button>
                    )}
                    {run.status === "succeeded" && run.result && (
                      <Button
                        disabled={busy !== null}
                        loading={busy === run.id + ":artifacts"}
                        onClick={() => void runAction("artifacts", run)}
                      >
                        {local("归档成果", "Archive result")}
                      </Button>
                    )}
                  </Space>
                </li>
              );
            })}
          </ol>
        </>
      )}
    </section>
  );
}

function TasksForProject({
  projectId,
  selectedTaskId,
  onSelectTask,
  onOpenAssets,
  onOpenSession,
}: ProjectTasksProps) {
  const { i18n } = useTranslation();
  const zh = i18n.language?.toLowerCase().startsWith("zh");
  const locale = zh ? "zh-CN" : "en";
  const local: Localize = (chinese, english) => (zh ? chinese : english);
  const [page, setPage] = useState<TaskPage | null>(null);
  const [error, setError] = useState<unknown>();
  const [loading, setLoading] = useState(false);
  const listScope = useScope();
  const pending = useRef<AbortSignal | null>(null);
  const path = tasksPath(projectId);

  const load = useCallback(
    async (before: string | null) => {
      const signal = listScope.current?.signal;
      if (!signal || signal.aborted || pending.current === signal) return;
      pending.current = signal;
      setLoading(true);
      setError(undefined);
      const query = new URLSearchParams({ limit: String(PAGE_SIZE) });
      if (before) query.set("before", before);
      try {
        const fresh = await request<TaskPage>(path + "?" + query.toString(), {
          signal,
          cache: "no-store",
        });
        if (!signal.aborted) {
          setPage((previous) => {
            if (!before || !previous) return fresh;
            const seen = new Set(previous.items.map((task) => task.id));
            return {
              items: [
                ...previous.items,
                ...fresh.items.filter((task) => !seen.has(task.id)),
              ],
              next_before: fresh.next_before,
            };
          });
        }
      } catch (failure) {
        if (!signal.aborted) {
          if (!before || isAccessError(failure)) setPage(null);
          setError(failure);
        }
      } finally {
        if (pending.current === signal) pending.current = null;
        if (!signal.aborted) setLoading(false);
      }
    },
    [listScope, path],
  );

  useEffect(() => {
    void load(null);
  }, [load]);

  const update = useCallback((current: TaskDetail) => {
    setPage(
      (previous) =>
        previous && {
          ...previous,
          items: previous.items.map((item) =>
            item.id === current.id ? statusOnly(current) : item,
          ),
        },
    );
  }, []);

  return (
    <section className={styles.panel}>
      <div className={styles.header}>
        <Typography.Title level={4}>
          {local("项目任务", "Project tasks")}
        </Typography.Title>
        <Button size="small" disabled={loading} onClick={() => void load(null)}>
          {local("刷新任务列表", "Refresh task list")}
        </Button>
      </div>
      {error !== undefined && (
        <Alert
          showIcon
          type="error"
          message={
            isAccessError(error)
              ? local(
                  "项目任务不可见，或你没有访问权限。",
                  "Project tasks could not be found or you don't have access.",
                )
              : describeError(error, local)
          }
        />
      )}
      {!page && error === undefined && (
        <Skeleton active paragraph={{ rows: 3 }} />
      )}
      {(page || (selectedTaskId && !isAccessError(error))) && (
        <div className={styles.grid}>
          {page && (
            <div className={styles.list}>
              {page.items.length === 0 && (
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description={local("还没有任务。", "No tasks yet.")}
                />
              )}
              <ul aria-label={local("任务列表", "Task list")}>
                {page.items.map((item) => (
                  <li key={item.id}>
                    <Button
                      type={selectedTaskId === item.id ? "primary" : "default"}
                      aria-current={
                        selectedTaskId === item.id ? "true" : undefined
                      }
                      block
                      className={styles.task}
                      onClick={() => onSelectTask(item.id)}
                    >
                      {item.instruction}
                    </Button>
                    <div className={styles.taskMeta}>
                      {statusTag(item.status, local)}
                      <Typography.Text type="secondary">
                        @{item.expert_id}
                      </Typography.Text>
                    </div>
                  </li>
                ))}
              </ul>
              {page.next_before && (
                <Button
                  loading={loading}
                  onClick={() => void load(page.next_before)}
                >
                  {local("加载更多任务", "Load more tasks")}
                </Button>
              )}
            </div>
          )}
          {selectedTaskId ? (
            <TaskDetails
              key={selectedTaskId}
              projectId={projectId}
              taskId={selectedTaskId}
              local={local}
              locale={locale}
              onUpdate={update}
              onOpenAssets={onOpenAssets}
              onOpenSession={onOpenSession}
            />
          ) : (
            page &&
            page.items.length > 0 && (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={local(
                  "选择一个任务查看执行记录。",
                  "Select a task to view its execution history.",
                )}
              />
            )
          )}
        </div>
      )}
    </section>
  );
}

export default function ProjectTasks(props: ProjectTasksProps) {
  // On a project switch, neither an old task list nor an in-flight mutation
  // may be committed into the newly selected group's view.
  return <TasksForProject key={props.projectId} {...props} />;
}
