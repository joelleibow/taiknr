/**
 * pi's seven thinking-level names, held once in the innermost layer that needs them. Config imports
 * them so its local copy goes, and the domain never imports pi's type.
 */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
