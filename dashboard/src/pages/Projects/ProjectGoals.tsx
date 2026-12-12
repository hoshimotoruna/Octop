import {
  Alert,
  Button,
  Card,
  Checkbox,
  Empty,
  Input,
  Modal,
  Select,
  Skeleton,
  Space,
  Tag,
  Typography,
} from "antd";
import { Plus, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import {
  createProjectGoal,
  getGoalDraftOptions,
  getProjectGoal,
  getProjectGoals,
  runGoalAction,
  type GoalAction,
  type GoalDraftOption,
  type GoalStage,
  type GoalStageInput,
  type GoalStageTask,
  type GoalSummary,
  type ProjectGoal,
} from "../../api/modules/projectGoals";
import { ApiResponseError } from "../../api/responseError";
import styles from "./ProjectGoals.module.css";

type Local = (zh: string, en: string) => string;
type Role = "owner" | "member";
type Props = {
  projectId: string;
  role: Role;
  goalId?: string | null;
  onSelect: (id: string) => void;
};

type Read<T> = { data?: T; error?: unknown };
type StageForm = GoalStageInput & { key: number };
const maxStages = 4;

function goalError(error: unknown, local: Local) {
  if (error instanceof ApiResponseError) {
    switch (error.message) {
      case "goal_duplicate_plan":
        return local(
          "各阶段不能使用同一份草稿。",
          "Each stage must use a different draft.",
        );
      case "goal_plan_reserved":
      case "chief_already_dispatched":
        return local(
          "这份草稿已被其他目标使用或已派单，请更换草稿。",
          "The draft was reserved or dispatched. Choose another draft.",
        );
      case "chief_revision_conflict":
        return local(
          "草稿的版本已变更，请重新选择并核对新版。",
          "The draft revision changed. Select and review the new revision.",
        );
      case "chief_expert_not_enabled":
        return local(
          "草稿中有未启用的专家，请先更新专家或草稿。",
          "A draft expert is unavailable. Update the roster or draft.",
        );
      case "chief_source_not_selected":
        return local(
          "草稿的资料版本已不可用，请更新草稿。",
          "The draft's source versions are unavailable. Update the draft.",
        );
      case "goal_tasks_incomplete":
        return local(
          "本阶段任务还未全部成功。",
          "Not every task in this stage has succeeded.",
        );
      case "goal_artifacts_unapproved":
        return local(
          "本阶段缺少各任务本次执行的已验收成果。",
          "This stage is missing approved artifacts for the current runs.",
        );
      case "goal_wrong_stage":
      case "goal_inactive":
        return local(
          "目标状态已变更，请核对当前阶段后重试。",
          "The goal changed. Check the current stage and try again.",
        );
    }
    if ([401, 403, 404].includes(error.status))
      return local(
        "目标或草稿不存在，或你没有权限。",
        "The goal or draft is unavailable, or you don't have access.",
      );
    if (error.status === 422)
      return local(
        "请检查目标名称、草稿和验收标准。",
        "Check the title, drafts, and acceptance criteria.",
      );
  }
  return local(
    "暂时无法完成，请重试。",
    "This couldn't be completed. Try again.",
  );
}

function statusTag(
  status: GoalSummary["status"] | GoalStage["status"],
  local: Local,
) {
  const labels = {
    draft: ["草稿", "Draft", "default"],
    active: ["进行中", "In progress", "processing"],
    completed: ["已完成", "Completed", "success"],
    canceled: ["已停止", "Stopped", "default"],
    pending: ["未开始", "Not started", "default"],
    passed: ["已通过", "Passed", "success"],
  };
  const [zh, en, color] = labels[status];
  return <Tag color={color}>{local(zh, en)}</Tag>;
}

function taskTag(status: GoalStageTask["status"], local: Local) {
  const labels = {
    queued: ["排队中", "Queued", "default"],
    running: ["执行中", "Running", "processing"],
    succeeded: ["已完成", "Done", "success"],
    failed: ["失败", "Failed", "error"],
    interrupted: ["已中断", "Interrupted", "warning"],
    canceled: ["已取消", "Canceled", "default"],
  };
  const [zh, en, color] = labels[status];
  return <Tag color={color}>{local(zh, en)}</Tag>;
}

function reviewTag(state: GoalStageTask["review_state"], local: Local) {
  if (state === "accepted")
    return <Tag color="success">{local("已验收", "Approved")}</Tag>;
  if (state === "rejected")
    return <Tag color="error">{local("已退回", "Returned")}</Tag>;
  if (state === "pending")
    return <Tag color="processing">{local("待验收", "Awaiting review")}</Tag>;
  return null;
}

function actionTitle(action: GoalAction["kind"], local: Local) {
  if (action === "start") return local("启动第一阶段", "Start the first stage");
  if (action === "advance")
    return local("完成当前阶段", "Complete current stage");
  return local("停止目标", "Stop goal");
}

function actionHelp(
  action: GoalAction["kind"],
  local: Local,
  finalStage: boolean,
) {
  if (action === "start")
    return local(
      "确认后仅派发第一阶段，后续阶段不会自动开始。",
      "Only the first stage will be dispatched. Later stages will not start automatically.",
    );
  if (action === "cancel")
    return local(
      "确认后不会再派发后续阶段；已经派发的任务会保留，也不会被取消。",
      "Later stages will not be dispatched. Already-dispatched tasks will be kept and will not be canceled.",
    );
  return finalStage
    ? local(
        "确认最后阶段验收通过并完成目标。",
        "Confirm acceptance of the last stage and complete the goal.",
      )
    : local(
        "确认当前阶段验收通过并派发下一阶段。",
        "Confirm acceptance of this stage and dispatch the next stage.",
      );
}

function href(project: string, fields: Record<string, string>) {
  return "/projects?" + new URLSearchParams({ project, ...fields }).toString();
}

function StageCard({
  stage,
  project,
  local,
}: {
  stage: GoalStage;
  project: string;
  local: Local;
}) {
  return (
    <article
      className={styles.stage}
      aria-label={local("阶段 ", "Stage ") + stage.position}
    >
      <Card size="small">
        <div className={styles.stageContent}>
          <div className={styles.heading}>
            <Typography.Title level={5} className={styles.text}>
              {local("阶段 ", "Stage ")}
              {stage.position}：{stage.title}
            </Typography.Title>
            {statusTag(stage.status, local)}
          </div>
          <div className={styles.text}>
            <strong>{local("验收标准：", "Acceptance criteria: ")}</strong>
            {stage.criteria}
          </div>
          <Typography.Text type="secondary">
            {stage.require_artifacts
              ? local(
                  "每项任务都要有本次执行的已验收成果。",
                  "Each task needs an approved artifact from its current run.",
                )
              : local(
                  "不强制归档成果，任务成功后仍须管理员确认。",
                  "Artifacts are optional. The owner must still confirm after all tasks succeed.",
                )}
          </Typography.Text>
          <Space size={[12, 4]} wrap>
            <Link to={href(project, { view: "plans", plan: stage.plan_id })}>
              {local("查看 Chief 草稿", "View Chief draft")}
            </Link>
            <Typography.Text type="secondary">
              v{stage.plan_revision}
            </Typography.Text>
            {stage.thread_id && (
              <Link to={href(project, { thread: stage.thread_id })}>
                {local("原讨论串", "Original discussion")}
              </Link>
            )}
          </Space>
          {stage.tasks.length > 0 && (
            <ul className={styles.items}>
              {stage.tasks.map((task) => (
                <li key={task.task_id} className={styles.task}>
                  <div className={styles.text}>{task.instruction}</div>
                  <Space size={[8, 4]} wrap>
                    {taskTag(task.status, local)}
                    <Typography.Text type="secondary">
                      {local("第 ", "Run ")}
                      {task.attempt}
                      {local(" 次执行", "")}
                    </Typography.Text>
                    <Link
                      to={href(project, { view: "tasks", task: task.task_id })}
                    >
                      {local("查看任务", "View task")}
                    </Link>
                    {task.artifact_id ? (
                      <>
                        <Link
                          to={href(project, {
                            view: "assets",
                            artifact: task.artifact_id,
                          })}
                        >
                          {local("查看成果", "View artifact")}
                        </Link>
                        {reviewTag(task.review_state, local)}
                      </>
                    ) : (
                      stage.require_artifacts && (
                        <Typography.Text type="secondary">
                          {local(
                            "本次执行尚无归档成果",
                            "No artifact archived for this run",
                          )}
                        </Typography.Text>
                      )
                    )}
                  </Space>
                </li>
              ))}
            </ul>
          )}
          {stage.tasks.length === 0 && stage.task_plan.length > 0 && (
            <ul className={styles.items}>
              {stage.task_plan.map((task, index) => (
                <li key={task.expert_id + index} className={styles.text}>
                  <strong>{task.expert_id}：</strong>
                  {task.instruction}
                </li>
              ))}
            </ul>
          )}
          {stage.status === "passed" && stage.evidence.length > 0 && (
            <div className={styles.evidence}>
              <Typography.Text strong>
                {local("已记录验收凭据", "Recorded acceptance evidence")}
              </Typography.Text>
              <ul className={styles.items}>
                {stage.evidence.map((item, index) => (
                  <li key={item.run_id}>
                    <Space size={[8, 4]} wrap>
                      <Link
                        to={href(project, {
                          view: "tasks",
                          task: item.task_id,
                        })}
                      >
                        {local("验收任务 ", "Accepted task ")}
                        {index + 1}
                      </Link>
                      <code title={item.run_id}>
                        {item.run_id.slice(0, 12)}
                      </code>
                      {item.artifact_id && (
                        <Link
                          to={href(project, {
                            view: "assets",
                            artifact: item.artifact_id,
                          })}
                        >
                          {local("已验收成果", "Approved artifact")}
                        </Link>
                      )}
                    </Space>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </Card>
    </article>
  );
}

function mayExecute(
  action: GoalAction,
  goal: ProjectGoal | undefined,
  owner: boolean,
) {
  if (!owner || !goal?.can_manage) return false;
  if (action.kind === "start") return goal.status === "draft";
  if (action.kind === "cancel")
    return goal.status === "draft" || goal.status === "active";
  return (
    goal.status === "active" &&
    goal.current_stage === action.position &&
    Boolean(
      goal.stages.find((stage) => stage.position === action.position)
        ?.can_accept,
    )
  );
}

function GoalDetail({
  projectId,
  goalId,
  owner,
  local,
  version,
  changed,
}: {
  projectId: string;
  goalId: string;
  owner: boolean;
  local: Local;
  version: number;
  changed: () => void;
}) {
  const [data, setData] = useState<Read<ProjectGoal>>({});
  const [action, setAction] = useState<GoalAction>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [notice, setNotice] = useState("");
  const [refresh, setRefresh] = useState(0);
  const pending = useRef(false);
  const actionCtrl = useRef<AbortController | null>(null);
  const readCtrl = useRef<AbortController | null>(null);
  const goal = data.data;
  const active = goal?.status === "active";

  useEffect(() => {
    const ctrl = new AbortController();
    actionCtrl.current = ctrl;
    return () => ctrl.abort();
  }, []);

  useEffect(() => {
    let live = true;
    const load = async () => {
      if (!live || pending.current || readCtrl.current) return;
      const ctrl = new AbortController();
      readCtrl.current = ctrl;
      try {
        const next = await getProjectGoal(projectId, goalId, ctrl.signal);
        if (live && !ctrl.signal.aborted) setData({ data: next });
      } catch (failure) {
        if (live && !ctrl.signal.aborted) setData({ error: failure });
      } finally {
        if (readCtrl.current === ctrl) readCtrl.current = null;
      }
    };
    void load();
    const interval = active
      ? window.setInterval(() => {
          if (!document.hidden) void load();
        }, 4000)
      : undefined;
    return () => {
      live = false;
      readCtrl.current?.abort();
      readCtrl.current = null;
      if (interval !== undefined) window.clearInterval(interval);
    };
  }, [projectId, goalId, version, refresh, active]);

  const show = (next: GoalAction) => {
    setError(undefined);
    setNotice("");
    setAction(next);
  };

  async function run() {
    if (!action || !mayExecute(action, goal, owner) || pending.current) return;
    const signal = actionCtrl.current?.signal;
    if (!signal || signal.aborted) return;
    readCtrl.current?.abort();
    readCtrl.current = null;
    pending.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const next = await runGoalAction(projectId, goalId, action, signal);
      if (signal.aborted) return;
      setData({ data: next });
      setAction(undefined);
      if (next.status === "completed")
        setNotice(local("目标已完成。", "Goal completed."));
      else if (next.status === "canceled")
        setNotice(
          local(
            "目标已停止。已派发的任务仍保留。",
            "Goal stopped. Dispatched tasks remain.",
          ),
        );
      else
        setNotice(
          local("已派发当前阶段。", "The current stage was dispatched."),
        );
      changed();
    } catch (failure) {
      if (signal.aborted) return;
      if (
        failure instanceof ApiResponseError &&
        [401, 403, 404].includes(failure.status)
      ) {
        setData({ error: failure });
        setAction(undefined);
        changed();
      } else {
        setAction(undefined);
        setError(failure);
        setRefresh((value) => value + 1);
      }
    } finally {
      pending.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }

  if (data.error)
    return (
      <Alert showIcon type="error" message={goalError(data.error, local)} />
    );
  if (!goal) return <Skeleton active />;
  const current = goal.stages.find(
    (stage) => stage.position === goal.current_stage,
  );
  const finalStage = goal.current_stage === goal.stages.length;
  const canManage = owner && goal.can_manage;
  const executionAllowed = Boolean(action && mayExecute(action, goal, owner));
  return (
    <section
      aria-label={local("目标详情", "Goal details")}
      className={styles.detail}
    >
      <div className={styles.heading}>
        <Typography.Title level={4} className={styles.text}>
          {goal.title}
        </Typography.Title>
        {statusTag(goal.status, local)}
      </div>
      {notice && <Alert showIcon type="success" message={notice} />}
      {Boolean(error) && (
        <Alert showIcon type="error" message={goalError(error, local)} />
      )}
      {canManage && (goal.status === "active" || goal.status === "draft") && (
        <div className={styles.actions}>
          <Space size={[8, 8]} wrap>
            {goal.status === "draft" && (
              <Button
                type="primary"
                disabled={busy}
                onClick={() => show({ kind: "start" })}
              >
                {actionTitle("start", local)}
              </Button>
            )}
            {goal.status === "active" && (
              <Button
                type="primary"
                disabled={busy || !current?.can_accept}
                onClick={() => {
                  if (current)
                    show({ kind: "advance", position: current.position });
                }}
              >
                {actionTitle("advance", local)}
              </Button>
            )}
            <Button
              danger
              disabled={busy}
              onClick={() => show({ kind: "cancel" })}
            >
              {actionTitle("cancel", local)}
            </Button>
          </Space>
          {goal.status === "active" && !current?.can_accept && (
            <Typography.Text type="secondary">
              {!current?.tasks.length ||
              current.tasks.some((task) => task.status !== "succeeded")
                ? local(
                    "本阶段任务还未全部成功。",
                    "Not every task in this stage has succeeded.",
                  )
                : local(
                    "本阶段缺少各任务本次执行的已验收成果。",
                    "This stage is missing approved artifacts for the current runs.",
                  )}
            </Typography.Text>
          )}
        </div>
      )}
      {goal.stages.map((stage) => (
        <StageCard
          key={stage.position}
          stage={stage}
          project={projectId}
          local={local}
        />
      ))}
      <Modal
        open={Boolean(action) && canManage}
        title={action && actionTitle(action.kind, local)}
        onCancel={() => {
          if (!pending.current) setAction(undefined);
        }}
        onOk={() => void run()}
        okText={local("确认执行", "Confirm action")}
        cancelText={local("取消", "Cancel")}
        okButtonProps={{
          disabled: !executionAllowed,
          danger: action?.kind === "cancel",
        }}
        confirmLoading={busy}
        closable={!busy}
        maskClosable={!busy}
        keyboard={!busy}
      >
        {action && (
          <Typography.Paragraph>
            {actionHelp(action.kind, local, finalStage)}
          </Typography.Paragraph>
        )}
        {!executionAllowed && (
          <Alert
            type="warning"
            showIcon
            message={local(
              "当前阶段状态已更新，不能继续此次操作。",
              "The current state has changed. This action cannot continue.",
            )}
          />
        )}
      </Modal>
    </section>
  );
}

function CreateGoal({
  projectId,
  local,
  close,
  created,
}: {
  projectId: string;
  local: Local;
  close: () => void;
  created: (id: string) => void;
}) {
  const [drafts, setDrafts] = useState<Read<GoalDraftOption[]>>({});
  const [reload, setReload] = useState(0);
  const [title, setTitle] = useState("");
  const [stages, setStages] = useState<StageForm[]>([
    { key: 1, plan_id: "", revision: 0, criteria: "", require_artifacts: true },
  ]);
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const nextKey = useRef(1);
  const pending = useRef(false);
  const mutation = useRef<AbortController | null>(null);
  useEffect(() => {
    const ctrl = new AbortController();
    mutation.current = ctrl;
    return () => ctrl.abort();
  }, []);
  useEffect(() => {
    const ctrl = new AbortController();
    getGoalDraftOptions(projectId, ctrl.signal)
      .then((data) => {
        if (!ctrl.signal.aborted) {
          setDrafts({
            data: data.filter(
              (draft) => draft.status === "draft" && !draft.goal_id,
            ),
          });
        }
      })
      .catch((failure: unknown) => {
        if (!ctrl.signal.aborted) setDrafts({ error: failure });
      });
    return () => ctrl.abort();
  }, [projectId, reload]);

  const planLink = href(projectId, { view: "plans" });
  const valid =
    Boolean(title.trim()) &&
    stages.every(
      (stage) =>
        Boolean(stage.criteria.trim()) &&
        drafts.data?.some(
          (draft) =>
            draft.id === stage.plan_id && draft.revision === stage.revision,
        ),
    ) &&
    new Set(stages.map((stage) => stage.plan_id)).size === stages.length;
  const setStage = (key: number, patch: Partial<GoalStageInput>) =>
    setStages((rows) =>
      rows.map((row) => (row.key === key ? { ...row, ...patch } : row)),
    );

  const addStage = () => {
    const key = ++nextKey.current;
    setStages((rows) =>
      rows.length >= maxStages
        ? rows
        : [
            ...rows,
            {
              key,
              plan_id: "",
              revision: 0,
              criteria: "",
              require_artifacts: true,
            },
          ],
    );
  };

  async function save() {
    const signal = mutation.current?.signal;
    if (!signal || signal.aborted || !valid || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const body: GoalStageInput[] = stages.map(
        ({ plan_id, revision, criteria, require_artifacts }) => ({
          plan_id,
          revision,
          criteria: criteria.trim(),
          require_artifacts,
        }),
      );
      const goal = await createProjectGoal(
        projectId,
        title.trim(),
        body,
        signal,
      );
      if (!signal.aborted) created(goal.id);
    } catch (failure) {
      if (!signal.aborted) {
        setError(failure);
        if (
          failure instanceof ApiResponseError &&
          [401, 403, 404, 409].includes(failure.status)
        ) {
          setDrafts({});
          setReload((value) => value + 1);
        }
      }
    } finally {
      pending.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }

  return (
    <Modal
      open
      title={local("新建目标", "New goal")}
      onCancel={() => {
        if (!pending.current) close();
      }}
      onOk={() => void save()}
      okText={local("保存目标", "Save goal")}
      cancelText={local("取消", "Cancel")}
      confirmLoading={busy}
      okButtonProps={{ disabled: !valid }}
      closable={!busy}
      maskClosable={!busy}
      keyboard={!busy}
      width={680}
    >
      <div className={styles.form}>
        <Typography.Text type="secondary">
          {local(
            "按顺序选择 1 至 4 份已保存、未派发的 Chief 草稿。保存目标不会派单。",
            "Select 1–4 saved, undispatched Chief drafts in order. Saving a goal does not dispatch tasks.",
          )}
        </Typography.Text>
        {!drafts.data && !drafts.error && <Skeleton active />}
        {Boolean(drafts.error) && (
          <Alert
            type="error"
            showIcon
            message={goalError(drafts.error, local)}
          />
        )}
        {drafts.data?.length === 0 && (
          <Alert
            type="info"
            showIcon
            message={
              <>
                {local("还没有可用草稿。", "There are no available drafts. ")}
                <Link to={planLink}>
                  {local("前往 Chief 草稿", "Open Chief drafts")}
                </Link>
              </>
            }
          />
        )}
        {Boolean(error) && (
          <Alert type="error" showIcon message={goalError(error, local)} />
        )}
        <label className={styles.field}>
          {local("目标名称", "Goal title")}
          <Input
            aria-label={local("目标名称", "Goal title")}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            maxLength={180}
            disabled={busy}
          />
        </label>
        {stages.map((stage, index) => {
          const number = index + 1;
          const stageLabel = local("阶段 ", "Stage ") + number;
          const planChanged = Boolean(
            stage.plan_id &&
              drafts.data &&
              !drafts.data.some(
                (draft) =>
                  draft.id === stage.plan_id &&
                  draft.revision === stage.revision,
              ),
          );
          return (
            <Card
              key={stage.key}
              size="small"
              title={stageLabel}
              extra={
                stages.length > 1 ? (
                  <Button
                    type="text"
                    danger
                    disabled={busy}
                    aria-label={local("移除", "Remove ") + stageLabel}
                    onClick={() =>
                      setStages((rows) =>
                        rows.filter((row) => row.key !== stage.key),
                      )
                    }
                  >
                    {local("移除", "Remove")}
                  </Button>
                ) : undefined
              }
            >
              <div className={styles.form}>
                <Select
                  showSearch
                  optionFilterProp="label"
                  aria-label={stageLabel + local(" 草稿", " draft")}
                  placeholder={local(
                    "选择已保存的 Chief 草稿",
                    "Select a saved Chief draft",
                  )}
                  value={
                    !planChanged && stage.plan_id ? stage.plan_id : undefined
                  }
                  onChange={(id) => {
                    const selected = drafts.data?.find(
                      (draft) => draft.id === id,
                    );
                    if (selected)
                      setStage(stage.key, {
                        plan_id: selected.id,
                        revision: selected.revision,
                      });
                  }}
                  disabled={busy || !drafts.data}
                  options={drafts.data?.map((draft) => ({
                    value: draft.id,
                    label: draft.goal + " · v" + draft.revision,
                    disabled: stages.some(
                      (item) =>
                        item.key !== stage.key && item.plan_id === draft.id,
                    ),
                  }))}
                />
                {planChanged && (
                  <Typography.Text type="warning">
                    {local(
                      "所选草稿已更新或不可用，请重新选择。",
                      "The selected draft changed or is unavailable. Select it again.",
                    )}
                  </Typography.Text>
                )}
                <label className={styles.field}>
                  {local("验收标准", "Acceptance criteria")}
                  <Input.TextArea
                    aria-label={
                      stageLabel + local(" 验收标准", " acceptance criteria")
                    }
                    rows={2}
                    maxLength={600}
                    value={stage.criteria}
                    disabled={busy}
                    onChange={(event) =>
                      setStage(stage.key, { criteria: event.target.value })
                    }
                  />
                </label>
                <Checkbox
                  checked={stage.require_artifacts}
                  disabled={busy}
                  aria-label={
                    stageLabel +
                    local(" 需要已验收成果", " requires approved artifacts")
                  }
                  onChange={(event) =>
                    setStage(stage.key, {
                      require_artifacts: event.target.checked,
                    })
                  }
                >
                  {local("需要已验收成果", "Require approved artifacts")}
                </Checkbox>
              </div>
            </Card>
          );
        })}
        <Button
          icon={<Plus size={15} />}
          onClick={addStage}
          disabled={busy || stages.length >= maxStages}
        >
          {local("添加阶段", "Add stage")}
        </Button>
      </div>
    </Modal>
  );
}

function GoalsWorkspace({ projectId, role, goalId, onSelect }: Props) {
  const { i18n } = useTranslation();
  const zh = i18n.language?.toLowerCase().startsWith("zh");
  const local: Local = (chinese, english) => (zh ? chinese : english);
  const [goals, setGoals] = useState<Read<GoalSummary[]>>({});
  const [version, setVersion] = useState(0);
  const [creating, setCreating] = useState(false);
  const owner = role === "owner";
  const refresh = () => setVersion((value) => value + 1);

  useEffect(() => {
    const ctrl = new AbortController();
    getProjectGoals(projectId, ctrl.signal)
      .then((data) => {
        if (!ctrl.signal.aborted) setGoals({ data });
      })
      .catch((failure: unknown) => {
        if (!ctrl.signal.aborted) setGoals({ error: failure });
      });
    return () => ctrl.abort();
  }, [projectId, version]);

  return (
    <div className={styles.panel}>
      <div className={styles.heading}>
        <Typography.Title level={4}>
          {local("分阶段目标", "Phased goals")}
        </Typography.Title>
        <Space wrap>
          <Button icon={<RefreshCw size={15} />} onClick={refresh}>
            {local("刷新目标", "Refresh goals")}
          </Button>
          {owner && (
            <Button
              icon={<Plus size={15} />}
              type="primary"
              onClick={() => setCreating(true)}
              disabled={!goals.data}
            >
              {local("新建目标", "New goal")}
            </Button>
          )}
        </Space>
      </div>
      {Boolean(goals.error) && (
        <Alert type="error" showIcon message={goalError(goals.error, local)} />
      )}
      {!goals.data && !goals.error && <Skeleton active />}
      <div className={styles.grid}>
        <nav
          aria-label={local("目标列表", "Goals")}
          className={styles.goalList}
        >
          {goals.data?.map((goal) => (
            <Button
              key={goal.id}
              type={goal.id === goalId ? "primary" : "default"}
              aria-current={goal.id === goalId ? "page" : undefined}
              className={styles.goalButton}
              onClick={() => onSelect(goal.id)}
            >
              {goal.title}
            </Button>
          ))}
          {goals.data?.length === 0 && (
            <Typography.Text type="secondary">
              {local("还没有分阶段目标。", "No phased goals yet.")}
            </Typography.Text>
          )}
        </nav>
        {goalId && goals.data ? (
          <GoalDetail
            key={goalId}
            goalId={goalId}
            projectId={projectId}
            local={local}
            owner={owner}
            version={version}
            changed={refresh}
          />
        ) : goals.data?.length ? (
          <Empty
            description={local(
              "选择一个目标查看阶段与验收进度。",
              "Choose a goal to view its stages and progress.",
            )}
          />
        ) : null}
      </div>
      {creating && owner && !goals.error && (
        <CreateGoal
          projectId={projectId}
          local={local}
          close={() => setCreating(false)}
          created={(id) => {
            setCreating(false);
            refresh();
            onSelect(id);
          }}
        />
      )}
    </div>
  );
}

// Key the entire panel by project and the detail by goal: neither aborted reads
// nor modal confirmations can carry over to a different project or goal.
export default function ProjectGoals(props: Props) {
  return <GoalsWorkspace key={props.projectId} {...props} />;
}
