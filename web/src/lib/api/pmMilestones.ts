import { request } from './core';
import type { ProjectMilestoneView } from './types/pmMilestones';

export function getPmMilestones(projectId: string, timeZone: string): Promise<ProjectMilestoneView> {
  return request(`/projects/${encodeURIComponent(projectId)}/pm/milestones?timeZone=${encodeURIComponent(timeZone)}`);
}
