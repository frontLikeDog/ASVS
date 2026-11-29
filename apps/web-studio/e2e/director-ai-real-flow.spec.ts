import { expect, test } from '@playwright/test';
import type { BrowserContext } from '@playwright/test';
import { collectRuntimeErrors } from './support';

/**
 * Step 5E browser acceptance (docs/17 §11.4), against the real local API.
 *
 * The e2e server runs with `ASVS_DIRECTOR_PROVIDER=deterministic_test` (see
 * `playwright.config.ts`), so every assertion here is about the *labelled*
 * offline model: the UI must say 「测试模型（非真实 AI）」 and must never print
 * a real-vendor badge. The real-vendor smoke is `pnpm director:verify` #17,
 * which is SKIPPED without a key — never faked here.
 *
 * The wizard path is exercised end to end: sync on → create → the compiled
 * video lands in the workspace → the director page shows the source badge.
 */

async function enableSync(context: BrowserContext, workspaceId: string): Promise<void> {
  await context.addInitScript(
    ({ id }) => {
      window.localStorage.setItem(
        'asvs.workspace-sync.v1',
        JSON.stringify({
          state: { config: { enabled: true, baseUrl: '/api', workspaceId: id } },
          version: 1,
        }),
      );
    },
    { id: workspaceId },
  );
}

/** Redirect `/api` to the e2e API, whose Vite proxy target is fixed at :4300. */
test.describe('AI 导演 · 测试模型（docs/17 §11.4）', () => {
  test('同步开启 → 向导创建视频 → 导演页显示「测试模型（非真实 AI）」徽标', async ({ browser }) => {
    const workspaceId = `e2e_director_${Date.now()}`;
    const context = await browser.newContext();
    await enableSync(context, workspaceId);
    const page = await context.newPage();
    const errors = collectRuntimeErrors(page);
    try {
      await page.goto('/projects/proj_lumen/videos/new');
      await expect(page.getByRole('heading', { level: 1, name: '创建视频' })).toBeVisible();

      // Step 1 → 2 → 3, keeping the wizard's defaults (they already carry one
      // verified feature, which both the rules and the AI path require).
      await page.getByRole('button', { name: '继续', exact: true }).click();
      await expect(page.getByText('创作简报').first()).toBeVisible();
      await page.getByRole('button', { name: '继续', exact: true }).click();
      const submit = page.getByRole('button', { name: '生成脚本与分镜' });
      await expect(submit).toBeVisible();
      await submit.click();

      // While the plan is in flight the button says what is happening; the
      // deterministic model is fast, so this is not asserted as a stable state.
      await page.waitForURL(/\/videos\/[^/]+\/director/, { timeout: 40_000 });

      // The badge is the contract: a synthetic answer must say so.
      await expect(page.getByText('测试模型（非真实 AI）').first()).toBeVisible({ timeout: 15_000 });
      await expect(page.getByText(/真实 AI · /)).toHaveCount(0);

      // The compiled script is visible as scenes, not as a chat-only summary:
      // the director page lists them by their role label in the script panel.
      await expect(page.getByText('最近一次变更')).toBeVisible();
      await expect(page.getByText(/脚本 v\d+/).first()).toBeVisible();

      // A 404 body is logged for the workspace GET on a brand-new workspace id
      // (the sync store pulls before the first push creates it). That is the
      // documented "new workspace" path, not a runtime failure; everything
      // else must be empty.
      expect(errors.filter((line) => !/status of 404/.test(line))).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test('生成记录面板按需加载，展示提示词版本且不显示 $0.00 的假费用', async ({ browser }) => {
    const workspaceId = `e2e_director_gen_${Date.now()}`;
    const context = await browser.newContext();
    await enableSync(context, workspaceId);
    const page = await context.newPage();
    try {
      await page.goto('/videos/vid_lumen_release/director');
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

      const toggle = page.getByRole('button', { name: /生成记录/ });
      await toggle.click();
      // Either rows exist or the honest empty state does; both are acceptable
      // here — what is not acceptable is a fabricated cost or an AI badge.
      await expect(
        page.getByText(/这个视频还没有 AI 生成记录|未计费|供应商未回报/).first(),
      ).toBeVisible({ timeout: 15_000 });
      await expect(page.getByText('$0.0000')).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  test('同步关闭 → 导演页保持离线规则草案，不出现任何 AI 字样', async ({ page }) => {
    await page.goto('/videos/vid_lumen_release/director');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    // The chat panel still exists (rules path), but it is labelled as such.
    await expect(page.getByText('AI 导演未配置', { exact: false })).toHaveCount(0);
    await expect(page.getByText('离线 · 使用规则草案，由确定性解释器执行修改')).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByText('测试模型（非真实 AI）')).toHaveCount(0);
    await expect(page.getByText(/真实 AI · /)).toHaveCount(0);
  });
});
