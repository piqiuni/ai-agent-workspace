# ADR 0031: 项目插件扩展点、权限与撤销契约

- Status: Frozen candidate for #268 review; accepted only after merge
- Date: 2026-12-13
- Work package: `#268` PM15
- Roadmap: [`#247` Sovrel 第二轮总计划](https://github.com/piqiuni/ai-agent-workspace/issues/247)
- Related ADRs: [ADR 0017](0017-acp-adapter-and-gateway-worker-dispatch.md), [ADR 0019](0019-worker-apply-safety.md), [ADR 0022](0022-task-retry-boundary.md), [ADR 0025](0025-local-plugin-manifest-and-collab-channel-boundary.md), [ADR 0027](0027-plugin-ecosystem-v2-contributions-and-local-lifecycle.md), [ADR 0029](0029-native-project-management-and-worktree-coupling.md), [ADR 0030](0030-second-wave-project-management-contract.md)

## 1. Context

ADR 0025 and ADR 0027 established a declarative, zero-code-execution plugin
system. `sovrel-plugin-v1` and `sovrel-plugin-v2` can expose read-only panels,
safe HTTPS links, navigation actions, prompt drafts, delegation presets, and
read-only status widgets. They do not define project-scoped contributions.

ADR 0030 makes the project plugin grant the sole writer of plugin authorization
and requires project identity to remain an opaque UUID. A global plugin toggle
cannot substitute for that project-scoped authorization. This ADR freezes the
manifest and authorization contract needed by `#269` and later plugin work; it
does not implement a management UI or a project data store.

## 2. Decision

### 2.1 Schema versions and fallback

Add the declarative manifest schema `sovrel-plugin-v3`.

| Manifest schema | Host behavior |
| --- | --- |
| `sovrel-plugin-v1` | Accepted unchanged. Legacy fields retain their v1 meaning. Project contribution arrays normalize to empty. |
| `sovrel-plugin-v2` | Accepted unchanged. Prompt, workflow, widget, and link contributions retain their v2 meaning. Project contribution arrays normalize to empty. |
| `sovrel-plugin-v3` | Adds explicit project extension declarations, permissions, and version requirements. |

`SUPPORTED_PLUGIN_SCHEMAS` is ordered as v1, v2, v3. The discovery envelope
advertises `sovrel-plugin-v3`; this is an additive response-schema update.

If a v1 or v2 manifest declares a v3-only field or capability, the whole
manifest is rejected with `v3_feature_requires_v3_schema`. A v3 manifest may
continue to use compatible v1/v2 capabilities and fields. Unknown fields,
capabilities, permissions, contracts, enums, and nested keys are rejected.
There is no implicit downgrade from v3 to v2.

### 2.2 Namespace and contribution identity

The plugin `id` is the immutable namespace. No second namespace field is
accepted. Plugin IDs remain globally unique under the existing
`duplicate_id` discovery rule, so a namespace collision is a plugin identity
collision and all colliding manifests are rejected.

Stable contribution identity is:

```text
plugin:<plugin-id>/<kind>/<contribution-id>
```

The kind is one of:

```text
project-page | task-field | artifact-type | project-quick-action
```

Both the plugin ID and contribution ID use the v1/v2 identifier grammar:

```text
^[a-z0-9][a-z0-9-_]{1,47}$
```

The contribution ID is unique within its plugin and kind. The same final ID
in a different namespace is a different contribution and remains locatable by
its full identity. A duplicate namespace or full contribution ID fails closed.
Existing discovery rejects duplicate plugin IDs; contract preflight also
exposes namespace and contribution conflict lists before installation.

### 2.3 Declarative project extension points

| Capability | Manifest field | Permission | Shape and hard limits |
| --- | --- | --- | --- |
| `project-pages` | `projectPages` | `project.page.read` | `1..8` items; `slot` is `project-overview`, `task-detail`, or `artifact-detail`; text only |
| `task-fields` | `taskFields` | `project.task-field.declare` | `1..16` items; `valueType` is `text`, `number`, `date`, `boolean`, or `enum`; enum has `1..16` unique options |
| `artifact-types` | `artifactTypes` | `project.artifact-type.declare` | `1..12` items; locator kinds are `file`, `url`, `diff`, `report`, or `note` |
| `project-quick-actions` | `projectQuickActions` | `project.quick-action.invoke` | `1..8` navigation-only actions from the fixed project action enum |

The manifest `permissions` array must be the exact minimum union required by
its declared project capabilities. A capability without its permission fails
with `missing_permission`; a permission without its capability fails with
`invalid_permissions`; an unknown permission fails with `unknown_permission`.

There is intentionally no `project.write`, arbitrary route, HTML, script,
URL-template, shell, or custom data-source permission. Task field and artifact
type declarations describe contracts. They do not authorize plugin code to
write tracker content, artifact bytes, or project metadata.

Project quick actions are restricted to:

```text
open-project-overview | open-project-tasks | open-project-roadmap |
open-project-okr | open-project-artifacts | open-project-settings
```

They only navigate inside the authenticated UI. They cannot dispatch a Worker,
invoke an approval, send a message, or perform a network request.

### 2.4 Global enablement versus project grant

These are separate facts and must never be collapsed into one boolean:

| Fact | Owner | Scope | Effect |
| --- | --- | --- | --- |
| Global enablement | Host/user preference | Installation-wide | A disabled plugin exposes no contributions in any project |
| Project grant | Hub project grant | One opaque `projectId` | An active grant permits only its declared permission subset in that project |
| Compatibility | Plugin host contract | Host-wide | An incompatible plugin is unavailable without rewriting its manifest |

An active grant contains:

```ts
interface PluginProjectGrant {
  grantId: string;
  projectId: string;
  pluginId: string;
  namespace: string;
  permissions: PluginProjectPermission[];
  status: "active" | "revoked";
  grantedAt: number;
  revokedAt: number | null;
  revision: number;
}
```

`projectId` is the ADR 0030 opaque Project ID. A project name, repository slug,
workspace path, or issue number is never accepted as grant scope. A grant from
another project does not authorize a contribution.

Availability requires all of the following:

1. the manifest is compatible with the host;
2. global enablement is on for this plugin ID;
3. exactly one active grant matches project, plugin, and namespace;
4. the grant contains every permission required by the active contribution.

Global enablement alone produces `project_grant_missing`. A grant alone while
globally disabled produces `globally_disabled`. More than one matching active
grant produces `project_grant_conflict`; grants are not merged. Any missing
permission produces `permission_denied` with a machine-readable list.

### 2.5 Version negotiation

`sovrel-plugin-v3` requires:

```json
{
  "requires": {
    "minHostApiVersion": "1.0.0",
    "contracts": {
      "project-management": 2,
      "plugin-contributions": 3
    }
  }
}
```

`minHostApiVersion` is the minimum plugin host API version, not the product
package release version. Contract versions are positive integers and exact
matches. The manifest contract is limited to these comparisons; it cannot
contain an executable expression or dependency resolver.

| Condition | Result |
| --- | --- |
| v1/v2 manifest without `requires` | Compatible; safe legacy fallback |
| Required host API is at least the provided host API | Compatible |
| Required host API is newer than the provided host API | Reject with `host_version_incompatible` |
| Declared contract is unknown | Reject with `unknown_contract` |
| Declared contract version differs from the supported version | Reject with `contract_version_incompatible` |
| Malformed requirements object or semver | Reject with `invalid_requires` or `host_version_incompatible` |

There is no automatic migration or partial activation of an incompatible v3
manifest. Legacy v1/v2 manifests remain the only safe fallback path.

### 2.6 Revocation, disable, and uninstall

| Action | Immediate behavior | Retained data | Source rewrite |
| --- | --- | --- | --- |
| Global disable | All plugin contributions disappear from every project | Project field values, artifacts, and grant records remain | Never |
| Project revoke | Access becomes unavailable immediately with `project_grant_revoked` | Grant row remains with `status: "revoked"`, timestamp, and revision; project data remains | Never |
| Re-enable / re-grant | A new explicit active grant is required; revocation is not silently undone | Existing project values remain available to the authorized projection | Never |
| Uninstall | The controlled plugin package is removed; unknown contributions show as unavailable | Original project field values, artifact references, and content remain readable | Never |

Revocation changes authorization, not data ownership. Disable and uninstall do
not delete source Markdown, tracker content, artifact bytes, Run history, or
project metadata. They do not rewrite `.sovrel/project.yaml`,
`.sovrel/issues/*.md`, GitHub Issues, or plugin manifests. Reinstalling under
the same namespace can reattach to the retained contribution identities.

## 3. Diagnostics

| Code or reason | Meaning |
| --- | --- |
| `v3_feature_requires_v3_schema` | v1/v2 manifest attempted a v3 field or capability |
| `invalid_requires` | `requires` is missing or not an object |
| `host_version_incompatible` | Minimum host API cannot be met |
| `unknown_contract` | Contract ID or contract version target is not provided |
| `contract_version_incompatible` | Requested contract version is not the supported version |
| `unknown_permission` | A permission is not in the fixed v3 vocabulary |
| `missing_permission` | A declared project capability lacks its permission |
| `invalid_permissions` | Permissions are duplicated, unused, over limit, or malformed |
| `invalid_project_pages` | Project page shape, slot, count, or text is invalid |
| `invalid_task_fields` | Task field shape, value type, enum, count, or id is invalid |
| `invalid_artifact_types` | Artifact type shape, locator kind, count, or id is invalid |
| `invalid_project_quick_actions` | Project quick action shape, action, count, or id is invalid |
| `duplicate_namespace` | Two installations claim the same namespace |
| `duplicate_contribution_id` | Two manifests claim the same full contribution identity |
| `project_grant_missing` | No grant exists for this project |
| `project_grant_revoked` | The matching grant was revoked |
| `project_grant_conflict` | More than one active matching grant exists |
| `permission_denied` | The active grant lacks required contribution permissions |
| `globally_disabled` | The installation-wide enable preference is off |
| `incompatible` | Host/contract negotiation failed |

## 4. Boundary with MCP, Skills, events, and services

| Surface | Boundary |
| --- | --- |
| MCP | A plugin manifest cannot declare an MCP server, tool, connection, token, or execution capability. MCP remains in the existing authenticated MCP configuration and approval path. |
| Skills | A plugin manifest cannot install, import, or invoke a Skill. Skills remain Agent/repository assets with their existing provenance and review rules. |
| Events | A plugin cannot subscribe to Gateway events, webhooks, or SSE channels through a manifest. Event consumers use the existing authenticated event systems and authorization. |
| Independent services | A plugin cannot register a route, reverse proxy, host, service mapping, or network poller. Service access remains under the existing service/auth/path boundaries. |
| Code | No `eval`, `new Function`, dynamic import, `require`, `child_process`, Web Worker, WASM, or arbitrary script execution. |
| Network | No default network access. Only the existing v1/v2 safe HTTPS link rendering is allowed; manifest installation never fetches a URL. |
| Auth and approval | A plugin grant cannot bypass Gateway login, ownership checks, CSRF, `fsFence`, Provider capability gates, approvals, or worker apply/review rules. |
| Secrets | Manifests, grants, and project field values may not read or write the OS key store, `SecretBundle`, cookies, tokens, SSH keys, or environment secrets. |

## 5. Scope and non-goals

- This ADR freezes manifests, normalized types, compatibility negotiation,
  grant decisions, and contract tests only.
- `#269` owns project-scoped plugin management UI and declarative slot rendering.
- `#250` owns WorkItem type and lossless Markdown implementation.
- `#266` owns Artifact identity and persistence.
- This issue does not add a new HTTP mutation endpoint, management screen,
  database migration, plugin marketplace, remote package fetch, team role
  template, personal work mode, or executable plugin sandbox.
- No automatic merge, publish, dispatch, approval, acceptance, status closure,
  write replay, or source-file rewrite is introduced.

## 6. Acceptance gates

1. A legal v3 manifest validates and exposes four stable project contribution
   identities under the plugin namespace.
2. v1/v2 manifests pass unchanged; v1/v2 attempts to use v3 fields fail with
   `v3_feature_requires_v3_schema`.
3. Unknown fields, capabilities, permissions, contracts, duplicate namespace or
   contribution IDs, and over-limit arrays fail closed.
4. Missing permissions and missing/revoked project grants deny access while
   global enablement remains a separate decision input.
5. Incompatible host/contract requirements produce machine-readable diagnostics.
6. Revocation immediately removes availability without deleting data or
   rewriting source files; disable leaves the original normalized fields
   readable; uninstall leaves project data readable.
7. Static audit confirms zero dynamic code execution, remote fetch, or secret
   store access in the contract modules.

## 7. References

- [ADR 0025: Local declarative plugin manifest and collaboration boundary](0025-local-plugin-manifest-and-collab-channel-boundary.md)
- [ADR 0027: Plugin ecosystem v2 contributions and local lifecycle](0027-plugin-ecosystem-v2-contributions-and-local-lifecycle.md)
- [ADR 0030: Second-wave project management contract](0030-second-wave-project-management-contract.md)
- [Plugin developer guide](../PLUGINS.md)
- [Plugin schema](../../server/src/plugins/schema.ts)
- [Project extension contract](../../server/src/plugins/projectExtensions.ts)
- [Project access contract](../../server/src/plugins/projectAccess.ts)
- [Compatibility negotiation](../../server/src/plugins/pluginCompatibility.ts)
