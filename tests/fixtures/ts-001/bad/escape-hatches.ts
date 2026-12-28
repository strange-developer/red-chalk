// @ts-ignore
const ignoredValue = 1;

// @ts-ignore even with a comment
const ignoredWithComment = 2;

// @ts-expect-error
const bareExpectError: number = "3";

// @ts-expect-error --
const punctuationOnlyExpectError: number = "4";

export const castAny = (ignoredValue as any);

/* @ts-ignore */
export const blockIgnored = ignoredWithComment;

/* @ts-expect-error */
export const blockBareExpectError = bareExpectError + punctuationOnlyExpectError;

export const templateCast = `${castAny as any}`;
