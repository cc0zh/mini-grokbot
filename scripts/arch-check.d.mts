export function isToolLiteralForbiddenTarget(rel: string, fromPlane?: string): boolean;

export function findToolLiteralViolationsInSource(
  rel: string,
  sourceText: string,
  catalogIds: Iterable<string>,
): string[];
