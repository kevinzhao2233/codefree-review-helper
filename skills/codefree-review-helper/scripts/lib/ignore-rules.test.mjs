import { describe, expect, it } from "vitest";
import { anchoredGlobToRegExp, globToRegExp, isIgnoredFile, isSddFile } from "./ignore-rules.mjs";

describe("isSddFile：SDD 固定文件（根锚定）", () => {
  const hits = [
    "docs/sdd-state.yaml",
    "docs/prd-index.md",
    "docs/specs/SPEC-FZP-001/adrs/0001-use-xxx.md",
    "docs/specs/SPEC-FZP-001/adrs/templates/tpl.md",
    "docs/specs/SPEC-FZP-001/api/user-api.md",
    "docs/specs/SPEC-FZP-001/items/5f47e8ce-736d-454e-a9fd-ebf8d5d425a3/reports/gate3-report.md",
    "docs/specs/SPEC-FZP-001/items/5f47e8ce-736d-454e-a9fd-ebf8d5d425a3/tasks.md",
  ];
  for (const file of hits) {
    it(`命中 ${file}`, () => {
      expect(isSddFile(file)).toBe(true);
    });
  }

  const misses = [
    "docs/specs/SPEC-FZP-001/tasks.md",
    "docs/specs/SPEC-FZP-001/spec.md",
    "docs/specs/SPEC-FZP-001/design.md",
    "src/app.ts",
    "docs/other.md",
    "docs/sdd-state.yaml.bak",
    "frontend/docs/sdd-state.yaml",
  ];
  for (const file of misses) {
    it(`不命中 ${file}`, () => {
      expect(isSddFile(file)).toBe(false);
    });
  }
});

describe("isIgnoredFile：通用大文件（任意层级，行为不变）", () => {
  it("根目录 lock 命中", () => {
    expect(isIgnoredFile("pnpm-lock.yaml")).toBe(true);
  });
  it("子包 lock 命中（任意层级）", () => {
    expect(isIgnoredFile("web/pnpm-lock.yaml")).toBe(true);
  });
  it("编辑器配置命中", () => {
    expect(isIgnoredFile(".vscode/settings.json")).toBe(true);
  });
  it("嵌套编辑器配置命中", () => {
    expect(isIgnoredFile("frontend/.vscode/settings.json")).toBe(true);
  });
  it("普通源码不命中", () => {
    expect(isIgnoredFile("src/app.ts")).toBe(false);
  });
  it("SDD 文件不属于通用忽略", () => {
    expect(isIgnoredFile("docs/sdd-state.yaml")).toBe(false);
  });
});

describe("globToRegExp：** 跨目录段（修复初版顺序 bug）", () => {
  it("** 匹配多级路径", () => {
    expect(globToRegExp("docs/**").test("docs/a/b/c.md")).toBe(true);
  });
  it("** 匹配单级路径", () => {
    expect(globToRegExp("docs/**").test("docs/a.md")).toBe(true);
  });
  it("* 不跨目录段", () => {
    expect(globToRegExp("docs/*").test("docs/a/b.md")).toBe(false);
  });
});

describe("anchoredGlobToRegExp：根锚定", () => {
  it("从根开始匹配", () => {
    expect(anchoredGlobToRegExp("docs/x.md").test("docs/x.md")).toBe(true);
  });
  it("不匹配任意前缀", () => {
    expect(anchoredGlobToRegExp("docs/x.md").test("frontend/docs/x.md")).toBe(false);
  });
});
