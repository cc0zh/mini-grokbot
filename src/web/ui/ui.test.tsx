import { useRef, useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { type DomHarness, mountDom } from "../dom-test-fixture.js";
import { CodeBlock } from "./code-block.js";
import {
  Badge,
  Button,
  Checkbox,
  IconButton,
  SegmentedControl,
  Switch,
  TextField,
  ThinkingLoader,
} from "./controls.js";
import { Icon } from "./icons.js";
import { Dialog, DropdownMenu, Popover } from "./overlays.js";
import { ResizableThreeColumnShell } from "./resizable.js";
import { type TreeNode, TreeView } from "./tree-view.js";

describe("src/web/ui zero-mock interactive controls, overlays, resizable shell, and code block", () => {
  let dom: DomHarness | null = null;

  afterEach(async () => {
    if (dom) {
      await dom.cleanup();
      dom = null;
    }
  });

  it("handles Button loading guard, IconButton pressed state, Checkbox & Switch toggle/disabled, SegmentedControl keyboard navigation, and TextField clear/password reveal", async () => {
    const events: string[] = [];

    function Harness() {
      const [loading, setLoading] = useState(false);
      const [pressed, setPressed] = useState(false);
      const [checked, setChecked] = useState(false);
      const [switched, setSwitched] = useState(false);
      const [tab, setTab] = useState<"files" | "memory" | "audit">("files");
      const [query, setQuery] = useState("hello");
      const [secret, setSecret] = useState("tok_123");

      return (
        <div>
          <Badge data-testid="tone-badge" tone="blue" dot icon={<Icon name="check" size={11} />}>
            Ready
          </Badge>
          <Button
            data-testid="primary-btn"
            variant="primary"
            loading={loading}
            onClick={() => {
              events.push("btn");
              setLoading(true);
            }}
          >
            Submit
          </Button>
          <IconButton
            data-testid="pin-btn"
            icon={<Icon name="pin" size={13} />}
            label="Pin item"
            pressed={pressed}
            onClick={() => setPressed((p) => !p)}
          />
          <Checkbox
            data-testid="agree-chk"
            checked={checked}
            onCheckedChange={(next) => {
              events.push(`chk:${next}`);
              setChecked(next);
            }}
            label="Agree rules"
          />
          <Checkbox
            data-testid="disabled-chk"
            checked={false}
            disabled
            onCheckedChange={() => events.push("disabled-chk")}
            label="Locked"
          />
          <Switch
            data-testid="auto-sw"
            checked={switched}
            onCheckedChange={(next) => {
              events.push(`sw:${next}`);
              setSwitched(next);
            }}
            label="Auto dispatch"
            description="Dispatch tasks automatically"
          />
          <SegmentedControl
            aria-label="Inspector Tabs"
            value={tab}
            onChange={(next) => {
              events.push(`seg:${next}`);
              setTab(next);
            }}
            options={[
              { value: "files", label: "Files", count: 3, testId: "seg-files" },
              { value: "memory", label: "Memory", count: 5, testId: "seg-memory" },
              { value: "audit", label: "Audit", disabled: true, testId: "seg-audit" },
            ]}
          />
          <TextField
            label="Search"
            inputTestId="search-input"
            value={query}
            clearable
            onChange={(e) => setQuery(e.target.value)}
            onClear={() => events.push("cleared")}
          />
          <TextField
            label="Token"
            type="password"
            inputTestId="secret-input"
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
          />
          <ThinkingLoader phases={["Analyzing", "Drafting"]} done={checked} doneLabel="Done" />
        </div>
      );
    }

    dom = await mountDom(<Harness />);
    expect(dom.getByTestId("tone-badge").getAttribute("data-tone")).toBe("blue");

    // Button click transitions to loading + disabled so second click does not fire
    await dom.click("primary-btn");
    expect(events).toEqual(["btn"]);
    expect(dom.getByTestId("primary-btn").disabled).toBe(true);
    await dom.click("primary-btn");
    expect(events).toEqual(["btn"]);

    // IconButton aria-pressed toggle
    expect(dom.getByTestId("pin-btn").getAttribute("aria-pressed")).toBe("false");
    await dom.click("pin-btn");
    expect(dom.getByTestId("pin-btn").getAttribute("aria-pressed")).toBe("true");

    // Checkbox & disabled checkbox
    await dom.click("agree-chk");
    await dom.click("disabled-chk");
    expect(events).toEqual(["btn", "chk:true"]);

    // Switch toggle
    await dom.click("auto-sw");
    expect(events).toEqual(["btn", "chk:true", "sw:true"]);
    expect(dom.getByTestId("auto-sw").getAttribute("aria-checked")).toBe("true");

    // SegmentedControl click & ArrowRight / ArrowLeft wrap skipping disabled option
    await dom.keyDown("seg-files", "ArrowRight");
    expect(events[events.length - 1]).toBe("seg:memory");
    await dom.keyDown("seg-memory", "ArrowRight");
    expect(events[events.length - 1]).toBe("seg:files");
    await dom.keyDown("seg-files", "End");
    expect(events[events.length - 1]).toBe("seg:memory");

    // TextField input, clear button, and password visibility toggle
    await dom.inputText("search-input", "updated query");
    expect(dom.getByTestId("search-input").value).toBe("updated query");
    const clearBtn = dom.doc.querySelector('button[aria-label="清空输入"]');
    expect(clearBtn).not.toBeNull();
    if (clearBtn) await dom.click(clearBtn);
    expect(dom.getByTestId("search-input").value).toBe("");
    expect(events).toContain("cleared");

    expect(dom.getByTestId("secret-input").type).toBe("password");
    const revealBtn = dom.doc.querySelector('button[aria-label="显示口令"]');
    expect(revealBtn).not.toBeNull();
    if (revealBtn) await dom.click(revealBtn);
    expect(dom.getByTestId("secret-input").type).toBe("text");
  });

  it("handles Dialog focus/Escape/backdrop close, Popover outside-pointerdown, and DropdownMenu item selection", async () => {
    const picked: string[] = [];

    function OverlayHarness() {
      const [dlgOpen, setDlgOpen] = useState(true);
      const [popOpen, setPopOpen] = useState(false);
      const anchorRef = useRef<HTMLButtonElement | null>(null);

      return (
        <div>
          <button
            ref={anchorRef}
            type="button"
            data-testid="pop-anchor"
            onClick={() => setPopOpen((v) => !v)}
          >
            Toggle Popover
          </button>
          <div data-testid="outside-area">Outside</div>
          <Dialog
            open={dlgOpen}
            onClose={() => setDlgOpen(false)}
            title="Confirm Action"
            description="Verify dialog lifecycle"
            testId="test-dialog"
          >
            <input data-testid="dlg-first-input" defaultValue="focus-me" />
          </Dialog>
          <Popover
            open={popOpen}
            onClose={() => setPopOpen(false)}
            anchorRef={anchorRef}
            side="bottom"
            testId="test-popover"
          >
            <span data-testid="pop-body">Popover Content</span>
          </Popover>
          <DropdownMenu
            testId="test-ddm"
            trigger={({ toggle }) => (
              <button type="button" data-testid="ddm-trigger" onClick={toggle}>
                Menu
              </button>
            )}
            items={[
              {
                id: "edit",
                label: "Edit",
                testId: "ddm-edit",
                active: true,
                onSelect: () => picked.push("edit"),
              },
              {
                id: "locked",
                label: "Locked",
                testId: "ddm-locked",
                disabled: true,
                onSelect: () => picked.push("locked"),
              },
            ]}
          />
        </div>
      );
    }

    dom = await mountDom(<OverlayHarness />);
    // Dialog auto-focuses first non-disabled control inside dialog and closes on Escape
    expect(dom.queryByTestId("test-dialog")).not.toBeNull();
    expect(dom.getByTestId("test-dialog").contains(dom.doc.activeElement)).toBe(true);
    await dom.keyDown(dom.win, "Escape");
    expect(dom.queryByTestId("test-dialog")).toBeNull();

    // Popover opens and closes on outside pointerdown
    await dom.click("pop-anchor");
    expect(dom.queryByTestId("test-popover")).not.toBeNull();
    await dom.pointerDown("outside-area");
    expect(dom.queryByTestId("test-popover")).toBeNull();

    // DropdownMenu opens, ignores disabled item, and closes after selecting active item
    await dom.click("ddm-trigger");
    expect(dom.queryByTestId("test-ddm")).not.toBeNull();
    await dom.click("ddm-locked");
    expect(picked).toEqual([]);
    expect(dom.queryByTestId("test-ddm")).not.toBeNull();
    await dom.click("ddm-edit");
    expect(picked).toEqual(["edit"]);
    expect(dom.queryByTestId("test-ddm")).toBeNull();
  });

  it("resizes ResizableThreeColumnShell via pointer drag, keyboard ArrowLeft/Right, and double-click reset, and copies CodeBlock with line highlights", async () => {
    const widths: number[] = [];

    function ShellAndCodeHarness() {
      const [leftOpen, setLeftOpen] = useState(true);
      const [rightOpen, setRightOpen] = useState(true);
      return (
        <div>
          <button type="button" data-testid="toggle-left" onClick={() => setLeftOpen((v) => !v)}>
            Left
          </button>
          <button type="button" data-testid="toggle-right" onClick={() => setRightOpen((v) => !v)}>
            Right
          </button>
          <ResizableThreeColumnShell
            left={<div data-testid="left-pane">Nav</div>}
            leftOpen={leftOpen}
            center={
              <CodeBlock
                testId="sample-code"
                filename="src/app.ts"
                code={"const a = 1;\nconst b = 2;\nexport const sum = a + b;"}
                highlightLine={2}
                highlightEndLine={3}
              />
            }
            centerTestId="center-pane"
            right={<div data-testid="right-pane">Inspector</div>}
            rightOpen={rightOpen}
            rightTestId="right-shell"
            defaultRightWidthPx={360}
            minRightWidthPx={300}
            maxRightWidthPx={500}
            onRightWidthChange={(w) => widths.push(w)}
          />
        </div>
      );
    }

    dom = await mountDom(<ShellAndCodeHarness />);
    expect(dom.queryByTestId("left-pane")).not.toBeNull();
    expect(dom.getByTestId("right-shell").style.width).toBe("360px");

    // Keyboard ArrowLeft widens right pane by 18px (360 -> 378), Shift+ArrowRight shrinks by 36px (378 -> 342)
    await dom.keyDown("right-inspector-resizer", "ArrowLeft");
    expect(dom.getByTestId("right-shell").style.width).toBe("378px");
    await dom.keyDown("right-inspector-resizer", "ArrowRight", { shiftKey: true });
    expect(dom.getByTestId("right-shell").style.width).toBe("342px");

    // Pointer drag clamps within [300, 500], double-click resets to 360
    await dom.pointerDown("right-inspector-resizer", { clientX: 700, button: 0 });
    await dom.pointerMove("right-inspector-resizer", { clientX: 400 });
    await dom.pointerUp("right-inspector-resizer");
    expect(dom.getByTestId("right-shell").style.width).toBe("500px");
    await dom.dblClick("right-inspector-resizer");
    expect(dom.getByTestId("right-shell").style.width).toBe("360px");
    expect(widths).toEqual([378, 342, 500, 360]);

    // Collapse left and right panes
    await dom.click("toggle-left");
    await dom.click("toggle-right");
    expect(dom.queryByTestId("left-pane")).toBeNull();
    expect(dom.queryByTestId("right-pane")).toBeNull();

    // CodeBlock highlights lines 2..3 and copies code to clipboard
    const codeEl = dom.getByTestId("sample-code");
    const line1 = codeEl.querySelector('[data-line-number="1"]');
    const line2 = codeEl.querySelector('[data-line-number="2"]');
    const line3 = codeEl.querySelector('[data-line-number="3"]');
    expect(line1?.hasAttribute("data-highlighted-line")).toBe(false);
    expect(line2?.hasAttribute("data-highlighted-line")).toBe(true);
    expect(line3?.hasAttribute("data-highlighted-line")).toBe(true);

    const copyBtn = codeEl.querySelector("button.ui-cbkc__copy");
    expect(copyBtn).not.toBeNull();
    if (copyBtn) await dom.click(copyBtn);
    expect(dom.clipboardWrites).toEqual(["const a = 1;\nconst b = 2;\nexport const sum = a + b;"]);
  });

  it("expands/collapses TreeView branches, selects leaf nodes, and renders empty folder placeholder", async () => {
    const selectedIds: string[] = [];
    const items: readonly TreeNode[] = [
      {
        id: "src",
        label: "src",
        testId: "tree-src",
        children: [
          { id: "src/app.ts", label: "app.ts", testId: "tree-app", meta: "1" },
          { id: "src/empty", label: "empty", testId: "tree-empty", children: [] },
        ],
      },
    ];

    function TreeHarness() {
      const [sel, setSel] = useState<string | null>(null);
      return (
        <TreeView
          aria-label="Files"
          items={items}
          selected={sel}
          defaultExpanded={["src"]}
          emptyText="暂无文件"
          onSelect={(id) => {
            selectedIds.push(id);
            setSel(id);
          }}
        />
      );
    }

    dom = await mountDom(<TreeHarness />);
    expect(dom.getByTestId("tree-src").getAttribute("aria-expanded")).toBe("true");
    expect(dom.queryByTestId("tree-app")).not.toBeNull();

    // Select leaf
    await dom.click("tree-app");
    expect(selectedIds).toEqual(["src/app.ts"]);
    expect(dom.getByTestId("tree-app").getAttribute("aria-current")).toBe("true");

    // Expand empty folder -> renders emptyText
    await dom.click("tree-empty");
    expect(dom.doc.body.textContent).toContain("暂无文件");

    // Collapse root branch -> hides children, then re-expand
    await dom.click("tree-src");
    expect(dom.getByTestId("tree-src").getAttribute("aria-expanded")).toBe("false");
    expect(dom.queryByTestId("tree-app")).toBeNull();
    await dom.click("tree-src");
    expect(dom.queryByTestId("tree-app")).not.toBeNull();
  });
});
