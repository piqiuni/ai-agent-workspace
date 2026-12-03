// Barrel for the domain modules under ./api. Kept so existing `./api`
// consumers do not need to change their imports.
export * from './api/types';
export type {
  TaskAvailability,
  TaskItem,
  TaskKind,
  TaskListQuery,
  TaskOperation,
  TaskOperationsResponse,
  TaskOperationOutcome,
  TaskSourceFreshness,
  TaskState,
  TasksResponse,
} from './api/tasks';
export type { HubClient, HubClientOptions } from './api/core';
export {
  ApiError,
  configureHubClient,
  createHubClient,
  fetchHubStream,
} from './api/core';
export { agyStreamPath, streamPath } from './api/streams';
export { codexTerminalSocketUrl } from './api/terminal';
export { mediaUrlOf } from './api/media';

import { authApi } from './api/auth';
import { delegationsApi } from './api/delegations';
import { hostsApi } from './api/hosts';
import { mediaApi } from './api/media';
import { memoryApi } from './api/memory';
import { projectsApi } from './api/projects';
import { providersApi } from './api/providers';
import { servicesApi } from './api/services';
import { sessionsApi } from './api/sessions';
import { tasksApi } from './api/tasks';
import { terminalApi } from './api/terminal';
import { workersApi } from './api/workers';

export const api = {
  ...authApi,
  ...delegationsApi,
  ...hostsApi,
  ...providersApi,
  ...servicesApi,
  ...sessionsApi,
  ...tasksApi,
  ...projectsApi,
  ...memoryApi,
  ...terminalApi,
  ...workersApi,
  ...mediaApi,
};
