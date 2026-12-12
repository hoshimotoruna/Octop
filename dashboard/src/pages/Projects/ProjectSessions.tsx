import { Alert, Button, Card, Empty, Space, Spin, Tag, Typography } from "antd";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { request } from "../../api/request";
import { ApiResponseError } from "../../api/responseError";
import styles from "./ProjectSessions.module.css";

type SessionSummary = {
  id: string;
  thread_id: string;
  expert_id: string;
  topic: string;
  task_count: number;
};
type Entry = {
  id: string;
  instruction: string;
  status:
    | "queued"
    | "running"
    | "succeeded"
    | "failed"
    | "interrupted"
    | "canceled";
  result: string | null;
  attempt: number;
};
type Session = Omit<SessionSummary, "task_count"> & { entries: Entry[] };
type Copy = (zh: string, en: string) => string;
type Read<T> = { data?: T; error?: unknown };

type Props = {
  projectId: string;
  sessionId?: string | null;
  enabled: string[];
  expertLabels: Record<string, string>;
  onSelect: (id: string) => void;
  onContinue: (threadId: string, expertId: string) => void;
};

const statuses: Record<Entry["status"], [string, string, string]> = {
  queued: ["排队中", "Queued", "default"],
  running: ["执行中", "Running", "processing"],
  succeeded: ["已完成", "Done", "success"],
  failed: ["失败", "Failed", "error"],
  interrupted: ["已中断", "Interrupted", "warning"],
  canceled: ["已取消", "Canceled", "default"],
};

function useRead<T>(path: string, version: number): Read<T> {
  const [requestState, setState] = useState<Read<T>>({});
  useEffect(() => {
    const ctrl = new AbortController();
    void request<T>(path, { signal: ctrl.signal }).then(
      (data) => {
        if (!ctrl.signal.aborted) setState({ data });
      },
      (error: unknown) => {
        if (!ctrl.signal.aborted) setState({ error });
      },
    );
    return () => ctrl.abort();
  }, [path, version]);
  return requestState;
}

function retryAlert(error: unknown, copy: Copy, retry: () => void) {
  const unavailable =
    error instanceof ApiResponseError && [401, 403, 404].includes(error.status);
  return (
    <Alert
      showIcon
      type="error"
      message={
        unavailable
          ? copy(
              "会话不可用，或你没有访问权限。",
              "This session is unavailable or you don't have access.",
            )
          : copy("会话暂时加载失败。", "The session could not be loaded.")
      }
      action={
        <Button size="small" onClick={retry}>
          {copy("重试", "Retry")}
        </Button>
      }
    />
  );
}

function Detail({
  path,
  id,
  projectId,
  enabled,
  expertLabels,
  onContinue,
  copy,
}: Pick<Props, "projectId" | "enabled" | "expertLabels" | "onContinue"> & {
  path: string;
  id: string;
  copy: Copy;
}) {
  const [version, setVersion] = useState(0);
  const read = useRead<Session>(path + "/" + encodeURIComponent(id), version);
  if (read.error)
    return retryAlert(read.error, copy, () => setVersion((v) => v + 1));
  if (!read.data) return <Spin />;
  const session = read.data;
  const thread = new URLSearchParams({
    project: projectId,
    thread: session.thread_id,
  });
  return (
    <section
      aria-label={copy("会话详情", "Session details")}
      className={styles.detail}
    >
      <Typography.Title level={5}>
        {expertLabels[session.expert_id] ?? session.expert_id}
      </Typography.Title>
      <Typography.Paragraph className={styles.text}>
        {session.topic}
      </Typography.Paragraph>
      <Space wrap>
        <Link to={"/projects?" + thread.toString()}>
          {copy("查看原讨论", "View original discussion")}
        </Link>
        <Button
          type="primary"
          disabled={!enabled.includes(session.expert_id)}
          onClick={() => onContinue(session.thread_id, session.expert_id)}
        >
          {copy("在原讨论继续派单", "Draft a follow-up in the discussion")}
        </Button>
        <Button onClick={() => setVersion((v) => v + 1)}>
          {copy("刷新会话", "Refresh session")}
        </Button>
      </Space>
      <Typography.Text type="secondary">
        {copy(
          "续派会打开一条可编辑的回复，不会自动发送。",
          "Continuing opens an editable reply without sending it.",
        )}
      </Typography.Text>
      <ol
        aria-label={copy("会话任务记录", "Session task history")}
        className={styles.entries}
      >
        {session.entries.map((entry) => {
          const [zh, en, color] = statuses[entry.status] ?? [
            "未知状态",
            "Unknown",
            "default",
          ];
          const params = new URLSearchParams({
            project: projectId,
            view: "tasks",
            task: entry.id,
            thread: session.thread_id,
          });
          return (
            <li key={entry.id}>
              <Card size="small">
                <Space wrap>
                  <Tag color={color}>{copy(zh, en)}</Tag>
                  <Typography.Text type="secondary">
                    {copy(`第 ${entry.attempt} 次执行`, `Run ${entry.attempt}`)}
                  </Typography.Text>
                  <Link to={"/projects?" + params.toString()}>
                    {copy("查看任务", "View task")}
                  </Link>
                </Space>
                <p className={styles.text}>{entry.instruction}</p>
                {entry.result && (
                  <div className={styles.result}>{entry.result}</div>
                )}
              </Card>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function SessionsPanel(props: Props) {
  const { projectId, sessionId, onSelect, expertLabels } = props;
  const { i18n } = useTranslation();
  const copy: Copy = (zh, en) =>
    i18n.language?.toLowerCase().startsWith("zh") ? zh : en;
  const [version, setVersion] = useState(0);
  const path =
    "/project-workbench/projects/" +
    encodeURIComponent(projectId) +
    "/sessions";
  const read = useRead<SessionSummary[]>(path, version);
  return (
    <section
      aria-label={copy("智能体会话", "Agent sessions")}
      className={styles.panel}
    >
      <Typography.Title level={4}>
        {copy("智能体会话", "Agent sessions")}
      </Typography.Title>
      <Typography.Paragraph type="secondary">
        {copy(
          "同一位智能体在不同项目、不同讨论串里的会话分开保存。",
          "Each expert has a separate session for each project and discussion.",
        )}
      </Typography.Paragraph>
      {read.error ? (
        retryAlert(read.error, copy, () => setVersion((v) => v + 1))
      ) : !read.data ? (
        <Spin />
      ) : read.data.length === 0 ? (
        <Empty
          description={copy("还没有智能体会话", "No agent sessions yet")}
        />
      ) : (
        <nav
          className={styles.list}
          aria-label={copy("会话列表", "Session list")}
        >
          {read.data.map((item) => (
            <Button
              key={item.id}
              className={styles.item}
              type={sessionId === item.id ? "primary" : "default"}
              aria-current={sessionId === item.id ? "page" : undefined}
              onClick={() => onSelect(item.id)}
            >
              {expertLabels[item.expert_id] ?? item.expert_id} ·{" "}
              {item.topic.split("\n", 1)[0]} ·{" "}
              {copy(`${item.task_count} 项任务`, `${item.task_count} tasks`)}
            </Button>
          ))}
        </nav>
      )}
      {sessionId && !read.error && (
        <Detail
          key={sessionId}
          {...props}
          path={path}
          id={sessionId}
          copy={copy}
        />
      )}
    </section>
  );
}

export default function ProjectSessions(props: Props) {
  return <SessionsPanel key={props.projectId} {...props} />;
}
