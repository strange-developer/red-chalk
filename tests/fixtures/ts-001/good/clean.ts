export function narrowString(input: unknown): string {
  if (typeof input === "string") {
    return input;
  }
  throw new Error("Expected string");
}

// @ts-expect-error -- Intentional type mismatch to verify upstream contract behavior
export const justifiedExpectError: number = "1";

/* @ts-expect-error: Legacy payload field kept for compatibility check */
export const justifiedBlockExpectError: number = "2";

// Mentioning as any in prose comments must not trigger.
export const stringWithEscapeText = "value as any // @ts-ignore";
export const templateWithEscapeText = `// @ts-expect-error\nfoo as any`;

export type anything = string;
export const castAnything = "ok" as anything;

export const obj = { as: 1 };
export const propRead = obj.as;
