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
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
} from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import {
  confirmProjectPlan,
  createProjectPlan,
  editProjectPlan,
  getPlanInputs,
  getProjectPlan,
  getProjectPlans,
  suggestProjectPlan,
  type PlanAssignment,
  type PlanInputs,
  type PlanSummary,
  type ProjectPlan,
} from "../../api/modules/projectPlans";
import { ApiResponseError } from "../../api/responseError";
import styles from "./ProjectPlans.module.css";

type Local = (zh: string, en: string) => string;
type Option = { value: string; label: string; disabled?: boolean };
type Fields = Omit<PlanAssignment, "delivery"> & {
  format: "md" | "csv";
  headerText: string;
};

export type ProjectPlansProps = {
  projectId: string;
  role: "owner" | "member";
  planId?: string | null;
  onSelect: (id: string) => void;
  onOpenThread: (id: string) => void;
};

function blank(expert = ""): Fields {
  return {
    expert_id: expert,
    instruction: "",
    version_ids: [],
    format: "md",
    headerText: "",
  };
}

function toFields(entries: PlanAssignment[]): Fields[] {
  return entries.map(({ delivery, ...rest }) => ({
    ...rest,
    format: delivery.format,
    headerText: (delivery.headers ?? []).join("\n"),
  }));
}

function toAssignments(fields: Fields[]): PlanAssignment[] {
  return fields.map(({ format, headerText, instruction, ...rest }) => ({
    ...rest,
    instruction: instruction.trim(),
    delivery: {
      format,
      headers:
        format === "csv"
          ? headerText
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean)
          : [],
    },
  }));
}

function validAssignments(entries: PlanAssignment[], experts: Option[]) {
  return (
    entries.length >= 1 &&
    entries.length <= 4 &&
    entries.every(
      ({ expert_id, instruction, delivery }) =>
        instruction.trim() &&
        experts.some((expert) => expert.value === expert_id) &&
        delivery.headers.length <= 24 &&
        new Set(delivery.headers).size === delivery.headers.length &&
        delivery.headers.every((heading) => heading.length <= 80),
    )
  );
}

function userError(error: unknown, copy: Local) {
  const key = error instanceof ApiResponseError ? error.message : "";
  switch (key) {
    case "chief_model_unavailable":
      return copy(
        "没有可用的助理模型，请检查模型配置。",
        "No assistant model is available. Check the model settings.",
      );
    case "chief_model_timeout":
      return copy(
        "助理生成草稿超时，请稍后重试。",
        "The assistant timed out while drafting. Try again.",
      );
    case "chief_quota":
      return copy("模型额度不足。", "The model quota has been reached.");
    case "chief_expert_not_enabled":
    case "chief_no_experts":
      return copy(
        "先到群聊启用所需智能体。",
        "Enable the required experts in the group first.",
      );
    case "goal_plan_reserved":
      return copy(
        "此分工由分阶段 Goal 管理。",
        "This assignment belongs to a staged Goal.",
      );
    case "artifact_not_accepted":
    case "chief_source_not_selected":
    case "attachment_not_text":
      return copy(
        "有资料版本不可用或未验收，请重新选择。",
        "A source version is unavailable or unapproved. Select it again.",
      );
  }
  if (error instanceof ApiResponseError) {
    if (error.status === 409)
      return copy(
        "草稿版本或状态已改变，重新加载后再操作。",
        "The draft revision or status changed. Reload before trying again.",
      );
    if ([401, 403, 404].includes(error.status))
      return copy(
        "分工不存在，或你没有访问权限。",
        "The assignment is missing or you don't have access.",
      );
  }
  return copy(
    "暂时无法完成，请重试。",
    "This couldn't be completed. Try again.",
  );
}

function planStatus(plan: PlanSummary, copy: Local) {
  if (plan.status === "dispatched")
    return <Tag color="success">{copy("已派发", "Dispatched")}</Tag>;
  if (plan.goal_id)
    return (
      <Tag color="processing">{copy("由 Goal 管理", "Managed by Goal")}</Tag>
    );
  return <Tag>{copy("待确认", "Awaiting confirmation")}</Tag>;
}

function projectLink(projectId: string, key: "task" | "thread", id: string) {
  const search = new URLSearchParams({ project: projectId });
  if (key === "task") search.set("view", "tasks");
  search.set(key, id);
  return "/projects?" + search.toString();
}

function getOptions(inputs: PlanInputs | null, zh: boolean, copy: Local) {
  const experts: Option[] = (inputs?.experts ?? []).map((expert) => ({
    value: expert.id,
    label:
      (zh ? expert.label?.zh : expert.label?.en) ||
      expert.label?.en ||
      expert.label?.zh ||
      expert.name ||
      expert.id,
  }));
  const sources: Option[] = [
    ...(inputs?.fileVersions ?? []),
    ...(inputs?.acceptedArtifacts ?? []).map((item) => ({
      ...item,
      label: copy("已验收成果：", "Approved artifact: ") + item.label,
    })),
  ];
  return { experts, sources };
}

function useMutation() {
  const controller = useRef<AbortController | null>(null);
  const locked = useRef(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<unknown>(null);
  useLayoutEffect(() => {
    const current = new AbortController();
    controller.current = current;
    return () => current.abort();
  }, []);
  const run = async (
    apply: (signal: AbortSignal) => Promise<ProjectPlan>,
    done: (plan: ProjectPlan) => void,
  ) => {
    const signal = controller.current?.signal;
    if (locked.current || !signal || signal.aborted) return;
    locked.current = true;
    setBusy(true);
    setProblem(null);
    try {
      const plan = await apply(signal);
      if (!signal.aborted) done(plan);
    } catch (error) {
      if (!signal.aborted) setProblem(error);
    } finally {
      locked.current = false;
      if (!signal.aborted) setBusy(false);
    }
  };
  return { busy, problem, setProblem, run };
}

function AssignmentFields({
  fields,
  onChange,
  experts,
  sources,
  disabled,
  copy,
}: {
  fields: Fields[];
  onChange: (fields: Fields[]) => void;
  experts: Option[];
  sources: Option[];
  disabled: boolean;
  copy: Local;
}) {
  return (
    <div className={styles.assignments}>
      {fields.map((item, index) => {
        const n = index + 1;
        const update = (change: Partial<Fields>) =>
          onChange(
            fields.map((entry, position) =>
              position === index ? { ...entry, ...change } : entry,
            ),
          );
        const expertChoices =
          item.expert_id &&
          !experts.some((expert) => expert.value === item.expert_id)
            ? [
                ...experts,
                {
                  value: item.expert_id,
                  label: item.expert_id,
                  disabled: true,
                },
              ]
            : experts;
        return (
          <section className={styles.assignment} key={index}>
            <div className={styles.row}>
              <Typography.Text strong>
                {copy(`第 ${n} 项分工`, `Assignment ${n}`)}
              </Typography.Text>
              {fields.length > 1 && (
                <Button
                  type="text"
                  size="small"
                  disabled={disabled}
                  aria-label={copy(
                    `移除第 ${n} 项分工`,
                    `Remove assignment ${n}`,
                  )}
                  onClick={() =>
                    onChange(fields.filter((_, position) => position !== index))
                  }
                >
                  {copy("移除", "Remove")}
                </Button>
              )}
            </div>
            <div className={styles.columns}>
              <Select
                aria-label={copy(
                  `第 ${n} 项智能体`,
                  `Expert for assignment ${n}`,
                )}
                placeholder={copy(
                  "选择已启用的智能体",
                  "Select an enabled agent",
                )}
                value={item.expert_id || undefined}
                options={expertChoices}
                onChange={(expert_id) => update({ expert_id })}
                disabled={disabled}
              />
              <Select
                aria-label={copy(
                  `第 ${n} 项交付格式`,
                  `Delivery format for assignment ${n}`,
                )}
                value={item.format}
                options={[
                  { value: "md", label: "Markdown" },
                  { value: "csv", label: "CSV" },
                ]}
                onChange={(format) => update({ format, headerText: "" })}
                disabled={disabled}
              />
            </div>
            <Input.TextArea
              aria-label={copy(
                `第 ${n} 项说明`,
                `Instructions for assignment ${n}`,
              )}
              placeholder={copy(
                "说明这位智能体要做什么",
                "Describe what this expert should do",
              )}
              rows={2}
              maxLength={2200}
              value={item.instruction}
              onChange={(event) => update({ instruction: event.target.value })}
              disabled={disabled}
            />
            {sources.length > 0 && (
              <Select
                aria-label={copy(
                  `第 ${n} 项资料`,
                  `Sources for assignment ${n}`,
                )}
                placeholder={copy(
                  "可选：分配已选的资料版本",
                  "Optional: assign selected source versions",
                )}
                mode="multiple"
                maxCount={3}
                options={sources}
                value={item.version_ids}
                onChange={(version_ids) => update({ version_ids })}
                disabled={disabled}
              />
            )}
            {item.format === "csv" && (
              <Input.TextArea
                aria-label={copy(
                  `第 ${n} 项 CSV 表头`,
                  `CSV headers for assignment ${n}`,
                )}
                placeholder={copy(
                  "可选：每行填写一个必需表头",
                  "Optional: one required header per line",
                )}
                rows={2}
                maxLength={1944}
                value={item.headerText}
                onChange={(event) => update({ headerText: event.target.value })}
                disabled={disabled}
              />
            )}
          </section>
        );
      })}
      {fields.length < 4 && (
        <Button
          disabled={disabled}
          onClick={() => onChange([...fields, blank(experts[0]?.value)])}
        >
          {copy("添加一项分工", "Add an assignment")}
        </Button>
      )}
    </div>
  );
}

type Shared = {
  projectId: string;
  copy: Local;
  experts: Option[];
  sources: Option[];
};

function NewPlan({
  projectId,
  copy,
  experts,
  sources,
  onDone,
  onCancel,
}: Shared & { onDone: (plan: ProjectPlan) => void; onCancel: () => void }) {
  const [goal, setGoal] = useState("");
  const [sourceIds, setSourceIds] = useState<string[]>([]);
  const [fields, setFields] = useState([blank(experts[0]?.value)]);
  const [includeConversation, setIncludeConversation] = useState(false);
  const action = useMutation();
  const chosen = sources.filter((source) => sourceIds.includes(source.value));
  const assignments = toAssignments(fields);
  const allowed = Boolean(goal.trim() && experts.length && !action.busy);
  const input = { goal: goal.trim(), source_ids: sourceIds };

  return (
    <Card
      size="small"
      className={styles.card}
      title={copy("创建分工草稿", "Create an assignment draft")}
    >
      <Typography.Text type="secondary">
        {copy(
          "保存或生成只会创建待确认草稿，不会派单。生成会把目标和选中的资料发送给当前配置的模型。",
          "Saving or generating only creates a draft. Generation sends the goal and selected sources to the configured model.",
        )}
      </Typography.Text>
      {action.problem !== null && (
        <Alert
          showIcon
          type="error"
          message={userError(action.problem, copy)}
        />
      )}
      <Input.TextArea
        aria-label={copy("分工目标", "Assignment goal")}
        placeholder={copy(
          "填写要达成的目标",
          "What should the project accomplish?",
        )}
        value={goal}
        onChange={(event) => setGoal(event.target.value)}
        maxLength={1200}
        rows={2}
        disabled={action.busy}
      />
      <Select
        aria-label={copy("分工可用资料", "Available sources for the plan")}
        placeholder={copy(
          "可选：最多选三个资料或已验收成果版本",
          "Optional: up to three source or approved artifact versions",
        )}
        mode="multiple"
        maxCount={3}
        options={sources}
        value={sourceIds}
        onChange={(ids) => {
          setSourceIds(ids);
          setFields((old) =>
            old.map((item) => ({
              ...item,
              version_ids: item.version_ids.filter((id) => ids.includes(id)),
            })),
          );
        }}
        disabled={action.busy}
      />
      <Checkbox
        checked={includeConversation}
        onChange={(event) => setIncludeConversation(event.target.checked)}
        disabled={action.busy}
      >
        {copy(
          "生成时参考最近的助理对话",
          "Include recent assistant conversation when generating",
        )}
      </Checkbox>
      <Space wrap>
        <Button
          disabled={!allowed}
          onClick={() =>
            void action.run(
              (signal) =>
                suggestProjectPlan(
                  projectId,
                  { ...input, include_conversation: includeConversation },
                  signal,
                ),
              onDone,
            )
          }
        >
          {copy("生成分工草稿", "Generate assignment draft")}
        </Button>
      </Space>
      <Typography.Text strong>
        {copy("或手工分工", "Or assign manually")}
      </Typography.Text>
      <AssignmentFields
        fields={fields}
        onChange={setFields}
        experts={experts}
        sources={chosen}
        disabled={action.busy}
        copy={copy}
      />
      <Space wrap>
        <Button
          type="primary"
          disabled={!allowed || !validAssignments(assignments, experts)}
          onClick={() =>
            void action.run(
              (signal) =>
                createProjectPlan(projectId, { ...input, assignments }, signal),
              onDone,
            )
          }
        >
          {copy("保存草稿", "Save draft")}
        </Button>
        <Button disabled={action.busy} onClick={onCancel}>
          {copy("取消创建", "Cancel creation")}
        </Button>
      </Space>
    </Card>
  );
}

function PlanReadout({
  plan,
  copy,
  experts,
  sources,
  projectId,
  onOpenThread,
}: Shared & {
  plan: ProjectPlan;
  onOpenThread: (id: string) => void;
}) {
  const original = plan.thread_id;
  function follow(event: MouseEvent<HTMLAnchorElement>) {
    if (
      original &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      event.button === 0
    ) {
      event.preventDefault();
      onOpenThread(original);
    }
  }
  return (
    <div className={styles.assignments}>
      <Typography.Paragraph className={styles.body}>
        {plan.goal}
      </Typography.Paragraph>
      {original && (
        <Link to={projectLink(projectId, "thread", original)} onClick={follow}>
          {copy("打开分工讨论串", "Open assignment discussion")}
        </Link>
      )}
      {plan.assignments.map((item, position) => {
        const task = plan.tasks.find((entry) => entry.position === position);
        const label =
          experts.find((expert) => expert.value === item.expert_id)?.label ||
          item.expert_id;
        return (
          <section className={styles.assignment} key={position}>
            <Space wrap>
              <Typography.Text strong>{label}</Typography.Text>
              <Tag>{item.delivery.format.toUpperCase()}</Tag>
              {task && (
                <Link to={projectLink(projectId, "task", task.task_id)}>
                  {copy("查看任务", "View task")}
                </Link>
              )}
            </Space>
            <div className={styles.body}>{item.instruction}</div>
            {item.version_ids.length > 0 && (
              <Typography.Text type="secondary">
                {item.version_ids
                  .map(
                    (id) =>
                      sources.find((source) => source.value === id)?.label ??
                      id,
                  )
                  .join(" · ")}
              </Typography.Text>
            )}
            {item.delivery.headers?.length > 0 && (
              <Typography.Text type="secondary">
                {copy("CSV 表头：", "CSV headers: ")}
                {item.delivery.headers.join(" · ")}
              </Typography.Text>
            )}
          </section>
        );
      })}
    </div>
  );
}

function SelectedPlan({
  projectId,
  planId,
  role,
  copy,
  experts,
  sources,
  resourcesReady,
  onUpdate,
  onOpenThread,
}: Shared & {
  planId: string;
  role: ProjectPlansProps["role"];
  resourcesReady: boolean;
  onUpdate: (plan: ProjectPlan) => void;
  onOpenThread: (id: string) => void;
}) {
  const [plan, setPlan] = useState<ProjectPlan | null>(null);
  const [goal, setGoal] = useState("");
  const [fields, setFields] = useState<Fields[]>([]);
  const [readError, setReadError] = useState<unknown>(null);
  const [refresh, setRefresh] = useState(0);
  const [approval, setApproval] = useState<number | null>(null);
  const action = useMutation();

  function apply(next: ProjectPlan) {
    setPlan(next);
    setGoal(next.goal);
    setFields(toFields(next.assignments));
  }

  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    void getProjectPlan(projectId, planId, signal)
      .then((data) => {
        if (!signal.aborted) {
          setReadError(null);
          apply(data);
        }
      })
      .catch((error: unknown) => {
        if (!signal.aborted) {
          setPlan(null);
          setReadError(error);
        }
      });
    return () => controller.abort();
  }, [projectId, planId, refresh]);

  const accessLost =
    action.problem instanceof ApiResponseError &&
    [401, 403, 404].includes(action.problem.status);
  const blocked = accessLost ? action.problem : readError;
  if (!plan || accessLost) {
    return blocked === null ? (
      <Skeleton active />
    ) : (
      <Alert
        showIcon
        type="error"
        message={userError(blocked, copy)}
        action={
          <Button
            onClick={() => {
              setPlan(null);
              setReadError(null);
              action.setProblem(null);
              setRefresh((value) => value + 1);
            }}
          >
            {copy("重新加载", "Reload")}
          </Button>
        }
      />
    );
  }

  const editable =
    role === "owner" &&
    plan.can_manage &&
    plan.status === "draft" &&
    !plan.goal_id;
  const linked = plan.source_ids.map(
    (id) =>
      sources.find((source) => source.value === id) || { value: id, label: id },
  );
  const assignments = toAssignments(fields);
  const dirty =
    goal !== plan.goal ||
    JSON.stringify(fields) !== JSON.stringify(toFields(plan.assignments));
  const valid = Boolean(goal.trim() && validAssignments(assignments, experts));
  const conflict =
    action.problem instanceof ApiResponseError &&
    [401, 403, 404, 409].includes(action.problem.status);
  const writable = editable && resourcesReady && !action.busy && !conflict;
  const canConfirm = writable && !dirty && valid;
  const updated = (next: ProjectPlan) => {
    apply(next);
    onUpdate(next);
    setApproval(null);
  };

  return (
    <Card
      size="small"
      className={styles.card}
      title={copy("分工详情", "Assignment details")}
      extra={
        <Space size={2}>
          {planStatus(plan, copy)}
          <Tag>v{plan.revision}</Tag>
        </Space>
      }
    >
      {action.problem !== null && (
        <Alert
          showIcon
          type="error"
          message={userError(action.problem, copy)}
          action={
            conflict && (
              <Button
                size="small"
                onClick={() => {
                  action.setProblem(null);
                  setPlan(null);
                  setApproval(null);
                  setRefresh((value) => value + 1);
                }}
              >
                {copy("重新加载", "Reload")}
              </Button>
            )
          }
        />
      )}
      {plan.goal_id && (
        <Typography.Text type="secondary">
          {copy(
            "此分工由分阶段 Goal 管理，不能在此编辑或派单。",
            "This assignment is managed by a staged Goal and cannot be edited or dispatched here.",
          )}
        </Typography.Text>
      )}
      {editable ? (
        <>
          <Input.TextArea
            aria-label={copy("分工目标", "Assignment goal")}
            rows={2}
            maxLength={1200}
            value={goal}
            onChange={(event) => setGoal(event.target.value)}
            disabled={!writable}
          />
          <Typography.Text type="secondary">
            {linked.length > 0
              ? copy("创建时选定的资料：", "Sources selected when created: ") +
                linked.map((item) => item.label).join(" · ")
              : copy(
                  "这份草稿未选资料。",
                  "No sources were selected for this draft.",
                )}
          </Typography.Text>
          <AssignmentFields
            fields={fields}
            onChange={setFields}
            experts={experts}
            sources={linked}
            disabled={!writable}
            copy={copy}
          />
          {dirty && (
            <Typography.Text type="secondary">
              {copy(
                "保存修改后再确认派单。",
                "Save changes before dispatching.",
              )}
            </Typography.Text>
          )}
          <Space wrap>
            <Button
              disabled={!writable || !dirty || !valid}
              onClick={() =>
                void action.run(
                  (signal) =>
                    editProjectPlan(
                      projectId,
                      planId,
                      {
                        goal: goal.trim(),
                        revision: plan.revision,
                        assignments,
                      },
                      signal,
                    ),
                  updated,
                )
              }
            >
              {copy("保存草稿", "Save draft")}
            </Button>
            <Button
              type="primary"
              disabled={!canConfirm}
              onClick={() => setApproval(plan.revision)}
            >
              {copy("确认此版本并派单", "Review and dispatch this revision")}
            </Button>
          </Space>
        </>
      ) : (
        <PlanReadout
          plan={plan}
          projectId={projectId}
          copy={copy}
          experts={experts}
          sources={sources}
          onOpenThread={onOpenThread}
        />
      )}
      <Modal
        open={approval !== null && editable}
        title={copy("确认助理分工", "Confirm assistant assignments")}
        okText={copy("确认派单", "Confirm dispatch")}
        cancelText={copy("取消", "Cancel")}
        confirmLoading={action.busy}
        okButtonProps={{ disabled: !canConfirm || approval !== plan.revision }}
        onCancel={() => {
          if (!action.busy) setApproval(null);
        }}
        onOk={() => {
          if (!canConfirm || approval !== plan.revision) return;
          setApproval(null);
          void action.run(
            (signal) => confirmProjectPlan(projectId, planId, approval, signal),
            updated,
          );
        }}
      >
        {copy(
          `把 v${approval} 的 ${plan.assignments.length} 项分工派到当前项目的讨论串。确认后智能体将开始执行。`,
          `Dispatch the ${plan.assignments.length} assignments in v${approval} to a discussion in this project. Experts will then run those tasks.`,
        )}
      </Modal>
    </Card>
  );
}

function PlansForProject({
  projectId,
  planId,
  role,
  onSelect,
  onOpenThread,
}: ProjectPlansProps) {
  const { i18n } = useTranslation();
  const zh = (i18n.resolvedLanguage ?? i18n.language ?? "en").startsWith("zh");
  const copy: Local = (chinese, english) => (zh ? chinese : english);
  const [plans, setPlans] = useState<PlanSummary[] | null>(null);
  const [inputs, setInputs] = useState<PlanInputs | null>(null);
  const [listError, setListError] = useState<unknown>(null);
  const [resourceError, setResourceError] = useState<unknown>(null);
  const [creating, setCreating] = useState<{ from: string | null } | null>(
    null,
  );
  const [refresh, setRefresh] = useState(0);
  const createOpen = creating !== null && creating.from === (planId ?? null);

  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    void getProjectPlans(projectId, signal)
      .then((data) => {
        if (!signal.aborted) {
          setPlans(data);
          setListError(null);
        }
      })
      .catch((error: unknown) => {
        if (!signal.aborted) {
          setPlans(null);
          setListError(error);
        }
      });
    void getPlanInputs(projectId, signal)
      .then((data) => {
        if (!signal.aborted) {
          setInputs(data);
          setResourceError(null);
        }
      })
      .catch((error: unknown) => {
        if (!signal.aborted) {
          setInputs(null);
          setResourceError(error);
        }
      });
    return () => controller.abort();
  }, [projectId, refresh]);

  const resources = getOptions(inputs, zh, copy);
  const upsert = (update: ProjectPlan) =>
    setPlans((previous) => {
      if (!previous) return previous;
      if (!previous.some((item) => item.id === update.id))
        return [update, ...previous];
      return previous.map((item) => (item.id === update.id ? update : item));
    });
  const refreshData = () => {
    setPlans(null);
    setInputs(null);
    setListError(null);
    setResourceError(null);
    setRefresh((value) => value + 1);
  };

  return (
    <section className={styles.panel}>
      <div className={styles.row}>
        <Typography.Title level={4}>
          {copy("助理分工", "assistant assignments")}
        </Typography.Title>
        {role === "owner" && (
          <Button
            type="primary"
            disabled={
              !inputs || !plans || !resources.experts.length || createOpen
            }
            onClick={() => setCreating({ from: planId ?? null })}
          >
            {copy("新建分工草稿", "New assignment draft")}
          </Button>
        )}
      </div>
      {listError !== null && (
        <Alert
          showIcon
          type="error"
          message={userError(listError, copy)}
          action={
            <Button onClick={refreshData}>{copy("重新加载", "Reload")}</Button>
          }
        />
      )}
      {resourceError !== null && plans && (
        <Alert
          showIcon
          type="warning"
          message={copy(
            "部分项目资料或智能体暂不可用。",
            "Some project sources or experts are unavailable.",
          )}
          action={
            <Button onClick={refreshData}>{copy("重新加载", "Reload")}</Button>
          }
        />
      )}
      {!plans && listError === null && <Skeleton active />}
      {role === "owner" && inputs && !resources.experts.length && plans && (
        <Alert
          showIcon
          type="info"
          message={copy(
            "新建分工前，请先在群聊启用一位智能体。",
            "Enable an expert in the group before drafting.",
          )}
        />
      )}
      {plans && (
        <div className={styles.grid}>
          <div
            className={styles.list}
            aria-label={copy("分工草稿列表", "Assignment list")}
          >
            {plans.length === 0 && (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={copy("还没有分工。", "No assignments yet.")}
              />
            )}
            {plans.map((item) => (
              <div className={styles.listItem} key={item.id}>
                <Button
                  block
                  type={
                    !createOpen && item.id === planId ? "primary" : "default"
                  }
                  aria-current={
                    !createOpen && item.id === planId ? "true" : undefined
                  }
                  title={item.goal}
                  onClick={() => {
                    setCreating(null);
                    onSelect(item.id);
                  }}
                >
                  {item.goal}
                </Button>
                <Space size={2}>
                  {planStatus(item, copy)}
                  <Tag>v{item.revision}</Tag>
                </Space>
              </div>
            ))}
          </div>
          {createOpen && role === "owner" && inputs ? (
            <NewPlan
              projectId={projectId}
              copy={copy}
              {...resources}
              onCancel={() => setCreating(null)}
              onDone={(next) => {
                upsert(next);
                setCreating(null);
                onSelect(next.id);
              }}
            />
          ) : planId ? (
            <SelectedPlan
              key={planId}
              planId={planId}
              role={role}
              projectId={projectId}
              copy={copy}
              {...resources}
              resourcesReady={inputs !== null}
              onUpdate={upsert}
              onOpenThread={onOpenThread}
            />
          ) : (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={copy(
                "选择分工查看详情。",
                "Select an assignment to see its details.",
              )}
            />
          )}
        </div>
      )}
    </section>
  );
}

export default function ProjectPlans(props: ProjectPlansProps) {
  return (
    <PlansForProject key={props.projectId + ":" + props.role} {...props} />
  );
}
