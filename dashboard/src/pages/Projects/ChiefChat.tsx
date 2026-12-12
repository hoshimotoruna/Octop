import { useEffect, useRef, useState } from "react";
import {
  Alert,
  Button,
  Card,
  Empty,
  Input,
  Popconfirm,
  Select,
  Space,
  Spin,
  Tag,
  Typography,
} from "antd";
import { Link, useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { request } from "../../api/request";
import { ApiResponseError } from "../../api/responseError";
import styles from "./ChiefChat.module.css";

const root = "/project-workbench/projects";
const conversation = "/chief/conversation";
const plansPath = "/chief/plans";
type Copy = (zh: string, en: string) => string;
type Project = { id: string; name: string; role: "owner" | "member" };
type Message = {
  id: string;
  role: "user" | "assistant";
  content: string;
  created_at: number;
};
type History = { messages: Message[] };
type PlanSummary = {
  id: string;
  goal: string;
  revision: number;
  status: "draft" | "dispatched";
  goal_id: string | null;
  thread_id: string | null;
};
type Assignment = {
  expert_id: string;
  instruction: string;
  version_ids: string[];
  delivery: { format: "md" | "csv"; headers?: string[] };
};
type Plan = PlanSummary & { source_ids: string[]; assignments: Assignment[] };
type Source = { value: string; label: string };
type ProjectFile = {
  name: string;
  versions: { id: string; version: number; is_text: boolean }[];
};
type Artifact = { version_id: string; name: string; review_state: string };
type Expert = { id: string; name?: string };

function sendJson<T>(path: string, data: unknown, method = "POST") {
  return request<T>(path, { method, body: JSON.stringify(data) });
}

function queryLink(id: string, thread?: string | null) {
  const query = new URLSearchParams({ project: id });
  if (thread) query.set("thread", thread);
  return `/projects?${query}`;
}

function failure(error: unknown, copy: Copy): string {
  if (error instanceof ApiResponseError) {
    if (error.status === 403)
      return copy(
        "只有项目管理员能和助理对话。",
        "Only the project owner can talk to the assistant.",
      );
    if (error.status === 404)
      return copy(
        "找不到项目或功能不可用。请确认已安装 0.8 版工作台。",
        "Project or feature unavailable. Check that Workbench 0.8 is installed.",
      );
    if (error.status === 409)
      return copy(
        "记录已更新。请重新打开草稿或刷新对话后再试。",
        "This record has changed. Reopen the draft or refresh the conversation.",
      );
    if (error.status === 429)
      return copy(
        "模型额度不足或请求过多，请稍后再试。",
        "Model quota or rate limit reached. Try again later.",
      );
  }
  return copy(
    "没能完成这一步。请检查资料、已启用智能体和模型配置，再重试。",
    "Could not complete this step. Check the sources, enabled experts, and model configuration, then retry.",
  );
}

function newRequestId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
}

function ChiefConversation({ id, copy }: { id: string; copy: Copy }) {
  const prefix = `${root}/${encodeURIComponent(id)}`;
  const [history, setHistory] = useState<Message[]>([]);
  const [historyReady, setHistoryReady] = useState(false);
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<unknown>(null);
  const [auxProblem, setAuxProblem] = useState(false);
  const [reload, setReload] = useState(0);
  const [input, setInput] = useState("");
  const [goal, setGoal] = useState("");
  const [sourceIds, setSourceIds] = useState<string[]>([]);
  const [sources, setSources] = useState<Source[]>([]);
  const [experts, setExperts] = useState<Source[]>([]);
  const [drafts, setDrafts] = useState<PlanSummary[]>([]);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [edited, setEdited] = useState<Assignment[]>([]);
  const [editedGoal, setEditedGoal] = useState("");
  const attempt = useRef<{ key: string; id: string } | null>(null);
  const sending = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    const get = <T,>(path: string) =>
      request<T>(path, { signal: controller.signal });
    setHistoryReady(false);
    void get<History>(prefix + conversation)
      .then((data) => {
        if (!controller.signal.aborted) {
          setHistory(data.messages);
          setHistoryReady(true);
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setProblem(error);
      });
    void Promise.allSettled([
      get<ProjectFile[]>(prefix + "/files"),
      get<Artifact[]>(prefix + "/artifacts"),
      get<{
        expert_ids: string[];
        project_agents?: { id: string; name: string }[];
      }>(prefix),
      get<Expert[]>("/experts"),
      get<PlanSummary[]>(prefix + plansPath),
    ]).then(([files, artifacts, project, catalog, saved]) => {
      if (controller.signal.aborted) return;
      const versions =
        files.status === "fulfilled"
          ? files.value.flatMap((file) =>
              file.versions
                .filter((version) => version.is_text)
                .map((version) => ({
                  value: version.id,
                  label: `${file.name} · v${version.version}`,
                })),
            )
          : [];
      const outputs =
        artifacts.status === "fulfilled"
          ? artifacts.value
              .filter((output) => output.review_state === "accepted")
              .map((output) => ({
                value: output.version_id,
                label: output.name,
              }))
          : [];
      setSources([...versions, ...outputs]);
      const names = new Map(
        catalog.status === "fulfilled"
          ? catalog.value.map((item) => [item.id, item.name])
          : [],
      );
      if (project.status === "fulfilled") {
        for (const item of project.value.project_agents ?? []) {
          names.set(item.id, item.name);
        }
      }
      setExperts(
        project.status === "fulfilled"
          ? project.value.expert_ids.map((value) => ({
              value,
              label: names.get(value) || value,
            }))
          : [],
      );
      if (saved.status === "fulfilled") setDrafts(saved.value);
      setAuxProblem(
        [files, artifacts, project, saved].some(
          (item) => item.status !== "fulfilled",
        ),
      );
    });
    return () => controller.abort();
  }, [prefix, reload]);

  async function run(operation: () => Promise<void>) {
    if (sending.current) return;
    sending.current = true;
    setPending(true);
    setProblem(null);
    try {
      await operation();
    } catch (error) {
      setProblem(error);
    } finally {
      sending.current = false;
      setPending(false);
    }
  }

  function displayPlan(next: Plan) {
    setPlan(next);
    setEdited(next.assignments);
    setEditedGoal(next.goal);
    setDrafts((previous) => [
      next,
      ...previous.filter((item) => item.id !== next.id),
    ]);
  }

  async function send() {
    const message = input.trim();
    if (!message) return;
    await run(async () => {
      const key = JSON.stringify([message, sourceIds]);
      if (attempt.current?.key !== key)
        attempt.current = { key, id: newRequestId() };
      const data = await sendJson<History>(prefix + conversation, {
        message,
        source_ids: sourceIds,
        request_id: attempt.current.id,
      });
      attempt.current = null;
      setHistory(data.messages);
      setInput("");
      if (!goal.trim()) setGoal(message.slice(0, 1200));
    });
  }

  const currentPlanPath =
    plan && `${prefix}${plansPath}/${encodeURIComponent(plan.id)}`;
  const editable = Boolean(plan?.status === "draft" && !plan.goal_id);
  const dirty = Boolean(
    plan &&
      (editedGoal !== plan.goal ||
        JSON.stringify(edited) !== JSON.stringify(plan.assignments)),
  );
  const valid =
    editedGoal.trim() &&
    edited.every((item) => item.instruction.trim() && item.expert_id);
  const available =
    plan?.source_ids.map(
      (value) =>
        sources.find((entry) => entry.value === value) ?? {
          value,
          label: value,
        },
    ) ?? [];

  return (
    <div className={styles.columns}>
      <Card title={copy("和助理对话", "Talk to the assistant")}>
        {problem !== null && (
          <Alert
            className={styles.notice}
            showIcon
            type="error"
            message={failure(problem, copy)}
            action={
              <Button
                onClick={() => {
                  setProblem(null);
                  setReload((n) => n + 1);
                }}
              >
                {copy("重新加载", "Reload")}
              </Button>
            }
          />
        )}
        {auxProblem && (
          <Alert
            className={styles.notice}
            showIcon
            type="warning"
            message={copy(
              "部分资料、智能体或草稿列表暂不可用。",
              "Some sources, experts, or drafts could not be loaded.",
            )}
          />
        )}
        {!historyReady && problem === null ? <Spin /> : null}
        {historyReady && !history.length && (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={copy(
              "告诉助理你的目标，它会和你一起梳理。",
              "Tell the assistant your goal and work through it together.",
            )}
          />
        )}
        <div
          className={styles.messages}
          role="log"
          aria-label={copy("助理对话记录", "Assistant chat history")}
        >
          {history.map((message) => (
            <div
              key={message.id}
              className={styles.message}
              data-chief-role={message.role}
            >
              <Typography.Text strong>
                {message.role === "user"
                  ? copy("你", "You")
                  : copy("助理", "Assistant")}
              </Typography.Text>
              <div className={styles.messageBody}>{message.content}</div>
            </div>
          ))}
        </div>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
          className={styles.composer}
        >
          <Typography.Text type="secondary">
            {copy(
              "助理只读取当前对话和你这次选中的资料，不会自行派单。",
              "The assistant sees this conversation and the sources selected for this request. It never dispatches automatically.",
            )}
          </Typography.Text>
          <Select
            mode="multiple"
            maxCount={3}
            allowClear
            value={sourceIds}
            onChange={setSourceIds}
            options={sources}
            disabled={pending}
            placeholder={copy(
              "可选：选择资料版本",
              "Optional: select source versions",
            )}
            aria-label={copy("选择资料版本", "Select source versions")}
          />
          <Input.TextArea
            value={input}
            onChange={(event) => setInput(event.target.value)}
            disabled={pending}
            aria-label={copy("给助理的消息", "Message for the assistant")}
            maxLength={1600}
            rows={3}
          />
          <Button
            type="primary"
            htmlType="submit"
            loading={pending}
            disabled={!historyReady || !input.trim()}
          >
            {copy("发送给助理", "Send to the assistant")}
          </Button>
        </form>
      </Card>
      <div className={styles.plans}>
        <Card title={copy("分工草稿", "Assignment draft")}>
          <Space direction="vertical" className={styles.full}>
            <Typography.Text type="secondary">
              {copy(
                "生成时会参考上述对话和当前选中的资料。生成草稿不会派单。",
                "Drafting uses this conversation and the currently selected sources. It does not dispatch tasks.",
              )}
            </Typography.Text>
            <Input.TextArea
              aria-label={copy("分工目标", "Assignment goal")}
              value={goal}
              maxLength={1200}
              onChange={(event) => setGoal(event.target.value)}
              disabled={pending}
              rows={2}
            />
            <Button
              disabled={
                pending || !historyReady || !goal.trim() || experts.length === 0
              }
              onClick={() =>
                void run(async () => {
                  displayPlan(
                    await sendJson<Plan>(prefix + "/chief/suggest", {
                      goal: goal.trim(),
                      source_ids: sourceIds,
                      include_conversation: true,
                    }),
                  );
                })
              }
            >
              {copy("生成分工草稿", "Generate assignment draft")}
            </Button>
            {!experts.length && (
              <Typography.Text type="secondary">
                {copy(
                  "生成前，请先在群聊启用一位智能体。",
                  "Enable an expert in the group first.",
                )}
              </Typography.Text>
            )}
            {drafts.length > 0 && (
              <Select
                options={drafts.map((item) => ({
                  value: item.id,
                  label: `${item.goal} · v${item.revision}`,
                }))}
                value={plan?.id}
                disabled={pending}
                aria-label={copy("已保存的分工", "Saved assignments")}
                placeholder={copy(
                  "打开已保存的分工",
                  "Open a saved assignment",
                )}
                onChange={(value) =>
                  void run(async () =>
                    displayPlan(
                      await request<Plan>(
                        `${prefix}${plansPath}/${encodeURIComponent(value)}`,
                      ),
                    ),
                  )
                }
              />
            )}
          </Space>
        </Card>
        {plan && (
          <Card
            title={copy("当前分工", "Current assignments")}
            extra={<Tag>v{plan.revision}</Tag>}
          >
            <Space direction="vertical" className={styles.full}>
              <Input
                value={editedGoal}
                maxLength={1200}
                onChange={(event) => setEditedGoal(event.target.value)}
                disabled={!editable || pending}
                aria-label={copy("编辑分工目标", "Edit assignment goal")}
              />
              {edited.map((item, index) => {
                function change(patch: Partial<Assignment>) {
                  setEdited((previous) =>
                    previous.map((entry, pos) =>
                      pos === index ? { ...entry, ...patch } : entry,
                    ),
                  );
                }
                const options = experts.some(
                  (entry) => entry.value === item.expert_id,
                )
                  ? experts
                  : [
                      ...experts,
                      {
                        value: item.expert_id,
                        label: item.expert_id,
                        disabled: true,
                      },
                    ];
                return (
                  <div className={styles.assignment} key={index}>
                    <Select
                      value={item.expert_id}
                      options={options}
                      onChange={(expert_id) => change({ expert_id })}
                      disabled={!editable || pending}
                      aria-label={copy(
                        `第 ${index + 1} 项智能体`,
                        `Expert for assignment ${index + 1}`,
                      )}
                    />
                    <Input.TextArea
                      value={item.instruction}
                      maxLength={2200}
                      rows={2}
                      disabled={!editable || pending}
                      onChange={(event) =>
                        change({ instruction: event.target.value })
                      }
                      aria-label={copy(
                        `第 ${index + 1} 项说明`,
                        `Instructions for assignment ${index + 1}`,
                      )}
                    />
                    {available.length > 0 && (
                      <Select
                        mode="multiple"
                        options={available}
                        value={item.version_ids}
                        onChange={(version_ids) => change({ version_ids })}
                        disabled={!editable || pending}
                        aria-label={copy(
                          `第 ${index + 1} 项资料`,
                          `Sources for assignment ${index + 1}`,
                        )}
                      />
                    )}
                    <Typography.Text type="secondary">
                      {copy("交付格式：", "Delivery: ")}
                      {item.delivery.format.toUpperCase()}
                    </Typography.Text>
                  </div>
                );
              })}
              {editable && currentPlanPath && (
                <Space wrap>
                  <Button
                    disabled={pending || !dirty || !valid}
                    onClick={() =>
                      void run(async () =>
                        displayPlan(
                          await sendJson<Plan>(
                            currentPlanPath,
                            {
                              goal: editedGoal.trim(),
                              assignments: edited,
                              revision: plan.revision,
                            },
                            "PUT",
                          ),
                        ),
                      )
                    }
                  >
                    {copy("保存修改", "Save changes")}
                  </Button>
                  <Popconfirm
                    title={copy(
                      "确认将当前分工派到项目群？",
                      "Dispatch this revision to the group?",
                    )}
                    okText={copy("确认派单", "Dispatch")}
                    cancelText={copy("取消", "Cancel")}
                    onConfirm={() =>
                      run(async () =>
                        displayPlan(
                          await sendJson<Plan>(currentPlanPath + "/confirm", {
                            revision: plan.revision,
                          }),
                        ),
                      )
                    }
                  >
                    <Button type="primary" disabled={pending || dirty}>
                      {copy("确认并派单", "Confirm and dispatch")}
                    </Button>
                  </Popconfirm>
                </Space>
              )}
              {plan.goal_id && (
                <Typography.Text type="secondary">
                  {copy(
                    "此分工由分阶段 Goal 管理。",
                    "This draft belongs to a staged Goal.",
                  )}
                </Typography.Text>
              )}
              {plan.thread_id && (
                <Link to={queryLink(id, plan.thread_id)}>
                  {copy("查看原讨论", "Open group discussion")}
                </Link>
              )}
            </Space>
          </Card>
        )}
      </div>
    </div>
  );
}

export default function ChiefChatPage() {
  const { i18n } = useTranslation();
  const zh = (i18n.resolvedLanguage ?? i18n.language ?? "en").startsWith("zh");
  const copy: Copy = (chinese, english) => (zh ? chinese : english);
  const [query, setQuery] = useSearchParams();
  const project = query.get("project") || "";
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [problem, setProblem] = useState<unknown>(null);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void request<Project[]>(root, { signal: controller.signal })
      .then((data) => {
        if (!controller.signal.aborted)
          setProjects(data.filter((item) => item.role === "owner"));
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setProblem(error);
      });
    return () => controller.abort();
  }, [reload]);
  const selected = projects?.find((item) => item.id === project);
  return (
    <main className={styles.page}>
      <div className={styles.header}>
        <Typography.Title level={3}>
          {copy("助理", "Assistant")}
        </Typography.Title>
        <Select
          className={styles.project}
          value={selected?.id}
          options={projects?.map((item) => ({
            value: item.id,
            label: item.name,
          }))}
          aria-label={copy("选择项目", "Choose project")}
          placeholder={copy("选择你管理的项目", "Choose a project you own")}
          onChange={(value) => setQuery({ project: value })}
        />
        <Link to={selected ? queryLink(selected.id) : "/projects?new=1"}>
          {selected
            ? copy("返回群聊", "Back to group chat")
            : copy("新建群聊", "New group chat")}
        </Link>
        {selected && (
          <Link to={queryLink(selected.id) + "&view=plans"}>
            {copy("查看项目分工", "View project plans")}
          </Link>
        )}
      </div>
      {problem !== null ? (
        <Alert
          showIcon
          type="error"
          message={failure(problem, copy)}
          action={
            <Button
              onClick={() => {
                setProblem(null);
                setReload((n) => n + 1);
              }}
            >
              {copy("重试", "Retry")}
            </Button>
          }
        />
      ) : null}
      {!projects && problem === null ? <Spin /> : null}
      {projects && !selected ? (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={
            project
              ? copy(
                  "此项目不可用，或你不是项目管理员。",
                  "This project is unavailable or you are not its owner.",
                )
              : copy(
                  "先选择一个你管理的项目。",
                  "Choose a project you own to begin.",
                )
          }
        />
      ) : null}
      {selected && (
        <ChiefConversation key={selected.id} id={selected.id} copy={copy} />
      )}
    </main>
  );
}
