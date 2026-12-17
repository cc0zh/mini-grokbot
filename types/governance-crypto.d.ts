declare module "node:crypto" {
  export interface Hash {
    update(data: string | Uint8Array): this;
    update(
      data: string,
      inputEncoding: "utf8" | "utf-8" | "ascii" | "latin1" | "hex" | "base64" | "base64url",
    ): this;
    digest(encoding: "hex" | "base64" | "base64url"): string;
    digest(): Uint8Array;
  }
  export function createHash(algorithm: string): Hash;
  export function randomUUID(): `${string}-${string}-${string}-${string}-${string}`;
}
