/**
 * Reusable Page Object / UI action helpers for Single-Stream Command Desk Playwright E2E suites.
 */
export function createDeskStreamActions(page) {
  return {
    async selectTopic(topicId) {
      const composerTrigger = page.getByTestId("composer-topic-select");
      if ((await composerTrigger.count()) > 0) {
        if ((await composerTrigger.getAttribute("data-topic-id")) === topicId) return;
        await composerTrigger.click();
        await page.getByTestId(`composer-topic-opt-${topicId}`).click();
        return;
      }
      await page.getByTestId(`nav-topic-${topicId}`).click();
    },

    async sendChatMessage(text) {
      await page.getByTestId("chat-composer-input").fill(text);
      await page.getByTestId("chat-send-btn").click();
    },

    async openFilesInspector() {
      const inspector = page.getByTestId("workspace-sidebar");
      if ((await inspector.count()) === 0) {
        await page.getByTestId("toggle-workspace-btn").click();
        await inspector.waitFor({ state: "visible", timeout: 10_000 });
      }
    },

    async openMemoryInspector() {
      const drawer = page.getByTestId("memory-drawer");
      if ((await drawer.count()) === 0) {
        await page.getByTestId("open-memory-drawer-btn").click();
        await drawer.waitFor({ state: "visible", timeout: 10_000 });
      }
    },

    async closeInspector() {
      const closeBtn = page.getByTestId("close-context-inspector-btn");
      if ((await closeBtn.count()) > 0) {
        await closeBtn.click();
        await page.getByTestId("context-inspector").waitFor({ state: "detached", timeout: 8_000 });
      }
    },

    async jumpFromFileProvenance(relPath) {
      await this.openFilesInspector();
      await page.getByTestId("workspace-refresh-btn").click();
      await page.getByTestId(`workspace-file-${relPath}`).click();
      await page.getByTestId("file-explain-btn").click();
      const explainPanel = page.getByTestId("file-explain-panel");
      await explainPanel.waitFor({ state: "visible", timeout: 10_000 });
      const jumpBtn = explainPanel.locator('[data-testid^="explain-jump-"]').first();
      await jumpBtn.waitFor({ state: "visible", timeout: 5_000 });
      await jumpBtn.click();
      await page
        .locator('[data-testid="stream-timeline"] [data-highlighted]')
        .first()
        .waitFor({ state: "visible", timeout: 10_000 });
    },

    async rewindInlineCheckpoint(checkpointId, { mode = "files_and_context", beforeConfirm } = {}) {
      const panel = page.getByTestId(`checkpoint-rewind-panel-${checkpointId}`);
      if ((await panel.count()) === 0) {
        const rewindBtn = page.getByTestId(`checkpoint-rewind-btn-${checkpointId}`);
        await rewindBtn.scrollIntoViewIfNeeded();
        await rewindBtn.click();
      }
      await panel.waitFor({ state: "visible", timeout: 8_000 });
      if (mode === "files_only") {
        await page.getByTestId(`rewind-mode-files-${checkpointId}`).click();
      }
      if (beforeConfirm) {
        await beforeConfirm(panel);
      }
      const confirmBtn = page.getByTestId(`confirm-rewind-btn-${checkpointId}`);
      await confirmBtn.scrollIntoViewIfNeeded();
      await confirmBtn.click();
      await panel.waitFor({ state: "detached", timeout: 10_000 });
    },

    async forkInlineCheckpoint(checkpointId, { name = "", prompt = "" } = {}) {
      const forkBtn = page.getByTestId(`checkpoint-fork-btn-${checkpointId}`);
      await forkBtn.scrollIntoViewIfNeeded();
      await forkBtn.click();
      const panel = page.getByTestId(`checkpoint-fork-panel-${checkpointId}`);
      await panel.waitFor({ state: "visible", timeout: 8_000 });
      if (name) {
        await page.getByTestId(`fork-name-input-${checkpointId}`).fill(name);
      }
      if (prompt) {
        await page.getByTestId(`fork-prompt-input-${checkpointId}`).fill(prompt);
      }
      await page.getByTestId(`confirm-fork-btn-${checkpointId}`).click();
      await page.getByTestId("active-fork-banner").waitFor({ state: "visible", timeout: 10_000 });
    },
  };
}
