import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { request } from "../../api/request";
import { ApiResponseError } from "../../api/responseError";
import type {
  GoalDraftOption,
  GoalStage,
  GoalStageTask,
  ProjectGoal,
} from "../../api/modules/projectGoals";
import ProjectGoals from "./ProjectGoals";

vi.mock("../../api/request", () => ({ request: vi.fn() }));
const rest = vi.mocked(request);
const base = "/project-workbench/projects/";
const goalPath = base + "alpha/goals/goal-1";
const draft1: GoalDraftOption = {
  id: "p1",
  goal: "收集提案",
  revision: 3,
  status: "draft",
  goal_id: null,
};
const draft2: GoalDraftOption = {
  id: "p2",
  goal: "提交报告",
  revision: 1,
  status: "draft",
  goal_id: null,
};
const first: GoalStage = {
  position: 1,
  plan_id: "p1",
  plan_revision: 3,
  title: "收集提案",
  criteria: "确认至少一个提案",
  require_artifacts: true,
  thread_id: null,
  status: "pending",
  started_at: null,
  accepted_at: null,
  tasks: [],
  task_plan: [{ expert_id: "ops", instruction: "归纳提案" }],
  can_accept: false,
  evidence: [],
};
const second: GoalStage = {
  ...first,
  position: 2,
  plan_id: "p2",
  plan_revision: 1,
  title: "提交报告",
};
const draft: ProjectGoal = {
  id: "goal-1",
  project_id: "alpha",
  title: "新品计划",
  can_manage: true,
  status: "draft",
  stages: [first, second],
  current_stage: null,
  updated_at: 1750002000,
};
const task: GoalStageTask = {
  task_id: "task-a",
  expert_id: "ops",
  instruction: "归纳提案",
  run_id: "recorded-run-id",
  attempt: 2,
  status: "succeeded",
  artifact_id: "artifact-a",
  review_state: "pending",
};
const started: ProjectGoal = {
  ...draft,
  status: "active",
  current_stage: 1,
  stages: [
    {
      ...first,
      status: "active",
      started_at: 1750001000,
      thread_id: "thread-a",
      tasks: [task],
    },
    second,
  ],
};

function open(goalId?: string | null, role: "owner" | "member" = "owner") {
  const onSelect = vi.fn();
  const page = (projectId: string) => (
    <MemoryRouter>
      <ProjectGoals
        projectId={projectId}
        role={role}
        goalId={goalId}
        onSelect={onSelect}
      />
    </MemoryRouter>
  );
  const view = render(page("alpha"));
  return {
    ...view,
    onSelect,
    switchProject: (id: string) => view.rerender(page(id)),
  };
}

function read(goal = draft) {
  rest.mockImplementation(async (path) => {
    if (path === base + "alpha/goals") return [goal];
    if (path === goalPath) return goal;
    throw new Error(path);
  });
}

const computedStyle = window.getComputedStyle.bind(window);
let restoreStyle = () => {};
beforeEach(() => {
  rest.mockReset();
  const spy = vi
    .spyOn(window, "getComputedStyle")
    .mockImplementation((element) => computedStyle(element));
  restoreStyle = () => {
    spy.mockRestore();
  };
});
afterEach(() => {
  restoreStyle();
});

const noWrites = () =>
  expect(
    rest.mock.calls.every(([, options]) => options?.method !== "POST"),
  ).toBe(true);

describe("native phased goals", () => {
  it("saves an ordered goal with a pinned draft revision and artifacts required by default without dispatching", async () => {
    rest.mockImplementation(async (path, options) => {
      if (path === base + "alpha/chief/plans")
        return [
          draft1,
          draft2,
          {
            ...draft1,
            id: "used",
            goal: "被占用的草稿",
            goal_id: "other-goal",
          },
          {
            ...draft1,
            id: "dispatched",
            goal: "已派单草稿",
            status: "dispatched",
          },
        ];
      if (path === base + "alpha/goals" && options?.method === "POST") {
        expect(JSON.parse(String(options.body))).toEqual({
          title: "新品计划",
          stages: [
            {
              plan_id: "p1",
              revision: 3,
              criteria: "确认第一个提案",
              require_artifacts: true,
            },
            {
              plan_id: "p2",
              revision: 1,
              criteria: "输出最终报告",
              require_artifacts: false,
            },
          ],
        });
        return draft;
      }
      if (path === base + "alpha/goals") return [];
      throw new Error(path);
    });
    const user = userEvent.setup();
    const page = open();
    await user.click(await screen.findByRole("button", { name: "新建目标" }));
    const dialog = await screen.findByRole("dialog", { name: "新建目标" });
    const fields = within(dialog);
    await user.type(
      fields.getByRole("textbox", { name: "目标名称" }),
      "新品计划",
    );
    expect(
      fields.getByRole("checkbox", { name: "阶段 1 需要已验收成果" }),
    ).toBeChecked();
    await user.click(fields.getByRole("combobox", { name: "阶段 1 草稿" }));
    await user.click(await screen.findByText("收集提案 · v3"));
    expect(screen.queryByText("被占用的草稿")).not.toBeInTheDocument();
    expect(screen.queryByText("已派单草稿")).not.toBeInTheDocument();
    await user.type(
      fields.getByRole("textbox", { name: "阶段 1 验收标准" }),
      "确认第一个提案",
    );
    await user.click(fields.getByRole("button", { name: "添加阶段" }));
    await user.click(fields.getByRole("combobox", { name: "阶段 2 草稿" }));
    const options = await screen.findAllByText("提交报告 · v1");
    const openOption = options.find((option) =>
      option.closest(".ant-select-dropdown:not(.ant-select-dropdown-hidden)"),
    );
    expect(openOption).toBeDefined();
    await user.click(openOption!);
    await user.type(
      fields.getByRole("textbox", { name: "阶段 2 验收标准" }),
      "输出最终报告",
    );
    await user.click(
      fields.getByRole("checkbox", { name: "阶段 2 需要已验收成果" }),
    );
    noWrites();
    await user.click(fields.getByRole("button", { name: "保存目标" }));
    await waitFor(() => expect(page.onSelect).toHaveBeenCalledWith("goal-1"));
    expect(
      rest.mock.calls
        .filter(([, options]) => options?.method === "POST")
        .map(([path]) => path),
    ).toEqual([base + "alpha/goals"]);
  });

  it("confirms start explicitly and leaves the next stage unstarted and blocked by evidence", async () => {
    let data = draft;
    rest.mockImplementation(async (path, options) => {
      if (path === base + "alpha/goals") return [data];
      if (path === goalPath) return data;
      expect(path).toBe(goalPath + "/start");
      expect(options?.method).toBe("POST");
      expect(options?.body).toBeUndefined();
      data = started;
      return data;
    });
    const user = userEvent.setup();
    open(draft.id);
    await user.click(
      await screen.findByRole("button", { name: "启动第一阶段" }),
    );
    noWrites();
    const dialog = screen.getByRole("dialog", { name: "启动第一阶段" });
    expect(
      within(dialog).getByText("确认后仅派发第一阶段，后续阶段不会自动开始。"),
    ).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "确认执行" }));
    expect(
      await screen.findByRole("button", { name: "完成当前阶段" }),
    ).toBeDisabled();
    const activeStage = within(screen.getByRole("article", { name: "阶段 1" }));
    expect(
      activeStage.getByRole("link", { name: "查看 Chief 草稿" }),
    ).toHaveAttribute("href", "/projects?project=alpha&view=plans&plan=p1");
    expect(activeStage.getByRole("link", { name: "原讨论串" })).toHaveAttribute(
      "href",
      "/projects?project=alpha&thread=thread-a",
    );
    expect(activeStage.getByRole("link", { name: "查看任务" })).toHaveAttribute(
      "href",
      "/projects?project=alpha&view=tasks&task=task-a",
    );
    expect(activeStage.getByRole("link", { name: "查看成果" })).toHaveAttribute(
      "href",
      "/projects?project=alpha&view=assets&artifact=artifact-a",
    );
    expect(
      within(screen.getByRole("article", { name: "阶段 2" })).getByText(
        "未开始",
      ),
    ).toBeInTheDocument();
  });

  it("uses the backend gate for advance and submits only the confirmed stage position", async () => {
    let data = started;
    const approved = { ...task, review_state: "accepted" as const };
    const passed: GoalStage = {
      ...started.stages[0],
      status: "passed",
      tasks: [approved],
      accepted_at: 1750002010,
      evidence: [
        {
          task_id: task.task_id,
          run_id: task.run_id,
          artifact_id: task.artifact_id,
        },
      ],
    };
    rest.mockImplementation(async (path, options) => {
      if (path === base + "alpha/goals") return [data];
      if (path === goalPath) return data;
      expect(path).toBe(goalPath + "/advance");
      expect(JSON.parse(String(options?.body))).toEqual({ position: 1 });
      data = {
        ...data,
        current_stage: 2,
        stages: [
          passed,
          {
            ...second,
            status: "active",
            started_at: 1750002010,
            thread_id: "thread-b",
          },
        ],
      };
      return data;
    });
    const user = userEvent.setup();
    open(draft.id);
    expect(
      await screen.findByRole("button", { name: "完成当前阶段" }),
    ).toBeDisabled();
    expect(
      screen.getByText("本阶段缺少各任务本次执行的已验收成果。"),
    ).toBeInTheDocument();
    data = {
      ...started,
      stages: [
        { ...started.stages[0], tasks: [approved], can_accept: true },
        second,
      ],
    };
    await user.click(screen.getByRole("button", { name: "刷新目标" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "完成当前阶段" }),
      ).toBeEnabled(),
    );
    await user.click(screen.getByRole("button", { name: "完成当前阶段" }));
    noWrites();
    await user.click(
      within(screen.getByRole("dialog", { name: "完成当前阶段" })).getByRole(
        "button",
        { name: "确认执行" },
      ),
    );
    expect(await screen.findByText("已记录验收凭据")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "已验收成果" })).toHaveAttribute(
      "href",
      "/projects?project=alpha&view=assets&artifact=artifact-a",
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "完成当前阶段" }),
      ).toBeDisabled(),
    );
  });

  it("makes stop an explicit action and keeps already-dispatched tasks visible", async () => {
    let data = started;
    rest.mockImplementation(async (path, options) => {
      if (path === base + "alpha/goals") return [data];
      if (path === goalPath) return data;
      expect(path).toBe(goalPath + "/cancel");
      expect(options?.method).toBe("POST");
      data = {
        ...data,
        status: "canceled",
        stages: data.stages.map((stage) => ({ ...stage, status: "canceled" })),
      };
      return data;
    });
    const user = userEvent.setup();
    open(draft.id);
    await user.click(await screen.findByRole("button", { name: "停止目标" }));
    noWrites();
    const dialog = within(screen.getByRole("dialog", { name: "停止目标" }));
    expect(
      dialog.getByText(
        "确认后不会再派发后续阶段；已经派发的任务会保留，也不会被取消。",
      ),
    ).toBeInTheDocument();
    await user.click(dialog.getByRole("button", { name: "确认执行" }));
    expect(
      await screen.findByText("目标已停止。已派发的任务仍保留。"),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "查看任务" })).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "完成当前阶段" }),
    ).not.toBeInTheDocument();
  });

  it("does not show mutating controls for members", async () => {
    read(started);
    open(draft.id, "member");
    expect(
      await screen.findByRole("heading", { name: draft.title }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "新建目标" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "完成当前阶段" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "停止目标" }),
    ).not.toBeInTheDocument();
    noWrites();
  });

  it("does not display prior goal data after switching to a project that denies the current goal", async () => {
    let finish!: (value: ProjectGoal) => void;
    const earlier = new Promise<ProjectGoal>((resolve) => {
      finish = resolve;
    });
    rest.mockImplementation(async (path) => {
      if (path === base + "alpha/goals") return [];
      if (path === goalPath) return earlier;
      if (path.startsWith(base + "bravo/"))
        throw new ApiResponseError(404, null, null);
      throw new Error(path);
    });
    const page = open(draft.id);
    await waitFor(() =>
      expect(rest).toHaveBeenCalledWith(goalPath, expect.anything()),
    );
    page.switchProject("bravo");
    expect(
      await screen.findByText("目标或草稿不存在，或你没有权限。"),
    ).toBeInTheDocument();
    await act(async () => finish(draft));
    expect(
      screen.queryByRole("heading", { name: draft.title }),
    ).not.toBeInTheDocument();
  });
});
