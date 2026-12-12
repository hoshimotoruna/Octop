import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { request } from "../../api/request";
import { ApiResponseError } from "../../api/responseError";
import type { ProjectPlan } from "../../api/modules/projectPlans";
import ProjectPlans, { type ProjectPlansProps } from "./ProjectPlans";

vi.mock("../../api/request", () => ({ request: vi.fn() }));
const api = vi.mocked(request);

const base = "/project-workbench/projects/p1";
const plansPath = base + "/chief/plans";
const draft: ProjectPlan = {
  id: "plan-a",
  goal: "筹备培训",
  revision: 1,
  status: "draft",
  goal_id: null,
  thread_id: null,
  updated_at: 1,
  can_manage: true,
  source_ids: [],
  assignments: [
    {
      expert_id: "ops",
      instruction: "生成检查单",
      version_ids: [],
      delivery: { format: "md", headers: [] },
    },
  ],
  tasks: [],
};

function resources(path: string) {
  if (path === base) return { expert_ids: ["ops"] };
  if (path === "/experts")
    return [
      { id: "ops", label: { zh: "运维专家", en: "Ops" } },
      { id: "unenabled", name: "未启用专家" },
    ];
  if (path === base + "/files")
    return [
      {
        id: "docs",
        name: "活动需求.md",
        versions: [
          { id: "v1", version: 1, is_text: true },
          { id: "binary", version: 2, is_text: false },
        ],
      },
    ];
  if (path === base + "/artifacts")
    return [
      {
        id: "accepted",
        version_id: "accepted-version",
        name: "已确认清单.md",
        review_state: "accepted",
      },
      {
        id: "pending",
        version_id: "pending-version",
        name: "未审核资料.md",
        review_state: "pending",
      },
    ];
  throw new Error(path);
}

function Usage(props: Partial<ProjectPlansProps>) {
  const [planId, setPlanId] = useState(props.planId);
  return (
    <ProjectPlans
      projectId="p1"
      role="owner"
      onOpenThread={() => {}}
      {...props}
      planId={planId}
      onSelect={(id) => {
        setPlanId(id);
        props.onSelect?.(id);
      }}
    />
  );
}

function open(props: Partial<ProjectPlansProps> = {}) {
  return render(
    <MemoryRouter>
      <Usage {...props} />
    </MemoryRouter>,
  );
}

const computedStyle = window.getComputedStyle.bind(window);
let restoreStyle = () => {};
beforeEach(() => {
  api.mockReset();
  const spy = vi
    .spyOn(window, "getComputedStyle")
    .mockImplementation((element) => computedStyle(element));
  restoreStyle = () => spy.mockRestore();
});
afterEach(() => restoreStyle());

describe("native Chief assignment plans", () => {
  it("saves an explicitly authored draft without generating or dispatching", async () => {
    let saved = false;
    api.mockImplementation(async (path, options) => {
      if (path === plansPath && options?.method === "POST") {
        expect(JSON.parse(String(options.body))).toEqual({
          goal: draft.goal,
          source_ids: [],
          assignments: draft.assignments,
        });
        saved = true;
        return draft;
      }
      if (path === plansPath) return saved ? [draft] : [];
      if (path === plansPath + "/" + draft.id) return draft;
      return resources(path);
    });
    const user = userEvent.setup();
    const select = vi.fn();
    open({ onSelect: select });
    await user.click(
      await screen.findByRole("button", { name: "新建分工草稿" }),
    );
    await user.type(
      screen.getByRole("textbox", { name: "分工目标" }),
      draft.goal,
    );
    await user.type(
      screen.getByRole("textbox", { name: "第 1 项说明" }),
      draft.assignments[0].instruction,
    );
    expect(api.mock.calls.every(([, options]) => !options?.method)).toBe(true);
    await user.click(screen.getByRole("button", { name: "保存草稿" }));
    expect(
      await screen.findByRole("button", { name: "确认此版本并派单" }),
    ).toBeEnabled();
    expect(select).toHaveBeenCalledWith(draft.id);
    expect(
      api.mock.calls.filter(([, options]) => options?.method),
    ).toHaveLength(1);
  });

  it("generates only on click with explicitly selected accepted sources and opted-in conversation", async () => {
    api.mockImplementation(async (path, options) => {
      if (path === base + "/chief/suggest") {
        expect(options?.method).toBe("POST");
        expect(JSON.parse(String(options?.body))).toEqual({
          goal: draft.goal,
          source_ids: ["accepted-version"],
          include_conversation: true,
        });
        return { ...draft, source_ids: ["accepted-version"] };
      }
      if (path === plansPath) return [];
      if (path === plansPath + "/" + draft.id)
        return { ...draft, source_ids: ["accepted-version"] };
      return resources(path);
    });
    const user = userEvent.setup();
    open();
    await user.click(
      await screen.findByRole("button", { name: "新建分工草稿" }),
    );
    await user.type(
      screen.getByRole("textbox", { name: "分工目标" }),
      draft.goal,
    );
    await user.click(screen.getByRole("combobox", { name: "分工可用资料" }));
    expect(screen.queryByText("未审核资料.md")).not.toBeInTheDocument();
    await user.click(await screen.findByText("已验收成果：已确认清单.md"));
    await user.click(
      screen.getByRole("checkbox", { name: "生成时参考最近的 Chief 对话" }),
    );
    expect(api.mock.calls.every(([, options]) => !options?.method)).toBe(true);
    await user.click(screen.getByRole("button", { name: "生成分工草稿" }));
    expect(
      await screen.findByText(/创建时选定的资料.*已确认清单/),
    ).toBeInTheDocument();
    expect(
      api.mock.calls.filter(([, options]) => options?.method),
    ).toHaveLength(1);
  });

  it("requires saving an edit and exact owner approval before dispatch; exposes task and thread links", async () => {
    let current = draft;
    const detail = plansPath + "/" + draft.id;
    api.mockImplementation(async (path, options) => {
      if (path === plansPath) return [current];
      if (path === detail) {
        if (options?.method === "PUT") {
          const data = JSON.parse(String(options.body));
          expect(data.revision).toBe(1);
          expect(data.assignments[0].instruction).toBe("生成两份检查单");
          current = { ...current, revision: 2, assignments: data.assignments };
        }
        return current;
      }
      if (path === detail + "/confirm") {
        expect(JSON.parse(String(options?.body))).toEqual({ revision: 2 });
        current = {
          ...current,
          thread_id: "issued-thread",
          status: "dispatched",
          tasks: [{ task_id: "issued-task", message_id: "msg", position: 0 }],
        };
        return current;
      }
      return resources(path);
    });

    const user = userEvent.setup();
    const onOpenThread = vi.fn();
    open({ planId: draft.id, onOpenThread });
    const input = await screen.findByRole("textbox", { name: "第 1 项说明" });
    await user.clear(input);
    await user.type(input, "生成两份检查单");
    expect(
      screen.getByRole("button", { name: "确认此版本并派单" }),
    ).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "保存草稿" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "确认此版本并派单" }),
      ).toBeEnabled(),
    );
    await user.click(screen.getByRole("button", { name: "确认此版本并派单" }));
    expect(api.mock.calls.some(([path]) => path.endsWith("/confirm"))).toBe(
      false,
    );
    await user.click(
      await screen.findByRole("button", { name: "确认派单", exact: true }),
    );
    expect(
      await screen.findByRole("link", { name: "查看任务" }),
    ).toHaveAttribute(
      "href",
      "/projects?project=p1&view=tasks&task=issued-task",
    );
    const thread = screen.getByRole("link", { name: "打开分工讨论串" });
    expect(thread).toHaveAttribute(
      "href",
      "/projects?project=p1&thread=issued-thread",
    );
    await user.click(thread);
    expect(onOpenThread).toHaveBeenCalledWith("issued-thread");
    expect(
      api.mock.calls.filter(([path]) => path.endsWith("/confirm")),
    ).toHaveLength(1);
  });

  it("shows a shared draft read-only to a member even if backend flags it editable", async () => {
    api.mockImplementation(async (path) => {
      if (path === plansPath) return [draft];
      if (path === plansPath + "/" + draft.id) return draft;
      return resources(path);
    });
    open({ role: "member", planId: draft.id });
    expect(await screen.findByText("生成检查单")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "新建分工草稿" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "确认此版本并派单" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("textbox", { name: "第 1 项说明" }),
    ).not.toBeInTheDocument();
  });

  it("does not open the draft returned from the previously selected project", async () => {
    let finish!: (value: ProjectPlan) => void;
    const pending = new Promise((resolve) => {
      finish = resolve;
    });
    api.mockImplementation(async (path, options) => {
      if (path === plansPath && options?.method === "POST") return pending;
      if (
        path === plansPath ||
        path === "/project-workbench/projects/p2/chief/plans"
      )
        return [];
      return resources(path);
    });
    const user = userEvent.setup();
    const selected = vi.fn();
    const view = open({ onSelect: selected });
    await user.click(
      await screen.findByRole("button", { name: "新建分工草稿" }),
    );
    await user.type(
      screen.getByRole("textbox", { name: "分工目标" }),
      draft.goal,
    );
    await user.type(
      screen.getByRole("textbox", { name: "第 1 项说明" }),
      draft.assignments[0].instruction,
    );
    await user.click(screen.getByRole("button", { name: "保存草稿" }));
    view.rerender(
      <MemoryRouter>
        <Usage projectId="p2" onSelect={selected} />
      </MemoryRouter>,
    );
    await act(async () => finish(draft));
    expect(selected).not.toHaveBeenCalled();
    expect(screen.queryByText(draft.goal)).not.toBeInTheDocument();
  });

  it("reports a version conflict without dispatching a refreshed version", async () => {
    const detail = plansPath + "/" + draft.id;
    const updated = { ...draft, revision: 2 };
    let raced = false;
    api.mockImplementation(async (path) => {
      if (path === plansPath) return [draft];
      if (path === detail) return raced ? updated : draft;
      if (path === detail + "/confirm") {
        raced = true;
        throw new ApiResponseError(
          409,
          { message: "chief_revision_conflict" },
          null,
        );
      }
      return resources(path);
    });
    const user = userEvent.setup();
    open({ planId: draft.id });
    await user.click(
      await screen.findByRole("button", { name: "确认此版本并派单" }),
    );
    await user.click(
      await screen.findByRole("button", { name: "确认派单", exact: true }),
    );
    expect(
      await screen.findByText("草稿版本或状态已改变，重新加载后再操作。"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "确认此版本并派单" }),
    ).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "重新加载" }));
    expect(await screen.findByText("v2")).toBeInTheDocument();
    expect(
      api.mock.calls.filter(([path]) => path.endsWith("/confirm")),
    ).toHaveLength(1);
  });
});
