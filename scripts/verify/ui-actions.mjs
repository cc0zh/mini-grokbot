/**
 * Reusable Page Object / UI action helpers for Playwright E2E scripts.
 * Encapsulates multi-step UI interactions (such as confirmation modals) so
 * test specs assert business intent instead of fragile raw click sequences.
 */
export function createStageDrawerActions(page) {
  return {
    async openStageLoop() {
      await page.getByTestId("view-mode-stage-loop").click();
      await page.getByTestId("stage-loop-view").waitFor({ state: "visible", timeout: 10_000 });
    },

    async filterBy(bucket) {
      await page.getByTestId(`stage-filter-${bucket}`).click();
    },

    async search(keyword) {
      const searchInput = page.getByPlaceholder("筛选事项、阶段或现状关键词…");
      await searchInput.fill(keyword);
    },

    async openNode(workerId, stage) {
      await page.getByTestId(`stage-dot-${workerId}-${stage}`).click();
      await page.getByTestId("stage-node-drawer").waitFor({ state: "visible" });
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
