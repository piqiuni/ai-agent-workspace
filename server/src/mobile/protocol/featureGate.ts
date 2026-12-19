export const MOBILE_PROTOCOL_FEATURE_ENV = "SOVREL_MOBILE_PROTOCOL";

export interface MobileProtocolFeatureGate {
  readonly enabled: boolean;
  readonly rawValue: string | undefined;
  readonly invalid: boolean;
  readonly reason: "enabled" | "disabled" | "default_disabled" | "invalid_value";
}

export function readMobileProtocolFeatureGate(
  env: NodeJS.ProcessEnv = process.env,
): MobileProtocolFeatureGate {
  const rawValue = env[MOBILE_PROTOCOL_FEATURE_ENV];
  if (rawValue === undefined || rawValue === "") {
    return { enabled: false, rawValue, invalid: false, reason: "default_disabled" };
  }
  if (rawValue === "1") {
    return { enabled: true, rawValue, invalid: false, reason: "enabled" };
  }
  if (rawValue === "0") {
    return { enabled: false, rawValue, invalid: false, reason: "disabled" };
  }
  return { enabled: false, rawValue, invalid: true, reason: "invalid_value" };
}

export function isMobileProtocolEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return readMobileProtocolFeatureGate(env).enabled;
}
