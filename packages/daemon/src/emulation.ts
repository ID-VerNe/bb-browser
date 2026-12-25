/**
 * CDP Emulation helpers, built-in device presets, and per-tab override state.
 *
 * Keeps viewport metrics, user agent, touch emulation, and CSS media overrides
 * scoped to tabs that explicitly requested `resize` or `emulate`. Tabs with no
 * active emulation state (`tab.emulation === null`) never trigger any CDP
 * `Emulation.*` calls during attach or re-attach, preserving default anti-bot
 * behavior.
 */

export type ColorScheme = "light" | "dark" | "no-preference";
export type ReducedMotion = "reduce" | "no-preference";
export type EmulatedMediaType = "screen" | "print";

export const VALID_COLOR_SCHEMES: readonly ColorScheme[] = [
  "light",
  "dark",
  "no-preference",
];

export const VALID_REDUCED_MOTIONS: readonly ReducedMotion[] = [
  "reduce",
  "no-preference",
];

export const VALID_MEDIA_TYPES: readonly EmulatedMediaType[] = [
  "screen",
  "print",
];

export interface ViewportMetricsOverride {
  width: number;
  height: number;
  deviceScaleFactor: number;
  mobile: boolean;
}

export interface TabEmulationState {
  device?: string;
  viewport?: ViewportMetricsOverride;
  userAgent?: string;
  hasTouch?: boolean;
  colorScheme?: ColorScheme;
  reducedMotion?: ReducedMotion;
  media?: EmulatedMediaType;
}

export interface DevicePreset {
  name: string;
  width: number;
  height: number;
  deviceScaleFactor: number;
  mobile: boolean;
  hasTouch: boolean;
  userAgent: string;
}

export const DEVICE_PRESETS: readonly DevicePreset[] = [
  {
    name: "iPhone 15",
    width: 393,
    height: 852,
    deviceScaleFactor: 3,
    mobile: true,
    hasTouch: true,
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  },
  {
    name: "iPhone 15 Pro",
    width: 393,
    height: 852,
    deviceScaleFactor: 3,
    mobile: true,
    hasTouch: true,
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  },
  {
    name: "iPhone 14",
    width: 390,
    height: 844,
    deviceScaleFactor: 3,
    mobile: true,
    hasTouch: true,
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1",
  },
  {
    name: "iPhone SE",
    width: 375,
    height: 667,
    deviceScaleFactor: 2,
    mobile: true,
    hasTouch: true,
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  },
  {
    name: "Pixel 7",
    width: 412,
    height: 915,
    deviceScaleFactor: 2.625,
    mobile: true,
    hasTouch: true,
    userAgent:
      "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36",
  },
  {
    name: "iPad Pro 11",
    width: 834,
    height: 1194,
    deviceScaleFactor: 2,
    mobile: true,
    hasTouch: true,
    userAgent:
      "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  },
];

export const DEVICE_PRESET_NAMES: readonly string[] = DEVICE_PRESETS.map(
  (preset) => preset.name,
);

const PRESET_BY_LOWER_NAME = new Map<string, DevicePreset>(
  DEVICE_PRESETS.map((preset) => [preset.name.toLowerCase(), preset]),
);

/** Default viewport used when `--mobile` is requested without `--device` or prior viewport. */
export const DEFAULT_MOBILE_VIEWPORT: ViewportMetricsOverride = {
  width: 390,
  height: 844,
  deviceScaleFactor: 2,
  mobile: true,
};

export function resolveDevicePreset(name: string): DevicePreset | undefined {
  return PRESET_BY_LOWER_NAME.get(name.trim().toLowerCase());
}

export function validatePositiveInteger(
  value: unknown,
  label: string,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value <= 0
  ) {
    throw new Error(
      `Invalid ${label}: expected a positive integer, got ${JSON.stringify(value)}`,
    );
  }
  return value;
}

export function validatePositiveScale(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(
      `Invalid deviceScaleFactor: expected a positive number, got ${JSON.stringify(value)}`,
    );
  }
  return value;
}

export function validateColorScheme(value: unknown): ColorScheme {
  if (
    typeof value !== "string" ||
    !VALID_COLOR_SCHEMES.includes(value as ColorScheme)
  ) {
    throw new Error(
      `Invalid colorScheme: ${JSON.stringify(value)}. Expected one of: ${VALID_COLOR_SCHEMES.join(", ")}`,
    );
  }
  return value as ColorScheme;
}

export function validateReducedMotion(value: unknown): ReducedMotion {
  if (
    typeof value !== "string" ||
    !VALID_REDUCED_MOTIONS.includes(value as ReducedMotion)
  ) {
    throw new Error(
      `Invalid reducedMotion: ${JSON.stringify(value)}. Expected one of: ${VALID_REDUCED_MOTIONS.join(", ")}`,
    );
  }
  return value as ReducedMotion;
}

export function validateMediaType(value: unknown): EmulatedMediaType {
  if (
    typeof value !== "string" ||
    !VALID_MEDIA_TYPES.includes(value as EmulatedMediaType)
  ) {
    throw new Error(
      `Invalid media: ${JSON.stringify(value)}. Expected one of: ${VALID_MEDIA_TYPES.join(", ")}`,
    );
  }
  return value as EmulatedMediaType;
}

export type EmulationSend = (
  method: string,
  params: Record<string, unknown>,
) => Promise<unknown>;

export function buildEmulatedMediaParams(
  state: Pick<TabEmulationState, "media" | "colorScheme" | "reducedMotion">,
): { media: string; features: Array<{ name: string; value: string }> } {
  const features: Array<{ name: string; value: string }> = [];
  if (state.colorScheme) {
    features.push({ name: "prefers-color-scheme", value: state.colorScheme });
  }
  if (state.reducedMotion) {
    features.push({
      name: "prefers-reduced-motion",
      value: state.reducedMotion,
    });
  }
  return {
    media: state.media ?? "",
    features,
  };
}

/**
 * Re-apply all active emulation overrides stored on a tab (e.g. after a CDP
 * session re-attach). Does nothing if no fields are set.
 */
export async function applyEmulationState(
  send: EmulationSend,
  state: TabEmulationState,
): Promise<void> {
  if (state.viewport) {
    await send("Emulation.setDeviceMetricsOverride", {
      width: state.viewport.width,
      height: state.viewport.height,
      deviceScaleFactor: state.viewport.deviceScaleFactor,
      mobile: state.viewport.mobile,
    });
  }
  if (state.userAgent !== undefined) {
    await send("Emulation.setUserAgentOverride", {
      userAgent: state.userAgent,
    });
  }
  if (state.hasTouch !== undefined) {
    await send("Emulation.setTouchEmulationEnabled", {
      enabled: state.hasTouch,
    });
  }
  if (
    state.media !== undefined ||
    state.colorScheme !== undefined ||
    state.reducedMotion !== undefined
  ) {
    await send("Emulation.setEmulatedMedia", buildEmulatedMediaParams(state));
  }
}

/**
 * Clear all emulation overrides on a tab (device metrics, user agent, touch,
 * and CSS media features).
 */
export async function resetEmulationState(send: EmulationSend): Promise<void> {
  await send("Emulation.clearDeviceMetricsOverride", {});
  await send("Emulation.setUserAgentOverride", { userAgent: "" });
  await send("Emulation.setTouchEmulationEnabled", { enabled: false });
  await send("Emulation.setEmulatedMedia", { media: "", features: [] });
}
