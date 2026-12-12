import { request } from "../request";

export type GoalStageInput = {
  plan_id: string;
  revision: number;
  criteria: string;
  require_artifacts: boolean;
};

export type GoalSummary = {
  id: string;
  title: string;
  status: "draft" | "active" | "completed" | "canceled";
  current_stage: number | null;
  updated_at: number;
};

export type GoalStageTask = {
  task_id: string;
  expert_id: string;
  instruction: string;
  run_id: string;
  attempt: number;
  status:
    | "queued"
    | "running"
    | "succeeded"
    | "failed"
    | "interrupted"
    | "canceled";
  artifact_id: string | null;
  review_state: "pending" | "accepted" | "rejected" | null;
};

export type GoalStage = {
  position: number;
  plan_id: string;
  plan_revision: number;
  title: string;
  criteria: string;
  require_artifacts: boolean;
  thread_id: string | null;
  status: "pending" | "active" | "passed" | "canceled";
  started_at: number | null;
  accepted_at: number | null;
  tasks: GoalStageTask[];
  task_plan: { expert_id: string; instruction: string }[];
  can_accept: boolean;
  evidence: { task_id: string; run_id: string; artifact_id: string | null }[];
};

export type ProjectGoal = GoalSummary & {
  project_id: string;
  can_manage: boolean;
  stages: GoalStage[];
};

export type GoalDraftOption = {
  id: string;
  goal: string;
  revision: number;
  status: "draft" | "dispatched";
  goal_id: string | null;
};

export type GoalAction =
  | { kind: "start" }
  | { kind: "cancel" }
  | { kind: "advance"; position: number };

const base = (projectId: string) =>
  "/project-workbench/projects/" + encodeURIComponent(projectId);
const goalPath = (projectId: string, goalId: string) =>
  base(projectId) + "/goals/" + encodeURIComponent(goalId);

export function getProjectGoals(projectId: string, signal?: AbortSignal) {
  return request<GoalSummary[]>(base(projectId) + "/goals", { signal });
}

export function getProjectGoal(
  projectId: string,
  goalId: string,
  signal?: AbortSignal,
) {
  return request<ProjectGoal>(goalPath(projectId, goalId), { signal });
}

export function getGoalDraftOptions(projectId: string, signal?: AbortSignal) {
  return request<GoalDraftOption[]>(base(projectId) + "/chief/plans", {
    signal,
  });
}

export function createProjectGoal(
  projectId: string,
  title: string,
  stages: GoalStageInput[],
  signal?: AbortSignal,
) {
  return request<ProjectGoal>(base(projectId) + "/goals", {
    method: "POST",
    body: JSON.stringify({ title, stages }),
    signal,
  });
}

export function runGoalAction(
  projectId: string,
  goalId: string,
  action: GoalAction,
  signal?: AbortSignal,
) {
  return request<ProjectGoal>(goalPath(projectId, goalId) + "/" + action.kind, {
    method: "POST",
    ...(action.kind === "advance"
      ? { body: JSON.stringify({ position: action.position }) }
      : {}),
    signal,
  });
}
