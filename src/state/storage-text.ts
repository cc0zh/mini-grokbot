// Store free-form contract strings as JSON strings in the existing TEXT columns. The
// SQLite UTF-8 binding alone loses unpaired UTF-16 code units from otherwise valid JSON.
export const encodeText = (text: string): string => JSON.stringify(text);
export const decodeText = (stored: unknown): unknown => JSON.parse(String(stored));
