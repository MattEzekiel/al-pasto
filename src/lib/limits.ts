export const MAX_CARD_TEXT_LENGTH = 160;
export const MAX_CARD_ID_LENGTH = 64;
export const MAX_AUTHORED_PROMPTS = 40;
export const MAX_NAME_LENGTH = 24;

export const clampText = (value: unknown, max: number): string =>
  String(value).slice(0, max);

export const asList = <T>(value: T[] | undefined): T[] =>
  Array.isArray(value) ? value : [];
