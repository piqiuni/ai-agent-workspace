# Research plugin

The optional `examples/plugins/research/plugin.json` validates a removable
personal workflow. Core WorkItem types have no literature or experiment fields.
The bundled literature and experiment records are synthetic.

Install the manifest using the existing local plugin installer, enable it
globally, then explicitly grant its declared permissions in one project's
Extensions view. Authorization is per project and bound to the manifest digest.
No installation step copies samples into a project or edits business documents.
To inspect samples, explicitly add their Markdown contents to the chosen
project's configured document sources using the normal document workflow.

The two project overview pages display bounded, read-only context search
results. Reading status and report references remain in the Markdown source;
the plugin does not maintain a second database or offer an editor.
The `reading-status` task-field declaration is informational, as in EXT01.
Experiment reports remain subject to normal independent human acceptance.

## Page contract

Host API 1.1.0 adds optional `projectPages[].view`:

```json
{ "kind": "project-context", "query": "research-paper" }
```

Only this kind and a nonempty query of at most 200 characters are accepted.
Manifests using a view must declare `requires.minHostApiVersion` of at least
1.1.0; existing declarations without a view remain valid.
There are no script, URL, file path or renderer-module options.
The host uses its authenticated project context search endpoint.
Only authorized pages mount the renderer; other projects trigger no query.
Results display title, text excerpt and source reference as escaped text.
Source references are never opened or fetched by the plugin.
Missing tools or unavailable local sources show a read-only empty/error state.
Old hosts reject the sample's minimum version instead of ignoring its view.

Disable, revoke or uninstall to remove pages. Existing literature, reports and
general tasks are untouched. Reinstall the same declaration and explicitly
authorize it again to restore views over those same source documents.
No connector, remote inference, network fetch or background operation runs.

## Follow-up capability matrix

| Scenario | Local minimum | Optional future adapter | Separate delivery |
| --- | --- | --- | --- |
| Research/experiments | Markdown papers and reports | Controlled experiment tool proposal | Dataset and run provenance |
| Development | Tasks and artifacts | Existing provider capabilities | Repository review integration |
| Office | Imported document references | Explicit document capability | Per-format export and revision |
| Notes | Markdown context | Note provider read capability | Source conflict handling |
| Feishu | Local exported references | Scoped Feishu read adapter | Tenant authorization and revocation |
| DingTalk | Local exported references | Scoped DingTalk read adapter | Organization authorization |
| Creation | Local drafts and artifact refs | Explicit media capability | Asset provenance and acceptance |
| Blender | Local render/report refs | Explicit Blender capability | Preview and confirmed execution |
| Personal calendar | Local planning notes | Scoped calendar capability | Busy/free and confirmed scheduling |

Each adapter needs its own Issue, permission contract and offline/revocation
tests. None is implemented or required by this sample. Team role templates
remain excluded.
