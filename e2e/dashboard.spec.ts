import { expect, test } from '@playwright/test';

/**
 * 仪表盘冒烟测试：只验证「用户能看见真实数据」这条主链路。
 *
 * 刻意不做像素级断言：数据来自 GitHub，仓库名单每天都在变，
 * 断言具体仓库名或数字会让测试天天红。这里只断言结构性事实
 * （有行、URL 同步、抽屉能打开），这类断言才是回归防线。
 */

/** 首屏等待上限：冷启动要抓上游，本地实测 3~15 秒 */
const FIRST_PAINT_TIMEOUT = 60_000;

/** 榜单区的两种「结果态」：有行，或明确的空态标题（骨架屏不算） */
function rankingArea(page: import('@playwright/test').Page) {
  return page
    .locator('tbody tr')
    .first()
    .or(page.getByRole('heading', { name: /无匹配数据|该窗口暂无新星仓库/ }));
}

test.describe('GitHub Pulse 仪表盘', () => {
  // 同一浏览器上下文串行跑，避免每个用例都重新走一遍冷启动
  test.describe.configure({ mode: 'serial' });

  test('首屏能渲染出真实榜单，而不是停在骨架屏', async ({ page }) => {
    // 历史故障（ECharts 加载失败、HMR 被拦）都会在页面报错里冒头，必须在 goto 之前监听
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));

    await page.goto('/');

    // 骨架屏是「功能没跑通」的症状，这里必须是真正的表格行
    await expect(page.locator('tbody tr').first()).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });

    // 榜单区标题存在（证明进入了结果态而非空态）
    await expect(page.getByRole('heading', { level: 2 }).first()).toBeVisible();

    // KPI 卡片应该已经填上数字（骨架态下没有数值节点）
    await expect(page.getByText('语言数')).toBeVisible();

    await page.waitForTimeout(1_000);
    expect(errors).toEqual([]);
  });

  test('切换时间窗口会把状态写进 URL 并刷新榜单', async ({ page }) => {
    await page.goto('/?window=weekly');
    await expect(page.locator('tbody tr').first()).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });

    await page.getByRole('group', { name: '时间窗口' }).getByRole('button', { name: '今日' }).click();

    await expect(page).toHaveURL(/window=daily/);
    // 结果态：要么有行，要么明确的空态提示；不允许回到骨架屏
    await expect(rankingArea(page).first()).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
  });

  test('「全部时间」与新星仓库不会同时存在，切换维度会自动纠正窗口', async ({ page }) => {
    await page.goto('/?window=all');
    await expect(rankingArea(page).first()).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });

    // 全部窗口没有「新建」语义，服务端按契约返回空数组；
    // 若前端不纠正，用户会看到一个永远为空、且提示「换更长的时间窗口」的死胡同。
    await page
      .getByRole('group', { name: '榜单维度' })
      .getByRole('button', { name: '新星仓库' })
      .click();

    await expect(page).toHaveURL(/dimension=new-repos/);
    await expect(page).toHaveURL(/window=monthly/);
    await expect(page.locator('tbody tr').first()).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });

    // 反方向同理：在新星仓库里点「全部」会退回 Star 增量榜，而不是留下空榜单
    await page.getByRole('group', { name: '时间窗口' }).getByRole('button', { name: '全部' }).click();
    await expect(page).toHaveURL(/window=all/);
    await expect(page).not.toHaveURL(/dimension=new-repos/);
    await expect(page.locator('tbody tr').first()).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
  });

  test('新星仓库维度的条形图改用 Star 总数口径，不再显示暂无增量数据', async ({ page }) => {
    await page.goto('/?dimension=new-repos&window=weekly');
    await expect(page.locator('tbody tr').first()).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });

    // 新星仓库大多没有 Trending 增量：旧实现在这里显示「暂无增量数据」，
    // 与下方 20 行表格自相矛盾。现在卡片标题与柱值都改按总 Star。
    await expect(page.getByText('Star 总数 Top 20')).toBeVisible();
    await expect(page.getByText('Star 增量 Top 20')).toHaveCount(0);
    await expect(page.getByText('暂无增量数据')).toHaveCount(0);

    // 图表是 canvas，DOM 里读不到数值，只能确认绘图区真的画出来了
    await expect(page.locator('canvas').first()).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
  });

  test('关键词筛选会同步到 URL，并且可以一键清除', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('tbody tr').first()).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });

    const search = page.getByRole('textbox', { name: '按关键词搜索仓库名或描述' });
    await search.fill('react');

    // 输入有 400ms 防抖，URL 同步后才代表请求已带上条件
    await expect(page).toHaveURL(/keyword=react/, { timeout: 10_000 });

    // 空态里也有一个「清除筛选」（无结果时引导用户放宽条件），这里要的是工具栏上那个
    await page.getByRole('button', { name: '清除筛选' }).first().click();
    await expect(page).not.toHaveURL(/keyword=/);
  });

  test('点击榜单行会打开仓库详情抽屉', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('tbody tr').first()).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });

    await page.locator('tbody tr').first().click();

    const drawer = page.getByRole('dialog', { name: '仓库详情' });
    await expect(drawer).toBeVisible();
    // 详情里必须有去 GitHub 的出口，这是抽屉的核心用途
    await expect(drawer.getByRole('link', { name: '在 GitHub 中打开' })).toBeVisible({
      timeout: 30_000,
    });

    await drawer.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(drawer).toBeHidden();
  });
});

/**
 * 追踪池增量说明。
 *
 * 单独一个 describe 并用 route interception 注入响应：本用例要验证的是
 * 「服务端标记 universeTracked 后前端如何提示」，与真实上游数据是否含追踪池条目无关。
 * 拦截也让断言不依赖当天恰好抓到了追踪池，避免用例随机红。
 */
test.describe('追踪池增量说明', () => {
  /** 构造一条最小可渲染的 snapshot 来源条目，字段与 `RankedRepo` 对齐 */
  const trackedRepo = {
    fullName: 'acme/tracked-repo',
    owner: 'acme',
    name: 'tracked-repo',
    description: '追踪池样本仓库',
    language: 'TypeScript',
    stars: 52000,
    forks: 1200,
    issues: 35,
    createdAt: '2020-01-01T00:00:00Z',
    pushedAt: '2026-12-01T00:00:00Z',
    license: 'MIT',
    topics: [],
    url: 'https://github.com/acme/tracked-repo',
    avatarUrl: 'https://avatars.githubusercontent.com/u/1?v=4',
    delta: 1234,
    // 追踪池增量属于快照差值，不是 Trending 官方增量
    deltaSource: 'snapshot',
    trendRank: null,
    rankDelta: null,
  };

  test('universeTracked=true 时展示追踪池提示，snapshot 条目不显示「官方」徽标', async ({ page }) => {
    await page.route('**/api/rankings*', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          window: 'weekly',
          dimension: 'star-delta',
          items: [trackedRepo],
          newRepos: [],
          languages: [{ language: 'TypeScript', count: 1, delta: 1234, stars: 52000 }],
          topics: [],
          owners: [{ owner: 'acme', count: 1, delta: 1234, stars: 52000 }],
          totals: { repos: 1, delta: 1234, stars: 52000, newRepos: 0, languages: 1 },
          updatedAt: new Date().toISOString(),
          stale: false,
          degraded: false,
          // 覆盖度设为充足，确保提示条只为追踪池出现，而不是覆盖率文案顺带渲染
          coverageDays: 30,
          historical: false,
          snapshotDate: null,
          rankDeltaAvailable: true,
          sources: { trending: true, search: true, snapshots: 0 },
          total: 1,
          limit: 20,
          windowLabel: '本周新增',
          deltaSource: 'snapshot',
          deltaSources: { snapshot: 1, trending: 0, insufficient: 0 },
          universeTracked: true,
        }),
      }),
    );

    await page.goto('/?window=weekly');

    // 提示条文案必须出现，且表格仍正常渲染（提示不能遮挡/替代榜单）
    await expect(
      page.getByText('部分增量来自每日快照追踪池，最多每天更新一次。').first(),
    ).toBeVisible({
      timeout: FIRST_PAINT_TIMEOUT,
    });
    await expect(page.locator('tbody tr')).toHaveCount(1);

    // 「官方」徽标只属于 deltaSource=trending；追踪池条目是 snapshot，不应出现
    await expect(page.getByText('官方')).toHaveCount(0);

    // 历史快照视图不展示实时增量，因此这句提示也必须消失。
    // 用「昨天」而不是写死日期：前者永远能通过日期校验，避免用例过时。
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    await page.goto(`/?window=weekly&date=${yesterday}`);
    await expect(page.getByText(`历史快照 · ${yesterday}`).first()).toBeVisible({
      timeout: FIRST_PAINT_TIMEOUT,
    });
    await expect(page.getByText('部分增量来自每日快照追踪池，最多每天更新一次。')).toHaveCount(0);
  });
});

/**
 * 历史快照视图。
 *
 * 单独一个 describe：本组用例需要根据「本地是否已有快照」自适应跳过，
 * 若放进上面的 serial 组，一次 skip 会连带跳过组内后续用例，
 * 互补的那条就永远跑不到。
 */
test.describe('历史快照视图', () => {
  test('选择历史日期后展示快照榜单、禁用增量与快照写入，可返回实时', async ({ page, request }) => {
    const res = await request.get('/api/snapshot-dates');
    const body = (await res.json().catch(() => null)) as { dates?: unknown } | null;
    const dates = Array.isArray(body?.dates)
      ? body.dates.filter((item): item is string => typeof item === 'string')
      : [];
    // 本地 D1 可能还没有任何快照：此时没有历史入口可测，跳过而不是伪造数据
    test.skip(dates.length === 0, '本地还没有快照，跳过历史视图用例');

    const targetDate = dates[0];
    await page.goto(`/?window=weekly&date=${targetDate}`);

    // URL 与页面状态都要反映「正在看历史」
    await expect(page).toHaveURL(new RegExp(`date=${targetDate}`));
    await expect(page.getByText(/历史快照 · /).first()).toBeVisible({
      timeout: FIRST_PAINT_TIMEOUT,
    });

    // 表格有真实行（不是骨架屏，也不是错误页）
    await expect(page.locator('tbody tr').first()).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });

    // 历史快照契约里 delta 恒为 null，表格必须渲染成占位符而不是正数增量；
    // 同时工具栏的「快照」按钮不可用，避免把「此刻」的数据写进历史视图。
    await expect(page.locator('tbody tr').first()).toContainText('—');
    await expect(page.getByRole('button', { name: '快照' })).toBeDisabled();

    // 返回实时会移除 URL 上的 date，且历史提示消失
    await page.getByRole('button', { name: '返回实时' }).first().click();
    await expect(page).not.toHaveURL(/date=/);
    await expect(page.getByText(/历史快照 · /)).toHaveCount(0);
  });

  test('历史深链带 window=all 时自动回退到本周并禁用全部选项（P1-4）', async ({
    page,
    request,
  }) => {
    const res = await request.get('/api/snapshot-dates');
    const body = (await res.json().catch(() => null)) as { dates?: unknown } | null;
    const dates = Array.isArray(body?.dates)
      ? body.dates.filter((item): item is string => typeof item === 'string')
      : [];
    test.skip(dates.length === 0, '本地还没有快照，跳过历史深链用例');

    const targetDate = dates[0];
    await page.goto(`/?window=all&date=${targetDate}`);

    // 深链中的 window=all 会被清理，实际按 weekly 发起请求并正常展示历史快照，
    // 不能落入 404/400 错误态，也不能显示误导性的空快照。
    await expect(page).toHaveURL(new RegExp(`date=${targetDate}`));
    await expect(page).not.toHaveURL(/window=all/);
    await expect(page.getByText(/历史快照 · /).first()).toBeVisible({
      timeout: FIRST_PAINT_TIMEOUT,
    });
    await expect(page.locator('tbody tr').first()).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });

    // 历史模式下「全部」窗口按钮禁用，且当前生效的是回退窗口「本周」
    const windowGroup = page.getByRole('group', { name: '时间窗口' });
    await expect(windowGroup.getByRole('button', { name: '全部' })).toBeDisabled();
    await expect(windowGroup.getByRole('button', { name: '本周' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  test('没有可用快照日期时工具栏不渲染历史入口', async ({ page }) => {
    // 拦截为空数组：本用例专门验证「空列表就不渲染入口」，
    // 不能依赖当次数据库恰好没有快照（自动快照可能刚写入今天）。
    await page.route('**/api/snapshot-dates', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ dates: [] }),
      }),
    );

    await page.goto('/?window=weekly');
    await expect(rankingArea(page).first()).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });

    await expect(page.getByLabel('历史快照')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '返回实时' })).toHaveCount(0);
  });
});
