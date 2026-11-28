// The plugin reaches bb only through the public SDK: no private `@bb/*`
// packages, and no imports that leave this package or name a package it does
// not declare.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { experimental_scanPublicSdkOnly } from "@get-bb/plugin-sdk/testing";

const root = fileURLToPath(new URL(".", import.meta.url));
const manifest = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};
const escape = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A declared package, or a subpath of one. */
const declared = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }).map(
  (name) => new RegExp(`^${escape(name)}(/.*)?$`),
);

describe("public SDK only", () => {
  it("imports nothing private, nothing undeclared and nothing outside the package", () => {
    const scan = experimental_scanPublicSdkOnly(root, {
      // `@/` is this package's own path alias (tsconfig and vitest); bb's
      // app runtime provides React to every plugin frontend.
      allow: [/^@\//, /^react(-dom)?(\/.*)?$/, ...declared],
    });
    // Vendored agent skills under .claude/ are not plugin code.
    const violations = scan.violations.filter((violation) => !violation.file.startsWith(".claude/"));
    expect(scan.files).toContain("server.ts");
    expect(scan.files).toContain("app.tsx");
    expect(scan.privateDependencies).toEqual([]);
    expect(violations).toEqual([]);
  });
});
