import path from "node:path";
import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { conversationIdentityKey, PROVIDER_IDS, type ProviderId } from "../contracts.js";
import {
  BUILTIN_NAMING_PRESETS,
  generateAutoConversationTitle,
  getConversationNamingSettings,
  normalizeNamingRule,
  resolveEffectiveNamingRule,
  saveConversationNamingSettings,
  type ConversationNamingRule,
} from "../conversationNaming.js";
import { db as coreDb } from "../db/core.js";
import { SqliteModelEndpointRepository } from "../db/modelGatewayRepository.js";
import { ensureModelGatewaySchema } from "../db/modelGatewaySchema.js";
import { VaultEndpointResolver } from "../modelGateway/chat/endpointResolver.js";
import { ModelProtocolAdapterRouter } from "../modelGateway/chat/modelProtocolAdapter.js";
import { NativeProtocolModelAdapter } from "../modelGateway/providers/nativeProtocolAdapter.js";
import { OpenAICompatibleAdapter } from "../modelGateway/providers/openaiCompatible.js";
import { sanitizeTitleOrNull } from "../sessions/titleSanitize.js";
import {
  getConversationState,
  getHost,
  listHosts,
  listProjects,
  listWorkspaces,
  saveConversationStateWithArchiveCascade,
} from "../db.js";
import { discoverIndexedSessions, invalidateSessionIndexSnapshots } from "../sessionIndex.js";

export const conversationNamingRouter = express.Router();

function workspaceBase(cwd: string | null | undefined): string {
  if (!cwd) return "";
  return path.basename(cwd.replace(/[\\/]+$/, ""));
}

async function gatherActiveSiblingTitles(input: {
  userId: string;
  projectId?: string | null;
  cwd?: string | null;
  excludeIdentityKey?: string | null;
}): Promise<string[]> {
  try {
    const hosts = listHosts(input.userId).filter((h) => h.config.enabled !== false);
    const workspaces = listWorkspaces(input.userId);
    const indexed = await discoverIndexedSessions(input.userId, {
      providers: [...PROVIDER_IDS],
      hosts,
      workspaces,
      query: "",
      archiveFilter: "0",
      statusFilter: "",
      projectFilter: input.projectId || "",
      ephemeralFilter: "exclude",
      limit: 120,
      fresh: false,
    });
    const normCwd = input.cwd ? input.cwd.replace(/[\\/]+$/, "").toLowerCase() : "";
    const out: string[] = [];
    for (const s of indexed.sessions) {
      const key = conversationIdentityKey({
        providerId: (s.provider ?? "codex") as ProviderId,
        hostId: s.hostId ?? "",
        nativeId: s.nativeId ?? s.id,
      });
      if (input.excludeIdentityKey && key === input.excludeIdentityKey) continue;
      if (!input.projectId && normCwd) {
        const sCwd = (s.cwd ?? "").replace(/[\\/]+$/, "").toLowerCase();
        if (sCwd !== normCwd) continue;
      }
      if (s.title) out.push(s.title);
      if (out.length >= 40) break;
    }
    return out;
  } catch {
    return [];
  }
}

conversationNamingRouter.get("/settings", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const settings = getConversationNamingSettings(user.id);
  res.json({ settings, presets: BUILTIN_NAMING_PRESETS });
});

conversationNamingRouter.put("/settings", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const settings = saveConversationNamingSettings(user.id, req.body?.settings ?? req.body);
  res.json({ settings });
});

const NAMING_MODEL_TIMEOUT_MS = 5_000;

async function refineTitleWithOptionalModel(input: {
  userId: string;
  prompt: string;
  fallbackTitle: string;
  rule: ConversationNamingRule;
  projectName?: string | null;
  workspaceName?: string | null;
  activeSiblingTitles: readonly string[];
}): Promise<string> {
  const endpointId = input.rule.modelEndpointId?.trim();
  const modelId = input.rule.modelId?.trim();
  if (!endpointId || !modelId) return input.fallbackTitle;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NAMING_MODEL_TIMEOUT_MS);
  try {
    ensureModelGatewaySchema(coreDb);
    const repo = new SqliteModelEndpointRepository(coreDb);
    const resolver = new VaultEndpointResolver({ repository: repo });
    const router = new ModelProtocolAdapterRouter(
      repo,
      new OpenAICompatibleAdapter({ resolver, now: () => Date.now() }),
      new NativeProtocolModelAdapter({ resolver, now: () => Date.now() }),
    );
    const sysLines = [
      `Generate a concise conversation title (max ${input.rule.maxLength} chars).`,
      `Return ONLY the title text without quotes, markdown, or explanation.`,
      `Template hint: ${input.rule.template || "{topic}"}`,
      ...(input.projectName ? [`Project: ${input.projectName}`] : []),
      ...(input.workspaceName ? [`Workspace: ${input.workspaceName}`] : []),
      ...(input.rule.customPrompt ? [`Extra instructions: ${input.rule.customPrompt}`] : []),
      ...(input.rule.referenceActiveSessions && input.activeSiblingTitles.length > 0
        ? [`Avoid duplicating active titles: ${input.activeSiblingTitles.slice(0, 12).join(" | ")}`]
        : []),
    ];
    let text = "";
    for await (const event of router.streamChat({
      userId: input.userId,
      endpointId,
      modelId,
      messages: [
        { role: "system", content: sysLines.join("\n") },
        { role: "user", content: input.prompt.slice(0, 1500) },
      ],
      maxOutputTokens: 96,
      temperature: 0.2,
      includeUsage: false,
      signal: controller.signal,
    })) {
      if (event.type === "text_delta" && event.text) text += event.text;
      if (event.type === "error") return input.fallbackTitle;
      if (text.length > 240) break;
    }
    const stripped = text.trim().replace(/^["'`«「]+|["'`»」]+$/g, "").trim();
    const cleaned = sanitizeTitleOrNull(stripped, input.rule.maxLength);
    return cleaned || input.fallbackTitle;
  } catch {
    return input.fallbackTitle;
  } finally {
    clearTimeout(timer);
  }
}

conversationNamingRouter.post("/preview", requireUser, async (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const prompt = String(body.prompt ?? "").trim().slice(0, 2000);
  if (!prompt) {
    res.status(400).json({ error: "prompt is required", code: "validation_failed" });
    return;
  }
  const projectId = typeof body.projectId === "string" ? body.projectId.trim() || null : null;
  const hostId = typeof body.hostId === "string" ? body.hostId.trim() || null : null;
  const cwd = typeof body.cwd === "string" ? body.cwd.trim() || null : null;
  const provider = typeof body.provider === "string" ? body.provider.trim() : null;
  const settings = getConversationNamingSettings(user.id);
  const resolved = resolveEffectiveNamingRule(settings, projectId);
  const rule = body.rule ? normalizeNamingRule(body.rule, resolved.rule) : resolved.rule;
  const ruleSource = body.rule ? (projectId ? "project" : "app") : resolved.ruleSource;
  const project = projectId
    ? listProjects(user.id).find((p) => p.id === projectId) ?? null
    : null;
  const host = hostId ? getHost(user.id, hostId) : null;
  const activeSiblingTitles = rule.referenceActiveSessions
    ? await gatherActiveSiblingTitles({ userId: user.id, projectId, cwd })
    : [];
  const generated = generateAutoConversationTitle({
    prompt,
    rule,
    ruleSource,
    projectName: project?.name ?? null,
    workspaceName: workspaceBase(cwd),
    hostName: host?.config.name ?? null,
    provider,
    activeSiblingTitles,
  });
  const refinedTitle = await refineTitleWithOptionalModel({
    userId: user.id,
    prompt,
    fallbackTitle: generated.title,
    rule,
    projectName: project?.name ?? null,
    workspaceName: workspaceBase(cwd),
    activeSiblingTitles,
  });
  res.json({ ...generated, title: refinedTitle });
});

conversationNamingRouter.post("/apply", requireUser, async (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const provider = String(body.provider ?? "");
  const hostId = String(body.hostId ?? "");
  const nativeId = String(body.nativeId ?? "");
  const prompt = String(body.prompt ?? "").trim().slice(0, 2000);
  const force = body.force === true;
  const projectId = typeof body.projectId === "string" ? body.projectId.trim() || null : null;
  const cwd = typeof body.cwd === "string" ? body.cwd.trim() || null : null;
  const host = getHost(user.id, hostId);
  if (!PROVIDER_IDS.includes(provider as ProviderId) || !host || !nativeId || !prompt) {
    res.status(400).json({ error: "provider, hostId, nativeId, and prompt are required", code: "validation_failed" });
    return;
  }
  const settings = getConversationNamingSettings(user.id);
  const { rule, ruleSource } = resolveEffectiveNamingRule(settings, projectId);
  if (!rule.enabled && !force) {
    res.json({
      applied: false,
      title: null,
      reason: "disabled",
      ruleSource,
      preset: rule.preset,
      matchedType: null,
      referencedActiveTitles: [],
      deduplicated: false,
    });
    return;
  }
  const identityKey = conversationIdentityKey({
    providerId: provider as ProviderId,
    hostId,
    nativeId,
  });
  const existing = getConversationState(user.id, identityKey);
  if (!force && rule.preserveManualTitle && existing?.customTitle?.trim()) {
    res.json({
      applied: false,
      title: existing.customTitle,
      reason: "manual_title_preserved",
      ruleSource,
      preset: rule.preset,
      matchedType: null,
      referencedActiveTitles: [],
      deduplicated: false,
    });
    return;
  }
  const project = projectId
    ? listProjects(user.id).find((p) => p.id === projectId) ?? null
    : null;
  const activeSiblingTitles = rule.referenceActiveSessions
    ? await gatherActiveSiblingTitles({
        userId: user.id,
        projectId,
        cwd,
        excludeIdentityKey: identityKey,
      })
    : [];
  const generated = generateAutoConversationTitle({
    prompt,
    rule,
    ruleSource,
    projectName: project?.name ?? null,
    workspaceName: workspaceBase(cwd),
    hostName: host.config.name,
    provider,
    activeSiblingTitles,
  });
  const refinedTitle = await refineTitleWithOptionalModel({
    userId: user.id,
    prompt,
    fallbackTitle: generated.title,
    rule,
    projectName: project?.name ?? null,
    workspaceName: workspaceBase(cwd),
    activeSiblingTitles,
  });
  saveConversationStateWithArchiveCascade({
    userId: user.id,
    conversationId: identityKey,
    provider,
    hostId,
    nativeId,
    customTitle: refinedTitle,
  });
  invalidateSessionIndexSnapshots(user.id);
  res.json({ applied: true, reason: "applied", ...generated, title: refinedTitle });
});
