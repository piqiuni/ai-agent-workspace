import { MOBILE_PROTOCOL_VERSION } from "./protocol.js";
import {
  addIssue,
  childPath,
  hasOwn,
  readStringField,
  type ValidationContext,
} from "./validation-core.js";

export function readVersionAndType(
  context: ValidationContext,
  value: Record<string, unknown>,
  path: string,
): boolean {
  if (!hasOwn(value, "v")) {
    addIssue(context, childPath(path, "v"), "missing_field", "Missing required field 'v'");
    return false;
  }
  if (typeof value.v !== "number" || !Number.isSafeInteger(value.v)) {
    addIssue(context, childPath(path, "v"), "expected_integer", "Protocol version must be an integer");
    return false;
  }
  if (value.v !== MOBILE_PROTOCOL_VERSION) {
    addIssue(
      context,
      childPath(path, "v"),
      "unsupported_protocol_version",
      `Unsupported protocol version: ${value.v}`,
    );
    return false;
  }
  const type = readStringField(context, value, "type", path, {
    required: true,
    minLength: 1,
    maxLength: 64,
    pattern: /^[a-z][a-z0-9._-]*$/,
  });
  return type !== undefined;
}
