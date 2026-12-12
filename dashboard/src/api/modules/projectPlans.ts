import { request } from "../request";
import { getProjectArtifacts, getProjectFiles } from "./projectAssets";

export type PlanSummary = {
  id: string;
  goal: string;
  revision: number;
  status: "draft" | "dispatched";
  goal_id: string | null;
  thread_id: string | null;
  updated_at: number;
};

export type PlanAssignment = {
  expert_id: string;
  instruction: string;
  version_ids: string[];
  delivery: { format: "md" | "csv"; headers: string[] };
};

export type ProjectPlan = PlanSummary & {
  can_manage: boolean;
  source_ids: string[];
  assignments: PlanAssignment[];
  tasks: { position: number; task_id: string; message_id: string }[];
};

const projectPath = (id: string) =>
  "/project-workbench/projects/" + encodeURIComponent(id);
const plansPath = (id: string) => projectPath(id) + "/chief/plans";
const planPath = (id: string, plan: string) =>
  plansPath(id) + "/" + encodeURIComponent(plan);

function read<T>(path: string, signal: AbortSignal) {
  return request<T>(path, { signal, cache: "no-store" });
}

function write(
  path: string,
  method: "POST" | "PUT",
  body: object,
  signal: AbortSignal,
) {
  return request<ProjectPlan>(path, {
    method,
    body: JSON.stringify(body),
    signal,
  });
}

type PlanInput = { goal: string; source_ids: string[] };

export function getProjectPlans(projectId: string, signal: AbortSignal) {
  return read<PlanSummary[]>(plansPath(projectId), signal);
}

export function getProjectPlan(
  projectId: string,
  planId: string,
  signal: AbortSignal,
) {
  return read<ProjectPlan>(planPath(projectId, planId), signal);
}

export function createProjectPlan(
  projectId: string,
  body: PlanInput & { assignments: PlanAssignment[] },
  signal: AbortSignal,
) {
  return write(plansPath(projectId), "POST", body, signal);
}

export function suggestProjectPlan(
  projectId: string,
  body: PlanInput & { include_conversation: boolean },
  signal: AbortSignal,
) {
  return write(projectPath(projectId) + "/chief/suggest", "POST", body, signal);
}

export function editProjectPlan(
  projectId: string,
  planId: string,
  body: { goal: string; revision: number; assignments: PlanAssignment[] },
  signal: AbortSignal,
) {
  return write(planPath(projectId, planId), "PUT", body, signal);
}

export function confirmProjectPlan(
  projectId: string,
  planId: string,
  revision: number,
  signal: AbortSignal,
) {
  return write(
    planPath(projectId, planId) + "/confirm",
    "POST",
    { revision },
    signal,
  );
}

type Expert = {
  id: string;
  name?: string;
  label?: { zh?: string; en?: string };
};

export async function getPlanInputs(projectId: string, signal: AbortSignal) {
  const [project, experts, files, artifacts] = await Promise.all([
    read<{ expert_ids: string[] }>(projectPath(projectId), signal),
    read<Expert[]>("/experts", signal),
    getProjectFiles(projectId, signal),
    getProjectArtifacts(projectId, signal),
  ]);
  const enabled = new Set(project.expert_ids);
  return {
    experts: experts.filter((expert) => enabled.has(expert.id)),
    fileVersions: files.flatMap((file) =>
      file.versions
        .filter((version) => version.is_text)
        .map((version) => ({
          value: version.id,
          label: `${file.name} · v${version.version}`,
        })),
    ),
    acceptedArtifacts: artifacts
      .filter((artifact) => artifact.review_state === "accepted")
      .map((artifact) => ({
        value: artifact.version_id,
        label: artifact.name,
      })),
  };
}

export type PlanInputs = Awaited<ReturnType<typeof getPlanInputs>>;
