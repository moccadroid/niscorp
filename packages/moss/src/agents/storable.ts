// Postgres keeps no NUL, and no half of a character that takes two (a lone surrogate).
const UNSTORABLE = /\u0000|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const EVERY_UNSTORABLE = new RegExp(UNSTORABLE.source, 'g');

const inside = (value: unknown, said: (text: string) => string): unknown => {
  if (typeof value === 'string') return said(value);
  if (Array.isArray(value)) return value.map((one) => inside(one, said));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, one]) => [said(key), inside(one, said)]));
};

export const storable = (value: unknown): unknown => inside(value, (text) => text.replace(EVERY_UNSTORABLE, '\ufffd'));

export const refuseUnstorable = (value: unknown): void =>
  void inside(value, (text) => {
    if (UNSTORABLE.test(text)) throw new Error('There is a character in this that is none (a NUL, or half of one). Nothing was done with it: leave it out.');
    return text;
  });
