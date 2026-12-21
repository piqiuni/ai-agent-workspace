import { isSupportedImageMime } from "../../sessions/imagePayload.js";
import {
  AcpProviderError,
  type AcpPromptCapabilities,
  type AcpPromptImage,
} from "./types.js";

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function parseSessionCapabilities(init: unknown): Record<string, unknown> | null {
  const record = recordOf(init);
  if (!record) return null;
  return recordOf(record.sessionCapabilities ?? record.session_capabilities);
}

export function parsePromptCapabilities(init: unknown): AcpPromptCapabilities | null {
  const record = recordOf(init);
  const agent = recordOf(record?.agentCapabilities ?? record?.agent_capabilities);
  if (!agent) return null;
  const raw = recordOf(agent.promptCapabilities ?? agent.prompt_capabilities);
  if (!raw) return { image: false, audio: false, embeddedContext: false };
  return {
    image: typeof raw.image === "boolean" ? raw.image : raw.image === undefined ? false : null,
    audio: raw.audio === true,
    embeddedContext: raw.embeddedContext === true || raw.embedded_context === true,
  };
}

export function buildAcpPromptBlocks(
  prompt: string,
  images: readonly AcpPromptImage[],
): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [];
  if (prompt.trim()) blocks.push({ type: "text", text: prompt });
  for (const image of images) {
    const mimeType = image.mimeType.trim().toLowerCase();
    const data = image.data.replace(/\s+/g, "");
    if (!isSupportedImageMime(mimeType)) {
      throw new AcpProviderError(415, "unsupported_media_type", "unsupported image MIME type");
    }
    if (!data || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
      throw new AcpProviderError(400, "validation_failed", "invalid base64 image payload");
    }
    blocks.push({ type: "image", mimeType, data });
  }
  return blocks;
}
