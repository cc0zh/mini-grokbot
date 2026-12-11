/**
 * Reusable Page Object / UI action helpers for Playwright E2E scripts.
 */
export function createStageDrawerActions(page) {
  return {
    async openCoworkerCheckpointDrawer(workerId) {
      await page.getByTestId(`nav-worker-${workerId}`).click();
      await page.getByTestId("worker-open-stage-loop-btn").click();
      await page.getByTestId("stage-loop-view").waitFor({ state: "visible", timeout: 10_000 });
      await page.getByTestId("stage-node-drawer").waitFor({ state: "visible", timeout: 10_000 });
    },

    async jumpToOrigin() {
      await page.getByTestId("jump-to-origin-btn").click();
      await page.getByTestId("desk-center").waitFor({ state: "visible" });
    },

    async rewindFirstCheckpoint({ mode = "files_and_context", beforeConfirm } = {}) {
      const rewindBtn = page.locator('[data-testid^="drawer-rewind-"]').first();
      await rewindBtn.waitFor({ state: "visible" });
      await rewindBtn.click();

      const panel = page.getByTestId("drawer-rewind-confirm-panel");
      await panel.waitFor({ state: "visible" });
      if (mode === "files_only") {
        await page.getByTestId("drawer-rewind-mode-files_only").click();
      }
      if (beforeConfirm) {
        await beforeConfirm();
      }
      await page.getByTestId("drawer-rewind-confirm-btn").click();

      await page.waitForFunction(() => {
        const text = document.querySelector('[data-testid="stage-node-drawer"]')?.textContent ?? "";
        return text.includes("回退至检查点");
      });
    },
  };
}
