import type { onboarding as zhOnboarding } from '../zh-CN/onboarding';

export const onboarding: Record<keyof typeof zhOnboarding, string> = {
  'onboarding.dialogLabel': 'Sovrel first-launch onboarding wizard',
  'onboarding.stepCounter': 'Step {current} of {total}',
  'onboarding.step1.tab': 'Welcome',
  'onboarding.step2.tab': 'Local CLIs',
  'onboarding.step3.tab': 'Appearance',
  'onboarding.step4.tab': 'Shortcuts',
  'onboarding.action.skip': 'Skip tour',
  'onboarding.action.back': 'Back',
  'onboarding.action.next': 'Next',
  'onboarding.action.finish': 'Start using Sovrel',
  'onboarding.action.reprobe': 'Re-probe CLIs',
  'onboarding.action.probing': 'Probing…',

  'onboarding.step1.badge': 'Sovrel Native Multi-Agent Workbench',
  'onboarding.step1.title': 'Welcome to Sovrel',
  'onboarding.step1.subtitle':
    'Orchestrate multiple coding agents, remote hosts, and declarative plugins in one sovereign workbench.',
  'onboarding.step1.pillar1.title': 'Native Multi-CLI Sovereignty',
  'onboarding.step1.pillar1.desc':
    'Drive Codex, Claude Code, and AGY side by side with native capabilities and full local context ownership.',
  'onboarding.step1.pillar2.title': 'Cross-Host SSH & Mobile PWA',
  'onboarding.step1.pillar2.desc':
    'Work seamlessly across local and SSH development hosts, and approve or follow sessions from your mobile PWA.',
  'onboarding.step1.pillar3.title': 'Real-Time Usage & Quota Insights',
  'onboarding.step1.pillar3.desc':
    'Track cross-host token spend and costs alongside native rate-limit windows and monthly budget headroom.',
  'onboarding.step1.pillar4.title': 'Zero-Code-Risk Plugin Ecosystem',
  'onboarding.step1.pillar4.desc':
    'Strictly validated declarative sovrel-plugin-v2 manifests deliver curated prompts, workflows, and status widgets.',

  'onboarding.step2.title': 'Local CLI Auto-Detection',
  'onboarding.step2.subtitle':
    'Check availability and versions of Codex, Claude Code, and AGY on your local host, with quick setup hints.',
  'onboarding.step2.hostLabel': 'Target host: {host}',
  'onboarding.step2.noHost':
    'No local host is configured yet. Click Re-probe to prepare the default local host automatically.',
  'onboarding.step2.status.available': 'Ready',
  'onboarding.step2.status.missing': 'Not found',
  'onboarding.step2.status.unsupported': 'Unsupported',
  'onboarding.step2.status.unknown': 'Pending',
  'onboarding.step2.versionLabel': 'Version {version}',
  'onboarding.step2.installHint.codex':
    'Install guide: npm i -g @openai/codex, then run codex login',
  'onboarding.step2.installHint.claude':
    'Install guide: npm i -g @anthropic-ai/claude-code, then run claude to sign in',
  'onboarding.step2.installHint.agy':
    'Install guide: install the Antigravity CLI and ensure agy is available on PATH',
  'onboarding.step2.probeError': 'Environment probe failed: {detail}',

  'onboarding.step3.title': 'Quick Appearance & Font Presets',
  'onboarding.step3.subtitle':
    'Pick your favorite color theme and reading scale. Changes apply immediately and can be tuned anytime in Settings.',
  'onboarding.step3.themeLabel': 'Color theme',
  'onboarding.step3.themeDark': 'Dark Industrial',
  'onboarding.step3.themeLight': 'Light High-Contrast',
  'onboarding.step3.themeSystem': 'Follow System',
  'onboarding.step3.fontLabel': 'Font size',
  'onboarding.step3.fontCompact': 'Compact',
  'onboarding.step3.fontStandard': 'Standard',
  'onboarding.step3.fontLarge': 'Large',
  'onboarding.step3.fontXLarge': 'XL',
  'onboarding.step3.previewBadge': 'Live preview',
  'onboarding.step3.previewTitle': 'Sovrel Workbench Typography Preview',
  'onboarding.step3.previewBody':
    'Agent transcripts, code diffs, and status cards immediately adapt to your selected theme and text density.',

  'onboarding.step4.title': 'Shortcuts & Getting Started',
  'onboarding.step4.subtitle':
    'Remember three core shortcuts to jump domains, split panes, and summon Quick Compose.',
  'onboarding.step4.shortcut1.keys': 'Alt + 1..5',
  'onboarding.step4.shortcut1.title': 'Fast Domain Switching',
  'onboarding.step4.shortcut1.desc':
    'Jump straight between Sessions, Orchestrate, Nodes, Usage, and Extensions.',
  'onboarding.step4.shortcut2.keys': 'Ctrl + \\',
  'onboarding.step4.shortcut2.title': 'Dual-Pane Split Stage',
  'onboarding.step4.shortcut2.desc':
    'Toggle a secondary split pane to inspect another agent, terminal, or diff side by side.',
  'onboarding.step4.shortcut3.keys': 'Ctrl + Shift + Space',
  'onboarding.step4.shortcut3.title': 'Global Quick Compose',
  'onboarding.step4.shortcut3.desc':
    'Summon a floating prompt overlay from any desktop window without breaking flow.',
  'onboarding.step4.reopenHint':
    'Clicking Start using Sovrel marks onboarding complete; you can reopen this tour anytime.',

  'onboarding.bundle.title': 'Plugin Bundle JSON Export & Import',
  'onboarding.bundle.subtitle':
    'Export installed or starter manifests into one shareable JSON bundle; every imported item is validated server-side before install.',
  'onboarding.bundle.exportInstalled': 'Export installed bundle',
  'onboarding.bundle.exportAll': 'Export starter bundle',
  'onboarding.bundle.importFile': 'Load JSON file',
  'onboarding.bundle.validate': 'Validate & preview bundle',
  'onboarding.bundle.validating': 'Validating…',
  'onboarding.bundle.installValid': 'Install valid ({count})',
  'onboarding.bundle.installing': 'Installing…',
  'onboarding.bundle.placeholder':
    'Paste { "plugins": [ ... ] } or an array of plugin manifests…',
  'onboarding.bundle.editorLabel': 'Plugin bundle JSON input',
  'onboarding.bundle.exportedNotice':
    'Exported bundle JSON with {count} plugin manifest(s).',
  'onboarding.bundle.parseError': 'Invalid bundle JSON: {detail}',
  'onboarding.bundle.emptyError':
    'No plugin manifests found in bundle (expected a plugins array or manifest array).',
  'onboarding.bundle.previewSummary':
    'Validated bundle: {valid} passed, {invalid} failed.',
  'onboarding.bundle.itemValid': 'Valid',
  'onboarding.bundle.itemInvalid': 'Invalid',
  'onboarding.bundle.installSummary':
    'Bundle install finished: {installed} installed, {failed} skipped or failed.',

  'onboarding.action.startTour': 'Start spotlight tour',
  'onboarding.tour.dialogLabel': 'Sovrel spotlight feature tour',
  'onboarding.tour.progress': 'Step {current} of {total}',
  'onboarding.tour.prev': 'Previous',
  'onboarding.tour.next': 'Next',
  'onboarding.tour.skip': 'Skip tour',
  'onboarding.tour.finish': 'Done',
  'onboarding.tour.replayHint': 'You can replay this tour or the setup wizard anytime from Settings → General.',
  'onboarding.tour.step.activityBar.title': 'Activity Bar (Alt+1..8)',
  'onboarding.tour.step.activityBar.desc':
    'Switch between Sessions, Workspaces, Plan, Orchestrate, Nodes, Extensions, Usage, and Schedules. Hover any icon for a full description.',
  'onboarding.tour.step.rail.title': 'Hosts & Workspaces Sidebar',
  'onboarding.tour.step.rail.desc':
    'Browse projects and sessions grouped by host, search across hosts, filter statuses, or spin up new task workspaces.',
  'onboarding.tour.step.tabs.title': 'Session Tabs & Split Stage',
  'onboarding.tour.step.tabs.desc':
    'Switch open conversations, terminals, and web previews in one bar. Scroll horizontally with the mouse wheel or press Ctrl+\\ to split panes.',
  'onboarding.tour.step.commandPalette.title': 'Command Palette (Ctrl+K)',
  'onboarding.tour.step.commandPalette.desc':
    'Jump to sessions, switch domains, or run frequent commands straight from the keyboard.',
  'onboarding.tour.step.inspector.title': 'Right Inspector Switch',
  'onboarding.tour.step.inspector.desc':
    'Toggle Changes, Git Diff, Terminal, Preview, and Worker panels side by side with your active conversation.',
  'onboarding.tour.step.footer.title': 'Approval Inbox & Settings',
  'onboarding.tour.step.footer.desc':
    'Review pending approvals and open Settings here. Replay the setup wizard or this tour anytime under Settings → General.',
  'onboarding.import.tab': 'Import Workspaces',
  'onboarding.import.title': 'Scan & Import Existing CLI Workspaces',
  'onboarding.import.subtitle': 'Optional step: discover repositories already used by Codex, Claude, AGY, and Paseo on this machine.',
  'onboarding.import.scanBtn': 'Rescan',
  'onboarding.import.scanning': 'Scanning existing CLI workspaces…',
  'onboarding.import.empty': 'No new CLI workspaces were detected. You can skip this step and add projects later.',
  'onboarding.import.error': 'Failed to scan workspaces: {detail}',
  'onboarding.import.skipStep': 'Skip this step',
  'onboarding.import.importBtn': 'Import selected ({count})',
  'onboarding.import.importing': 'Importing…',
  'onboarding.import.importedNotice': 'Imported {count} workspace(s).',
  'onboarding.import.filterAll': 'All',
};
